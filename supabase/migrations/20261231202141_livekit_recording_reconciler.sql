create extension if not exists pg_net with schema extensions;

create or replace function public.validate_livekit_recording_reconciler_token(target_token_hash text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select coalesce(
    length(target_token_hash) = 64
    and exists (
      select 1
      from vault.decrypted_secrets
      where name = 'livekit_recording_reconciler_token'
        and encode(extensions.digest(decrypted_secret, 'sha256'), 'hex') = lower(target_token_hash)
    ),
    false
  );
$function$;

revoke all on function public.validate_livekit_recording_reconciler_token(text) from public;
revoke all on function public.validate_livekit_recording_reconciler_token(text) from anon, authenticated;
grant execute on function public.validate_livekit_recording_reconciler_token(text) to service_role;

do $block$
begin
  if not exists (
    select 1 from vault.secrets where name = 'livekit_recording_reconciler_token'
  ) then
    perform vault.create_secret(
      encode(extensions.gen_random_bytes(32), 'hex'),
      'livekit_recording_reconciler_token',
      'Private authentication token for the scheduled Development LiveKit recording reconciler.'
    );
  end if;
end;
$block$;

select cron.unschedule(jobid)
from cron.job
where jobname = 'statistics-lover-livekit-recording-reconciler';

select cron.schedule(
  'statistics-lover-livekit-recording-reconciler',
  '* * * * *',
  $job$
    select net.http_post(
      url := 'https://wjsudutyvsssfhrdqvbr.supabase.co/functions/v1/livekit-recording-reconciler',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || (
          select decrypted_secret
          from vault.decrypted_secrets
          where name = 'livekit_recording_reconciler_token'
        )
      ),
      body := jsonb_build_object('source', 'scheduled-reconciler')
    );
  $job$
);