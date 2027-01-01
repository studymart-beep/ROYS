import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { DatabaseError } from "../src/db/errors.js";
import { createSupabaseMemoryStore } from "../src/memory/store.js";
import type { RememberMemoryRecord } from "../src/memory/types.js";
import {
  createFakeSupabase,
  type FakeSupabase,
} from "./helpers/fake-supabase.js";

const OWNER_A = "9000000001";
const OWNER_B = "999999999";
const CHAT_ID = 777;

const fastRetry = {
  sleep: async () => {},
  random: () => 0,
  baseDelayMs: 1,
  maxDelayMs: 2,
};

function rememberInput(
  overrides: Partial<RememberMemoryRecord> = {},
): RememberMemoryRecord {
  const id = overrides.id ?? randomUUID();
  return {
    id,
    ownerId: OWNER_A,
    kind: "lead",
    content: "Acme Corp is interested",
    title: null,
    status: null,
    metadata: {},
    dedupeKey: null,
    eventIdempotencyKey: `remember:${id}`,
    ...overrides,
  };
}

function createStore(fake: FakeSupabase) {
  return createSupabaseMemoryStore({ db: fake.db, retry: fastRetry });
}

describe("Supabase memory store", () => {
  describe("remember", () => {
    it("stores a memory with source conversation reference and audit event", async () => {
      const fake = createFakeSupabase();
      const store = createStore(fake);
      const input = rememberInput({
        kind: "preference",
        content: "Prefer short plain-text emails",
        title: "Email style",
        status: "active",
        metadata: { tone: "direct" },
        dedupeKey: "pref:email-style",
        source: { chatId: CHAT_ID, updateId: 42, messageId: 9 },
      });

      const record = await store.remember(input);

      expect(record).toMatchObject({
        id: input.id,
        ownerId: OWNER_A,
        kind: "preference",
        title: "Email style",
        content: "Prefer short plain-text emails",
        status: "active",
        metadata: { tone: "direct" },
        dedupeKey: "pref:email-style",
        isActive: true,
        archivedAt: null,
        sourceUpdateId: 42,
        sourceTelegramMessageId: 9,
      });
      expect(record.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(record.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

      expect(fake.state.conversations).toHaveLength(1);
      const conversation = fake.state.conversations[0]!;
      expect(conversation).toMatchObject({
        owner_id: OWNER_A,
        channel: "telegram",
        external_chat_id: String(CHAT_ID),
      });
      expect(record.sourceConversationId).toBe(conversation.id);

      expect(fake.state.userMemories).toHaveLength(1);
      expect(fake.state.userMemories[0]).toMatchObject({
        id: input.id,
        owner_id: OWNER_A,
        kind: "preference",
        title: "Email style",
        content: "Prefer short plain-text emails",
        status: "active",
        metadata: { tone: "direct" },
        dedupe_key: "pref:email-style",
        is_active: true,
        archived_at: null,
        source_conversation_id: conversation.id,
        source_update_id: 42,
        source_telegram_message_id: 9,
      });

      expect(fake.state.memoryEvents).toHaveLength(1);
      expect(fake.state.memoryEvents[0]).toMatchObject({
        owner_id: OWNER_A,
        memory_id: input.id,
        event_type: "remembered",
        idempotency_key: input.eventIdempotencyKey,
        payload: { kind: "preference", dedupe_key: "pref:email-style" },
        source_conversation_id: conversation.id,
        source_update_id: 42,
      });
    });

    it("does not create a conversation when no chat source is supplied", async () => {
      const fake = createFakeSupabase();
      const store = createStore(fake);
      const input = rememberInput({
        source: { updateId: 5 },
      });

      const record = await store.remember(input);

      expect(fake.state.conversations).toEqual([]);
      expect(record.sourceConversationId).toBeNull();
      expect(record.sourceUpdateId).toBe(5);
      expect(fake.state.memoryEvents[0]).toMatchObject({
        source_conversation_id: null,
        source_update_id: 5,
      });
    });

    it("upserts by dedupe key, preserves created_at and reactivates archived items", async () => {
      const fake = createFakeSupabase();
      const store = createStore(fake);

      const first = await store.remember(
        rememberInput({
          content: "Acme status: new",
          title: "Acme lead",
          status: "new",
          metadata: { stage: 1 },
          dedupeKey: "lead:acme",
        }),
      );
      const second = await store.remember(
        rememberInput({
          content: "Acme status: warm",
          title: "Acme lead updated",
          status: "warm",
          metadata: { stage: 2 },
          dedupeKey: "lead:acme",
        }),
      );

      expect(second.id).toBe(first.id);
      expect(second.createdAt).toBe(first.createdAt);
      expect(Date.parse(second.updatedAt)).toBeGreaterThan(
        Date.parse(first.updatedAt),
      );
      expect(second).toMatchObject({
        content: "Acme status: warm",
        title: "Acme lead updated",
        status: "warm",
        metadata: { stage: 2 },
        isActive: true,
      });
      expect(fake.state.userMemories).toHaveLength(1);
      expect(fake.state.memoryEvents).toHaveLength(2);
      expect(fake.state.memoryEvents[1]).toMatchObject({
        memory_id: first.id,
        event_type: "remembered",
        payload: { kind: "lead", dedupe_key: "lead:acme" },
      });

      const archived = await store.archive({
        ownerId: OWNER_A,
        memoryId: first.id,
        eventIdempotencyKey: "archive:acme",
      });
      expect(archived?.isActive).toBe(false);
      expect(archived?.archivedAt).not.toBeNull();

      const reactivated = await store.remember(
        rememberInput({
          content: "Acme status: reopened",
          title: "Acme lead",
          status: "reopened",
          dedupeKey: "lead:acme",
        }),
      );

      expect(reactivated.id).toBe(first.id);
      expect(reactivated.isActive).toBe(true);
      expect(reactivated.archivedAt).toBeNull();
      expect(fake.state.userMemories).toHaveLength(1);
      expect(fake.state.userMemories[0]).toMatchObject({
        is_active: true,
        archived_at: null,
        content: "Acme status: reopened",
      });
      expect(fake.state.memoryEvents.map((event) => event.event_type)).toEqual([
        "remembered",
        "remembered",
        "archived",
        "remembered",
      ]);
    });

    it("scopes dedupe keys per owner", async () => {
      const fake = createFakeSupabase();
      const store = createStore(fake);

      const ownerA = await store.remember(
        rememberInput({
          ownerId: OWNER_A,
          dedupeKey: "lead:acme",
          content: "A",
        }),
      );
      const ownerB = await store.remember(
        rememberInput({
          ownerId: OWNER_B,
          dedupeKey: "lead:acme",
          content: "B",
        }),
      );

      expect(ownerA.id).not.toBe(ownerB.id);
      expect(fake.state.userMemories).toHaveLength(2);
      expect(
        fake.state.userMemories.map((row) => [row.owner_id, row.content]),
      ).toEqual([
        [OWNER_A, "A"],
        [OWNER_B, "B"],
      ]);
    });

    it("is idempotent when the same RPC call is retried", async () => {
      const fake = createFakeSupabase();
      const store = createStore(fake);
      const input = rememberInput({ dedupeKey: "decision:one" });

      const first = await store.remember(input);
      const second = await store.remember(input);

      expect(second.id).toBe(first.id);
      expect(fake.state.userMemories).toHaveLength(1);
      expect(fake.state.memoryEvents).toHaveLength(1);
    });

    it("retries transient RPC failures with the same id and event key", async () => {
      const fake = createFakeSupabase();
      fake.failNext({ times: 2, status: 503, rpc: "remember_memory" });
      const sleep = vi.fn(async (_ms: number) => {});
      const store = createSupabaseMemoryStore({
        db: fake.db,
        retry: { ...fastRetry, sleep },
      });
      const input = rememberInput();

      const record = await store.remember(input);

      expect(record.id).toBe(input.id);
      const rpcRequests = fake.requests.filter(
        (request) => request.rpc === "remember_memory",
      );
      expect(rpcRequests).toHaveLength(3);
      expect(sleep).toHaveBeenCalledTimes(2);
      const bodies = rpcRequests.map(
        (request) => request.body as Record<string, unknown>,
      );
      expect(new Set(bodies.map((body) => body.p_memory_id))).toEqual(
        new Set([input.id]),
      );
      expect(
        new Set(bodies.map((body) => body.p_event_idempotency_key)),
      ).toEqual(new Set([input.eventIdempotencyKey]));
      expect(fake.state.userMemories).toHaveLength(1);
      expect(fake.state.memoryEvents).toHaveLength(1);
    });

    it("surfaces persistent RPC failures as sanitised DatabaseErrors", async () => {
      const fake = createFakeSupabase();
      fake.failNext({ times: Infinity, status: 503, rpc: "remember_memory" });
      const store = createStore(fake);
      const input = rememberInput({ content: "SENSITIVE MEMORY CONTENT" });

      const error = await store.remember(input).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(DatabaseError);
      const dbError = error as DatabaseError;
      expect(dbError.code).toBe("unavailable");
      expect(dbError.operation).toBe("rememberMemory");
      expect(dbError.attempts).toBe(3);
      expect(dbError.status).toBe(503);
      expect(dbError.message).not.toContain("SENSITIVE");
      expect(fake.state.userMemories).toEqual([]);
      expect(fake.state.memoryEvents).toEqual([]);
    });

    it("rejects an RPC response that belongs to another owner", async () => {
      const fake = createFakeSupabase();
      const input = rememberInput();
      fake.failNext({
        times: 1,
        rpc: "remember_memory",
        status: 200,
        successBody: {
          id: input.id,
          owner_id: OWNER_B,
          kind: "lead",
          content: "not mine",
        },
      });
      const store = createStore(fake);

      const error = await store.remember(input).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(DatabaseError);
      expect((error as DatabaseError).code).toBe("schema");
      expect((error as DatabaseError).attempts).toBe(1);
    });
  });

  describe("recall", () => {
    async function seed(fake: FakeSupabase) {
      const store = createStore(fake);
      const lead = await store.remember(
        rememberInput({
          content: "Acme Corp wants SEO help",
          kind: "lead",
        }),
      );
      const preference = await store.remember(
        rememberInput({
          content: "Keep emails short",
          kind: "preference",
        }),
      );
      const archivedLead = await store.remember(
        rememberInput({
          content: "Old archived lead",
          kind: "lead",
        }),
      );
      await store.archive({
        ownerId: OWNER_A,
        memoryId: archivedLead.id,
        eventIdempotencyKey: `archive:${archivedLead.id}`,
      });
      const otherOwner = await store.remember(
        rememberInput({
          ownerId: OWNER_B,
          content: "Acme Corp secret other owner",
          kind: "lead",
        }),
      );
      return { store, lead, preference, archivedLead, otherOwner };
    }

    it("returns active memories for one owner, newest first", async () => {
      const fake = createFakeSupabase();
      const { store, lead, preference } = await seed(fake);

      const records = await store.recall({
        ownerId: OWNER_A,
        limit: 10,
        includeArchived: false,
      });

      expect(records.map((record) => record.id)).toEqual([
        preference.id,
        lead.id,
      ]);
      expect(records.every((record) => record.ownerId === OWNER_A)).toBe(true);
      expect(records.every((record) => record.isActive)).toBe(true);
    });

    it("filters by kind, query, archived state and limit", async () => {
      const fake = createFakeSupabase();
      const { store, lead, preference, archivedLead, otherOwner } =
        await seed(fake);

      const leads = await store.recall({
        ownerId: OWNER_A,
        kind: "lead",
        limit: 10,
        includeArchived: false,
      });
      expect(leads.map((record) => record.id)).toEqual([lead.id]);

      const archived = await store.recall({
        ownerId: OWNER_A,
        kind: "lead",
        limit: 10,
        includeArchived: true,
      });
      expect(archived.map((record) => record.id).sort()).toEqual(
        [lead.id, archivedLead.id].sort(),
      );

      const queried = await store.recall({
        ownerId: OWNER_A,
        query: "acme",
        limit: 10,
        includeArchived: false,
      });
      expect(queried.map((record) => record.id)).toEqual([lead.id]);
      expect(queried.map((record) => record.id)).not.toContain(otherOwner.id);

      const limited = await store.recall({
        ownerId: OWNER_A,
        limit: 1,
        includeArchived: false,
      });
      expect(limited.map((record) => record.id)).toEqual([preference.id]);

      const ownerB = await store.recall({
        ownerId: OWNER_B,
        limit: 10,
        includeArchived: true,
      });
      expect(ownerB.map((record) => record.id)).toEqual([otherOwner.id]);
    });

    it("escapes LIKE wildcards in search queries", async () => {
      const fake = createFakeSupabase();
      const store = createStore(fake);
      const literal = await store.remember(
        rememberInput({
          content: "Offer is 100% commission for _vip_ partners",
        }),
      );
      await store.remember(
        rememberInput({
          content: "Offer is 1000 commission for xvipx partners",
        }),
      );

      const percent = await store.recall({
        ownerId: OWNER_A,
        query: "100%",
        limit: 10,
        includeArchived: false,
      });
      expect(percent.map((record) => record.id)).toEqual([literal.id]);

      const underscored = await store.recall({
        ownerId: OWNER_A,
        query: "_vip_",
        limit: 10,
        includeArchived: false,
      });
      expect(underscored.map((record) => record.id)).toEqual([literal.id]);
    });

    it("rejects a response row that belongs to another owner", async () => {
      const fake = createFakeSupabase();
      fake.failNext({
        times: 1,
        table: "user_memories",
        status: 200,
        successBody: [
          {
            id: randomUUID(),
            owner_id: OWNER_B,
            kind: "lead",
            content: "foreign row",
          },
        ],
      });
      const store = createStore(fake);

      const error = await store
        .recall({ ownerId: OWNER_A, limit: 10, includeArchived: false })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(DatabaseError);
      expect((error as DatabaseError).code).toBe("schema");
      expect((error as DatabaseError).attempts).toBe(1);
    });

    it("retries transient read failures and reports sanitised connection errors", async () => {
      const fake = createFakeSupabase();
      fake.failNext({
        times: Infinity,
        table: "user_memories",
        throwError: new TypeError("fetch failed for secret url"),
      });
      const store = createStore(fake);

      const error = await store
        .recall({ ownerId: OWNER_A, limit: 10, includeArchived: false })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(DatabaseError);
      const dbError = error as DatabaseError;
      expect(dbError.code).toBe("connection");
      expect(dbError.operation).toBe("recallMemories");
      expect(dbError.attempts).toBe(3);
      expect(dbError.message).not.toContain("secret url");
      expect(fake.requests).toHaveLength(3);
    });
  });

  describe("archive", () => {
    it("archives one memory, records one event and is idempotent", async () => {
      const fake = createFakeSupabase();
      const store = createStore(fake);
      const input = rememberInput({
        content: "Archive this decision",
        kind: "decision",
        source: { chatId: CHAT_ID, updateId: 12, messageId: 3 },
      });
      await store.remember(input);
      const conversationId = fake.state.conversations[0]!.id;

      const archived = await store.archive({
        ownerId: OWNER_A,
        memoryId: input.id,
        eventIdempotencyKey: "archive:one",
      });

      expect(archived?.isActive).toBe(false);
      expect(archived?.archivedAt).not.toBeNull();
      expect(fake.state.userMemories[0]).toMatchObject({
        is_active: false,
      });
      expect(fake.state.userMemories[0]!.archived_at).not.toBeNull();

      const archiveEvents = fake.state.memoryEvents.filter(
        (event) => event.event_type === "archived",
      );
      expect(archiveEvents).toHaveLength(1);
      expect(archiveEvents[0]).toMatchObject({
        owner_id: OWNER_A,
        memory_id: input.id,
        idempotency_key: "archive:one",
        payload: { kind: "decision" },
        source_conversation_id: conversationId,
        source_update_id: 12,
      });

      const again = await store.archive({
        ownerId: OWNER_A,
        memoryId: input.id,
        eventIdempotencyKey: "archive:one",
      });
      expect(again?.isActive).toBe(false);
      expect(again?.archivedAt).toBe(archived?.archivedAt);
      expect(
        fake.state.memoryEvents.filter(
          (event) => event.event_type === "archived",
        ),
      ).toHaveLength(1);
    });

    it("cannot archive another owner's memory or an unknown id", async () => {
      const fake = createFakeSupabase();
      const store = createStore(fake);
      const ownerBMemory = await store.remember(
        rememberInput({ ownerId: OWNER_B, content: "B only" }),
      );

      const crossOwner = await store.archive({
        ownerId: OWNER_A,
        memoryId: ownerBMemory.id,
        eventIdempotencyKey: "archive:cross",
      });
      expect(crossOwner).toBeNull();
      expect(fake.state.userMemories[0]?.is_active).toBe(true);
      expect(
        fake.state.memoryEvents.some(
          (event) => event.event_type === "archived",
        ),
      ).toBe(false);

      const unknown = await store.archive({
        ownerId: OWNER_A,
        memoryId: randomUUID(),
        eventIdempotencyKey: "archive:unknown",
      });
      expect(unknown).toBeNull();
      expect(
        fake.state.memoryEvents.some(
          (event) => event.event_type === "archived",
        ),
      ).toBe(false);
    });
  });

  it("rejects invalid inputs before making any request", async () => {
    const fake = createFakeSupabase();
    const store = createStore(fake);

    await expect(
      store.remember(rememberInput({ ownerId: "  " })),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      store.remember(rememberInput({ content: "   " })),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      store.recall({ ownerId: OWNER_A, limit: 0, includeArchived: false }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      store.recall({ ownerId: OWNER_A, limit: 51, includeArchived: false }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      store.recall({
        ownerId: OWNER_A,
        kind: "bad" as never,
        limit: 10,
        includeArchived: false,
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      store.recall({
        ownerId: OWNER_A,
        query: "   ",
        limit: 10,
        includeArchived: false,
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      store.archive({
        ownerId: "",
        memoryId: randomUUID(),
        eventIdempotencyKey: "archive:x",
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      store.archive({
        ownerId: OWNER_A,
        memoryId: "",
        eventIdempotencyKey: "archive:x",
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    expect(fake.requests).toEqual([]);
  });
});
