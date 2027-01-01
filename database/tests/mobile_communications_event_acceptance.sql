-- Announcement and live-class notification event acceptance.
-- Uses the authenticated test device's active enrollment, then rolls back all rows.
-- This does not send FCM requests because the generated outbox rows remain uncommitted.

BEGIN;

DO $$
DECLARE
  v_user uuid;
  v_batch uuid;
  v_module uuid;
  v_announcement uuid;
  v_normal_announcement uuid;
  v_payload jsonb;
  v_note uuid;
  v_notification_time timestamptz;
  v_queue_time timestamptz;
  v_queue_status text;
  v_lecture uuid;
  v_session uuid;
  v_reminder uuid;
  v_cancel_lecture uuid;
  v_cancel_session uuid;
  v_cancel_reminder uuid;
BEGIN
  IF (SELECT count(*) FROM public.mobile_push_devices WHERE is_active AND platform='android') <> 1 THEN
    RAISE EXCEPTION 'Expected exactly one active Android test device';
  END IF;

  SELECT d.user_id,e.batch_id,m.id
    INTO v_user,v_batch,v_module
  FROM public.mobile_push_devices d
  JOIN public.user_roles ur ON ur.user_id=d.user_id AND ur.role='student'::public.app_role
  JOIN public.profiles p ON p.id=d.user_id AND p.account_status='active'::public.account_status
  JOIN public.enrollments e ON e.student_id=d.user_id AND e.status='active'::public.enrollment_status
  JOIN public.subjects s ON s.batch_id=e.batch_id
  JOIN public.modules m ON m.subject_id=s.id
  WHERE d.is_active AND d.platform='android'
    AND (e.access_starts_at IS NULL OR e.access_starts_at<=now())
    AND (e.access_ends_at IS NULL OR e.access_ends_at>now())
  ORDER BY e.enrolled_at DESC
  LIMIT 1;

  IF v_user IS NULL OR v_batch IS NULL OR v_module IS NULL THEN
    RAISE EXCEPTION 'No active enrolled test device/module found';
  END IF;

  PERFORM set_config('request.jwt.claim.sub',v_user::text,true);
  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('sub',v_user::text,'role','authenticated','aud','authenticated')::text,true);

  -- New important announcement creates an in-app row and a pending push job.
  v_payload:=public.save_announcement_with_notifications(
    NULL::uuid,'batch'::public.announcement_scope,v_batch,NULL::uuid,
    'Announcement event acceptance probe','Rollback-only important announcement.',
    'published'::public.announcement_status,now()+interval '60 minutes',
    now()+interval '3 hours',true
  );
  v_announcement:=(v_payload->>'announcement_id')::uuid;

  SELECT id INTO v_note
  FROM public.in_app_notifications
  WHERE user_id=v_user AND source_type='announcement' AND source_id=v_announcement;
  IF v_note IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.mobile_push_outbox WHERE notification_id=v_note AND status='pending'
  ) THEN RAISE EXCEPTION 'Important announcement did not enqueue a push'; END IF;

  -- Editing a future publish time must update the existing outbox delivery time.
  PERFORM public.save_announcement_with_notifications(
    v_announcement,'batch'::public.announcement_scope,v_batch,NULL::uuid,
    'Announcement event acceptance probe','Updated scheduled announcement body.',
    'published'::public.announcement_status,now()+interval '30 minutes',
    now()+interval '3 hours',true
  );
  SELECT available_at INTO v_notification_time FROM public.in_app_notifications WHERE id=v_note;
  SELECT available_at INTO v_queue_time FROM public.mobile_push_outbox WHERE notification_id=v_note;
  IF v_notification_time IS DISTINCT FROM v_queue_time THEN
    RAISE EXCEPTION 'Announcement reschedule did not update push outbox timing';
  END IF;

  -- Disabling then re-enabling important push must requeue the skipped job.
  PERFORM public.save_announcement_with_notifications(
    v_announcement,'batch'::public.announcement_scope,v_batch,NULL::uuid,
    'Announcement event acceptance probe','Push temporarily disabled.',
    'published'::public.announcement_status,now()+interval '30 minutes',
    now()+interval '3 hours',false
  );
  PERFORM public.save_announcement_with_notifications(
    v_announcement,'batch'::public.announcement_scope,v_batch,NULL::uuid,
    'Announcement event acceptance probe','Push re-enabled.',
    'published'::public.announcement_status,now()+interval '30 minutes',
    now()+interval '3 hours',true
  );
  SELECT status INTO v_queue_status FROM public.mobile_push_outbox WHERE notification_id=v_note;
  IF v_queue_status<>'pending' THEN
    RAISE EXCEPTION 'Re-enabled announcement push was not requeued';
  END IF;

  -- Ordinary announcements remain in-app only.
  v_payload:=public.save_announcement_with_notifications(
    NULL::uuid,'batch'::public.announcement_scope,v_batch,NULL::uuid,
    'Announcement in-app-only acceptance probe','Ordinary announcement.',
    'published'::public.announcement_status,now(),now()+interval '2 hours',false
  );
  v_normal_announcement:=(v_payload->>'announcement_id')::uuid;
  IF NOT EXISTS (
    SELECT 1 FROM public.in_app_notifications n
    WHERE n.user_id=v_user AND n.source_type='announcement'
      AND n.source_id=v_normal_announcement AND NOT n.push_priority
  ) OR EXISTS (
    SELECT 1 FROM public.mobile_push_outbox o
    JOIN public.in_app_notifications n ON n.id=o.notification_id
    WHERE n.source_type='announcement' AND n.source_id=v_normal_announcement
  ) THEN RAISE EXCEPTION 'Ordinary announcement incorrectly queued mobile push'; END IF;

  -- Live class schedules the class notice and 15-minute reminder.
  INSERT INTO public.lectures(module_id,slug,title,status,delivery_mode,scheduled_at,duration_minutes)
  VALUES(v_module,'mobile-communications-live-'||replace(gen_random_uuid()::text,'-',''),
    'Live class event acceptance probe','published'::public.lecture_status,
    'live'::public.lecture_delivery_mode,now()+interval '45 minutes',90)
  RETURNING id INTO v_lecture;

  SELECT id INTO v_session FROM public.live_classroom_sessions WHERE lecture_id=v_lecture;
  SELECT id INTO v_reminder FROM public.in_app_notifications
  WHERE user_id=v_user AND source_type='live_classroom_reminder_15m' AND source_id=v_session;

  IF v_session IS NULL OR v_reminder IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.in_app_notifications n
    JOIN public.mobile_push_outbox o ON o.notification_id=n.id
    WHERE n.user_id=v_user AND n.source_type='live_classroom_scheduled'
      AND n.source_id=v_session AND o.status='pending'
  ) OR NOT EXISTS (
    SELECT 1 FROM public.mobile_push_outbox WHERE notification_id=v_reminder AND status='pending'
  ) THEN RAISE EXCEPTION 'Live class schedule or 15-minute reminder missing'; END IF;

  -- Reschedule from 45 to 20 minutes ahead; both rows must move to the new due time.
  UPDATE public.live_classroom_sessions
  SET scheduled_at=now()+interval '20 minutes',
      join_opens_at=now()+interval '5 minutes',
      ends_at=now()+interval '110 minutes'
  WHERE id=v_session;

  SELECT available_at INTO v_notification_time FROM public.in_app_notifications WHERE id=v_reminder;
  SELECT available_at INTO v_queue_time FROM public.mobile_push_outbox WHERE notification_id=v_reminder;
  IF v_notification_time IS DISTINCT FROM v_queue_time
     OR v_notification_time>now()+interval '6 minutes' THEN
    RAISE EXCEPTION 'Live-class reminder was not rescheduled in the outbox';
  END IF;

  UPDATE public.live_classroom_sessions SET started_at=now(),status='open' WHERE id=v_session;
  IF NOT EXISTS (
    SELECT 1 FROM public.in_app_notifications n
    JOIN public.mobile_push_outbox o ON o.notification_id=n.id
    WHERE n.user_id=v_user AND n.source_type='live_classroom_started'
      AND n.source_id=v_session AND o.status='pending'
  ) THEN RAISE EXCEPTION 'Live-class started update did not enqueue'; END IF;

  -- Cancellation suppresses the old reminder and sends a cancellation update.
  INSERT INTO public.lectures(module_id,slug,title,status,delivery_mode,scheduled_at,duration_minutes)
  VALUES(v_module,'mobile-communications-cancel-'||replace(gen_random_uuid()::text,'-',''),
    'Live class cancellation acceptance probe','published'::public.lecture_status,
    'live'::public.lecture_delivery_mode,now()+interval '50 minutes',90)
  RETURNING id INTO v_cancel_lecture;

  SELECT id INTO v_cancel_session FROM public.live_classroom_sessions WHERE lecture_id=v_cancel_lecture;
  SELECT id INTO v_cancel_reminder FROM public.in_app_notifications
  WHERE user_id=v_user AND source_type='live_classroom_reminder_15m' AND source_id=v_cancel_session;

  UPDATE public.live_classroom_sessions SET status='cancelled' WHERE id=v_cancel_session;
  IF NOT EXISTS (
    SELECT 1 FROM public.in_app_notifications n
    JOIN public.mobile_push_outbox o ON o.notification_id=n.id
    WHERE n.user_id=v_user AND n.source_type='live_classroom_cancelled'
      AND n.source_id=v_cancel_session AND o.status='pending'
  ) OR NOT EXISTS (
    SELECT 1 FROM public.in_app_notifications n
    JOIN public.mobile_push_outbox o ON o.notification_id=n.id
    WHERE n.id=v_cancel_reminder AND NOT n.push_priority AND o.status='skipped'
  ) THEN RAISE EXCEPTION 'Live-class cancellation did not notify and suppress old reminder'; END IF;

  -- Reinstating a cancelled class creates a fresh reminder at the new schedule time.
  UPDATE public.live_classroom_sessions
  SET status='scheduled',
      scheduled_at=now()+interval '25 minutes',
      join_opens_at=now()+interval '10 minutes',
      ends_at=now()+interval '115 minutes'
  WHERE id=v_cancel_session;

  SELECT status INTO v_queue_status FROM public.mobile_push_outbox WHERE notification_id=v_cancel_reminder;
  SELECT available_at INTO v_notification_time FROM public.in_app_notifications WHERE id=v_cancel_reminder;
  SELECT available_at INTO v_queue_time FROM public.mobile_push_outbox WHERE notification_id=v_cancel_reminder;
  IF v_queue_status<>'pending' OR v_notification_time IS DISTINCT FROM v_queue_time THEN
    RAISE EXCEPTION 'Reinstated live class did not requeue its reminder correctly';
  END IF;
END;
$$;

ROLLBACK;
SELECT 'PASS: new announcements and live-class schedule/reminder/update paths.' AS result;
