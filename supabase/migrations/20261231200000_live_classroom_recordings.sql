-- Statistics Lover: automatically record LiveKit classrooms to private Supabase Storage.
-- HLS segments avoid the per-object size ceiling that makes long single-file MP4 uploads unreliable.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('lecture-recordings', 'lecture-recordings', false, 47185920, null)
on conflict (id) do update
set name = excluded.name,
    public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = null;

create table if not exists public.live_classroom_recordings (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.live_classroom_sessions(id) on delete cascade,
  lecture_id uuid not null references public.lectures(id) on delete cascade,
  egress_id text unique,
  bucket_id text not null default 'lecture-recordings' check (bucket_id = 'lecture-recordings'),
  object_prefix text not null unique,
  playlist_path text not null unique,
  status text not null default 'starting'
    check (status in ('starting', 'recording', 'processing', 'ready', 'failed')),
  visibility text not null default 'draft'
    check (visibility in ('draft', 'published')),
  started_by uuid not null references auth.users(id) on delete restrict,
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  duration_seconds integer check (duration_seconds is null or duration_seconds >= 0),
  file_size_bytes bigint check (file_size_bytes is null or file_size_bytes >= 0),
  segment_count integer check (segment_count is null or segment_count >= 0),
  published_by uuid references auth.users(id) on delete set null,
  published_at timestamptz,
  failure_reason text,
  provider_status text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint live_classroom_recording_publication_check
    check (
      (visibility = 'draft' and published_at is null)
      or (visibility = 'published' and published_at is not null and status = 'ready')
    ),
  constraint live_classroom_recording_path_check
    check (
      playlist_path like object_prefix || '/%'
    )
);

create index if not exists live_classroom_recordings_lecture_created_idx
  on public.live_classroom_recordings(lecture_id, created_at desc);
create index if not exists live_classroom_recordings_session_created_idx
  on public.live_classroom_recordings(session_id, created_at desc);
create index if not exists live_classroom_recordings_visibility_status_idx
  on public.live_classroom_recordings(visibility, status, created_at desc);
create unique index if not exists live_classroom_recordings_one_active_per_session
  on public.live_classroom_recordings(session_id)
  where status in ('starting', 'recording', 'processing');

alter table public.live_classroom_recordings enable row level security;
revoke all on table public.live_classroom_recordings from anon, authenticated;
grant select on table public.live_classroom_recordings to authenticated;
grant select, insert, update, delete on table public.live_classroom_recordings to service_role;

drop policy if exists live_classroom_recordings_read_staff on public.live_classroom_recordings;
create policy live_classroom_recordings_read_staff
on public.live_classroom_recordings
for select to authenticated
using (
  private.is_active_user()
  and private.can_manage_lecture_video(lecture_id)
);

create or replace function private.get_batch_live_classroom_recording_ids(target_batch uuid)
returns table(lecture_id uuid, recording_id uuid)
language sql
stable
security definer
set search_path = ''
as $$
  select distinct on (r.lecture_id) r.lecture_id, r.id
  from public.live_classroom_recordings r
  join public.lectures l on l.id = r.lecture_id
  join public.modules m on m.id = l.module_id
  join public.subjects s on s.id = m.subject_id
  join public.batches b on b.id = s.batch_id
  where s.batch_id = target_batch
    and r.status = 'ready'
    and r.visibility = 'published'
    and s.status = 'published'::public.academic_content_status
    and m.status = 'published'::public.academic_content_status
    and l.status = 'published'::public.lecture_status
    and l.delivery_mode in ('live'::public.lecture_delivery_mode, 'hybrid'::public.lecture_delivery_mode)
    and b.status <> 'archived'
    and (l.release_at is null or l.release_at <= now())
    and private.has_batch_access(target_batch)
  order by r.lecture_id, r.created_at desc;
$$;

revoke all on function private.get_batch_live_classroom_recording_ids(uuid) from public, anon;
grant execute on function private.get_batch_live_classroom_recording_ids(uuid) to authenticated;

create or replace function public.get_batch_live_classroom_recording_ids(target_batch uuid)
returns table(lecture_id uuid, recording_id uuid)
language sql
stable
security invoker
set search_path = ''
as $$
  select * from private.get_batch_live_classroom_recording_ids(target_batch);
$$;

revoke all on function public.get_batch_live_classroom_recording_ids(uuid) from public, anon;
grant execute on function public.get_batch_live_classroom_recording_ids(uuid) to authenticated;

create or replace function private.apply_livekit_egress_event(
  target_event_id text,
  target_event_name text,
  target_room_name text,
  target_egress_id text,
  target_egress_status text,
  target_duration_ns bigint,
  target_size_bytes bigint,
  target_segment_count integer,
  target_details text,
  target_backup_storage_used boolean
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_session public.live_classroom_sessions%rowtype;
  inserted_count integer;
begin
  if target_event_id is null or char_length(target_event_id) < 1 or char_length(target_event_id) > 200 then
    raise exception 'Invalid LiveKit egress event identifier';
  end if;
  if target_event_name not in ('egress_started', 'egress_updated', 'egress_ended') then
    raise exception 'Unsupported LiveKit egress event';
  end if;
  if target_egress_id is null or char_length(target_egress_id) < 1 or char_length(target_egress_id) > 200 then
    raise exception 'Invalid LiveKit egress identifier';
  end if;

  select * into target_session
  from public.live_classroom_sessions
  where room_name = target_room_name;

  if not found then
    insert into public.live_classroom_webhook_events(event_id, event_name)
    values (target_event_id, target_event_name)
    on conflict (event_id) do nothing;
    return;
  end if;

  insert into public.live_classroom_webhook_events(event_id, session_id, event_name)
  values (target_event_id, target_session.id, target_event_name)
  on conflict (event_id) do nothing;
  get diagnostics inserted_count = row_count;
  if inserted_count = 0 then return; end if;

  if target_event_name in ('egress_started', 'egress_updated') then
    update public.live_classroom_recordings
    set egress_id = coalesce(egress_id, target_egress_id),
        status = case when status = 'starting' then 'recording' else status end,
        provider_status = coalesce(target_egress_status, provider_status),
        updated_at = now()
    where session_id = target_session.id
      and (egress_id = target_egress_id or egress_id is null)
      and status in ('starting', 'recording');
    return;
  end if;

  update public.live_classroom_recordings
  set egress_id = coalesce(egress_id, target_egress_id),
      status = case
        when target_egress_status in ('EGRESS_COMPLETE', '3') and coalesce(target_backup_storage_used, false) = false then 'processing'
        else 'failed'
      end,
      provider_status = coalesce(target_egress_status, 'UNKNOWN'),
      ended_at = now(),
      duration_seconds = case
        when target_duration_ns is not null and target_duration_ns > 0
          then least(2147483647, floor(target_duration_ns::numeric / 1000000000)::bigint)::integer
        else duration_seconds
      end,
      file_size_bytes = case when target_size_bytes is not null and target_size_bytes >= 0 then target_size_bytes else file_size_bytes end,
      segment_count = case when target_segment_count is not null and target_segment_count >= 0 then target_segment_count else segment_count end,
      failure_reason = case
        when target_egress_status in ('EGRESS_COMPLETE', '3') and coalesce(target_backup_storage_used, false) = false then null
        when coalesce(target_backup_storage_used, false) then 'LiveKit used backup storage after the configured Storage upload failed. This recording is not available for student publishing.'
        else left(coalesce(nullif(target_details, ''), 'LiveKit recording did not complete.'), 500)
      end,
      updated_at = now()
  where session_id = target_session.id
    and (egress_id = target_egress_id or egress_id is null)
    and status in ('starting', 'recording', 'processing', 'ready', 'failed');
end;
$$;

revoke all on function private.apply_livekit_egress_event(text,text,text,text,text,bigint,bigint,integer,text,boolean) from public, anon, authenticated;
grant execute on function private.apply_livekit_egress_event(text,text,text,text,text,bigint,bigint,integer,text,boolean) to service_role;

create or replace function public.apply_livekit_egress_event(
  target_event_id text,
  target_event_name text,
  target_room_name text,
  target_egress_id text,
  target_egress_status text,
  target_duration_ns bigint,
  target_size_bytes bigint,
  target_segment_count integer,
  target_details text,
  target_backup_storage_used boolean
)
returns void
language sql
security definer
set search_path = ''
as $$
  select private.apply_livekit_egress_event(
    target_event_id,
    target_event_name,
    target_room_name,
    target_egress_id,
    target_egress_status,
    target_duration_ns,
    target_size_bytes,
    target_segment_count,
    target_details,
    target_backup_storage_used
  );
$$;

revoke all on function public.apply_livekit_egress_event(text,text,text,text,text,bigint,bigint,integer,text,boolean) from public, anon, authenticated;
grant execute on function public.apply_livekit_egress_event(text,text,text,text,text,bigint,bigint,integer,text,boolean) to service_role;

comment on table public.live_classroom_recordings is
  'Private HLS recordings created by LiveKit Egress. All recordings remain unpublished drafts until a teacher/admin explicitly publishes them.';
