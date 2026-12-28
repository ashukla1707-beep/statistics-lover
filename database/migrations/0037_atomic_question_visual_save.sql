create or replace function public.save_assessment_question_with_visuals(
  target_question uuid,
  target_subject uuid,
  target_module uuid,
  target_lecture uuid,
  target_type public.assessment_question_type,
  target_difficulty public.assessment_difficulty,
  target_source public.assessment_question_source,
  target_source_label text,
  target_source_year integer,
  target_prompt text,
  target_explanation text,
  target_marks numeric,
  target_negative_marks numeric,
  target_status public.academic_content_status,
  target_options jsonb,
  target_answer_text text,
  target_numeric_answer numeric,
  target_numeric_tolerance numeric,
  target_visual_content jsonb
)
returns uuid
language plpgsql
volatile
security invoker
set search_path=''
as $$
declare
  saved_question_id uuid;
begin
  if jsonb_typeof(coalesce(target_visual_content,'[]'::jsonb)) <> 'array' then
    raise exception 'Question visual content must be an array';
  end if;

  saved_question_id := private.save_assessment_question(
    target_question,target_subject,target_module,target_lecture,target_type,target_difficulty,target_source,
    target_source_label,target_source_year,target_prompt,target_explanation,target_marks,target_negative_marks,
    target_status,target_options,target_answer_text,target_numeric_answer,target_numeric_tolerance
  );

  update public.assessment_questions
  set visual_content=coalesce(target_visual_content,'[]'::jsonb)
  where id=saved_question_id;

  return saved_question_id;
end;
$$;

revoke all on function public.save_assessment_question_with_visuals(
  uuid,uuid,uuid,uuid,public.assessment_question_type,public.assessment_difficulty,
  public.assessment_question_source,text,integer,text,text,numeric,numeric,
  public.academic_content_status,jsonb,text,numeric,numeric,jsonb
) from public;

grant execute on function public.save_assessment_question_with_visuals(
  uuid,uuid,uuid,uuid,public.assessment_question_type,public.assessment_difficulty,
  public.assessment_question_source,text,integer,text,text,numeric,numeric,
  public.academic_content_status,jsonb,text,numeric,numeric,jsonb
) to authenticated;
