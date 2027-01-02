import { ensureTelegramConversation } from "../db/conversation-store.js";
import type { RoysDatabase } from "../db/client.js";
import { DatabaseError, throwIfDatabaseError } from "../db/errors.js";
import { withDatabaseRetry, type RetryConfig } from "../db/retry.js";
import {
  MEMORY_KINDS,
  type ArchiveMemoryRecord,
  type MemoryKind,
  type MemoryRecord,
  type MemoryStore,
  type RecallMemoryQuery,
  type RememberMemoryRecord,
  type UpdateMemoryRecord,
} from "./types.js";

export interface SupabaseMemoryStoreOptions {
  db: RoysDatabase;
  retry?: RetryConfig;
}

const MEMORY_COLUMNS = [
  "id",
  "owner_id",
  "kind",
  "title",
  "content",
  "status",
  "metadata",
  "dedupe_key",
  "is_active",
  "archived_at",
  "source_conversation_id",
  "source_update_id",
  "source_telegram_message_id",
  "created_at",
  "updated_at",
].join(", ");

function invalidInput(operation: string): DatabaseError {
  return new DatabaseError("invalid_input", { operation, attempts: 1 });
}

function schemaError(operation: string): DatabaseError {
  return new DatabaseError("schema", { operation, attempts: 1 });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMemoryKind(value: unknown): value is MemoryKind {
  return (
    typeof value === "string" &&
    (MEMORY_KINDS as readonly string[]).includes(value)
  );
}

function requireOwnerId(ownerId: string, operation: string): void {
  if (
    typeof ownerId !== "string" ||
    ownerId.length < 1 ||
    ownerId.length > 128 ||
    ownerId.trim() !== ownerId
  ) {
    throw invalidInput(operation);
  }
}

function requireString(value: unknown, operation: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw schemaError(operation);
  }
  return value;
}

function requireNullableString(
  value: unknown,
  operation: string,
): string | null {
  if (value === null) return null;
  if (typeof value !== "string") throw schemaError(operation);
  return value;
}

function requireNullableNonNegativeInteger(
  value: unknown,
  operation: string,
): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw schemaError(operation);
  }
  return value;
}

function parseMemoryRecord(
  value: unknown,
  operation: string,
  expectedOwnerId: string,
): MemoryRecord {
  if (!isRecord(value)) throw schemaError(operation);

  const id = requireString(value.id, operation);
  const ownerId = requireString(value.owner_id, operation);
  if (ownerId !== expectedOwnerId) throw schemaError(operation);

  if (!isMemoryKind(value.kind)) throw schemaError(operation);
  if (typeof value.is_active !== "boolean") throw schemaError(operation);
  if (!isRecord(value.metadata)) throw schemaError(operation);

  return {
    id,
    ownerId,
    kind: value.kind,
    title: requireNullableString(value.title, operation),
    content: requireString(value.content, operation),
    status: requireNullableString(value.status, operation),
    metadata: { ...value.metadata },
    dedupeKey: requireNullableString(value.dedupe_key, operation),
    isActive: value.is_active,
    archivedAt: requireNullableString(value.archived_at, operation),
    sourceConversationId: requireNullableString(
      value.source_conversation_id,
      operation,
    ),
    sourceUpdateId: requireNullableNonNegativeInteger(
      value.source_update_id,
      operation,
    ),
    sourceTelegramMessageId: requireNullableNonNegativeInteger(
      value.source_telegram_message_id,
      operation,
    ),
    createdAt: requireString(value.created_at, operation),
    updatedAt: requireString(value.updated_at, operation),
  };
}

function normalizeRpcPayload(data: unknown): unknown {
  if (Array.isArray(data) && data.length === 1) return data[0];
  return data;
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

export function createSupabaseMemoryStore(
  options: SupabaseMemoryStoreOptions,
): MemoryStore {
  const { db, retry } = options;

  return {
    async remember(input: RememberMemoryRecord): Promise<MemoryRecord> {
      const operation = "rememberMemory";
      requireOwnerId(input.ownerId, operation);
      if (
        input.id.length === 0 ||
        input.eventIdempotencyKey.length === 0 ||
        input.content.trim().length === 0
      ) {
        throw invalidInput(operation);
      }

      let sourceConversationId: string | null = null;
      if (input.source?.chatId !== undefined) {
        sourceConversationId = await ensureTelegramConversation(
          db,
          input.ownerId,
          input.source.chatId,
          retry,
        );
      }

      return withDatabaseRetry(
        async () => {
          const response = await db
            .rpc("remember_memory", {
              p_memory_id: input.id,
              p_owner_id: input.ownerId,
              p_kind: input.kind,
              p_content: input.content,
              p_title: input.title,
              p_status: input.status,
              p_metadata: input.metadata,
              p_dedupe_key: input.dedupeKey,
              p_source_conversation_id: sourceConversationId,
              p_source_update_id: input.source?.updateId ?? null,
              p_source_telegram_message_id: input.source?.messageId ?? null,
              p_event_idempotency_key: input.eventIdempotencyKey,
            })
            .retry(false);
          throwIfDatabaseError(response, operation);
          return parseMemoryRecord(
            normalizeRpcPayload(response.data),
            operation,
            input.ownerId,
          );
        },
        { ...retry, operation },
      );
    },

    async recall(query: RecallMemoryQuery): Promise<MemoryRecord[]> {
      const operation = "recallMemories";
      requireOwnerId(query.ownerId, operation);
      if (
        !Number.isInteger(query.limit) ||
        query.limit < 1 ||
        query.limit > 50
      ) {
        throw invalidInput(operation);
      }
      if (query.kind !== undefined && !isMemoryKind(query.kind)) {
        throw invalidInput(operation);
      }
      if (query.query !== undefined && query.query.trim().length === 0) {
        throw invalidInput(operation);
      }

      const rows = await withDatabaseRetry(
        async () => {
          let request = db
            .from("user_memories")
            .select(MEMORY_COLUMNS)
            .eq("owner_id", query.ownerId);

          if (!query.includeArchived) {
            request = request.eq("is_active", true);
          }
          if (query.kind !== undefined) {
            request = request.eq("kind", query.kind);
          }
          if (query.query !== undefined) {
            request = request.ilike(
              "content",
              `%${escapeLikePattern(query.query)}%`,
            );
          }

          const response = await request
            .order("updated_at", { ascending: false })
            .order("id", { ascending: true })
            .limit(query.limit)
            .retry(false);
          throwIfDatabaseError(response, operation);

          const data = response.data as unknown;
          if (!Array.isArray(data)) throw schemaError(operation);
          return data;
        },
        { ...retry, operation },
      );

      return rows.map((row) =>
        parseMemoryRecord(row, operation, query.ownerId),
      );
    },

    async update(input: UpdateMemoryRecord): Promise<MemoryRecord | null> {
      const operation = "updateMemory";
      requireOwnerId(input.ownerId, operation);
      if (
        input.memoryId.length === 0 ||
        input.eventIdempotencyKey.length === 0
      ) {
        throw invalidInput(operation);
      }
      if (input.kind !== undefined && !isMemoryKind(input.kind)) {
        throw invalidInput(operation);
      }
      if (input.content !== undefined && input.content.trim().length === 0) {
        throw invalidInput(operation);
      }

      return withDatabaseRetry(
        async () => {
          const response = await db
            .rpc("update_memory", {
              p_owner_id: input.ownerId,
              p_memory_id: input.memoryId,
              p_kind: input.kind ?? null,
              p_content: input.content ?? null,
              p_title: input.title ?? null,
              p_status: input.status ?? null,
              p_metadata: input.metadata ?? null,
              p_dedupe_key: input.dedupeKey ?? null,
              p_event_idempotency_key: input.eventIdempotencyKey,
            })
            .retry(false);
          throwIfDatabaseError(response, operation);

          const data = normalizeRpcPayload(response.data);
          if (data === null) return null;
          return parseMemoryRecord(data, operation, input.ownerId);
        },
        { ...retry, operation },
      );
    },

    async archive(input: ArchiveMemoryRecord): Promise<MemoryRecord | null> {
      const operation = "archiveMemory";
      requireOwnerId(input.ownerId, operation);
      if (
        input.memoryId.length === 0 ||
        input.eventIdempotencyKey.length === 0
      ) {
        throw invalidInput(operation);
      }

      return withDatabaseRetry(
        async () => {
          const response = await db
            .rpc("archive_memory", {
              p_owner_id: input.ownerId,
              p_memory_id: input.memoryId,
              p_event_idempotency_key: input.eventIdempotencyKey,
            })
            .retry(false);
          throwIfDatabaseError(response, operation);

          const data = normalizeRpcPayload(response.data);
          if (data === null) return null;
          return parseMemoryRecord(data, operation, input.ownerId);
        },
        { ...retry, operation },
      );
    },
  };
}
