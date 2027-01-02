import type { Assistant } from "../ai/assistant.js";
import type { ConversationContext } from "../ai/conversation.js";
import { toGeminiError, type GeminiError } from "../ai/errors.js";
import type { Env } from "../config/env.js";
import type { Logger } from "../core/logger.js";
import { isAuthorisedOwner } from "../core/owner.js";
import { DatabaseError } from "../db/errors.js";
import type { TelegramApi } from "./api.js";
import { splitTelegramMessage } from "./format.js";
import type { TelegramUpdate } from "./update.js";

export const START_COMMAND = "/start";
export const MODEL_HEALTH_COMMAND = "/modelhealth";

const ONBOARDING_REPLY = [
  "Welcome to ROYS.",
  "",
  "You are connected as the authorised owner. This channel is private and",
  "restricted to your account.",
  "",
  "Just talk to me in plain language - no commands needed. I am Royce",
  "Marketing's client-acquisition assistant. I can plan outreach, draft and",
  "improve messages, manage your CRM (companies, contacts, leads, notes),",
  "research public websites, run background tasks and schedules, and keep",
  "explicit long-term business memory across chats.",
  "",
  "Real web search is available only when a search provider key is configured;",
  "otherwise I will say so honestly. I cannot send emails/messages to third",
  "parties, make purchases or change ad accounts - those need owner action or",
  "an authorised integration, and I will never pretend otherwise.",
  "",
  "I verify tool results and never invent leads, contacts or research findings.",
  "",
  "/start resets our conversation from scratch.",
  "/modelhealth shows the Gemini model pool health report.",
].join("\n");

/**
 * Honest, code-driven failure messages. Never pretend an answer exists when
 * the model call failed.
 */
function friendlyGeminiError(error: GeminiError): string {
  switch (error.code) {
    case "rate_limited":
      return "ROYS is being rate-limited by Gemini right now. Please try again in a moment.";
    case "timeout":
      return "The AI request timed out. Please try again.";
    case "network":
      return "ROYS could not reach Gemini. Please check the connection and try again.";
    case "server_error":
      return "Gemini returned a server error. Please try again shortly.";
    case "unauthenticated":
      return "Gemini rejected the configured API key. Check GEMINI_API_KEY in the Render dashboard - a newly created authorization key can take up to a minute to activate.";
    case "invalid_request":
      return "Gemini rejected the request as invalid. Try rephrasing it; if it keeps happening, check /modelhealth.";
    case "all_models_unavailable":
      return "All eligible free Gemini models are temporarily unavailable or rate-limited, so ROYS cannot answer right now. Nothing was invented. Please try again later or check /modelhealth.";
    case "unknown":
      return "ROYS hit an unexpected error while thinking. Please try again.";
  }
}

/**
 * Honest database failure messages. The raw database error is never shown or
 * logged because PostgREST/PostgreSQL messages can echo stored row content.
 */
function friendlyDatabaseError(error: DatabaseError): string {
  switch (error.code) {
    case "connection":
    case "timeout":
    case "unavailable":
    case "rate_limited":
      return "ROYS could not reach its memory database right now, so nothing was saved. Please try again in a moment.";
    case "unauthorised":
      return "The memory database rejected ROYS's credentials. Check SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the Render dashboard.";
    case "schema":
      return "The memory database schema is missing or out of date. Apply the Supabase migrations, then try again.";
    case "conflict":
    case "invalid_input":
    case "not_found":
    case "unknown":
      return "ROYS hit a database error while handling that. Nothing was saved. Please try again.";
  }
}

function databaseLogFields(error: DatabaseError): Record<string, unknown> {
  return {
    code: error.code,
    operation: error.operation,
    attempts: error.attempts,
    ...(error.status !== undefined ? { status: error.status } : {}),
  };
}

/** "/start", "/start@bot" or "/start payload" - never a plain "/starting". */
function isStartCommand(text: string): boolean {
  return /^\/start(?:@[A-Za-z0-9_]+)?(?:\s|$)/.test(text);
}

function isModelHealthCommand(text: string): boolean {
  return /^\/(?:modelhealth|models)(?:@[A-Za-z0-9_]+)?(?:\s|$)/.test(text);
}

async function sendChunked(
  api: TelegramApi,
  chatId: number,
  text: string,
): Promise<void> {
  for (const chunk of splitTelegramMessage(text)) {
    await api.sendMessage({ chatId, text: chunk });
  }
}

export interface UpdateHandlerDeps {
  env: Pick<Env, "TELEGRAM_OWNER_ID">;
  api: TelegramApi;
  logger: Logger;
  assistant: Assistant;
  /** Owner-only internal model-health report callback. */
  modelHealth?: () => string;
}

/**
 * Turn a verified Telegram update into actions.
 *
 * Safety rules, in order:
 * 1. Only non-empty plain text messages in private chats are considered.
 * 2. Only the configured owner may interact with ROYS; everyone else is
 *    ignored silently (no reply, so outsiders cannot probe the bot) and the
 *    attempt is logged.
 * 3. `/start` resets the conversation and returns onboarding.
 * 4. Everything else goes to the assistant as natural language; replies are
 *    chunked to respect Telegram's 4096-character limit.
 *
 * Gemini and database failures are reported to the owner with an honest,
 * code-specific message - never a fabricated answer. Other errors propagate
 * so the webhook answers 500 and Telegram retries.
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

    const text = message.text;
    if (text.trim().length === 0) {
      deps.logger.debug("ignoring empty message", {
        updateId: update.updateId,
        chatId: message.chat.id,
      });
      return;
    }

    deps.logger.info("message from authorised owner", {
      updateId: update.updateId,
      chatId: message.chat.id,
      userId,
      isCommand: text.startsWith("/"),
      characterCount: text.length,
    });

    const chatId = message.chat.id;
    const context: ConversationContext = {
      ownerId: deps.env.TELEGRAM_OWNER_ID,
      chatId,
    };

    if (isStartCommand(text)) {
      try {
        await deps.assistant.reset(context);
      } catch (error) {
        if (error instanceof DatabaseError) {
          deps.logger.error("conversation reset failed", {
            updateId: update.updateId,
            chatId,
            ...databaseLogFields(error),
          });
          await deps.api.sendMessage({
            chatId,
            text: friendlyDatabaseError(error),
          });
          return;
        }
        throw error;
      }
      await sendChunked(deps.api, chatId, ONBOARDING_REPLY);
      return;
    }

    if (isModelHealthCommand(text)) {
      let report: string;
      try {
        report =
          deps.modelHealth?.() ??
          "Model health reporting is not configured on this instance.";
      } catch (error) {
        deps.logger.error("model health report failed", {
          updateId: update.updateId,
          chatId,
          error: error instanceof Error ? error.name : "unknown",
        });
        report =
          "The model health report could not be generated. Please check the server logs.";
      }
      await sendChunked(deps.api, chatId, report);
      return;
    }

    // Assistant failures are reported honestly; Telegram API failures
    // propagate so the webhook answers 500 and Telegram retries.
    let answer: string;
    try {
      answer = await deps.assistant.respond(context, text, {
        updateId: update.updateId,
        messageId: message.messageId,
      });
    } catch (error) {
      if (error instanceof DatabaseError) {
        deps.logger.error("assistant database operation failed", {
          updateId: update.updateId,
          chatId,
          ...databaseLogFields(error),
        });
        await deps.api.sendMessage({
          chatId,
          text: friendlyDatabaseError(error),
        });
        return;
      }

      const geminiError = toGeminiError(error);
      deps.logger.error("assistant request failed", {
        updateId: update.updateId,
        chatId,
        code: geminiError.code,
        status: geminiError.status,
        attempts: geminiError.attempts,
        ...(geminiError.reason !== undefined
          ? { reason: geminiError.reason }
          : {}),
        ...(geminiError.triedModels !== undefined
          ? { triedModels: geminiError.triedModels }
          : {}),
      });
      await deps.api.sendMessage({
        chatId,
        text: friendlyGeminiError(geminiError),
      });
      return;
    }

    await sendChunked(deps.api, chatId, answer);
  };
}

/** Exported for tests: the exact onboarding text sent for /start. */
export const replies = {
  onboarding: ONBOARDING_REPLY,
} as const;
