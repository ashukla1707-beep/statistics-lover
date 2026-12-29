-- Backfill snapshot columns required by the practice reattempt RPC.
-- Existing explanations can exceed 12,000 characters, so do not add a legacy length cap here.
alter table public.assessment_attempt_questions
  add column if not exists source_kind text not null default 'question_bank',
  add column if not exists explanation text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid='public.assessment_attempt_questions'::regclass
      and conname='assessment_attempt_questions_source_kind_check'
  ) then
    alter table public.assessment_attempt_questions
      add constraint assessment_attempt_questions_source_kind_check
      check (source_kind in ('question_bank','test_only'));
  end if;
end $$;
