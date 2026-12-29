-- Aggregate shuffled questions by stable question placement, not the randomized position.
-- Preserve the earliest observed position for deterministic display ordering.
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
        'subject_id',subject_data.id,
        'subject_title',subject_data.title,
        'questions',subject_data.questions,
        'responses',subject_data.responses,
        'answered',subject_data.answered,
        'correct',subject_data.correct,
        'accuracy_percentage',case when subject_data.answered>0
          then round((subject_data.correct::numeric / subject_data.answered)*100,2)
          else null end,
        'score',subject_data.score,
        'max_score',subject_data.max_score,
        'score_percentage',case when subject_data.max_score>0
          then round((subject_data.score/subject_data.max_score)*100,2)
          else null end
      ) order by subject_data.title)
      from (
        select subject.id,subject.title,
          count(distinct aq.source_question_id) as questions,
          count(*) as responses,
          count(*) filter(where aq.was_answered) as answered,
          count(*) filter(where aq.is_correct) as correct,
          sum(coalesce(aq.awarded_score,0)) as score,
          sum(aq.marks) as max_score
        from public.assessment_attempt_questions aq
        join public.assessment_attempts aa on aa.id=aq.attempt_id
        join public.assessment_test_schedules ss on ss.id=aa.schedule_id
        join public.assessment_tests tt on tt.id=ss.test_id
        join public.subjects subject on subject.id=aq.subject_id and subject.batch_id=tt.batch_id
        where ss.test_id=target_test
          and ss.deleted_at is null
          and aa.status in ('submitted'::public.assessment_attempt_status,'expired'::public.assessment_attempt_status)
          and aa.score is not null
        group by subject.id,subject.title
      ) subject_data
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
          aq.source_question_id,aq.section_title,
          min(aq.section_position) as section_position,
          min(aq.question_position) as question_position,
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
        group by aq.source_question_id,aq.section_title,aq.prompt,aq.visual_content,aq.question_type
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
