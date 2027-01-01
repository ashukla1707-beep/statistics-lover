-- Announcement/notification repair: catalog and security acceptance checks.
-- Safe to run on a database where the repair migration has been applied.
begin;

do $$
declare
  dispatcher_definition text;
  external_dispatcher_definition text;
  claim_definition text;
  save_definition text;
  save_rpc regprocedure;
begin
  if not exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'profiles'
      and column_name = 'account_status'
  ) then
    raise exception 'profiles.account_status is missing';
  end if;

  if exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'profiles'
      and column_name = 'status'
  ) then
    raise exception 'Unexpected profiles.status column; review the dispatch query';
  end if;

  dispatcher_definition := pg_get_functiondef(
    'private.dispatch_announcement_notifications(uuid)'::regprocedure
  );
  if position('p.account_status' in dispatcher_definition) = 0 then
    raise exception 'In-app dispatcher does not use profiles.account_status';
  end if;
  if position('p.status' in dispatcher_definition) > 0 then
    raise exception 'In-app dispatcher still references the invalid profiles.status column';
  end if;

  if has_function_privilege(
    'authenticated',
    'private.dispatch_announcement_notifications(uuid)'::regprocedure,
    'EXECUTE'
  ) then
    raise exception 'Authenticated users must not execute the private in-app dispatcher directly';
  end if;

  if has_function_privilege(
    'authenticated',
    'private.dispatch_announcement_external(uuid)'::regprocedure,
    'EXECUTE'
  ) or has_function_privilege(
    'anon',
    'private.dispatch_announcement_external(uuid)'::regprocedure,
    'EXECUTE'
  ) then
    raise exception 'Client roles must not execute the private external dispatcher directly';
  end if;

  if has_function_privilege(
    'anon',
    'private.dispatch_announcement_notifications(uuid)'::regprocedure,
    'EXECUTE'
  ) then
    raise exception 'Anonymous users must not execute the private in-app dispatcher directly';
  end if;

  external_dispatcher_definition := pg_get_functiondef(
    'private.dispatch_announcement_external(uuid)'::regprocedure
  );
  if position('p.account_status' in external_dispatcher_definition) = 0
     or position('p.status' in external_dispatcher_definition) > 0 then
    raise exception 'External dispatcher does not use profiles.account_status';
  end if;

  claim_definition := pg_get_functiondef(
    'public.claim_notification_outbox(integer)'::regprocedure
  );
  if position('p.account_status' in claim_definition) = 0
     or position('public.enrollments' in claim_definition) = 0
     or position('public.user_roles' in claim_definition) = 0 then
    raise exception 'Outbox claim does not revalidate active student audience membership';
  end if;

  save_rpc := to_regprocedure(
    'public.save_announcement_with_channels(uuid,public.announcement_scope,uuid,uuid,text,text,public.announcement_status,timestamp with time zone,timestamp with time zone,boolean,boolean)'
  );
  if save_rpc is null then
    raise exception 'Atomic announcement save RPC is missing';
  end if;
  if not has_function_privilege('authenticated', save_rpc, 'EXECUTE') then
    raise exception 'Authenticated users cannot execute the guarded announcement save RPC';
  end if;
  if has_function_privilege('anon', save_rpc, 'EXECUTE') then
    raise exception 'Anonymous users must not execute the announcement save RPC';
  end if;
  if not (select prosecdef from pg_proc where oid = save_rpc) then
    raise exception 'Atomic announcement save RPC must own the guarded privileged operation';
  end if;

  save_definition := pg_get_functiondef(save_rpc);
  if position('private.dispatch_announcement_notifications' in save_definition) = 0
     or position('private.dispatch_announcement_external' in save_definition) = 0 then
    raise exception 'Announcement save RPC must dispatch both primary in-app and optional external channels';
  end if;
  if position('external_queue_unavailable' in save_definition) = 0
     or position('exception when others' in save_definition) = 0 then
    raise exception 'External queue failures must be isolated from primary in-app delivery';
  end if;
  if position('in_app_count := private.dispatch_announcement_notifications' in save_definition)
     > position('external_count := private.dispatch_announcement_external' in save_definition) then
    raise exception 'Primary in-app dispatch must run before optional external queueing';
  end if;

  if not has_function_privilege(
    'service_role',
    'public.claim_notification_outbox(integer)'::regprocedure,
    'EXECUTE'
  ) then
    raise exception 'Service role cannot claim outbox rows';
  end if;
  if has_function_privilege(
    'authenticated',
    'public.claim_notification_outbox(integer)'::regprocedure,
    'EXECUTE'
  ) then
    raise exception 'Authenticated users must not claim outbox rows';
  end if;

  if not exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'notification_outbox'
      and column_name = 'locked_at'
  ) then
    raise exception 'Outbox worker lease column is missing';
  end if;

  if has_function_privilege(
    'authenticated',
    'private.invoke_notification_dispatch()'::regprocedure,
    'EXECUTE'
  ) then
    raise exception 'Authenticated users must not invoke the scheduled dispatcher directly';
  end if;

  if not exists (
    select 1
    from cron.job
    where jobname = 'statistics-lover-notification-dispatch'
      and active
      and schedule = '* * * * *'
  ) then
    raise exception 'Scheduled notification dispatch cron job is missing, inactive, or not running every minute';
  end if;
end;
$$;

rollback;
select 'PASS: announcement/notification security and scheduler catalog checks' as result;
