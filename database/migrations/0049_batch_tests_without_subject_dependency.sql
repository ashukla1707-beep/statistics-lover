-- Batch-scoped assessments do not require a subject. Keep subject-scoped
-- legacy assessments constrained, while allowing batch-wide sections to use
-- reusable questions from any course/batch/subject.
alter table public.assessment_test_sections alter column subject_id drop not null;
alter table public.assessment_test_questions alter column question_id drop not null;
alter table public.assessment_test_questions add column if not exists test_only_question jsonb;
do $ begin
  if not exists(select 1 from pg_constraint where conname='assessment_test_questions_source_check' and conrelid='public.assessment_test_questions'::regclass) then
    alter table public.assessment_test_questions add constraint assessment_test_questions_source_check check (
      (question_id is not null and test_only_question is null) or (question_id is null and test_only_question is not null)
    );
  end if;
end $;

create or replace function private.validate_assessment_test_question()
returns trigger
language plpgsql
security definer
set search_path=''
as $$
declare
  section_subject uuid;
  question_subject uuid;
  question_status public.academic_content_status;
  payload jsonb;
  question_type text;
  option_item jsonb;
  correct_count integer := 0;
  option_count integer := 0;
  numeric_answer_text text;
  tolerance_text text;
begin
  select s.subject_id into section_subject
  from public.assessment_test_sections s
  where s.id = new.section_id;

  if not found then
    raise exception 'Test section not found';
  end if;

  if new.question_id is not null then
    if new.test_only_question is not null then
      raise exception 'Choose one question source';
    end if;

    select q.subject_id, q.status
      into question_subject, question_status
    from public.assessment_questions q
    where q.id = new.question_id;

    if section_subject is not null and section_subject is distinct from question_subject then
      raise exception 'Question subject must match the section subject';
    end if;
    if question_status = 'archived'::public.academic_content_status then
      raise exception 'Archived questions cannot be added to a test';
    end if;
    return new;
  end if;

  payload := new.test_only_question;
  if jsonb_typeof(payload) is distinct from 'object' then
    raise exception 'Test-only question must be an object';
  end if;

  question_type := payload->>'question_type';
  if question_type is null or question_type not in ('single_choice','multiple_choice','numeric','short_text') then
    raise exception 'Unsupported test-only question type';
  end if;

  if jsonb_typeof(payload->'prompt') is distinct from 'string'
     or coalesce(length(trim(payload->>'prompt')), 0) < 2
     or length(payload->>'prompt') > 10000 then
    raise exception 'Question prompt must contain between 2 and 10000 characters';
  end if;
  if payload ? 'explanation' and jsonb_typeof(payload->'explanation') not in ('string','null') then
    raise exception 'Question explanation must be text';
  end if;
  if length(payload->>'explanation') > 12000 then
    raise exception 'Question explanation is too long';
  end if;

  if question_type in ('single_choice','multiple_choice') then
    if jsonb_typeof(payload->'options') is distinct from 'array' then
      raise exception 'Choice questions require an options array';
    end if;
    option_count := jsonb_array_length(payload->'options');
    if option_count < 2 or option_count > 1000 then
      raise exception 'Choice questions require between 2 and 1000 options';
    end if;

    for option_item in select value from jsonb_array_elements(payload->'options')
    loop
      if jsonb_typeof(option_item) is distinct from 'object'
         or coalesce(length(trim(option_item->>'text')), 0) < 1
         or length(option_item->>'text') > 5000 then
        raise exception 'Option text must contain between 1 and 5000 characters';
      end if;
      if option_item ? 'is_correct' and jsonb_typeof(option_item->'is_correct') is distinct from 'boolean' then
        raise exception 'Option correctness must be boolean';
      end if;
      if coalesce((option_item->>'is_correct')::boolean, false) then
        correct_count := correct_count + 1;
      end if;
    end loop;

    if correct_count < 1 then
      raise exception 'Choice questions require at least one correct answer';
    end if;
    if question_type = 'single_choice' and correct_count <> 1 then
      raise exception 'Single-choice questions must have exactly one correct option';
    end if;

  elsif question_type = 'numeric' then
    numeric_answer_text := payload->>'numeric_answer';
    tolerance_text := nullif(payload->>'numeric_tolerance','');

    if numeric_answer_text is null
       or numeric_answer_text !~ '^[+-]?([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][+-]?[0-9]+)?$' then
      raise exception 'Numeric questions require a valid numeric answer';
    end if;
    if tolerance_text is not null
       and tolerance_text !~ '^[+]?(0*([0-9]+([.][0-9]*)?|[.][0-9]+))([eE][+]?[0-9]+)?$' then
      raise exception 'Numeric tolerance must be a non-negative number';
    end if;
    if tolerance_text is not null then
      begin
        if tolerance_text::numeric < 0 then
          raise exception 'Numeric tolerance cannot be negative';
        end if;
        perform numeric_answer_text::numeric;
      exception
        when numeric_value_out_of_range or invalid_text_representation then
          raise exception 'Numeric answer or tolerance is outside the supported range';
      end;
    else
      begin
        perform numeric_answer_text::numeric;
      exception
        when numeric_value_out_of_range or invalid_text_representation then
          raise exception 'Numeric answer is outside the supported range';
      end;
    end if;

  elsif question_type = 'short_text' then
    if nullif(trim(payload->>'answer_text'), '') is null then
      raise exception 'Short-text questions require an answer';
    end if;
    if length(payload->>'answer_text') > 5000 then
      raise exception 'Expected answer is too long';
    end if;
  end if;

  return new;
end;
$$;

revoke all on function private.validate_assessment_test_question() from public;

drop trigger if exists assessment_test_questions_validate on public.assessment_test_questions;
create trigger assessment_test_questions_validate
before insert or update of section_id, question_id, test_only_question
on public.assessment_test_questions
for each row execute function private.validate_assessment_test_question();

-- Defense in depth: answer-bearing placement and snapshot tables remain staff-readable only.
-- Student attempt delivery/review continues exclusively through the guarded RPC functions.
drop policy if exists assessment_test_questions_read_staff on public.assessment_test_questions;
create policy assessment_test_questions_read_staff
on public.assessment_test_questions
for select to authenticated
using (
  (select private.is_active_user())
  and exists (
    select 1
    from public.assessment_test_sections s
    where s.id = section_id
      and (
        (select private.has_any_role(array['content_manager','admin','owner']::public.app_role[]))
        or private.has_teacher_test_access(s.test_id)
      )
  )
);

drop policy if exists assessment_attempt_questions_read_staff on public.assessment_attempt_questions;
create policy assessment_attempt_questions_read_staff
on public.assessment_attempt_questions
for select to authenticated
using (
  (select private.is_active_user())
  and private.has_staff_attempt_access(attempt_id)
);

drop policy if exists assessment_attempt_options_read_staff on public.assessment_attempt_options;
create policy assessment_attempt_options_read_staff
on public.assessment_attempt_options
for select to authenticated
using (
  (select private.is_active_user())
  and exists (
    select 1 from public.assessment_attempt_questions aq
    where aq.id = attempt_question_id
      and private.has_staff_attempt_access(aq.attempt_id)
  )
);

drop policy if exists assessment_attempt_answers_read_staff on public.assessment_attempt_answers;
create policy assessment_attempt_answers_read_staff
on public.assessment_attempt_answers
for select to authenticated
using (
  (select private.is_active_user())
  and exists (
    select 1 from public.assessment_attempt_questions aq
    where aq.id = attempt_question_id
      and private.has_staff_attempt_access(aq.attempt_id)
  )
);
