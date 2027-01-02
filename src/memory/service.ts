import { randomUUID } from "node:crypto";
import { z } from "zod";
import { MEMORY_KINDS, type MemoryService, type MemoryStore } from "./types.js";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ownerIdSchema = z.string().trim().min(1).max(128);

const safeNonNegativeInteger = z
  .number()
  .int()
  .nonnegative()
  .refine(Number.isSafeInteger, "must be a safe integer");

const sourceSchema = z.object({
  chatId: safeNonNegativeInteger.optional(),
  updateId: safeNonNegativeInteger.optional(),
  messageId: safeNonNegativeInteger.optional(),
});

const metadataSchema = z
  .record(z.string(), z.unknown())
  .refine((value) => Object.keys(value).length <= 50, {
    message: "must have at most 50 keys",
  })
  .refine(
    (value) => {
      try {
        return Buffer.byteLength(JSON.stringify(value), "utf8") <= 8192;
      } catch {
        return false;
      }
    },
    { message: "must be JSON-serializable and at most 8192 bytes" },
  );

const rememberRequestSchema = z.object({
  kind: z.enum(MEMORY_KINDS),
  content: z.string().trim().min(1).max(20000),
  title: z.string().trim().min(1).max(200).optional(),
  status: z.string().trim().min(1).max(100).optional(),
  metadata: metadataSchema.optional(),
  dedupeKey: z
    .string()
    .trim()
    .regex(
      /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/,
      "must be 1-200 characters of letters, digits, dot, underscore, colon or hyphen",
    )
    .optional(),
});

const recallQuerySchema = z.object({
  kind: z.enum(MEMORY_KINDS).optional(),
  query: z.string().trim().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(50).default(10),
  includeArchived: z.boolean().default(false),
});

const updateMemorySchema = z
  .object({
    id: z.string().regex(UUID_PATTERN, "must be a UUID"),
    kind: z.enum(MEMORY_KINDS).optional(),
    content: z.string().trim().min(1).max(20000).optional(),
    title: z.string().trim().min(1).max(200).optional(),
    status: z.string().trim().min(1).max(100).optional(),
    metadata: metadataSchema.optional(),
    dedupeKey: z
      .string()
      .trim()
      .regex(
        /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/,
        "must be 1-200 characters of letters, digits, dot, underscore, colon or hyphen",
      )
      .optional(),
  })
  .refine(
    (value) =>
      value.kind !== undefined ||
      value.content !== undefined ||
      value.title !== undefined ||
      value.status !== undefined ||
      value.metadata !== undefined ||
      value.dedupeKey !== undefined,
    { message: "at least one field to update is required" },
  );

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const field = issue.path.length > 0 ? issue.path.join(".") : "input";
      return `${field} ${issue.message}`;
    })
    .join("; ");
}

function parseInput<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new Error(`Invalid ${label}: ${formatIssues(result.error)}`);
  }
  return result.data;
}

export interface MemoryServiceDeps {
  store: MemoryStore;
}

export function createMemoryService(deps: MemoryServiceDeps): MemoryService {
  return {
    async remember(ownerId, input, source) {
      const owner = parseInput(ownerIdSchema, ownerId, "owner id");
      const request = parseInput(rememberRequestSchema, input, "memory input");
      const parsedSource =
        source === undefined
          ? undefined
          : parseInput(sourceSchema, source, "memory source");

      // Client-generated id + event key keep retries of the RPC idempotent.
      const id = randomUUID();
      return deps.store.remember({
        id,
        ownerId: owner,
        kind: request.kind,
        content: request.content,
        title: request.title ?? null,
        status: request.status ?? null,
        metadata: request.metadata ?? {},
        dedupeKey: request.dedupeKey ?? null,
        ...(parsedSource !== undefined ? { source: parsedSource } : {}),
        eventIdempotencyKey: `remember:${id}`,
      });
    },

    async recall(ownerId, query) {
      const owner = parseInput(ownerIdSchema, ownerId, "owner id");
      const parsedQuery = parseInput(
        recallQuerySchema,
        query ?? {},
        "memory query",
      );
      return deps.store.recall({
        ownerId: owner,
        ...(parsedQuery.kind !== undefined ? { kind: parsedQuery.kind } : {}),
        ...(parsedQuery.query !== undefined
          ? { query: parsedQuery.query }
          : {}),
        limit: parsedQuery.limit,
        includeArchived: parsedQuery.includeArchived,
      });
    },

    async update(ownerId, input) {
      const owner = parseInput(ownerIdSchema, ownerId, "owner id");
      const request = parseInput(updateMemorySchema, input, "memory update");
      const id = request.id;
      return deps.store.update({
        ownerId: owner,
        memoryId: id,
        ...(request.kind !== undefined ? { kind: request.kind } : {}),
        ...(request.content !== undefined ? { content: request.content } : {}),
        ...(request.title !== undefined ? { title: request.title } : {}),
        ...(request.status !== undefined ? { status: request.status } : {}),
        ...(request.metadata !== undefined
          ? { metadata: request.metadata }
          : {}),
        ...(request.dedupeKey !== undefined
          ? { dedupeKey: request.dedupeKey }
          : {}),
        eventIdempotencyKey: `update:${id}:${randomUUID()}`,
      });
    },

    async archive(ownerId, memoryId) {
      const owner = parseInput(ownerIdSchema, ownerId, "owner id");
      const id = parseInput(
        z.string().regex(UUID_PATTERN, "must be a UUID"),
        memoryId,
        "memory id",
      );
      return deps.store.archive({
        ownerId: owner,
        memoryId: id,
        eventIdempotencyKey: `archive:${id}`,
      });
    },
  };
}
