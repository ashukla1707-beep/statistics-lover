-- Make assessment test sections independent of academic subjects.
alter table public.assessment_test_sections alter column subject_id drop not null;

create or replace function private.validate_assessment_test_section()
returns trigger language plpgsql security definer set search_path='' as $$
declare test_row public.assessment_tests;
begin
  select * into test_row from public.assessment_tests where id=new.test_id;
  if test_row.id is null then raise exception 'Test not found'; end if;
  if test_row.scope='subject'::public.assessment_test_scope then
    if new.subject_id is distinct from test_row.subject_id then raise exception 'Subject-scoped test sections must use the test subject'; end if;
    if not exists(select 1 from public.subjects s where s.id=new.subject_id and s.batch_id=test_row.batch_id) then raise exception 'Section subject does not belong to the test batch'; end if;
  elsif new.subject_id is not null and not exists(select 1 from public.subjects s where s.id=new.subject_id and s.batch_id=test_row.batch_id) then
    raise exception 'Section subject does not belong to the test batch';
  end if;
  return new;
end;
$$;
revoke all on function private.validate_assessment_test_section() from public;

create or replace function private.validate_assessment_test_question()
returns trigger language plpgsql security definer set search_path='' as $$
declare section_subject uuid; question_status public.academic_content_status; payload jsonb;
begin
  select s.subject_id into section_subject from public.assessment_test_sections s where s.id=new.section_id;
  if not found then raise exception 'Test section not found'; end if;
  if new.question_id is not null then
    if new.test_only_question is not null then raise exception 'Choose one question source'; end if;
    select q.status into question_status from public.assessment_questions q where q.id=new.question_id;
    if question_status is null then raise exception 'Question not found'; end if;
    if question_status='archived'::public.academic_content_status then raise exception 'Archived questions cannot be added to a test'; end if;
    if section_subject is not null and not exists(select 1 from public.assessment_questions q where q.id=new.question_id and q.subject_id=section_subject) then
      raise exception 'Question subject must match the section subject';
    end if;
    return new;
  end if;
  payload:=new.test_only_question;
  if jsonb_typeof(payload) is distinct from 'object' or coalesce(length(trim(payload->>'prompt')),0)<2
     or length(payload->>'prompt')>10000 or length(payload->>'explanation')>12000
     or coalesce(payload->>'question_type','') not in ('single_choice','multiple_choice','numeric','short_text') then
    raise exception 'Invalid test-only question';
  end if;
  return new;
end;
$$;
revoke all on function private.validate_assessment_test_question() from public;
drop trigger if exists assessment_test_questions_validate on public.assessment_test_questions;
create trigger assessment_test_questions_validate before insert or update of section_id,question_id,test_only_question
on public.assessment_test_questions for each row execute function private.validate_assessment_test_question();
