import { z } from "zod";
import type { ToolContext, ToolDefinition } from "../ai/tools.js";
import type { MemoryRecord, MemoryService, MemorySource } from "./types.js";
import { MEMORY_KINDS } from "./types.js";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DEDUPE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

function requireSource(context: ToolContext): {
  ownerId: string;
  chatId?: number;
  updateId?: number;
  messageId?: number;
} {
  const source = context.source;
  if (
    !source ||
    typeof source.ownerId !== "string" ||
    source.ownerId.length === 0
  ) {
    throw new Error("Memory tools require an authenticated owner context");
  }
  return source;
}

function serializeMemory(record: MemoryRecord): Record<string, unknown> {
  return {
    id: record.id,
    kind: record.kind,
    title: record.title,
    content: record.content,
    status: record.status,
    metadata: record.metadata,
    dedupeKey: record.dedupeKey,
    active: record.isActive,
    archivedAt: record.archivedAt,
    source: {
      conversationId: record.sourceConversationId,
      updateId: record.sourceUpdateId,
      telegramMessageId: record.sourceTelegramMessageId,
    },
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/**
 * Explicit, validated long-term memory tools.
 *
 * The system prompt restricts saving to explicit owner requests/confirmations,
 * so ordinary messages are never automatically turned into permanent memories.
 */
export function createMemoryTools(service: MemoryService): ToolDefinition[] {
  const rememberParameters = z.object({
    kind: z.enum(MEMORY_KINDS),
    content: z.string().trim().min(1).max(20000),
    title: z.string().trim().min(1).max(200).optional(),
    status: z.string().trim().min(1).max(100).optional(),
    dedupe_key: z.string().trim().regex(DEDUPE_KEY_PATTERN).optional(),
  });

  const recallParameters = z.object({
    kind: z.enum(MEMORY_KINDS).optional(),
    query: z.string().trim().min(1).max(200).optional(),
    limit: z.number().int().min(1).max(50).optional(),
    include_archived: z.boolean().optional(),
  });

  const updateParameters = z
    .object({
      id: z.string().regex(UUID_PATTERN, "must be a UUID"),
      kind: z.enum(MEMORY_KINDS).optional(),
      content: z.string().trim().min(1).max(20000).optional(),
      title: z.string().trim().min(1).max(200).optional(),
      status: z.string().trim().min(1).max(100).optional(),
      dedupe_key: z.string().trim().regex(DEDUPE_KEY_PATTERN).optional(),
    })
    .refine(
      (value) =>
        value.kind !== undefined ||
        value.content !== undefined ||
        value.title !== undefined ||
        value.status !== undefined ||
        value.dedupe_key !== undefined,
      { message: "at least one field to update is required" },
    );

  const archiveParameters = z.object({
    id: z.string().regex(UUID_PATTERN, "must be a UUID"),
  });

  const rememberTool: ToolDefinition<z.output<typeof rememberParameters>> = {
    name: "remember_memory",
    description:
      "Save one important item to the owner's persistent long-term memory. ONLY use when the owner explicitly asks you to remember/save something or explicitly confirms that a durable instruction, preference, Royce Marketing fact, decision, strategy, lead status, outreach draft/outcome or research finding should be kept. Never call this automatically for ordinary chat. Reuse a stable dedupe_key (e.g. 'lead:acme-status') when updating the same item.",
    parameters: rememberParameters,
    execute: async (input, context) => {
      const source = requireSource(context);
      const memorySource: MemorySource = {
        ...(source.chatId !== undefined ? { chatId: source.chatId } : {}),
        ...(source.updateId !== undefined ? { updateId: source.updateId } : {}),
        ...(source.messageId !== undefined
          ? { messageId: source.messageId }
          : {}),
      };
      const record = await service.remember(
        source.ownerId,
        {
          kind: input.kind,
          content: input.content,
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.dedupe_key !== undefined
            ? { dedupeKey: input.dedupe_key }
            : {}),
        },
        memorySource,
      );
      return JSON.stringify({ saved: true, memory: serializeMemory(record) });
    },
  };

  const recallTool: ToolDefinition<z.output<typeof recallParameters>> = {
    name: "recall_memory",
    description:
      "Search the owner's saved long-term memories. Use when the owner asks what you remember or refers to prior instructions, preferences, decisions, leads, drafts or research. Optionally filter by kind, text query, limit and include_archived. Never invent memories that are not returned.",
    parameters: recallParameters,
    execute: async (input, context) => {
      const source = requireSource(context);
      const memories = await service.recall(source.ownerId, {
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
        ...(input.query !== undefined ? { query: input.query } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.include_archived !== undefined
          ? { includeArchived: input.include_archived }
          : {}),
      });
      return JSON.stringify({
        count: memories.length,
        memories: memories.map(serializeMemory),
      });
    },
  };

  const updateTool: ToolDefinition<z.output<typeof updateParameters>> = {
    name: "update_memory",
    description:
      "Correct or update one existing long-term memory by its UUID. ONLY use when the owner explicitly asks to correct/change remembered information. Use recall_memory first to find the exact memory id. Only the provided fields change; other fields are kept. Never invent an id.",
    parameters: updateParameters,
    execute: async (input, context) => {
      const source = requireSource(context);
      const record = await service.update(source.ownerId, {
        id: input.id,
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
        ...(input.content !== undefined ? { content: input.content } : {}),
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.dedupe_key !== undefined
          ? { dedupeKey: input.dedupe_key }
          : {}),
      });
      if (record === null) {
        throw new Error("Memory not found");
      }
      return JSON.stringify({ updated: true, memory: serializeMemory(record) });
    },
  };

  const archiveTool: ToolDefinition<z.output<typeof archiveParameters>> = {
    name: "archive_memory",
    description:
      "Archive (deactivate) one saved long-term memory by its UUID. ONLY use when the owner explicitly asks to forget, remove or archive that specific memory.",
    parameters: archiveParameters,
    execute: async (input, context) => {
      const source = requireSource(context);
      const record = await service.archive(source.ownerId, input.id);
      if (record === null) {
        throw new Error("Memory not found");
      }
      return JSON.stringify({
        archived: true,
        memory: serializeMemory(record),
      });
    },
  };

  return [rememberTool, recallTool, updateTool, archiveTool];
}
