-- Restrict question visual storage access to the uploader, authorized teaching staff,
-- assigned teachers, and students whose own assessment snapshot references the file.
-- Also normalize empty legacy snapshot objects without discarding any non-empty payload.

do $$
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
$$;

alter table public.assessment_attempt_questions
  alter column visual_content set default '[]'::jsonb;

alter table public.assessment_attempt_questions
  drop constraint if exists assessment_attempt_questions_visual_content_json;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid='public.assessment_attempt_questions'::regclass
      and conname='assessment_attempt_questions_visual_content_array'
  ) then
    alter table public.assessment_attempt_questions
      add constraint assessment_attempt_questions_visual_content_array
      check (jsonb_typeof(visual_content)='array');
  end if;
end
$$;

create or replace function private.can_access_question_visual(target_object_name text)
returns boolean
language sql
stable
security definer
set search_path=''
as $$
  select private.is_active_user() and (
    -- The uploader can preview their own file before it is attached to a question.
    (storage.foldername(target_object_name))[1]=(select auth.uid())::text

    -- Authorized content administrators can manage all question visuals.
    or private.has_any_role(array['content_manager','admin','owner']::public.app_role[])

    -- A teacher can view visuals attached to questions in their assigned subjects.
    or exists (
      select 1
      from public.assessment_questions q
      where q.visual_content @> jsonb_build_array(
        jsonb_build_object('source','storage://'||target_object_name)
      )
        and private.has_teacher_question_access(q.id)
    )

    -- A student can view only visuals captured in their own attempt snapshot.
    or exists (
      select 1
      from public.assessment_attempt_questions aq
      join public.assessment_attempts a on a.id=aq.attempt_id
      join public.enrollments e on e.id=a.enrollment_id
      where e.student_id=(select auth.uid())
        and aq.visual_content @> jsonb_build_array(
          jsonb_build_object('source','storage://'||target_object_name)
        )
    )

    -- An assigned teacher can inspect visuals from tests they are authorized to manage.
    or exists (
      select 1
      from public.assessment_attempt_questions aq
      where aq.visual_content @> jsonb_build_array(
        jsonb_build_object('source','storage://'||target_object_name)
      )
        and private.has_staff_attempt_access(aq.attempt_id)
    )
  );
$$;

revoke all on function private.can_access_question_visual(text) from public, anon;
grant execute on function private.can_access_question_visual(text) to authenticated;

-- Remove the old broad SELECT rule. A permissive policy would OR with the narrow one.
drop policy if exists question_visuals_read_authenticated on storage.objects;
drop policy if exists question_visuals_select_authorized on storage.objects;
drop policy if exists question_visuals_read_authorized on storage.objects;

create policy question_visuals_read_authorized on storage.objects
for select to authenticated
using (
  bucket_id='question-visuals'
  and private.can_access_question_visual(name)
);

-- The app uploads under <auth.uid()>/<random-file> and uses upsert=false.
-- Teachers and content staff may upload only into their own folder.
drop policy if exists question_visuals_insert_staff on storage.objects;
drop policy if exists question_visuals_insert_staff_owned_path on storage.objects;
drop policy if exists question_visuals_insert_uploader_staff on storage.objects;

create policy question_visuals_insert_uploader_staff on storage.objects
for insert to authenticated
with check (
  bucket_id='question-visuals'
  and private.is_active_user()
  and (storage.foldername(name))[1]=(select auth.uid())::text
  and private.has_any_role(array['teacher','content_manager','admin','owner']::public.app_role[])
);

-- This client does not overwrite objects. Remove update policies so files cannot
-- be replaced or moved through the browser; a replacement is a new upload.
drop policy if exists question_visuals_update_staff on storage.objects;
drop policy if exists question_visuals_update_owner_or_admin on storage.objects;

-- Retain deletion only for active admins and owners.
drop policy if exists question_visuals_delete_staff on storage.objects;
drop policy if exists question_visuals_delete_owner_or_admin on storage.objects;

create policy question_visuals_delete_staff on storage.objects
for delete to authenticated
using (
  bucket_id='question-visuals'
  and private.is_active_user()
  and private.has_any_role(array['admin','owner']::public.app_role[])
);

-- Fail the migration if any permissive wide-read policy remains for this bucket.
do $$
begin
  if exists (
    select 1 from pg_policies
    where schemaname='storage'
      and tablename='objects'
      and cmd='SELECT'
      and policyname='question_visuals_read_authenticated'
  ) then
    raise exception 'Broad question visual SELECT policy remains enabled';
  end if;

  if not has_function_privilege(
    'authenticated',
    'private.can_access_question_visual(text)',
    'EXECUTE'
  ) then
    raise exception 'authenticated is missing execution permission for the question visual access helper';
  end if;
end
$$;
