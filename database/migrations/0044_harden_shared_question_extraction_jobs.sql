-- Harden job file ownership and reclaim abandoned jobs after worker crashes.
alter table public.question_extraction_jobs
  add constraint question_extraction_jobs_file_owner_path_check
  check (
    array_length(string_to_array(file_path,'/'),1)=4
    and split_part(file_path,'/',1)=requested_by::text
    and split_part(file_path,'/',2)=subject_id::text
    and split_part(file_path,'/',3)=id::text
    and split_part(file_path,'/',4)<>''
  );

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

  -- Requeue a processing job only when its row heartbeat has gone stale.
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
