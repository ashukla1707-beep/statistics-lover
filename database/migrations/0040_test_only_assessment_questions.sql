-- Test-only questions are stored on their placement, never in the reusable Question Bank.
-- Answer keys remain in staff-only assessment_test_questions and are copied into private attempt snapshots.
alter table public.assessment_test_questions alter column question_id drop not null;
alter table public.assessment_test_questions
  add column test_only_question jsonb,
  add constraint assessment_test_questions_source_check check (
    (question_id is not null and test_only_question is null)
    or (question_id is null and test_only_question is not null)
  );

drop trigger if exists assessment_test_questions_validate on public.assessment_test_questions;
create or replace function private.validate_assessment_test_question()
returns trigger language plpgsql security definer set search_path='' as $$
declare section_subject uuid; question_subject uuid; question_status public.academic_content_status;
  payload jsonb;
begin
  select s.subject_id into section_subject from public.assessment_test_sections s where s.id=new.section_id;
  if section_subject is null then raise exception 'Test section not found'; end if;
  if new.question_id is not null then
    if new.test_only_question is not null then raise exception 'Choose one question source'; end if;
    select subject_id,status into question_subject,question_status from public.assessment_questions where id=new.question_id;
    if section_subject is distinct from question_subject then raise exception 'Question subject must match the section subject'; end if;
    if question_status='archived'::public.academic_content_status then raise exception 'Archived questions cannot be added to a test'; end if;
  else
    payload:=new.test_only_question;
    if jsonb_typeof(payload)<>'object'
      or coalesce(length(trim(payload->>'prompt')),0)<2
      or length(payload->>'prompt')>10000
      or coalesce(length(payload->>'explanation'),0)>12000
      or coalesce(payload->>'question_type','') not in ('single_choice','multiple_choice','numeric','short_text')
      then raise exception 'Invalid test-only question'; end if;
    if coalesce((payload->>'question_type') in ('single_choice','multiple_choice'),false) then
      if jsonb_typeof(payload->'options') is distinct from 'array' then
        raise exception 'Choice questions require an options array'; end if;
      if jsonb_array_length(payload->'options')<2 then
        raise exception 'Choice questions require at least two options'; end if;
      if exists(select 1 from jsonb_array_elements(payload->'options') o where coalesce(length(trim(o->>'text')),0)<1 or length(o->>'text')>5000) then
        raise exception 'Option text must contain between 1 and 5000 characters'; end if;
      if not exists(select 1 from jsonb_array_elements(payload->'options') o where coalesce((o->>'is_correct')::boolean,false)) then
        raise exception 'Choice questions require a correct answer'; end if;
      if payload->>'question_type'='single_choice' and
        (select count(*) from jsonb_array_elements(payload->'options') o where coalesce((o->>'is_correct')::boolean,false))<>1 then
        raise exception 'Single-choice questions must have exactly one correct option'; end if;
    elsif payload->>'question_type'='numeric' and nullif(payload->>'numeric_answer','') is null then
      raise exception 'Numeric questions require an answer';
    elsif payload->>'question_type'='numeric' and coalesce(nullif(payload->>'numeric_tolerance','')::numeric,0)<0 then
      raise exception 'Numeric tolerance cannot be negative';
    elsif payload->>'question_type'='short_text' and nullif(trim(payload->>'answer_text'),'') is null then
      raise exception 'Short-text questions require an answer';
    elsif payload->>'question_type'='short_text' and length(payload->>'answer_text')>5000 then
      raise exception 'Expected answer is too long';
    end if;
  end if;
  return new;
end;
$$;
revoke all on function private.validate_assessment_test_question() from public;
create trigger assessment_test_questions_validate
before insert or update of section_id,question_id,test_only_question on public.assessment_test_questions
for each row execute function private.validate_assessment_test_question();

create or replace function private.save_assessment_test(
  target_test uuid,target_batch uuid,target_scope public.assessment_test_scope,target_subject uuid,target_title text,
  target_description text,target_instructions text,target_status public.academic_content_status,target_duration_minutes integer,
  target_max_attempts integer,target_shuffle_questions boolean,target_shuffle_options boolean,target_sections jsonb
)
returns uuid language plpgsql security definer set search_path='' as $$
declare result_id uuid; section_item jsonb; question_item jsonb; section_id uuid; section_count integer:=0; question_count integer:=0;
begin
  if not private.is_active_user() then raise exception 'Inactive account'; end if;
  if not (
    private.has_any_role(array['content_manager','admin','owner']::public.app_role[])
    or (target_scope='batch'::public.assessment_test_scope and private.has_teacher_batch_manage_access(target_batch))
    or (target_scope='subject'::public.assessment_test_scope and private.has_teacher_subject_access(target_subject))
  ) then raise exception 'Not authorized for this test scope'; end if;
  if target_test is null then
    insert into public.assessment_tests(batch_id,scope,subject_id,title,description,instructions,status,duration_minutes,max_attempts,shuffle_questions,shuffle_options)
    values(target_batch,target_scope,case when target_scope='subject'::public.assessment_test_scope then target_subject else null end,
      trim(target_title),nullif(trim(target_description),''),nullif(trim(target_instructions),''),target_status,target_duration_minutes,
      target_max_attempts,target_shuffle_questions,target_shuffle_options) returning id into result_id;
  else
    if not exists(select 1 from public.assessment_tests t where t.id=target_test and (
      private.has_any_role(array['content_manager','admin','owner']::public.app_role[]) or private.has_teacher_test_access(t.id)
    )) then raise exception 'Test not found or not authorized'; end if;
    update public.assessment_tests set batch_id=target_batch,scope=target_scope,
      subject_id=case when target_scope='subject'::public.assessment_test_scope then target_subject else null end,
      title=trim(target_title),description=nullif(trim(target_description),''),instructions=nullif(trim(target_instructions),''),
      status=target_status,duration_minutes=target_duration_minutes,max_attempts=target_max_attempts,
      shuffle_questions=target_shuffle_questions,shuffle_options=target_shuffle_options where id=target_test;
    result_id:=target_test;
  end if;
  delete from public.assessment_test_sections where test_id=result_id;
  if jsonb_typeof(coalesce(target_sections,'[]'::jsonb))<>'array' then raise exception 'Sections must be an array'; end if;
  for section_item in select * from jsonb_array_elements(coalesce(target_sections,'[]'::jsonb)) loop
    insert into public.assessment_test_sections(test_id,subject_id,title,instructions,position,duration_minutes)
    values(result_id,(section_item->>'subject_id')::uuid,trim(coalesce(section_item->>'title','Section')),
      nullif(trim(coalesce(section_item->>'instructions','')),''),coalesce((section_item->>'position')::integer,section_count),
      nullif(section_item->>'duration_minutes','')::integer) returning id into section_id;
    section_count:=section_count+1;
    for question_item in select * from jsonb_array_elements(coalesce(section_item->'questions','[]'::jsonb)) loop
      insert into public.assessment_test_questions(section_id,question_id,test_only_question,position,marks,negative_marks)
      values(section_id,nullif(question_item->>'question_id','')::uuid,nullif(question_item->'test_only_question','null'::jsonb),
        coalesce((question_item->>'position')::integer,question_count),(question_item->>'marks')::numeric,
        coalesce((question_item->>'negative_marks')::numeric,0));
      question_count:=question_count+1;
    end loop;
  end loop;
  if target_status='published'::public.academic_content_status then
    if section_count<1 then raise exception 'Published tests require at least one section'; end if;
    if not exists(select 1 from public.assessment_test_sections s join public.assessment_test_questions tq on tq.section_id=s.id where s.test_id=result_id)
    then raise exception 'Published tests require at least one question'; end if;
  end if;
  return result_id;
end;
$$;
revoke all on function private.save_assessment_test(uuid,uuid,public.assessment_test_scope,uuid,text,text,text,public.academic_content_status,integer,integer,boolean,boolean,jsonb) from public;
grant execute on function private.save_assessment_test(uuid,uuid,public.assessment_test_scope,uuid,text,text,text,public.academic_content_status,integer,integer,boolean,boolean,jsonb) to authenticated;

-- Attempt snapshots retain a stable source identifier but also store an explicit source kind.
alter table public.assessment_attempt_questions
  add column source_kind text not null default 'question_bank',
  add column explanation text;
alter table public.assessment_attempt_questions
  add constraint assessment_attempt_questions_source_kind_check check (source_kind in ('question_bank','test_only')),
  add constraint assessment_attempt_questions_explanation_length check (explanation is null or char_length(explanation) <= 12000);

create or replace function private.start_assessment_attempt(target_schedule uuid)
returns uuid language plpgsql security definer set search_path='' as $$
declare
  v_enrollment_id uuid; schedule_row public.assessment_test_schedules; test_row public.assessment_tests;
  existing_id uuid; attempt_count integer; result_id uuid; expiry timestamptz;
  section_row public.assessment_test_sections; placement_row public.assessment_test_questions;
  question_row public.assessment_questions; key_row public.assessment_question_keys; option_row record;
  payload jsonb; snapshot_question_id uuid; section_pos integer:=0; question_pos integer:=0; option_pos integer:=0;
  qtype public.assessment_question_type; qprompt text; qsubject uuid; qexplanation text; answer_text text; numeric_answer numeric; tolerance numeric;
begin
  if not private.is_active_user() then raise exception 'Inactive account'; end if;
  select * into schedule_row from public.assessment_test_schedules where id=target_schedule;
  if schedule_row.id is null or not schedule_row.is_active then raise exception 'Test schedule unavailable'; end if;
  if now()<schedule_row.opens_at then raise exception 'This test has not opened yet'; end if;
  if now()>=schedule_row.closes_at then raise exception 'This test is closed'; end if;
  select * into test_row from public.assessment_tests where id=schedule_row.test_id;
  if test_row.id is null or test_row.status<>'published'::public.academic_content_status then raise exception 'Test unavailable'; end if;
  v_enrollment_id:=private.get_student_schedule_enrollment(target_schedule,auth.uid());
  if v_enrollment_id is null then raise exception 'This test is not assigned to your enrollment'; end if;
  update public.assessment_attempts set status='expired'::public.assessment_attempt_status
  where schedule_id=target_schedule and enrollment_id=v_enrollment_id and status='in_progress'::public.assessment_attempt_status and expires_at<=now();
  select id into existing_id from public.assessment_attempts where schedule_id=target_schedule and enrollment_id=v_enrollment_id
    and status='in_progress'::public.assessment_attempt_status and expires_at>now() order by attempt_number desc limit 1;
  if existing_id is not null then return existing_id; end if;
  select count(*) into attempt_count from public.assessment_attempts where schedule_id=target_schedule and enrollment_id=v_enrollment_id;
  if attempt_count>=test_row.max_attempts then raise exception 'Maximum attempts reached'; end if;
  expiry:=schedule_row.closes_at;
  if test_row.duration_minutes is not null then expiry:=least(expiry,now()+make_interval(mins=>test_row.duration_minutes)); end if;
  insert into public.assessment_attempts(schedule_id,enrollment_id,attempt_number,expires_at)
    values(target_schedule,v_enrollment_id,attempt_count+1,expiry) returning id into result_id;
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
        begin
        numeric_answer:=nullif(payload->>'numeric_answer','')::numeric;
        tolerance:=coalesce(nullif(payload->>'numeric_tolerance','')::numeric,0);
      exception
        when invalid_text_representation or numeric_value_out_of_range then
          raise exception 'Numeric answer or tolerance is outside the supported range';
      end;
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
revoke all on function private.start_assessment_attempt(uuid) from public;
grant execute on function private.start_assessment_attempt(uuid) to authenticated;
