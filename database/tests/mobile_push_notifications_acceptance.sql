-- Mobile push notification schema/security acceptance.
-- Run after 20270101132252_mobile_push_notifications.sql. All checks are read-only and rolled back.

begin;

do $$
declare
  push_trigger_count integer;
  required_functions text[];
  fn_name text;
  live_session_notify_definition text;
  enqueue_definition text;
begin
  if not exists(select 1 from information_schema.columns where table_schema='public' and table_name='in_app_notifications' and column_name='push_priority') then
    raise exception 'in_app_notifications.push_priority is missing';
  end if;
  if not exists(select 1 from information_schema.columns where table_schema='public' and table_name='announcements' and column_name='mobile_push_enabled') then
    raise exception 'announcements.mobile_push_enabled is missing';
  end if;
  if to_regclass('public.mobile_push_devices') is null or to_regclass('public.mobile_push_outbox') is null then
    raise exception 'Mobile push device/outbox tables are missing';
  end if;
  if not (select relrowsecurity from pg_class where oid='public.mobile_push_devices'::regclass)
     or not (select relrowsecurity from pg_class where oid='public.mobile_push_outbox'::regclass) then
    raise exception 'Mobile push tables must have RLS enabled';
  end if;
  if has_table_privilege('anon','public.mobile_push_devices','SELECT')
     or has_table_privilege('authenticated','public.mobile_push_devices','SELECT')
     or has_table_privilege('anon','public.mobile_push_outbox','SELECT')
     or has_table_privilege('authenticated','public.mobile_push_outbox','SELECT') then
    raise exception 'Client roles must not read device tokens or push queue rows';
  end if;

  if not has_function_privilege('authenticated','public.register_mobile_push_device(uuid,text,text)','EXECUTE')
     or has_function_privilege('anon','public.register_mobile_push_device(uuid,text,text)','EXECUTE') then
    raise exception 'Device registration RPC permissions are incorrect';
  end if;
  if not has_function_privilege('authenticated','public.deactivate_mobile_push_device(uuid)','EXECUTE')
     or has_function_privilege('anon','public.deactivate_mobile_push_device(uuid)','EXECUTE') then
    raise exception 'Device deactivation RPC permissions are incorrect';
  end if;
  if not has_function_privilege('service_role','public.claim_mobile_push_deliveries(integer)','EXECUTE')
     or has_function_privilege('authenticated','public.claim_mobile_push_deliveries(integer)','EXECUTE')
     or has_function_privilege('anon','public.claim_mobile_push_deliveries(integer)','EXECUTE') then
    raise exception 'Push claim RPC must be service-role only';
  end if;
  if not has_function_privilege('service_role','public.finish_mobile_push_delivery(uuid,boolean,text,text,boolean)','EXECUTE')
     or has_function_privilege('authenticated','public.finish_mobile_push_delivery(uuid,boolean,text,text,boolean)','EXECUTE')
     or has_function_privilege('anon','public.finish_mobile_push_delivery(uuid,boolean,text,text,boolean)','EXECUTE') then
    raise exception 'Push completion RPC must be service-role only';
  end if;

  foreach fn_name in array array[
    'in_app_notifications_enqueue_mobile_push',
    'learning_resources_notify_students',
    'assignments_notify_students',
    'assessment_test_schedules_notify_students',
    'assessment_test_schedule_enrollments_notify_student',
    'live_classroom_sessions_notify_students',
    'live_classroom_recordings_notify_students',
    'commerce_orders_notify_payment_success',
    'lectures_notify_students',
    'assignment_submissions_notify_grade',
    'assessment_attempts_notify_student_result'
  ] loop
    if not exists(select 1 from pg_trigger where tgname=fn_name and not tgisinternal) then
      raise exception 'Required notification trigger % is missing',fn_name;
    end if;
  end loop;

  if to_regprocedure('public.save_announcement_with_notifications(uuid,public.announcement_scope,uuid,uuid,text,text,public.announcement_status,timestamp with time zone,timestamp with time zone,boolean)') is null then
    raise exception 'Announcement push-priority RPC overload is missing';
  end if;
  if not has_function_privilege(
    'authenticated',
    'public.save_announcement_with_notifications(uuid,public.announcement_scope,uuid,uuid,text,text,public.announcement_status,timestamp with time zone,timestamp with time zone,boolean)',
    'EXECUTE'
  ) then raise exception 'Authenticated staff cannot save push-priority announcements'; end if;

  enqueue_definition := pg_get_functiondef('private.enqueue_mobile_push_for_notification()'::regprocedure);
  if position('do update' in lower(enqueue_definition))=0
     or position('available_at=excluded.available_at' in lower(enqueue_definition))=0
     or position('available_at is distinct from excluded.available_at' in lower(enqueue_definition))=0
     or position('attempts=0' in lower(enqueue_definition))=0
     or position('status=''pending''' in lower(enqueue_definition))=0
     or position('status in (''skipped'',''failed'')' in lower(enqueue_definition))=0 then
    raise exception 'Push outbox must follow a rescheduled notification availability time and reset delivery state';
  end if;

  live_session_notify_definition := pg_get_functiondef('private.notify_live_classroom_session()'::regprocedure);
  if position('available_at=least(available_at' in live_session_notify_definition)=0
     or position('expires_at=now()' in live_session_notify_definition)=0 then
    raise exception 'Live-class cancellation must move reminder availability before expiring it';
  end if;

  if exists(select 1 from cron.job where jobname='statistics-lover-mobile-push-dispatch')
     and not exists(select 1 from vault.decrypted_secrets where name='mobile_push_dispatch_token') then
    raise exception 'Push worker cron exists without its Vault dispatch token';
  end if;
end;
$$;

rollback;
select 'PASS: mobile push schema, RLS, role permissions, event triggers and announcement priority RPC.' as result;
