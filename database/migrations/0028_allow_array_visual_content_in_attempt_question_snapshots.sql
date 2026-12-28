-- Attempt question visual_content is consumed by the frontend as a QuestionVisual[].
-- Accept legacy object snapshots as well as the canonical array shape.
alter table public.assessment_attempt_questions
  drop constraint if exists assessment_attempt_questions_visual_content_object;

alter table public.assessment_attempt_questions
  add constraint assessment_attempt_questions_visual_content_json
  check (jsonb_typeof(visual_content) in ('array','object'));
