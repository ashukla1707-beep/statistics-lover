-- Re-enable a push notification after it has been disabled/skipped.
-- A previously skipped or failed outbox row must not block a valid re-queue.

CREATE OR REPLACE FUNCTION private.enqueue_mobile_push_for_notification()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
  on conflict(notification_id,device_key) do update
    set available_at=excluded.available_at,
        status='pending',
        attempts=0,
        locked_until=null,
        provider_message_id=null,
        last_error=null,
        sent_at=null
    where public.mobile_push_outbox.available_at is distinct from excluded.available_at
       or public.mobile_push_outbox.status in ('skipped','failed');

  return new;
exception when others then
  raise log 'mobile push enqueue failed for notification %: %',new.id,sqlerrm;
  return new;
end;
$function$;
