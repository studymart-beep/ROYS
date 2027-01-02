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
