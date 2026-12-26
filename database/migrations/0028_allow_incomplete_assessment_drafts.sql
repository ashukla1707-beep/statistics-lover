-- Allow incomplete draft questions while keeping published answer shapes strict.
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

  if qstatus<>'published'::public.academic_content_status then
    return;
  end if;

  if qtype='single_choice'::public.assessment_question_type and (option_count<2 or correct_count<>1) then
    raise exception 'Published single-choice questions require at least two options and exactly one correct option';
  elsif qtype='multiple_choice'::public.assessment_question_type and (option_count<2 or correct_count<1) then
    raise exception 'Published multiple-choice questions require at least two options and at least one correct option';
  elsif qtype='numeric'::public.assessment_question_type and (key_row.question_id is null or key_row.numeric_answer is null) then
    raise exception 'Published numeric questions require a numeric answer key';
  elsif qtype='short_text'::public.assessment_question_type and (key_row.question_id is null or nullif(trim(key_row.answer_text),'') is null) then
    raise exception 'Published descriptive questions require a text answer key';
  end if;
end;
$$;
