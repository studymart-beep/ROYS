-- Phase 4: persistent conversation history and long-term memory.
--
-- Ownership model:
-- - Every row carries owner_id (the Telegram owner id today; ready for more
--   owners later).
-- - Child tables reference the owner's conversation/memory via composite
--   foreign keys so a row can never point at another owner's record.
-- - RLS is enabled on every table. Only authenticated owner-scoped policies
--   exist (no anon policies). The Render backend uses the service-role/secret
--   key and still filters every query by owner_id explicitly.
--
-- Idempotency:
-- - conversations are unique per (owner_id, channel, external_chat_id).
-- - conversation_messages are unique per
--   (conversation_id, telegram_update_id, role), preventing duplicate turns
--   when Telegram retries a webhook update.
-- - memory_events are unique per (owner_id, idempotency_key), preventing
--   duplicate audit/mutation events on retries.

create table public.conversations (
  id uuid primary key default gen_random_uuid(),
  owner_id text not null,
  channel text not null default 'telegram',
  external_chat_id text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint conversations_owner_id_valid check (
    owner_id = btrim(owner_id)
    and char_length(owner_id) between 1 and 128
  ),
  constraint conversations_channel_valid check (
    channel ~ '^[a-z][a-z0-9_-]{0,31}$'
  ),
  constraint conversations_external_chat_id_valid check (
    external_chat_id = btrim(external_chat_id)
    and char_length(external_chat_id) between 1 and 128
  ),
  constraint conversations_owner_channel_chat_key unique (
    owner_id,
    channel,
    external_chat_id
  ),
  constraint conversations_id_owner_key unique (id, owner_id)
);

create table public.conversation_messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null,
  owner_id text not null,
  sequence bigint generated always as identity,
  role text not null,
  content text not null,
  telegram_update_id bigint,
  telegram_message_id bigint,
  created_at timestamptz not null default now(),
  constraint conversation_messages_role_valid check (role in ('user', 'model')),
  constraint conversation_messages_content_valid check (
    char_length(btrim(content)) between 1 and 100000
  ),
  constraint conversation_messages_update_id_valid check (
    telegram_update_id is null or telegram_update_id >= 0
  ),
  constraint conversation_messages_message_id_valid check (
    telegram_message_id is null or telegram_message_id >= 0
  ),
  constraint conversation_messages_conversation_owner_fkey
    foreign key (conversation_id, owner_id)
    references public.conversations (id, owner_id)
    on delete cascade,
  constraint conversation_messages_id_owner_key unique (id, owner_id),
  constraint conversation_messages_sequence_key unique (sequence),
  constraint conversation_messages_update_role_key unique (
    conversation_id,
    telegram_update_id,
    role
  )
);

create index conversation_messages_conversation_sequence_idx
  on public.conversation_messages (conversation_id, sequence);

create index conversation_messages_owner_created_idx
  on public.conversation_messages (owner_id, created_at);

create table public.user_memories (
  id uuid primary key default gen_random_uuid(),
  owner_id text not null,
  kind text not null,
  title text,
  content text not null,
  status text,
  metadata jsonb not null default '{}'::jsonb,
  dedupe_key text,
  is_active boolean not null default true,
  archived_at timestamptz,
  source_conversation_id uuid,
  source_update_id bigint,
  source_telegram_message_id bigint,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint user_memories_owner_id_valid check (
    owner_id = btrim(owner_id)
    and char_length(owner_id) between 1 and 128
  ),
  constraint user_memories_kind_valid check (
    kind in (
      'instruction',
      'preference',
      'business_info',
      'decision',
      'strategy',
      'lead',
      'outreach_draft',
      'outreach_outcome',
      'research_finding'
    )
  ),
  constraint user_memories_title_valid check (
    title is null
    or (title = btrim(title) and char_length(title) between 1 and 200)
  ),
  constraint user_memories_content_valid check (
    char_length(btrim(content)) between 1 and 20000
  ),
  constraint user_memories_status_valid check (
    status is null
    or (status = btrim(status) and char_length(status) between 1 and 100)
  ),
  constraint user_memories_metadata_valid check (
    jsonb_typeof(metadata) = 'object'
    and pg_column_size(metadata) <= 16384
  ),
  constraint user_memories_dedupe_key_valid check (
    dedupe_key is null
    or (dedupe_key = btrim(dedupe_key) and char_length(dedupe_key) between 1 and 200)
  ),
  constraint user_memories_archive_state_valid check (
    (is_active and archived_at is null)
    or (not is_active and archived_at is not null)
  ),
  constraint user_memories_source_update_id_valid check (
    source_update_id is null or source_update_id >= 0
  ),
  constraint user_memories_source_telegram_message_id_valid check (
    source_telegram_message_id is null or source_telegram_message_id >= 0
  ),
  constraint user_memories_owner_dedupe_key_key unique (owner_id, dedupe_key),
  constraint user_memories_id_owner_key unique (id, owner_id),
  constraint user_memories_source_conversation_owner_fkey
    foreign key (source_conversation_id, owner_id)
    references public.conversations (id, owner_id)
    on delete set null (source_conversation_id)
);

create index user_memories_owner_active_updated_idx
  on public.user_memories (owner_id, updated_at desc)
  where is_active;

create index user_memories_owner_active_kind_updated_idx
  on public.user_memories (owner_id, kind, updated_at desc)
  where is_active;

create index user_memories_source_conversation_idx
  on public.user_memories (source_conversation_id, owner_id)
  where source_conversation_id is not null;

create table public.memory_events (
  id uuid primary key default gen_random_uuid(),
  owner_id text not null,
  memory_id uuid not null,
  event_type text not null,
  idempotency_key text not null,
  payload jsonb not null default '{}'::jsonb,
  source_conversation_id uuid,
  source_update_id bigint,
  created_at timestamptz not null default now(),
  constraint memory_events_owner_id_valid check (
    owner_id = btrim(owner_id)
    and char_length(owner_id) between 1 and 128
  ),
  constraint memory_events_event_type_valid check (
    event_type in ('remembered', 'archived', 'reactivated', 'deleted')
  ),
  constraint memory_events_idempotency_key_valid check (
    idempotency_key = btrim(idempotency_key)
    and char_length(idempotency_key) between 1 and 200
  ),
  constraint memory_events_payload_valid check (
    jsonb_typeof(payload) = 'object'
    and pg_column_size(payload) <= 16384
  ),
  constraint memory_events_source_update_id_valid check (
    source_update_id is null or source_update_id >= 0
  ),
  constraint memory_events_owner_idempotency_key unique (
    owner_id,
    idempotency_key
  ),
  constraint memory_events_memory_owner_fkey
    foreign key (memory_id, owner_id)
    references public.user_memories (id, owner_id)
    on delete cascade,
  constraint memory_events_source_conversation_owner_fkey
    foreign key (source_conversation_id, owner_id)
    references public.conversations (id, owner_id)
    on delete set null (source_conversation_id)
);

create index memory_events_owner_memory_created_idx
  on public.memory_events (owner_id, memory_id, created_at desc);

create index memory_events_source_conversation_idx
  on public.memory_events (source_conversation_id, owner_id)
  where source_conversation_id is not null;

-- Keep updated_at accurate for mutable tables.
create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = pg_catalog.now();
  return new;
end;
$$;

create trigger conversations_set_updated_at
  before update on public.conversations
  for each row
  execute function public.set_updated_at();

create trigger user_memories_set_updated_at
  before update on public.user_memories
  for each row
  execute function public.set_updated_at();

-- Atomic, idempotent memory writes. The memory row and its audit event are
-- written in one transaction; retrying with the same idempotency key or
-- dedupe_key cannot create duplicates.
create or replace function public.remember_memory(
  p_memory_id uuid,
  p_owner_id text,
  p_kind text,
  p_content text,
  p_title text,
  p_status text,
  p_metadata jsonb,
  p_dedupe_key text,
  p_source_conversation_id uuid,
  p_source_update_id bigint,
  p_source_telegram_message_id bigint,
  p_event_idempotency_key text
)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_memory public.user_memories%rowtype;
begin
  if p_memory_id is null or p_event_idempotency_key is null then
    raise exception 'memory id and event idempotency key are required'
      using errcode = '22023';
  end if;

  if p_dedupe_key is not null then
    insert into public.user_memories (
      id,
      owner_id,
      kind,
      title,
      content,
      status,
      metadata,
      dedupe_key,
      is_active,
      archived_at,
      source_conversation_id,
      source_update_id,
      source_telegram_message_id
    )
    values (
      p_memory_id,
      p_owner_id,
      p_kind,
      p_title,
      p_content,
      p_status,
      coalesce(p_metadata, '{}'::jsonb),
      p_dedupe_key,
      true,
      null,
      p_source_conversation_id,
      p_source_update_id,
      p_source_telegram_message_id
    )
    on conflict (owner_id, dedupe_key) do update set
      kind = excluded.kind,
      title = excluded.title,
      content = excluded.content,
      status = excluded.status,
      metadata = excluded.metadata,
      is_active = true,
      archived_at = null,
      source_conversation_id = excluded.source_conversation_id,
      source_update_id = excluded.source_update_id,
      source_telegram_message_id = excluded.source_telegram_message_id
    returning * into v_memory;
  else
    insert into public.user_memories (
      id,
      owner_id,
      kind,
      title,
      content,
      status,
      metadata,
      dedupe_key,
      is_active,
      archived_at,
      source_conversation_id,
      source_update_id,
      source_telegram_message_id
    )
    values (
      p_memory_id,
      p_owner_id,
      p_kind,
      p_title,
      p_content,
      p_status,
      coalesce(p_metadata, '{}'::jsonb),
      null,
      true,
      null,
      p_source_conversation_id,
      p_source_update_id,
      p_source_telegram_message_id
    )
    on conflict (id) do update set
      kind = excluded.kind,
      title = excluded.title,
      content = excluded.content,
      status = excluded.status,
      metadata = excluded.metadata,
      is_active = true,
      archived_at = null,
      source_conversation_id = excluded.source_conversation_id,
      source_update_id = excluded.source_update_id,
      source_telegram_message_id = excluded.source_telegram_message_id
    where user_memories.owner_id = excluded.owner_id
    returning * into v_memory;
  end if;

  if not found then
    raise exception 'memory record could not be stored' using errcode = 'P0001';
  end if;

  insert into public.memory_events (
    owner_id,
    memory_id,
    event_type,
    idempotency_key,
    payload,
    source_conversation_id,
    source_update_id
  )
  values (
    p_owner_id,
    v_memory.id,
    'remembered',
    p_event_idempotency_key,
    jsonb_build_object('kind', v_memory.kind, 'dedupe_key', v_memory.dedupe_key),
    p_source_conversation_id,
    p_source_update_id
  )
  on conflict (owner_id, idempotency_key) do nothing;

  return to_jsonb(v_memory);
end;
$$;

create or replace function public.archive_memory(
  p_owner_id text,
  p_memory_id uuid,
  p_event_idempotency_key text
)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_memory public.user_memories%rowtype;
begin
  if p_memory_id is null or p_event_idempotency_key is null then
    raise exception 'memory id and event idempotency key are required'
      using errcode = '22023';
  end if;

  update public.user_memories
  set is_active = false,
      archived_at = coalesce(archived_at, now())
  where id = p_memory_id
    and owner_id = p_owner_id
  returning * into v_memory;

  if not found then
    return null;
  end if;

  insert into public.memory_events (
    owner_id,
    memory_id,
    event_type,
    idempotency_key,
    payload,
    source_conversation_id,
    source_update_id
  )
  values (
    p_owner_id,
    v_memory.id,
    'archived',
    p_event_idempotency_key,
    jsonb_build_object('kind', v_memory.kind),
    v_memory.source_conversation_id,
    v_memory.source_update_id
  )
  on conflict (owner_id, idempotency_key) do nothing;

  return to_jsonb(v_memory);
end;
$$;

-- Row Level Security: deny by default, owner-only policies for authenticated
-- sessions, no anon policies. The backend service role bypasses RLS and
-- applies owner filters in every query.
alter table public.conversations enable row level security;
alter table public.conversation_messages enable row level security;
alter table public.user_memories enable row level security;
alter table public.memory_events enable row level security;

create policy conversations_owner_select
  on public.conversations for select to authenticated
  using (owner_id = (select auth.uid())::text);
create policy conversations_owner_insert
  on public.conversations for insert to authenticated
  with check (owner_id = (select auth.uid())::text);
create policy conversations_owner_update
  on public.conversations for update to authenticated
  using (owner_id = (select auth.uid())::text)
  with check (owner_id = (select auth.uid())::text);
create policy conversations_owner_delete
  on public.conversations for delete to authenticated
  using (owner_id = (select auth.uid())::text);

create policy conversation_messages_owner_select
  on public.conversation_messages for select to authenticated
  using (owner_id = (select auth.uid())::text);
create policy conversation_messages_owner_insert
  on public.conversation_messages for insert to authenticated
  with check (owner_id = (select auth.uid())::text);
create policy conversation_messages_owner_update
  on public.conversation_messages for update to authenticated
  using (owner_id = (select auth.uid())::text)
  with check (owner_id = (select auth.uid())::text);
create policy conversation_messages_owner_delete
  on public.conversation_messages for delete to authenticated
  using (owner_id = (select auth.uid())::text);

create policy user_memories_owner_select
  on public.user_memories for select to authenticated
  using (owner_id = (select auth.uid())::text);
create policy user_memories_owner_insert
  on public.user_memories for insert to authenticated
  with check (owner_id = (select auth.uid())::text);
create policy user_memories_owner_update
  on public.user_memories for update to authenticated
  using (owner_id = (select auth.uid())::text)
  with check (owner_id = (select auth.uid())::text);
create policy user_memories_owner_delete
  on public.user_memories for delete to authenticated
  using (owner_id = (select auth.uid())::text);

create policy memory_events_owner_select
  on public.memory_events for select to authenticated
  using (owner_id = (select auth.uid())::text);
create policy memory_events_owner_insert
  on public.memory_events for insert to authenticated
  with check (owner_id = (select auth.uid())::text);

-- Least-privilege grants. Supabase creates default grants for anon and
-- authenticated, so tighten them explicitly.
revoke all on table public.conversations from public, anon;
revoke all on table public.conversation_messages from public, anon;
revoke all on table public.user_memories from public, anon;
revoke all on table public.memory_events from public, anon;

revoke all on table public.conversations from authenticated;
revoke all on table public.conversation_messages from authenticated;
revoke all on table public.user_memories from authenticated;
revoke all on table public.memory_events from authenticated;
grant select, insert, update, delete on table public.conversations to authenticated;
grant select, insert, update, delete on table public.conversation_messages to authenticated;
grant select, insert, update, delete on table public.user_memories to authenticated;
grant select, insert on table public.memory_events to authenticated;

grant all privileges on table public.conversations to service_role;
grant all privileges on table public.conversation_messages to service_role;
grant all privileges on table public.user_memories to service_role;
grant all privileges on table public.memory_events to service_role;

revoke all on all sequences in schema public from public, anon, authenticated;
grant usage, select on all sequences in schema public to authenticated, service_role;

revoke all on function public.set_updated_at() from public, anon, authenticated;
revoke all on function public.remember_memory(
  uuid,
  text,
  text,
  text,
  text,
  text,
  jsonb,
  text,
  uuid,
  bigint,
  bigint,
  text
) from public, anon, authenticated;
grant execute on function public.remember_memory(
  uuid,
  text,
  text,
  text,
  text,
  text,
  jsonb,
  text,
  uuid,
  bigint,
  bigint,
  text
) to service_role;

revoke all on function public.archive_memory(text, uuid, text)
  from public, anon, authenticated;
grant execute on function public.archive_memory(text, uuid, text)
  to service_role;
