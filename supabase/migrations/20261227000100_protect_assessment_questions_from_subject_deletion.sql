create or replace function public.prevent_subject_delete_with_questions()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if exists (
    select 1 from public.assessment_questions q where q.subject_id = old.id
  ) then
    raise exception 'This subject contains questions in the permanent Question Bank. Archive the batch instead of deleting it; move or copy the questions before removing the subject.'
      using errcode = '23503';
  end if;
  return old;
end;
$$;

drop trigger if exists protect_assessment_questions_on_subject_delete on public.subjects;
create trigger protect_assessment_questions_on_subject_delete
before delete on public.subjects
for each row execute function public.prevent_subject_delete_with_questions();