import type { AiMessage } from "./types.js";

/**
 * Conversation context management.
 *
 * `ConversationStore` is intentionally async so a Supabase-backed
 * implementation can replace the in-memory one later without changing any
 * caller. No database schema is defined here - that lands with the memory
 * feature, not before it.
 *
 * Only text turns are persisted; tool call/result parts are ephemeral and
 * live for the duration of a single request.
 */
export interface ConversationStore {
  /** Text history for a chat, oldest first. */
  getHistory(chatId: number): Promise<AiMessage[]>;
  /** Append text messages to a chat's history. */
  append(chatId: number, messages: AiMessage[]): Promise<void>;
  /** Drop all history for a chat (used by /start). */
  clear(chatId: number): Promise<void>;
}

export interface InMemoryStoreOptions {
  /**
   * Maximum number of messages kept per chat. The oldest are dropped first,
   * bounding both token usage and memory.
   */
  maxMessages: number;
}

/** Keep only text messages - the store never mutates tool transcripts. */
function isTextMessage(message: AiMessage): boolean {
  return message.parts.some((part) => part.type === "text");
}

export function createInMemoryConversationStore(
  options: InMemoryStoreOptions,
): ConversationStore {
  if (!Number.isInteger(options.maxMessages) || options.maxMessages < 2) {
    throw new Error("maxMessages must be an integer >= 2");
  }

  const histories = new Map<number, AiMessage[]>();

  return {
    async getHistory(chatId) {
      // Return a copy: callers build on history without mutating the store.
      return [...(histories.get(chatId) ?? [])];
    },

    async append(chatId, messages) {
      const textMessages = messages.filter(isTextMessage);
      if (textMessages.length === 0) return;

      const current = histories.get(chatId) ?? [];
      const next = [...current, ...textMessages];
      histories.set(
        chatId,
        next.length > options.maxMessages
          ? next.slice(next.length - options.maxMessages)
          : next,
      );
    },

    async clear(chatId) {
      histories.delete(chatId);
    },
  };
}
