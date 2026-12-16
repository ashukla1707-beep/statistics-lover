-- Manual setup only. This file does not apply changes to any Supabase project.
insert into storage.buckets (id,name,public,file_size_limit,allowed_mime_types)
values ('assessment-question-sources','assessment-question-sources',false,20971520,array['application/pdf','image/jpeg','image/png','image/webp'])
on conflict(id) do update set public=false,file_size_limit=20971520,allowed_mime_types=excluded.allowed_mime_types;
create policy "assessment source upload by staff" on storage.objects for insert to authenticated with check (
 bucket_id='assessment-question-sources' and (storage.foldername(name))[1]=(select auth.uid())::text
 and (select public.is_active_user())
 and exists(select 1 from public.user_roles ur where ur.user_id=(select auth.uid()) and ur.role in ('teacher','content_manager','admin','owner'))
);
create policy "assessment source read by owner staff" on storage.objects for select to authenticated using (
 bucket_id='assessment-question-sources' and (storage.foldername(name))[1]=(select auth.uid())::text
 and exists(select 1 from public.user_roles ur where ur.user_id=(select auth.uid()) and ur.role in ('teacher','content_manager','admin','owner'))
);
create policy "assessment source delete by owner staff" on storage.objects for delete to authenticated using (
 bucket_id='assessment-question-sources' and (storage.foldername(name))[1]=(select auth.uid())::text
 and exists(select 1 from public.user_roles ur where ur.user_id=(select auth.uid()) and ur.role in ('teacher','content_manager','admin','owner'))
);