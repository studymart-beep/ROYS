import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createAssistant } from "../src/ai/assistant.js";
import { createInMemoryConversationStore } from "../src/ai/conversation.js";
import { GeminiError } from "../src/ai/errors.js";
import { createToolRegistry, type ToolDefinition } from "../src/ai/tools.js";
import type {
  AiProvider,
  GenerateRequest,
  GenerateResult,
} from "../src/ai/types.js";
import { createLogger } from "../src/core/logger.js";

const CHAT_ID = 777;

const echoSchema = z.object({ q: z.string() });

function echoTool(onExecute?: () => void): ToolDefinition<{ q: string }> {
  return {
    name: "echo",
    description: "Echoes the input back",
    parameters: echoSchema,
    execute: async (input) => {
      onExecute?.();
      return JSON.stringify({ echoed: input.q });
    },
  };
}

/** Provider stubbed with a queue of results/errors plus request capture. */
function queuedProvider(...results: Array<Error | GenerateResult>): {
  provider: AiProvider;
  requests: GenerateRequest[];
} {
  const requests: GenerateRequest[] = [];
  let index = 0;

  const provider: AiProvider = {
    async generate(request) {
      requests.push(structuredClone(request));
      const next = results[index];
      index += 1;
      if (next === undefined) throw new Error("provider queue exhausted");
      if (next instanceof Error) throw next;
      return next;
    },
  };

  return { provider, requests };
}

function answer(text: string): GenerateResult {
  return { text, toolCalls: [] };
}

function toolCall(
  name: string,
  args: Record<string, unknown> = {},
): GenerateResult {
  return { toolCalls: [{ type: "toolCall", name, args }] };
}

function setup(
  results: Array<Error | GenerateResult>,
  options: { tools?: ToolDefinition[]; maxToolRounds?: number } = {},
) {
  const { provider, requests } = queuedProvider(...results);
  const store = createInMemoryConversationStore({ maxMessages: 40 });
  const registry = createToolRegistry(options.tools ?? []);
  const logLines: string[] = [];
  const logger = createLogger({
    level: "debug",
    write: (line) => logLines.push(line),
  });

  const assistant = createAssistant({
    provider,
    store,
    registry,
    logger,
    ...(options.maxToolRounds !== undefined
      ? { maxToolRounds: options.maxToolRounds }
      : {}),
  });

  return { assistant, store, registry, requests, logLines };
}

describe("assistant", () => {
  it("answers with plain text and persists the turn", async () => {
    const { assistant, store } = setup([answer("Hello Royce")]);

    const reply = await assistant.respond(CHAT_ID, "hi");

    expect(reply).toBe("Hello Royce");
    expect(await store.getHistory(CHAT_ID)).toEqual([
      { role: "user", parts: [{ type: "text", text: "hi" }] },
      { role: "model", parts: [{ type: "text", text: "Hello Royce" }] },
    ]);
  });

  it("sends the ROYS system instruction and registered tools", async () => {
    const { assistant, requests } = setup([answer("ok")], {
      tools: [echoTool()],
    });

    await assistant.respond(CHAT_ID, "question");

    expect(requests[0]!.systemInstruction).toContain(
      "private AI client-acquisition assistant for Royce Marketing",
    );
    expect(requests[0]!.tools.map((tool) => tool.name)).toEqual(["echo"]);
  });

  it("advertises no tools when the registry is empty", async () => {
    const { assistant, requests } = setup([answer("ok")]);

    await assistant.respond(CHAT_ID, "question");

    expect(requests[0]!.tools).toEqual([]);
  });

  it("includes previous turns as context on the next message", async () => {
    const { assistant, requests } = setup([
      answer("first answer"),
      answer("second answer"),
    ]);

    await assistant.respond(CHAT_ID, "first question");
    await assistant.respond(CHAT_ID, "second question");

    expect(requests[1]!.messages).toHaveLength(3);
    expect(requests[1]!.messages[0]).toEqual({
      role: "user",
      parts: [{ type: "text", text: "first question" }],
    });
    expect(requests[1]!.messages[1]).toEqual({
      role: "model",
      parts: [{ type: "text", text: "first answer" }],
    });
    expect(requests[1]!.messages[2]).toEqual({
      role: "user",
      parts: [{ type: "text", text: "second question" }],
    });
  });

  it("executes a requested tool and feeds the result back", async () => {
    let executed = 0;
    const { assistant, requests, store } = setup(
      [toolCall("echo", { q: "ping" }), answer("the tool said pong")],
      { tools: [echoTool(() => (executed += 1))] },
    );

    const reply = await assistant.respond(CHAT_ID, "use the tool");

    expect(executed).toBe(1);
    expect(reply).toBe("the tool said pong");

    // Second request carries the call and its response in the right roles.
    const round2 = requests[1]!.messages;
    expect(round2).toHaveLength(3);
    expect(round2[1]!.role).toBe("model");
    expect(round2[1]!.parts[0]).toMatchObject({
      type: "toolCall",
      name: "echo",
      args: { q: "ping" },
    });
    // Gemini expects function responses in a user-role content.
    expect(round2[2]!.role).toBe("user");
    expect(round2[2]!.parts[0]).toMatchObject({
      type: "toolResult",
      name: "echo",
      output: '{"echoed":"ping"}',
    });

    // Only the final text turn is persisted - tool parts stay ephemeral.
    const history = await store.getHistory(CHAT_ID);
    expect(history).toHaveLength(2);
    expect(
      history.every((message) =>
        message.parts.every((part) => part.type === "text"),
      ),
    ).toBe(true);
  });

  it("passes tool failures back to the model instead of throwing", async () => {
    const failing: ToolDefinition = {
      name: "boom",
      description: "Always fails",
      parameters: z.object({}),
      execute: async () => {
        throw new Error("tool exploded");
      },
    };

    const { assistant, requests } = setup(
      [toolCall("boom"), answer("recovered")],
      { tools: [failing] },
    );

    const reply = await assistant.respond(CHAT_ID, "try it");

    expect(reply).toBe("recovered");
    const resultPart = requests[1]!.messages[2]!.parts[0] as {
      type: string;
      error?: string;
    };
    expect(resultPart.type).toBe("toolResult");
    expect(resultPart.error).toContain("tool exploded");
  });

  it("stops when the tool-round limit is reached", async () => {
    const { assistant, requests } = setup(
      [toolCall("echo", { q: "1" }), toolCall("echo", { q: "2" })],
      { tools: [echoTool()], maxToolRounds: 1 },
    );

    const error = await assistant
      .respond(CHAT_ID, "loop forever")
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GeminiError);
    expect(String(error)).toContain("round limit");
    expect(requests).toHaveLength(2); // one call per allowed round
  });

  it("propagates provider errors without persisting anything", async () => {
    const { assistant, store } = setup([
      new GeminiError("rate limited", { code: "rate_limited", attempts: 3 }),
    ]);

    const error = await assistant
      .respond(CHAT_ID, "hello")
      .catch((e: unknown) => e);

    expect((error as GeminiError).code).toBe("rate_limited");
    expect((error as GeminiError).attempts).toBe(3);
    expect(await store.getHistory(CHAT_ID)).toEqual([]);
  });

  it("rejects an empty model answer", async () => {
    const { assistant } = setup([{ toolCalls: [] }]);

    const error = await assistant
      .respond(CHAT_ID, "hello")
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GeminiError);
    expect(String(error)).toContain("empty answer");
  });

  it("reset clears the stored conversation", async () => {
    const { assistant, store } = setup([answer("one"), answer("two")]);

    await assistant.respond(CHAT_ID, "first");
    await assistant.reset(CHAT_ID);
    await assistant.respond(CHAT_ID, "again");

    expect(await store.getHistory(CHAT_ID)).toEqual([
      { role: "user", parts: [{ type: "text", text: "again" }] },
      { role: "model", parts: [{ type: "text", text: "two" }] },
    ]);
  });

  it("keeps conversations separate per chat", async () => {
    const { assistant, store } = setup([answer("a"), answer("b")]);

    await assistant.respond(1, "one");
    await assistant.respond(2, "two");

    expect(await store.getHistory(1)).toHaveLength(2);
    expect(await store.getHistory(2)).toHaveLength(2);
  });

  it("rejects an invalid maxToolRounds", () => {
    expect(() =>
      createAssistant({
        provider: { generate: async () => answer("x") },
        store: createInMemoryConversationStore({ maxMessages: 4 }),
        registry: createToolRegistry(),
        logger: createLogger({ level: "error", write: () => {} }),
        maxToolRounds: 0,
      }),
    ).toThrow(/maxToolRounds/);
  });

  it("does not log message content", async () => {
    const { assistant, logLines } = setup([answer("sensitive answer")]);

    await assistant.respond(CHAT_ID, "SENSITIVE_CLIENT_DETAILS");

    const dump = logLines.join("\n");
    expect(dump).not.toContain("SENSITIVE_CLIENT_DETAILS");
    expect(dump).not.toContain("sensitive answer");
  });
});
