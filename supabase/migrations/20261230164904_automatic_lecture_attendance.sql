-- Automatic attendance from native lecture playback and official Google Meet reports.
-- This migration is applied to the Development Supabase project only.

alter table public.lecture_video_assets add column duration_seconds integer;
alter table public.lecture_video_assets
  add constraint lecture_video_assets_duration_seconds_check
  check (duration_seconds is null or duration_seconds between 10 and 21600);

alter table public.lecture_attendance
  add column attendance_source text not null default 'manual',
  add column watched_seconds integer,
  add column watch_duration_seconds integer,
  add column completion_percent numeric(5,2),
  add column auto_marked_at timestamptz;

alter table public.lecture_attendance
  add constraint lecture_attendance_source_check check (attendance_source in ('manual','recorded_video','google_meet')),
  add constraint lecture_attendance_watch_seconds_check check (
    (watched_seconds is null or watched_seconds >= 0)
    and (watch_duration_seconds is null or watch_duration_seconds >= 0)
    and (watched_seconds is null or watch_duration_seconds is null or watched_seconds <= watch_duration_seconds)
  ),
  add constraint lecture_attendance_completion_percent_check check (completion_percent is null or completion_percent between 0 and 100);

create table public.lecture_video_attendance_progress (
  id uuid primary key default gen_random_uuid(),
  lecture_id uuid not null references public.lectures(id) on delete cascade,
  enrollment_id uuid not null references public.enrollments(id) on delete cascade,
  video_asset_id uuid not null references public.lecture_video_assets(id) on delete cascade,
  session_token uuid not null default gen_random_uuid(),
  duration_seconds integer not null check (duration_seconds between 10 and 21600),
  watched_seconds integer not null default 0 check (watched_seconds between 0 and duration_seconds),
  max_position_seconds integer not null default 0 check (max_position_seconds between 0 and duration_seconds),
  last_position_seconds integer not null default 0 check (last_position_seconds between 0 and duration_seconds),
  last_heartbeat_at timestamptz not null default now(),
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint lecture_video_attendance_progress_lecture_enrollment_key unique (lecture_id,enrollment_id)
);
create index lecture_video_attendance_progress_enrollment_idx on public.lecture_video_attendance_progress(enrollment_id);
create index lecture_video_attendance_progress_asset_idx on public.lecture_video_attendance_progress(video_asset_id);
create trigger lecture_video_attendance_progress_set_updated_at
before update on public.lecture_video_attendance_progress
for each row execute function public.set_updated_at();
alter table public.lecture_video_attendance_progress enable row level security;
revoke all on table public.lecture_video_attendance_progress from public,anon,authenticated;

create table public.google_meet_attendance_imports (
  id uuid primary key default gen_random_uuid(),
  lecture_id uuid not null references public.lectures(id) on delete cascade,
  provider_report_id text not null check (char_length(provider_report_id) between 1 and 240),
  participant_count integer not null default 0 check (participant_count >= 0),
  matched_count integer not null default 0 check (matched_count >= 0),
  roster_count integer not null default 0 check (roster_count >= 0),
  imported_at timestamptz not null default now(),
  constraint google_meet_attendance_imports_report_key unique (lecture_id,provider_report_id)
);
alter table public.google_meet_attendance_imports enable row level security;
revoke all on table public.google_meet_attendance_imports from public,anon,authenticated;

create or replace function private.set_lecture_video_duration(target_asset_id uuid,target_duration_seconds integer)
returns boolean language plpgsql security definer set search_path=''
as $$
begin
  if auth.uid() is null or not private.is_active_user() then raise exception 'An active signed-in account is required.'; end if;
  if target_duration_seconds is null or target_duration_seconds<10 or target_duration_seconds>21600 then
    raise exception 'Video duration must be between 10 seconds and 6 hours.';
  end if;
  update public.lecture_video_assets a set duration_seconds=target_duration_seconds,updated_at=now()
  where a.id=target_asset_id and a.created_by=auth.uid() and a.status in ('uploading','ready')
    and private.can_manage_lecture_video(a.lecture_id);
  if not found then raise exception 'This video is not available for duration registration.'; end if;
  return true;
end;
$$;
revoke all on function private.set_lecture_video_duration(uuid,integer) from public,anon;
grant execute on function private.set_lecture_video_duration(uuid,integer) to authenticated;
create or replace function public.set_lecture_video_duration(target_asset_id uuid,target_duration_seconds integer)
returns boolean language sql security invoker set search_path=''
as $$ select private.set_lecture_video_duration(target_asset_id,target_duration_seconds); $$;
revoke all on function public.set_lecture_video_duration(uuid,integer) from public,anon;
grant execute on function public.set_lecture_video_duration(uuid,integer) to authenticated;

create or replace function private.start_lecture_video_attendance(target_batch uuid,target_lecture uuid)
returns table(session_token uuid,watched_seconds integer,max_position_seconds integer,duration_seconds integer,completed boolean)
language plpgsql security definer set search_path=''
as $$
declare
  caller_id uuid := auth.uid();
  target_enrollment uuid;
  target_asset uuid;
  target_duration integer;
  new_session uuid := gen_random_uuid();
begin
  if caller_id is null or not private.is_active_user() then raise exception 'An active signed-in account is required.'; end if;
  if not private.has_batch_access(target_batch) then raise exception 'This batch is not available to your account.'; end if;
  select e.id into target_enrollment
  from public.enrollments e
  where e.student_id=caller_id and e.batch_id=target_batch
    and e.status in ('active'::public.enrollment_status,'completed'::public.enrollment_status)
    and (e.access_starts_at is null or e.access_starts_at<=now())
    and (e.access_ends_at is null or e.access_ends_at>now())
  order by e.enrolled_at desc limit 1;
  if target_enrollment is null then raise exception 'An eligible enrollment was not found for this recording.'; end if;

  select a.id,a.duration_seconds into target_asset,target_duration
  from public.lecture_video_assets a
  join public.lectures l on l.id=a.lecture_id
  join public.modules m on m.id=l.module_id
  join public.subjects s on s.id=m.subject_id
  where a.lecture_id=target_lecture and a.status='ready' and a.duration_seconds between 10 and 21600
    and s.batch_id=target_batch and s.status='published'::public.academic_content_status
    and m.status='published'::public.academic_content_status and l.status='published'::public.lecture_status
    and l.delivery_mode in ('recorded'::public.lecture_delivery_mode,'hybrid'::public.lecture_delivery_mode)
    and (l.release_at is null or l.release_at<=now()) and private.has_batch_access(s.batch_id)
  order by a.completed_at desc nulls last limit 1;
  if target_asset is null or target_duration is null then
    raise exception 'This recording is not configured for automatic attendance. Ask staff to publish a newly prepared private video.';
  end if;

  insert into public.lecture_video_attendance_progress as current_progress (
    lecture_id,enrollment_id,video_asset_id,session_token,duration_seconds,
    watched_seconds,max_position_seconds,last_position_seconds,last_heartbeat_at
  ) values (target_lecture,target_enrollment,target_asset,new_session,target_duration,0,0,0,now())
  on conflict (lecture_id,enrollment_id) do update
  set video_asset_id=excluded.video_asset_id,
      session_token=excluded.session_token,
      duration_seconds=excluded.duration_seconds,
      watched_seconds=case when current_progress.video_asset_id=excluded.video_asset_id then current_progress.watched_seconds else 0 end,
      max_position_seconds=case when current_progress.video_asset_id=excluded.video_asset_id then current_progress.max_position_seconds else 0 end,
      last_position_seconds=case when current_progress.video_asset_id=excluded.video_asset_id then current_progress.max_position_seconds else 0 end,
      last_heartbeat_at=now(),
      completed_at=case when current_progress.video_asset_id=excluded.video_asset_id then current_progress.completed_at else null end,
      updated_at=now();

  return query select p.session_token,p.watched_seconds,p.max_position_seconds,p.duration_seconds,(p.completed_at is not null)
  from public.lecture_video_attendance_progress p where p.lecture_id=target_lecture and p.enrollment_id=target_enrollment;
end;
$$;
revoke all on function private.start_lecture_video_attendance(uuid,uuid) from public,anon;
grant execute on function private.start_lecture_video_attendance(uuid,uuid) to authenticated;
create or replace function public.start_lecture_video_attendance(target_batch uuid,target_lecture uuid)
returns table(session_token uuid,watched_seconds integer,max_position_seconds integer,duration_seconds integer,completed boolean)
language sql security invoker set search_path=''
as $$ select * from private.start_lecture_video_attendance(target_batch,target_lecture); $$;
revoke all on function public.start_lecture_video_attendance(uuid,uuid) from public,anon;
grant execute on function public.start_lecture_video_attendance(uuid,uuid) to authenticated;

create or replace function private.heartbeat_lecture_video_attendance(
  target_batch uuid,target_lecture uuid,target_session_token uuid,target_position_seconds integer,target_is_playing boolean
)
returns table(watched_seconds integer,duration_seconds integer,completion_percent numeric,completed boolean,newly_completed boolean)
language plpgsql security definer set search_path=''
as $$
declare
  caller_id uuid:=auth.uid();
  target_enrollment uuid;
  progress_row public.lecture_video_attendance_progress%rowtype;
  elapsed_seconds numeric;
  max_credit integer;
  position_delta integer;
  credited_seconds integer:=0;
  next_watched integer;
  next_max_position integer;
  next_completed boolean;
  was_completed boolean;
  attendance_note text;
begin
  if caller_id is null or not private.is_active_user() then raise exception 'An active signed-in account is required.'; end if;
  if not private.has_batch_access(target_batch) then raise exception 'This batch is not available to your account.'; end if;
  select e.id into target_enrollment
  from public.enrollments e
  where e.student_id=caller_id and e.batch_id=target_batch
    and e.status in ('active'::public.enrollment_status,'completed'::public.enrollment_status)
    and (e.access_starts_at is null or e.access_starts_at<=now())
    and (e.access_ends_at is null or e.access_ends_at>now())
  order by e.enrolled_at desc limit 1;
  if target_enrollment is null then raise exception 'An eligible enrollment was not found for this recording.'; end if;
  if target_position_seconds is null or target_position_seconds<0 then raise exception 'Video position is invalid.'; end if;

  select p.* into progress_row from public.lecture_video_attendance_progress p
  where p.lecture_id=target_lecture and p.enrollment_id=target_enrollment and p.session_token=target_session_token
  for update;
  if not found then raise exception 'This playback session has expired. Restart the recording to resume attendance tracking.'; end if;
  if target_position_seconds>progress_row.duration_seconds then raise exception 'Video position exceeds the registered recording duration.'; end if;

  was_completed:=progress_row.completed_at is not null;
  elapsed_seconds:=greatest(0,extract(epoch from (clock_timestamp()-progress_row.last_heartbeat_at)));
  max_credit:=least(30,greatest(0,floor(elapsed_seconds*3)::integer+3));
  position_delta:=target_position_seconds-progress_row.last_position_seconds;

  if target_is_playing and elapsed_seconds<=45 and position_delta>0 and position_delta<=max_credit
    and target_position_seconds<=progress_row.max_position_seconds+max_credit then
    credited_seconds:=greatest(0,least(position_delta,target_position_seconds-progress_row.max_position_seconds));
  end if;

  next_watched:=least(progress_row.duration_seconds,progress_row.watched_seconds+credited_seconds);
  next_max_position:=case when credited_seconds>0 then greatest(progress_row.max_position_seconds,target_position_seconds) else progress_row.max_position_seconds end;
  next_completed:=next_watched>=ceil(progress_row.duration_seconds*0.80)::integer
    and next_max_position>=ceil(progress_row.duration_seconds*0.80)::integer;

  update public.lecture_video_attendance_progress p
  set watched_seconds=next_watched,max_position_seconds=next_max_position,last_position_seconds=target_position_seconds,
      last_heartbeat_at=clock_timestamp(),
      completed_at=case when next_completed then coalesce(p.completed_at,clock_timestamp()) else p.completed_at end,
      updated_at=clock_timestamp()
  where p.id=progress_row.id;

  if next_completed then
    attendance_note:='Automatically marked after watching at least 80% of the unique recording timeline.';
    insert into public.lecture_attendance (
      lecture_id,enrollment_id,status,note,attendance_source,watched_seconds,watch_duration_seconds,completion_percent,auto_marked_at
    ) values (
      target_lecture,target_enrollment,'present'::public.attendance_status,attendance_note,'recorded_video',next_watched,
      progress_row.duration_seconds,round((next_watched::numeric/progress_row.duration_seconds::numeric)*100,2),clock_timestamp()
    )
    on conflict (lecture_id,enrollment_id) do update
    set status='present'::public.attendance_status,note=excluded.note,attendance_source='recorded_video',
      watched_seconds=excluded.watched_seconds,watch_duration_seconds=excluded.watch_duration_seconds,
      completion_percent=excluded.completion_percent,auto_marked_at=coalesce(public.lecture_attendance.auto_marked_at,excluded.auto_marked_at),
      marked_at=clock_timestamp()
    where public.lecture_attendance.attendance_source<>'manual';
  end if;

  return query select next_watched,progress_row.duration_seconds,
    round((next_watched::numeric/progress_row.duration_seconds::numeric)*100,2),
    next_completed,(next_completed and not was_completed);
end;
$$;
revoke all on function private.heartbeat_lecture_video_attendance(uuid,uuid,uuid,integer,boolean) from public,anon;
grant execute on function private.heartbeat_lecture_video_attendance(uuid,uuid,uuid,integer,boolean) to authenticated;
create or replace function public.heartbeat_lecture_video_attendance(
  target_batch uuid,target_lecture uuid,target_session_token uuid,target_position_seconds integer,target_is_playing boolean
)
returns table(watched_seconds integer,duration_seconds integer,completion_percent numeric,completed boolean,newly_completed boolean)
language sql security invoker set search_path=''
as $$ select * from private.heartbeat_lecture_video_attendance(target_batch,target_lecture,target_session_token,target_position_seconds,target_is_playing); $$;
revoke all on function public.heartbeat_lecture_video_attendance(uuid,uuid,uuid,integer,boolean) from public,anon;
grant execute on function public.heartbeat_lecture_video_attendance(uuid,uuid,uuid,integer,boolean) to authenticated;

create or replace function private.validate_lecture_attendance()
returns trigger language plpgsql security definer set search_path=''
as $$
declare lecture_batch uuid; enrollment_batch uuid;
begin
  select s.batch_id into lecture_batch from public.lectures l
  join public.modules m on m.id=l.module_id join public.subjects s on s.id=m.subject_id where l.id=new.lecture_id;
  select e.batch_id into enrollment_batch from public.enrollments e where e.id=new.enrollment_id;
  if lecture_batch is null or enrollment_batch is null or lecture_batch<>enrollment_batch then
    raise exception 'Attendance enrollment must belong to the lecture batch';
  end if;
  if new.attendance_source='manual' then new.marked_by=auth.uid(); new.auto_marked_at=null;
  else new.marked_by=null; new.auto_marked_at=coalesce(new.auto_marked_at,now()); end if;
  new.marked_at=now(); return new;
end;
$$;
drop trigger if exists lecture_attendance_validate on public.lecture_attendance;
create trigger lecture_attendance_validate
before insert or update of lecture_id,enrollment_id,status,note,attendance_source,watched_seconds,watch_duration_seconds,completion_percent,auto_marked_at
on public.lecture_attendance for each row execute function private.validate_lecture_attendance();

drop function if exists public.get_attendance_roster(uuid);
drop function if exists private.get_attendance_roster(uuid);
create or replace function private.get_attendance_roster(target_lecture uuid)
returns table(enrollment_id uuid,student_id uuid,full_name text,email text,attendance_id uuid,
  attendance_status public.attendance_status,note text,marked_at timestamptz,attendance_source text,
  watched_seconds integer,watch_duration_seconds integer,completion_percent numeric)
language sql stable security definer set search_path=''
as $$
  with lecture_context as (
    select l.id,l.scheduled_at,s.batch_id from public.lectures l
    join public.modules m on m.id=l.module_id join public.subjects s on s.id=m.subject_id
    where l.id=target_lecture and (private.has_any_role(array['admin','owner']::public.app_role[]) or private.has_teacher_lecture_access(l.id))
  )
  select e.id,e.student_id,p.full_name,p.email,a.id,a.status,a.note,a.marked_at,
    a.attendance_source,a.watched_seconds,a.watch_duration_seconds,a.completion_percent
  from lecture_context lc join public.enrollments e on e.batch_id=lc.batch_id
  join public.profiles p on p.id=e.student_id
  left join public.lecture_attendance a on a.lecture_id=lc.id and a.enrollment_id=e.id
  where e.status in ('active'::public.enrollment_status,'completed'::public.enrollment_status)
    and (e.access_starts_at is null or e.access_starts_at<=coalesce(lc.scheduled_at,now()))
    and (e.access_ends_at is null or e.access_ends_at>coalesce(lc.scheduled_at,now()))
  order by coalesce(p.full_name,p.email,'');
$$;
revoke all on function private.get_attendance_roster(uuid) from public,anon;
grant execute on function private.get_attendance_roster(uuid) to authenticated;
create or replace function public.get_attendance_roster(target_lecture uuid)
returns table(enrollment_id uuid,student_id uuid,full_name text,email text,attendance_id uuid,
  attendance_status public.attendance_status,note text,marked_at timestamptz,attendance_source text,
  watched_seconds integer,watch_duration_seconds integer,completion_percent numeric)
language sql stable security invoker set search_path=''
as $$ select * from private.get_attendance_roster(target_lecture); $$;
revoke all on function public.get_attendance_roster(uuid) from public,anon;
grant execute on function public.get_attendance_roster(uuid) to authenticated;

create or replace function private.import_google_meet_attendance(target_lecture uuid,target_report_id text,target_participants jsonb)
returns table(roster_count integer,matched_count integer,updated_count integer,manual_override_count integer)
language plpgsql security definer set search_path=''
as $$
declare lecture_row record; report_imported boolean; participant_total integer; roster_total integer;
  matched_total integer; updated_total integer; manual_total integer;
begin
  if target_report_id is null or char_length(btrim(target_report_id))=0 or char_length(target_report_id)>240 then
    raise exception 'A valid Google Meet report identifier is required.';
  end if;
  if jsonb_typeof(target_participants)<>'array' or jsonb_array_length(target_participants)>1000 then
    raise exception 'Attendance report must contain an array of at most 1,000 participant rows.';
  end if;

  select l.id,l.scheduled_at,l.duration_minutes,s.batch_id into lecture_row
  from public.lectures l join public.modules m on m.id=l.module_id join public.subjects s on s.id=m.subject_id
  where l.id=target_lecture and l.delivery_mode in ('live'::public.lecture_delivery_mode,'hybrid'::public.lecture_delivery_mode)
    and l.status in ('scheduled'::public.lecture_status,'live'::public.lecture_status,'published'::public.lecture_status)
    and l.scheduled_at is not null and l.duration_minutes between 1 and 1440
    and exists(select 1 from public.lecture_delivery_sources d where d.lecture_id=l.id
      and d.action_kind='join'::public.delivery_action_kind and d.provider='google_meet'::public.delivery_provider);
  if lecture_row.id is null then raise exception 'The selected lecture is not configured as a scheduled Google Meet live/hybrid lecture.'; end if;

  insert into public.google_meet_attendance_imports(lecture_id,provider_report_id)
  values(target_lecture,target_report_id) on conflict(lecture_id,provider_report_id) do nothing returning true into report_imported;
  if not coalesce(report_imported,false) then raise exception 'This Google Meet attendance report has already been imported.'; end if;

  select count(*)::integer into participant_total from jsonb_array_elements(target_participants) r
  where nullif(lower(btrim(r->>'email')),'') is not null;
  select count(*)::integer into roster_total from public.enrollments e
  where e.batch_id=lecture_row.batch_id and e.status in ('active'::public.enrollment_status,'completed'::public.enrollment_status)
    and (e.access_starts_at is null or e.access_starts_at<=lecture_row.scheduled_at)
    and (e.access_ends_at is null or e.access_ends_at>lecture_row.scheduled_at);

  with roster as (
    select e.id enrollment_id,lower(btrim(p.email)) student_email from public.enrollments e join public.profiles p on p.id=e.student_id
    where e.batch_id=lecture_row.batch_id and e.status in ('active'::public.enrollment_status,'completed'::public.enrollment_status)
      and (e.access_starts_at is null or e.access_starts_at<=lecture_row.scheduled_at)
      and (e.access_ends_at is null or e.access_ends_at>lecture_row.scheduled_at)
  ),participants as (
    select lower(btrim(r->>'email')) participant_email,min(nullif(r->>'joined_at','')::timestamptz) first_joined_at,
      max(greatest(0,coalesce(nullif(r->>'duration_seconds','')::integer,0))) duration_seconds
    from jsonb_array_elements(target_participants) r where nullif(lower(btrim(r->>'email')),'') is not null
    group by lower(btrim(r->>'email'))
  ),mapped as (
    select roster.enrollment_id,participants.first_joined_at,participants.duration_seconds
    from roster left join participants on participants.participant_email=roster.student_email
  )
  select count(*)::integer into matched_total from mapped where first_joined_at is not null;

  select count(*)::integer into manual_total from public.lecture_attendance a
  join public.enrollments e on e.id=a.enrollment_id
  where a.lecture_id=target_lecture and a.attendance_source='manual' and e.batch_id=lecture_row.batch_id;

  with roster as (
    select e.id enrollment_id,lower(btrim(p.email)) student_email from public.enrollments e join public.profiles p on p.id=e.student_id
    where e.batch_id=lecture_row.batch_id and e.status in ('active'::public.enrollment_status,'completed'::public.enrollment_status)
      and (e.access_starts_at is null or e.access_starts_at<=lecture_row.scheduled_at)
      and (e.access_ends_at is null or e.access_ends_at>lecture_row.scheduled_at)
  ),participants as (
    select lower(btrim(r->>'email')) participant_email,min(nullif(r->>'joined_at','')::timestamptz) first_joined_at,
      max(greatest(0,coalesce(nullif(r->>'duration_seconds','')::integer,0))) duration_seconds
    from jsonb_array_elements(target_participants) r where nullif(lower(btrim(r->>'email')),'') is not null
    group by lower(btrim(r->>'email'))
  ),mapped as (
    select roster.enrollment_id,participants.first_joined_at,coalesce(participants.duration_seconds,0) duration_seconds
    from roster left join participants on participants.participant_email=roster.student_email
  )
  insert into public.lecture_attendance(lecture_id,enrollment_id,status,note,attendance_source,watched_seconds,watch_duration_seconds,completion_percent,auto_marked_at)
  select target_lecture,mapped.enrollment_id,
    case when mapped.first_joined_at is null or mapped.duration_seconds<ceil(lecture_row.duration_minutes*60*0.50)::integer
      then 'absent'::public.attendance_status
      when mapped.first_joined_at>lecture_row.scheduled_at+interval '5 minutes' then 'late'::public.attendance_status
      else 'present'::public.attendance_status end,
    'Imported from Google Meet attendance report; duration '||mapped.duration_seconds::text||' seconds.',
    'google_meet',null,null,null,now()
  from mapped
  on conflict(lecture_id,enrollment_id) do update
  set status=excluded.status,note=excluded.note,attendance_source='google_meet',
    watched_seconds=null,watch_duration_seconds=null,completion_percent=null,auto_marked_at=now(),marked_at=now()
  where public.lecture_attendance.attendance_source<>'manual';
  get diagnostics updated_total=row_count;

  update public.google_meet_attendance_imports set participant_count=participant_total,matched_count=matched_total,roster_count=roster_total
  where lecture_id=target_lecture and provider_report_id=target_report_id;
  return query select roster_total,matched_total,updated_total,manual_total;
end;
$$;
revoke all on function private.import_google_meet_attendance(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function private.import_google_meet_attendance(uuid,text,jsonb) to service_role;
create or replace function public.import_google_meet_attendance(target_lecture uuid,target_report_id text,target_participants jsonb)
returns table(roster_count integer,matched_count integer,updated_count integer,manual_override_count integer)
language sql security invoker set search_path=''
as $$ select * from private.import_google_meet_attendance(target_lecture,target_report_id,target_participants); $$;
revoke all on function public.import_google_meet_attendance(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.import_google_meet_attendance(uuid,text,jsonb) to service_role;

comment on column public.lecture_video_assets.duration_seconds is 'Video duration captured by staff from uploaded file metadata; required for automatic playback attendance.';
comment on table public.lecture_video_attendance_progress is 'Private per-enrollment unique forward playback progress used for automatic recorded attendance.';
comment on table public.google_meet_attendance_imports is 'Idempotency ledger for official Google Meet attendance report imports.';
comment on function public.start_lecture_video_attendance(uuid,uuid) is 'Starts an authenticated student playback attendance session for a published private recording.';
comment on function public.heartbeat_lecture_video_attendance(uuid,uuid,uuid,integer,boolean) is 'Credits validated unique forward playback progress and marks attendance after 80 percent of the video timeline.';
comment on function public.import_google_meet_attendance(uuid,text,jsonb) is 'Service-role-only import of official Google Meet attendance reports; manual attendance edits take precedence.';
