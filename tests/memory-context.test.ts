import { describe, expect, it, vi } from "vitest";
import { createAssistant } from "../src/ai/assistant.js";
import {
  createInMemoryConversationStore,
  type ConversationContext,
} from "../src/ai/conversation.js";
import { ROYS_SYSTEM_INSTRUCTION } from "../src/ai/system-prompt.js";
import { createToolRegistry } from "../src/ai/tools.js";
import type {
  AiProvider,
  GenerateRequest,
  GenerateResult,
} from "../src/ai/types.js";
import { createLogger } from "../src/core/logger.js";
import { createMemoryContextProvider } from "../src/memory/context.js";
import type { MemoryRecord } from "../src/memory/types.js";

const OWNER_ID = "9000000001";
const CHAT_ID = 777;
const CONTEXT: ConversationContext = { ownerId: OWNER_ID, chatId: CHAT_ID };

function memoryRecord(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    ownerId: OWNER_ID,
    kind: "offer",
    title: null,
    content: "Content",
    status: null,
    metadata: {},
    dedupeKey: null,
    isActive: true,
    archivedAt: null,
    sourceConversationId: null,
    sourceUpdateId: null,
    sourceTelegramMessageId: null,
    createdAt: "2027-01-02T10:00:00.000Z",
    updatedAt: "2027-01-02T10:00:00.000Z",
    ...overrides,
  };
}

function createRecallMock() {
  return vi.fn(
    async (_ownerId: string, _query?: unknown): Promise<MemoryRecord[]> => [],
  );
}

function setupAssistant(
  contextProvider: (
    context: ConversationContext,
    text: string,
  ) => Promise<string | null>,
  answerText = "ok",
) {
  const requests: GenerateRequest[] = [];
  const provider: AiProvider = {
    async generate(request): Promise<GenerateResult> {
      requests.push(structuredClone(request));
      return { text: answerText, toolCalls: [] };
    },
  };
  const logs: string[] = [];
  const logger = createLogger({
    level: "debug",
    write: (line) => logs.push(line),
  });
  const store = createInMemoryConversationStore({ maxMessages: 40 });
  const assistant = createAssistant({
    provider,
    store,
    registry: createToolRegistry([]),
    logger,
    contextProvider,
  });
  return { assistant, requests, logs, store };
}

describe("memory context provider", () => {
  it("queries relevant memories with bounded defaults and optional query", async () => {
    const recall = createRecallMock();
    const provider = createMemoryContextProvider({ recall });

    expect(await provider(OWNER_ID, "   ")).toBeNull();
    expect(recall).toHaveBeenLastCalledWith(OWNER_ID, { limit: 8 });

    await provider(OWNER_ID, "  roofers in leeds  ");
    expect(recall).toHaveBeenLastCalledWith(OWNER_ID, {
      query: "roofers in leeds",
      limit: 8,
    });

    const longQuery = `  ${"q".repeat(400)}  `;
    await provider(OWNER_ID, longQuery);
    const query = recall.mock.calls.at(-1)![1] as {
      query?: string;
      limit: number;
    };
    expect(query.query).toBe("q".repeat(300));
  });

  it("clamps configured limits", async () => {
    const recall = createRecallMock();
    const low = createMemoryContextProvider(
      { recall },
      { limit: 0, maxChars: 10 },
    );
    await low(OWNER_ID, "acme");
    expect(recall.mock.calls.at(-1)![1]).toEqual({
      query: "acme",
      limit: 1,
    });

    const high = createMemoryContextProvider({ recall }, { limit: 999 });
    await high(OWNER_ID, "acme");
    expect(recall.mock.calls.at(-1)![1]).toEqual({
      query: "acme",
      limit: 25,
    });
  });

  it("formats remembered business context readably", async () => {
    const recall = createRecallMock();
    recall.mockResolvedValueOnce([
      memoryRecord({
        kind: "offer",
        title: "SEO audit",
        content: "Free website review for local firms.",
      }),
      memoryRecord({
        kind: "preference",
        title: null,
        dedupeKey: "preference:tone",
        content: "Keep outreach direct and concise.",
      }),
      memoryRecord({
        kind: "business_info",
        title: null,
        content: "Based in Leeds.",
      }),
    ]);
    const provider = createMemoryContextProvider({ recall });

    const context = await provider(OWNER_ID, "draft outreach");

    expect(context).toBe(
      [
        "[offer] SEO audit: Free website review for local firms.",
        "[preference] preference:tone: Keep outreach direct and concise.",
        "[business info] business_info: Based in Leeds.",
      ].join("\n"),
    );
  });

  it("truncates oversized context within the 500-20000 character bounds", async () => {
    const recall = createRecallMock();
    const clampedSmall = createMemoryContextProvider(
      { recall },
      { maxChars: 100 },
    );
    recall.mockResolvedValueOnce([
      memoryRecord({
        kind: "market_research",
        title: "Report",
        content: "x".repeat(700),
      }),
    ]);
    const small = await clampedSmall(OWNER_ID, "report");
    expect(small).not.toBeNull();
    expect(small!.endsWith("\n[truncated]")).toBe(true);
    // maxChars 100 is clamped to the 500-character minimum.
    expect(small!.length).toBeGreaterThan(400);
    expect(small!.length).toBeLessThanOrEqual(500);

    const clampedLarge = createMemoryContextProvider(
      { recall },
      { maxChars: 999_999 },
    );
    recall.mockResolvedValueOnce([
      memoryRecord({ content: "y".repeat(30_000) }),
    ]);
    const large = await clampedLarge(OWNER_ID, "report");
    expect(large).not.toBeNull();
    expect(large!.endsWith("\n[truncated]")).toBe(true);
    expect(large!.length).toBeLessThanOrEqual(20_000);
  });

  it("propagates retrieval errors so callers can decide how to degrade", async () => {
    const recall = createRecallMock();
    recall.mockRejectedValueOnce(new Error("memory store offline"));
    const provider = createMemoryContextProvider({ recall });

    await expect(provider(OWNER_ID, "acme")).rejects.toThrow(
      "memory store offline",
    );
  });
});

describe("assistant memory context injection", () => {
  it("appends trimmed relevant memory to the system instruction and preserves conversation", async () => {
    const contextProvider = vi.fn(
      async (
        _context: ConversationContext,
        _text: string,
      ): Promise<string | null> =>
        "  [offer] SEO audit: free website review  \n ",
    );
    const { assistant, requests, store } = setupAssistant(contextProvider);

    const reply = await assistant.respond(CONTEXT, "Draft a follow-up message");

    expect(reply).toBe("ok");
    expect(contextProvider).toHaveBeenCalledWith(
      CONTEXT,
      "Draft a follow-up message",
    );
    const system = requests[0]!.systemInstruction;
    expect(system).toContain(ROYS_SYSTEM_INSTRUCTION);
    expect(system).toContain("Relevant saved business memories");
    expect(system).toContain(
      "may be incomplete):\n[offer] SEO audit: free website review",
    );
    expect(system.endsWith("\n ")).toBe(false);
    expect(await store.getHistory(CONTEXT)).toEqual([
      {
        role: "user",
        parts: [{ type: "text", text: "Draft a follow-up message" }],
      },
      { role: "model", parts: [{ type: "text", text: "ok" }] },
    ]);
  });

  it("keeps the base instruction unchanged when no memory is available", async () => {
    for (const value of [null, "", "   \n "]) {
      const contextProvider = vi.fn(async () => value);
      const { assistant, requests } = setupAssistant(contextProvider);

      await assistant.respond(CONTEXT, "hello");

      expect(contextProvider).toHaveBeenCalledTimes(1);
      expect(requests[0]!.systemInstruction).toBe(ROYS_SYSTEM_INSTRUCTION);
    }
  });

  it("answers normally and logs a warning when memory retrieval fails", async () => {
    const contextProvider = vi.fn(async () => {
      throw new Error("supabase unavailable");
    });
    const { assistant, requests, logs } = setupAssistant(contextProvider);

    const reply = await assistant.respond(CONTEXT, "What offers do we have?");

    expect(reply).toBe("ok");
    expect(requests[0]!.systemInstruction).toBe(ROYS_SYSTEM_INSTRUCTION);
    const warnings = logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter(
        (entry) => entry.message === "assistant memory context unavailable",
      );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      level: "warn",
      chatId: CHAT_ID,
      error: "Error",
    });
  });
});
