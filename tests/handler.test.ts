import { describe, expect, it, vi } from "vitest";
import type { Assistant } from "../src/ai/assistant.js";
import type { ConversationContext } from "../src/ai/conversation.js";
import { GeminiError } from "../src/ai/errors.js";
import { createLogger } from "../src/core/logger.js";
import { DatabaseError } from "../src/db/errors.js";
import { createUpdateHandler, replies } from "../src/telegram/handler.js";
import type { TelegramApi } from "../src/telegram/api.js";
import type { TelegramUpdate } from "../src/telegram/update.js";

const OWNER_ID = 123456789;
const OWNER_KEY = String(OWNER_ID);
const env = { TELEGRAM_OWNER_ID: OWNER_KEY };
const CHAT_ID = 777;
const CONTEXT: ConversationContext = { ownerId: OWNER_KEY, chatId: CHAT_ID };

function setup() {
  const sendMessage = vi.fn(
    async (_params: { chatId: number | string; text: string }) => {},
  );
  const setWebhook = vi.fn(async () => {});
  const api: TelegramApi = { sendMessage, setWebhook };

  const respond = vi.fn(
    async (
      _context: ConversationContext,
      _text: string,
      _options?: { updateId?: number; messageId?: number },
    ) => "AI answer",
  );
  const reset = vi.fn(async (_context: ConversationContext) => {});
  const assistant: Assistant = { respond, reset };

  const lines: string[] = [];
  const logger = createLogger({ level: "debug", write: (l) => lines.push(l) });
  const handler = createUpdateHandler({ env, api, logger, assistant });

  const parsed = () =>
    lines.map((l) => JSON.parse(l) as Record<string, unknown>);

  return { sendMessage, respond, reset, handler, lines, parsed };
}

function updateFrom(
  overrides: {
    text?: string;
    omitText?: boolean;
    userId?: number;
    omitFrom?: boolean;
    chatType?: string;
    chatId?: number;
    updateId?: number;
    messageId?: number;
  } = {},
): TelegramUpdate {
  const {
    text = "/start",
    omitText = false,
    userId = OWNER_ID,
    omitFrom = false,
    chatType = "private",
    chatId = CHAT_ID,
    updateId = 1,
    messageId = 1,
  } = overrides;

  const message: NonNullable<TelegramUpdate["message"]> = {
    messageId,
    chat: { id: chatId, type: chatType },
  };
  if (!omitText) message.text = text;
  if (!omitFrom) {
    message.from = { id: userId, isBot: false, firstName: "Tester" };
  }

  return { updateId, message };
}

describe("update handler", () => {
  it("resets the conversation and replies with onboarding on /start", async () => {
    const { sendMessage, respond, reset, handler } = setup();

    await handler(updateFrom({ text: "/start" }));

    expect(reset).toHaveBeenCalledWith(CONTEXT);
    expect(respond).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith({
      chatId: 777,
      text: replies.onboarding,
    });
    expect(replies.onboarding).toContain("authorised owner");
  });

  it("accepts /start with a payload or bot suffix", async () => {
    const { reset, handler } = setup();

    await handler(updateFrom({ text: "/start ref=abc" }));
    await handler(updateFrom({ text: "/start@roys_bot" }));

    expect(reset).toHaveBeenCalledTimes(2);
  });

  it("does not treat /starting as the start command", async () => {
    const { reset, respond, handler } = setup();

    await handler(updateFrom({ text: "/starting my day" }));

    expect(reset).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it("sends the assistant's answer to the owner's chat", async () => {
    const { sendMessage, respond, handler } = setup();

    await handler(updateFrom({ text: "draft an outreach message" }));

    expect(respond).toHaveBeenCalledWith(CONTEXT, "draft an outreach message", {
      updateId: 1,
      messageId: 1,
    });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith({
      chatId: 777,
      text: "AI answer",
    });
  });

  it("passes the Telegram update and message ids through to the assistant", async () => {
    const { respond, handler } = setup();

    await handler(updateFrom({ text: "hello", updateId: 555, messageId: 42 }));

    expect(respond).toHaveBeenCalledWith(CONTEXT, "hello", {
      updateId: 555,
      messageId: 42,
    });
  });

  it("chunks long answers to respect Telegram's 4096-character limit", async () => {
    const { sendMessage, respond, handler } = setup();
    const longAnswer = `${"Line of answer text. ".repeat(600)}END`;
    respond.mockResolvedValue(longAnswer);

    await handler(updateFrom({ text: "tell me more" }));

    const chunks = sendMessage.mock.calls.map((call) => call[0].text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(4096);
      expect(chunk.trim().length).toBeGreaterThan(0);
    }
    expect(chunks.join(" ")).toBe(longAnswer);
  });

  it("reports rate limiting honestly instead of inventing an answer", async () => {
    const { sendMessage, respond, handler } = setup();
    respond.mockRejectedValue(
      new GeminiError("rate limited", { code: "rate_limited", attempts: 3 }),
    );

    await handler(updateFrom({ text: "find me clients" }));

    expect(sendMessage).toHaveBeenCalledTimes(1);
    const reply = sendMessage.mock.calls[0]![0].text;
    expect(reply).toContain("rate-limited by Gemini");
    expect(reply).toContain("try again");
  });

  it("maps an authentication failure to an actionable message", async () => {
    const { sendMessage, respond, handler } = setup();
    respond.mockRejectedValue(
      new GeminiError("bad key", { code: "unauthenticated", status: 401 }),
    );

    await handler(updateFrom({ text: "hello" }));

    expect(sendMessage.mock.calls[0]![0].text).toContain("GEMINI_API_KEY");
  });

  it("maps an invalid request to an actionable message", async () => {
    const { sendMessage, respond, handler } = setup();
    respond.mockRejectedValue(
      new GeminiError("bad request", { code: "invalid_request", status: 400 }),
    );

    await handler(updateFrom({ text: "hello" }));

    const reply = sendMessage.mock.calls[0]![0].text;
    expect(reply).toContain("invalid");
    expect(reply).not.toContain("GEMINI_MODEL");
  });

  it("reports all-models-unavailable honestly with no invented answer", async () => {
    const { sendMessage, respond, handler, parsed } = setup();
    respond.mockRejectedValue(
      new GeminiError("No eligible free Gemini model is currently available", {
        code: "all_models_unavailable",
        attempts: 2,
        triedModels: ["gemini-a", "gemini-b"],
        reason: "gemini-a:quota_rpd, gemini-b:temporarily_unavailable",
      }),
    );

    await handler(updateFrom({ text: "draft real estate outreach" }));

    expect(sendMessage).toHaveBeenCalledTimes(1);
    const reply = sendMessage.mock.calls[0]![0].text;
    expect(reply).toContain("temporarily unavailable");
    expect(reply).toContain("/modelhealth");
    const failure = parsed().find(
      (line) => line.message === "assistant request failed",
    );
    expect(failure?.code).toBe("all_models_unavailable");
    expect(failure?.triedModels).toEqual(["gemini-a", "gemini-b"]);
  });

  it("serves the internal model-health report only to the owner", async () => {
    const report =
      "ROYS Gemini model health\nActive model: gemini-a\n- gemini-a [ACTIVE] | eligible | tools | available";
    const respond = vi.fn(async () => "AI answer");
    const reset = vi.fn(async () => {});
    const sendMessage = vi.fn(async () => {});
    const modelHealth = vi.fn(() => report);
    const handler = createUpdateHandler({
      env,
      api: { sendMessage, setWebhook: vi.fn(async () => {}) },
      logger: createLogger({ level: "debug", write: () => {} }),
      assistant: { respond, reset },
      modelHealth,
    });

    await handler(updateFrom({ text: "/modelhealth" }));
    expect(sendMessage).toHaveBeenCalledWith({ chatId: 777, text: report });
    expect(respond).not.toHaveBeenCalled();

    sendMessage.mockClear();
    await handler(updateFrom({ text: "/modelhealth", userId: 999999 }));
    expect(sendMessage).not.toHaveBeenCalled();
    expect(modelHealth).toHaveBeenCalledTimes(1);
  });

  it("logs the failure with its structured code and no content", async () => {
    const { respond, handler, parsed, lines } = setup();
    respond.mockRejectedValue(
      new GeminiError("timeout", { code: "timeout", attempts: 2 }),
    );

    await handler(updateFrom({ text: "SENSITIVE BRIEF" }));

    const failure = parsed().find(
      (line) => line.message === "assistant request failed",
    );
    expect(failure?.code).toBe("timeout");
    expect(failure?.chatId).toBe(777);
    expect(lines.join("\n")).not.toContain("SENSITIVE BRIEF");
  });

  it("reports a database failure during a turn honestly and logs metadata only", async () => {
    const { sendMessage, respond, handler, parsed, lines } = setup();
    respond.mockRejectedValue(
      new DatabaseError("unavailable", {
        operation: "appendMessages",
        attempts: 3,
        status: 503,
        cause: new Error("SENSITIVE DB DETAIL"),
      }),
    );

    await handler(updateFrom({ text: "SENSITIVE BRIEF", updateId: 99 }));

    expect(sendMessage).toHaveBeenCalledTimes(1);
    const reply = sendMessage.mock.calls[0]![0].text;
    expect(reply).toContain("memory database");
    expect(reply).toContain("nothing was saved");

    const failure = parsed().find(
      (line) => line.message === "assistant database operation failed",
    );
    expect(failure?.code).toBe("unavailable");
    expect(failure?.operation).toBe("appendMessages");
    expect(failure?.attempts).toBe(3);
    expect(failure?.status).toBe(503);
    expect(failure?.updateId).toBe(99);
    expect(failure?.chatId).toBe(777);

    const allLogs = lines.join("\n");
    expect(allLogs).not.toContain("SENSITIVE BRIEF");
    expect(allLogs).not.toContain("SENSITIVE DB DETAIL");
    expect(allLogs).not.toContain("503 response body");
  });

  it("maps database credential and schema errors to actionable messages", async () => {
    const { sendMessage, respond, handler } = setup();

    respond.mockRejectedValueOnce(
      new DatabaseError("unauthorised", {
        operation: "getHistory",
        status: 401,
      }),
    );
    await handler(updateFrom({ text: "hello" }));
    expect(sendMessage.mock.calls[0]![0].text).toContain(
      "SUPABASE_SERVICE_ROLE_KEY",
    );

    respond.mockRejectedValueOnce(
      new DatabaseError("schema", { operation: "getHistory" }),
    );
    await handler(updateFrom({ text: "hello" }));
    expect(sendMessage.mock.calls[1]![0].text).toContain("migrations");

    respond.mockRejectedValueOnce(
      new DatabaseError("timeout", { operation: "getHistory", attempts: 3 }),
    );
    await handler(updateFrom({ text: "hello" }));
    expect(sendMessage.mock.calls[2]![0].text).toContain("try again");
  });

  it("reports a database failure during /start reset without sending onboarding", async () => {
    const { sendMessage, reset, handler, parsed } = setup();
    reset.mockRejectedValue(
      new DatabaseError("connection", {
        operation: "clearConversation",
        attempts: 3,
        cause: new Error("SENSITIVE DB DETAIL"),
      }),
    );

    await handler(updateFrom({ text: "/start SENSITIVE", updateId: 12 }));

    expect(sendMessage).toHaveBeenCalledTimes(1);
    const reply = sendMessage.mock.calls[0]![0].text;
    expect(reply).not.toBe(replies.onboarding);
    expect(reply).toContain("memory database");
    expect(reply).toContain("nothing was saved");

    const failure = parsed().find(
      (line) => line.message === "conversation reset failed",
    );
    expect(failure?.code).toBe("connection");
    expect(failure?.operation).toBe("clearConversation");
    expect(failure?.attempts).toBe(3);
    expect(failure?.updateId).toBe(12);
  });

  it("propagates non-database reset failures", async () => {
    const { handler, reset } = setup();
    reset.mockRejectedValueOnce(new Error("unexpected reset bug"));

    await expect(handler(updateFrom({ text: "/start" }))).rejects.toThrow(
      "unexpected reset bug",
    );
  });

  it("lets Telegram API failures propagate for a webhook 500/retry", async () => {
    const { sendMessage, handler } = setup();
    sendMessage.mockRejectedValueOnce(new Error("telegram unavailable"));

    await expect(handler(updateFrom({ text: "/start" }))).rejects.toThrow(
      "telegram unavailable",
    );
  });

  it("silently blocks non-owner users and logs a warning", async () => {
    const { sendMessage, respond, handler, parsed } = setup();

    await handler(updateFrom({ text: "hello", userId: 999999 }));

    expect(sendMessage).not.toHaveBeenCalled();
    expect(respond).not.toHaveBeenCalled();
    const warnings = parsed().filter((l) => l.level === "warn");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toBe("unauthorised Telegram user blocked");
    expect(warnings[0]?.userId).toBe(999999);
  });

  it("blocks messages with no sender", async () => {
    const { sendMessage, respond, handler } = setup();

    await handler(updateFrom({ text: "/start", omitFrom: true }));

    expect(sendMessage).not.toHaveBeenCalled();
    expect(respond).not.toHaveBeenCalled();
  });

  it("ignores messages from group chats even when they are from the owner", async () => {
    const { sendMessage, respond, handler } = setup();

    await handler(updateFrom({ text: "hi", chatType: "supergroup" }));

    expect(sendMessage).not.toHaveBeenCalled();
    expect(respond).not.toHaveBeenCalled();
  });

  it("ignores non-text messages", async () => {
    const { sendMessage, respond, handler } = setup();

    await handler(updateFrom({ omitText: true }));

    expect(sendMessage).not.toHaveBeenCalled();
    expect(respond).not.toHaveBeenCalled();
  });

  it("ignores whitespace-only messages", async () => {
    const { sendMessage, respond, handler } = setup();

    await handler(updateFrom({ text: "   \n  " }));

    expect(sendMessage).not.toHaveBeenCalled();
    expect(respond).not.toHaveBeenCalled();
  });

  it("ignores updates that carry no message", async () => {
    const { sendMessage, respond, handler } = setup();

    await handler({ updateId: 5 });

    expect(sendMessage).not.toHaveBeenCalled();
    expect(respond).not.toHaveBeenCalled();
  });

  it("does not log message content", async () => {
    const { handler, lines } = setup();

    await handler(updateFrom({ text: "/start" }));
    await handler(updateFrom({ text: "super secret client details" }));

    const allLogs = lines.join("\n");
    expect(allLogs).not.toContain("super secret client details");
    expect(allLogs).not.toContain("AI answer");
  });
});
