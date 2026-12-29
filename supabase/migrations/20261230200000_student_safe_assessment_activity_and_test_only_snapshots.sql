-- Student-safe attempt history, consistent snapshots for subjectless sections,
-- and support for test-only questions in the scheduled-attempt RPC.
--
-- This migration keeps attempt/answer snapshot tables staff-readable only.
-- Students receive only their own activity through an ownership-checked RPC.

alter table public.assessment_attempt_questions
  alter column subject_id drop not null;

create or replace function private.set_assessment_attempt_question_subject()
returns trigger
language plpgsql
security definer
set search_path=''
as $$
declare
  section_subject uuid;
begin
  select s.subject_id
    into section_subject
  from public.assessment_attempts a
  join public.assessment_test_schedules ts on ts.id=a.schedule_id
  join public.assessment_tests t on t.id=ts.test_id
  join public.assessment_test_sections s
    on s.test_id=t.id and s.position=new.section_position
  where a.id=new.attempt_id
  order by s.id
  limit 1;

  -- A section subject is the best analytics context for cross-batch/reusable
  -- questions. Subjectless sections retain a question's original subject.
  new.subject_id:=coalesce(section_subject,new.subject_id);
  return new;
end;
$$;

revoke all on function private.set_assessment_attempt_question_subject() from public,anon,authenticated;

drop trigger if exists assessment_attempt_question_subject_context
  on public.assessment_attempt_questions;
create trigger assessment_attempt_question_subject_context
before insert on public.assessment_attempt_questions
for each row execute function private.set_assessment_attempt_question_subject();

-- The historical trigger used to replace test-only explanation snapshots with
-- NULL because their synthetic placement id is not a Question Bank id.
create or replace function private.snapshot_assessment_question_explanation()
returns trigger
language plpgsql
set search_path=''
as $$
declare
  source_explanation text;
begin
  if new.source_kind='test_only' then
    new.explanation_snapshot:=coalesce(new.explanation_snapshot,new.explanation);
    return new;
  end if;

  select q.explanation
    into source_explanation
  from public.assessment_questions q
  where q.id=new.source_question_id;

  new.explanation:=coalesce(new.explanation,source_explanation);
  new.explanation_snapshot:=coalesce(new.explanation_snapshot,source_explanation,new.explanation);
  return new;
end;
$$;

revoke all on function private.snapshot_assessment_question_explanation() from public,anon,authenticated;

-- Copy Question Bank visuals only for Question Bank snapshots. Test-only
-- placements keep the visual payload supplied by their own question data.
create or replace function private.copy_assessment_question_visuals()
returns trigger
language plpgsql
security definer
set search_path=''
as $$
declare
  source_visuals jsonb;
begin
  if new.source_kind='question_bank' then
    select q.visual_content
      into source_visuals
    from public.assessment_questions q
    where q.id=new.source_question_id;

    if found then
      new.visual_content:=coalesce(source_visuals,'[]'::jsonb);
    else
      new.visual_content:=coalesce(new.visual_content,'[]'::jsonb);
    end if;
  else
    new.visual_content:=coalesce(new.visual_content,'[]'::jsonb);
  end if;

  if jsonb_typeof(new.visual_content) is distinct from 'array' then
    raise exception 'Attempt question visuals must be a JSON array';
  end if;
  return new;
end;
$$;

revoke all on function private.copy_assessment_question_visuals() from public,anon,authenticated;

create or replace function private.start_assessment_attempt(target_schedule uuid)
returns uuid
language plpgsql
security definer
set search_path=''
as $$
declare
  v_enrollment_id uuid;
  schedule_row public.assessment_test_schedules;
  test_row public.assessment_tests;
  existing_id uuid;
  attempt_number_value integer;
  result_id uuid;
  expiry timestamptz;
  section_row public.assessment_test_sections;
  placement_row public.assessment_test_questions;
  question_row public.assessment_questions;
  key_row public.assessment_question_keys;
  option_row record;
  payload jsonb;
  snapshot_question_id uuid;
  section_pos integer:=0;
  question_pos integer:=0;
  option_pos integer:=0;
  qtype public.assessment_question_type;
  qprompt text;
  qsubject uuid;
  qexplanation text;
  qvisuals jsonb;
  answer_text text;
  numeric_answer numeric;
  tolerance numeric;
begin
  if not private.is_active_user() then
    raise exception 'Inactive account';
  end if;

  select * into schedule_row
  from public.assessment_test_schedules
  where id=target_schedule;

  if schedule_row.id is null or not schedule_row.is_active or schedule_row.deleted_at is not null then
    raise exception 'Test schedule unavailable';
  end if;
  if now()<schedule_row.opens_at then
    raise exception 'This test has not opened yet';
  end if;
  if now()>=schedule_row.closes_at then
    raise exception 'This test is closed. Use a practice reattempt instead.';
  end if;

  select * into test_row
  from public.assessment_tests
  where id=schedule_row.test_id;

  if test_row.id is null or test_row.status<>'published'::public.academic_content_status then
    raise exception 'Test unavailable';
  end if;

  v_enrollment_id:=private.get_student_schedule_enrollment(target_schedule,auth.uid());
  if v_enrollment_id is null then
    raise exception 'This test is not assigned to your enrollment';
  end if;

  -- Serialize attempt creation so two start requests cannot pass the limit check.
  perform pg_advisory_xact_lock(
    hashtextextended(target_schedule::text || ':' || v_enrollment_id::text,0)
  );

  update public.assessment_attempts
  set status='expired'::public.assessment_attempt_status
  where schedule_id=target_schedule
    and enrollment_id=v_enrollment_id
    and status='in_progress'::public.assessment_attempt_status
    and expires_at<=now();

  select id into existing_id
  from public.assessment_attempts
  where schedule_id=target_schedule
    and enrollment_id=v_enrollment_id
    and status='in_progress'::public.assessment_attempt_status
    and expires_at>now()
  order by attempt_number desc
  limit 1;

  if existing_id is not null then
    return existing_id;
  end if;

  select coalesce(max(attempt_number),0) into attempt_number_value
  from public.assessment_attempts
  where schedule_id=target_schedule
    and enrollment_id=v_enrollment_id
    and is_practice=false;

  if attempt_number_value>=test_row.max_attempts then
    select id into existing_id
    from public.assessment_attempts
    where schedule_id=target_schedule
      and enrollment_id=v_enrollment_id
      and is_practice=false
      and status in (
        'submitted'::public.assessment_attempt_status,
        'expired'::public.assessment_attempt_status
      )
    order by attempt_number desc
    limit 1;

    if existing_id is not null then
      return existing_id;
    end if;
    raise exception 'Maximum attempts reached';
  end if;

  expiry:=schedule_row.closes_at;
  if test_row.duration_minutes is not null then
    expiry:=least(expiry,now()+make_interval(mins=>test_row.duration_minutes));
  end if;

  insert into public.assessment_attempts(schedule_id,enrollment_id,attempt_number,expires_at)
  values(target_schedule,v_enrollment_id,attempt_number_value+1,expiry)
  returning id into result_id;

  for section_row in
    select *
    from public.assessment_test_sections
    where test_id=test_row.id
    order by position
  loop
    question_pos:=0;

    for placement_row in
      select tq.*
      from public.assessment_test_questions tq
      where tq.section_id=section_row.id
      order by case
        when test_row.shuffle_questions then random()
        else tq.position::double precision
      end
    loop
      payload:=placement_row.test_only_question;
      answer_text:=null;
      numeric_answer:=null;
      tolerance:=0;
      qvisuals:='[]'::jsonb;

      if placement_row.question_id is not null then
        select * into question_row
        from public.assessment_questions
        where id=placement_row.question_id;

        if question_row.id is null then
          raise exception 'A question in this test is no longer available';
        end if;

        select * into key_row
        from public.assessment_question_keys
        where question_id=placement_row.question_id;

        qtype:=question_row.question_type;
        qprompt:=question_row.prompt;
        qsubject:=coalesce(section_row.subject_id,question_row.subject_id);
        qexplanation:=question_row.explanation;
        qvisuals:=coalesce(question_row.visual_content,'[]'::jsonb);
        answer_text:=key_row.answer_text;
        numeric_answer:=key_row.numeric_answer;
        tolerance:=coalesce(key_row.numeric_tolerance,0);
      else
        if jsonb_typeof(payload) is distinct from 'object' then
          raise exception 'A test-only question is missing its question data';
        end if;

        qtype:=(payload->>'question_type')::public.assessment_question_type;
        qprompt:=payload->>'prompt';
        qsubject:=section_row.subject_id;
        qexplanation:=payload->>'explanation';
        answer_text:=payload->>'answer_text';
        qvisuals:=coalesce(payload->'visual_content','[]'::jsonb);

        begin
          numeric_answer:=nullif(payload->>'numeric_answer','')::numeric;
          tolerance:=coalesce(nullif(payload->>'numeric_tolerance','')::numeric,0);
        exception
          when invalid_text_representation or numeric_value_out_of_range then
            raise exception 'Numeric answer or tolerance is outside the supported range';
        end;
      end if;

      if jsonb_typeof(qvisuals) is distinct from 'array' then
        raise exception 'Question visuals must be a JSON array';
      end if;

      insert into public.assessment_attempt_questions(
        attempt_id,source_question_id,source_kind,subject_id,
        section_title,section_position,question_position,question_type,
        prompt,explanation,explanation_snapshot,visual_content,
        marks,negative_marks,answer_text_key,numeric_answer_key,numeric_tolerance
      )
      values(
        result_id,
        coalesce(placement_row.question_id,placement_row.id),
        case when placement_row.question_id is null then 'test_only' else 'question_bank' end,
        qsubject,
        section_row.title,section_pos,question_pos,qtype,
        qprompt,qexplanation,qexplanation,qvisuals,
        placement_row.marks,placement_row.negative_marks,answer_text,numeric_answer,tolerance
      )
      returning id into snapshot_question_id;

      option_pos:=0;
      if placement_row.question_id is not null then
        for option_row in
          select *
          from public.assessment_question_options
          where question_id=placement_row.question_id
          order by case
            when test_row.shuffle_options then random()
            else position::double precision
          end
        loop
          insert into public.assessment_attempt_options(attempt_question_id,option_text,position,is_correct)
          values(snapshot_question_id,option_row.option_text,option_pos,option_row.is_correct);
          option_pos:=option_pos+1;
        end loop;
      else
        for option_row in
          select value as option
          from jsonb_array_elements(coalesce(payload->'options','[]'::jsonb))
          order by case
            when test_row.shuffle_options then random()
            else coalesce(nullif(value->>'position','')::integer,0)::double precision
          end
        loop
          insert into public.assessment_attempt_options(attempt_question_id,option_text,position,is_correct)
          values(
            snapshot_question_id,
            option_row.option->>'text',
            option_pos,
            coalesce((option_row.option->>'is_correct')::boolean,false)
          );
          option_pos:=option_pos+1;
        end loop;
      end if;

      question_pos:=question_pos+1;
    end loop;

    section_pos:=section_pos+1;
  end loop;

  if not exists(
    select 1
    from public.assessment_attempt_questions
    where attempt_id=result_id
  ) then
    raise exception 'Test has no questions';
  end if;

  return result_id;
end;
$$;

revoke all on function private.start_assessment_attempt(uuid) from public,anon;
grant execute on function private.start_assessment_attempt(uuid) to authenticated;

create or replace function private.get_my_assessment_activity(target_batch uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path=''
as $$
declare
  payload jsonb;
begin
  if not private.is_active_user() or not private.has_batch_access(target_batch) then
    raise exception 'Batch access required';
  end if;

  select jsonb_build_object(
    'attempts',coalesce((
      select jsonb_agg(jsonb_build_object(
        'id',r.id,
        'schedule_id',r.schedule_id,
        'test_title',r.test_title,
        'status',r.status,
        'is_practice',r.is_practice,
        'submitted_at',r.submitted_at,
        'created_at',r.created_at,
        'attempt_number',r.attempt_number,
        'score',case when r.result_released then r.score else null end,
        'max_score',case when r.result_released then r.max_score else null end,
        'result_released',r.result_released
      ) order by r.created_at desc)
      from (
        select a.id,a.schedule_id,t.title as test_title,a.status::text as status,
          a.is_practice,a.submitted_at,a.created_at,a.attempt_number,a.score,a.max_score,
          (a.status in (
            'submitted'::public.assessment_attempt_status,
            'expired'::public.assessment_attempt_status
          ) and coalesce(private.assessment_result_is_released(a.id),false)) as result_released
        from public.assessment_attempts a
        join public.enrollments e on e.id=a.enrollment_id
        join public.assessment_test_schedules s on s.id=a.schedule_id
        join public.assessment_tests t on t.id=s.test_id
        where e.student_id=auth.uid()
          and e.batch_id=target_batch
        order by a.created_at desc
        limit 500
      ) r
    ),'[]'::jsonb),
    'sections',coalesce((
      select jsonb_agg(jsonb_build_object(
        'section_title',x.section_title,
        'questions',x.questions,
        'answered',x.answered,
        'correct',x.correct,
        'score',x.score,
        'max_score',x.max_score,
        'accuracy_percentage',case when x.answered>0 then round(x.correct::numeric/x.answered*100,2) else 0 end,
        'score_percentage',case when x.max_score<>0 then round(x.score/x.max_score*100,2) else 0 end
      ) order by x.section_title)
      from (
        select coalesce(nullif(trim(aq.section_title),''),'General') as section_title,
          count(*) as questions,
          count(*) filter(where aq.was_answered is true) as answered,
          count(*) filter(where aq.is_correct is true) as correct,
          coalesce(sum(aq.awarded_score),0) as score,
          coalesce(sum(aq.marks),0) as max_score
        from public.assessment_attempt_questions aq
        join public.assessment_attempts a on a.id=aq.attempt_id
        join public.enrollments e on e.id=a.enrollment_id
        join public.assessment_test_schedules s on s.id=a.schedule_id
        join public.assessment_tests t on t.id=s.test_id
        where e.student_id=auth.uid()
          and e.batch_id=target_batch
          and a.score is not null
          and a.status in (
            'submitted'::public.assessment_attempt_status,
            'expired'::public.assessment_attempt_status
          )
          and private.assessment_result_is_released(a.id)
        group by coalesce(nullif(trim(aq.section_title),''),'General')
      ) x
    ),'[]'::jsonb)
  ) into payload;

  return coalesce(payload,'{"attempts":[],"sections":[]}'::jsonb);
end;
$$;

revoke all on function private.get_my_assessment_activity(uuid) from public,anon;
grant execute on function private.get_my_assessment_activity(uuid) to authenticated;

create or replace function public.get_my_assessment_activity(target_batch uuid)
returns jsonb
language sql
stable
security invoker
set search_path=''
as $$
  select private.get_my_assessment_activity(target_batch);
$$;

revoke all on function public.get_my_assessment_activity(uuid) from public,anon;
grant execute on function public.get_my_assessment_activity(uuid) to authenticated;
