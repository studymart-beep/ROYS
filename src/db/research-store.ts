import type { RoysDatabase } from "./client.js";
import { DatabaseError, throwIfDatabaseError } from "./errors.js";
import { withDatabaseRetry, type RetryConfig } from "./retry.js";
import type {
  RecordResearchSourceInput,
  ResearchSourceRecord,
  ResearchSourceStore,
  ListResearchSourcesQuery,
} from "../research/types.js";

export interface SupabaseResearchStoreOptions {
  db: RoysDatabase;
  retry?: RetryConfig;
}

const RESEARCH_COLUMNS = [
  "id",
  "owner_id",
  "url",
  "title",
  "publisher",
  "retrieved_at",
  "http_status",
  "content_sha256",
  "excerpt",
  "metadata",
  "created_at",
].join(", ");

function schemaError(operation: string): DatabaseError {
  return new DatabaseError("schema", { operation, attempts: 1 });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, operation: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw schemaError(operation);
  }
  return value;
}

function nullableString(value: unknown, operation: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string") throw schemaError(operation);
  return value;
}

function nullableInteger(value: unknown, operation: string): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw schemaError(operation);
  }
  return value;
}

function parseSource(
  value: unknown,
  operation: string,
  expectedOwnerId: string,
): ResearchSourceRecord {
  if (!isRecord(value)) throw schemaError(operation);
  const ownerId = requireString(value.owner_id, operation);
  if (ownerId !== expectedOwnerId) throw schemaError(operation);
  if (!isRecord(value.metadata)) throw schemaError(operation);
  return {
    id: requireString(value.id, operation),
    ownerId,
    url: requireString(value.url, operation),
    title: nullableString(value.title, operation),
    publisher: nullableString(value.publisher, operation),
    retrievedAt: requireString(value.retrieved_at, operation),
    httpStatus: nullableInteger(value.http_status, operation),
    contentSha256: nullableString(value.content_sha256, operation),
    excerpt: nullableString(value.excerpt, operation),
    metadata: { ...value.metadata },
    createdAt: requireString(value.created_at, operation),
  };
}

function toRow(
  ownerId: string,
  input: RecordResearchSourceInput,
): Record<string, unknown> {
  return {
    owner_id: ownerId,
    url: input.url,
    title: input.title ?? null,
    publisher: input.publisher ?? null,
    retrieved_at: input.retrievedAt,
    http_status: input.httpStatus ?? null,
    content_sha256: input.contentSha256 ?? null,
    excerpt: input.excerpt ?? null,
    metadata: input.metadata ?? {},
  };
}

export function createSupabaseResearchStore(
  options: SupabaseResearchStoreOptions,
): ResearchSourceStore {
  const { db, retry } = options;

  return {
    async upsertSource(ownerId, input) {
      const operation = "upsertResearchSource";
      return withDatabaseRetry(
        async () => {
          const response = await db
            .from("research_sources")
            .upsert(toRow(ownerId, input), { onConflict: "owner_id,url" })
            .select(RESEARCH_COLUMNS)
            .retry(false);
          throwIfDatabaseError(response, operation);
          const data: unknown = response.data;
          const row = Array.isArray(data) ? data[0] : data;
          return parseSource(row, operation, ownerId);
        },
        { ...retry, operation },
      );
    },

    async listSources(ownerId, query: ListResearchSourcesQuery) {
      const operation = "listResearchSources";
      return withDatabaseRetry(
        async () => {
          // Fetch a bounded recent window and filter in memory so query text
          // can never inject PostgREST filter syntax.
          const fetchLimit =
            query.query !== undefined
              ? Math.min(200, query.limit * 4 + 20)
              : query.limit;
          const response = await db
            .from("research_sources")
            .select(RESEARCH_COLUMNS)
            .eq("owner_id", ownerId)
            .order("retrieved_at", { ascending: false })
            .order("id", { ascending: true })
            .limit(fetchLimit)
            .retry(false);
          throwIfDatabaseError(response, operation);
          if (!Array.isArray(response.data)) throw schemaError(operation);
          let records = response.data.map((row) =>
            parseSource(row, operation, ownerId),
          );
          if (query.query !== undefined) {
            const needle = query.query.toLowerCase();
            records = records.filter((record) =>
              [
                record.url,
                record.title ?? "",
                record.publisher ?? "",
                record.excerpt ?? "",
              ]
                .join(" ")
                .toLowerCase()
                .includes(needle),
            );
          }
          return records.slice(0, query.limit);
        },
        { ...retry, operation },
      );
    },
  };
}
