-- Allow a requester to remove their own completed extraction result and
-- periodically purge old terminal jobs whenever a shared worker claims work.
grant delete on public.question_extraction_jobs to authenticated;

create policy question_extraction_jobs_delete_own
on public.question_extraction_jobs for delete to authenticated
using (
  requested_by=(select auth.uid())
  and (select private.is_active_user())
);

create index question_extraction_jobs_terminal_cleanup_idx
  on public.question_extraction_jobs(completed_at)
  where status in ('completed','failed') and completed_at is not null;

create or replace function public.claim_question_extraction_job(target_worker text)
returns setof public.question_extraction_jobs
language plpgsql
security definer
set search_path=''
as $$
begin
  if target_worker is null or length(trim(target_worker))=0 or length(target_worker)>120 then
    raise exception 'Invalid worker ID';
  end if;

  delete from public.question_extraction_jobs
  where status in ('completed','failed')
    and completed_at < now()-interval '7 days';

  update public.question_extraction_jobs
  set status='queued',worker_id=null,started_at=null,updated_at=now()
  where status='processing'
    and updated_at < now()-interval '3 minutes';

  return query
  with candidate as (
    select id
    from public.question_extraction_jobs
    where status='queued'
    order by created_at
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
