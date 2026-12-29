-- Refine admin assessment analytics:
-- * return subject metadata only when it belongs to the selected batch;
-- * use section-level fallback for subjectless / cross-batch-origin questions;
-- * expose exact batch-wide student and attempt counts (not the recent-50 sample);
-- * distinguish unanswered questions from 0% accuracy;
-- * return question visuals and section/question positions for rich analysis.

create or replace function private.get_assessment_test_analytics(target_test uuid)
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
    or private.has_teacher_test_access(target_test)
  ) then
    raise exception 'Not authorized';
  end if;

  select jsonb_build_object(
    'summary', jsonb_build_object(
      'attempt_count', count(a.id),
      'student_count', count(distinct e.student_id),
      'average_percentage', coalesce(round(avg(case when a.max_score<>0 then (a.score/a.max_score)*100 end),2),0),
      'latest_student_average_percentage', coalesce((
        select round(avg(case when latest.max_score<>0 then (latest.score/latest.max_score)*100 end),2)
        from (
          select distinct on (enrollment.student_id)
            scored.score, scored.max_score
          from public.assessment_attempts scored
          join public.assessment_test_schedules schedule on schedule.id=scored.schedule_id
          join public.enrollments enrollment on enrollment.id=scored.enrollment_id
          where schedule.test_id=target_test
            and schedule.deleted_at is null
            and scored.status in ('submitted'::public.assessment_attempt_status,'expired'::public.assessment_attempt_status)
            and scored.score is not null
          order by enrollment.student_id,scored.submitted_at desc nulls last,scored.attempt_number desc,scored.id desc
        ) latest
      ),0),
      'highest_percentage', coalesce(round(max(case when a.max_score<>0 then (a.score/a.max_score)*100 end),2),0),
      'lowest_percentage', coalesce(round(min(case when a.max_score<>0 then (a.score/a.max_score)*100 end),2),0),
      'average_score', coalesce(round(avg(a.score),2),0),
      'average_max_score', coalesce(round(avg(a.max_score),2),0),
      'scheduled_attempt_count', count(a.id) filter(where not a.is_practice),
      'practice_attempt_count', count(a.id) filter(where a.is_practice)
    ),
    'subjects', coalesce((
      select jsonb_agg(jsonb_build_object(
        'subject_id',subject.id,
        'subject_title',subject.title,
        'questions',count(distinct aq.source_question_id),
        'responses',count(*),
        'answered',count(*) filter(where aq.was_answered),
        'correct',count(*) filter(where aq.is_correct),
        'accuracy_percentage',case when count(*) filter(where aq.was_answered)>0
          then round((count(*) filter(where aq.is_correct)::numeric / count(*) filter(where aq.was_answered))*100,2)
          else null end,
        'score',sum(coalesce(aq.awarded_score,0)),
        'max_score',sum(aq.marks),
        'score_percentage',case when sum(aq.marks)>0
          then round((sum(coalesce(aq.awarded_score,0))/sum(aq.marks))*100,2)
          else null end
      ) order by subject.title)
      from public.assessment_attempt_questions aq
      join public.assessment_attempts aa on aa.id=aq.attempt_id
      join public.assessment_test_schedules ss on ss.id=aa.schedule_id
      join public.assessment_tests tt on tt.id=ss.test_id
      join public.enrollments ee on ee.id=aa.enrollment_id
      join public.subjects subject on subject.id=aq.subject_id and subject.batch_id=tt.batch_id
      where ss.test_id=target_test
        and ss.deleted_at is null
        and aa.status in ('submitted'::public.assessment_attempt_status,'expired'::public.assessment_attempt_status)
        and aa.score is not null
      group by subject.id,subject.title
    ),'[]'::jsonb),
    'questions',coalesce((
      select jsonb_agg(jsonb_build_object(
        'source_question_id',x.source_question_id,
        'section_title',x.section_title,
        'section_position',x.section_position,
        'question_position',x.question_position,
        'prompt',x.prompt,
        'visual_content',x.visual_content,
        'type',x.question_type,
        'attempts',x.attempts,
        'answered',x.answered,
        'correct',x.correct,
        'accuracy_percentage',case when x.answered>0 then round((x.correct::numeric/x.answered)*100,2) else null end,
        'average_awarded',x.average_awarded,
        'marks',x.marks
      ) order by case when x.answered>0 then (x.correct::numeric/x.answered) else 2 end,
        x.section_position,x.question_position,x.prompt)
      from (
        select
          aq.source_question_id,aq.section_title,aq.section_position,aq.question_position,
          aq.prompt,aq.visual_content,aq.question_type,
          count(*) as attempts,
          count(*) filter(where aq.was_answered) as answered,
          count(*) filter(where aq.is_correct) as correct,
          round(avg(coalesce(aq.awarded_score,0)),2) as average_awarded,
          max(aq.marks) as marks
        from public.assessment_attempt_questions aq
        join public.assessment_attempts aa on aa.id=aq.attempt_id
        join public.assessment_test_schedules ss on ss.id=aa.schedule_id
        where ss.test_id=target_test
          and ss.deleted_at is null
          and aa.status in ('submitted'::public.assessment_attempt_status,'expired'::public.assessment_attempt_status)
          and aa.score is not null
        group by aq.source_question_id,aq.section_title,aq.section_position,aq.question_position,
          aq.prompt,aq.visual_content,aq.question_type
      ) x
    ),'[]'::jsonb),
    'recent_attempts',coalesce((
      select jsonb_agg(jsonb_build_object(
        'attempt_id',r.id,
        'student_id',r.student_id,
        'full_name',r.full_name,
        'email',r.email,
        'score',r.score,
        'max_score',r.max_score,
        'percentage',r.percentage,
        'submitted_at',r.submitted_at,
        'attempt_number',r.attempt_number
      ) order by r.submitted_at desc nulls last,r.attempt_number desc,r.id desc)
      from (
        select a.id,e.student_id,p.full_name,p.email,a.score,a.max_score,
          case when a.max_score<>0 then round((a.score/a.max_score)*100,2) else 0 end as percentage,
          a.submitted_at,a.attempt_number
        from public.assessment_attempts a
        join public.assessment_test_schedules s on s.id=a.schedule_id
        join public.enrollments e on e.id=a.enrollment_id
        join public.profiles p on p.id=e.student_id
        where s.test_id=target_test
          and s.deleted_at is null
          and a.status in ('submitted'::public.assessment_attempt_status,'expired'::public.assessment_attempt_status)
          and a.score is not null
        order by a.submitted_at desc nulls last,a.attempt_number desc,a.id desc
        limit 50
      ) r
    ),'[]'::jsonb)
  ) into payload
  from public.assessment_attempts a
  join public.assessment_test_schedules s on s.id=a.schedule_id
  join public.enrollments e on e.id=a.enrollment_id
  where s.test_id=target_test
    and s.deleted_at is null
    and a.status in ('submitted'::public.assessment_attempt_status,'expired'::public.assessment_attempt_status)
    and a.score is not null;

  return coalesce(payload,'{}'::jsonb);
end;
$$;

revoke all on function private.get_assessment_test_analytics(uuid) from public,anon;
grant execute on function private.get_assessment_test_analytics(uuid) to authenticated;

create or replace function public.get_assessment_test_analytics(target_test uuid)
returns jsonb
language sql
stable
security invoker
set search_path=''
as $$
  select private.get_assessment_test_analytics(target_test);
$$;

revoke all on function public.get_assessment_test_analytics(uuid) from public,anon;
grant execute on function public.get_assessment_test_analytics(uuid) to authenticated;

create or replace function private.get_assessment_batch_analytics(target_batch uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path=''
as $$
declare payload jsonb;
begin
  if not private.is_active_user() or not (
    private.has_any_role(array['content_manager','admin','owner']::public.app_role[])
    or private.has_teacher_batch_manage_access(target_batch)
  ) then
    raise exception 'Not authorized';
  end if;

  with scored as (
    select a.id,a.score,a.max_score,a.is_practice,a.submitted_at,a.attempt_number,
      e.student_id,t.id test_id,t.title test_title
    from public.assessment_attempts a
    join public.assessment_test_schedules schedule on schedule.id=a.schedule_id
    join public.assessment_tests t on t.id=schedule.test_id
    join public.enrollments e on e.id=a.enrollment_id
    where t.batch_id=target_batch
      and schedule.deleted_at is null
      and a.status in ('submitted'::public.assessment_attempt_status,'expired'::public.assessment_attempt_status)
      and a.score is not null
  ),
  latest_per_student_test as (
    select distinct on (test_id,student_id) test_id,student_id,score,max_score
    from scored
    order by test_id,student_id,submitted_at desc nulls last,attempt_number desc,id desc
  ),
  summary as (
    select
      count(*) as attempt_count,
      count(distinct student_id) as student_count,
      count(distinct test_id) as tests_with_results,
      coalesce(round(avg(case when max_score<>0 then (score/max_score)*100 end),2),0) as average_percentage,
      coalesce(round(avg(case when max_score<>0 then (score/max_score)*100 end),2),0) as all_attempt_average_percentage,
      coalesce((select round(avg(case when max_score<>0 then (score/max_score)*100 end),2) from latest_per_student_test),0) as latest_student_average_percentage,
      count(*) filter(where not is_practice) as scheduled_attempt_count,
      count(*) filter(where is_practice) as practice_attempt_count
    from scored
  ),
  categorized_questions as (
    select
      coalesce(section_subject.id,test_subject.id,snapshot_subject.id) effective_subject_id,
      coalesce(section_subject.title,test_subject.title,snapshot_subject.title) effective_subject_title,
      t.id test_id,t.title test_title,
      aq.section_title,aq.section_position,aq.source_question_id,aq.marks,aq.awarded_score,
      aq.was_answered,aq.is_correct
    from public.assessment_attempt_questions aq
    join public.assessment_attempts a on a.id=aq.attempt_id
    join public.assessment_test_schedules schedule on schedule.id=a.schedule_id
    join public.assessment_tests t on t.id=schedule.test_id
    left join public.assessment_test_sections section
      on section.test_id=t.id and section.position=aq.section_position
    left join public.subjects section_subject
      on section_subject.id=section.subject_id and section_subject.batch_id=target_batch
    left join public.subjects test_subject
      on test_subject.id=t.subject_id and test_subject.batch_id=target_batch
    left join public.subjects snapshot_subject
      on snapshot_subject.id=aq.subject_id and snapshot_subject.batch_id=target_batch
    where t.batch_id=target_batch
      and schedule.deleted_at is null
      and a.status in ('submitted'::public.assessment_attempt_status,'expired'::public.assessment_attempt_status)
      and a.score is not null
  ),
  categories as (
    select
      case when effective_subject_id is not null then 'subject' else 'section' end as category_type,
      coalesce(effective_subject_id::text,test_id::text||':'||section_position::text) as category_id,
      coalesce(effective_subject_title,test_title||' · '||coalesce(section_title,'General section')) as category_title,
      count(distinct source_question_id) as questions,
      count(*) as responses,
      count(*) filter(where was_answered) as answered,
      count(*) filter(where is_correct) as correct,
      sum(coalesce(awarded_score,0)) as score,
      sum(marks) as max_score
    from categorized_questions
    group by
      case when effective_subject_id is not null then 'subject' else 'section' end,
      coalesce(effective_subject_id::text,test_id::text||':'||section_position::text),
      coalesce(effective_subject_title,test_title||' · '||coalesce(section_title,'General section'))
  )
  select jsonb_build_object(
    'summary', (select jsonb_build_object(
      'attempt_count',attempt_count,
      'student_count',student_count,
      'tests_with_results',tests_with_results,
      'average_percentage',average_percentage,
      'all_attempt_average_percentage',all_attempt_average_percentage,
      'latest_student_average_percentage',latest_student_average_percentage,
      'scheduled_attempt_count',scheduled_attempt_count,
      'practice_attempt_count',practice_attempt_count
    ) from summary),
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
    ),'[]'::jsonb)
  ) into payload;

  return coalesce(payload,'{}'::jsonb);
end;
$$;

revoke all on function private.get_assessment_batch_analytics(uuid) from public,anon;
grant execute on function private.get_assessment_batch_analytics(uuid) to authenticated;

create or replace function public.get_assessment_batch_analytics(target_batch uuid)
returns jsonb
language sql
stable
security invoker
set search_path=''
as $$
  select private.get_assessment_batch_analytics(target_batch);
$$;

revoke all on function public.get_assessment_batch_analytics(uuid) from public,anon;
grant execute on function public.get_assessment_batch_analytics(uuid) to authenticated;

comment on function public.get_assessment_test_analytics(uuid) is
  'Admin and teacher analytics from scored snapshots. Subject insights include only subjects belonging to the test batch; unanswered questions have null accuracy.';
comment on function public.get_assessment_batch_analytics(uuid) is
  'Exact batch-wide scored attempt and unique-student metrics plus valid subject/section breakdowns. Student counts are not derived from the recent-attempt sample.';
