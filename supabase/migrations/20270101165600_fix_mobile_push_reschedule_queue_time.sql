-- Keep an existing FCM outbox delivery aligned when its notification is rescheduled.
-- This is important for live-class 15-minute reminders and future-dated announcements.
-- A changed availability time represents a new delivery window, so retry state is reset.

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
    where public.mobile_push_outbox.available_at is distinct from excluded.available_at;

  return new;
exception when others then
  -- A push queue problem must never roll back the in-app notification.
  raise log 'mobile push enqueue failed for notification %: %',new.id,sqlerrm;
  return new;
end;
$function$;
