create or replace function private.get_my_assessment_batch_rank(target_batch uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path=''
as $$
declare result jsonb;
begin
  if not private.has_batch_access(target_batch) or not private.is_active_user() then
    raise exception 'Batch access required';
  end if;

  with student_averages as (
    select e.student_id,
      avg((a.score / nullif(a.max_score,0)) * 100) as average_percentage
    from public.enrollments e
    join public.assessment_attempts a on a.enrollment_id=e.id
    join public.assessment_test_schedules s on s.id=a.schedule_id
    join public.assessment_tests t on t.id=s.test_id
    where e.batch_id=target_batch
      and e.status in ('active'::public.enrollment_status,'completed'::public.enrollment_status)
      and a.score is not null
      and a.max_score>0
      and private.assessment_result_is_released(a.id)
    group by e.student_id
  ), ranked as (
    select student_id,
      rank() over(order by average_percentage desc) as student_rank,
      count(*) over() as cohort_size,
      average_percentage
    from student_averages
  )
  select case when ranked.student_id is null then
    jsonb_build_object('rank',null,'cohort_size',(select count(*) from student_averages),'average_percentage',null)
    else jsonb_build_object('rank',ranked.student_rank,'cohort_size',ranked.cohort_size,'average_percentage',round(ranked.average_percentage,2))
    end
  into result
  from (select auth.uid() as student_id) me
  left join ranked on ranked.student_id=me.student_id;

  return coalesce(result,'{"rank":null,"cohort_size":0,"average_percentage":null}'::jsonb);
end;
$$;
revoke all on function private.get_my_assessment_batch_rank(uuid) from public;
grant execute on function private.get_my_assessment_batch_rank(uuid) to authenticated;

create or replace function public.get_my_assessment_batch_rank(target_batch uuid)
returns jsonb
language sql
stable
security invoker
set search_path=''
as $$ select private.get_my_assessment_batch_rank(target_batch); $$;
revoke all on function public.get_my_assessment_batch_rank(uuid) from public;
grant execute on function public.get_my_assessment_batch_rank(uuid) to authenticated;
