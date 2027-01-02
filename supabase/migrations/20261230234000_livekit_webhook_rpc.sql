create or replace function public.apply_livekit_webhook_event(
  target_event_id text,
  target_event_name text,
  target_room_name text,
  target_identity text,
  target_participant_sid text,
  target_occurred_at timestamptz
)
returns void
language sql
security definer
set search_path = ''
as $$
  select private.apply_livekit_webhook_event(
    target_event_id,
    target_event_name,
    target_room_name,
    target_identity,
    target_participant_sid,
    target_occurred_at
  );
$$;

revoke all on function public.apply_livekit_webhook_event(text,text,text,text,text,timestamptz) from public, anon, authenticated;
grant execute on function public.apply_livekit_webhook_event(text,text,text,text,text,timestamptz) to service_role;
