import type { AiMessage } from "./types.js";

/**
 * Conversation context management.
 *
 * `ConversationStore` is async because production uses the Supabase-backed
 * implementation in `src/db/conversation-store.ts`. The in-memory store is
 * kept for unit tests only and is never wired into production.
 *
 * Context carries the owner id so the interface is ready for multi-user
 * support while the Telegram handler continues to enforce the single-owner
 * gate. Only text turns are persisted; tool call/result parts are ephemeral
 * and live for the duration of a single request.
 */
export interface ConversationContext {
  ownerId: string;
  chatId: number;
}

export interface ConversationTurnMetadata {
  /** Telegram update id, used for idempotent persistence and retry reuse. */
  updateId?: number;
  /** Telegram message id of the incoming owner message. */
  messageId?: number;
}

export interface ConversationStore {
  /** Text history for a chat, oldest first. */
  getHistory(context: ConversationContext): Promise<AiMessage[]>;
  /** Append text messages to a chat's history. */
  append(
    context: ConversationContext,
    messages: AiMessage[],
    metadata?: ConversationTurnMetadata,
  ): Promise<void>;
  /** Drop all history for a chat (used by /start). */
  clear(context: ConversationContext): Promise<void>;
  /**
   * Look up an already-persisted assistant reply for a Telegram update.
   * Optional so simple test stores need not implement retry reuse.
   */
  findReplyForUpdate?(
    context: ConversationContext,
    updateId: number,
  ): Promise<string | null>;
}

export interface InMemoryStoreOptions {
  /**
   * Maximum number of messages kept per chat. The oldest are dropped first,
   * bounding both token usage and memory.
   */
  maxMessages: number;
}

/** Keep only text messages - the store never persists tool-only turns. */
function isTextMessage(message: AiMessage): boolean {
  return message.parts.some((part) => part.type === "text");
}

function extractText(message: AiMessage): string {
  return message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");
}

function contextKey(context: ConversationContext): string {
  return JSON.stringify([context.ownerId, String(context.chatId)]);
}

export function createInMemoryConversationStore(
  options: InMemoryStoreOptions,
): ConversationStore {
  if (!Number.isInteger(options.maxMessages) || options.maxMessages < 2) {
    throw new Error("maxMessages must be an integer >= 2");
  }

  const histories = new Map<string, AiMessage[]>();
  const replies = new Map<string, string>();
  const recordedUpdates = new Set<string>();

  const updateKey = (key: string, updateId: number): string =>
    `${key}\u0000${updateId}`;

  return {
    async getHistory(context) {
      // Return a copy: callers build on history without mutating the store.
      return [...(histories.get(contextKey(context)) ?? [])];
    },

    async append(context, messages, metadata) {
      const key = contextKey(context);
      const turnKey =
        metadata?.updateId !== undefined
          ? updateKey(key, metadata.updateId)
          : undefined;

      if (turnKey !== undefined && recordedUpdates.has(turnKey)) return;

      const textMessages = messages.filter(isTextMessage);
      if (textMessages.length === 0) return;

      const current = histories.get(key) ?? [];
      const next = [...current, ...textMessages];
      histories.set(
        key,
        next.length > options.maxMessages
          ? next.slice(next.length - options.maxMessages)
          : next,
      );

      if (turnKey !== undefined) {
        recordedUpdates.add(turnKey);
        for (const message of textMessages) {
          if (message.role !== "model") continue;
          const text = extractText(message);
          if (text.length > 0) replies.set(turnKey, text);
        }
      }
    },

    async clear(context) {
      const key = contextKey(context);
      histories.delete(key);
      const prefix = `${key}\u0000`;
      for (const replyKey of [...replies.keys()]) {
        if (replyKey.startsWith(prefix)) replies.delete(replyKey);
      }
      for (const turnKey of [...recordedUpdates]) {
        if (turnKey.startsWith(prefix)) recordedUpdates.delete(turnKey);
      }
    },

    async findReplyForUpdate(context, updateId) {
      return replies.get(updateKey(contextKey(context), updateId)) ?? null;
    },
  };
}
