-- Allow long mathematical explanations while keeping a bounded payload size.
alter table public.assessment_questions
  drop constraint if exists assessment_questions_explanation_length;

alter table public.assessment_questions
  add constraint assessment_questions_explanation_length
  check (explanation is null or char_length(explanation) <= 100000);
