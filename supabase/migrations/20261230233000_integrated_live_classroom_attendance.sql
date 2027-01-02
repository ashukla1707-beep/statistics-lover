-- Statistics Lover: integrated live classroom and scheduled attendance
-- Live rooms are derived from scheduled live/hybrid lectures. Staff never start attendance manually.

alter table public.lecture_attendance
  add column if not exists attendance_source text not null default 'manual',
  add column if not exists auto_marked_at timestamptz;

alter table public.lecture_attendance
  drop constraint if exists lecture_attendance_source_check;

alter table public.lecture_attendance
  add constraint lecture_attendance_source_check
  check (attendance_source = any (array['manual','recorded_video','google_meet','livekit']::text[]));

create table if not exists public.live_classroom_sessions (
  id uuid primary key default gen_random_uuid(),
  lecture_id uuid not null unique references public.lectures(id) on delete cascade,
  room_name text not null unique,
  scheduled_at timestamptz not null,
  duration_minutes integer not null check (duration_minutes between 10 and 360),
  join_opens_at timestamptz not null,
  ends_at timestamptz not null,
  status text not null default 'scheduled'
    check (status in ('scheduled','open','ended','cancelled')),
  started_at timestamptz,
  finalized_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint live_classroom_session_window_check
    check (join_opens_at < ends_at and scheduled_at < ends_at)
);

create index if not exists live_classroom_sessions_due_idx
  on public.live_classroom_sessions(status, join_opens_at, ends_at);

create table if not exists public.live_classroom_participants (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.live_classroom_sessions(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  enrollment_id uuid references public.enrollments(id) on delete set null,
  participant_sid text,
  first_joined_at timestamptz not null,
  last_joined_at timestamptz not null,
  current_joined_at timestamptz,
  total_connected_seconds integer not null default 0 check (total_connected_seconds >= 0),
  is_connected boolean not null default false,
  updated_at timestamptz not null default now(),
  constraint live_classroom_participant_session_user_key unique(session_id, user_id)
);

create index if not exists live_classroom_participants_enrollment_idx
  on public.live_classroom_participants(enrollment_id);
create index if not exists live_classroom_participants_session_connected_idx
  on public.live_classroom_participants(session_id, is_connected);

create table if not exists public.live_classroom_webhook_events (
  event_id text primary key,
  session_id uuid references public.live_classroom_sessions(id) on delete cascade,
  event_name text not null,
  received_at timestamptz not null default now()
);

alter table public.live_classroom_sessions enable row level security;
alter table public.live_classroom_participants enable row level security;
alter table public.live_classroom_webhook_events enable row level security;

revoke all on table public.live_classroom_sessions from anon, authenticated;
revoke all on table public.live_classroom_participants from anon, authenticated;
revoke all on table public.live_classroom_webhook_events from anon, authenticated;
grant select, insert, update, delete on table public.live_classroom_sessions to service_role;
grant select, insert, update, delete on table public.live_classroom_participants to service_role;
grant select, insert, update, delete on table public.live_classroom_webhook_events to service_role;

create or replace function private.sync_live_classroom_session_from_lecture()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  existing_started_at timestamptz;
  should_schedule boolean;
  next_status text;
begin
  should_schedule :=
    new.delivery_mode in ('live'::public.lecture_delivery_mode, 'hybrid'::public.lecture_delivery_mode)
    and new.status in ('scheduled'::public.lecture_status, 'live'::public.lecture_status, 'published'::public.lecture_status)
    and new.scheduled_at is not null
    and new.duration_minutes between 10 and 360;

  select s.started_at into existing_started_at
  from public.live_classroom_sessions s
  where s.lecture_id = new.id;

  if not should_schedule then
    update public.live_classroom_sessions
    set status = case when started_at is null then 'cancelled' else status end,
        updated_at = now()
    where lecture_id = new.id;
    return new;
  end if;

  next_status := case
    when now() >= new.scheduled_at + make_interval(mins => new.duration_minutes) then 'ended'
    when now() >= new.scheduled_at - interval '15 minutes' then 'open'
    else 'scheduled'
  end;

  if existing_started_at is not null then
    -- Once anyone has joined, preserve the original timetable for audit accuracy.
    update public.live_classroom_sessions
    set updated_at = now()
    where lecture_id = new.id;
    return new;
  end if;

  insert into public.live_classroom_sessions (
    lecture_id, room_name, scheduled_at, duration_minutes,
    join_opens_at, ends_at, status
  ) values (
    new.id,
    'sl-' || replace(new.id::text, '-', ''),
    new.scheduled_at,
    new.duration_minutes,
    new.scheduled_at - interval '15 minutes',
    new.scheduled_at + make_interval(mins => new.duration_minutes),
    next_status
  )
  on conflict (lecture_id) do update
  set scheduled_at = excluded.scheduled_at,
      duration_minutes = excluded.duration_minutes,
      join_opens_at = excluded.join_opens_at,
      ends_at = excluded.ends_at,
      status = excluded.status,
      updated_at = now();

  return new;
end;
$$;

revoke all on function private.sync_live_classroom_session_from_lecture() from public;

drop trigger if exists lectures_sync_live_classroom_session on public.lectures;
create trigger lectures_sync_live_classroom_session
after insert or update of delivery_mode, status, scheduled_at, duration_minutes
on public.lectures
for each row execute function private.sync_live_classroom_session_from_lecture();

insert into public.live_classroom_sessions (
  lecture_id, room_name, scheduled_at, duration_minutes, join_opens_at, ends_at, status
)
select
  l.id,
  'sl-' || replace(l.id::text, '-', ''),
  l.scheduled_at,
  l.duration_minutes,
  l.scheduled_at - interval '15 minutes',
  l.scheduled_at + make_interval(mins => l.duration_minutes),
  case
    when now() >= l.scheduled_at + make_interval(mins => l.duration_minutes) then 'ended'
    when now() >= l.scheduled_at - interval '15 minutes' then 'open'
    else 'scheduled'
  end
from public.lectures l
where l.delivery_mode in ('live'::public.lecture_delivery_mode, 'hybrid'::public.lecture_delivery_mode)
  and l.status in ('scheduled'::public.lecture_status, 'live'::public.lecture_status, 'published'::public.lecture_status)
  and l.scheduled_at is not null
  and l.duration_minutes between 10 and 360
on conflict (lecture_id) do nothing;

create or replace function private.apply_livekit_webhook_event(
  target_event_id text,
  target_event_name text,
  target_room_name text,
  target_identity text,
  target_participant_sid text,
  target_occurred_at timestamptz
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_session public.live_classroom_sessions%rowtype;
  target_user uuid;
  target_enrollment uuid;
  inserted_count integer;
begin
  if target_event_id is null or char_length(target_event_id) < 1 or char_length(target_event_id) > 200 then
    raise exception 'Invalid LiveKit event identifier';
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

  if target_event_name not in ('participant_joined','participant_left','participant_connection_aborted') then
    return;
  end if;

  begin
    target_user := target_identity::uuid;
  exception when others then
    return;
  end;

  if target_user is null or target_occurred_at is null then return; end if;

  select e.id into target_enrollment
  from public.enrollments e
  join public.lectures l on l.id = target_session.lecture_id
  join public.modules m on m.id = l.module_id
  join public.subjects s on s.id = m.subject_id
  where e.student_id = target_user
    and e.batch_id = s.batch_id
    and e.status in ('active'::public.enrollment_status, 'completed'::public.enrollment_status)
    and (e.access_starts_at is null or e.access_starts_at <= target_session.scheduled_at)
    and (e.access_ends_at is null or e.access_ends_at > target_session.scheduled_at)
  order by case when e.status = 'active'::public.enrollment_status then 0 else 1 end
  limit 1;

  if target_event_name = 'participant_joined' then
    insert into public.live_classroom_participants (
      session_id, user_id, enrollment_id, participant_sid,
      first_joined_at, last_joined_at, current_joined_at, is_connected
    ) values (
      target_session.id, target_user, target_enrollment, target_participant_sid,
      target_occurred_at, target_occurred_at,
      greatest(target_occurred_at, target_session.scheduled_at), true
    )
    on conflict (session_id, user_id) do update
    set enrollment_id = coalesce(excluded.enrollment_id, public.live_classroom_participants.enrollment_id),
        participant_sid = excluded.participant_sid,
        first_joined_at = least(public.live_classroom_participants.first_joined_at, excluded.first_joined_at),
        last_joined_at = greatest(public.live_classroom_participants.last_joined_at, excluded.last_joined_at),
        current_joined_at = excluded.current_joined_at,
        is_connected = true,
        updated_at = now();

    update public.live_classroom_sessions
    set started_at = coalesce(started_at, target_occurred_at),
        status = case when status = 'scheduled' then 'open' else status end,
        updated_at = now()
    where id = target_session.id;
  else
    update public.live_classroom_participants p
    set total_connected_seconds = total_connected_seconds
          + greatest(0, floor(extract(epoch from (
              least(target_occurred_at, target_session.ends_at)
              - greatest(coalesce(current_joined_at, target_session.scheduled_at), target_session.scheduled_at)
            )))::integer),
        current_joined_at = null,
        is_connected = false,
        updated_at = now()
    where p.session_id = target_session.id
      and p.user_id = target_user
      and p.is_connected = true
      and (target_participant_sid is null or p.participant_sid = target_participant_sid);
  end if;
end;
$$;

revoke all on function private.apply_livekit_webhook_event(text,text,text,text,text,timestamptz) from public;
grant execute on function private.apply_livekit_webhook_event(text,text,text,text,text,timestamptz) to service_role;

create or replace function private.finalize_live_classroom_session(target_session uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  session_row public.live_classroom_sessions%rowtype;
  lecture_batch uuid;
  required_seconds integer;
begin
  select * into session_row
  from public.live_classroom_sessions
  where id = target_session
  for update;

  if not found or session_row.status in ('ended','cancelled') then return; end if;
  if now() < session_row.ends_at then return; end if;

  update public.live_classroom_participants p
  set total_connected_seconds = total_connected_seconds
        + greatest(0, floor(extract(epoch from (
            least(session_row.ends_at, now())
            - greatest(coalesce(current_joined_at, session_row.scheduled_at), session_row.scheduled_at)
          )))::integer),
      current_joined_at = null,
      is_connected = false,
      updated_at = now()
  where p.session_id = session_row.id and p.is_connected = true;

  select s.batch_id into lecture_batch
  from public.lectures l
  join public.modules m on m.id = l.module_id
  join public.subjects s on s.id = m.subject_id
  where l.id = session_row.lecture_id;

  required_seconds := floor(session_row.duration_minutes * 60 * 0.5);

  insert into public.lecture_attendance (
    lecture_id, enrollment_id, status, note, marked_by, attendance_source, auto_marked_at, marked_at
  )
  select
    session_row.lecture_id,
    e.id,
    case
      when coalesce(p.total_connected_seconds, 0) >= required_seconds
        and p.first_joined_at > session_row.scheduled_at + interval '5 minutes' then 'late'::public.attendance_status
      when coalesce(p.total_connected_seconds, 0) >= required_seconds then 'present'::public.attendance_status
      else 'absent'::public.attendance_status
    end,
    'Automatically calculated from Statistics Lover live-class connection events.',
    null,
    'livekit',
    now(),
    now()
  from public.enrollments e
  left join public.live_classroom_participants p
    on p.session_id = session_row.id and p.enrollment_id = e.id
  where e.batch_id = lecture_batch
    and e.status in ('active'::public.enrollment_status, 'completed'::public.enrollment_status)
    and (e.access_starts_at is null or e.access_starts_at <= session_row.scheduled_at)
    and (e.access_ends_at is null or e.access_ends_at > session_row.scheduled_at)
  on conflict (lecture_id, enrollment_id) do update
  set status = excluded.status,
      note = excluded.note,
      marked_by = null,
      attendance_source = 'livekit',
      auto_marked_at = now(),
      marked_at = now(),
      updated_at = now()
  where public.lecture_attendance.attendance_source <> 'manual';

  update public.live_classroom_sessions
  set status = 'ended',
      finalized_at = now(),
      updated_at = now()
  where id = session_row.id;
end;
$$;

revoke all on function private.finalize_live_classroom_session(uuid) from public;

create or replace function private.refresh_live_classroom_sessions()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare session_record record;
begin
  update public.live_classroom_sessions
  set status = 'open', updated_at = now()
  where status = 'scheduled'
    and join_opens_at <= now()
    and ends_at > now();

  for session_record in
    select id
    from public.live_classroom_sessions
    where status in ('scheduled','open') and ends_at <= now()
    order by ends_at
  loop
    perform private.finalize_live_classroom_session(session_record.id);
  end loop;
end;
$$;

revoke all on function private.refresh_live_classroom_sessions() from public;

do $$
begin
  if exists (select 1 from cron.job where jobname = 'statistics-lover-live-classroom-lifecycle') then
    perform cron.unschedule(jobid)
    from cron.job
    where jobname = 'statistics-lover-live-classroom-lifecycle';
  end if;

  perform cron.schedule(
    'statistics-lover-live-classroom-lifecycle',
    '* * * * *',
    'select private.refresh_live_classroom_sessions();'
  );
end;
$$;

comment on table public.live_classroom_sessions is
  'Automatically created live rooms derived from scheduled live/hybrid lectures; no manual attendance start action exists.';
comment on table public.live_classroom_participants is
  'Server-recorded LiveKit participant connection intervals used to compute live-class attendance.';
comment on table public.live_classroom_webhook_events is
  'Idempotency ledger for signed LiveKit webhook events.';


-- The token endpoint checks staff roles using the service-role client.
GRANT SELECT ON TABLE public.user_roles TO service_role;

GRANT SELECT ON TABLE public.profiles TO service_role;
