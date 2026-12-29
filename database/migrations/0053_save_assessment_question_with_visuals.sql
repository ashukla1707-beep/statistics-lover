-- Save question metadata and its structured visual payload in one transaction.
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
security definer
set search_path=''
as $$
declare
  saved_question_id uuid;
  visual_item jsonb;
  visual_kind text;
  visual_source text;
begin
  if jsonb_typeof(coalesce(target_visual_content,'[]'::jsonb))<>'array' then
    raise exception 'Question visuals must be an array';
  end if;
  if jsonb_array_length(coalesce(target_visual_content,'[]'::jsonb))>30 then
    raise exception 'A question can contain at most 30 visual items';
  end if;

  for visual_item in select * from jsonb_array_elements(coalesce(target_visual_content,'[]'::jsonb)) loop
    if jsonb_typeof(visual_item)<>'object' then
      raise exception 'Each question visual must be an object';
    end if;
    visual_kind:=visual_item->>'kind';
    visual_source:=visual_item->>'source';
    if visual_kind='image' then
      if visual_source is null or length(visual_source)>4096
        or not (left(visual_source,8)='https://'
          or left(visual_source,10)='storage://') then
        raise exception 'Question image source must be an HTTPS URL or a private storage reference';
      end if;
    elsif visual_kind='svg' then
      if visual_source is null or length(visual_source)>200000
        or left(ltrim(visual_source),4)<>'<svg' then
        raise exception 'SVG diagram source is invalid or too large';
      end if;
    else
      raise exception 'Unsupported question visual type';
    end if;
    if visual_item->>'alt' is not null and length(visual_item->>'alt')>500 then
      raise exception 'Question visual description is too long';
    end if;
  end loop;

  saved_question_id:=private.save_assessment_question(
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
