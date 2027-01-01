-- Student mobile push notifications. In-app notifications remain the canonical record.
-- The worker uses Firebase Cloud Messaging HTTP v1; provider secrets are never stored in SQL/source.

begin;

alter table public.in_app_notifications
  add column if not exists push_priority boolean not null default false;

alter table public.announcements
  add column if not exists mobile_push_enabled boolean not null default false;

create table if not exists public.mobile_push_devices (
  device_key uuid primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  platform text not null default 'android' check (platform in ('android')),
  fcm_token text not null unique,
  app_version text,
  is_active boolean not null default true,
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint mobile_push_fcm_token_length check (char_length(fcm_token) between 20 and 4096)
);

create index if not exists mobile_push_devices_user_active_idx
  on public.mobile_push_devices(user_id) where is_active;

create table if not exists public.mobile_push_outbox (
  id uuid primary key default gen_random_uuid(),
  notification_id uuid not null references public.in_app_notifications(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  device_key uuid not null references public.mobile_push_devices(device_key) on delete cascade,
  status text not null default 'pending'
    check (status in ('pending','processing','sent','failed','skipped')),
  attempts integer not null default 0 check (attempts >= 0),
  available_at timestamptz not null default now(),
  locked_until timestamptz,
  provider_message_id text,
  last_error text,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  unique(notification_id, device_key)
);

create index if not exists mobile_push_outbox_pending_idx
  on public.mobile_push_outbox(status, available_at, created_at)
  where status in ('pending','processing');

alter table public.mobile_push_devices enable row level security;
alter table public.mobile_push_outbox enable row level security;
revoke all on public.mobile_push_devices from anon, authenticated;
revoke all on public.mobile_push_outbox from anon, authenticated;

create or replace function public.register_mobile_push_device(
  target_device_key uuid,
  target_fcm_token text,
  target_app_version text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null or not private.is_active_user()
     or not exists (
       select 1 from public.user_roles ur
       where ur.user_id = auth.uid() and ur.role = 'student'::public.app_role
     ) then
    raise exception 'An active student account is required';
  end if;
  if target_device_key is null
     or target_fcm_token is null
     or char_length(target_fcm_token) not between 20 and 4096 then
    raise exception 'A valid Android push token and device identifier are required';
  end if;

  insert into public.mobile_push_devices(
    device_key,user_id,platform,fcm_token,app_version,is_active,last_seen_at,updated_at
  )
  values(
    target_device_key,auth.uid(),'android',target_fcm_token,
    nullif(left(trim(coalesce(target_app_version,'')),40),''),
    true,now(),now()
  )
  on conflict(device_key) do update set
    user_id=excluded.user_id,
    platform='android',
    fcm_token=excluded.fcm_token,
    app_version=excluded.app_version,
    is_active=true,
    last_seen_at=now(),
    updated_at=now();

  return jsonb_build_object('registered',true);
end;
$$;

revoke all on function public.register_mobile_push_device(uuid,text,text) from public,anon;
grant execute on function public.register_mobile_push_device(uuid,text,text) to authenticated;

create or replace function public.deactivate_mobile_push_device(target_device_key uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then raise exception 'Authentication required'; end if;
  update public.mobile_push_devices
     set is_active=false,updated_at=now()
   where device_key=target_device_key and user_id=auth.uid();
  return found;
end;
$$;

revoke all on function public.deactivate_mobile_push_device(uuid) from public,anon;
grant execute on function public.deactivate_mobile_push_device(uuid) to authenticated;

create or replace function private.enqueue_mobile_push_for_notification()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.push_priority is not true then
    update public.mobile_push_outbox
       set status='skipped',
           last_error='Notification is no longer marked for mobile push.',
           locked_until=null
     where notification_id=new.id
       and status in ('pending','processing');
    return new;
  end if;
  insert into public.mobile_push_outbox(notification_id,user_id,device_key,available_at)
  select new.id,new.user_id,d.device_key,greatest(new.available_at,now())
    from public.mobile_push_devices d
   where d.user_id=new.user_id and d.is_active
  on conflict(notification_id,device_key) do nothing;
  return new;
exception when others then
  -- A push queue problem must never roll back the in-app notification.
  raise log 'mobile push enqueue failed for notification %: %',new.id,sqlerrm;
  return new;
end;
$$;

revoke all on function private.enqueue_mobile_push_for_notification() from public,anon,authenticated,service_role;
drop trigger if exists in_app_notifications_enqueue_mobile_push on public.in_app_notifications;
create trigger in_app_notifications_enqueue_mobile_push
after insert or update of push_priority,available_at on public.in_app_notifications
for each row execute function private.enqueue_mobile_push_for_notification();

create or replace function private.notify_batch_students(
  target_batch uuid,
  target_source_type text,
  target_source_id uuid,
  target_kind text,
  target_title text,
  target_body text,
  target_action_url text,
  target_available_at timestamptz default now(),
  target_expires_at timestamptz default null,
  target_push_priority boolean default true,
  target_eligibility_at timestamptz default now(),
  target_enrollment uuid default null,
  target_include_completed boolean default false
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  inserted_count integer := 0;
begin
  if target_batch is null or target_source_id is null then return 0; end if;
  insert into public.in_app_notifications(
    user_id,kind,source_type,source_id,title,body,action_url,
    available_at,expires_at,push_priority
  )
  select distinct p.id,target_kind,target_source_type,target_source_id,
    left(target_title,180),left(target_body,10000),left(target_action_url,500),
    greatest(coalesce(target_available_at,now()),'epoch'::timestamptz),
    target_expires_at,target_push_priority
  from public.enrollments e
  join public.profiles p on p.id=e.student_id
  join public.user_roles ur on ur.user_id=p.id and ur.role='student'::public.app_role
  where e.batch_id=target_batch
    and p.account_status='active'::public.account_status
    and e.status in (
      'active'::public.enrollment_status,
      case when target_include_completed then 'completed'::public.enrollment_status else 'active'::public.enrollment_status end
    )
    and (target_enrollment is null or e.id=target_enrollment)
    and (e.access_starts_at is null or e.access_starts_at<=coalesce(target_eligibility_at,now()))
    and (e.access_ends_at is null or e.access_ends_at>coalesce(target_eligibility_at,now()))
  on conflict(user_id,source_type,source_id) do update set
    kind=excluded.kind,title=excluded.title,body=excluded.body,
    action_url=excluded.action_url,available_at=excluded.available_at,
    expires_at=excluded.expires_at,push_priority=excluded.push_priority;
  get diagnostics inserted_count = row_count;
  return inserted_count;
end;
$$;

revoke all on function private.notify_batch_students(uuid,text,uuid,text,text,text,text,timestamptz,timestamptz,boolean,timestamptz,uuid,boolean)
  from public,anon,authenticated,service_role;

-- Announcements remain in-app by default. Admin can explicitly mark a notice important.
create or replace function private.dispatch_announcement_notifications(target_announcement uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  a public.announcements;
  inserted_count integer := 0;
begin
  select * into a from public.announcements where id=target_announcement;
  if not found or a.status<>'published'::public.announcement_status then return 0; end if;

  delete from public.in_app_notifications n
   where n.source_type='announcement' and n.source_id=a.id
     and not exists (
       select 1 from public.profiles p
       join public.user_roles ur on ur.user_id=p.id and ur.role='student'::public.app_role
       where p.id=n.user_id and p.account_status='active'::public.account_status
       and (a.scope='global'::public.announcement_scope or exists(
         select 1 from public.enrollments e
         where e.student_id=p.id and e.batch_id=a.batch_id
           and e.status='active'::public.enrollment_status
           and (e.access_starts_at is null or e.access_starts_at<=coalesce(a.publish_at,now()))
           and (e.access_ends_at is null or e.access_ends_at>coalesce(a.publish_at,now()))
       ))
     );

  if a.scope='global'::public.announcement_scope then
    insert into public.in_app_notifications(
      user_id,kind,source_type,source_id,title,body,action_url,available_at,expires_at,push_priority
    )
    select distinct p.id,'announcement','announcement',a.id,a.title,a.body,'/dashboard',
      coalesce(a.publish_at,now()),a.expires_at,a.mobile_push_enabled
    from public.profiles p
    join public.user_roles ur on ur.user_id=p.id and ur.role='student'::public.app_role
    where p.account_status='active'::public.account_status
    on conflict(user_id,source_type,source_id) do update set
      title=excluded.title,body=excluded.body,action_url=excluded.action_url,
      available_at=excluded.available_at,expires_at=excluded.expires_at,
      push_priority=excluded.push_priority;
    get diagnostics inserted_count=row_count;
  else
    inserted_count:=private.notify_batch_students(
      a.batch_id,'announcement',a.id,'announcement',a.title,a.body,
      '/learn/'||a.batch_id::text,coalesce(a.publish_at,now()),a.expires_at,
      a.mobile_push_enabled,coalesce(a.publish_at,now()),null,false
    );
  end if;
  return inserted_count;
end;
$$;

revoke all on function private.dispatch_announcement_notifications(uuid) from public,anon,authenticated,service_role;

-- Replace the save RPC with a push-priority argument while keeping its 9-argument callers compatible.
create or replace function public.save_announcement_with_notifications(
  target_id uuid,
  target_scope public.announcement_scope,
  target_batch uuid,
  target_subject uuid,
  target_title text,
  target_body text,
  target_status public.announcement_status,
  target_publish_at timestamptz,
  target_expires_at timestamptz,
  target_mobile_push boolean
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  existing public.announcements;
  result_id uuid;
  elevated_staff boolean;
  in_app_count integer := 0;
  normalized_batch uuid;
  normalized_subject uuid;
begin
  if auth.uid() is null or not private.is_active_user() then
    raise exception 'An active authenticated account is required';
  end if;
  if target_title is null or char_length(trim(target_title)) not between 2 and 180 then
    raise exception 'Announcement title must contain between 2 and 180 characters';
  end if;
  if target_body is null or char_length(trim(target_body)) not between 2 and 10000 then
    raise exception 'Announcement message must contain between 2 and 10000 characters';
  end if;

  normalized_batch:=case when target_scope='global'::public.announcement_scope then null else target_batch end;
  normalized_subject:=case when target_scope='subject'::public.announcement_scope then target_subject else null end;
  elevated_staff:=private.has_any_role(array['content_manager','admin','owner']::public.app_role[]);

  if target_id is not null then
    select * into existing from public.announcements where id=target_id for update;
    if not found then raise exception 'Announcement not found'; end if;
  end if;

  if not elevated_staff then
    if not private.has_teacher_announcement_access(target_scope,normalized_batch,normalized_subject) then
      raise exception 'Not authorized for the requested announcement scope';
    end if;
    if target_id is not null and not private.has_teacher_announcement_access(existing.scope,existing.batch_id,existing.subject_id) then
      raise exception 'Not authorized to edit this announcement';
    end if;
  end if;

  if target_id is null then
    insert into public.announcements(
      scope,batch_id,subject_id,title,body,status,publish_at,expires_at,
      email_requested,whatsapp_requested,mobile_push_enabled
    )
    values(
      target_scope,normalized_batch,normalized_subject,trim(target_title),trim(target_body),
      target_status,target_publish_at,target_expires_at,false,false,
      (target_mobile_push and target_status='published'::public.announcement_status)
    ) returning id into result_id;
  else
    update public.announcements set
      scope=target_scope,batch_id=normalized_batch,subject_id=normalized_subject,
      title=trim(target_title),body=trim(target_body),status=target_status,
      publish_at=target_publish_at,expires_at=target_expires_at,
      email_requested=false,whatsapp_requested=false,
      mobile_push_enabled=(target_mobile_push and target_status='published'::public.announcement_status)
    where id=target_id returning id into result_id;
  end if;

  if target_status='published'::public.announcement_status then
    in_app_count:=private.dispatch_announcement_notifications(result_id);
  else
    delete from public.in_app_notifications
    where source_type='announcement' and source_id=result_id and available_at>now();
  end if;

  return jsonb_build_object(
    'announcement_id',result_id,
    'in_app_recipients',in_app_count,
    'delivery_channel','in_app',
    'mobile_push_requested',(target_mobile_push and target_status='published'::public.announcement_status)
  );
end;
$$;

revoke all on function public.save_announcement_with_notifications(
  uuid,public.announcement_scope,uuid,uuid,text,text,public.announcement_status,timestamptz,timestamptz,boolean
) from public,anon;
grant execute on function public.save_announcement_with_notifications(
  uuid,public.announcement_scope,uuid,uuid,text,text,public.announcement_status,timestamptz,timestamptz,boolean
) to authenticated;

create or replace function public.save_announcement(
  target_id uuid default null,target_scope public.announcement_scope default 'global',
  target_batch uuid default null,target_subject uuid default null,target_title text default null,
  target_body text default null,target_status public.announcement_status default 'draft',
  target_publish_at timestamptz default null,target_expires_at timestamptz default null
)
returns uuid language sql security invoker set search_path=''
as $$
  select (public.save_announcement_with_notifications(
    target_id,target_scope,target_batch,target_subject,target_title,target_body,
    target_status,target_publish_at,target_expires_at,false
  )->>'announcement_id')::uuid;
$$;

revoke all on function public.save_announcement(uuid,public.announcement_scope,uuid,uuid,text,text,public.announcement_status,timestamptz,timestamptz)
  from public,anon;
grant execute on function public.save_announcement(uuid,public.announcement_scope,uuid,uuid,text,text,public.announcement_status,timestamptz,timestamptz)
  to authenticated;

-- Live classes: schedule + 15-minute reminder + actual-start/cancellation updates.
create or replace function private.notify_live_classroom_session()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  lecture_row record;
  eligible_at timestamptz;
begin
  select l.id as lecture_id,l.title,s.batch_id
    into lecture_row
  from public.lectures l
  join public.modules m on m.id=l.module_id
  join public.subjects s on s.id=m.subject_id
  where l.id=new.lecture_id;
  if lecture_row.batch_id is null then return new; end if;

  if tg_op='INSERT' then
    if new.status not in ('cancelled','ended') then
      perform private.notify_batch_students(
        lecture_row.batch_id,'live_classroom_scheduled',new.id,'live_class_scheduled',
        'Live class scheduled',lecture_row.title||' is scheduled for '||to_char(new.scheduled_at at time zone 'UTC','DD Mon HH24:MI')||' UTC.',
        '/learn/'||lecture_row.batch_id::text||'/lecture/'||lecture_row.lecture_id::text,
        now(),new.ends_at,true,new.scheduled_at,null,false
      );
      if new.scheduled_at>now() then
        perform private.notify_batch_students(
          lecture_row.batch_id,'live_classroom_reminder_15m',new.id,'live_class_reminder',
          'Live class starts in 15 minutes',lecture_row.title||' is about to start. Open Statistics Lover to join.',
          '/learn/'||lecture_row.batch_id::text||'/lecture/'||lecture_row.lecture_id::text,
          greatest(now(),new.scheduled_at-interval '15 minutes'),new.ends_at,true,new.scheduled_at,null,false
        );
      end if;
    end if;
    return new;
  end if;

  if old.scheduled_at is distinct from new.scheduled_at and new.started_at is null and new.status not in ('cancelled','ended') then
    perform private.notify_batch_students(
      lecture_row.batch_id,'live_classroom_rescheduled',new.id,'live_class_rescheduled',
      'Live class time changed',lecture_row.title||' has a new start time: '||to_char(new.scheduled_at at time zone 'UTC','DD Mon HH24:MI')||' UTC.',
      '/learn/'||lecture_row.batch_id::text||'/lecture/'||lecture_row.lecture_id::text,
      now(),new.ends_at,true,new.scheduled_at,null,false
    );
    perform private.notify_batch_students(
      lecture_row.batch_id,'live_classroom_reminder_15m',new.id,'live_class_reminder',
      'Live class starts in 15 minutes',lecture_row.title||' is about to start. Open Statistics Lover to join.',
      '/learn/'||lecture_row.batch_id::text||'/lecture/'||lecture_row.lecture_id::text,
      greatest(now(),new.scheduled_at-interval '15 minutes'),new.ends_at,true,new.scheduled_at,null,false
    );
  end if;

  if old.started_at is null and new.started_at is not null then
    perform private.notify_batch_students(
      lecture_row.batch_id,'live_classroom_started',new.id,'live_class_started',
      'Live class is starting now',lecture_row.title||' is live now. Tap to join the class.',
      '/learn/'||lecture_row.batch_id::text||'/lecture/'||lecture_row.lecture_id::text,
      now(),new.ends_at,true,new.scheduled_at,null,false
    );
  elsif old.status is distinct from new.status and new.status='cancelled' then
    update public.in_app_notifications
       set expires_at=least(coalesce(expires_at,now()),now()),push_priority=false
     where source_id=new.id and source_type in ('live_classroom_reminder_15m');
    update public.mobile_push_outbox o set status='skipped',last_error='Live class was cancelled.'
      from public.in_app_notifications n
     where o.notification_id=n.id and n.source_id=new.id
       and n.source_type='live_classroom_reminder_15m'
       and o.status in ('pending','processing');
    perform private.notify_batch_students(
      lecture_row.batch_id,'live_classroom_cancelled',new.id,'live_class_cancelled',
      'Live class cancelled',lecture_row.title||' has been cancelled.',
      '/learn/'||lecture_row.batch_id::text,now(),null,true,now(),null,false
    );
  end if;
  return new;
end;
$$;

revoke all on function private.notify_live_classroom_session() from public,anon,authenticated,service_role;
drop trigger if exists live_classroom_sessions_notify_students on public.live_classroom_sessions;
create trigger live_classroom_sessions_notify_students
after insert or update of scheduled_at,started_at,status on public.live_classroom_sessions
for each row execute function private.notify_live_classroom_session();

-- New published study material/notes/PYQs/references.
create or replace function private.notify_published_learning_resource()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  context_title text;
begin
  if new.status<>'published'::public.academic_content_status then return new; end if;
  context_title:=new.title;
  perform private.notify_batch_students(
    new.batch_id,'learning_resource_published',new.id,'new_content',
    'New study material uploaded',context_title||' is now available in your course.',
    '/learn/'||new.batch_id::text,
    coalesce(new.release_at,now()),null,true,coalesce(new.release_at,now()),null,true
  );
  return new;
end;
$$;

revoke all on function private.notify_published_learning_resource() from public,anon,authenticated,service_role;
drop trigger if exists learning_resources_notify_students on public.learning_resources;
create trigger learning_resources_notify_students
after insert or update of status,release_at,title on public.learning_resources
for each row execute function private.notify_published_learning_resource();

-- Test schedules and deduplicated 24-hour / 1-hour reminders.
create or replace function private.notify_assessment_test_schedule(
  target_schedule uuid,
  target_enrollment uuid default null
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  sched record;
  recipient record;
  reminder_at timestamptz;
  reminder_kind text;
  reminder_title text;
  reminder_body text;
  count_created integer:=0;
begin
  select s.id,s.test_id,s.title,s.opens_at,s.closes_at,s.audience,s.is_active,s.deleted_at,
         t.title as test_title,t.batch_id,t.status as test_status
    into sched
  from public.assessment_test_schedules s
  join public.assessment_tests t on t.id=s.test_id
  where s.id=target_schedule;
  if not found then return 0; end if;

  if not sched.is_active or sched.deleted_at is not null
     or sched.test_status<>'published'::public.academic_content_status then
    update public.in_app_notifications
       set push_priority=false,expires_at=least(coalesce(expires_at,now()),now())
     where source_type in ('assessment_test_scheduled','assessment_test_reminder_24h',
                           'assessment_test_reminder_1h','assessment_test_reminder_15m')
       and source_id=sched.id;
    return 0;
  end if;

  for recipient in
    select distinct e.id as enrollment_id,e.student_id
    from public.enrollments e
    join public.profiles p on p.id=e.student_id
    join public.user_roles ur on ur.user_id=p.id and ur.role='student'::public.app_role
    where e.batch_id=sched.batch_id
      and p.account_status='active'::public.account_status
      and e.status='active'::public.enrollment_status
      and (e.access_starts_at is null or e.access_starts_at<=sched.opens_at)
      and (e.access_ends_at is null or e.access_ends_at>sched.opens_at)
      and (target_enrollment is null or e.id=target_enrollment)
      and (sched.audience='batch'::public.assessment_schedule_audience or exists(
        select 1 from public.assessment_test_schedule_enrollments se
        where se.schedule_id=sched.id and se.enrollment_id=e.id
      ))
  loop
    perform private.notify_batch_students(
      sched.batch_id,'assessment_test_scheduled',sched.id,'test_scheduled',
      'New test scheduled',sched.test_title||' is scheduled to open '||to_char(sched.opens_at at time zone 'UTC','DD Mon HH24:MI')||' UTC.',
      '/learn/'||sched.batch_id::text||'/tests',now(),sched.closes_at,true,sched.opens_at,
      recipient.enrollment_id,false
    );
    count_created:=count_created+1;

    if sched.opens_at-now()>interval '24 hours' then
      perform private.notify_batch_students(
        sched.batch_id,'assessment_test_reminder_24h',sched.id,'test_reminder_24h',
        'Test opens within 24 hours',sched.test_title||' opens in 24 hours. Check the test instructions and prepare.',
        '/learn/'||sched.batch_id::text||'/tests',
        sched.opens_at-interval '24 hours',sched.closes_at,true,sched.opens_at,recipient.enrollment_id,false
      );
    end if;

    if sched.opens_at-now()>interval '1 hour' then
      perform private.notify_batch_students(
        sched.batch_id,'assessment_test_reminder_1h',sched.id,'test_reminder_1h',
        'Test opens in 1 hour',sched.test_title||' opens in one hour.',
        '/learn/'||sched.batch_id::text||'/tests',
        sched.opens_at-interval '1 hour',sched.closes_at,true,sched.opens_at,recipient.enrollment_id,false
      );
    elsif sched.opens_at-now()>interval '15 minutes' then
      perform private.notify_batch_students(
        sched.batch_id,'assessment_test_reminder_15m',sched.id,'test_reminder_15m',
        'Test starts in 15 minutes',sched.test_title||' is about to open. Be ready to start on time.',
        '/learn/'||sched.batch_id::text||'/tests',
        sched.opens_at-interval '15 minutes',sched.closes_at,true,sched.opens_at,recipient.enrollment_id,false
      );
    end if;
  end loop;
  return count_created;
end;
$$;

revoke all on function private.notify_assessment_test_schedule(uuid,uuid) from public,anon,authenticated,service_role;

create or replace function private.notify_assessment_test_schedule_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op='UPDATE'
     and row(old.test_id,old.title,old.opens_at,old.closes_at,old.audience,old.is_active,old.deleted_at)
         is not distinct from
         row(new.test_id,new.title,new.opens_at,new.closes_at,new.audience,new.is_active,new.deleted_at) then
    return new;
  end if;
  perform private.notify_assessment_test_schedule(new.id,null);
  return new;
end;
$$;

revoke all on function private.notify_assessment_test_schedule_change() from public,anon,authenticated,service_role;
drop trigger if exists assessment_test_schedules_notify_students on public.assessment_test_schedules;
create trigger assessment_test_schedules_notify_students
after insert or update of test_id,title,opens_at,closes_at,audience,is_active,deleted_at
on public.assessment_test_schedules
for each row execute function private.notify_assessment_test_schedule_change();

create or replace function private.notify_selected_test_schedule_enrollment()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.notify_assessment_test_schedule(new.schedule_id,new.enrollment_id);
  return new;
end;
$$;

revoke all on function private.notify_selected_test_schedule_enrollment() from public,anon,authenticated,service_role;
drop trigger if exists assessment_test_schedule_enrollments_notify_student on public.assessment_test_schedule_enrollments;
create trigger assessment_test_schedule_enrollments_notify_student
after insert on public.assessment_test_schedule_enrollments
for each row execute function private.notify_selected_test_schedule_enrollment();

-- Assignment publication and 24-hour due-date reminders.
create or replace function private.notify_published_assignment()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.status<>'published'::public.academic_content_status then return new; end if;
  perform private.notify_batch_students(
    new.batch_id,'assignment_published',new.id,'assignment_published',
    'New assignment available',new.title||' is ready. Open your course to read the instructions.',
    '/learn/'||new.batch_id::text||'/assignments',
    coalesce(new.release_at,now()),new.due_at,true,coalesce(new.release_at,now()),null,false
  );
  if new.due_at is not null and new.due_at>now() then
    perform private.notify_batch_students(
      new.batch_id,'assignment_due_reminder_24h',new.id,'assignment_due_reminder',
      'Assignment deadline approaching',new.title||' is due within 24 hours. Submit it before the deadline.',
      '/learn/'||new.batch_id::text||'/assignments',
      greatest(now(),new.due_at-interval '24 hours'),new.due_at,true,new.due_at,null,false
    );
  end if;
  return new;
end;
$$;

revoke all on function private.notify_published_assignment() from public,anon,authenticated,service_role;
drop trigger if exists assignments_notify_students on public.assignments;
create trigger assignments_notify_students
after insert or update of status,release_at,due_at,title on public.assignments
for each row execute function private.notify_published_assignment();

-- Published live-class recordings are important course updates.
create or replace function private.notify_published_live_class_recording()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_batch uuid;
  lecture_title text;
begin
  if new.status<>'ready' or new.visibility<>'published' or new.temporary_deleted_at is not null then
    return new;
  end if;
  select s.batch_id,l.title into target_batch,lecture_title
  from public.lectures l
  join public.modules m on m.id=l.module_id
  join public.subjects s on s.id=m.subject_id
  where l.id=new.lecture_id;
  if target_batch is null then return new; end if;
  perform private.notify_batch_students(
    target_batch,'live_class_recording_published',new.id,'recording_published',
    'Live class recording available',coalesce(lecture_title,'Your live class')||' recording is ready to watch.',
    '/learn/'||target_batch::text,
    now(),null,true,now(),null,true
  );
  return new;
end;
$$;

revoke all on function private.notify_published_live_class_recording() from public,anon,authenticated,service_role;
drop trigger if exists live_classroom_recordings_notify_students on public.live_classroom_recordings;
create trigger live_classroom_recordings_notify_students
after insert or update of status,visibility,temporary_deleted_at on public.live_classroom_recordings
for each row execute function private.notify_published_live_class_recording();

-- Payment confirmations are important; ordinary order-state changes stay in-app only.
create or replace function private.notify_commerce_payment_success()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.status is distinct from new.status
     and new.status='paid'::public.commerce_order_status then
    insert into public.in_app_notifications(
      user_id,kind,source_type,source_id,title,body,action_url,available_at,push_priority
    )
    values(
      new.student_id,'payment_success','commerce_order',new.id,
      'Payment successful','Your payment for order '||new.order_number||' was received.',
      '/orders',now(),true
    )
    on conflict(user_id,source_type,source_id) do update set
      title=excluded.title,body=excluded.body,action_url=excluded.action_url,
      available_at=excluded.available_at,push_priority=true;
  end if;
  return new;
end;
$$;

revoke all on function private.notify_commerce_payment_success() from public,anon,authenticated,service_role;
drop trigger if exists commerce_orders_notify_payment_success on public.commerce_orders;
create trigger commerce_orders_notify_payment_success
after update of status on public.commerce_orders
for each row execute function private.notify_commerce_payment_success();


-- General lecture publication: recorded lessons are important content updates.
create or replace function private.notify_published_lecture()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_batch uuid;
begin
  if new.status<>'published'::public.lecture_status then
    update public.in_app_notifications
       set push_priority=false,expires_at=least(coalesce(expires_at,now()),now())
     where source_type='lecture_published' and source_id=new.id;
    return new;
  end if;
  -- Live/hybrid lessons already generate their own scheduled/start notifications.
  if new.delivery_mode<>'recorded'::public.lecture_delivery_mode then return new; end if;

  select s.batch_id into target_batch
  from public.modules m join public.subjects s on s.id=m.subject_id
  where m.id=new.module_id;
  if target_batch is null then return new; end if;

  perform private.notify_batch_students(
    target_batch,'lecture_published',new.id,'lecture_published',
    'New lecture available',new.title||' is now available in your course.',
    '/learn/'||target_batch::text,coalesce(new.release_at,now()),null,true,
    coalesce(new.release_at,now()),null,false
  );
  return new;
end;
$$;
revoke all on function private.notify_published_lecture() from public,anon,authenticated,service_role;
drop trigger if exists lectures_notify_students on public.lectures;
create trigger lectures_notify_students
after insert or update of status,release_at,title,delivery_mode on public.lectures
for each row execute function private.notify_published_lecture();

-- Assignment unpublishing cancels future notices. Grading/returning feedback is a separate important event.
create or replace function private.notify_published_assignment()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.status<>'published'::public.academic_content_status then
    update public.in_app_notifications
       set push_priority=false,expires_at=least(coalesce(expires_at,now()),now())
     where source_id=new.id and source_type in ('assignment_published','assignment_due_reminder_24h');
    return new;
  end if;
  perform private.notify_batch_students(
    new.batch_id,'assignment_published',new.id,'assignment_published',
    'New assignment available',new.title||' is ready. Open your course to read the instructions.',
    '/learn/'||new.batch_id::text||'/assignments',
    coalesce(new.release_at,now()),new.due_at,true,coalesce(new.release_at,now()),null,false
  );
  if new.due_at is not null and new.due_at>now() then
    perform private.notify_batch_students(
      new.batch_id,'assignment_due_reminder_24h',new.id,'assignment_due_reminder',
      'Assignment deadline approaching',new.title||' is due within 24 hours. Submit it before the deadline.',
      '/learn/'||new.batch_id::text||'/assignments',
      greatest(now(),new.due_at-interval '24 hours'),new.due_at,true,new.due_at,null,false
    );
  end if;
  return new;
end;
$$;

create or replace function private.notify_assignment_grade_release()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  assignment_row record;
  student_row uuid;
begin
  if new.status not in ('graded'::public.assignment_submission_status,'returned'::public.assignment_submission_status)
     or new.graded_at is null then
    return new;
  end if;
  if tg_op='UPDATE'
     and old.graded_at is not null
     and old.status=new.status
     and old.score is not distinct from new.score
     and old.feedback is not distinct from new.feedback then
    return new;
  end if;

  select a.id,a.batch_id,a.title into assignment_row
  from public.assignments a where a.id=new.assignment_id;
  select e.student_id into student_row
  from public.enrollments e where e.id=new.enrollment_id;
  if assignment_row.id is null or student_row is null then return new; end if;
  if not exists(
    select 1 from public.profiles p
    join public.user_roles ur on ur.user_id=p.id and ur.role='student'::public.app_role
    where p.id=student_row and p.account_status='active'::public.account_status
  ) then return new; end if;

  insert into public.in_app_notifications(
    user_id,kind,source_type,source_id,title,body,action_url,available_at,push_priority
  )
  values(
    student_row,'assignment_feedback_released','assignment_feedback',new.id,
    'Assignment feedback available',
    'Your work for '||assignment_row.title||' has been graded. Open the assignment to see your score and feedback.',
    '/learn/'||assignment_row.batch_id::text||'/assignments',now(),true
  )
  on conflict(user_id,source_type,source_id) do update set
    title=excluded.title,body=excluded.body,action_url=excluded.action_url,
    available_at=excluded.available_at,push_priority=true;
  return new;
end;
$$;
revoke all on function private.notify_assignment_grade_release() from public,anon,authenticated,service_role;
drop trigger if exists assignment_submissions_notify_grade on public.assignment_submissions;
create trigger assignment_submissions_notify_grade
after update of status,score,feedback,graded_at on public.assignment_submissions
for each row execute function private.notify_assignment_grade_release();

-- Result availability notices are sent only to students who actually submitted the test.
create or replace function private.notify_assessment_results_release(target_schedule uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  sched record;
  available_time timestamptz;
  inserted_count integer:=0;
  attempt_row record;
begin
  select s.id,s.opens_at,s.closes_at,s.result_policy,s.results_release_at,
         s.manual_results_released,s.is_active,s.deleted_at,
         t.batch_id,t.title as test_title,t.status as test_status
    into sched
  from public.assessment_test_schedules s
  join public.assessment_tests t on t.id=s.test_id
  where s.id=target_schedule;
  if not found then return 0; end if;

  if not sched.is_active or sched.deleted_at is not null
     or sched.test_status<>'published'::public.academic_content_status then
    update public.in_app_notifications
       set push_priority=false,expires_at=least(coalesce(expires_at,now()),now())
     where source_type='assessment_results_released' and source_id=sched.id;
    return 0;
  end if;

  available_time:=case
    when sched.result_policy='after_close'::public.assessment_result_policy then sched.closes_at
    when sched.result_policy='scheduled'::public.assessment_result_policy then sched.results_release_at
    when sched.result_policy='manual'::public.assessment_result_policy and sched.manual_results_released then now()
    else null
  end;
  if available_time is null then return 0; end if;

  for attempt_row in
    select distinct e.student_id
    from public.assessment_attempts a
    join public.enrollments e on e.id=a.enrollment_id
    join public.profiles p on p.id=e.student_id
    join public.user_roles ur on ur.user_id=p.id and ur.role='student'::public.app_role
    where a.schedule_id=sched.id
      and a.status='submitted'::public.assessment_attempt_status
      and p.account_status='active'::public.account_status
      and e.status in ('active'::public.enrollment_status,'completed'::public.enrollment_status)
  loop
    insert into public.in_app_notifications(
      user_id,kind,source_type,source_id,title,body,action_url,available_at,push_priority
    )
    values(
      attempt_row.student_id,'test_results_released','assessment_results_released',sched.id,
      'Test results available',sched.test_title||' results are now available. Open your test history to review your score.',
      '/learn/'||sched.batch_id::text||'/tests',greatest(available_time,now()),true
    )
    on conflict(user_id,source_type,source_id) do update set
      title=excluded.title,body=excluded.body,action_url=excluded.action_url,
      available_at=excluded.available_at,push_priority=true;
    inserted_count:=inserted_count+1;
  end loop;
  return inserted_count;
end;
$$;
revoke all on function private.notify_assessment_results_release(uuid) from public,anon,authenticated,service_role;

-- Immediate-result tests notify each student when their own attempt is submitted.
create or replace function private.notify_assessment_attempt_result()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  result_row record;
  student_row uuid;
begin
  if new.status<>'submitted'::public.assessment_attempt_status or new.submitted_at is null then
    return new;
  end if;
  if tg_op='UPDATE' and old.status='submitted'::public.assessment_attempt_status then
    return new;
  end if;

  select s.result_policy,t.title as test_title,t.batch_id
    into result_row
  from public.assessment_test_schedules s
  join public.assessment_tests t on t.id=s.test_id
  where s.id=new.schedule_id;
  if result_row.result_policy<>'immediate'::public.assessment_result_policy then return new; end if;

  select e.student_id into student_row from public.enrollments e where e.id=new.enrollment_id;
  if student_row is null or not exists(
    select 1 from public.profiles p
    join public.user_roles ur on ur.user_id=p.id and ur.role='student'::public.app_role
    where p.id=student_row and p.account_status='active'::public.account_status
  ) then return new; end if;

  insert into public.in_app_notifications(
    user_id,kind,source_type,source_id,title,body,action_url,available_at,push_priority
  )
  values(
    student_row,'test_results_released','assessment_attempt_result',new.id,
    'Test result available',result_row.test_title||' has been evaluated. Open your results to review your score.',
    '/learn/'||result_row.batch_id::text||'/tests',now(),true
  )
  on conflict(user_id,source_type,source_id) do nothing;
  return new;
end;
$$;
revoke all on function private.notify_assessment_attempt_result() from public,anon,authenticated,service_role;
drop trigger if exists assessment_attempts_notify_student_result on public.assessment_attempts;
create trigger assessment_attempts_notify_student_result
after insert or update of status,submitted_at on public.assessment_attempts
for each row execute function private.notify_assessment_attempt_result();

-- Hook scheduled/after-close/manual result availability into the existing schedule lifecycle.
create or replace function private.notify_assessment_test_schedule_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op='UPDATE'
     and row(old.test_id,old.title,old.opens_at,old.closes_at,old.audience,old.is_active,old.deleted_at,
             old.result_policy,old.results_release_at,old.manual_results_released)
         is not distinct from
         row(new.test_id,new.title,new.opens_at,new.closes_at,new.audience,new.is_active,new.deleted_at,
             new.result_policy,new.results_release_at,new.manual_results_released) then
    return new;
  end if;
  perform private.notify_assessment_test_schedule(new.id,null);
  perform private.notify_assessment_results_release(new.id);
  return new;
end;
$$;


-- Service-role-only delivery lease and completion RPCs. FCM tokens never leave this boundary.
create or replace function public.claim_mobile_push_deliveries(target_limit integer default 50)
returns table(
  outbox_id uuid,device_key uuid,fcm_token text,notification_id uuid,
  title text,body text,action_url text,kind text
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.mobile_push_outbox o
     set status='skipped',last_error='Device inactive or notification expired.',locked_until=null
    from public.mobile_push_devices d,public.in_app_notifications n
   where o.device_key=d.device_key and o.notification_id=n.id
     and o.status in ('pending','processing')
     and (not d.is_active or (n.expires_at is not null and n.expires_at<=now()));

  return query
  with picked as (
    select o.id
    from public.mobile_push_outbox o
    join public.mobile_push_devices d on d.device_key=o.device_key and d.is_active
    join public.in_app_notifications n on n.id=o.notification_id
    where o.available_at<=now()
      and o.attempts<6
      and (o.status='pending' or (o.status='processing' and o.locked_until<now()))
      and n.available_at<=now()
      and (n.expires_at is null or n.expires_at>now())
      and n.push_priority=true
    order by o.available_at,o.created_at
    limit greatest(1,least(coalesce(target_limit,50),100))
    for update of o skip locked
  ), claimed as (
    update public.mobile_push_outbox o
       set status='processing',attempts=o.attempts+1,
           locked_until=now()+interval '3 minutes'
      from picked p
     where o.id=p.id
    returning o.id,o.device_key,o.notification_id
  )
  select c.id,d.device_key,d.fcm_token,n.id,n.title,n.body,
         coalesce(n.action_url,'/notifications'),n.kind
  from claimed c
  join public.mobile_push_devices d on d.device_key=c.device_key
  join public.in_app_notifications n on n.id=c.notification_id;
end;
$$;

revoke all on function public.claim_mobile_push_deliveries(integer) from public,anon,authenticated;
grant execute on function public.claim_mobile_push_deliveries(integer) to service_role;

create or replace function public.finish_mobile_push_delivery(
  target_outbox uuid,
  target_success boolean,
  target_message_id text default null,
  target_error text default null,
  target_terminal boolean default false
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare current_attempts integer;
declare current_device uuid;
begin
  select attempts,device_key into current_attempts,current_device
  from public.mobile_push_outbox where id=target_outbox for update;
  if not found then return; end if;

  if target_success then
    update public.mobile_push_outbox
       set status='sent',provider_message_id=left(target_message_id,500),
           sent_at=now(),locked_until=null,last_error=null
     where id=target_outbox;
  elsif target_terminal or current_attempts>=6 then
    update public.mobile_push_outbox
       set status=case when target_terminal then 'skipped' else 'failed' end,
           last_error=left(coalesce(target_error,'Push delivery failed.'),1000),
           locked_until=null
     where id=target_outbox;
    if target_terminal then
      update public.mobile_push_devices set is_active=false,updated_at=now()
       where device_key=current_device;
    end if;
  else
    update public.mobile_push_outbox
       set status='pending',
           available_at=now()+make_interval(secs=>least(3600,15*power(2,greatest(0,current_attempts-1))::integer)),
           last_error=left(coalesce(target_error,'Push delivery failed.'),1000),
           locked_until=null
     where id=target_outbox;
  end if;
end;
$$;

revoke all on function public.finish_mobile_push_delivery(uuid,boolean,text,text,boolean)
  from public,anon,authenticated;
grant execute on function public.finish_mobile_push_delivery(uuid,boolean,text,text,boolean)
  to service_role;

-- Install the minute worker only after its shared token has been added to Supabase Vault.
create or replace function public.enable_mobile_push_dispatch()
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare dispatch_token text;
begin
  if not private.is_active_user()
     or not private.has_role('owner'::public.app_role) then
    raise exception 'An active owner is required';
  end if;
  select decrypted_secret into dispatch_token
    from vault.decrypted_secrets where name='mobile_push_dispatch_token';
  if coalesce(length(dispatch_token),0)<32 then
    raise exception 'Add mobile_push_dispatch_token to Supabase Vault before enabling the push worker';
  end if;
  if not exists(select 1 from cron.job where jobname='statistics-lover-mobile-push-dispatch') then
    perform cron.schedule(
      'statistics-lover-mobile-push-dispatch','* * * * *',
      $job$
        select net.http_post(
          url := 'https://wjsudutyvsssfhrdqvbr.supabase.co/functions/v1/mobile-push-dispatch',
          headers := jsonb_build_object(
            'Content-Type','application/json',
            'x-mobile-push-token',(select decrypted_secret from vault.decrypted_secrets where name='mobile_push_dispatch_token')
          ),
          body := jsonb_build_object('source','scheduled-worker')
        );
      $job$
    );
  end if;
  return true;
end;
$$;

revoke all on function public.enable_mobile_push_dispatch() from public,anon,authenticated;
grant execute on function public.enable_mobile_push_dispatch() to authenticated;

commit;
