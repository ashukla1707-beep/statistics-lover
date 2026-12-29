-- Allow incomplete answer keys on draft questions. Publishing still requires a complete key.
create or replace function private.validate_assessment_question_answer_shape(target_question uuid)
returns void language plpgsql security definer set search_path='' as $$
declare
  qtype public.assessment_question_type;
  qstatus public.academic_content_status;
  option_count integer;
  correct_count integer;
  key_row public.assessment_question_keys;
begin
  select question_type,status into qtype,qstatus
  from public.assessment_questions where id=target_question;
  if qtype is null then raise exception 'Question not found'; end if;

  select count(*),count(*) filter(where is_correct)
  into option_count,correct_count
  from public.assessment_question_options where question_id=target_question;
  select * into key_row from public.assessment_question_keys where question_id=target_question;

  if qtype='single_choice'::public.assessment_question_type then
    if option_count<2 then raise exception 'Choice questions require at least two options'; end if;
    if qstatus<>'draft'::public.academic_content_status and correct_count<>1 then
      raise exception 'Published single-choice questions require exactly one correct option';
    end if;
    if qstatus='draft'::public.academic_content_status and correct_count>1 then
      raise exception 'Single-choice drafts can have at most one correct option';
    end if;
  elsif qtype='multiple_choice'::public.assessment_question_type then
    if option_count<2 then raise exception 'Choice questions require at least two options'; end if;
    if qstatus<>'draft'::public.academic_content_status and correct_count<1 then
      raise exception 'Published multiple-choice questions require at least one correct option';
    end if;
  elsif qtype='numeric'::public.assessment_question_type and qstatus<>'draft'::public.academic_content_status
    and (key_row.question_id is null or key_row.numeric_answer is null) then
    raise exception 'Published numeric questions require a numeric answer key';
  elsif qtype='short_text'::public.assessment_question_type and qstatus<>'draft'::public.academic_content_status
    and (key_row.question_id is null or nullif(trim(key_row.answer_text),'') is null) then
    raise exception 'Published short-text questions require a text answer key';
  end if;
end;
$$;
revoke all on function private.validate_assessment_question_answer_shape(uuid) from public;
grant execute on function private.validate_assessment_question_answer_shape(uuid) to authenticated;
