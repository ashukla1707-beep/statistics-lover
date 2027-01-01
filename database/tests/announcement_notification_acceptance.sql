-- In-app-only announcement acceptance and security checks.
-- Run after the repair migration; this script always rolls back.

begin;

do $$
declare
  dispatcher_definition text;
  save_definition text;
  save_rpc regprocedure;
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema='public' and table_name='profiles' and column_name='account_status'
  ) then
    raise exception 'profiles.account_status is missing';
  end if;

  dispatcher_definition := pg_get_functiondef(
    'private.dispatch_announcement_notifications(uuid)'::regprocedure
  );
  if position('p.account_status' in dispatcher_definition)=0
     or position('p.status' in dispatcher_definition)>0 then
    raise exception 'In-app dispatcher must use profiles.account_status';
  end if;

  if has_function_privilege('authenticated','private.dispatch_announcement_notifications(uuid)'::regprocedure,'EXECUTE')
     or has_function_privilege('anon','private.dispatch_announcement_notifications(uuid)'::regprocedure,'EXECUTE') then
    raise exception 'Client roles must not directly execute the private in-app dispatcher';
  end if;

  if to_regprocedure('private.dispatch_announcement_external(uuid)') is not null then
    raise exception 'External dispatcher must remain deferred';
  end if;
  if to_regprocedure('public.set_announcement_delivery_channels(uuid,boolean,boolean)') is not null then
    raise exception 'External channel settings RPC must remain deferred';
  end if;

  save_rpc := to_regprocedure(
    'public.save_announcement_with_notifications(uuid,public.announcement_scope,uuid,uuid,text,text,public.announcement_status,timestamp with time zone,timestamp with time zone)'
  );
  if save_rpc is null then raise exception 'In-app announcement save RPC is missing'; end if;
  if not has_function_privilege('authenticated',save_rpc,'EXECUTE')
     or has_function_privilege('anon',save_rpc,'EXECUTE') then
    raise exception 'Announcement save RPC permissions are not restricted to authenticated users';
  end if;
  if not (select prosecdef from pg_proc where oid=save_rpc) then
    raise exception 'Announcement save RPC must use the guarded SECURITY DEFINER operation';
  end if;

  save_definition := pg_get_functiondef(save_rpc);
  if position('private.dispatch_announcement_notifications' in save_definition)=0 then
    raise exception 'Announcement save RPC must create in-app notifications';
  end if;
  if position('notification_outbox' in save_definition)>0
     or position('dispatch_announcement_external' in save_definition)>0 then
    raise exception 'Announcement save RPC must not enqueue external delivery';
  end if;
  if position('email_requested = false' in save_definition)=0
     or position('whatsapp_requested = false' in save_definition)=0 then
    raise exception 'External channel flags must remain disabled';
  end if;

  if exists(select 1 from cron.job where jobname='statistics-lover-notification-dispatch') then
    raise exception 'External worker cron must not be installed in the in-app-only phase';
  end if;
  if exists(select 1 from public.notification_outbox where status in ('pending'::public.notification_delivery_status,'failed'::public.notification_delivery_status)) then
    raise exception 'Legacy external pending jobs must be skipped before this phase is enabled';
  end if;
end;
$$;

rollback;
select 'PASS: in-app-only notification security and channel isolation checks' as result;
