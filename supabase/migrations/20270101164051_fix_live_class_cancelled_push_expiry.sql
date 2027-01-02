-- Keep live-class cancellation reminders valid while suppressing scheduled push.
-- The reminder's original available_at is in the future. Expiring it at now()
-- without moving available_at first violates in_app_notifications_window_order.

CREATE OR REPLACE FUNCTION private.notify_live_classroom_session()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  lecture_row record;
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
       set available_at=least(available_at,now()-interval '1 second'),
           expires_at=now(),
           push_priority=false
     where source_id=new.id and source_type='live_classroom_reminder_15m';
    update public.mobile_push_outbox o
       set status='skipped',last_error='Live class was cancelled.'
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
$function$;
