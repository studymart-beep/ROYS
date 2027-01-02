import { describe, expect, it } from "vitest";
import { createLogger } from "../src/core/logger.js";
import {
  createGeminiProvider,
  type GeminiClient,
  type GenerateContentResponseLike,
} from "../src/ai/gemini.js";
import { GeminiError } from "../src/ai/errors.js";
import type { GenerateRequest } from "../src/ai/types.js";

const API_KEY = "test_gemini_api_key_0123456789abcdef";
const MODEL = "gemini-helium";
const SYSTEM = "You are ROYS.";

function textRequest(
  overrides: Partial<GenerateRequest> = {},
): GenerateRequest {
  return {
    systemInstruction: SYSTEM,
    messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
    tools: [],
    ...overrides,
  };
}

function textResponse(text: string): GenerateContentResponseLike {
  return { text, modelVersion: `${MODEL}-test` };
}

/** Queue of results/errors; each call consumes the next entry. */
function queuedClient(...results: Array<Error | GenerateContentResponseLike>): {
  client: GeminiClient;
  calls: Record<string, unknown>[];
} {
  const calls: Record<string, unknown>[] = [];
  let index = 0;

  const client: GeminiClient = {
    models: {
      async generateContent(params) {
        calls.push(params as unknown as Record<string, unknown>);
        const next = results[index];
        index += 1;
        if (next === undefined) throw new Error("queue exhausted");
        if (next instanceof Error) throw next;
        return next;
      },
    },
  };

  return { client, calls };
}

function setup(
  results: Array<Error | GenerateContentResponseLike>,
  options: { maxRetries?: number; baseDelayMs?: number } = {},
) {
  const sleeps: number[] = [];
  const logLines: string[] = [];
  const logger = createLogger({
    level: "debug",
    write: (line) => logLines.push(line),
  });

  const { client, calls } = queuedClient(...results);

  const provider = createGeminiProvider({
    apiKey: API_KEY,
    model: MODEL,
    logger,
    client,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0.5,
    ...options,
  });

  const logs = () =>
    logLines.map((line) => JSON.parse(line) as Record<string, unknown>);

  return { provider, calls, sleeps, logs };
}

function apiError(status: number, message = "boom"): Error {
  return Object.assign(new Error(message), { status });
}

describe("gemini provider", () => {
  it("returns the model text and reports the model version", async () => {
    const { provider } = setup([textResponse("Hi there")]);

    const result = await provider.generate(textRequest());

    expect(result.text).toBe("Hi there");
    expect(result.toolCalls).toEqual([]);
    expect(result.modelVersion).toBe(`${MODEL}-test`);
  });

  it("sends system instruction, contents and no tools when none exist", async () => {
    const { provider, calls } = setup([textResponse("ok")]);

    await provider.generate(textRequest());

    expect(calls).toHaveLength(1);
    const params = calls[0]!;
    expect(params.model).toBe(MODEL);
    const config = params.config as Record<string, unknown>;
    expect(config.systemInstruction).toBe(SYSTEM);
    expect(config.tools).toBeUndefined();
    expect(params.contents).toEqual([
      { role: "user", parts: [{ text: "hello" }] },
    ]);
  });

  it("advertises registered tools as function declarations", async () => {
    const { provider, calls } = setup([textResponse("ok")]);

    await provider.generate(
      textRequest({
        tools: [
          {
            name: "get_current_time",
            description: "Returns the time",
            parametersJsonSchema: { type: "object", properties: {} },
          },
        ],
      }),
    );

    const config = calls[0]!.config as {
      tools: Array<{ functionDeclarations: unknown[] }>;
    };
    expect(config.tools).toHaveLength(1);
    expect(config.tools[0]!.functionDeclarations).toEqual([
      {
        name: "get_current_time",
        description: "Returns the time",
        parametersJsonSchema: { type: "object", properties: {} },
      },
    ]);
  });

  it("returns structured tool calls from the model", async () => {
    const { provider } = setup([
      { functionCalls: [{ id: "call-1", name: "lookup", args: { q: "x" } }] },
    ]);

    const result = await provider.generate(textRequest());

    expect(result.text).toBeUndefined();
    expect(result.toolCalls).toEqual([
      { type: "toolCall", id: "call-1", name: "lookup", args: { q: "x" } },
    ]);
  });

  it("preserves Gemini thought signatures on function calls and tool history", async () => {
    const { provider, calls } = setup([
      {
        candidates: [
          {
            content: {
              parts: [
                {
                  functionCall: { id: "c1", name: "lookup", args: { q: "x" } },
                  thoughtSignature: "sig-from-model",
                },
              ],
            },
          },
        ],
      },
    ]);

    const first = await provider.generate(textRequest());
    expect(first.toolCalls).toEqual([
      {
        type: "toolCall",
        id: "c1",
        name: "lookup",
        args: { q: "x" },
        thoughtSignature: "sig-from-model",
      },
    ]);

    const { provider: secondProvider, calls: secondCalls } = setup([
      textResponse("done"),
    ]);
    await secondProvider.generate(
      textRequest({
        messages: [
          { role: "user", parts: [{ type: "text", text: "question" }] },
          {
            role: "model",
            parts: [
              {
                type: "toolCall",
                id: "c1",
                name: "lookup",
                args: { q: "x" },
                thoughtSignature: "sig-from-model",
              },
            ],
          },
          {
            role: "user",
            parts: [
              {
                type: "toolResult",
                id: "c1",
                name: "lookup",
                output: "done",
              },
            ],
          },
        ],
      }),
    );
    expect(calls).toHaveLength(1);
    expect(secondCalls[0]!.contents).toEqual([
      { role: "user", parts: [{ text: "question" }] },
      {
        role: "model",
        parts: [
          {
            functionCall: { id: "c1", name: "lookup", args: { q: "x" } },
            thoughtSignature: "sig-from-model",
          },
        ],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "c1",
              name: "lookup",
              response: { output: "done" },
            },
          },
        ],
      },
    ]);
  });

  it("ignores internal thought parts while keeping visible text", async () => {
    const { provider } = setup([
      {
        candidates: [
          {
            content: {
              parts: [
                { text: "internal reasoning", thought: true },
                { text: "visible answer" },
              ],
            },
          },
        ],
      },
    ]);
    const result = await provider.generate(textRequest());
    expect(result.text).toBe("visible answer");
  });

  it("serialises text, tool call and tool result parts for the model", async () => {
    const { provider, calls } = setup([textResponse("ok")]);

    await provider.generate(
      textRequest({
        messages: [
          { role: "user", parts: [{ type: "text", text: "question" }] },
          {
            role: "model",
            parts: [
              { type: "toolCall", id: "c1", name: "lookup", args: { a: 1 } },
            ],
          },
          {
            role: "user",
            parts: [
              { type: "toolResult", id: "c1", name: "lookup", output: "done" },
            ],
          },
          {
            role: "model",
            parts: [
              { type: "toolResult", id: "c2", name: "lookup", error: "bad" },
            ],
          },
        ],
      }),
    );

    expect(calls[0]!.contents).toEqual([
      { role: "user", parts: [{ text: "question" }] },
      {
        role: "model",
        parts: [{ functionCall: { id: "c1", name: "lookup", args: { a: 1 } } }],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "c1",
              name: "lookup",
              response: { output: "done" },
            },
          },
        ],
      },
      {
        role: "model",
        parts: [
          {
            functionResponse: {
              id: "c2",
              name: "lookup",
              response: { error: "bad" },
            },
          },
        ],
      },
    ]);
  });

  it("retries a rate-limited request and then succeeds", async () => {
    const { provider, calls, sleeps, logs } = setup(
      [apiError(429, "RESOURCE_EXHAUSTED"), textResponse("recovered")],
      { baseDelayMs: 100 },
    );

    const result = await provider.generate(textRequest());

    expect(result.text).toBe("recovered");
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([100 + 50]); // base * 2^0 + 50% jitter
    const warnings = logs().filter((line) => line.level === "warn");
    expect(warnings[0]?.code).toBe("rate_limited");
    expect(warnings[0]?.attempt).toBe(1);
  });

  it("gives up after maxRetries with a structured rate-limit error", async () => {
    const { provider, calls, sleeps } = setup(
      [apiError(429), apiError(429), apiError(429)],
      { maxRetries: 3, baseDelayMs: 10 },
    );

    const error = await provider
      .generate(textRequest())
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GeminiError);
    expect((error as GeminiError).code).toBe("rate_limited");
    expect((error as GeminiError).retryable).toBe(true);
    expect((error as GeminiError).attempts).toBe(3);
    expect(calls).toHaveLength(3);
    expect(sleeps).toHaveLength(2); // no sleep after the final attempt
  });

  it("does not retry a client-side 400", async () => {
    const { provider, calls, sleeps } = setup([apiError(400, "bad request")]);

    const error = await provider
      .generate(textRequest())
      .catch((e: unknown) => e);

    expect((error as GeminiError).code).toBe("invalid_request");
    expect((error as GeminiError).retryable).toBe(false);
    expect(calls).toHaveLength(1);
    expect(sleeps).toHaveLength(0);
  });

  it("classifies 401 as an authentication failure without retrying", async () => {
    const { provider, calls } = setup([apiError(401, "API key not valid")]);

    const error = await provider
      .generate(textRequest())
      .catch((e: unknown) => e);

    expect((error as GeminiError).code).toBe("unauthenticated");
    expect(calls).toHaveLength(1);
  });

  it("retries network-level failures", async () => {
    const { provider, sleeps } = setup(
      [new TypeError("fetch failed"), textResponse("second try")],
      { baseDelayMs: 10 },
    );

    const result = await provider.generate(textRequest());

    expect(result.text).toBe("second try");
    expect(sleeps).toHaveLength(1);
  });

  it("maps timeout-shaped errors to a timeout code", async () => {
    const timeout = Object.assign(new Error("aborted"), {
      name: "TimeoutError",
    });
    // Timeouts are retryable, so disable retries to observe the final code.
    const { provider, calls } = setup([timeout], { maxRetries: 1 });

    const error = await provider
      .generate(textRequest())
      .catch((e: unknown) => e);

    expect((error as GeminiError).code).toBe("timeout");
    expect(calls).toHaveLength(1);
  });

  it("fails when the model returns neither text nor tool calls", async () => {
    const { provider, calls } = setup([{}]);

    const error = await provider
      .generate(textRequest())
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GeminiError);
    expect((error as GeminiError).code).toBe("unknown");
    expect(calls).toHaveLength(1); // empty output is not retried
  });

  it("treats whitespace-only text as empty", async () => {
    const { provider } = setup([textResponse("   \n  ")]);

    const error = await provider
      .generate(textRequest())
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GeminiError);
  });

  it("drops tool calls with a missing or empty name", async () => {
    const { provider } = setup([
      { functionCalls: [{ args: {} }, { name: "", args: {} }] },
    ]);

    const error = await provider
      .generate(textRequest())
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GeminiError); // nothing usable survived
  });

  it("never puts the API key or prompt contents into errors or logs", async () => {
    const { provider, logs } = setup(
      [apiError(500, "internal"), apiError(500, "internal")],
      {
        maxRetries: 2,
        baseDelayMs: 1,
      },
    );

    const error = await provider
      .generate(
        textRequest({
          messages: [
            {
              role: "user",
              parts: [{ type: "text", text: "SECRET_PROMPT_TEXT" }],
            },
          ],
        }),
      )
      .catch((e: unknown) => e);

    const dump = JSON.stringify({
      error: String(error),
      cause: error instanceof Error ? String(error.cause) : "",
      logs: logs(),
    });
    expect(dump).not.toContain(API_KEY);
    expect(dump).not.toContain("SECRET_PROMPT_TEXT");
  });

  it("rejects a non-positive maxRetries at construction", () => {
    expect(() =>
      createGeminiProvider({
        apiKey: API_KEY,
        model: MODEL,
        logger: createLogger({ level: "error", write: () => {} }),
        maxRetries: 0,
      }),
    ).toThrow(/maxRetries/);
  });

  it("constructs a real SDK client when none is injected", () => {
    // Proves production wiring works without touching the network.
    const provider = createGeminiProvider({
      apiKey: API_KEY,
      model: MODEL,
      logger: createLogger({ level: "error", write: () => {} }),
    });

    expect(typeof provider.generate).toBe("function");
  });
});
