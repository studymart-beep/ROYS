import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

function readRepoFile(relativePath: string): string {
  return readFileSync(
    fileURLToPath(new URL(`../${relativePath}`, import.meta.url)),
    "utf8",
  );
}

const migrationDirectory = fileURLToPath(
  new URL("../supabase/migrations/", import.meta.url),
);
const migrationFiles = readdirSync(migrationDirectory)
  .filter((name) => name.endsWith(".sql"))
  .sort();
const migrationSql = migrationFiles
  .map((name) => readFileSync(`${migrationDirectory}${name}`, "utf8"))
  .join("\n");

function compact(sql: string): string {
  return sql.replace(/\s+/g, " ").toLowerCase();
}

describe("Phase 4 migration invariants", () => {
  it("contains at least one correctly named migration", () => {
    expect(migrationFiles.length).toBeGreaterThan(0);
    for (const file of migrationFiles) {
      expect(file).toMatch(/^[0-9]{14}_[a-z0-9_]+\.sql$/);
    }
  });

  it("creates all four memory tables with UUID primary keys", () => {
    for (const table of [
      "conversations",
      "conversation_messages",
      "user_memories",
      "memory_events",
    ]) {
      expect(compact(migrationSql)).toContain(`create table public.${table} (`);
    }
    expect(compact(migrationSql).match(/id uuid primary key/g)).toHaveLength(4);
  });

  it("enforces ownership with composite foreign keys and deletion rules", () => {
    const sql = compact(migrationSql);
    expect(sql).toContain(
      "foreign key (conversation_id, owner_id) references public.conversations (id, owner_id) on delete cascade",
    );
    expect(sql).toContain(
      "foreign key (source_conversation_id, owner_id) references public.conversations (id, owner_id) on delete set null (source_conversation_id)",
    );
    expect(sql).toContain(
      "foreign key (memory_id, owner_id) references public.user_memories (id, owner_id) on delete cascade",
    );
  });

  it("prevents duplicate conversations, turns and memory events", () => {
    const sql = compact(migrationSql);
    expect(sql).toMatch(
      /unique\s*\(\s*owner_id,\s*channel,\s*external_chat_id\s*\)/,
    );
    expect(sql).toMatch(
      /unique\s*\(\s*conversation_id,\s*telegram_update_id,\s*role\s*\)/,
    );
    expect(sql).toMatch(/unique\s*\(\s*owner_id,\s*dedupe_key\s*\)/);
    expect(sql).toMatch(/unique\s*\(\s*owner_id,\s*idempotency_key\s*\)/);
  });

  it("enables RLS on every table with owner policies and no anon policies", () => {
    const sql = compact(migrationSql);
    for (const table of [
      "conversations",
      "conversation_messages",
      "user_memories",
      "memory_events",
    ]) {
      expect(sql).toContain(
        `alter table public.${table} enable row level security`,
      );
      expect(sql).toContain(
        `revoke all on table public.${table} from public, anon`,
      );
    }
    expect(sql).not.toMatch(/create policy [^;]+ to anon/);
    expect(sql).not.toMatch(/create policy [^;]+ to public/);
    expect(sql).toContain("owner_id = (select auth.uid())::text");
  });

  it("restricts RPC execution to the backend service role", () => {
    const sql = compact(migrationSql);
    expect(sql).toContain("create or replace function public.remember_memory");
    expect(sql).toContain("create or replace function public.archive_memory");
    expect(sql).toContain("security invoker");
    expect(sql).toContain("revoke all on function public.remember_memory");
    expect(sql).toContain("revoke all on function public.archive_memory");
    expect(sql).toContain("grant execute on function public.remember_memory");
    expect(sql).toContain("grant execute on function public.archive_memory");
    expect(sql).toContain("to service_role;");
  });
});

describe("production wiring invariants", () => {
  it("uses Supabase stores and memory tools in src/index.ts", () => {
    const index = readRepoFile("src/index.ts");
    expect(index).toContain("createSupabaseDatabase");
    expect(index).toContain("createSupabaseConversationStore");
    expect(index).toContain("createSupabaseMemoryStore");
    expect(index).toContain("createMemoryService");
    expect(index).toContain("createMemoryTools");
    expect(index).not.toMatch(/\bcreateInMemoryConversationStore\b/);
  });
});
