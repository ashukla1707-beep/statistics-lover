-- Keep active assigned schedules visible after their closing time so students can see Closed status.
-- Starting/resuming remains protected by private.start_assessment_attempt.

create or replace function private.get_my_assessment_schedules(target_batch uuid)
returns table(
  schedule_id uuid,
  test_id uuid,
  test_title text,
  test_description text,
  test_instructions text,
  duration_minutes integer,
  max_attempts integer,
  opens_at timestamptz,
  closes_at timestamptz,
  result_policy public.assessment_result_policy,
  results_release_at timestamptz
)
language sql stable security definer set search_path='' as $$
  select s.id,t.id,t.title,t.description,t.instructions,t.duration_minutes,t.max_attempts,
    s.opens_at,s.closes_at,s.result_policy,s.results_release_at
  from public.enrollments e
  join public.assessment_tests t on t.batch_id=e.batch_id
  join public.assessment_test_schedules s on s.test_id=t.id
  where e.student_id=auth.uid()
    and e.batch_id=target_batch
    and e.status='active'::public.enrollment_status
    and (e.access_starts_at is null or e.access_starts_at<=now())
    and (e.access_ends_at is null or e.access_ends_at>now())
    and t.status='published'::public.academic_content_status
    and s.is_active
    and (s.audience='batch'::public.assessment_schedule_audience or exists(
      select 1 from public.assessment_test_schedule_enrollments se
      where se.schedule_id=s.id and se.enrollment_id=e.id
    ))
    and private.is_active_user()
  order by s.opens_at,t.title;
$$;

revoke all on function private.get_my_assessment_schedules(uuid) from public;
grant execute on function private.get_my_assessment_schedules(uuid) to authenticated;

create or replace function public.get_my_assessment_schedules(target_batch uuid)
returns table(
  schedule_id uuid,
  test_id uuid,
  test_title text,
  test_description text,
  test_instructions text,
  duration_minutes integer,
  max_attempts integer,
  opens_at timestamptz,
  closes_at timestamptz,
  result_policy public.assessment_result_policy,
  results_release_at timestamptz
)
language sql stable security invoker set search_path='' as $$
  select * from private.get_my_assessment_schedules(target_batch);
$$;

revoke all on function public.get_my_assessment_schedules(uuid) from public;
grant execute on function public.get_my_assessment_schedules(uuid) to authenticated;
