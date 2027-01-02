-- Phase 6: owner-scoped CRM and research provenance.
--
-- Every table is scoped to the owning Telegram owner id and protected by RLS.
-- The Render backend uses the service-role key and still filters explicitly by
-- owner_id. Partial unique indexes prevent duplicate companies/contacts while
-- allowing records without that identifier. Source provenance is retained on
-- CRM records and in research_sources so research findings can be traced back
-- to the real URL and retrieval time.

create table public.companies (
  id uuid primary key default gen_random_uuid(),
  owner_id text not null,
  name text not null,
  domain text,
  website text,
  industry text,
  country text,
  description text,
  source_urls jsonb not null default '[]'::jsonb,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint companies_owner_id_valid check (
    owner_id = btrim(owner_id) and char_length(owner_id) between 1 and 128
  ),
  constraint companies_name_valid check (
    name = btrim(name) and char_length(name) between 1 and 200
  ),
  constraint companies_domain_valid check (
    domain is null
    or (domain = btrim(domain) and domain = lower(domain)
        and char_length(domain) between 1 and 253)
  ),
  constraint companies_website_valid check (
    website is null
    or (char_length(website) between 1 and 2048 and website ~ '^https?://')
  ),
  constraint companies_optional_fields_valid check (
    (industry is null or char_length(btrim(industry)) between 1 and 120)
    and (country is null or char_length(btrim(country)) between 1 and 120)
    and (description is null or char_length(btrim(description)) between 1 and 4000)
  ),
  constraint companies_json_valid check (
    jsonb_typeof(source_urls) = 'array' and pg_column_size(source_urls) <= 16384
    and jsonb_typeof(metadata) = 'object' and pg_column_size(metadata) <= 16384
  ),
  constraint companies_id_owner_key unique (id, owner_id)
);

create unique index companies_owner_domain_unique
  on public.companies (owner_id, domain)
  where domain is not null;

create index companies_owner_updated_idx
  on public.companies (owner_id, updated_at desc);

create table public.contacts (
  id uuid primary key default gen_random_uuid(),
  owner_id text not null,
  company_id uuid,
  full_name text not null,
  job_title text,
  email text,
  phone text,
  linkedin_url text,
  source_urls jsonb not null default '[]'::jsonb,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint contacts_owner_id_valid check (
    owner_id = btrim(owner_id) and char_length(owner_id) between 1 and 128
  ),
  constraint contacts_name_valid check (
    full_name = btrim(full_name) and char_length(full_name) between 1 and 200
  ),
  constraint contacts_optional_fields_valid check (
    (job_title is null or char_length(btrim(job_title)) between 1 and 160)
    and (email is null or (email = btrim(email) and email = lower(email)
        and char_length(email) between 3 and 320 and position('@' in email) > 1))
    and (phone is null or (phone = btrim(phone) and char_length(phone) between 3 and 60))
    and (linkedin_url is null or char_length(linkedin_url) <= 2048)
  ),
  constraint contacts_json_valid check (
    jsonb_typeof(source_urls) = 'array' and pg_column_size(source_urls) <= 16384
    and jsonb_typeof(metadata) = 'object' and pg_column_size(metadata) <= 16384
  ),
  constraint contacts_id_owner_key unique (id, owner_id),
  constraint contacts_company_owner_fkey
    foreign key (company_id, owner_id)
    references public.companies (id, owner_id)
    on delete set null (company_id)
);

create unique index contacts_owner_email_unique
  on public.contacts (owner_id, email)
  where email is not null;

create unique index contacts_owner_phone_unique
  on public.contacts (owner_id, phone)
  where phone is not null;

create index contacts_owner_company_idx
  on public.contacts (owner_id, company_id)
  where company_id is not null;

create index contacts_owner_updated_idx
  on public.contacts (owner_id, updated_at desc);

create table public.leads (
  id uuid primary key default gen_random_uuid(),
  owner_id text not null,
  company_id uuid,
  contact_id uuid,
  title text not null,
  stage text not null default 'new',
  score integer not null default 0,
  priority integer not null default 0,
  qualification_summary text,
  qualification jsonb not null default '{}'::jsonb,
  source_urls jsonb not null default '[]'::jsonb,
  dedupe_key text,
  next_follow_up_at timestamptz,
  last_contacted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint leads_owner_id_valid check (
    owner_id = btrim(owner_id) and char_length(owner_id) between 1 and 128
  ),
  constraint leads_title_valid check (
    title = btrim(title) and char_length(title) between 1 and 200
  ),
  constraint leads_stage_valid check (
    stage in (
      'new',
      'researching',
      'qualified',
      'contacted',
      'follow_up',
      'meeting',
      'proposal',
      'negotiation',
      'won',
      'lost'
    )
  ),
  constraint leads_score_valid check (score between 0 and 100),
  constraint leads_priority_valid check (priority between 0 and 100),
  constraint leads_dedupe_key_valid check (
    dedupe_key is null
    or (dedupe_key = btrim(dedupe_key) and char_length(dedupe_key) between 1 and 200)
  ),
  constraint leads_qualification_summary_valid check (
    qualification_summary is null
    or char_length(btrim(qualification_summary)) between 1 and 4000
  ),
  constraint leads_json_valid check (
    jsonb_typeof(qualification) = 'object' and pg_column_size(qualification) <= 16384
    and jsonb_typeof(source_urls) = 'array' and pg_column_size(source_urls) <= 16384
  ),
  constraint leads_owner_dedupe_key_key unique (owner_id, dedupe_key),
  constraint leads_id_owner_key unique (id, owner_id),
  constraint leads_company_owner_fkey
    foreign key (company_id, owner_id)
    references public.companies (id, owner_id)
    on delete set null (company_id),
  constraint leads_contact_owner_fkey
    foreign key (contact_id, owner_id)
    references public.contacts (id, owner_id)
    on delete set null (contact_id)
);

create index leads_owner_stage_updated_idx
  on public.leads (owner_id, stage, updated_at desc);

create index leads_owner_follow_up_idx
  on public.leads (owner_id, next_follow_up_at)
  where next_follow_up_at is not null;

create table public.crm_notes (
  id uuid primary key default gen_random_uuid(),
  owner_id text not null,
  entity_type text not null,
  entity_id uuid not null,
  content text not null,
  created_at timestamptz not null default now(),
  constraint crm_notes_owner_id_valid check (
    owner_id = btrim(owner_id) and char_length(owner_id) between 1 and 128
  ),
  constraint crm_notes_entity_type_valid check (
    entity_type in ('company', 'contact', 'lead')
  ),
  constraint crm_notes_content_valid check (
    content = btrim(content) and char_length(content) between 1 and 8000
  )
);

create index crm_notes_owner_entity_created_idx
  on public.crm_notes (owner_id, entity_type, entity_id, created_at desc);

create table public.lead_activities (
  id uuid primary key default gen_random_uuid(),
  owner_id text not null,
  lead_id uuid not null,
  activity_type text not null,
  summary text not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint lead_activities_owner_id_valid check (
    owner_id = btrim(owner_id) and char_length(owner_id) between 1 and 128
  ),
  constraint lead_activities_type_valid check (
    activity_type in (
      'created',
      'updated',
      'stage_changed',
      'note_added',
      'contacted',
      'follow_up_scheduled'
    )
  ),
  constraint lead_activities_summary_valid check (
    char_length(btrim(summary)) between 1 and 1000
  ),
  constraint lead_activities_metadata_valid check (
    jsonb_typeof(metadata) = 'object' and pg_column_size(metadata) <= 8192
  ),
  constraint lead_activities_lead_owner_fkey
    foreign key (lead_id, owner_id)
    references public.leads (id, owner_id)
    on delete cascade
);

create index lead_activities_owner_lead_created_idx
  on public.lead_activities (owner_id, lead_id, created_at desc);

create table public.research_sources (
  id uuid primary key default gen_random_uuid(),
  owner_id text not null,
  url text not null,
  title text,
  publisher text,
  retrieved_at timestamptz not null default now(),
  http_status integer,
  content_sha256 text,
  excerpt text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint research_sources_owner_id_valid check (
    owner_id = btrim(owner_id) and char_length(owner_id) between 1 and 128
  ),
  constraint research_sources_url_valid check (
    url = btrim(url) and char_length(url) between 8 and 2048
    and url ~ '^https?://'
  ),
  constraint research_sources_optional_valid check (
    (title is null or char_length(btrim(title)) between 1 and 500)
    and (publisher is null or char_length(btrim(publisher)) between 1 and 200)
    and (http_status is null or http_status between 100 and 599)
    and (content_sha256 is null or content_sha256 ~ '^[0-9a-f]{64}$')
    and (excerpt is null or char_length(excerpt) between 1 and 4000)
  ),
  constraint research_sources_metadata_valid check (
    jsonb_typeof(metadata) = 'object' and pg_column_size(metadata) <= 16384
  ),
  constraint research_sources_owner_url_key unique (owner_id, url)
);

create index research_sources_owner_retrieved_idx
  on public.research_sources (owner_id, retrieved_at desc);

create trigger companies_set_updated_at
  before update on public.companies
  for each row execute function public.set_updated_at();

create trigger contacts_set_updated_at
  before update on public.contacts
  for each row execute function public.set_updated_at();

create trigger leads_set_updated_at
  before update on public.leads
  for each row execute function public.set_updated_at();

alter table public.companies enable row level security;
alter table public.contacts enable row level security;
alter table public.leads enable row level security;
alter table public.crm_notes enable row level security;
alter table public.lead_activities enable row level security;
alter table public.research_sources enable row level security;

create policy companies_owner_select on public.companies for select to authenticated using (owner_id = (select auth.uid())::text);
create policy companies_owner_insert on public.companies for insert to authenticated with check (owner_id = (select auth.uid())::text);
create policy companies_owner_update on public.companies for update to authenticated using (owner_id = (select auth.uid())::text) with check (owner_id = (select auth.uid())::text);
create policy companies_owner_delete on public.companies for delete to authenticated using (owner_id = (select auth.uid())::text);

create policy contacts_owner_select on public.contacts for select to authenticated using (owner_id = (select auth.uid())::text);
create policy contacts_owner_insert on public.contacts for insert to authenticated with check (owner_id = (select auth.uid())::text);
create policy contacts_owner_update on public.contacts for update to authenticated using (owner_id = (select auth.uid())::text) with check (owner_id = (select auth.uid())::text);
create policy contacts_owner_delete on public.contacts for delete to authenticated using (owner_id = (select auth.uid())::text);

create policy leads_owner_select on public.leads for select to authenticated using (owner_id = (select auth.uid())::text);
create policy leads_owner_insert on public.leads for insert to authenticated with check (owner_id = (select auth.uid())::text);
create policy leads_owner_update on public.leads for update to authenticated using (owner_id = (select auth.uid())::text) with check (owner_id = (select auth.uid())::text);
create policy leads_owner_delete on public.leads for delete to authenticated using (owner_id = (select auth.uid())::text);

create policy crm_notes_owner_select on public.crm_notes for select to authenticated using (owner_id = (select auth.uid())::text);
create policy crm_notes_owner_insert on public.crm_notes for insert to authenticated with check (owner_id = (select auth.uid())::text);
create policy crm_notes_owner_update on public.crm_notes for update to authenticated using (owner_id = (select auth.uid())::text) with check (owner_id = (select auth.uid())::text);
create policy crm_notes_owner_delete on public.crm_notes for delete to authenticated using (owner_id = (select auth.uid())::text);

create policy lead_activities_owner_select on public.lead_activities for select to authenticated using (owner_id = (select auth.uid())::text);
create policy lead_activities_owner_insert on public.lead_activities for insert to authenticated with check (owner_id = (select auth.uid())::text);

create policy research_sources_owner_select on public.research_sources for select to authenticated using (owner_id = (select auth.uid())::text);
create policy research_sources_owner_insert on public.research_sources for insert to authenticated with check (owner_id = (select auth.uid())::text);
create policy research_sources_owner_update on public.research_sources for update to authenticated using (owner_id = (select auth.uid())::text) with check (owner_id = (select auth.uid())::text);

revoke all on table public.companies from public, anon;
revoke all on table public.contacts from public, anon;
revoke all on table public.leads from public, anon;
revoke all on table public.crm_notes from public, anon;
revoke all on table public.lead_activities from public, anon;
revoke all on table public.research_sources from public, anon;

revoke all on table public.companies from authenticated;
revoke all on table public.contacts from authenticated;
revoke all on table public.leads from authenticated;
revoke all on table public.crm_notes from authenticated;
revoke all on table public.lead_activities from authenticated;
revoke all on table public.research_sources from authenticated;

grant select, insert, update, delete on table public.companies to authenticated;
grant select, insert, update, delete on table public.contacts to authenticated;
grant select, insert, update, delete on table public.leads to authenticated;
grant select, insert, update, delete on table public.crm_notes to authenticated;
grant select, insert on table public.lead_activities to authenticated;
grant select, insert, update on table public.research_sources to authenticated;

grant all privileges on table public.companies to service_role;
grant all privileges on table public.contacts to service_role;
grant all privileges on table public.leads to service_role;
grant all privileges on table public.crm_notes to service_role;
grant all privileges on table public.lead_activities to service_role;
grant all privileges on table public.research_sources to service_role;
