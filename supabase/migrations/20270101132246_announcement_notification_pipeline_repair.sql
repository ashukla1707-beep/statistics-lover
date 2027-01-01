-- In-app-only announcement delivery repair.
-- Email and WhatsApp delivery are intentionally deferred to a later phase.

begin;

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

revoke all on function private.dispatch_announcement_notifications(uuid)
  from public, anon, authenticated, service_role;

-- One authenticated RPC saves the announcement and its in-app notifications
-- together. External delivery preferences remain false until a later phase.
create or replace function public.save_announcement_with_notifications(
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
      target_status, target_publish_at, target_expires_at, false, false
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
           email_requested = false,
           whatsapp_requested = false
     where id = target_id
     returning id into result_id;
  end if;

  if target_status = 'published'::public.announcement_status then
    in_app_count := private.dispatch_announcement_notifications(result_id);
  else
    delete from public.in_app_notifications
     where source_type = 'announcement'
       and source_id = result_id
       and available_at > now();
  end if;

  return jsonb_build_object(
    'announcement_id', result_id,
    'in_app_recipients', in_app_count,
    'delivery_channel', 'in_app'
  );
end;
$$;

revoke all on function public.save_announcement_with_notifications(
  uuid, public.announcement_scope, uuid, uuid, text, text,
  public.announcement_status, timestamptz, timestamptz
) from public, anon;
grant execute on function public.save_announcement_with_notifications(
  uuid, public.announcement_scope, uuid, uuid, text, text,
  public.announcement_status, timestamptz, timestamptz
) to authenticated;

-- Preserve the older UUID-returning RPC contract.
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
  select (public.save_announcement_with_notifications(
    target_id, target_scope, target_batch, target_subject, target_title, target_body,
    target_status, target_publish_at, target_expires_at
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

-- Disable legacy external channel dispatch and its client-facing settings RPC.
revoke all on function public.set_announcement_delivery_channels(uuid, boolean, boolean)
  from public, anon, authenticated, service_role;
drop function if exists public.set_announcement_delivery_channels(uuid, boolean, boolean);
drop function if exists private.dispatch_announcement_external(uuid);

-- Do not let old pending jobs be sent by a separately invoked legacy worker.
update public.notification_outbox
   set status = 'skipped'::public.notification_delivery_status,
       last_error = 'External delivery is deferred; in-app notifications are the active channel.'
 where status in ('pending'::public.notification_delivery_status, 'failed'::public.notification_delivery_status);

commit;
