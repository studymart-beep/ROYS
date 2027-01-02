-- Phase 6: persistent autonomous task engine and scheduled jobs.
--
-- Tasks, steps and schedules are owner-scoped and stored in Supabase so they
-- survive Render restarts. Workers atomically claim queued tasks with a lease
-- via claim_next_task(), renew leases while executing steps, and the same RPC
-- recovers tasks whose worker disappeared. Scheduled jobs are atomically
-- converted into queued tasks with deterministic idempotency keys so a retried
-- scheduler tick cannot create duplicate task executions.

create table public.tasks (
  id uuid primary key default gen_random_uuid(),
  owner_id text not null,
  chat_id bigint not null,
  title text not null,
  objective text not null,
  status text not null default 'queued',
  priority integer not null default 50,
  progress integer not null default 0,
  plan jsonb not null default '[]'::jsonb,
  result text,
  error text,
  idempotency_key text,
  attempts integer not null default 0,
  max_attempts integer not null default 3,
  next_run_at timestamptz not null default now(),
  lease_owner text,
  lease_until timestamptz,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint tasks_owner_id_valid check (
    owner_id = btrim(owner_id) and char_length(owner_id) between 1 and 128
  ),
  constraint tasks_chat_id_valid check (chat_id >= 0),
  constraint tasks_title_valid check (
    title = btrim(title) and char_length(title) between 1 and 200
  ),
  constraint tasks_objective_valid check (
    objective = btrim(objective) and char_length(objective) between 1 and 8000
  ),
  constraint tasks_status_valid check (
    status in ('queued', 'running', 'completed', 'failed', 'cancelled')
  ),
  constraint tasks_priority_valid check (priority between 0 and 100),
  constraint tasks_progress_valid check (progress between 0 and 100),
  constraint tasks_plan_valid check (
    jsonb_typeof(plan) = 'array' and pg_column_size(plan) <= 32768
  ),
  constraint tasks_result_valid check (
    result is null or char_length(btrim(result)) between 1 and 50000
  ),
  constraint tasks_error_valid check (
    error is null or char_length(btrim(error)) between 1 and 2000
  ),
  constraint tasks_idempotency_key_valid check (
    idempotency_key is null
    or (idempotency_key = btrim(idempotency_key)
        and char_length(idempotency_key) between 1 and 200)
  ),
  constraint tasks_attempts_valid check (
    attempts >= 0 and max_attempts between 1 and 10
  ),
  constraint tasks_owner_idempotency_key unique (owner_id, idempotency_key),
  constraint tasks_id_owner_key unique (id, owner_id)
);

create index tasks_owner_due_idx
  on public.tasks (owner_id, status, priority desc, created_at)
  where status = 'queued';

create index tasks_running_lease_idx
  on public.tasks (owner_id, lease_until)
  where status = 'running';

create index tasks_owner_created_idx
  on public.tasks (owner_id, created_at desc);

create table public.task_steps (
  id uuid primary key default gen_random_uuid(),
  task_id uuid not null,
  owner_id text not null,
  step_index integer not null,
  title text not null,
  instruction text not null,
  status text not null default 'pending',
  attempts integer not null default 0,
  output text,
  error text,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint task_steps_owner_id_valid check (
    owner_id = btrim(owner_id) and char_length(owner_id) between 1 and 128
  ),
  constraint task_steps_index_valid check (step_index >= 0),
  constraint task_steps_title_valid check (
    title = btrim(title) and char_length(title) between 1 and 200
  ),
  constraint task_steps_instruction_valid check (
    instruction = btrim(instruction) and char_length(instruction) between 1 and 4000
  ),
  constraint task_steps_status_valid check (
    status in ('pending', 'running', 'completed', 'failed', 'skipped')
  ),
  constraint task_steps_attempts_valid check (attempts >= 0),
  constraint task_steps_output_valid check (
    output is null or char_length(btrim(output)) between 1 and 50000
  ),
  constraint task_steps_error_valid check (
    error is null or char_length(btrim(error)) between 1 and 2000
  ),
  constraint task_steps_task_owner_fkey
    foreign key (task_id, owner_id)
    references public.tasks (id, owner_id)
    on delete cascade,
  constraint task_steps_task_index_key unique (task_id, step_index),
  constraint task_steps_id_owner_key unique (id, owner_id)
);

create index task_steps_task_order_idx
  on public.task_steps (task_id, step_index);

create table public.scheduled_jobs (
  id uuid primary key default gen_random_uuid(),
  owner_id text not null,
  chat_id bigint not null,
  name text not null,
  objective text not null,
  recurrence text not null,
  interval_minutes integer,
  next_run_at timestamptz not null,
  status text not null default 'active',
  last_run_at timestamptz,
  last_task_id uuid references public.tasks (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint scheduled_jobs_owner_id_valid check (
    owner_id = btrim(owner_id) and char_length(owner_id) between 1 and 128
  ),
  constraint scheduled_jobs_chat_id_valid check (chat_id >= 0),
  constraint scheduled_jobs_name_valid check (
    name = btrim(name) and char_length(name) between 1 and 200
  ),
  constraint scheduled_jobs_objective_valid check (
    objective = btrim(objective) and char_length(objective) between 1 and 8000
  ),
  constraint scheduled_jobs_recurrence_valid check (
    recurrence in ('once', 'interval', 'daily', 'weekly')
  ),
  constraint scheduled_jobs_interval_valid check (
    (recurrence = 'interval' and interval_minutes between 1 and 43200)
    or (recurrence <> 'interval' and interval_minutes is null)
  ),
  constraint scheduled_jobs_status_valid check (
    status in ('active', 'paused', 'completed', 'cancelled')
  )
);

create index scheduled_jobs_owner_due_idx
  on public.scheduled_jobs (owner_id, status, next_run_at);

create trigger tasks_set_updated_at
  before update on public.tasks
  for each row execute function public.set_updated_at();

create trigger task_steps_set_updated_at
  before update on public.task_steps
  for each row execute function public.set_updated_at();

create trigger scheduled_jobs_set_updated_at
  before update on public.scheduled_jobs
  for each row execute function public.set_updated_at();

-- Atomically recover expired leases, then claim one queued task for this
-- owner/worker. Returns the claimed task row as jsonb, or null when idle.
create or replace function public.claim_next_task(
  p_owner_id text,
  p_worker_id text,
  p_now timestamptz,
  p_lease_ms integer
)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_task public.tasks%rowtype;
begin
  if p_owner_id is null or p_worker_id is null or p_now is null
     or p_lease_ms is null or p_lease_ms < 1000 or p_lease_ms > 3600000 then
    raise exception 'invalid task claim parameters' using errcode = '22023';
  end if;

  -- Tasks that exhausted their attempts while running are failed, not retried.
  update public.tasks
     set status = 'failed',
         error = coalesce(error, 'interrupted: worker lease expired'),
         completed_at = p_now,
         lease_owner = null,
         lease_until = null,
         updated_at = p_now
   where owner_id = p_owner_id
     and status = 'running'
     and (lease_until is null or lease_until <= p_now)
     and attempts >= max_attempts;

  -- Interrupted steps of still-recoverable tasks become pending again.
  update public.task_steps s
     set status = 'pending',
         output = null,
         error = coalesce(s.error, 'interrupted: worker lease expired'),
         updated_at = p_now
    from public.tasks t
   where s.task_id = t.id
     and s.owner_id = t.owner_id
     and s.status = 'running'
     and t.owner_id = p_owner_id
     and t.status = 'running'
     and (t.lease_until is null or t.lease_until <= p_now);

  -- Requeue recoverable interrupted tasks.
  update public.tasks
     set status = 'queued',
         lease_owner = null,
         lease_until = null,
         next_run_at = p_now,
         updated_at = p_now
   where owner_id = p_owner_id
     and status = 'running'
     and (lease_until is null or lease_until <= p_now);

  -- Queued tasks that have no attempts left cannot be claimed.
  update public.tasks
     set status = 'failed',
         error = coalesce(error, 'maximum attempts reached'),
         completed_at = p_now,
         updated_at = p_now
   where owner_id = p_owner_id
     and status = 'queued'
     and attempts >= max_attempts;

  select *
    into v_task
    from public.tasks
   where owner_id = p_owner_id
     and status = 'queued'
     and next_run_at <= p_now
     and attempts < max_attempts
   order by priority desc, created_at asc
   for update skip locked
   limit 1;

  if not found then
    return null;
  end if;

  update public.tasks
     set status = 'running',
         attempts = attempts + 1,
         lease_owner = p_worker_id,
         lease_until = p_now + (p_lease_ms * interval '1 millisecond'),
         started_at = coalesce(started_at, p_now),
         updated_at = p_now
   where id = v_task.id
  returning * into v_task;

  return to_jsonb(v_task);
end;
$$;

-- Renew a running task lease. Returns false if the task was cancelled, failed
-- or claimed by a different worker, so the worker stops without duplicating
-- side effects.
create or replace function public.extend_task_lease(
  p_task_id uuid,
  p_owner_id text,
  p_worker_id text,
  p_now timestamptz,
  p_lease_ms integer
)
returns boolean
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  if p_task_id is null or p_owner_id is null or p_worker_id is null
     or p_now is null or p_lease_ms is null
     or p_lease_ms < 1000 or p_lease_ms > 3600000 then
    raise exception 'invalid task lease parameters' using errcode = '22023';
  end if;

  update public.tasks
     set lease_until = p_now + (p_lease_ms * interval '1 millisecond'),
         updated_at = p_now
   where id = p_task_id
     and owner_id = p_owner_id
     and status = 'running'
     and lease_owner = p_worker_id
     and (lease_until is null or lease_until > p_now);

  return found;
end;
$$;

-- Atomically turn due scheduled jobs into queued tasks and advance each
-- schedule. Idempotency is keyed by job id + scheduled run epoch.
create or replace function public.claim_due_scheduled_jobs(
  p_owner_id text,
  p_now timestamptz,
  p_limit integer default 10
)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_job public.scheduled_jobs%rowtype;
  v_task_id uuid;
  v_key text;
  v_candidate timestamptz;
  v_next timestamptz;
  v_count integer := 0;
begin
  if p_owner_id is null or p_now is null or p_limit is null
     or p_limit < 1 or p_limit > 100 then
    raise exception 'invalid scheduled job claim parameters' using errcode = '22023';
  end if;

  for v_job in
    select *
      from public.scheduled_jobs
     where owner_id = p_owner_id
       and status = 'active'
       and next_run_at <= p_now
     order by next_run_at asc
     for update skip locked
     limit p_limit
  loop
    v_key := 'schedule:' || v_job.id::text || ':' ||
      extract(epoch from v_job.next_run_at)::bigint::text;

    insert into public.tasks (
      owner_id,
      chat_id,
      title,
      objective,
      priority,
      idempotency_key,
      next_run_at
    )
    values (
      p_owner_id,
      v_job.chat_id,
      v_job.name,
      v_job.objective,
      50,
      v_key,
      p_now
    )
    on conflict (owner_id, idempotency_key) do nothing
    returning id into v_task_id;

    if v_task_id is null then
      select id
        into v_task_id
        from public.tasks
       where owner_id = p_owner_id
         and idempotency_key = v_key;
    end if;

    if v_job.recurrence = 'once' then
      v_next := v_job.next_run_at;
    elsif v_job.recurrence = 'interval' then
      v_candidate := v_job.next_run_at + make_interval(mins => v_job.interval_minutes);
      v_next := case when v_candidate <= p_now
        then p_now + make_interval(mins => v_job.interval_minutes)
        else v_candidate end;
    elsif v_job.recurrence = 'daily' then
      v_candidate := v_job.next_run_at + interval '1 day';
      v_next := case when v_candidate <= p_now
        then p_now + interval '1 day'
        else v_candidate end;
    else
      v_candidate := v_job.next_run_at + interval '7 days';
      v_next := case when v_candidate <= p_now
        then p_now + interval '7 days'
        else v_candidate end;
    end if;

    update public.scheduled_jobs
       set last_run_at = p_now,
           last_task_id = v_task_id,
           next_run_at = v_next,
           status = case when recurrence = 'once' then 'completed' else status end,
           updated_at = p_now
     where id = v_job.id;

    v_count := v_count + 1;
  end loop;

  return jsonb_build_object('enqueued', v_count);
end;
$$;

alter table public.tasks enable row level security;
alter table public.task_steps enable row level security;
alter table public.scheduled_jobs enable row level security;

create policy tasks_owner_select on public.tasks for select to authenticated using (owner_id = (select auth.uid())::text);
create policy tasks_owner_insert on public.tasks for insert to authenticated with check (owner_id = (select auth.uid())::text);
create policy tasks_owner_update on public.tasks for update to authenticated using (owner_id = (select auth.uid())::text) with check (owner_id = (select auth.uid())::text);
create policy tasks_owner_delete on public.tasks for delete to authenticated using (owner_id = (select auth.uid())::text);

create policy task_steps_owner_select on public.task_steps for select to authenticated using (owner_id = (select auth.uid())::text);
create policy task_steps_owner_insert on public.task_steps for insert to authenticated with check (owner_id = (select auth.uid())::text);
create policy task_steps_owner_update on public.task_steps for update to authenticated using (owner_id = (select auth.uid())::text) with check (owner_id = (select auth.uid())::text);
create policy task_steps_owner_delete on public.task_steps for delete to authenticated using (owner_id = (select auth.uid())::text);

create policy scheduled_jobs_owner_select on public.scheduled_jobs for select to authenticated using (owner_id = (select auth.uid())::text);
create policy scheduled_jobs_owner_insert on public.scheduled_jobs for insert to authenticated with check (owner_id = (select auth.uid())::text);
create policy scheduled_jobs_owner_update on public.scheduled_jobs for update to authenticated using (owner_id = (select auth.uid())::text) with check (owner_id = (select auth.uid())::text);
create policy scheduled_jobs_owner_delete on public.scheduled_jobs for delete to authenticated using (owner_id = (select auth.uid())::text);

revoke all on table public.tasks from public, anon;
revoke all on table public.task_steps from public, anon;
revoke all on table public.scheduled_jobs from public, anon;

revoke all on table public.tasks from authenticated;
revoke all on table public.task_steps from authenticated;
revoke all on table public.scheduled_jobs from authenticated;

grant select, insert, update, delete on table public.tasks to authenticated;
grant select, insert, update, delete on table public.task_steps to authenticated;
grant select, insert, update, delete on table public.scheduled_jobs to authenticated;

grant all privileges on table public.tasks to service_role;
grant all privileges on table public.task_steps to service_role;
grant all privileges on table public.scheduled_jobs to service_role;

revoke all on function public.claim_next_task(text, text, timestamptz, integer)
  from public, anon, authenticated;
grant execute on function public.claim_next_task(text, text, timestamptz, integer)
  to service_role;

revoke all on function public.extend_task_lease(uuid, text, text, timestamptz, integer)
  from public, anon, authenticated;
grant execute on function public.extend_task_lease(uuid, text, text, timestamptz, integer)
  to service_role;

revoke all on function public.claim_due_scheduled_jobs(text, timestamptz, integer)
  from public, anon, authenticated;
grant execute on function public.claim_due_scheduled_jobs(text, timestamptz, integer)
  to service_role;
