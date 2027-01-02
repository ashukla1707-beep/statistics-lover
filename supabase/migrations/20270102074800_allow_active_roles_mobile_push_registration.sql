-- Allow every active Statistics Lover role to register its own Android push device.
-- The client-side registration component is available to authenticated accounts;
-- restricting this RPC to students silently blocked owners/admins.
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
       where ur.user_id = auth.uid()
     ) then
    raise exception 'An active Statistics Lover account is required';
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
