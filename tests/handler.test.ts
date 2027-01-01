import { describe, expect, it, vi } from "vitest";
import { createLogger } from "../src/core/logger.js";
import { createUpdateHandler, replies } from "../src/telegram/handler.js";
import type { TelegramApi } from "../src/telegram/api.js";
import type { TelegramUpdate } from "../src/telegram/update.js";

const OWNER_ID = 123456789;
const env = { TELEGRAM_OWNER_ID: String(OWNER_ID) };

function setup() {
  const sendMessage = vi.fn(
    async (_params: { chatId: number | string; text: string }) => {},
  );
  const setWebhook = vi.fn(async () => {});
  const api: TelegramApi = { sendMessage, setWebhook };
  const lines: string[] = [];
  const logger = createLogger({ level: "debug", write: (l) => lines.push(l) });
  const handler = createUpdateHandler({ env, api, logger });

  const parsed = () =>
    lines.map((l) => JSON.parse(l) as Record<string, unknown>);

  return { api, sendMessage, handler, lines, parsed };
}

function updateFrom(
  overrides: {
    text?: string;
    omitText?: boolean;
    userId?: number;
    omitFrom?: boolean;
    chatType?: string;
    chatId?: number;
  } = {},
): TelegramUpdate {
  const {
    text = "/start",
    omitText = false,
    userId = OWNER_ID,
    omitFrom = false,
    chatType = "private",
    chatId = 777,
  } = overrides;

  const message: NonNullable<TelegramUpdate["message"]> = {
    messageId: 1,
    chat: { id: chatId, type: chatType },
  };
  if (!omitText) message.text = text;
  if (!omitFrom) {
    message.from = { id: userId, isBot: false, firstName: "Tester" };
  }

  return { updateId: 1, message };
}

describe("update handler", () => {
  it("replies to the owner's /start with the onboarding message", async () => {
    const { sendMessage, handler } = setup();

    await handler(updateFrom({ text: "/start" }));

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith({
      chatId: 777,
      text: replies.onboarding,
    });
    expect(replies.onboarding).toContain("authorised owner");
  });

  it("replies to the owner's ordinary text with an honest fallback", async () => {
    const { sendMessage, handler } = setup();

    await handler(updateFrom({ text: "find me some leads" }));

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith({
      chatId: 777,
      text: replies.notConnected,
    });
    // The reply must not pretend an AI model produced it.
    expect(replies.notConnected).toContain("not connected yet");
  });

  it("silently blocks non-owner users and logs a warning", async () => {
    const { sendMessage, handler, parsed } = setup();

    await handler(updateFrom({ text: "/start", userId: 999999 }));

    expect(sendMessage).not.toHaveBeenCalled();
    const warnings = parsed().filter((l) => l.level === "warn");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toBe("unauthorised Telegram user blocked");
    expect(warnings[0]?.userId).toBe(999999);
  });

  it("blocks messages with no sender", async () => {
    const { sendMessage, handler } = setup();

    await handler(updateFrom({ text: "/start", omitFrom: true }));

    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("ignores messages from group chats even when they are from the owner", async () => {
    const { sendMessage, handler } = setup();

    await handler(updateFrom({ text: "/start", chatType: "supergroup" }));

    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("ignores non-text messages", async () => {
    const { sendMessage, handler } = setup();

    await handler(updateFrom({ omitText: true }));

    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("ignores updates that carry no message", async () => {
    const { sendMessage, handler } = setup();

    await handler({ updateId: 5 });

    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("lets Telegram API failures propagate for a webhook 500/retry", async () => {
    const { sendMessage, handler } = setup();
    sendMessage.mockRejectedValueOnce(new Error("telegram unavailable"));

    await expect(handler(updateFrom({ text: "/start" }))).rejects.toThrow(
      "telegram unavailable",
    );
  });

  it("does not log message content", async () => {
    const { handler, lines } = setup();

    await handler(updateFrom({ text: "/start" }));
    await handler(updateFrom({ text: "super secret client details" }));

    const allLogs = lines.join("\n");
    expect(allLogs).not.toContain("super secret client details");
  });
});
