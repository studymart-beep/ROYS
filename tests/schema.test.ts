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
    const phase4Sql = compact(
      readRepoFile(
        "supabase/migrations/20270101180323_create_memory_schema.sql",
      ),
    );
    for (const table of [
      "conversations",
      "conversation_messages",
      "user_memories",
      "memory_events",
    ]) {
      expect(phase4Sql).toContain(`create table public.${table} (`);
    }
    expect(phase4Sql.match(/id uuid primary key/g)).toHaveLength(4);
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

describe("model health schema invariants", () => {
  it("creates a backend-only gemini_model_health table keyed by model_id", () => {
    const sql = compact(migrationSql);
    expect(sql).toContain("create table public.gemini_model_health (");
    expect(sql).toContain("model_id text primary key");
    expect(sql).toContain(
      "alter table public.gemini_model_health enable row level security",
    );
    expect(sql).toContain(
      "revoke all on table public.gemini_model_health from public, anon, authenticated",
    );
    expect(sql).toContain(
      "grant all privileges on table public.gemini_model_health to service_role",
    );
    expect(sql).not.toMatch(/create policy [^;]*gemini_model_health/);
  });
});

describe("Phase 6 schema invariants", () => {
  it("expands memory kinds and provides an owner-scoped update RPC", () => {
    const sql = compact(
      readRepoFile(
        "supabase/migrations/20270102130000_expand_memory_kinds_and_updates.sql",
      ),
    );
    for (const kind of [
      "customer",
      "prospect",
      "campaign",
      "offer",
      "competitor",
      "market_research",
      "task_summary",
    ]) {
      expect(sql).toContain(`'${kind}'`);
    }
    expect(sql).toContain("'updated'");
    expect(sql).toContain("create or replace function public.update_memory");
    expect(sql).toContain("security invoker");
    expect(sql).toContain("revoke all on function public.update_memory");
    expect(sql).toContain("grant execute on function public.update_memory");
    expect(sql).toContain("where id = p_memory_id and owner_id = p_owner_id");
  });

  it("creates CRM and research tables with owner-scoped keys, RLS and provenance", () => {
    const sql = compact(
      readRepoFile(
        "supabase/migrations/20270102131000_create_crm_and_research_schema.sql",
      ),
    );
    for (const table of [
      "companies",
      "contacts",
      "leads",
      "crm_notes",
      "lead_activities",
      "research_sources",
    ]) {
      expect(sql).toContain(`create table public.${table} (`);
      expect(sql).toContain(
        `alter table public.${table} enable row level security`,
      );
      expect(sql).toContain(
        `revoke all on table public.${table} from public, anon`,
      );
      expect(sql).toContain(
        `grant all privileges on table public.${table} to service_role`,
      );
    }
    expect(sql).toContain("foreign key (lead_id, owner_id)");
    expect(sql).toContain("foreign key (company_id, owner_id)");
    expect(sql).toContain("on delete cascade");
    expect(sql).toContain(
      "research_sources_owner_url_key unique (owner_id, url)",
    );
    expect(sql).toContain("companies_owner_domain_unique");
    expect(sql).not.toMatch(/create policy [^;]+ to anon/);
    expect(sql).not.toMatch(/create policy [^;]+ to public/);
  });

  it("creates the task engine schema with leases, idempotency and service-role RPCs", () => {
    const sql = compact(
      readRepoFile(
        "supabase/migrations/20270102132000_create_task_engine_schema.sql",
      ),
    );
    for (const table of ["tasks", "task_steps", "scheduled_jobs"]) {
      expect(sql).toContain(`create table public.${table} (`);
      expect(sql).toContain(
        `alter table public.${table} enable row level security`,
      );
      expect(sql).toContain(
        `revoke all on table public.${table} from public, anon`,
      );
      expect(sql).toContain(
        `grant all privileges on table public.${table} to service_role`,
      );
    }
    expect(sql).toContain(
      "tasks_owner_idempotency_key unique (owner_id, idempotency_key)",
    );
    expect(sql).toContain(
      "task_steps_task_index_key unique (task_id, step_index)",
    );
    expect(sql).toContain("create or replace function public.claim_next_task");
    expect(sql).toContain("for update skip locked");
    expect(sql).toContain(
      "create or replace function public.extend_task_lease",
    );
    expect(sql).toContain(
      "create or replace function public.claim_due_scheduled_jobs",
    );
    expect(sql).toContain("on conflict (owner_id, idempotency_key) do nothing");
    expect(sql).toContain(
      "grant execute on function public.claim_next_task(text, text, timestamptz, integer)",
    );
    expect(sql).toContain(
      "grant execute on function public.extend_task_lease(uuid, text, text, timestamptz, integer)",
    );
    expect(sql).toContain(
      "grant execute on function public.claim_due_scheduled_jobs(text, timestamptz, integer)",
    );
  });
});

describe("production wiring invariants", () => {
  it("uses Supabase stores, memory tools and the dynamic Gemini engine in src/index.ts", () => {
    const index = readRepoFile("src/index.ts");
    expect(index).toContain("createSupabaseDatabase");
    expect(index).toContain("createSupabaseConversationStore");
    expect(index).toContain("createSupabaseMemoryStore");
    expect(index).toContain("createMemoryService");
    expect(index).toContain("createMemoryTools");
    expect(index).toContain("createGeminiEngine");
    expect(index).toContain("createSupabaseModelHealthStore");
    expect(index).toContain("preferredModel");
    expect(index).toContain("formatModelHealthReport");
    expect(index).not.toMatch(/\bcreateInMemoryConversationStore\b/);
    expect(index).not.toMatch(/\bcreateGeminiProvider\b/);
  });

  it("wires CRM, research, tasks, memory context and integration status into src/index.ts", () => {
    const index = readRepoFile("src/index.ts");
    for (const symbol of [
      "createSupabaseCrmStore",
      "createCrmService",
      "createCrmTools",
      "createSupabaseResearchStore",
      "createSafeWebFetcher",
      "createWebSearchProvider",
      "createResearchService",
      "createResearchTools",
      "createSupabaseTaskStore",
      "createTaskService",
      "createTaskTools",
      "createTaskRunner",
      "createMemoryContextProvider",
      "createIntegrationStatusTool",
    ]) {
      expect(index).toContain(symbol);
    }
    expect(index).toContain("contextProvider");
    expect(index).toContain("taskRunner.start()");
    expect(index).toContain("taskRunner.stop()");
    expect(index).toContain("baseToolRegistry");
    // The runner must receive the base registry without task tools.
    expect(index).toMatch(/registry:\s*baseToolRegistry/);
  });

  it("keeps external sends, ad-account actions and payments out of registered tool names", () => {
    const files = [
      "src/crm/tools.ts",
      "src/research/tools.ts",
      "src/tasks/tools.ts",
      "src/memory/tools.ts",
      "src/integrations/status.ts",
      "src/ai/tools.ts",
    ];
    const combined = files.map(readRepoFile).join("\n");
    expect(combined).not.toMatch(
      /name:\s*["'](?:send_email|send_message|purchase|create_campaign|update_ad|delete_account)["']/,
    );
  });
});
