-- Structured question visuals with private object storage and immutable attempt snapshots.
alter table public.assessment_questions
  add column if not exists visual_content jsonb not null default '[]'::jsonb;

alter table public.assessment_attempt_questions
  add column if not exists visual_content jsonb not null default '[]'::jsonb;

alter table public.assessment_attempt_questions
  alter column visual_content set default '[]'::jsonb;

do $normalize_visual_snapshots$
begin
  if exists (
    select 1
    from public.assessment_attempt_questions
    where visual_content is not null
      and jsonb_typeof(visual_content) <> 'array'
      and visual_content <> '{}'::jsonb
  ) then
    raise exception 'Cannot normalize non-empty legacy question visual snapshots automatically';
  end if;

  update public.assessment_attempt_questions
  set visual_content='[]'::jsonb
  where visual_content='{}'::jsonb;
end
$normalize_visual_snapshots$;

do $$
begin
  if not exists (select 1 from pg_constraint where conrelid='public.assessment_questions'::regclass and conname='assessment_questions_visual_content_array') then
    alter table public.assessment_questions add constraint assessment_questions_visual_content_array
      check (jsonb_typeof(visual_content)='array');
  end if;
  if not exists (select 1 from pg_constraint where conrelid='public.assessment_attempt_questions'::regclass and conname='assessment_attempt_questions_visual_content_array') then
    alter table public.assessment_attempt_questions add constraint assessment_attempt_questions_visual_content_array
      check (jsonb_typeof(visual_content)='array');
  end if;
end
$$;

insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values('question-visuals','question-visuals',false,10485760,array['image/png','image/jpeg','image/webp','image/gif'])
on conflict(id) do update set public=false,file_size_limit=10485760,allowed_mime_types=excluded.allowed_mime_types;

-- Only the uploader, authorized staff, assigned teachers, or the student whose
-- immutable attempt snapshot references the object can obtain a signed URL.
create or replace function private.can_access_question_visual(target_object_name text)
returns boolean
language sql
stable
security definer
set search_path=''
as $$
  select private.is_active_user() and (
    (storage.foldername(target_object_name))[1]=auth.uid()::text
    or private.has_any_role(array['content_manager','admin','owner']::public.app_role[])
    or exists (
      select 1 from public.assessment_questions q
      where q.visual_content @> jsonb_build_array(jsonb_build_object('source','storage://'||target_object_name))
        and private.has_teacher_question_access(q.id)
    )
    or exists (
      select 1
      from public.assessment_attempt_questions aq
      join public.assessment_attempts a on a.id=aq.attempt_id
      join public.enrollments e on e.id=a.enrollment_id
      where e.student_id=auth.uid()
        and aq.visual_content @> jsonb_build_array(jsonb_build_object('source','storage://'||target_object_name))
    )
    or exists (
      select 1
      from public.assessment_attempt_questions aq
      where aq.visual_content @> jsonb_build_array(jsonb_build_object('source','storage://'||target_object_name))
        and private.has_staff_attempt_access(aq.attempt_id)
    )
  );
$$;

revoke all on function private.can_access_question_visual(text) from public, anon;
grant execute on function private.can_access_question_visual(text) to authenticated;

drop policy if exists question_visuals_read_authenticated on storage.objects;
drop policy if exists question_visuals_select_authorized on storage.objects;
drop policy if exists question_visuals_read_authorized on storage.objects;
create policy question_visuals_read_authorized on storage.objects
for select to authenticated
using (bucket_id='question-visuals' and private.can_access_question_visual(name));

drop policy if exists question_visuals_insert_staff_owned_path on storage.objects;
create policy question_visuals_insert_staff_owned_path on storage.objects
for insert to authenticated
with check (
  bucket_id='question-visuals'
  and private.is_active_user()
  and (storage.foldername(name))[1]=auth.uid()::text
  and private.has_any_role(array['teacher','content_manager','admin','owner']::public.app_role[])
);

drop policy if exists question_visuals_update_owner_or_admin on storage.objects;
create policy question_visuals_update_owner_or_admin on storage.objects
for update to authenticated
using (
  bucket_id='question-visuals'
  and private.can_access_question_visual(name)
)
with check (
  bucket_id='question-visuals'
  and private.is_active_user()
  and (
    (storage.foldername(name))[1]=auth.uid()::text
    or private.has_any_role(array['admin','owner']::public.app_role[])
  )
);

drop policy if exists question_visuals_delete_owner_or_admin on storage.objects;
create policy question_visuals_delete_owner_or_admin on storage.objects
for delete to authenticated
using (
  bucket_id='question-visuals'
  and private.is_active_user()
  and (
    (storage.foldername(name))[1]=auth.uid()::text
    or private.has_any_role(array['admin','owner']::public.app_role[])
  )
);

create or replace function private.copy_assessment_question_visuals()
returns trigger
language plpgsql
security definer
set search_path=''
as $$
begin
  select q.visual_content into new.visual_content
  from public.assessment_questions q
  where q.id=new.source_question_id;

  if new.visual_content is null or jsonb_typeof(new.visual_content)<>'array' then
    new.visual_content:='[]'::jsonb;
  end if;
  return new;
end;
$$;

revoke all on function private.copy_assessment_question_visuals() from public;
grant execute on function private.copy_assessment_question_visuals() to authenticated;

drop trigger if exists assessment_attempt_question_visual_snapshot on public.assessment_attempt_questions;
create trigger assessment_attempt_question_visual_snapshot
before insert on public.assessment_attempt_questions
for each row execute function private.copy_assessment_question_visuals();
