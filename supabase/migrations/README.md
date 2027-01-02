# Migrations

Version-controlled SQL migrations for ROYS.

## Rules

- One file per change, named `YYYYMMDDHHMMSS_snake_case_name.sql`
  (14-digit UTC timestamp), e.g. `20270101120000_create_leads.sql`.
- Create files with `supabase migration new <name>` so the timestamp is correct.
- Migrations are **only** deployed by the `Supabase migrations` GitHub Actions
  workflow when they are pushed to `main`. Never run SQL manually in the
  Supabase dashboard - the remote history table and this directory would drift.
- Migrations are append-only. To change an applied migration, add a new one.

## Current schema

`20270101180323_create_memory_schema.sql` (Phase 4) creates:

- `conversations` - one row per owner + channel + external chat, unique per
  `(owner_id, channel, external_chat_id)`.
- `conversation_messages` - text turns with a monotonic sequence, owner-scoped
  composite foreign key, and a unique `(conversation_id, telegram_update_id,
role)` constraint so webhook retries cannot duplicate turns.
- `user_memories` - controlled long-term memories (explicit memory kinds,
  optional dedupe key, source conversation/message references, timestamps,
  active/archive state).
- `memory_events` - immutable audit/mutation events with a unique
  `(owner_id, idempotency_key)` constraint.

The migration also creates the atomic, idempotent `remember_memory` and
`archive_memory` RPCs, enables RLS on all four tables with owner-only policies
for `authenticated` (no `anon` policies), and restricts RPC execution to
`service_role`. The Render backend uses the service-role/secret key and filters
every query by `owner_id` explicitly.

`20270102120000_create_model_health_schema.sql` (Phase 5) creates:

- `gemini_model_health` - project-scoped per-model health and quota state for
  the dynamic Gemini engine, keyed by `model_id` text primary key: eligibility,
  eligibility reason, capabilities JSONB, operational status, in-pool flag,
  last error JSONB, cooldown, success/failure counters, latency, quota state
  JSONB and timestamps. No prompts, responses or credentials are stored.

RLS is enabled on `gemini_model_health` with no anon/authenticated policies;
all privileges are revoked from `public`, `anon` and `authenticated`, and
granted only to `service_role`.

`20270102130000_expand_memory_kinds_and_updates.sql` (Phase 6) expands
`user_memories.kind` (adding `customer`, `prospect`, `campaign`, `offer`,
`competitor`, `market_research`, `task_summary`) and allows `updated` memory
events. It adds the atomic, owner-scoped `update_memory` RPC
(`security invoker`, execute revoked from public/anon/authenticated and
granted to `service_role` only) which updates one owned memory row and writes
an idempotent `updated` event in the same transaction.

`20270102131000_create_crm_and_research_schema.sql` (Phase 6) creates
owner-scoped CRM and research provenance tables:

- `companies` - normalized name/domain/website and optional firmographics,
  source URLs and metadata; partial unique index prevents duplicate domains per
  owner while allowing records without a domain.
- `contacts` - company link, public contact details, source URLs; partial unique
  indexes on normalized email/phone prevent duplicates per owner when present.
- `leads` - company/contact links, pipeline stage, score/priority,
  qualification summary/JSONB, source URLs, optional dedupe key, follow-up and
  last-contacted timestamps.
- `crm_notes` - notes attached to a company, contact or lead (owner-checked).
- `lead_activities` - append-only lead history (`created`, `updated`,
  `stage_changed`, `note_added`, `contacted`, `follow_up_scheduled`) with
  summaries and metadata.
- `research_sources` - stored public URL provenance (title, snippet/summary,
  retrieved timestamp, HTTP status, content SHA-256, metadata), unique per
  `(owner_id, url)`.

All six tables enable RLS with owner-only policies for `authenticated`
(`owner_id = (select auth.uid())::text`) and no `anon`/`public` policies.
Privileges are revoked from `public` and `anon`; `authenticated` receives only
the operations each table needs (`lead_activities` is append-only: select and
insert) subject to RLS; `service_role` receives all privileges. The backend
still filters every query explicitly by `owner_id`. Composite foreign keys
include `owner_id` so cross-owner references are impossible.

`20270102132000_create_task_engine_schema.sql` (Phase 6) creates the persistent
autonomous task engine:

- `tasks` - owner/chat-scoped task queue state (`queued`, `running`,
  `completed`, `failed`, `cancelled`), priority, progress, JSONB plan, result,
  sanitized error, optional owner-scoped idempotency key, attempts/max attempts,
  `next_run_at`, lease owner/until, timestamps.
- `task_steps` - ordered per-task plan steps with status, attempts, output,
  sanitized error and timestamps; unique `(task_id, step_index)`.
- `scheduled_jobs` - owner/chat-scoped `once`/`interval`/`daily`/`weekly`
  schedules with `next_run_at`, status (`active`, `paused`, `completed`,
  `cancelled`) and last run/task references.

All three tables enable RLS with owner-only policies for `authenticated` and
no `anon`/`public` policies. Privileges are revoked from `public` and `anon`;
`authenticated` has owner-scoped DML subject to RLS, and `service_role` has all
privileges. The backend filters every query by `owner_id`. Three
`security invoker` RPCs are granted to `service_role` only:

- `claim_next_task` - atomically fails tasks whose lease expired with no
  attempts left, requeues recoverable expired tasks, resets interrupted steps
  and claims one due task (`for update skip locked`) by priority and age.
- `extend_task_lease` - renews a lease only while the task is running and owned
  by the same worker; returns false if cancelled or stolen.
- `claim_due_scheduled_jobs` - atomically converts due active schedules into
  queued tasks with deterministic `schedule:<jobId>:<epoch>` idempotency keys,
  advances recurring `next_run_at`, and completes one-off jobs.

## CI/CD

`.github/workflows/supabase-migrations.yml` validates `supabase/config.jsonc`,
checks file naming, links the project with GitHub Secrets and runs
`supabase db push --remote` on every push to `main` that touches `supabase/`.

Required GitHub repository secrets:

| Secret                  | Purpose                                         |
| ----------------------- | ----------------------------------------------- |
| `SUPABASE_ACCESS_TOKEN` | Supabase personal access token (CLI auth)       |
| `SUPABASE_DB_PASSWORD`  | Project database password (used by `db push`)   |
| `SUPABASE_PROJECT_REF`  | 20-character project ref from the dashboard URL |

If the migration workflow has not run successfully, the backend starts (it
logs a connectivity/schema warning) but database-backed requests fail honestly
until the schema is applied.
