-- Phase 6: expand long-term business memory kinds and add owner corrections.
--
-- Existing memory rows remain valid. The new kinds let ROYS store durable
-- business knowledge for customers, prospects, campaigns, offers, competitors,
-- market research and verified task summaries without overloading the original
-- conversation/outreach categories.

alter table public.user_memories
  drop constraint user_memories_kind_valid;

alter table public.user_memories
  add constraint user_memories_kind_valid check (
    kind in (
      'instruction',
      'preference',
      'business_info',
      'decision',
      'strategy',
      'lead',
      'outreach_draft',
      'outreach_outcome',
      'research_finding',
      'customer',
      'prospect',
      'campaign',
      'offer',
      'competitor',
      'market_research',
      'task_summary'
    )
  );

alter table public.memory_events
  drop constraint memory_events_event_type_valid;

alter table public.memory_events
  add constraint memory_events_event_type_valid check (
    event_type in ('remembered', 'archived', 'reactivated', 'deleted', 'updated')
  );

-- Owner-scoped correction/update of one memory by id. Null update fields keep
-- the existing value. The memory row and audit event are written atomically;
-- reusing the same event idempotency key cannot create duplicate events.
create or replace function public.update_memory(
  p_owner_id text,
  p_memory_id uuid,
  p_kind text,
  p_content text,
  p_title text,
  p_status text,
  p_metadata jsonb,
  p_dedupe_key text,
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
  if p_owner_id is null or p_memory_id is null or p_event_idempotency_key is null then
    raise exception 'owner id, memory id and event idempotency key are required'
      using errcode = '22023';
  end if;

  select *
    into v_memory
    from public.user_memories
   where id = p_memory_id
     and owner_id = p_owner_id
     for update;

  if not found then
    return null;
  end if;

  update public.user_memories
     set kind = coalesce(p_kind, v_memory.kind),
         content = coalesce(p_content, v_memory.content),
         title = coalesce(p_title, v_memory.title),
         status = coalesce(p_status, v_memory.status),
         metadata = coalesce(p_metadata, v_memory.metadata),
         dedupe_key = coalesce(p_dedupe_key, v_memory.dedupe_key)
   where id = p_memory_id
     and owner_id = p_owner_id
  returning * into v_memory;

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
    'updated',
    p_event_idempotency_key,
    jsonb_build_object('kind', v_memory.kind, 'dedupe_key', v_memory.dedupe_key),
    v_memory.source_conversation_id,
    v_memory.source_update_id
  )
  on conflict (owner_id, idempotency_key) do nothing;

  return to_jsonb(v_memory);
end;
$$;

revoke all on function public.update_memory(
  text,
  uuid,
  text,
  text,
  text,
  text,
  jsonb,
  text,
  text
) from public, anon, authenticated;

grant execute on function public.update_memory(
  text,
  uuid,
  text,
  text,
  text,
  text,
  jsonb,
  text,
  text
) to service_role;
