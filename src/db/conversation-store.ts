import type {
  ConversationContext,
  ConversationStore,
  ConversationTurnMetadata,
} from "../ai/conversation.js";
import type { AiMessage, AiRole } from "../ai/types.js";
import type { RoysDatabase } from "./client.js";
import { DatabaseError, throwIfDatabaseError } from "./errors.js";
import { withDatabaseRetry, type RetryConfig } from "./retry.js";

export const TELEGRAM_CHANNEL = "telegram";

export interface SupabaseConversationStoreOptions {
  db: RoysDatabase;
  /** Maximum recent messages returned for Gemini context. */
  maxMessages: number;
  retry?: RetryConfig;
}

function invalidInput(operation: string): DatabaseError {
  return new DatabaseError("invalid_input", { operation, attempts: 1 });
}

function schemaError(operation: string): DatabaseError {
  return new DatabaseError("schema", { operation, attempts: 1 });
}

function assertContext(context: ConversationContext, operation: string): void {
  if (
    typeof context.ownerId !== "string" ||
    context.ownerId.length < 1 ||
    context.ownerId.length > 128 ||
    context.ownerId.trim() !== context.ownerId
  ) {
    throw invalidInput(operation);
  }
  if (!Number.isSafeInteger(context.chatId)) {
    throw invalidInput(operation);
  }
  const chatId = String(context.chatId);
  if (chatId.length < 1 || chatId.length > 128) {
    throw invalidInput(operation);
  }
}

function assertNonNegativeInteger(
  value: number | undefined,
  operation: string,
): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
    throw invalidInput(operation);
  }
}

function extractTextContent(message: AiMessage): string {
  return message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");
}

function isAiRole(value: unknown): value is AiRole {
  return value === "user" || value === "model";
}

async function findConversationId(
  db: RoysDatabase,
  ownerId: string,
  chatId: number,
  retry: RetryConfig | undefined,
  operation: string,
): Promise<string | null> {
  return withDatabaseRetry(
    async () => {
      const response = await db
        .from("conversations")
        .select("id")
        .eq("owner_id", ownerId)
        .eq("channel", TELEGRAM_CHANNEL)
        .eq("external_chat_id", String(chatId))
        .maybeSingle()
        .retry(false);
      throwIfDatabaseError(response, operation);

      const row = response.data as { id?: unknown } | null;
      if (row === null) return null;
      if (
        typeof row !== "object" ||
        typeof row.id !== "string" ||
        row.id === ""
      ) {
        throw schemaError(operation);
      }
      return row.id;
    },
    { ...retry, operation },
  );
}

/**
 * Find or create the single conversation row for an owner+Telegram chat.
 * Safe under concurrency thanks to the unique
 * (owner_id, channel, external_chat_id) constraint and merge upsert.
 */
export async function ensureTelegramConversation(
  db: RoysDatabase,
  ownerId: string,
  chatId: number,
  retry: RetryConfig = {},
): Promise<string> {
  const operation = "ensureConversation";
  return withDatabaseRetry(
    async () => {
      const response = await db
        .from("conversations")
        .upsert(
          {
            owner_id: ownerId,
            channel: TELEGRAM_CHANNEL,
            external_chat_id: String(chatId),
          },
          { onConflict: "owner_id,channel,external_chat_id" },
        )
        .select("id")
        .retry(false);
      throwIfDatabaseError(response, operation);

      const rows = response.data as unknown;
      if (!Array.isArray(rows) || rows.length === 0) {
        throw schemaError(operation);
      }
      const first = rows[0] as { id?: unknown } | undefined;
      if (!first || typeof first.id !== "string" || first.id === "") {
        throw schemaError(operation);
      }
      return first.id;
    },
    { ...retry, operation },
  );
}

export function createSupabaseConversationStore(
  options: SupabaseConversationStoreOptions,
): ConversationStore {
  if (!Number.isInteger(options.maxMessages) || options.maxMessages < 2) {
    throw new Error("maxMessages must be an integer >= 2");
  }

  const { db, maxMessages, retry } = options;

  return {
    async getHistory(context) {
      const operation = "getHistory";
      assertContext(context, operation);

      const conversationId = await findConversationId(
        db,
        context.ownerId,
        context.chatId,
        retry,
        operation,
      );
      if (conversationId === null) return [];

      const rows = await withDatabaseRetry(
        async () => {
          const response = await db
            .from("conversation_messages")
            .select("role, content")
            .eq("conversation_id", conversationId)
            .eq("owner_id", context.ownerId)
            .order("sequence", { ascending: false })
            .limit(maxMessages)
            .retry(false);
          throwIfDatabaseError(response, operation);

          const data = response.data as unknown;
          if (!Array.isArray(data)) throw schemaError(operation);
          return data;
        },
        { ...retry, operation },
      );

      // Newest-first fetch reversed to chronological (oldest-first) order.
      return rows.reverse().map((row) => {
        if (typeof row !== "object" || row === null) {
          throw schemaError(operation);
        }
        const { role, content } = row as { role?: unknown; content?: unknown };
        if (!isAiRole(role) || typeof content !== "string") {
          throw schemaError(operation);
        }
        return {
          role,
          parts: [{ type: "text" as const, text: content }],
        };
      });
    },

    async append(
      context: ConversationContext,
      messages: AiMessage[],
      metadata?: ConversationTurnMetadata,
    ) {
      const operation = "appendMessages";
      assertContext(context, operation);
      assertNonNegativeInteger(metadata?.updateId, operation);
      assertNonNegativeInteger(metadata?.messageId, operation);

      const textMessages = messages
        .map((message) => ({
          role: message.role,
          content: extractTextContent(message),
        }))
        .filter(
          (message) =>
            isAiRole(message.role) && message.content.trim().length > 0,
        );
      if (textMessages.length === 0) return;

      const conversationId = await ensureTelegramConversation(
        db,
        context.ownerId,
        context.chatId,
        retry,
      );

      const rows = textMessages.map((message) => ({
        conversation_id: conversationId,
        owner_id: context.ownerId,
        role: message.role,
        content: message.content,
        telegram_update_id: metadata?.updateId ?? null,
        telegram_message_id:
          message.role === "user" ? (metadata?.messageId ?? null) : null,
      }));

      await withDatabaseRetry(
        async () => {
          const response = await db
            .from("conversation_messages")
            .upsert(rows, {
              onConflict: "conversation_id,telegram_update_id,role",
              ignoreDuplicates: true,
            })
            .retry(false);
          throwIfDatabaseError(response, operation);
        },
        { ...retry, operation },
      );
    },

    async clear(context) {
      const operation = "clearConversation";
      assertContext(context, operation);

      const conversationId = await findConversationId(
        db,
        context.ownerId,
        context.chatId,
        retry,
        operation,
      );
      if (conversationId === null) return;

      await withDatabaseRetry(
        async () => {
          const response = await db
            .from("conversation_messages")
            .delete()
            .eq("conversation_id", conversationId)
            .eq("owner_id", context.ownerId)
            .retry(false);
          throwIfDatabaseError(response, operation);
        },
        { ...retry, operation },
      );
    },

    async findReplyForUpdate(context, updateId) {
      const operation = "findReplyForUpdate";
      assertContext(context, operation);
      assertNonNegativeInteger(updateId, operation);

      const conversationId = await findConversationId(
        db,
        context.ownerId,
        context.chatId,
        retry,
        operation,
      );
      if (conversationId === null) return null;

      return withDatabaseRetry(
        async () => {
          const response = await db
            .from("conversation_messages")
            .select("content")
            .eq("conversation_id", conversationId)
            .eq("owner_id", context.ownerId)
            .eq("telegram_update_id", updateId)
            .eq("role", "model")
            .limit(1)
            .maybeSingle()
            .retry(false);
          throwIfDatabaseError(response, operation);

          const row = response.data as { content?: unknown } | null;
          if (row === null) return null;
          if (
            typeof row !== "object" ||
            typeof row.content !== "string" ||
            row.content.trim().length === 0
          ) {
            throw schemaError(operation);
          }
          return row.content;
        },
        { ...retry, operation },
      );
    },
  };
}
