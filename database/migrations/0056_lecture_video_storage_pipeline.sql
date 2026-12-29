-- Private lecture video uploads on the Vercel + Supabase stack.
-- Free-plan guardrail: this bucket caps each upload below Supabase's 50 MB global maximum.

insert into storage.buckets (id,name,public,file_size_limit,allowed_mime_types)
values ('lecture-videos','lecture-videos',false,47185920,array['video/mp4','video/webm'])
on conflict (id) do update
set name=excluded.name,public=false,file_size_limit=excluded.file_size_limit,allowed_mime_types=excluded.allowed_mime_types;

create table public.lecture_video_assets (
  id uuid primary key default gen_random_uuid(),
  lecture_id uuid not null references public.lectures(id) on delete cascade,
  bucket_id text not null default 'lecture-videos' check (bucket_id='lecture-videos'),
  object_path text not null unique,
  file_name text not null check (char_length(file_name) between 1 and 180),
  mime_type text not null check (mime_type in ('video/mp4','video/webm')),
  file_size_bytes bigint not null check (file_size_bytes between 1 and 47185920),
  status text not null default 'uploading' check (status in ('uploading','ready','failed')),
  error_message text,
  created_by uuid not null references public.profiles(id) on delete restrict default auth.uid(),
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  updated_at timestamptz not null default now(),
  constraint lecture_video_assets_path_matches_lecture check (object_path like lecture_id::text || '/%')
);

create unique index lecture_video_assets_one_active_per_lecture
on public.lecture_video_assets(lecture_id) where status in ('uploading','ready');
create index lecture_video_assets_created_by_idx on public.lecture_video_assets(created_by);
alter table public.lecture_video_assets enable row level security;
revoke all on table public.lecture_video_assets from anon,authenticated;
grant select on table public.lecture_video_assets to authenticated;

create or replace function private.can_manage_lecture_video(target_lecture_id uuid)
returns boolean language sql stable security definer set search_path=''
as $$
  select private.is_active_user() and (
    private.has_any_role(array['content_manager','admin','owner']::public.app_role[])
    or private.has_teacher_lecture_access(target_lecture_id)
  );
$$;

create or replace function private.can_upload_lecture_video_object(target_object_name text)
returns boolean language sql stable security definer set search_path=''
as $$
  select private.is_active_user() and exists (
    select 1 from public.lecture_video_assets a
    where a.bucket_id='lecture-videos' and a.object_path=target_object_name
      and a.status='uploading' and a.created_by=(select auth.uid())
      and private.can_manage_lecture_video(a.lecture_id)
  );
$$;

create or replace function private.can_manage_lecture_video_object(target_object_name text)
returns boolean language sql stable security definer set search_path=''
as $$
  select private.is_active_user() and exists (
    select 1 from public.lecture_video_assets a
    where a.bucket_id='lecture-videos' and a.object_path=target_object_name
      and a.status in ('uploading','ready','failed')
      and private.can_manage_lecture_video(a.lecture_id)
  );
$$;

create or replace function private.can_access_lecture_video_object(target_object_name text)
returns boolean language sql stable security definer set search_path=''
as $$
  select private.is_active_user() and exists (
    select 1
    from public.lecture_video_assets a
    join public.lectures l on l.id=a.lecture_id
    join public.modules m on m.id=l.module_id
    join public.subjects s on s.id=m.subject_id
    where a.bucket_id='lecture-videos' and a.object_path=target_object_name and a.status='ready'
      and (
        private.can_manage_lecture_video(a.lecture_id)
        or (
          private.has_batch_access(s.batch_id)
          and s.status='published'::public.academic_content_status
          and m.status='published'::public.academic_content_status
          and l.status='published'::public.lecture_status
          and l.delivery_mode in ('recorded'::public.lecture_delivery_mode,'hybrid'::public.lecture_delivery_mode)
          and (l.release_at is null or l.release_at<=now())
        )
      )
  );
$$;

create policy lecture_video_assets_read_staff on public.lecture_video_assets
for select to authenticated
using (private.is_active_user() and private.can_manage_lecture_video(lecture_id));

create policy lecture_videos_insert_authorized on storage.objects
for insert to authenticated
with check (bucket_id='lecture-videos' and private.can_upload_lecture_video_object(name));

create policy lecture_videos_select_authorized on storage.objects
for select to authenticated
using (
  bucket_id='lecture-videos'
  and (private.can_access_lecture_video_object(name) or private.can_upload_lecture_video_object(name))
);

create policy lecture_videos_update_authorized on storage.objects
for update to authenticated
using (bucket_id='lecture-videos' and private.can_upload_lecture_video_object(name))
with check (bucket_id='lecture-videos' and private.can_upload_lecture_video_object(name));

create policy lecture_videos_delete_authorized on storage.objects
for delete to authenticated
using (bucket_id='lecture-videos' and private.can_manage_lecture_video_object(name));

create or replace function private.start_lecture_video_upload(
  target_lecture_id uuid,target_file_name text,target_mime_type text,target_file_size_bytes bigint
)
returns table(asset_id uuid,bucket_id text,object_path text)
language plpgsql security definer set search_path=''
as $$
declare
  new_asset_id uuid := gen_random_uuid();
  safe_file_name text;
  new_object_path text;
begin
  if auth.uid() is null or not private.is_active_user() then raise exception 'An active signed-in account is required.'; end if;
  if not private.can_manage_lecture_video(target_lecture_id) then raise exception 'You are not assigned to manage this lecture.'; end if;
  if target_mime_type not in ('video/mp4','video/webm') then raise exception 'Only MP4 and WebM videos are supported.'; end if;
  if target_file_size_bytes is null or target_file_size_bytes<1 or target_file_size_bytes>47185920 then
    raise exception 'Video files must be 45 MiB or smaller on the current Storage plan.';
  end if;
  if target_file_name is null or char_length(btrim(target_file_name))=0 then raise exception 'A file name is required.'; end if;

  safe_file_name := regexp_replace(btrim(target_file_name),'[^A-Za-z0-9._ -]','_','g');
  safe_file_name := regexp_replace(safe_file_name,'[[:space:]]+','-','g');
  safe_file_name := left(safe_file_name,180);
  if safe_file_name='' or safe_file_name in ('.','..') then raise exception 'The video file name is invalid.'; end if;
  if (target_mime_type='video/mp4' and lower(safe_file_name) not like '%.mp4')
     or (target_mime_type='video/webm' and lower(safe_file_name) not like '%.webm') then
    raise exception 'The video extension must match its MP4 or WebM format.';
  end if;
  if exists (select 1 from public.lecture_video_assets a where a.lecture_id=target_lecture_id and a.status in ('uploading','ready')) then
    raise exception 'This lecture already has an active or published video. Remove it before replacing it.';
  end if;

  new_object_path := target_lecture_id::text || '/' || new_asset_id::text || '/' || safe_file_name;
  insert into public.lecture_video_assets(id,lecture_id,bucket_id,object_path,file_name,mime_type,file_size_bytes,status,created_by)
  values(new_asset_id,target_lecture_id,'lecture-videos',new_object_path,safe_file_name,target_mime_type,target_file_size_bytes,'uploading',auth.uid());
  return query select new_asset_id,'lecture-videos'::text,new_object_path;
end;
$$;

create or replace function private.complete_lecture_video_upload(target_asset_id uuid)
returns boolean language plpgsql security definer set search_path=''
as $$
declare
  asset public.lecture_video_assets%rowtype;
  object_metadata jsonb;
  stored_size bigint;
  stored_mime text;
begin
  if auth.uid() is null or not private.is_active_user() then raise exception 'An active signed-in account is required.'; end if;
  select * into asset from public.lecture_video_assets a
  where a.id=target_asset_id and a.created_by=auth.uid() and a.status='uploading' for update;
  if not found then raise exception 'This video upload is not available to complete.'; end if;
  if not private.can_manage_lecture_video(asset.lecture_id) then raise exception 'You are no longer assigned to manage this lecture.'; end if;

  select o.metadata into object_metadata from storage.objects o
  where o.bucket_id=asset.bucket_id and o.name=asset.object_path;
  if not found then raise exception 'The uploaded video object was not found.'; end if;

  stored_size := nullif(object_metadata->>'size','')::bigint;
  stored_mime := nullif(object_metadata->>'mimetype','');
  if stored_size is not null and stored_size<>asset.file_size_bytes then raise exception 'The stored video size does not match the upload record.'; end if;
  if stored_mime is not null and stored_mime<>asset.mime_type then raise exception 'The stored video format does not match the upload record.'; end if;

  update public.lecture_video_assets set status='ready',error_message=null,completed_at=now(),updated_at=now() where id=asset.id;
  return true;
end;
$$;

create or replace function private.fail_lecture_video_upload(target_asset_id uuid,target_error text default null)
returns boolean language plpgsql security definer set search_path=''
as $$
begin
  if auth.uid() is null or not private.is_active_user() then raise exception 'An active signed-in account is required.'; end if;
  update public.lecture_video_assets a
  set status='failed',error_message=left(coalesce(nullif(btrim(target_error),''),'Upload did not complete.'),500),updated_at=now()
  where a.id=target_asset_id and a.created_by=auth.uid() and a.status='uploading'
    and private.can_manage_lecture_video(a.lecture_id);
  return found;
end;
$$;

create or replace function private.get_batch_lecture_video_ids(target_batch uuid)
returns table(lecture_id uuid)
language sql stable security definer set search_path=''
as $$
  select distinct a.lecture_id
  from public.lecture_video_assets a
  join public.lectures l on l.id=a.lecture_id
  join public.modules m on m.id=l.module_id
  join public.subjects s on s.id=m.subject_id
  where a.status='ready' and s.batch_id=target_batch
    and private.has_batch_access(target_batch)
    and s.status='published'::public.academic_content_status
    and m.status='published'::public.academic_content_status
    and l.status='published'::public.lecture_status
    and l.delivery_mode in ('recorded'::public.lecture_delivery_mode,'hybrid'::public.lecture_delivery_mode)
    and (l.release_at is null or l.release_at<=now());
$$;

create or replace function private.get_lecture_video_playback(target_batch uuid,target_lecture uuid)
returns table(bucket_id text,object_path text,file_name text,mime_type text)
language sql stable security definer set search_path=''
as $$
  select a.bucket_id,a.object_path,a.file_name,a.mime_type
  from public.lecture_video_assets a
  join public.lectures l on l.id=a.lecture_id
  join public.modules m on m.id=l.module_id
  join public.subjects s on s.id=m.subject_id
  where a.lecture_id=target_lecture and a.status='ready' and s.batch_id=target_batch
    and private.has_batch_access(target_batch)
    and s.status='published'::public.academic_content_status
    and m.status='published'::public.academic_content_status
    and l.status='published'::public.lecture_status
    and l.delivery_mode in ('recorded'::public.lecture_delivery_mode,'hybrid'::public.lecture_delivery_mode)
    and (l.release_at is null or l.release_at<=now())
  order by a.completed_at desc nulls last limit 1;
$$;

revoke all on function private.can_manage_lecture_video(uuid) from public,anon;
revoke all on function private.can_upload_lecture_video_object(text) from public,anon;
revoke all on function private.can_manage_lecture_video_object(text) from public,anon;
revoke all on function private.can_access_lecture_video_object(text) from public,anon;
revoke all on function private.start_lecture_video_upload(uuid,text,text,bigint) from public,anon;
revoke all on function private.complete_lecture_video_upload(uuid) from public,anon;
revoke all on function private.fail_lecture_video_upload(uuid,text) from public,anon;
revoke all on function private.get_batch_lecture_video_ids(uuid) from public,anon;
revoke all on function private.get_lecture_video_playback(uuid,uuid) from public,anon;

grant execute on function private.can_manage_lecture_video(uuid) to authenticated;
grant execute on function private.can_upload_lecture_video_object(text) to authenticated;
grant execute on function private.can_manage_lecture_video_object(text) to authenticated;
grant execute on function private.can_access_lecture_video_object(text) to authenticated;
grant execute on function private.start_lecture_video_upload(uuid,text,text,bigint) to authenticated;
grant execute on function private.complete_lecture_video_upload(uuid) to authenticated;
grant execute on function private.fail_lecture_video_upload(uuid,text) to authenticated;
grant execute on function private.get_batch_lecture_video_ids(uuid) to authenticated;
grant execute on function private.get_lecture_video_playback(uuid,uuid) to authenticated;

create or replace function public.start_lecture_video_upload(
  target_lecture_id uuid,target_file_name text,target_mime_type text,target_file_size_bytes bigint
)
returns table(asset_id uuid,bucket_id text,object_path text)
language sql security invoker set search_path=''
as $$ select * from private.start_lecture_video_upload(target_lecture_id,target_file_name,target_mime_type,target_file_size_bytes); $$;

create or replace function public.complete_lecture_video_upload(target_asset_id uuid)
returns boolean language sql security invoker set search_path=''
as $$ select private.complete_lecture_video_upload(target_asset_id); $$;

create or replace function public.fail_lecture_video_upload(target_asset_id uuid,target_error text default null)
returns boolean language sql security invoker set search_path=''
as $$ select private.fail_lecture_video_upload(target_asset_id,target_error); $$;

create or replace function public.get_batch_lecture_video_ids(target_batch uuid)
returns table(lecture_id uuid)
language sql stable security invoker set search_path=''
as $$ select * from private.get_batch_lecture_video_ids(target_batch); $$;

create or replace function public.get_lecture_video_playback(target_batch uuid,target_lecture uuid)
returns table(bucket_id text,object_path text,file_name text,mime_type text)
language sql stable security invoker set search_path=''
as $$ select * from private.get_lecture_video_playback(target_batch,target_lecture); $$;

revoke all on function public.start_lecture_video_upload(uuid,text,text,bigint) from public,anon;
revoke all on function public.complete_lecture_video_upload(uuid) from public,anon;
revoke all on function public.fail_lecture_video_upload(uuid,text) from public,anon;
revoke all on function public.get_batch_lecture_video_ids(uuid) from public,anon;
revoke all on function public.get_lecture_video_playback(uuid,uuid) from public,anon;

grant execute on function public.start_lecture_video_upload(uuid,text,text,bigint) to authenticated;
grant execute on function public.complete_lecture_video_upload(uuid) to authenticated;
grant execute on function public.fail_lecture_video_upload(uuid,text) to authenticated;
grant execute on function public.get_batch_lecture_video_ids(uuid) to authenticated;
grant execute on function public.get_lecture_video_playback(uuid,uuid) to authenticated;

comment on table public.lecture_video_assets is
  'Private lecture video uploads stored in Supabase Storage. Video files are never served from a public bucket.';
comment on function public.get_lecture_video_playback(uuid,uuid) is
  'Returns a private Storage object path only when the authenticated student has active batch access and the lecture is published and released.';
