-- Question visual content: keep source markup separate from text and preserve it in snapshots.
alter table public.assessment_questions
  add column if not exists visual_content jsonb not null default '{}'::jsonb;
alter table public.assessment_questions
  add constraint assessment_questions_visual_content_object
  check (jsonb_typeof(visual_content) = 'object');

alter table public.assessment_attempt_questions
  add column if not exists visual_content jsonb not null default '{}'::jsonb;
alter table public.assessment_attempt_questions
  add constraint assessment_attempt_questions_visual_content_object
  check (jsonb_typeof(visual_content) = 'object');

-- Private bucket: images are delivered with short-lived signed URLs by the app.
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values('question-visuals','question-visuals',false,10485760,array['image/png','image/jpeg','image/webp','image/gif','image/svg+xml'])
on conflict(id) do update set public=false,file_size_limit=10485760,allowed_mime_types=excluded.allowed_mime_types;

create policy question_visuals_read_authenticated on storage.objects
for select to authenticated using (bucket_id='question-visuals' and (select private.is_active_user()));
create policy question_visuals_insert_staff on storage.objects
for insert to authenticated with check (
  bucket_id='question-visuals' and (select private.is_active_user())
  and (select private.has_any_role(array['content_manager','admin','owner']::public.app_role[]))
);
create policy question_visuals_update_staff on storage.objects
for update to authenticated using (
  bucket_id='question-visuals' and (select private.is_active_user())
  and (select private.has_any_role(array['content_manager','admin','owner']::public.app_role[]))
) with check (
  bucket_id='question-visuals' and (select private.is_active_user())
  and (select private.has_any_role(array['content_manager','admin','owner']::public.app_role[]))
);
create policy question_visuals_delete_staff on storage.objects
for delete to authenticated using (
  bucket_id='question-visuals' and (select private.is_active_user())
  and (select private.has_any_role(array['admin','owner']::public.app_role[]))
);

-- Keep attempt snapshots immutable: copy visual content at attempt creation.
create or replace function private.copy_assessment_question_visuals()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  select q.visual_content into new.visual_content
  from public.assessment_questions q where q.id=new.source_question_id;
  new.visual_content:=coalesce(new.visual_content,'{}'::jsonb);
  return new;
end;
$$;
revoke all on function private.copy_assessment_question_visuals() from public;
create trigger assessment_attempt_question_visual_snapshot
before insert on public.assessment_attempt_questions
for each row execute function private.copy_assessment_question_visuals();
