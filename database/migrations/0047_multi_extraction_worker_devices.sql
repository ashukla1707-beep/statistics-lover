-- Multi-device extraction worker registry and account-scoped scheduling.
-- Each trusted host registers under one admin/owner account.

alter table public.question_extraction_workers
  add column owner_user_id uuid not null references auth.users(id) on delete cascade,
  add column platform text not null default 'unknown',
  add column architecture text not null default 'unknown',
  add column processor text,
  add column memory_gb numeric(7,2),
  add column model_name text not null default 'PaddleOCR',
  add column model_version text,
  add column capabilities jsonb not null default '[]'::jsonb,
  add column registered_at timestamptz not null default now(),
  add column disabled_at timestamptz,
  add constraint question_extraction_workers_platform_length check(char_length(platform) between 1 and 80),
  add constraint question_extraction_workers_architecture_length check(char_length(architecture) between 1 and 80),
  add constraint question_extraction_workers_processor_length check(processor is null or char_length(processor)<=200),
  add constraint question_extraction_workers_memory_check check(memory_gb is null or memory_gb between 0 and 4096),
  add constraint question_extraction_workers_model_name_length check(char_length(model_name) between 1 and 160),
  add constraint question_extraction_workers_model_version_length check(model_version is null or char_length(model_version)<=100),
  add constraint question_extraction_workers_capabilities_array check(jsonb_typeof(capabilities)='array');

create index question_extraction_workers_owner_last_seen_idx
  on public.question_extraction_workers(owner_user_id,last_seen desc);
create index question_extraction_workers_active_idx
  on public.question_extraction_workers(owner_user_id,last_seen desc)
  where disabled_at is null;

drop policy if exists question_extraction_workers_read_staff
  on public.question_extraction_workers;

create policy question_extraction_workers_read_owner
on public.question_extraction_workers for select to authenticated
using (
  (select private.is_active_user())
  and (
    owner_user_id=(select auth.uid())
    or (select private.has_any_role(array['admin','owner']::public.app_role[]))
  )
);

grant update(disabled_at) on public.question_extraction_workers to authenticated;

create policy question_extraction_workers_manage_own
on public.question_extraction_workers for update to authenticated
using (
  owner_user_id=(select auth.uid())
  and (select private.is_active_user())
  and (select private.has_any_role(array['admin','owner']::public.app_role[]))
)
with check (
  owner_user_id=(select auth.uid())
  and (select private.is_active_user())
  and (select private.has_any_role(array['admin','owner']::public.app_role[]))
);

create or replace function public.claim_question_extraction_job(target_worker text)
returns setof public.question_extraction_jobs
language plpgsql
security definer
set search_path=''
as $$
declare
  worker_owner uuid;
begin
  if target_worker is null or length(trim(target_worker))=0 or length(target_worker)>120 then
    raise exception 'Invalid worker ID';
  end if;

  select w.owner_user_id into worker_owner
  from public.question_extraction_workers w
  where w.worker_id=target_worker
    and w.disabled_at is null
    and w.last_seen > now()-interval '90 seconds'
  for update;

  if worker_owner is null then
    return;
  end if;

  -- Requeue jobs abandoned by a stopped worker. Heartbeat updates job.updated_at.
  update public.question_extraction_jobs
  set status='queued',worker_id=null,started_at=null,updated_at=now()
  where status='processing'
    and updated_at < now()-interval '3 minutes'
    and requested_by=worker_owner;

  return query
  with candidate as (
    select j.id
    from public.question_extraction_jobs j
    where j.status='queued'
      and j.requested_by=worker_owner
    order by j.created_at
    for update skip locked
    limit 1
  )
  update public.question_extraction_jobs j
  set status='processing',worker_id=target_worker,started_at=now(),updated_at=now()
  from candidate
  where j.id=candidate.id
  returning j.*;
end;
$$;

revoke all on function public.claim_question_extraction_job(text) from public,anon,authenticated;
grant execute on function public.claim_question_extraction_job(text) to service_role;
