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

No schema exists yet: migrations are added only when there is a real
schema requirement.
