-- Shared computer question extraction queue.
-- Files are private and are deleted by the worker after processing.

create table public.question_extraction_jobs (
  id uuid primary key default gen_random_uuid(),
  requested_by uuid not null references auth.users(id) on delete cascade,
  subject_id uuid not null references public.subjects(id) on delete cascade,
  module_id uuid references public.modules(id) on delete set null,
  lecture_id uuid references public.lectures(id) on delete set null,
  file_path text not null,
  status text not null default 'queued'
    check (status in ('queued','processing','completed','failed')),
  worker_id text,
  result_text text,
  page_count integer,
  error_message text,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  completed_at timestamptz,
  updated_at timestamptz not null default now(),
  constraint question_extraction_jobs_file_path_length check (char_length(file_path) between 1 and 500),
  constraint question_extraction_jobs_result_length check (result_text is null or char_length(result_text) <= 2000000),
  constraint question_extraction_jobs_page_count check (page_count is null or page_count between 1 and 100)
);

create index question_extraction_jobs_queue_idx
  on public.question_extraction_jobs(status,created_at)
  where status='queued';
create index question_extraction_jobs_requester_idx
  on public.question_extraction_jobs(requested_by,created_at desc);

create trigger question_extraction_jobs_set_updated_at
before update on public.question_extraction_jobs
for each row execute function public.set_updated_at();

alter table public.question_extraction_jobs enable row level security;
revoke all on public.question_extraction_jobs from anon,authenticated;
grant select,insert on public.question_extraction_jobs to authenticated;
grant all on public.question_extraction_jobs to service_role;

create policy question_extraction_jobs_insert_staff
on public.question_extraction_jobs for insert to authenticated
with check (
  requested_by=(select auth.uid())
  and (select private.is_active_user())
  and (
    (select private.has_any_role(array['content_manager','admin','owner']::public.app_role[]))
    or private.has_teacher_subject_access(subject_id)
  )
  and (module_id is null or exists(
    select 1 from public.modules m where m.id=module_id and m.subject_id=subject_id
  ))
  and (lecture_id is null or exists(
    select 1 from public.lectures l join public.modules m on m.id=l.module_id
    where l.id=lecture_id and m.subject_id=subject_id and (module_id is null or m.id=module_id)
  ))
);

create policy question_extraction_jobs_read_own
on public.question_extraction_jobs for select to authenticated
using (
  (select private.is_active_user())
  and (
    requested_by=(select auth.uid())
    or (select private.has_any_role(array['admin','owner']::public.app_role[]))
  )
);

create table public.question_extraction_workers (
  worker_id text primary key,
  worker_name text not null,
  status text not null default 'idle' check(status in ('idle','busy')),
  last_seen timestamptz not null default now(),
  version text,
  constraint question_extraction_workers_id_length check(char_length(worker_id) between 1 and 120),
  constraint question_extraction_workers_name_length check(char_length(worker_name) between 1 and 160)
);

alter table public.question_extraction_workers enable row level security;
revoke all on public.question_extraction_workers from anon,authenticated;
grant select on public.question_extraction_workers to authenticated;
grant all on public.question_extraction_workers to service_role;

create policy question_extraction_workers_read_staff
on public.question_extraction_workers for select to authenticated
using (
  (select private.is_active_user())
  and (select private.has_any_role(array['teacher','content_manager','admin','owner']::public.app_role[]))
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

insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values('question-imports','question-imports',false,20971520,array['application/pdf'])
on conflict(id) do update set public=false,file_size_limit=excluded.file_size_limit,allowed_mime_types=excluded.allowed_mime_types;

create policy question_import_upload_staff
on storage.objects for insert to authenticated
with check (
  bucket_id='question-imports'
  and (storage.foldername(name))[1]=(select auth.uid())::text
  and (select private.is_active_user())
  and (
    (select private.has_any_role(array['content_manager','admin','owner']::public.app_role[]))
    or private.has_teacher_subject_access(((storage.foldername(name))[2])::uuid)
  )
);

create policy question_import_read_own
on storage.objects for select to authenticated
using (
  bucket_id='question-imports'
  and (storage.foldername(name))[1]=(select auth.uid())::text
  and (select private.is_active_user())
);

create policy question_import_delete_own
on storage.objects for delete to authenticated
using (
  bucket_id='question-imports'
  and (storage.foldername(name))[1]=(select auth.uid())::text
  and (select private.is_active_user())
);
