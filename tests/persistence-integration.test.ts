import { describe, expect, it, vi } from "vitest";
import { createAssistant } from "../src/ai/assistant.js";
import { createCurrentTimeTool, createToolRegistry } from "../src/ai/tools.js";
import type {
  AiProvider,
  GenerateRequest,
  GenerateResult,
} from "../src/ai/types.js";
import { createLogger } from "../src/core/logger.js";
import { createSupabaseDatabase, type RoysDatabase } from "../src/db/client.js";
import { createSupabaseConversationStore } from "../src/db/conversation-store.js";
import { createMemoryService } from "../src/memory/service.js";
import { createSupabaseMemoryStore } from "../src/memory/store.js";
import { createMemoryTools } from "../src/memory/tools.js";
import type { TelegramApi } from "../src/telegram/api.js";
import { createUpdateHandler } from "../src/telegram/handler.js";
import type { TelegramUpdate } from "../src/telegram/update.js";
import { createFakeSupabase } from "./helpers/fake-supabase.js";

const OWNER_ID = 9000000001;
const OWNER_KEY = String(OWNER_ID);
const CHAT_ID = 9000000001;

const fastRetry = {
  sleep: async () => {},
  random: () => 0,
  baseDelayMs: 1,
  maxDelayMs: 2,
};

function answer(text: string): GenerateResult {
  return { text, toolCalls: [] };
}

function toolCall(name: string, args: Record<string, unknown>): GenerateResult {
  return { toolCalls: [{ type: "toolCall", name, args }] };
}

function queuedProvider(...results: GenerateResult[]): {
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
      return next;
    },
  };
  return { provider, requests };
}

function updateFrom(
  updateId: number,
  text: string,
  messageId: number,
): TelegramUpdate {
  return {
    updateId,
    message: {
      messageId,
      text,
      from: { id: OWNER_ID, isBot: false, firstName: "Owner" },
      chat: { id: CHAT_ID, type: "private" },
    },
  };
}

function buildRuntime(db: RoysDatabase, provider: AiProvider) {
  const logLines: string[] = [];
  const parsedLogs = () =>
    logLines.map((line) => JSON.parse(line) as Record<string, unknown>);
  const logger = createLogger({
    level: "debug",
    write: (line) => logLines.push(line),
  });

  const conversationStore = createSupabaseConversationStore({
    db,
    maxMessages: 40,
    retry: fastRetry,
  });
  const memoryStore = createSupabaseMemoryStore({ db, retry: fastRetry });
  const memoryService = createMemoryService({ store: memoryStore });
  const registry = createToolRegistry([
    createCurrentTimeTool(),
    ...createMemoryTools(memoryService),
  ]);
  const assistant = createAssistant({
    provider,
    store: conversationStore,
    registry,
    logger,
  });

  const sendMessage = vi.fn(
    async (_params: { chatId: number | string; text: string }) => {},
  );
  const setWebhook = vi.fn(async () => {});
  const api: TelegramApi = { sendMessage, setWebhook };

  const handler = createUpdateHandler({
    env: { TELEGRAM_OWNER_ID: OWNER_KEY },
    api,
    logger,
    assistant,
  });

  return { handler, sendMessage, logLines, parsedLogs };
}

describe("Phase 4 persistence integration", () => {
  it("persists a Telegram turn once and reuses the reply on duplicate webhook delivery", async () => {
    const fake = createFakeSupabase();
    const { provider, requests } = queuedProvider(answer("Hi from Gemini"));
    const runtime = buildRuntime(fake.db, provider);
    const update = updateFrom(100, "Hello ROYS", 55);

    await runtime.handler(update);
    await runtime.handler(update);

    expect(runtime.sendMessage.mock.calls.map((call) => call[0].text)).toEqual([
      "Hi from Gemini",
      "Hi from Gemini",
    ]);
    expect(requests).toHaveLength(1);
    expect(fake.state.conversations).toHaveLength(1);
    expect(fake.state.conversationMessages).toHaveLength(2);
    expect(fake.state.conversationMessages).toMatchObject([
      {
        owner_id: OWNER_KEY,
        role: "user",
        content: "Hello ROYS",
        telegram_update_id: 100,
        telegram_message_id: 55,
      },
      {
        owner_id: OWNER_KEY,
        role: "model",
        content: "Hi from Gemini",
        telegram_update_id: 100,
        telegram_message_id: null,
      },
    ]);
  });

  it("keeps conversation history across a simulated restart", async () => {
    const fake = createFakeSupabase();
    const firstProvider = queuedProvider(answer("First answer"));
    const firstRuntime = buildRuntime(fake.db, firstProvider.provider);
    await firstRuntime.handler(updateFrom(200, "Remember this chat?", 20));

    const restartedDb = createSupabaseDatabase({
      url: "https://fake-project.supabase.co",
      serviceRoleKey: "sb_secret_synthetic_restart_0123456789",
      fetchImpl: fake.fetch,
    });
    const secondProvider = queuedProvider(answer("Second answer"));
    const secondRuntime = buildRuntime(restartedDb, secondProvider.provider);

    await secondRuntime.handler(updateFrom(201, "Follow up", 21));

    expect(secondRuntime.sendMessage.mock.calls[0]![0].text).toBe(
      "Second answer",
    );
    expect(secondProvider.requests).toHaveLength(1);
    expect(secondProvider.requests[0]!.messages).toEqual([
      { role: "user", parts: [{ type: "text", text: "Remember this chat?" }] },
      { role: "model", parts: [{ type: "text", text: "First answer" }] },
      { role: "user", parts: [{ type: "text", text: "Follow up" }] },
    ]);
    expect(fake.state.conversations).toHaveLength(1);
    expect(
      fake.state.conversationMessages.map((message) => message.content),
    ).toEqual([
      "Remember this chat?",
      "First answer",
      "Follow up",
      "Second answer",
    ]);
  });

  it("handles explicit memory tool calls through the handler with owner source", async () => {
    const fake = createFakeSupabase();
    const { provider, requests } = queuedProvider(
      toolCall("remember_memory", {
        kind: "instruction",
        content: "Always sign emails as Royce",
        dedupe_key: "instruction:signature",
      }),
      answer("Noted and saved."),
      toolCall("recall_memory", { kind: "instruction" }),
      answer("You asked me to always sign emails as Royce."),
    );
    const runtime = buildRuntime(fake.db, provider);

    await runtime.handler(
      updateFrom(300, "Please remember: always sign emails as Royce", 30),
    );

    expect(runtime.sendMessage.mock.calls[0]![0].text).toBe("Noted and saved.");
    expect(fake.state.conversations).toHaveLength(1);
    const conversation = fake.state.conversations[0]!;
    expect(fake.state.conversationMessages).toHaveLength(2);
    expect(fake.state.userMemories).toHaveLength(1);
    expect(fake.state.userMemories[0]).toMatchObject({
      owner_id: OWNER_KEY,
      kind: "instruction",
      content: "Always sign emails as Royce",
      dedupe_key: "instruction:signature",
      source_conversation_id: conversation.id,
      source_update_id: 300,
      source_telegram_message_id: 30,
    });
    expect(fake.state.memoryEvents).toHaveLength(1);
    expect(fake.state.memoryEvents[0]).toMatchObject({
      owner_id: OWNER_KEY,
      event_type: "remembered",
      source_conversation_id: conversation.id,
      source_update_id: 300,
    });
    expect(requests[0]!.tools.map((tool) => tool.name)).toEqual([
      "get_current_time",
      "remember_memory",
      "recall_memory",
      "update_memory",
      "archive_memory",
    ]);

    await runtime.handler(
      updateFrom(301, "What did I ask you to remember?", 31),
    );

    expect(runtime.sendMessage.mock.calls[1]![0].text).toBe(
      "You asked me to always sign emails as Royce.",
    );
    expect(requests).toHaveLength(4);
    const recallResultPart = requests[3]!.messages
      .flatMap((message) => message.parts)
      .find(
        (part) => part.type === "toolResult" && part.name === "recall_memory",
      );
    expect(recallResultPart).toBeDefined();
    expect(
      recallResultPart && recallResultPart.type === "toolResult"
        ? recallResultPart.output
        : undefined,
    ).toContain("Always sign emails as Royce");

    // Raw conversation messages are persisted separately from long-term
    // memory; replying and recalling never created extra memories.
    expect(fake.state.userMemories).toHaveLength(1);
    expect(fake.state.conversationMessages).toHaveLength(4);
    expect(runtime.logLines.join("\n")).not.toContain(
      "Always sign emails as Royce",
    );
  });

  it("reports a database outage honestly without calling Gemini or persisting content", async () => {
    const fake = createFakeSupabase();
    fake.failNext({
      times: Infinity,
      table: "conversations",
      status: 503,
    });
    const { provider, requests } = queuedProvider();
    const runtime = buildRuntime(fake.db, provider);

    await runtime.handler(updateFrom(400, "SENSITIVE CLIENT MESSAGE", 40));

    expect(requests).toHaveLength(0);
    expect(runtime.sendMessage).toHaveBeenCalledTimes(1);
    const reply = runtime.sendMessage.mock.calls[0]![0].text;
    expect(reply).toContain("memory database");
    expect(reply).toContain("nothing was saved");

    const failure = runtime
      .parsedLogs()
      .find((line) => line.message === "assistant database operation failed");
    expect(failure).toMatchObject({
      code: "unavailable",
      operation: "findReplyForUpdate",
      attempts: 3,
      updateId: 400,
      chatId: CHAT_ID,
    });
    expect(runtime.logLines.join("\n")).not.toContain(
      "SENSITIVE CLIENT MESSAGE",
    );
    expect(fake.state.conversationMessages).toEqual([]);
  });
});
