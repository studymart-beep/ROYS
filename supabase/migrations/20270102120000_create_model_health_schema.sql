-- Dynamic Gemini multi-model engine: project-scoped model health/quota state.
--
-- Gemini free-tier quotas are enforced per Google Cloud project + model, not
-- per API key, so these records intentionally have no owner_id: they describe
-- the project's model pool. The table is backend-only (service_role); RLS is
-- enabled with no anon/authenticated policies, and all privileges are revoked
-- from public/anon/authenticated.
--
-- Records contain only operational metadata (model ids, capability flags,
-- quota limits/counters, cooldowns, error summaries) - never prompts,
-- responses or credentials.

create table public.gemini_model_health (
  model_id text primary key,
  display_name text,
  description text,
  first_discovered_at timestamptz not null,
  last_discovered_at timestamptz not null,
  last_checked_at timestamptz,
  last_verified_at timestamptz,
  free_tier_eligibility text not null,
  eligibility_reason text,
  capabilities jsonb not null default '{}'::jsonb,
  status text not null,
  in_pool boolean not null default false,
  last_error jsonb,
  cooldown_until timestamptz,
  consecutive_failures integer not null default 0,
  success_count integer not null default 0,
  failure_count integer not null default 0,
  latency_ms integer,
  quota jsonb not null default '{}'::jsonb,
  last_used_at timestamptz,
  constraint gemini_model_health_model_id_valid check (
    model_id = btrim(model_id)
    and char_length(model_id) between 1 and 200
  ),
  constraint gemini_model_health_display_name_valid check (
    display_name is null
    or (char_length(btrim(display_name)) between 1 and 200)
  ),
  constraint gemini_model_health_description_valid check (
    description is null
    or (char_length(btrim(description)) between 1 and 500)
  ),
  constraint gemini_model_health_eligibility_valid check (
    free_tier_eligibility in ('eligible', 'ineligible', 'unverified')
  ),
  constraint gemini_model_health_eligibility_reason_valid check (
    eligibility_reason is null
    or (char_length(btrim(eligibility_reason)) between 1 and 200)
  ),
  constraint gemini_model_health_status_valid check (
    status in (
      'available',
      'cooling_down',
      'quota_exhausted',
      'unavailable',
      'disabled',
      'unverified'
    )
  ),
  constraint gemini_model_health_json_valid check (
    jsonb_typeof(capabilities) = 'object'
    and pg_column_size(capabilities) <= 16384
    and jsonb_typeof(quota) = 'object'
    and pg_column_size(quota) <= 16384
    and (last_error is null or jsonb_typeof(last_error) = 'object')
    and (last_error is null or pg_column_size(last_error) <= 8192)
  ),
  constraint gemini_model_health_counts_valid check (
    consecutive_failures >= 0
    and success_count >= 0
    and failure_count >= 0
    and (latency_ms is null or latency_ms >= 0)
  )
);

create index gemini_model_health_status_idx
  on public.gemini_model_health (status, in_pool);

alter table public.gemini_model_health enable row level security;

revoke all on table public.gemini_model_health from public, anon, authenticated;
grant all privileges on table public.gemini_model_health to service_role;
