-- Repair the aggregate shape in score distribution; replace the same three RPC definitions with the corrected migration source.

-- Advanced admin Test Analytics: filtered batch intelligence and student drill-down.
-- This migration is additive. Existing analytics RPCs remain available to the current UI.

create or replace function private.get_admin_assessment_analytics_dashboard(
  target_batch uuid,
  date_from date default null,
  date_to date default null,
  attempt_type text default 'all'
)
returns jsonb
language plpgsql
stable
security definer
set search_path=''
as $$
declare
  payload jsonb;
begin
  if not private.is_active_user() or not (
    private.has_any_role(array['content_manager','admin','owner']::public.app_role[])
    or private.has_teacher_batch_manage_access(target_batch)
  ) then
    raise exception 'Not authorized';
  end if;

  if date_from is not null and date_to is not null and date_from > date_to then
    raise exception 'Start date must be on or before end date';
  end if;
  if attempt_type not in ('all','scheduled','practice') then
    raise exception 'Invalid attempt type';
  end if;

  with scored as (
    select
      a.id as attempt_id,
      a.score,
      a.max_score,
      case when a.max_score > 0 then round((a.score / a.max_score) * 100, 2) else 0::numeric end as percentage,
      a.is_practice,
      coalesce(a.submitted_at,a.started_at,a.created_at) as completed_at,
      a.attempt_number,
      e.student_id,
      p.full_name,
      p.email,
      t.id as test_id,
      t.title as test_title
    from public.assessment_attempts a
    join public.assessment_test_schedules schedule on schedule.id=a.schedule_id
    join public.assessment_tests t on t.id=schedule.test_id
    join public.enrollments e on e.id=a.enrollment_id
    left join public.profiles p on p.id=e.student_id
    where t.batch_id=target_batch
      and schedule.deleted_at is null
      and a.status in ('submitted'::public.assessment_attempt_status,'expired'::public.assessment_attempt_status)
      and a.score is not null
      and (date_from is null or coalesce(a.submitted_at,a.started_at,a.created_at) >= (date_from::timestamp at time zone 'Asia/Kolkata'))
      and (date_to is null or coalesce(a.submitted_at,a.started_at,a.created_at) < ((date_to + 1)::timestamp at time zone 'Asia/Kolkata'))
      and (attempt_type='all' or (attempt_type='practice' and a.is_practice) or (attempt_type='scheduled' and not a.is_practice))
  ),
  ordered as (
    select scored.*,
      row_number() over(partition by student_id order by completed_at desc nulls last,attempt_number desc,attempt_id desc) as student_recency,
      row_number() over(partition by test_id,student_id order by completed_at desc nulls last,attempt_number desc,attempt_id desc) as test_student_recency
    from scored
  ),
  student_aggregate as (
    select
      student_id,
      max(full_name) as full_name,
      max(email) as email,
      count(*) as attempt_count,
      round(avg(percentage),2) as average_percentage,
      max(percentage) filter(where student_recency=1) as latest_percentage,
      max(percentage) filter(where student_recency=2) as previous_percentage,
      max(completed_at) as last_attempt_at,
      max(test_title) filter(where student_recency=1) as latest_test_title
    from ordered
    group by student_id
  ),
  ranked_students as (
    select student_aggregate.*,
      rank() over(order by average_percentage desc) as rank,
      case
        when average_percentage < 50 then 'needs_attention'
        when latest_percentage - previous_percentage <= -10 then 'declining'
        else 'on_track'
      end as status
    from student_aggregate
  ),
  test_latest as (
    select test_id,student_id,percentage
    from ordered
    where test_student_recency=1
  ),
  test_aggregate as (
    select
      s.test_id,
      s.test_title,
      count(*) as attempt_count,
      count(distinct s.student_id) as student_count,
      round(avg(s.percentage),2) as average_percentage,
      coalesce((select round(avg(tl.percentage),2) from test_latest tl where tl.test_id=s.test_id),0) as latest_student_average_percentage,
      count(*) filter(where not s.is_practice) as scheduled_attempt_count,
      count(*) filter(where s.is_practice) as practice_attempt_count,
      max(s.percentage) as highest_percentage,
      min(s.percentage) as lowest_percentage
    from scored s
    group by s.test_id,s.test_title
  ),
  ranked_tests as (
    select test_aggregate.*,
      dense_rank() over(order by average_percentage desc) as rank
    from test_aggregate
  ),
  category_source as (
    select
      coalesce(section_subject.id,test_subject.id,snapshot_subject.id) as subject_id,
      coalesce(section_subject.title,test_subject.title,snapshot_subject.title) as subject_title,
      t.id as test_id,
      t.title as test_title,
      aq.section_title,
      aq.section_position,
      aq.question_position,
      aq.prompt,
      aq.source_question_id,
      aq.id as attempt_question_id,
      aq.was_answered,
      aq.is_correct,
      aq.awarded_score,
      aq.marks
    from public.assessment_attempt_questions aq
    join scored scoped_attempt on scoped_attempt.attempt_id=aq.attempt_id
    join public.assessment_tests t on t.id=scoped_attempt.test_id
    left join public.assessment_test_sections section
      on section.test_id=t.id and section.position=aq.section_position
    left join public.subjects section_subject
      on section_subject.id=section.subject_id and section_subject.batch_id=target_batch
    left join public.subjects test_subject
      on test_subject.id=t.subject_id and test_subject.batch_id=target_batch
    left join public.subjects snapshot_subject
      on snapshot_subject.id=aq.subject_id and snapshot_subject.batch_id=target_batch
  ),
  categories as (
    select
      case when subject_id is not null then 'subject' else 'section' end as category_type,
      coalesce(subject_id::text,test_id::text||':'||section_position::text) as category_id,
      coalesce(subject_title,test_title||' · '||coalesce(section_title,'General section')) as category_title,
      count(distinct coalesce(source_question_id::text,'inline:'||md5(section_position::text||':'||question_position::text||':'||prompt))) as questions,
      count(*) as responses,
      count(*) filter(where was_answered) as answered,
      count(*) filter(where is_correct) as correct,
      sum(coalesce(awarded_score,0)) as score,
      sum(marks) as max_score
    from category_source
    group by
      case when subject_id is not null then 'subject' else 'section' end,
      coalesce(subject_id::text,test_id::text||':'||section_position::text),
      coalesce(subject_title,test_title||' · '||coalesce(section_title,'General section'))
  ),
  summary as (
    select
      count(*) as attempt_count,
      count(distinct student_id) as student_count,
      count(distinct test_id) as tests_with_results,
      coalesce(round(avg(percentage),2),0) as average_percentage,
      count(*) filter(where not is_practice) as scheduled_attempt_count,
      count(*) filter(where is_practice) as practice_attempt_count,
      (select count(*) from ranked_students where average_percentage < 50) as needs_attention_students,
      (select count(*) from ranked_students where latest_percentage - previous_percentage <= -10) as declining_students
    from scored
  )
  select jsonb_build_object(
    'summary',(select jsonb_build_object(
      'attempt_count',attempt_count,
      'student_count',student_count,
      'tests_with_results',tests_with_results,
      'average_percentage',average_percentage,
      'scheduled_attempt_count',scheduled_attempt_count,
      'practice_attempt_count',practice_attempt_count,
      'needs_attention_students',needs_attention_students,
      'declining_students',declining_students
    ) from summary),
    'score_distribution',coalesce((
      select jsonb_agg(jsonb_build_object('label',distribution.label,'count',distribution.student_count) order by distribution.sort_order)
      from (
        select bucket.sort_order,bucket.label,count(rs.student_id) as student_count
        from (values
          (1,'Below 40%',0::numeric,40::numeric),
          (2,'40–59%',40::numeric,60::numeric),
          (3,'60–79%',60::numeric,80::numeric),
          (4,'80–89%',80::numeric,90::numeric),
          (5,'90%+',90::numeric,null::numeric)
        ) as bucket(sort_order,label,lower_bound,upper_bound)
        left join ranked_students rs
          on rs.latest_percentage >= bucket.lower_bound
          and (bucket.upper_bound is null or rs.latest_percentage < bucket.upper_bound)
        group by bucket.sort_order,bucket.label
      ) distribution
    ),'[]'::jsonb),
    'trend',coalesce((
      select jsonb_agg(jsonb_build_object(
        'month',to_char(month_start,'YYYY-MM'),
        'label',to_char(month_start,'Mon YYYY'),
        'attempt_count',attempt_count,
        'student_count',student_count,
        'average_percentage',average_percentage
      ) order by month_start)
      from (
        select
          date_trunc('month',completed_at at time zone 'Asia/Kolkata')::date as month_start,
          count(*) as attempt_count,
          count(distinct student_id) as student_count,
          round(avg(percentage),2) as average_percentage
        from scored
        group by date_trunc('month',completed_at at time zone 'Asia/Kolkata')::date
      ) months
    ),'[]'::jsonb),
    'categories',coalesce((
      select jsonb_agg(jsonb_build_object(
        'category_id',category_id,
        'category_type',category_type,
        'category_title',category_title,
        'questions',questions,
        'responses',responses,
        'answered',answered,
        'correct',correct,
        'accuracy_percentage',case when answered>0 then round((correct::numeric/answered)*100,2) else null end,
        'score',score,
        'max_score',max_score,
        'score_percentage',case when max_score>0 then round((score/max_score)*100,2) else null end
      ) order by category_type,category_title)
      from categories
    ),'[]'::jsonb),
    'test_comparison',coalesce((
      select jsonb_agg(jsonb_build_object(
        'test_id',test_id,
        'test_title',test_title,
        'rank',rank,
        'attempt_count',attempt_count,
        'student_count',student_count,
        'average_percentage',average_percentage,
        'latest_student_average_percentage',latest_student_average_percentage,
        'scheduled_attempt_count',scheduled_attempt_count,
        'practice_attempt_count',practice_attempt_count,
        'highest_percentage',highest_percentage,
        'lowest_percentage',lowest_percentage
      ) order by rank,test_title)
      from ranked_tests
    ),'[]'::jsonb),
    'students',coalesce((
      select jsonb_agg(jsonb_build_object(
        'student_id',student_id,
        'full_name',full_name,
        'email',email,
        'rank',rank,
        'attempt_count',attempt_count,
        'average_percentage',average_percentage,
        'latest_percentage',latest_percentage,
        'previous_percentage',previous_percentage,
        'change_percentage_points',case when previous_percentage is null then null else round(latest_percentage-previous_percentage,2) end,
        'last_attempt_at',last_attempt_at,
        'latest_test_title',latest_test_title,
        'status',status
      ) order by rank,full_name nulls last,student_id)
      from ranked_students
    ),'[]'::jsonb)
  ) into payload;

  return coalesce(payload,'{}'::jsonb);
end;
$$;

revoke all on function private.get_admin_assessment_analytics_dashboard(uuid,date,date,text) from public,anon;
grant execute on function private.get_admin_assessment_analytics_dashboard(uuid,date,date,text) to authenticated;

create or replace function public.get_admin_assessment_analytics_dashboard(
  target_batch uuid,
  date_from date default null,
  date_to date default null,
  attempt_type text default 'all'
)
returns jsonb
language sql
stable
security invoker
set search_path=''
as $$
  select private.get_admin_assessment_analytics_dashboard(target_batch,date_from,date_to,attempt_type);
$$;

revoke all on function public.get_admin_assessment_analytics_dashboard(uuid,date,date,text) from public,anon;
grant execute on function public.get_admin_assessment_analytics_dashboard(uuid,date,date,text) to authenticated;


create or replace function private.get_admin_assessment_test_analytics(
  target_test uuid,
  date_from date default null,
  date_to date default null,
  attempt_type text default 'all'
)
returns jsonb
language plpgsql
stable
security definer
set search_path=''
as $$
declare
  target_batch uuid;
  payload jsonb;
begin
  select batch_id into target_batch from public.assessment_tests where id=target_test;
  if target_batch is null then raise exception 'Test not found'; end if;
  if not private.is_active_user() or not (
    private.has_any_role(array['content_manager','admin','owner']::public.app_role[])
    or private.has_teacher_test_access(target_test)
  ) then
    raise exception 'Not authorized';
  end if;
  if date_from is not null and date_to is not null and date_from > date_to then
    raise exception 'Start date must be on or before end date';
  end if;
  if attempt_type not in ('all','scheduled','practice') then
    raise exception 'Invalid attempt type';
  end if;

  with scoped as (
    select
      a.id,
      a.schedule_id,
      a.score,
      a.max_score,
      case when a.max_score > 0 then round((a.score/a.max_score)*100,2) else 0::numeric end as percentage,
      a.is_practice,
      coalesce(a.submitted_at,a.started_at,a.created_at) as completed_at,
      a.attempt_number,
      e.student_id,
      p.full_name,
      p.email
    from public.assessment_attempts a
    join public.assessment_test_schedules s on s.id=a.schedule_id
    join public.enrollments e on e.id=a.enrollment_id
    left join public.profiles p on p.id=e.student_id
    where s.test_id=target_test
      and s.deleted_at is null
      and a.status in ('submitted'::public.assessment_attempt_status,'expired'::public.assessment_attempt_status)
      and a.score is not null
      and (date_from is null or coalesce(a.submitted_at,a.started_at,a.created_at) >= (date_from::timestamp at time zone 'Asia/Kolkata'))
      and (date_to is null or coalesce(a.submitted_at,a.started_at,a.created_at) < ((date_to + 1)::timestamp at time zone 'Asia/Kolkata'))
      and (attempt_type='all' or (attempt_type='practice' and a.is_practice) or (attempt_type='scheduled' and not a.is_practice))
  ),
  ordered as (
    select scoped.*,
      row_number() over(partition by student_id order by completed_at desc nulls last,attempt_number desc,id desc) as student_recency
    from scoped
  ),
  subject_data as (
    select
      subject.id,
      subject.title,
      count(distinct coalesce(aq.source_question_id::text,'inline:'||md5(aq.section_position::text||':'||aq.question_position::text||':'||aq.prompt))) as questions,
      count(*) as responses,
      count(*) filter(where aq.was_answered) as answered,
      count(*) filter(where aq.is_correct) as correct,
      sum(coalesce(aq.awarded_score,0)) as score,
      sum(aq.marks) as max_score
    from public.assessment_attempt_questions aq
    join scoped s on s.id=aq.attempt_id
    join public.assessment_test_schedules schedule on schedule.id=s.schedule_id
    join public.assessment_tests t on t.id=schedule.test_id
    join public.subjects subject on subject.id=aq.subject_id and subject.batch_id=t.batch_id
    group by subject.id,subject.title
  ),
  question_data as (
    select
      coalesce(q.source_question_id::text,'inline:'||md5(q.section_position::text||':'||q.question_position::text||':'||q.prompt)) as question_id,
      q.section_title,
      min(q.section_position) as section_position,
      min(q.question_position) as question_position,
      q.prompt,
      q.visual_content,
      q.question_type,
      count(*) as attempts,
      count(*) filter(where q.was_answered) as answered,
      count(*) filter(where q.is_correct) as correct,
      round(avg(coalesce(q.awarded_score,0)),2) as average_awarded,
      max(q.marks) as marks
    from public.assessment_attempt_questions q
    join scoped s on s.id=q.attempt_id
    group by q.source_question_id,
      case when q.source_question_id is null then q.section_position end,
      case when q.source_question_id is null then q.question_position end,
      q.section_title,q.prompt,q.visual_content,q.question_type
  )
  select jsonb_build_object(
    'summary',jsonb_build_object(
      'attempt_count',(select count(*) from scoped),
      'student_count',(select count(distinct student_id) from scoped),
      'average_percentage',coalesce((select round(avg(percentage),2) from scoped),0),
      'latest_student_average_percentage',coalesce((select round(avg(percentage),2) from ordered where student_recency=1),0),
      'scheduled_attempt_count',(select count(*) from scoped where not is_practice),
      'practice_attempt_count',(select count(*) from scoped where is_practice),
      'highest_percentage',coalesce((select max(percentage) from scoped),0),
      'lowest_percentage',coalesce((select min(percentage) from scoped),0),
      'average_score',coalesce((select round(avg(score),2) from scoped),0),
      'average_max_score',coalesce((select round(avg(max_score),2) from scoped),0)
    ),
    'subjects',coalesce((
      select jsonb_agg(jsonb_build_object(
        'subject_id',id,'subject_title',title,'questions',questions,'responses',responses,
        'answered',answered,'correct',correct,
        'accuracy_percentage',case when answered>0 then round((correct::numeric/answered)*100,2) else null end,
        'score',score,'max_score',max_score,
        'score_percentage',case when max_score>0 then round((score/max_score)*100,2) else null end
      ) order by title) from subject_data
    ),'[]'::jsonb),
    'questions',coalesce((
      select jsonb_agg(jsonb_build_object(
        'source_question_id',question_id,
        'section_title',coalesce(section_title,'General section'),
        'section_position',section_position,
        'question_position',question_position,
        'prompt',prompt,
        'visual_content',coalesce(visual_content,'[]'::jsonb),
        'type',question_type,
        'attempts',attempts,
        'answered',answered,
        'correct',correct,
        'accuracy_percentage',case when answered>0 then round((correct::numeric/answered)*100,2) else null end,
        'average_awarded',average_awarded,
        'marks',marks
      ) order by case when answered>0 then correct::numeric/answered else 2 end,section_position,question_position)
      from question_data
    ),'[]'::jsonb),
    'recent_attempts',coalesce((
      select jsonb_agg(jsonb_build_object(
        'attempt_id',id,'student_id',student_id,'full_name',full_name,'email',email,
        'score',score,'max_score',max_score,'percentage',percentage,
        'submitted_at',completed_at,'attempt_number',attempt_number
      ) order by completed_at desc nulls last,attempt_number desc,id desc)
      from (select * from ordered order by completed_at desc nulls last,attempt_number desc,id desc limit 50) recent
    ),'[]'::jsonb)
  ) into payload;

  return coalesce(payload,'{}'::jsonb);
end;
$$;

revoke all on function private.get_admin_assessment_test_analytics(uuid,date,date,text) from public,anon;
grant execute on function private.get_admin_assessment_test_analytics(uuid,date,date,text) to authenticated;

create or replace function public.get_admin_assessment_test_analytics(
  target_test uuid,
  date_from date default null,
  date_to date default null,
  attempt_type text default 'all'
)
returns jsonb
language sql
stable
security invoker
set search_path=''
as $$
  select private.get_admin_assessment_test_analytics(target_test,date_from,date_to,attempt_type);
$$;

revoke all on function public.get_admin_assessment_test_analytics(uuid,date,date,text) from public,anon;
grant execute on function public.get_admin_assessment_test_analytics(uuid,date,date,text) to authenticated;


create or replace function private.get_admin_assessment_student_detail(
  target_batch uuid,
  target_student uuid,
  date_from date default null,
  date_to date default null,
  attempt_type text default 'all'
)
returns jsonb
language plpgsql
stable
security definer
set search_path=''
as $$
declare
  payload jsonb;
begin
  if not private.is_active_user() or not (
    private.has_any_role(array['content_manager','admin','owner']::public.app_role[])
    or private.has_teacher_batch_manage_access(target_batch)
  ) then
    raise exception 'Not authorized';
  end if;
  if not exists(
    select 1 from public.enrollments
    where batch_id=target_batch and student_id=target_student
  ) then
    raise exception 'Student is not enrolled in this batch';
  end if;
  if date_from is not null and date_to is not null and date_from > date_to then
    raise exception 'Start date must be on or before end date';
  end if;
  if attempt_type not in ('all','scheduled','practice') then
    raise exception 'Invalid attempt type';
  end if;

  with scoped as (
    select
      a.id,
      a.score,
      a.max_score,
      case when a.max_score > 0 then round((a.score/a.max_score)*100,2) else 0::numeric end as percentage,
      a.is_practice,
      coalesce(a.submitted_at,a.started_at,a.created_at) as completed_at,
      a.attempt_number,
      e.student_id,
      t.id as test_id,
      t.title as test_title
    from public.assessment_attempts a
    join public.assessment_test_schedules s on s.id=a.schedule_id
    join public.assessment_tests t on t.id=s.test_id
    join public.enrollments e on e.id=a.enrollment_id
    where t.batch_id=target_batch
      and e.student_id=target_student
      and s.deleted_at is null
      and a.status in ('submitted'::public.assessment_attempt_status,'expired'::public.assessment_attempt_status)
      and a.score is not null
      and (date_from is null or coalesce(a.submitted_at,a.started_at,a.created_at) >= (date_from::timestamp at time zone 'Asia/Kolkata'))
      and (date_to is null or coalesce(a.submitted_at,a.started_at,a.created_at) < ((date_to + 1)::timestamp at time zone 'Asia/Kolkata'))
      and (attempt_type='all' or (attempt_type='practice' and a.is_practice) or (attempt_type='scheduled' and not a.is_practice))
  ),
  ordered as (
    select scoped.*,
      row_number() over(order by completed_at desc nulls last,attempt_number desc,id desc) as recency
    from scoped
  ),
  category_source as (
    select
      coalesce(section_subject.id,test_subject.id,snapshot_subject.id) as subject_id,
      coalesce(section_subject.title,test_subject.title,snapshot_subject.title) as subject_title,
      t.id as test_id,
      t.title as test_title,
      aq.section_title,
      aq.section_position,
      aq.source_question_id,
      aq.id as attempt_question_id,
      aq.was_answered,
      aq.is_correct,
      aq.awarded_score,
      aq.marks
    from public.assessment_attempt_questions aq
    join scoped s on s.id=aq.attempt_id
    join public.assessment_test_schedules schedule on schedule.id=s.schedule_id
    join public.assessment_tests t on t.id=schedule.test_id
    left join public.assessment_test_sections section
      on section.test_id=t.id and section.position=aq.section_position
    left join public.subjects section_subject
      on section_subject.id=section.subject_id and section_subject.batch_id=target_batch
    left join public.subjects test_subject
      on test_subject.id=t.subject_id and test_subject.batch_id=target_batch
    left join public.subjects snapshot_subject
      on snapshot_subject.id=aq.subject_id and snapshot_subject.batch_id=target_batch
  ),
  categories as (
    select
      case when subject_id is not null then 'subject' else 'section' end as category_type,
      coalesce(subject_id::text,test_id::text||':'||section_position::text) as category_id,
      coalesce(subject_title,test_title||' · '||coalesce(section_title,'General section')) as category_title,
      count(distinct coalesce(source_question_id::text,'inline:'||md5(section_position::text||':'||question_position::text||':'||prompt))) as questions,
      count(*) as responses,
      count(*) filter(where was_answered) as answered,
      count(*) filter(where is_correct) as correct,
      sum(coalesce(awarded_score,0)) as score,
      sum(marks) as max_score
    from category_source
    group by
      case when subject_id is not null then 'subject' else 'section' end,
      coalesce(subject_id::text,test_id::text||':'||section_position::text),
      coalesce(subject_title,test_title||' · '||coalesce(section_title,'General section'))
  )
  select jsonb_build_object(
    'profile',(select jsonb_build_object('student_id',p.id,'full_name',p.full_name,'email',p.email)
      from public.profiles p where p.id=target_student),
    'summary',(select jsonb_build_object(
      'attempt_count',count(*),
      'average_percentage',coalesce(round(avg(percentage),2),0),
      'best_percentage',coalesce(max(percentage),0),
      'latest_percentage',coalesce(max(percentage) filter(where recency=1),0),
      'previous_percentage',max(percentage) filter(where recency=2),
      'change_percentage_points',case when max(percentage) filter(where recency=2) is null then null
        else round(max(percentage) filter(where recency=1)-max(percentage) filter(where recency=2),2) end
    ) from ordered),
    'categories',coalesce((
      select jsonb_agg(jsonb_build_object(
        'category_id',category_id,'category_type',category_type,'category_title',category_title,
        'questions',questions,'responses',responses,'answered',answered,'correct',correct,
        'accuracy_percentage',case when answered>0 then round((correct::numeric/answered)*100,2) else null end,
        'score',score,'max_score',max_score,
        'score_percentage',case when max_score>0 then round((score/max_score)*100,2) else null end
      ) order by case when answered>0 then correct::numeric/answered else 2 end,category_title)
      from categories
    ),'[]'::jsonb),
    'attempts',coalesce((
      select jsonb_agg(jsonb_build_object(
        'attempt_id',id,'test_id',test_id,'test_title',test_title,'score',score,
        'max_score',max_score,'percentage',percentage,'is_practice',is_practice,
        'attempt_number',attempt_number,'submitted_at',completed_at
      ) order by completed_at desc nulls last,attempt_number desc,id desc)
      from (select * from ordered order by completed_at desc nulls last,attempt_number desc,id desc limit 50) recent
    ),'[]'::jsonb)
  ) into payload;

  return coalesce(payload,'{}'::jsonb);
end;
$$;

revoke all on function private.get_admin_assessment_student_detail(uuid,uuid,date,date,text) from public,anon;
grant execute on function private.get_admin_assessment_student_detail(uuid,uuid,date,date,text) to authenticated;

create or replace function public.get_admin_assessment_student_detail(
  target_batch uuid,
  target_student uuid,
  date_from date default null,
  date_to date default null,
  attempt_type text default 'all'
)
returns jsonb
language sql
stable
security invoker
set search_path=''
as $$
  select private.get_admin_assessment_student_detail(target_batch,target_student,date_from,date_to,attempt_type);
$$;

revoke all on function public.get_admin_assessment_student_detail(uuid,uuid,date,date,text) from public,anon;
grant execute on function public.get_admin_assessment_student_detail(uuid,uuid,date,date,text) to authenticated;
