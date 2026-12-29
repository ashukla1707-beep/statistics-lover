-- Fix practice reattempt numbering after retention deletes older practice rows.
-- Attempt numbers are unique per schedule/enrollment and must not be derived from COUNT(*).
create or replace function private.start_assessment_practice_attempt(target_schedule uuid)
returns uuid language plpgsql security definer set search_path='' as $$
declare
  v_enrollment_id uuid; schedule_row public.assessment_test_schedules; test_row public.assessment_tests;
  existing_id uuid; all_attempt_count integer; result_id uuid; expiry timestamptz;
  section_row public.assessment_test_sections; placement_row public.assessment_test_questions;
  question_row public.assessment_questions; key_row public.assessment_question_keys; option_row record;
  payload jsonb; snapshot_question_id uuid; section_pos integer:=0; question_pos integer:=0; option_pos integer:=0;
  qtype public.assessment_question_type; qprompt text; qsubject uuid; qexplanation text; answer_text text; numeric_answer numeric; tolerance numeric;
begin
  if not private.is_active_user() then raise exception 'Inactive account'; end if;
  select * into schedule_row from public.assessment_test_schedules where id=target_schedule;
  if schedule_row.id is null or not schedule_row.is_active then raise exception 'Test schedule unavailable'; end if;
  if now()<schedule_row.closes_at then raise exception 'Practice reattempts are available after the test closes'; end if;
  select * into test_row from public.assessment_tests where id=schedule_row.test_id;
  if test_row.id is null or test_row.status<>'published'::public.academic_content_status then raise exception 'Test unavailable'; end if;
  v_enrollment_id:=private.get_student_schedule_enrollment(target_schedule,auth.uid());
  if v_enrollment_id is null then raise exception 'This test is not assigned to your enrollment'; end if;

  -- Serialize reattempt creation for this student/schedule so rapid duplicate clicks cannot race.
  perform pg_advisory_xact_lock(hashtextextended(target_schedule::text || ':' || v_enrollment_id::text, 0));

  update public.assessment_attempts set status='expired'::public.assessment_attempt_status
  where schedule_id=target_schedule and enrollment_id=v_enrollment_id and is_practice
    and status='in_progress'::public.assessment_attempt_status and expires_at<=now();
  select id into existing_id from public.assessment_attempts where schedule_id=target_schedule and enrollment_id=v_enrollment_id
    and is_practice and status='in_progress'::public.assessment_attempt_status and expires_at>now()
    order by attempt_number desc limit 1;
  if existing_id is not null then return existing_id; end if;

  -- Practice retention deletes older rows; count(*) can reuse a deleted attempt_number.
  -- Use the highest preserved sequence number rather than the number of rows still retained.
  select coalesce(max(attempt_number),0) into all_attempt_count
  from public.assessment_attempts
  where schedule_id=target_schedule and enrollment_id=v_enrollment_id;
  expiry:=now()+make_interval(mins=>coalesce(test_row.duration_minutes,180));
  insert into public.assessment_attempts(schedule_id,enrollment_id,attempt_number,expires_at,is_practice)
    values(target_schedule,v_enrollment_id,all_attempt_count+1,expiry,true) returning id into result_id;

  for section_row in select * from public.assessment_test_sections where test_id=test_row.id order by position loop
    question_pos:=0;
    for placement_row in select tq.* from public.assessment_test_questions tq where tq.section_id=section_row.id
      order by case when test_row.shuffle_questions then random() else tq.position::double precision end loop
      payload:=placement_row.test_only_question;
      if placement_row.question_id is not null then
        select * into question_row from public.assessment_questions where id=placement_row.question_id;
        select * into key_row from public.assessment_question_keys where question_id=placement_row.question_id;
        qtype:=question_row.question_type; qprompt:=question_row.prompt; qsubject:=question_row.subject_id; qexplanation:=question_row.explanation;
        answer_text:=key_row.answer_text; numeric_answer:=key_row.numeric_answer; tolerance:=coalesce(key_row.numeric_tolerance,0);
      else
        qtype:=(payload->>'question_type')::public.assessment_question_type; qprompt:=payload->>'prompt'; qsubject:=section_row.subject_id;
        qexplanation:=payload->>'explanation'; answer_text:=payload->>'answer_text';
        numeric_answer:=nullif(payload->>'numeric_answer','')::numeric;
        tolerance:=coalesce(nullif(payload->>'numeric_tolerance','')::numeric,0);
      end if;
      insert into public.assessment_attempt_questions(
        attempt_id,source_question_id,source_kind,subject_id,section_title,section_position,question_position,question_type,prompt,explanation,
        marks,negative_marks,answer_text_key,numeric_answer_key,numeric_tolerance
      ) values(result_id,coalesce(placement_row.question_id,placement_row.id),
        case when placement_row.question_id is null then 'test_only' else 'question_bank' end,qsubject,section_row.title,section_pos,question_pos,
        qtype,qprompt,qexplanation,placement_row.marks,placement_row.negative_marks,answer_text,numeric_answer,tolerance)
      returning id into snapshot_question_id;
      option_pos:=0;
      if placement_row.question_id is not null then
        for option_row in select * from public.assessment_question_options where question_id=placement_row.question_id
          order by case when test_row.shuffle_options then random() else position::double precision end loop
          insert into public.assessment_attempt_options(attempt_question_id,option_text,position,is_correct)
            values(snapshot_question_id,option_row.option_text,option_pos,option_row.is_correct);
          option_pos:=option_pos+1;
        end loop;
      else
        for option_row in select value as option from jsonb_array_elements(coalesce(payload->'options','[]'::jsonb))
          order by case when test_row.shuffle_options then random() else (value->>'position')::integer::double precision end loop
          insert into public.assessment_attempt_options(attempt_question_id,option_text,position,is_correct)
            values(snapshot_question_id,option_row.option->>'text',option_pos,coalesce((option_row.option->>'is_correct')::boolean,false));
          option_pos:=option_pos+1;
        end loop;
      end if;
      question_pos:=question_pos+1;
    end loop;
    section_pos:=section_pos+1;
  end loop;
  if not exists(select 1 from public.assessment_attempt_questions where attempt_id=result_id) then raise exception 'Test has no questions'; end if;
  return result_id;
end;
$$;

revoke all on function private.start_assessment_practice_attempt(uuid) from public,anon;
grant execute on function private.start_assessment_practice_attempt(uuid) to authenticated;

create or replace function public.start_assessment_practice_attempt(target_schedule uuid)
returns uuid
language sql
volatile
security invoker
set search_path=''
as $$
  select private.start_assessment_practice_attempt(target_schedule);
$$;

revoke all on function public.start_assessment_practice_attempt(uuid) from public,anon;
grant execute on function public.start_assessment_practice_attempt(uuid) to authenticated;

comment on function public.start_assessment_practice_attempt(uuid) is
  'Starts or resumes a post-close practice attempt. Allocates max(attempt_number)+1 so retaining only the latest two practice attempts cannot cause a unique-key collision.';
