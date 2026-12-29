-- Enforce the configured release policy across every student-facing attempt result surface.
-- In particular, closing a schedule does not release manual or not-yet-due scheduled results.
-- Score and maximum-score fields are null until the result release policy is satisfied.

CREATE OR REPLACE FUNCTION private.get_assessment_attempt_result(target_attempt uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare result_payload jsonb; a public.assessment_attempts;
begin
  if not private.owns_assessment_attempt(target_attempt) or not private.is_active_user() then raise exception 'Attempt not found'; end if;

  select * into a from public.assessment_attempts where id=target_attempt;
  if a.status='in_progress'::public.assessment_attempt_status then
    if now()>=a.expires_at then perform private.score_assessment_attempt(target_attempt); select * into a from public.assessment_attempts where id=target_attempt;
    else raise exception 'Attempt has not been submitted'; end if;
  elsif a.score is null then
    perform private.score_assessment_attempt(target_attempt); select * into a from public.assessment_attempts where id=target_attempt;
  end if;

  if not coalesce(private.assessment_result_is_released(target_attempt),false) then
    return jsonb_build_object('released',false,'attempt_id',a.id,'status',a.status,'submitted_at',a.submitted_at);
  end if;

  select jsonb_build_object(
    'released',true,'attempt_id',a.id,'status',a.status,'score',a.score,'max_score',a.max_score,
    'correct_count',a.correct_count,'incorrect_count',a.incorrect_count,'unanswered_count',a.unanswered_count,'submitted_at',a.submitted_at,
    'questions',coalesce((
      select jsonb_agg(jsonb_build_object(
        'id',q.id,'section_title',q.section_title,'section_position',q.section_position,'question_position',q.question_position,
        'type',q.question_type,'prompt',q.prompt,'explanation',coalesce(q.explanation,(select source_question.explanation from public.assessment_questions source_question where source_question.id=q.source_question_id)),'visual_content',q.visual_content,'marks',q.marks,'negative_marks',q.negative_marks,
        'was_answered',q.was_answered,'is_correct',q.is_correct,'awarded_score',q.awarded_score,
        'selected_option_ids',coalesce(ans.selected_option_ids,array[]::uuid[]),'answer_text',ans.answer_text,'numeric_answer',ans.numeric_answer,
        'correct_option_ids',coalesce((select array_agg(o.id order by o.position) from public.assessment_attempt_options o where o.attempt_question_id=q.id and o.is_correct),array[]::uuid[]),
        'correct_answer_text',q.answer_text_key,'correct_numeric_answer',q.numeric_answer_key,'numeric_tolerance',q.numeric_tolerance,
        'options',coalesce((select jsonb_agg(jsonb_build_object('id',o.id,'text',o.option_text,'position',o.position) order by o.position)
          from public.assessment_attempt_options o where o.attempt_question_id=q.id),'[]'::jsonb)
      ) order by q.section_position,q.question_position)
      from public.assessment_attempt_questions q left join public.assessment_attempt_answers ans on ans.attempt_question_id=q.id
      where q.attempt_id=a.id
    ),'[]'::jsonb)
  ) into result_payload;
  return result_payload;
end;
$function$;

CREATE OR REPLACE FUNCTION private.submit_assessment_attempt(target_attempt uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare a public.assessment_attempts;
begin
  if not private.owns_assessment_attempt(target_attempt) or not private.is_active_user() then
    raise exception 'Attempt not found';
  end if;
  select * into a from public.assessment_attempts where id=target_attempt;
  if a.status in ('submitted'::public.assessment_attempt_status,'expired'::public.assessment_attempt_status) and a.score is not null then
    return jsonb_build_object('attempt_id',a.id,'status',a.status,'score',case when coalesce(private.assessment_result_is_released(a.id),false) then a.score else null end,'max_score',case when coalesce(private.assessment_result_is_released(a.id),false) then a.max_score else null end);
  end if;
  perform private.score_assessment_attempt(target_attempt);
  select * into a from public.assessment_attempts where id=target_attempt;
  return jsonb_build_object('attempt_id',a.id,'status',a.status,'score',case when coalesce(private.assessment_result_is_released(a.id),false) then a.score else null end,'max_score',case when coalesce(private.assessment_result_is_released(a.id),false) then a.max_score else null end);
end;
$function$;

CREATE OR REPLACE FUNCTION private.get_my_assessment_schedule_attempts(target_schedule uuid)
 RETURNS TABLE(attempt_id uuid, attempt_number integer, status assessment_attempt_status, score numeric, max_score numeric, submitted_at timestamp with time zone, result_released boolean)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select
    a.id,
    a.attempt_number,
    a.status,
    case
      when a.status<>'in_progress'::public.assessment_attempt_status
       and coalesce(private.assessment_result_is_released(a.id),false)
      then a.score else null
    end as score,
    case
      when a.status<>'in_progress'::public.assessment_attempt_status
       and coalesce(private.assessment_result_is_released(a.id),false)
      then a.max_score else null
    end as max_score,
    a.submitted_at,
    (
      a.status<>'in_progress'::public.assessment_attempt_status
      and coalesce(private.assessment_result_is_released(a.id),false)
    ) as result_released
  from public.assessment_attempts a
  join public.assessment_test_schedules s on s.id=a.schedule_id
  join public.enrollments e on e.id=a.enrollment_id
  where a.schedule_id=target_schedule
    and s.deleted_at is null
    and e.student_id=auth.uid()
    and private.is_active_user()
    and private.get_student_schedule_enrollment(target_schedule,auth.uid())=a.enrollment_id
  order by a.attempt_number desc;
$function$;

CREATE OR REPLACE FUNCTION public.get_my_assessment_schedule_attempts(target_schedule uuid)
 RETURNS TABLE(attempt_id uuid, attempt_number integer, status assessment_attempt_status, score numeric, max_score numeric, submitted_at timestamp with time zone, result_released boolean)
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select * from private.get_my_assessment_schedule_attempts(target_schedule);
$function$;

revoke all on function private.get_assessment_attempt_result(uuid) from public,anon;
grant execute on function private.get_assessment_attempt_result(uuid) to authenticated;

revoke all on function private.submit_assessment_attempt(uuid) from public,anon;
grant execute on function private.submit_assessment_attempt(uuid) to authenticated;

revoke all on function private.get_my_assessment_schedule_attempts(uuid) from public,anon;
grant execute on function private.get_my_assessment_schedule_attempts(uuid) to authenticated;

revoke all on function public.get_my_assessment_schedule_attempts(uuid) from public,anon;
grant execute on function public.get_my_assessment_schedule_attempts(uuid) to authenticated;
