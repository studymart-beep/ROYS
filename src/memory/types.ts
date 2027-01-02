/**
 * Long-term memory domain types.
 *
 * Long-term memories are deliberately separate from raw conversation history:
 * they are only written through explicit, validated memory operations (the
 * assistant's memory tools), never by copying every message automatically.
 */

export const MEMORY_KINDS = [
  "instruction",
  "preference",
  "business_info",
  "decision",
  "strategy",
  "lead",
  "outreach_draft",
  "outreach_outcome",
  "research_finding",
  "customer",
  "prospect",
  "campaign",
  "offer",
  "competitor",
  "market_research",
  "task_summary",
] as const;

export type MemoryKind = (typeof MEMORY_KINDS)[number];

export interface MemorySource {
  /** Telegram chat id (private owner chat). */
  chatId?: number;
  /** Telegram update id that produced the memory. */
  updateId?: number;
  /** Telegram message id that produced the memory. */
  messageId?: number;
}

export interface MemoryRecord {
  id: string;
  ownerId: string;
  kind: MemoryKind;
  title: string | null;
  content: string;
  status: string | null;
  metadata: Record<string, unknown>;
  dedupeKey: string | null;
  isActive: boolean;
  archivedAt: string | null;
  sourceConversationId: string | null;
  sourceUpdateId: number | null;
  sourceTelegramMessageId: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface RememberMemoryRecord {
  id: string;
  ownerId: string;
  kind: MemoryKind;
  content: string;
  title: string | null;
  status: string | null;
  metadata: Record<string, unknown>;
  dedupeKey: string | null;
  source?: MemorySource;
  eventIdempotencyKey: string;
}

export interface RecallMemoryQuery {
  ownerId: string;
  kind?: MemoryKind;
  query?: string;
  limit: number;
  includeArchived: boolean;
}

export interface ArchiveMemoryRecord {
  ownerId: string;
  memoryId: string;
  eventIdempotencyKey: string;
}

export interface UpdateMemoryRecord {
  ownerId: string;
  memoryId: string;
  kind?: MemoryKind;
  content?: string;
  title?: string;
  status?: string;
  metadata?: Record<string, unknown>;
  dedupeKey?: string;
  eventIdempotencyKey: string;
}

/**
 * Storage abstraction. The production implementation is Supabase-backed;
 * keeping the service dependent on this interface makes memory validation
 * and retrieval rules independently testable.
 */
export interface MemoryStore {
  remember(input: RememberMemoryRecord): Promise<MemoryRecord>;
  recall(query: RecallMemoryQuery): Promise<MemoryRecord[]>;
  archive(input: ArchiveMemoryRecord): Promise<MemoryRecord | null>;
  update(input: UpdateMemoryRecord): Promise<MemoryRecord | null>;
}

export interface MemoryService {
  /** Validate and persist one explicitly requested memory. */
  remember(
    ownerId: string,
    input: unknown,
    source?: MemorySource,
  ): Promise<MemoryRecord>;
  /** Retrieve active (or optionally archived) memories for one owner. */
  recall(ownerId: string, query?: unknown): Promise<MemoryRecord[]>;
  /** Correct/update one memory owned by the given owner; null if not found. */
  update(ownerId: string, input: unknown): Promise<MemoryRecord | null>;
  /** Archive one memory owned by the given owner; null when not found. */
  archive(ownerId: string, memoryId: string): Promise<MemoryRecord | null>;
}
