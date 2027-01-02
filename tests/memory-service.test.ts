import { describe, expect, it, vi } from "vitest";
import { createMemoryService } from "../src/memory/service.js";
import type {
  ArchiveMemoryRecord,
  MemoryRecord,
  MemoryStore,
  RecallMemoryQuery,
  RememberMemoryRecord,
  UpdateMemoryRecord,
} from "../src/memory/types.js";

function setup() {
  const remember = vi.fn(
    async (input: RememberMemoryRecord): Promise<MemoryRecord> => ({
      id: input.id,
      ownerId: input.ownerId,
      kind: input.kind,
      title: input.title,
      content: input.content,
      status: input.status,
      metadata: input.metadata,
      dedupeKey: input.dedupeKey,
      isActive: true,
      archivedAt: null,
      sourceConversationId: null,
      sourceUpdateId: input.source?.updateId ?? null,
      sourceTelegramMessageId: input.source?.messageId ?? null,
      createdAt: "2027-01-01T00:00:00.000Z",
      updatedAt: "2027-01-01T00:00:00.000Z",
    }),
  );
  const recall = vi.fn(async (_query: RecallMemoryQuery) => []);
  const archive = vi.fn(async (_input: ArchiveMemoryRecord) => null);
  const update = vi.fn(async (_input: UpdateMemoryRecord) => null);
  const store: MemoryStore = { remember, recall, archive, update };
  const service = createMemoryService({ store });
  return { service, remember, recall, archive, update };
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe("memory service", () => {
  describe("remember", () => {
    it("validates, trims and forwards a memory with a generated id and event key", async () => {
      const { service, remember } = setup();

      const record = await service.remember(
        " 9000000001 ",
        {
          kind: "instruction",
          content: "  Always keep outreach under 120 words.  ",
          title: "  Outreach length  ",
          status: " active ",
          metadata: { channel: "email" },
          dedupeKey: "preference:outreach-length",
        },
        { chatId: 777, updateId: 10, messageId: 20 },
      );

      expect(UUID_PATTERN.test(record.id)).toBe(true);
      expect(remember).toHaveBeenCalledWith({
        id: record.id,
        ownerId: "9000000001",
        kind: "instruction",
        content: "Always keep outreach under 120 words.",
        title: "Outreach length",
        status: "active",
        metadata: { channel: "email" },
        dedupeKey: "preference:outreach-length",
        source: { chatId: 777, updateId: 10, messageId: 20 },
        eventIdempotencyKey: `remember:${record.id}`,
      });
    });

    it("defaults optional fields to null/empty and omits absent source", async () => {
      const { service, remember } = setup();

      const record = await service.remember("123", {
        kind: "lead",
        content: "Acme replied asking for pricing",
      });

      expect(remember).toHaveBeenCalledWith({
        id: record.id,
        ownerId: "123",
        kind: "lead",
        content: "Acme replied asking for pricing",
        title: null,
        status: null,
        metadata: {},
        dedupeKey: null,
        eventIdempotencyKey: `remember:${record.id}`,
      });
      expect(record.ownerId).toBe("123");
    });

    it("accepts every supported memory kind", async () => {
      const kinds = [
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
      const { service, remember } = setup();

      for (const kind of kinds) {
        await service.remember("123", { kind, content: "x" });
      }
      expect(remember).toHaveBeenCalledTimes(kinds.length);
    });

    it("rejects invalid owner ids, kinds and content without calling the store", async () => {
      const { service, remember } = setup();

      await expect(
        service.remember("   ", { kind: "lead", content: "x" }),
      ).rejects.toThrow(/owner id/);
      await expect(
        service.remember("a".repeat(129), { kind: "lead", content: "x" }),
      ).rejects.toThrow(/owner id/);
      await expect(
        service.remember("123", { kind: "secret_notes", content: "x" }),
      ).rejects.toThrow(/kind/);
      await expect(
        service.remember("123", { kind: "lead", content: "   " }),
      ).rejects.toThrow(/content/);
      await expect(
        service.remember("123", {
          kind: "lead",
          content: "x".repeat(20_001),
        }),
      ).rejects.toThrow(/content/);
      await expect(
        service.remember("123", {
          kind: "lead",
          content: "x",
          title: "t".repeat(201),
        }),
      ).rejects.toThrow(/title/);
      await expect(
        service.remember("123", {
          kind: "lead",
          content: "x",
          status: "s".repeat(101),
        }),
      ).rejects.toThrow(/status/);
      await expect(service.remember("123", null)).rejects.toThrow(
        /Invalid memory input/,
      );
      expect(remember).not.toHaveBeenCalled();
    });

    it("rejects invalid dedupe keys", async () => {
      const { service, remember } = setup();

      for (const dedupeKey of [
        "",
        " has space",
        "bad/slash",
        "a".repeat(201),
      ]) {
        await expect(
          service.remember("123", {
            kind: "lead",
            content: "x",
            dedupeKey,
          }),
        ).rejects.toThrow(/dedupeKey/);
      }
      expect(remember).not.toHaveBeenCalled();
    });

    it("rejects oversized or unserialisable metadata", async () => {
      const { service, remember } = setup();

      const tooManyKeys: Record<string, unknown> = {};
      for (let index = 0; index < 51; index += 1) {
        tooManyKeys[`key${index}`] = index;
      }
      await expect(
        service.remember("123", {
          kind: "lead",
          content: "x",
          metadata: tooManyKeys,
        }),
      ).rejects.toThrow(/metadata/);

      await expect(
        service.remember("123", {
          kind: "lead",
          content: "x",
          metadata: { big: "a".repeat(8200) },
        }),
      ).rejects.toThrow(/metadata/);

      const circular: Record<string, unknown> = {};
      circular.self = circular;
      await expect(
        service.remember("123", {
          kind: "lead",
          content: "x",
          metadata: circular,
        }),
      ).rejects.toThrow(/metadata/);

      expect(remember).not.toHaveBeenCalled();
    });

    it("rejects invalid source references", async () => {
      const { service, remember } = setup();

      await expect(
        service.remember("123", { kind: "lead", content: "x" }, { chatId: -1 }),
      ).rejects.toThrow(/source/);
      await expect(
        service.remember(
          "123",
          { kind: "lead", content: "x" },
          { updateId: 1.5 },
        ),
      ).rejects.toThrow(/source/);
      await expect(
        service.remember(
          "123",
          { kind: "lead", content: "x" },
          { messageId: Number.MAX_SAFE_INTEGER + 1 },
        ),
      ).rejects.toThrow(/source/);
      expect(remember).not.toHaveBeenCalled();
    });

    it("never echoes rejected values in validation errors", async () => {
      const { service } = setup();
      const secret = "SENSITIVE_VALUE_NOT_TO_ECHO";

      const errors: string[] = [];
      for (const input of [
        { kind: "lead", content: secret.repeat(3000) },
        { kind: "lead", content: "x", dedupeKey: `${secret}/bad` },
        { kind: secret, content: "x" },
      ]) {
        await service.remember("123", input).catch((error: unknown) => {
          errors.push(String(error));
        });
      }
      expect(errors).toHaveLength(3);
      for (const message of errors) {
        expect(message).not.toContain(secret);
      }
    });
  });

  describe("recall", () => {
    it("applies defaults and forwards filters", async () => {
      const { service, recall } = setup();

      await service.recall(" 123 ");
      expect(recall).toHaveBeenLastCalledWith({
        ownerId: "123",
        limit: 10,
        includeArchived: false,
      });

      await service.recall("123", {
        kind: "outreach_draft",
        query: "  pricing follow-up  ",
        limit: 50,
        includeArchived: true,
      });
      expect(recall).toHaveBeenLastCalledWith({
        ownerId: "123",
        kind: "outreach_draft",
        query: "pricing follow-up",
        limit: 50,
        includeArchived: true,
      });
    });

    it("rejects invalid recall input", async () => {
      const { service, recall } = setup();

      await expect(service.recall("  ")).rejects.toThrow(/owner id/);
      await expect(
        service.recall("123", { kind: "not_a_kind" }),
      ).rejects.toThrow(/kind/);
      await expect(service.recall("123", { query: "   " })).rejects.toThrow(
        /query/,
      );
      await expect(
        service.recall("123", { query: "x".repeat(201) }),
      ).rejects.toThrow(/query/);
      await expect(service.recall("123", { limit: 0 })).rejects.toThrow(
        /limit/,
      );
      await expect(service.recall("123", { limit: 51 })).rejects.toThrow(
        /limit/,
      );
      await expect(service.recall("123", { limit: 1.5 })).rejects.toThrow(
        /limit/,
      );
      await expect(
        service.recall("123", { includeArchived: "yes" }),
      ).rejects.toThrow(/includeArchived/);
      expect(recall).not.toHaveBeenCalled();
    });
  });

  describe("update", () => {
    it("validates and forwards only the provided fields with an idempotency key", async () => {
      const { service, update } = setup();
      const id = "123e4567-e89b-12d3-a456-426614174000";

      const result = await service.update(" 123 ", {
        id,
        kind: "customer",
        content: " Updated content ",
        title: " Updated title ",
        status: "active",
        metadata: { tier: "vip" },
        dedupeKey: "customer:acme",
      });

      expect(result).toBeNull();
      expect(update).toHaveBeenCalledWith({
        ownerId: "123",
        memoryId: id,
        kind: "customer",
        content: "Updated content",
        title: "Updated title",
        status: "active",
        metadata: { tier: "vip" },
        dedupeKey: "customer:acme",
        eventIdempotencyKey: expect.stringMatching(/^update:/),
      });
    });

    it("rejects invalid or empty updates without calling the store", async () => {
      const { service, update } = setup();
      const id = "123e4567-e89b-12d3-a456-426614174000";

      await expect(service.update(" ", { id, content: "x" })).rejects.toThrow(
        /owner id/,
      );
      await expect(
        service.update("123", { id: "not-a-uuid", content: "x" }),
      ).rejects.toThrow(/id/);
      await expect(service.update("123", { id })).rejects.toThrow(
        /at least one field/,
      );
      await expect(
        service.update("123", { id, kind: "unknown_kind" }),
      ).rejects.toThrow(/kind/);
      await expect(
        service.update("123", { id, content: "x", dedupeKey: "bad key" }),
      ).rejects.toThrow(/dedupeKey/);
      expect(update).not.toHaveBeenCalled();
    });
  });

  describe("archive", () => {
    it("validates a UUID and forwards the deterministic event key", async () => {
      const { service, archive } = setup();
      const id = "123e4567-e89b-12d3-a456-426614174000";

      const result = await service.archive(" 123 ", id);

      expect(result).toBeNull();
      expect(archive).toHaveBeenCalledWith({
        ownerId: "123",
        memoryId: id,
        eventIdempotencyKey: `archive:${id}`,
      });
    });

    it("rejects invalid owner ids and non-UUID memory ids", async () => {
      const { service, archive } = setup();

      await expect(
        service.archive("   ", "123e4567-e89b-12d3-a456-426614174000"),
      ).rejects.toThrow(/owner id/);
      await expect(service.archive("123", "not-a-uuid")).rejects.toThrow(
        /memory id/,
      );
      await expect(
        service.archive("123", "123e4567-e89b-12d3-a456-426614174000' drop"),
      ).rejects.toThrow(/memory id/);
      expect(archive).not.toHaveBeenCalled();
    });
  });
});
