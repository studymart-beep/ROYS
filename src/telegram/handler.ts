import type { Env } from "../config/env.js";
import type { Logger } from "../core/logger.js";
import { isAuthorisedOwner } from "../core/owner.js";
import type { TelegramApi } from "./api.js";
import type { TelegramMessage, TelegramUpdate } from "./update.js";

export const START_COMMAND = "/start";

const ONBOARDING_REPLY = [
  "Welcome to ROYS.",
  "",
  "You are connected as the authorised owner. This channel is private and",
  "restricted to your account.",
  "",
  "Available command: /start",
  "",
  "AI-powered research and outreach are not connected yet - they arrive in",
  "the next phase. Until then ROYS only acknowledges your messages.",
].join("\n");

const NOT_CONNECTED_REPLY =
  "ROYS received your message. The AI assistant is not connected yet - it " +
  "arrives in the next phase. Use /start to see what is available.";

export interface UpdateHandlerDeps {
  env: Pick<Env, "TELEGRAM_OWNER_ID">;
  api: TelegramApi;
  logger: Logger;
}

/**
 * Turn a verified Telegram update into actions.
 *
 * Safety rules, in order:
 * 1. Only plain text messages in private chats are considered.
 * 2. Only the configured owner may interact with ROYS; everyone else is
 *    ignored silently (no reply, so outsiders cannot probe the bot) and the
 *    attempt is logged.
 * 3. Replies are fixed templates - there is no AI model behind them yet.
 *
 * Errors from the Telegram API propagate so the webhook can answer 500 and
 * let Telegram retry.
 */
export function createUpdateHandler(
  deps: UpdateHandlerDeps,
): (update: TelegramUpdate) => Promise<void> {
  return async (update) => {
    const message = update.message;

    if (!message) {
      deps.logger.debug("ignoring update without a usable message", {
        updateId: update.updateId,
      });
      return;
    }

    if (message.chat.type !== "private") {
      deps.logger.debug("ignoring message from a non-private chat", {
        updateId: update.updateId,
        chatId: message.chat.id,
        chatType: message.chat.type,
      });
      return;
    }

    if (typeof message.text !== "string") {
      deps.logger.debug("ignoring non-text message", {
        updateId: update.updateId,
        chatId: message.chat.id,
      });
      return;
    }

    const userId = message.from?.id;
    if (userId === undefined || !isAuthorisedOwner(deps.env, userId)) {
      deps.logger.warn("unauthorised Telegram user blocked", {
        updateId: update.updateId,
        chatId: message.chat.id,
        userId: userId ?? "unknown",
      });
      return;
    }

    deps.logger.info("message from authorised owner", {
      updateId: update.updateId,
      chatId: message.chat.id,
      userId,
      isCommand: message.text.startsWith("/"),
    });

    const reply = message.text.startsWith(START_COMMAND)
      ? ONBOARDING_REPLY
      : NOT_CONNECTED_REPLY;

    await deps.api.sendMessage({ chatId: message.chat.id, text: reply });
  };
}

/** Exported for tests: the exact onboarding text sent for /start. */
export const replies = {
  onboarding: ONBOARDING_REPLY,
  notConnected: NOT_CONNECTED_REPLY,
} as const;

/** Type guard re-export so callers can narrow without importing update.ts. */
export type { TelegramMessage };
