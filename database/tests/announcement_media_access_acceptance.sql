-- Run after applying 20270102003000_harden_announcement_media_access.sql.
do $$
declare
  storage_policy text;
  metadata_policy text;
begin
  if not exists(
    select 1 from storage.buckets
    where id='announcement-media' and public=false
  ) then
    raise exception 'announcement-media bucket must remain private';
  end if;

  select pg_get_expr(pol.polqual,pol.polrelid)
    into storage_policy
  from pg_policy pol
  where pol.polrelid='storage.objects'::regclass
    and pol.polname='announcement_media_read_authorized';

  if storage_policy is null
     or storage_policy not ilike '%announcement_attachments%'
     or storage_policy not ilike '%announcements%'
     or storage_policy not ilike '%in_app_notifications%'
     or storage_policy not ilike '%has_teacher_announcement_access%'
     or storage_policy not ilike '%is_active_user%' then
    raise exception 'storage read policy must enforce staff/teacher/recipient access';
  end if;

  select pg_get_expr(pol.polqual,pol.polrelid)
    into metadata_policy
  from pg_policy pol
  where pol.polrelid='public.announcement_attachments'::regclass
    and pol.polname='announcement_attachments_read_authorized';

  if metadata_policy is null
     or metadata_policy not ilike '%in_app_notifications%'
     or metadata_policy not ilike '%has_teacher_announcement_access%' then
    raise exception 'attachment metadata policy must enforce recipient/staff/teacher access';
  end if;
end;
$$;

select 'PASS: announcement media is private and signed URL reads are restricted to eligible recipients and authorised staff.' as result;
