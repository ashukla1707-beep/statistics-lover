
-- Student Engagement Center: secure student summaries, configurable notifications,
-- private announcement media, acknowledgements, and scheduled engagement nudges.

alter table public.notification_preferences
  add column if not exists live_classes_enabled boolean not null default true,
  add column if not exists announcements_enabled boolean not null default true,
  add column if not exists assessments_enabled boolean not null default true,
  add column if not exists learning_updates_enabled boolean not null default true,
  add column if not exists achievements_enabled boolean not null default true,
  add column if not exists practice_reminders_enabled boolean not null default false,
  add column if not exists weekly_summary_enabled boolean not null default true,
  add column if not exists practice_reminder_time time not null default time '18:00',
  add column if not exists timezone text not null default 'Asia/Kolkata',
  add column if not exists last_practice_reminder_date date,
  add column if not exists last_weekly_summary_week date;

create or replace function private.is_notification_category_enabled(
  target_user uuid, target_kind text, target_source_type text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select case
      when target_kind = 'weekly_learning_summary'
        or target_source_type = 'weekly_learning_summary'
        then p.weekly_summary_enabled
      when target_kind = 'practice_reminder'
        or target_source_type = 'practice_reminder'
        then p.practice_reminders_enabled
      when target_kind = 'achievement'
        or target_source_type in ('practice_achievement','streak_achievement')
        then p.achievements_enabled
      when target_kind like 'live_classroom%'
        or coalesce(target_source_type,'') like 'live_class%'
        then p.live_classes_enabled
      when target_kind = 'announcement'
        or target_source_type = 'announcement'
        then p.announcements_enabled
      when target_kind like '%assessment%'
        or target_kind like '%test%'
        or coalesce(target_source_type,'') like 'assessment%'
        or coalesce(target_source_type,'') like 'test%'
        then p.assessments_enabled
      else p.learning_updates_enabled
    end
    from public.notification_preferences p
    where p.user_id = target_user
  ), true);
$$;

revoke all on function private.is_notification_category_enabled(uuid,text,text)
  from public, anon, authenticated, service_role;

create or replace function private.enforce_notification_category_preference()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not private.is_notification_category_enabled(new.user_id,new.kind,new.source_type) then
    return null;
  end if;
  return new;
end;
$$;

revoke all on function private.enforce_notification_category_preference()
  from public, anon, authenticated, service_role;

drop trigger if exists in_app_notifications_category_preference on public.in_app_notifications;
create trigger in_app_notifications_category_preference
before insert on public.in_app_notifications
for each row execute function private.enforce_notification_category_preference();

create or replace function public.get_my_upcoming_live_classes()
returns table (
  session_id uuid,
  lecture_id uuid,
  batch_id uuid,
  batch_title text,
  course_title text,
  subject_title text,
  module_title text,
  lecture_title text,
  teacher_name text,
  scheduled_at timestamptz,
  join_opens_at timestamptz,
  ends_at timestamptz,
  started_at timestamptz,
  session_status text,
  duration_minutes integer,
  action_url text
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null or not private.is_active_user() then
    raise exception 'An active authenticated account is required';
  end if;

  return query
  select
    s.id, l.id, b.id, b.title, c.title, sub.title, m.title, l.title,
    coalesce(teacher.full_name,'Your instructor'),
    s.scheduled_at, s.join_opens_at, s.ends_at, s.started_at,
    case when s.started_at is not null or s.status='open' then 'live' else s.status end,
    s.duration_minutes,
    '/learn/' || b.id::text || '/lecture/' || l.id::text
  from public.live_classroom_sessions s
  join public.lectures l on l.id=s.lecture_id
  join public.modules m on m.id=l.module_id
  join public.subjects sub on sub.id=m.subject_id
  join public.batches b on b.id=sub.batch_id
  join public.courses c on c.id=b.course_id
  join public.enrollments e
    on e.batch_id=b.id
   and e.student_id=auth.uid()
   and e.status='active'::public.enrollment_status
   and (e.access_starts_at is null or e.access_starts_at<=now())
   and (e.access_ends_at is null or e.access_ends_at>now())
  left join public.profiles teacher on teacher.id=l.teacher_id
  where s.status in ('scheduled','open')
    and s.ends_at>now()
    and s.scheduled_at>=now()-interval '6 hours'
    and s.scheduled_at<=now()+interval '14 days'
  order by s.scheduled_at asc
  limit 30;
end;
$$;

revoke all on function public.get_my_upcoming_live_classes() from public, anon;
grant execute on function public.get_my_upcoming_live_classes() to authenticated;

create or replace function public.get_my_learning_engagement()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  tz text := 'Asia/Kolkata';
  local_today date;
  week_start date;
  week_start_utc timestamptz;
  practice_total integer := 0;
  practice_week integer := 0;
  classes_week integer := 0;
  active_days_week integer := 0;
  latest_day date;
  expected_day date;
  streak_days integer := 0;
  activity_day date;
begin
  if auth.uid() is null or not private.is_active_user() then
    raise exception 'An active authenticated account is required';
  end if;

  select coalesce(nullif(p.timezone,''),'Asia/Kolkata')
    into tz
  from public.notification_preferences p
  where p.user_id=auth.uid();

  if not exists(select 1 from pg_catalog.pg_timezone_names z where z.name=tz) then
    tz := 'Asia/Kolkata';
  end if;

  local_today := (now() at time zone tz)::date;
  week_start := date_trunc('week',local_today::timestamp)::date;
  week_start_utc := week_start::timestamp at time zone tz;

  select count(*)::integer
    into practice_total
  from public.assessment_attempts a
  join public.enrollments e on e.id=a.enrollment_id
  where e.student_id=auth.uid()
    and e.status in ('active'::public.enrollment_status,'completed'::public.enrollment_status)
    and a.is_practice
    and a.status='submitted'::public.assessment_attempt_status;

  select count(*)::integer
    into practice_week
  from public.assessment_attempts a
  join public.enrollments e on e.id=a.enrollment_id
  where e.student_id=auth.uid()
    and e.status in ('active'::public.enrollment_status,'completed'::public.enrollment_status)
    and a.is_practice
    and a.status='submitted'::public.assessment_attempt_status
    and a.submitted_at>=week_start_utc;

  select count(*)::integer
    into classes_week
  from public.lecture_attendance a
  join public.enrollments e on e.id=a.enrollment_id
  where e.student_id=auth.uid()
    and e.status in ('active'::public.enrollment_status,'completed'::public.enrollment_status)
    and a.status in ('present'::public.attendance_status,'late'::public.attendance_status)
    and a.marked_at>=week_start_utc;

  with activity_days as (
    select (a.submitted_at at time zone tz)::date as day
    from public.assessment_attempts a
    join public.enrollments e on e.id=a.enrollment_id
    where e.student_id=auth.uid()
      and e.status in ('active'::public.enrollment_status,'completed'::public.enrollment_status)
      and a.is_practice
      and a.status='submitted'::public.assessment_attempt_status
      and a.submitted_at is not null
      and a.submitted_at>=week_start_utc
    union
    select (a.marked_at at time zone tz)::date
    from public.lecture_attendance a
    join public.enrollments e on e.id=a.enrollment_id
    where e.student_id=auth.uid()
      and e.status in ('active'::public.enrollment_status,'completed'::public.enrollment_status)
      and a.status in ('present'::public.attendance_status,'late'::public.attendance_status)
      and a.marked_at>=week_start_utc
  )
  select count(distinct day)::integer into active_days_week from activity_days;

  with activity_days as (
    select distinct (a.submitted_at at time zone tz)::date as day
    from public.assessment_attempts a
    join public.enrollments e on e.id=a.enrollment_id
    where e.student_id=auth.uid()
      and e.status in ('active'::public.enrollment_status,'completed'::public.enrollment_status)
      and a.is_practice
      and a.status='submitted'::public.assessment_attempt_status
      and a.submitted_at is not null
    union
    select distinct (a.marked_at at time zone tz)::date
    from public.lecture_attendance a
    join public.enrollments e on e.id=a.enrollment_id
    where e.student_id=auth.uid()
      and e.status in ('active'::public.enrollment_status,'completed'::public.enrollment_status)
      and a.status in ('present'::public.attendance_status,'late'::public.attendance_status)
  )
  select max(day) into latest_day from activity_days;

  if latest_day is not null and latest_day>=local_today-1 then
    expected_day := latest_day;
    for activity_day in
      select distinct d.day
      from (
        select (a.submitted_at at time zone tz)::date as day
        from public.assessment_attempts a
        join public.enrollments e on e.id=a.enrollment_id
        where e.student_id=auth.uid()
          and e.status in ('active'::public.enrollment_status,'completed'::public.enrollment_status)
          and a.is_practice and a.status='submitted'::public.assessment_attempt_status
        union
        select (a.marked_at at time zone tz)::date
        from public.lecture_attendance a
        join public.enrollments e on e.id=a.enrollment_id
        where e.student_id=auth.uid()
          and e.status in ('active'::public.enrollment_status,'completed'::public.enrollment_status)
          and a.status in ('present'::public.attendance_status,'late'::public.attendance_status)
      ) d
      where d.day<=latest_day
      order by d.day desc
    loop
      if activity_day=expected_day then
        streak_days:=streak_days+1;
        expected_day:=expected_day-1;
      else
        exit;
      end if;
    end loop;
  end if;

  return jsonb_build_object(
    'currentStreak',streak_days,
    'practiceCompleted',practice_total,
    'practiceThisWeek',practice_week,
    'classesAttendedThisWeek',classes_week,
    'activeDaysThisWeek',active_days_week,
    'weekStarting',week_start,
    'timezone',tz
  );
end;
$$;

revoke all on function public.get_my_learning_engagement() from public, anon;
grant execute on function public.get_my_learning_engagement() to authenticated;

create or replace function public.save_my_student_notification_preferences(
  target_live_classes_enabled boolean,
  target_announcements_enabled boolean,
  target_assessments_enabled boolean,
  target_learning_updates_enabled boolean,
  target_achievements_enabled boolean,
  target_practice_reminders_enabled boolean,
  target_weekly_summary_enabled boolean,
  target_practice_reminder_time time
)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if auth.uid() is null or not private.is_active_user() then
    raise exception 'An active authenticated account is required';
  end if;

  insert into public.notification_preferences(
    user_id,live_classes_enabled,announcements_enabled,assessments_enabled,
    learning_updates_enabled,achievements_enabled,practice_reminders_enabled,
    weekly_summary_enabled,practice_reminder_time
  )
  values(
    auth.uid(),coalesce(target_live_classes_enabled,true),
    coalesce(target_announcements_enabled,true),coalesce(target_assessments_enabled,true),
    coalesce(target_learning_updates_enabled,true),coalesce(target_achievements_enabled,true),
    coalesce(target_practice_reminders_enabled,false),coalesce(target_weekly_summary_enabled,true),
    coalesce(target_practice_reminder_time,time '18:00')
  )
  on conflict(user_id) do update set
    live_classes_enabled=excluded.live_classes_enabled,
    announcements_enabled=excluded.announcements_enabled,
    assessments_enabled=excluded.assessments_enabled,
    learning_updates_enabled=excluded.learning_updates_enabled,
    achievements_enabled=excluded.achievements_enabled,
    practice_reminders_enabled=excluded.practice_reminders_enabled,
    weekly_summary_enabled=excluded.weekly_summary_enabled,
    practice_reminder_time=excluded.practice_reminder_time,
    updated_at=now();
end;
$$;

revoke all on function public.save_my_student_notification_preferences(
  boolean,boolean,boolean,boolean,boolean,boolean,boolean,time
) from public, anon;
grant execute on function public.save_my_student_notification_preferences(
  boolean,boolean,boolean,boolean,boolean,boolean,boolean,time
) to authenticated;

create or replace function private.notify_practice_achievement()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  student_id uuid;
  practice_count integer := 0;
  tz text := 'Asia/Kolkata';
  local_today date;
  latest_day date;
  expected_day date;
  streak_days integer := 0;
  activity_day date;
  milestone integer;
begin
  if new.status<>'submitted'::public.assessment_attempt_status
     or new.is_practice is not true
     or new.submitted_at is null
     or (tg_op='UPDATE' and old.status='submitted'::public.assessment_attempt_status) then
    return new;
  end if;

  select e.student_id into student_id
  from public.enrollments e where e.id=new.enrollment_id;
  if student_id is null then return new; end if;

  select coalesce(nullif(p.timezone,''),'Asia/Kolkata') into tz
  from public.notification_preferences p where p.user_id=student_id;
  if not exists(select 1 from pg_catalog.pg_timezone_names z where z.name=tz) then tz:='Asia/Kolkata'; end if;
  local_today := (new.submitted_at at time zone tz)::date;

  select count(*)::integer into practice_count
  from public.assessment_attempts a
  join public.enrollments e on e.id=a.enrollment_id
  where e.student_id=student_id
    and a.is_practice and a.status='submitted'::public.assessment_attempt_status;

  if practice_count in (1,5,10,25,50,100) then
    insert into public.in_app_notifications(
      user_id,kind,source_type,source_id,title,body,action_url,available_at,push_priority
    ) values (
      student_id,'achievement','practice_achievement',
      md5(student_id::text||':practice:'||practice_count::text)::uuid,
      'Practice milestone unlocked',
      'You have completed '||practice_count::text||' practice session'||case when practice_count=1 then '' else 's' end||'. Keep your momentum going!',
      '/dashboard',now(),false
    ) on conflict(user_id,source_type,source_id) do nothing;
  end if;

  with activity_days as (
    select distinct (a.submitted_at at time zone tz)::date as day
    from public.assessment_attempts a
    join public.enrollments e on e.id=a.enrollment_id
    where e.student_id=student_id and a.is_practice
      and a.status='submitted'::public.assessment_attempt_status
      and a.submitted_at is not null
    union
    select distinct (a.marked_at at time zone tz)::date
    from public.lecture_attendance a
    join public.enrollments e on e.id=a.enrollment_id
    where e.student_id=student_id
      and a.status in ('present'::public.attendance_status,'late'::public.attendance_status)
  )
  select max(day) into latest_day from activity_days;

  if latest_day is not null and latest_day>=local_today-1 then
    expected_day:=latest_day;
    for activity_day in
      with activity_days as (
        select distinct (a.submitted_at at time zone tz)::date as day
        from public.assessment_attempts a
        join public.enrollments e on e.id=a.enrollment_id
        where e.student_id=student_id and a.is_practice
          and a.status='submitted'::public.assessment_attempt_status
        union
        select distinct (a.marked_at at time zone tz)::date
        from public.lecture_attendance a
        join public.enrollments e on e.id=a.enrollment_id
        where e.student_id=student_id
          and a.status in ('present'::public.attendance_status,'late'::public.attendance_status)
      )
      select day from activity_days where day<=latest_day order by day desc
    loop
      if activity_day=expected_day then
        streak_days:=streak_days+1;
        expected_day:=expected_day-1;
      else
        exit;
      end if;
    end loop;
  end if;

  if streak_days in (3,7,14,30) then
    insert into public.in_app_notifications(
      user_id,kind,source_type,source_id,title,body,action_url,available_at,push_priority
    ) values (
      student_id,'achievement','streak_achievement',
      md5(student_id::text||':streak:'||streak_days::text||':'||local_today::text)::uuid,
      streak_days::text||'-day learning streak',
      'You have stayed active for '||streak_days::text||' consecutive days. Great consistency!',
      '/dashboard',now(),false
    ) on conflict(user_id,source_type,source_id) do nothing;
  end if;

  return new;
end;
$$;

revoke all on function private.notify_practice_achievement() from public,anon,authenticated,service_role;
drop trigger if exists assessment_attempts_practice_achievement on public.assessment_attempts;
create trigger assessment_attempts_practice_achievement
after insert or update of status on public.assessment_attempts
for each row execute function private.notify_practice_achievement();

create or replace function private.process_student_engagement_schedules()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  student record;
  pref public.notification_preferences%rowtype;
  has_pref boolean;
  tz text;
  local_now timestamp;
  local_day date;
  week_start date;
  week_start_utc timestamptz;
  practice_count integer;
  classes_count integer;
  processed integer := 0;
begin
  for student in
    select distinct p.id
    from public.profiles p
    join public.user_roles ur on ur.user_id=p.id and ur.role='student'::public.app_role
    where p.account_status='active'::public.account_status
  loop
    select * into pref from public.notification_preferences p where p.user_id=student.id;
    has_pref := found;
    tz := case when has_pref then coalesce(nullif(pref.timezone,''),'Asia/Kolkata') else 'Asia/Kolkata' end;
    if not exists(select 1 from pg_catalog.pg_timezone_names z where z.name=tz) then tz:='Asia/Kolkata'; end if;
    local_now := now() at time zone tz;
    local_day := local_now::date;
    week_start := date_trunc('week',local_day::timestamp)::date;
    week_start_utc := week_start::timestamp at time zone tz;

    if has_pref
       and pref.practice_reminders_enabled
       and local_now::time>=pref.practice_reminder_time
       and pref.last_practice_reminder_date is distinct from local_day
       and not exists(
         select 1 from public.assessment_attempts a
         join public.enrollments e on e.id=a.enrollment_id
         where e.student_id=student.id
           and a.is_practice and a.status='submitted'::public.assessment_attempt_status
           and a.submitted_at is not null
           and (a.submitted_at at time zone tz)::date=local_day
       ) then
      insert into public.in_app_notifications(
        user_id,kind,source_type,source_id,title,body,action_url,available_at,expires_at,push_priority
      ) values (
        student.id,'practice_reminder','practice_reminder',
        md5(student.id::text||':practice-reminder:'||local_day::text)::uuid,
        'A little practice today?',
        'Your daily practice session is waiting. Even 10 focused minutes can keep your momentum going.',
        '/dashboard',now(),now()+interval '1 day',true
      ) on conflict(user_id,source_type,source_id) do nothing;

      update public.notification_preferences
         set last_practice_reminder_date=local_day,updated_at=now()
       where user_id=student.id;
      processed:=processed+1;
    end if;

    if coalesce(pref.weekly_summary_enabled,true)
       and extract(isodow from local_now)=1
       and local_now::time>=time '08:00'
       and pref.last_weekly_summary_week is distinct from week_start then
      select count(*)::integer into practice_count
      from public.assessment_attempts a
      join public.enrollments e on e.id=a.enrollment_id
      where e.student_id=student.id and a.is_practice
        and a.status='submitted'::public.assessment_attempt_status
        and a.submitted_at>=week_start_utc-interval '7 days'
        and a.submitted_at<week_start_utc;

      select count(*)::integer into classes_count
      from public.lecture_attendance a
      join public.enrollments e on e.id=a.enrollment_id
      where e.student_id=student.id
        and a.status in ('present'::public.attendance_status,'late'::public.attendance_status)
        and a.marked_at>=week_start_utc-interval '7 days'
        and a.marked_at<week_start_utc;

      insert into public.in_app_notifications(
        user_id,kind,source_type,source_id,title,body,action_url,available_at,push_priority
      ) values (
        student.id,'weekly_learning_summary','weekly_learning_summary',
        md5(student.id::text||':weekly-summary:'||week_start::text)::uuid,
        'Your weekly learning recap',
        'Last week: '||practice_count::text||' practice session'||case when practice_count=1 then '' else 's' end||
        ' completed and '||classes_count::text||' live class'||case when classes_count=1 then '' else 'es' end||' attended. Plan one small win for this week.',
        '/dashboard',now(),false
      ) on conflict(user_id,source_type,source_id) do nothing;

      insert into public.notification_preferences(user_id,last_weekly_summary_week)
      values(student.id,week_start)
      on conflict(user_id) do update set last_weekly_summary_week=excluded.last_weekly_summary_week,updated_at=now();
      processed:=processed+1;
    end if;
  end loop;
  return processed;
end;
$$;

revoke all on function private.process_student_engagement_schedules() from public,anon,authenticated,service_role;

do $$
begin
  if not exists(select 1 from cron.job where jobname='statistics-lover-student-engagement') then
    perform cron.schedule(
      'statistics-lover-student-engagement',
      '*/5 * * * *',
      'select private.process_student_engagement_schedules();'
    );
  end if;
end;
$$;

-- Private announcement media is delivered through signed, short-lived URLs.
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values(
  'announcement-media','announcement-media',false,52428800,
  array['image/jpeg','image/png','image/webp','image/gif','application/pdf','video/mp4','video/webm']
)
on conflict(id) do update set
  public=false,
  file_size_limit=52428800,
  allowed_mime_types=excluded.allowed_mime_types;

create table if not exists public.announcement_attachments(
  id uuid primary key default gen_random_uuid(),
  announcement_id uuid not null references public.announcements(id) on delete cascade,
  storage_path text not null unique,
  file_name text not null check(char_length(file_name) between 1 and 240),
  mime_type text not null check(mime_type in ('image/jpeg','image/png','image/webp','image/gif','application/pdf','video/mp4','video/webm')),
  file_size_bytes bigint not null check(file_size_bytes between 1 and 52428800),
  media_kind text not null check(media_kind in ('image','pdf','video')),
  allow_download boolean not null default false,
  position integer not null default 0 check(position>=0),
  created_by uuid not null default auth.uid() references public.profiles(id),
  created_at timestamptz not null default now()
);

create index if not exists announcement_attachments_announcement_order_idx
  on public.announcement_attachments(announcement_id,position,created_at);

alter table public.announcement_attachments enable row level security;
revoke all on public.announcement_attachments from anon,public;
grant select,insert,delete on public.announcement_attachments to authenticated;

drop policy if exists announcement_attachments_read_authorized on public.announcement_attachments;
create policy announcement_attachments_read_authorized
on public.announcement_attachments for select to authenticated
using(
  private.is_active_user()
  and (
    private.has_any_role(array['content_manager','admin','owner']::public.app_role[])
    or exists(
      select 1 from public.announcements a
      where a.id=announcement_id
        and private.has_teacher_announcement_access(a.scope,a.batch_id,a.subject_id)
    )
    or exists(
      select 1 from public.in_app_notifications n
      where n.user_id=(select auth.uid())
        and n.source_type='announcement'
        and n.source_id=announcement_id
        and n.available_at<=now()
        and (n.expires_at is null or n.expires_at>now())
    )
  )
);

drop policy if exists announcement_attachments_insert_staff on public.announcement_attachments;
create policy announcement_attachments_insert_staff
on public.announcement_attachments for insert to authenticated
with check(
  private.is_active_user()
  and created_by=(select auth.uid())
  and exists(
    select 1 from public.announcements a
    where a.id=announcement_id
      and (
        private.has_any_role(array['content_manager','admin','owner']::public.app_role[])
        or private.has_teacher_announcement_access(a.scope,a.batch_id,a.subject_id)
      )
  )
);

drop policy if exists announcement_attachments_delete_staff on public.announcement_attachments;
create policy announcement_attachments_delete_staff
on public.announcement_attachments for delete to authenticated
using(
  private.is_active_user()
  and exists(
    select 1 from public.announcements a
    where a.id=announcement_id
      and (
        private.has_any_role(array['content_manager','admin','owner']::public.app_role[])
        or private.has_teacher_announcement_access(a.scope,a.batch_id,a.subject_id)
      )
  )
);

drop policy if exists announcement_media_read_authorized on storage.objects;
create policy announcement_media_read_authorized
on storage.objects for select to authenticated
using(
  bucket_id='announcement-media'
  and exists(
    select 1 from public.announcement_attachments a
    where a.storage_path=name
  )
);

drop policy if exists announcement_media_upload_authorized on storage.objects;
create policy announcement_media_upload_authorized
on storage.objects for insert to authenticated
with check(
  bucket_id='announcement-media'
  and private.is_active_user()
  and exists(
    select 1 from public.announcements a
    where a.id::text=split_part(name,'/',1)
      and (
        private.has_any_role(array['content_manager','admin','owner']::public.app_role[])
        or private.has_teacher_announcement_access(a.scope,a.batch_id,a.subject_id)
      )
  )
);

drop policy if exists announcement_media_delete_authorized on storage.objects;
create policy announcement_media_delete_authorized
on storage.objects for delete to authenticated
using(
  bucket_id='announcement-media'
  and private.is_active_user()
  and exists(
    select 1 from public.announcements a
    where a.id::text=split_part(name,'/',1)
      and (
        private.has_any_role(array['content_manager','admin','owner']::public.app_role[])
        or private.has_teacher_announcement_access(a.scope,a.batch_id,a.subject_id)
      )
  )
);
