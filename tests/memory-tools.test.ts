import { describe, expect, it } from "vitest";
import {
  createToolRegistry,
  executeTool,
  type ToolContext,
} from "../src/ai/tools.js";
import { createLogger } from "../src/core/logger.js";
import { createMemoryService } from "../src/memory/service.js";
import { createSupabaseMemoryStore } from "../src/memory/store.js";
import { createMemoryTools } from "../src/memory/tools.js";
import { createFakeSupabase } from "./helpers/fake-supabase.js";

const OWNER_A = "9000000001";
const OWNER_B = "999999999";
const CHAT_ID = 777;

const fastRetry = {
  sleep: async () => {},
  random: () => 0,
  baseDelayMs: 1,
  maxDelayMs: 2,
};

function setup() {
  const fake = createFakeSupabase();
  const store = createSupabaseMemoryStore({
    db: fake.db,
    retry: fastRetry,
  });
  const service = createMemoryService({ store });
  const registry = createToolRegistry(createMemoryTools(service));
  const lines: string[] = [];
  const logger = createLogger({
    level: "debug",
    write: (line) => lines.push(line),
  });
  const parsedLogs = () =>
    lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  const ownerContext = (ownerId = OWNER_A): ToolContext => ({
    logger,
    source: {
      ownerId,
      chatId: CHAT_ID,
      updateId: 42,
      messageId: 9,
    },
  });
  return { fake, registry, logger, ownerContext, lines, parsedLogs };
}

function parseOutput(output: string | undefined): Record<string, unknown> {
  return JSON.parse(output ?? "{}") as Record<string, unknown>;
}

describe("memory tools", () => {
  it("registers exactly the four memory tools with strict schemas", () => {
    const { registry } = setup();
    const declarations = registry.declarations();

    expect(declarations.map((tool) => tool.name)).toEqual([
      "remember_memory",
      "recall_memory",
      "update_memory",
      "archive_memory",
    ]);

    const remember = declarations[0]!.parametersJsonSchema as {
      properties?: Record<string, unknown>;
    };
    expect(Object.keys(remember.properties ?? {}).sort()).toEqual(
      ["content", "dedupe_key", "kind", "status", "title"].sort(),
    );
    expect(remember.properties).not.toHaveProperty("ownerId");
    expect(remember.properties).not.toHaveProperty("owner_id");

    const recall = declarations[1]!.parametersJsonSchema as {
      properties?: Record<string, unknown>;
    };
    expect(Object.keys(recall.properties ?? {}).sort()).toEqual(
      ["include_archived", "kind", "limit", "query"].sort(),
    );

    const update = declarations[2]!.parametersJsonSchema as {
      properties?: Record<string, unknown>;
    };
    expect(Object.keys(update.properties ?? {}).sort()).toEqual(
      ["content", "dedupe_key", "id", "kind", "status", "title"].sort(),
    );

    const archive = declarations[3]!.parametersJsonSchema as {
      properties?: Record<string, unknown>;
    };
    expect(Object.keys(archive.properties ?? {})).toEqual(["id"]);
  });

  it("requires an authenticated owner source for every memory tool", async () => {
    const { fake, registry, logger } = setup();
    const context: ToolContext = { logger };

    const results = await Promise.all([
      executeTool(
        registry,
        {
          name: "remember_memory",
          args: { kind: "instruction", content: "remember this" },
        },
        context,
      ),
      executeTool(registry, { name: "recall_memory", args: {} }, context),
      executeTool(
        registry,
        {
          name: "archive_memory",
          args: { id: "123e4567-e89b-12d3-a456-426614174000" },
        },
        context,
      ),
    ]);

    for (const result of results) {
      expect(result.ok).toBe(false);
      expect(result.error).toContain("authenticated owner context");
    }
    expect(fake.requests).toEqual([]);
    expect(fake.state.userMemories).toEqual([]);
  });

  it("saves, recalls and archives memories under the context owner", async () => {
    const { fake, registry, ownerContext } = setup();
    const context = ownerContext();

    const saved = await executeTool(
      registry,
      {
        name: "remember_memory",
        args: {
          kind: "preference",
          content: "Use plain text in every outreach message",
          title: "Output style",
          status: "active",
          dedupe_key: "pref:output-style",
        },
      },
      context,
    );

    expect(saved.ok).toBe(true);
    const savedPayload = parseOutput(saved.output);
    expect(savedPayload.saved).toBe(true);
    const memory = savedPayload.memory as Record<string, unknown>;
    expect(memory).toMatchObject({
      kind: "preference",
      title: "Output style",
      content: "Use plain text in every outreach message",
      status: "active",
      dedupeKey: "pref:output-style",
      active: true,
      archivedAt: null,
      metadata: {},
    });
    expect(memory.source).toMatchObject({
      updateId: 42,
      telegramMessageId: 9,
      conversationId: fake.state.conversations[0]!.id,
    });
    expect(fake.state.userMemories[0]?.owner_id).toBe(OWNER_A);
    expect(fake.state.memoryEvents[0]).toMatchObject({
      owner_id: OWNER_A,
      event_type: "remembered",
      source_update_id: 42,
    });

    const recalled = await executeTool(
      registry,
      {
        name: "recall_memory",
        args: {
          kind: "preference",
          query: "plain",
          limit: 5,
          include_archived: false,
        },
      },
      context,
    );
    expect(recalled.ok).toBe(true);
    const recalledPayload = parseOutput(recalled.output);
    expect(recalledPayload.count).toBe(1);
    expect(
      (recalledPayload.memories as Array<Record<string, unknown>>)[0],
    ).toMatchObject({ id: memory.id, content: memory.content });

    const archived = await executeTool(
      registry,
      { name: "archive_memory", args: { id: memory.id as string } },
      context,
    );
    expect(archived.ok).toBe(true);
    const archivedPayload = parseOutput(archived.output);
    expect(archivedPayload.archived).toBe(true);
    expect((archivedPayload.memory as Record<string, unknown>).active).toBe(
      false,
    );
    expect(
      (archivedPayload.memory as Record<string, unknown>).archivedAt,
    ).not.toBeNull();

    const afterArchive = await executeTool(
      registry,
      { name: "recall_memory", args: {} },
      context,
    );
    expect(parseOutput(afterArchive.output).count).toBe(0);

    const withArchived = await executeTool(
      registry,
      { name: "recall_memory", args: { include_archived: true } },
      context,
    );
    expect(parseOutput(withArchived.output).count).toBe(1);
  });

  it("ignores model-supplied owner ids and uses the trusted context owner", async () => {
    const { fake, registry, ownerContext } = setup();

    const saved = await executeTool(
      registry,
      {
        name: "remember_memory",
        args: {
          kind: "lead",
          content: "Acme replied",
          owner_id: OWNER_B,
          ownerId: OWNER_B,
        } as Record<string, unknown>,
      },
      ownerContext(OWNER_A),
    );

    expect(saved.ok).toBe(true);
    expect(fake.state.userMemories).toHaveLength(1);
    expect(fake.state.userMemories[0]?.owner_id).toBe(OWNER_A);

    const crossOwnerRecall = await executeTool(
      registry,
      { name: "recall_memory", args: { owner_id: OWNER_A } },
      ownerContext(OWNER_B),
    );
    expect(crossOwnerRecall.ok).toBe(true);
    expect(parseOutput(crossOwnerRecall.output).count).toBe(0);

    const memoryId = fake.state.userMemories[0]!.id;
    const crossOwnerArchive = await executeTool(
      registry,
      { name: "archive_memory", args: { id: memoryId } },
      ownerContext(OWNER_B),
    );
    expect(crossOwnerArchive.ok).toBe(false);
    expect(crossOwnerArchive.error).toContain("Memory not found");
    expect(fake.state.userMemories[0]?.is_active).toBe(true);
  });

  it("reports archival of an unknown memory as a tool failure", async () => {
    const { registry, ownerContext } = setup();

    const result = await executeTool(
      registry,
      {
        name: "archive_memory",
        args: { id: "123e4567-e89b-12d3-a456-426614174000" },
      },
      ownerContext(),
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain("Memory not found");
  });

  it("returns sanitised database failures to the model and logs structured fields", async () => {
    const { fake, registry, ownerContext, parsedLogs, lines } = setup();
    fake.failNext({ times: Infinity, status: 503, rpc: "remember_memory" });

    const result = await executeTool(
      registry,
      {
        name: "remember_memory",
        args: { kind: "lead", content: "SENSITIVE MEMORY CONTENT" },
      },
      ownerContext(),
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain("Database operation failed");
    expect(result.error).toContain("unavailable");
    expect(result.error).not.toContain("SENSITIVE MEMORY CONTENT");

    const log = parsedLogs().find(
      (line) => line.message === "tool execution failed",
    );
    expect(log).toMatchObject({
      toolName: "remember_memory",
      code: "unavailable",
      operation: "rememberMemory",
      attempts: 3,
    });
    expect(lines.join("\n")).not.toContain("SENSITIVE MEMORY CONTENT");
  });

  it("returns validation errors to the model for malformed arguments", async () => {
    const { fake, registry, ownerContext } = setup();

    const result = await executeTool(
      registry,
      {
        name: "remember_memory",
        args: { kind: "not_a_kind", content: "x" },
      },
      ownerContext(),
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain("Invalid arguments");
    expect(fake.requests).toEqual([]);
  });
});
