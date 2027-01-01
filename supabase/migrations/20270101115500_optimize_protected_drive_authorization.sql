-- Reduce protected Drive playback authorization from several sequential REST
-- queries to one server-only SQL query. The source URL remains available only
-- to service_role (the Edge Function), never to anon/authenticated clients.

create or replace function public.get_authorized_drive_source(
  target_user uuid,
  target_lecture uuid default null,
  target_resource uuid default null
)
returns table (
  provider_reference text,
  file_name text,
  mime_type text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if target_user is null or ((target_lecture is null) = (target_resource is null)) then
    return;
  end if;

  if not exists (
    select 1 from public.profiles p
    where p.id = target_user
      and p.account_status = 'active'::public.account_status
  ) then
    return;
  end if;

  if target_lecture is not null then
    return query
    select ds.provider_reference, null::text, null::text
    from public.lecture_delivery_sources ds
    join public.lectures l on l.id = ds.lecture_id
    join public.modules m on m.id = l.module_id
    join public.subjects s on s.id = m.subject_id
    join public.batches b on b.id = s.batch_id
    join public.enrollments e on e.batch_id = b.id
    where ds.lecture_id = target_lecture
      and ds.action_kind = 'watch'::public.delivery_action_kind
      and ds.provider = 'google_drive'::public.delivery_provider
      and (ds.available_from is null or ds.available_from <= now())
      and (ds.available_until is null or ds.available_until > now())
      and l.status = 'published'::public.lecture_status
      and l.delivery_mode in (
        'recorded'::public.lecture_delivery_mode,
        'hybrid'::public.lecture_delivery_mode
      )
      and (l.release_at is null or l.release_at <= now())
      and m.status = 'published'::public.academic_content_status
      and s.status = 'published'::public.academic_content_status
      and b.status <> 'archived'::public.batch_status
      and e.student_id = target_user
      and e.status in (
        'active'::public.enrollment_status,
        'completed'::public.enrollment_status
      )
      and (e.access_starts_at is null or e.access_starts_at <= now())
      and (e.access_ends_at is null or e.access_ends_at > now())
    limit 1;
    return;
  end if;

  return query
  select ls.provider_reference, ls.file_name, ls.mime_type
  from public.learning_resources r
  join public.learning_resource_sources ls on ls.resource_id = r.id
  join public.batches b on b.id = r.batch_id
  join public.enrollments e on e.batch_id = b.id
  where r.id = target_resource
    and r.status = 'published'::public.academic_content_status
    and (r.release_at is null or r.release_at <= now())
    and ls.provider = 'google_drive'::public.learning_resource_provider
    and b.status <> 'archived'::public.batch_status
    and e.student_id = target_user
    and e.status in (
      'active'::public.enrollment_status,
      'completed'::public.enrollment_status
    )
    and (e.access_starts_at is null or e.access_starts_at <= now())
    and (e.access_ends_at is null or e.access_ends_at > now())
  limit 1;
end;
$$;

revoke all on function public.get_authorized_drive_source(uuid,uuid,uuid) from public, anon, authenticated;
grant execute on function public.get_authorized_drive_source(uuid,uuid,uuid) to service_role;

comment on function public.get_authorized_drive_source(uuid,uuid,uuid) is
  'Server-only resolver for protected Google Drive playback. Returns a source reference only to service_role after validating active account, publication/release, batch and enrollment access.';
