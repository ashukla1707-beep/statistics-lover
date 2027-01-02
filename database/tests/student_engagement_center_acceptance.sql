-- Read-only acceptance checks for Student Engagement Center.
do $$
begin
  if to_regclass('public.announcement_attachments') is null then
    raise exception 'announcement_attachments table missing';
  end if;
  if not exists(select 1 from storage.buckets where id='announcement-media' and public=false and file_size_limit=52428800) then
    raise exception 'private announcement-media bucket missing or misconfigured';
  end if;
  if not exists(select 1 from pg_class where oid='public.announcement_attachments'::regclass and relrowsecurity) then
    raise exception 'announcement attachment RLS is not enabled';
  end if;
  if not exists(select 1 from information_schema.columns where table_schema='public' and table_name='notification_preferences' and column_name='practice_reminders_enabled') then
    raise exception 'practice reminder preference missing';
  end if;
  if not has_function_privilege('authenticated','public.get_my_upcoming_live_classes()','EXECUTE') then
    raise exception 'authenticated live-class RPC grant missing';
  end if;
  if has_function_privilege('anon','public.get_my_upcoming_live_classes()','EXECUTE') then
    raise exception 'anonymous access to live-class RPC is enabled';
  end if;
  if not has_function_privilege('authenticated','public.get_my_learning_engagement()','EXECUTE') then
    raise exception 'authenticated engagement RPC grant missing';
  end if;
  if has_function_privilege('anon','public.get_my_learning_engagement()','EXECUTE') then
    raise exception 'anonymous access to engagement RPC is enabled';
  end if;
  if not exists(select 1 from pg_trigger where tgrelid='public.assessment_attempts'::regclass and tgname='assessment_attempts_practice_achievement' and not tgisinternal) then
    raise exception 'practice achievement trigger missing';
  end if;
  if not exists(select 1 from cron.job where jobname='statistics-lover-student-engagement' and active) then
    raise exception 'student engagement scheduler is not active';
  end if;
end;
$$;
select 'PASS: secure student live-class cards, private announcement media, preference controls, practice milestones and scheduled engagement summaries.' as result;
