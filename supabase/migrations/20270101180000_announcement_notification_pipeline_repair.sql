-- Repair announcement publishing, private dispatch authorization, and scheduled outbox delivery.
-- Apply only after this branch is reviewed and merged into the active development branch.

begin;

create extension if not exists pg_cron;
create extension if not exists pg_net;
create extension if not exists supabase_vault;

alter table public.notification_outbox
  add column if not exists locked_at timestamptz;

-- Recover any legacy processing rows created before locked_at existed.
update public.notification_outbox
   set locked_at = coalesce(updated_at, created_at, now() - interval '15 minutes')
 where status = 'processing'::public.notification_delivery_status
   and locked_at is null;

create index if not exists notification_outbox_processing_locked_idx
  on public.notification_outbox(locked_at)
  where status = 'processing'::public.notification_delivery_status;

-- In-app recipient resolution. Subject announcements intentionally inherit the
-- selected batch's active enrollment audience: the current schema has no
-- student-to-subject enrollment relation; subject access is granted through
-- the batch enrollment model.
create or replace function private.dispatch_announcement_notifications(target_announcement uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  a public.announcements;
  recipient record;
  inserted_count integer := 0;
begin
  select * into a
  from public.announcements
  where id = target_announcement;

  if not found or a.status <> 'published'::public.announcement_status then
    return 0;
  end if;

  -- Reconcile earlier deliveries when an announcement's audience is edited.
  -- A recipient who is no longer active/eligible must not retain the old inbox item.
  delete from public.in_app_notifications n
   where n.source_type = 'announcement'
     and n.source_id = a.id
     and not exists (
       select 1
       from public.profiles p
       join public.user_roles ur
         on ur.user_id = p.id
        and ur.role = 'student'::public.app_role
       where p.id = n.user_id
         and p.account_status = 'active'::public.account_status
         and (
           a.scope = 'global'::public.announcement_scope
           or exists (
             select 1
             from public.enrollments e
             where e.student_id = p.id
               and e.batch_id = a.batch_id
               and e.status = 'active'::public.enrollment_status
               and (e.access_starts_at is null or e.access_starts_at <= coalesce(a.publish_at, now()))
               and (e.access_ends_at is null or e.access_ends_at > coalesce(a.publish_at, now()))
           )
         )
     );

  for recipient in
    select distinct p.id
    from public.profiles p
    join public.user_roles ur
      on ur.user_id = p.id
     and ur.role = 'student'::public.app_role
    where p.account_status = 'active'::public.account_status
      and (
        a.scope = 'global'::public.announcement_scope
        or exists (
          select 1
          from public.enrollments e
          where e.student_id = p.id
            and e.batch_id = a.batch_id
            and e.status = 'active'::public.enrollment_status
            and (e.access_starts_at is null or e.access_starts_at <= coalesce(a.publish_at, now()))
            and (e.access_ends_at is null or e.access_ends_at > coalesce(a.publish_at, now()))
        )
      )
  loop
    insert into public.in_app_notifications (
      user_id, kind, source_type, source_id, title, body,
      action_url, available_at, expires_at
    )
    values (
      recipient.id,
      'announcement',
      'announcement',
      a.id,
      a.title,
      a.body,
      case when a.batch_id is not null then '/learn/' || a.batch_id::text else '/dashboard' end,
      coalesce(a.publish_at, now()),
      a.expires_at
    )
    on conflict (user_id, source_type, source_id)
    do update set
      title = excluded.title,
      body = excluded.body,
      action_url = excluded.action_url,
      available_at = excluded.available_at,
      expires_at = excluded.expires_at;

    inserted_count := inserted_count + 1;
  end loop;

  return inserted_count;
end;
$$;

revoke all on function private.dispatch_announcement_notifications(uuid)
  from public, anon, authenticated, service_role;

-- External recipient resolution uses the same active-account and enrollment
-- window as in-app delivery, and rechecks current per-channel preferences.
create or replace function private.dispatch_announcement_external(target_announcement uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  a public.announcements;
  recipient record;
  queued_count integer := 0;
begin
  select * into a
  from public.announcements
  where id = target_announcement;

  if not found or a.status <> 'published'::public.announcement_status then
    return 0;
  end if;

  -- Disabling a channel cancels jobs which have not started. Do not interfere
  -- with a worker that has already claimed a row or with completed deliveries.
  -- Remove queued jobs from people who are no longer in the announcement audience.
  update public.notification_outbox o
     set status = 'skipped'::public.notification_delivery_status,
         locked_at = null,
         last_error = 'Recipient is no longer in the announcement audience.'
   where o.announcement_id = a.id
     and o.status in ('pending'::public.notification_delivery_status, 'failed'::public.notification_delivery_status)
     and not exists (
       select 1
       from public.profiles p
       join public.user_roles ur
         on ur.user_id = p.id
        and ur.role = 'student'::public.app_role
       where p.id = o.user_id
         and p.account_status = 'active'::public.account_status
         and (
           a.scope = 'global'::public.announcement_scope
           or exists (
             select 1
             from public.enrollments e
             where e.student_id = p.id
               and e.batch_id = a.batch_id
               and e.status = 'active'::public.enrollment_status
               and (e.access_starts_at is null or e.access_starts_at <= coalesce(a.publish_at, now()))
               and (e.access_ends_at is null or e.access_ends_at > coalesce(a.publish_at, now()))
           )
         )
     );

  if not a.email_requested then
    update public.notification_outbox
       set status = 'skipped'::public.notification_delivery_status,
           locked_at = null,
           last_error = 'Email delivery was disabled for this announcement.'
     where announcement_id = a.id
       and channel = 'email'::public.notification_channel
       and status in ('pending'::public.notification_delivery_status, 'failed'::public.notification_delivery_status);
  end if;

  if not a.whatsapp_requested then
    update public.notification_outbox
       set status = 'skipped'::public.notification_delivery_status,
           locked_at = null,
           last_error = 'WhatsApp delivery was disabled for this announcement.'
     where announcement_id = a.id
       and channel = 'whatsapp'::public.notification_channel
       and status in ('pending'::public.notification_delivery_status, 'failed'::public.notification_delivery_status);
  end if;

  for recipient in
    select distinct
      p.id,
      p.email,
      p.phone,
      coalesce(pref.email_enabled, true) as email_enabled,
      coalesce(pref.whatsapp_enabled, false) as whatsapp_enabled
    from public.profiles p
    join public.user_roles ur
      on ur.user_id = p.id
     and ur.role = 'student'::public.app_role
    left join public.notification_preferences pref
      on pref.user_id = p.id
    where p.account_status = 'active'::public.account_status
      and (
        a.scope = 'global'::public.announcement_scope
        or exists (
          select 1
          from public.enrollments e
          where e.student_id = p.id
            and e.batch_id = a.batch_id
            and e.status = 'active'::public.enrollment_status
            and (e.access_starts_at is null or e.access_starts_at <= coalesce(a.publish_at, now()))
            and (e.access_ends_at is null or e.access_ends_at > coalesce(a.publish_at, now()))
        )
      )
  loop
    if a.email_requested
       and recipient.email_enabled
       and nullif(trim(recipient.email), '') is not null then
      insert into public.notification_outbox (
        user_id, announcement_id, channel, destination, title, body, available_at
      )
      values (
        recipient.id,
        a.id,
        'email'::public.notification_channel,
        recipient.email,
        a.title,
        a.body,
        coalesce(a.publish_at, now())
      )
      on conflict (announcement_id, user_id, channel)
      do update set
        destination = excluded.destination,
        title = excluded.title,
        body = excluded.body,
        available_at = excluded.available_at,
        status = case
          when public.notification_outbox.status in (
            'sent'::public.notification_delivery_status,
            'processing'::public.notification_delivery_status
          ) then public.notification_outbox.status
          else 'pending'::public.notification_delivery_status
        end,
        last_error = case
          when public.notification_outbox.status in (
            'sent'::public.notification_delivery_status,
            'processing'::public.notification_delivery_status
          ) then public.notification_outbox.last_error
          else null
        end;
      queued_count := queued_count + 1;
    end if;

    if a.whatsapp_requested
       and recipient.whatsapp_enabled
       and nullif(trim(recipient.phone), '') is not null then
      insert into public.notification_outbox (
        user_id, announcement_id, channel, destination, title, body, available_at
      )
      values (
        recipient.id,
        a.id,
        'whatsapp'::public.notification_channel,
        recipient.phone,
        a.title,
        a.body,
        coalesce(a.publish_at, now())
      )
      on conflict (announcement_id, user_id, channel)
      do update set
        destination = excluded.destination,
        title = excluded.title,
        body = excluded.body,
        available_at = excluded.available_at,
        status = case
          when public.notification_outbox.status in (
            'sent'::public.notification_delivery_status,
            'processing'::public.notification_delivery_status
          ) then public.notification_outbox.status
          else 'pending'::public.notification_delivery_status
        end,
        last_error = case
          when public.notification_outbox.status in (
            'sent'::public.notification_delivery_status,
            'processing'::public.notification_delivery_status
          ) then public.notification_outbox.last_error
          else null
        end;
      queued_count := queued_count + 1;
    end if;
  end loop;

  return queued_count;
end;
$$;

revoke all on function private.dispatch_announcement_external(uuid)
  from public, anon, authenticated, service_role;

-- One authenticated call now saves the announcement and its channel settings,
-- then creates in-app notifications and outbox rows in the same transaction.
create or replace function public.save_announcement_with_channels(
  target_id uuid default null,
  target_scope public.announcement_scope default 'global',
  target_batch uuid default null,
  target_subject uuid default null,
  target_title text default null,
  target_body text default null,
  target_status public.announcement_status default 'draft',
  target_publish_at timestamptz default null,
  target_expires_at timestamptz default null,
  target_email boolean default false,
  target_whatsapp boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  existing public.announcements;
  result_id uuid;
  elevated_staff boolean;
  in_app_count integer := 0;
  external_count integer := 0;
  external_queue_unavailable boolean := false;
  normalized_batch uuid;
  normalized_subject uuid;
begin
  if auth.uid() is null or not private.is_active_user() then
    raise exception 'An active authenticated account is required';
  end if;

  if target_title is null or char_length(trim(target_title)) not between 2 and 180 then
    raise exception 'Announcement title must contain between 2 and 180 characters';
  end if;

  if target_body is null or char_length(trim(target_body)) not between 2 and 10000 then
    raise exception 'Announcement message must contain between 2 and 10000 characters';
  end if;

  normalized_batch := case
    when target_scope = 'global'::public.announcement_scope then null
    else target_batch
  end;
  normalized_subject := case
    when target_scope = 'subject'::public.announcement_scope then target_subject
    else null
  end;

  elevated_staff := private.has_any_role(
    array['content_manager', 'admin', 'owner']::public.app_role[]
  );

  if target_id is not null then
    select * into existing
    from public.announcements
    where id = target_id
    for update;

    if not found then
      raise exception 'Announcement not found';
    end if;
  end if;

  if not elevated_staff then
    if not private.has_teacher_announcement_access(target_scope, normalized_batch, normalized_subject) then
      raise exception 'Not authorized for the requested announcement scope';
    end if;

    if target_id is not null
       and not private.has_teacher_announcement_access(existing.scope, existing.batch_id, existing.subject_id) then
      raise exception 'Not authorized to edit this announcement';
    end if;
  end if;

  if target_id is null then
    insert into public.announcements (
      scope, batch_id, subject_id, title, body, status, publish_at, expires_at,
      email_requested, whatsapp_requested
    )
    values (
      target_scope, normalized_batch, normalized_subject, trim(target_title), trim(target_body),
      target_status, target_publish_at, target_expires_at, target_email, target_whatsapp
    )
    returning id into result_id;
  else
    update public.announcements
       set scope = target_scope,
           batch_id = normalized_batch,
           subject_id = normalized_subject,
           title = trim(target_title),
           body = trim(target_body),
           status = target_status,
           publish_at = target_publish_at,
           expires_at = target_expires_at,
           email_requested = target_email,
           whatsapp_requested = target_whatsapp
     where id = target_id
     returning id into result_id;
  end if;

  if target_status = 'published'::public.announcement_status then
    -- In-app delivery is the required primary channel. If creating external
    -- outbox rows fails, roll back only that sub-operation and still commit the
    -- announcement plus its in-app notifications.
    in_app_count := private.dispatch_announcement_notifications(result_id);

    if target_email or target_whatsapp then
      begin
        external_count := private.dispatch_announcement_external(result_id);
      exception when others then
        external_queue_unavailable := true;
        external_count := 0;
      end;
    end if;
  else
    -- A draft/archive transition must not leave future, not-yet-visible
    -- notifications or queued external messages waiting to be delivered.
    delete from public.in_app_notifications
     where source_type = 'announcement'
       and source_id = result_id
       and available_at > now();

    update public.notification_outbox
       set status = 'skipped'::public.notification_delivery_status,
           locked_at = null,
           last_error = 'Announcement is no longer published.'
     where announcement_id = result_id
       and status in ('pending'::public.notification_delivery_status, 'failed'::public.notification_delivery_status);
  end if;

  return jsonb_build_object(
    'announcement_id', result_id,
    'in_app_recipients', in_app_count,
    'external_queued', external_count,
    'external_queue_unavailable', external_queue_unavailable
  );
end;
$$;

revoke all on function public.save_announcement_with_channels(
  uuid, public.announcement_scope, uuid, uuid, text, text,
  public.announcement_status, timestamptz, timestamptz, boolean, boolean
) from public, anon;
grant execute on function public.save_announcement_with_channels(
  uuid, public.announcement_scope, uuid, uuid, text, text,
  public.announcement_status, timestamptz, timestamptz, boolean, boolean
) to authenticated;

-- Preserve the original RPC for any older client bundle still in circulation.
create or replace function public.save_announcement(
  target_id uuid default null,
  target_scope public.announcement_scope default 'global',
  target_batch uuid default null,
  target_subject uuid default null,
  target_title text default null,
  target_body text default null,
  target_status public.announcement_status default 'draft',
  target_publish_at timestamptz default null,
  target_expires_at timestamptz default null
)
returns uuid
language sql
security invoker
set search_path = ''
as $$
  select (public.save_announcement_with_channels(
    target_id, target_scope, target_batch, target_subject, target_title, target_body,
    target_status, target_publish_at, target_expires_at, false, false
  )->>'announcement_id')::uuid;
$$;

revoke all on function public.save_announcement(
  uuid, public.announcement_scope, uuid, uuid, text, text,
  public.announcement_status, timestamptz, timestamptz
) from public, anon;
grant execute on function public.save_announcement(
  uuid, public.announcement_scope, uuid, uuid, text, text,
  public.announcement_status, timestamptz, timestamptz
) to authenticated;

-- Preserve the channel-only RPC for older clients, but do not expose its
-- SECURITY DEFINER privileges without performing the same role/scope checks.
create or replace function public.set_announcement_delivery_channels(
  target_announcement uuid,
  target_email boolean default false,
  target_whatsapp boolean default false
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  a public.announcements;
begin
  if auth.uid() is null or not private.is_active_user() then
    raise exception 'An active authenticated account is required';
  end if;

  select * into a
  from public.announcements
  where id = target_announcement
  for update;

  if not found then
    raise exception 'Announcement not found';
  end if;

  if not (
    private.has_any_role(array['content_manager', 'admin', 'owner']::public.app_role[])
    or private.has_teacher_announcement_access(a.scope, a.batch_id, a.subject_id)
  ) then
    raise exception 'Not authorized';
  end if;

  update public.announcements
     set email_requested = target_email,
         whatsapp_requested = target_whatsapp
   where id = target_announcement;

  if a.status = 'published'::public.announcement_status then
    return private.dispatch_announcement_external(target_announcement);
  end if;

  return 0;
end;
$$;

revoke all on function public.set_announcement_delivery_channels(uuid, boolean, boolean) from public, anon;
grant execute on function public.set_announcement_delivery_channels(uuid, boolean, boolean) to authenticated;

-- The service-role worker rechecks current account state and delivery preferences,
-- refreshes changed destination details, backs off failures, and reclaims crashed jobs.
create or replace function public.claim_notification_outbox(batch_size integer default 50)
returns table(
  id uuid,
  user_id uuid,
  announcement_id uuid,
  channel public.notification_channel,
  destination text,
  title text,
  body text,
  attempts integer
)
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required';
  end if;

  update public.notification_outbox o
     set status = 'skipped'::public.notification_delivery_status,
         locked_at = null,
         last_error = 'Recipient is inactive, has opted out, or the announcement is no longer eligible.'
    from public.profiles p, public.announcements a
   where o.user_id = p.id
     and a.id = o.announcement_id
     and o.status in ('pending'::public.notification_delivery_status, 'failed'::public.notification_delivery_status)
     and o.available_at <= now()
     and (
       p.account_status <> 'active'::public.account_status
       or a.status <> 'published'::public.announcement_status
       or (a.expires_at is not null and a.expires_at <= now())
       or not exists (
         select 1
         from public.user_roles ur
         where ur.user_id = p.id
           and ur.role = 'student'::public.app_role
       )
       or (
         a.scope <> 'global'::public.announcement_scope
         and not exists (
           select 1
           from public.enrollments e
           where e.student_id = p.id
             and e.batch_id = a.batch_id
             and e.status = 'active'::public.enrollment_status
             and (e.access_starts_at is null or e.access_starts_at <= coalesce(a.publish_at, now()))
             and (e.access_ends_at is null or e.access_ends_at > coalesce(a.publish_at, now()))
         )
       )
       or (
         o.channel = 'email'::public.notification_channel
         and (
           not a.email_requested
           or not coalesce((select pref.email_enabled from public.notification_preferences pref where pref.user_id = p.id), true)
           or nullif(trim(p.email), '') is null
         )
       )
       or (
         o.channel = 'whatsapp'::public.notification_channel
         and (
           not a.whatsapp_requested
           or not coalesce((select pref.whatsapp_enabled from public.notification_preferences pref where pref.user_id = p.id), false)
           or nullif(trim(p.phone), '') is null
         )
       )
     );

  update public.notification_outbox o
     set destination = case
       when o.channel = 'email'::public.notification_channel then p.email
       else p.phone
     end
    from public.profiles p
   where o.user_id = p.id
     and o.status in ('pending'::public.notification_delivery_status, 'failed'::public.notification_delivery_status)
     and o.available_at <= now();

  update public.notification_outbox
     set status = 'failed'::public.notification_delivery_status,
         locked_at = null,
         last_error = 'Delivery worker timed out; the job was returned to the retry queue.',
         available_at = now() + make_interval(secs => least(3600, (60 * power(2::numeric, greatest(attempts - 1, 0)))::integer))
   where status = 'processing'::public.notification_delivery_status
     and locked_at < now() - interval '15 minutes'
     and attempts < 5;

  update public.notification_outbox
     set status = 'failed'::public.notification_delivery_status,
         locked_at = null,
         last_error = 'Delivery worker timed out after the final attempt.'
   where status = 'processing'::public.notification_delivery_status
     and locked_at < now() - interval '15 minutes'
     and attempts >= 5;

  return query
  with claimed as (
    select o.id
    from public.notification_outbox o
    where o.status in ('pending'::public.notification_delivery_status, 'failed'::public.notification_delivery_status)
      and o.available_at <= now()
      and o.attempts < 5
    order by o.available_at, o.created_at
    for update skip locked
    limit greatest(1, least(batch_size, 200))
  ),
  updated as (
    update public.notification_outbox o
       set status = 'processing'::public.notification_delivery_status,
           attempts = o.attempts + 1,
           locked_at = now(),
           last_error = null
      from claimed c
     where o.id = c.id
    returning o.*
  )
  select u.id, u.user_id, u.announcement_id, u.channel, u.destination, u.title, u.body, u.attempts
  from updated u;
end;
$$;

revoke all on function public.claim_notification_outbox(integer) from public, anon, authenticated;
grant execute on function public.claim_notification_outbox(integer) to service_role;

create or replace function public.complete_notification_outbox(
  target_id uuid,
  target_success boolean,
  target_provider_message_id text default null,
  target_error text default null
)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  current_attempt integer;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required';
  end if;

  update public.notification_outbox
     set status = case
           when target_success then 'sent'::public.notification_delivery_status
           else 'failed'::public.notification_delivery_status
         end,
         provider_message_id = case
           when target_success then target_provider_message_id
           else provider_message_id
         end,
         last_error = case
           when target_success then null
           else left(coalesce(target_error, 'Delivery failed'), 1000)
         end,
         sent_at = case when target_success then now() else sent_at end,
         available_at = case
           when target_success then available_at
           else now() + make_interval(secs => least(3600, (60 * power(2::numeric, greatest(attempts - 1, 0)))::integer))
         end,
         locked_at = null
   where id = target_id
     and status = 'processing'::public.notification_delivery_status
  returning attempts into current_attempt;

  if current_attempt is null then
    raise exception 'Outbox item was not found in processing state';
  end if;
end;
$$;

revoke all on function public.complete_notification_outbox(uuid, boolean, text, text) from public, anon, authenticated;
grant execute on function public.complete_notification_outbox(uuid, boolean, text, text) to service_role;

-- The cron function only reads Vault secrets at runtime. No credential is stored
-- in source control, migration SQL, or a cron command.
create or replace function private.invoke_notification_dispatch()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  dispatch_url text;
  service_role_key text;
begin
  select decrypted_secret into dispatch_url
  from vault.decrypted_secrets
  where name = 'notification_dispatch_url'
  limit 1;

  select decrypted_secret into service_role_key
  from vault.decrypted_secrets
  where name = 'notification_dispatch_service_role_key'
  limit 1;

  if nullif(trim(dispatch_url), '') is null
     or nullif(trim(service_role_key), '') is null then
    return;
  end if;

  perform net.http_post(
    url := dispatch_url,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'apikey', service_role_key,
      'Authorization', 'Bearer ' || service_role_key
    ),
    body := jsonb_build_object('batch_size', 50),
    timeout_milliseconds := 10000
  );
end;
$$;

revoke all on function private.invoke_notification_dispatch()
  from public, anon, authenticated, service_role;

do $$
declare
  existing_job_id bigint;
begin
  select jobid into existing_job_id
  from cron.job
  where jobname = 'statistics-lover-notification-dispatch';

  if existing_job_id is not null then
    perform cron.unschedule(existing_job_id);
  end if;

  perform cron.schedule(
    'statistics-lover-notification-dispatch',
    '* * * * *',
    'select private.invoke_notification_dispatch();'
  );
end;
$$;

commit;
