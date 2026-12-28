-- Allow batch-scoped test sections to omit a subject. Subject-scoped tests
-- remain constrained to their configured subject.
create or replace function private.validate_assessment_test_section()
returns trigger
language plpgsql
security definer
set search_path=''
as $$
declare test_row public.assessment_tests;
begin
  select * into test_row from public.assessment_tests where id=new.test_id;
  if test_row.id is null then raise exception 'Test not found'; end if;

  if test_row.scope='subject'::public.assessment_test_scope then
    if new.subject_id is distinct from test_row.subject_id then
      raise exception 'Subject-scoped test sections must use the test subject';
    end if;
    if not exists (
      select 1 from public.subjects s
      where s.id=new.subject_id and s.batch_id=test_row.batch_id
    ) then raise exception 'Section subject does not belong to the test batch'; end if;
  elsif new.subject_id is not null and not exists (
    select 1 from public.subjects s
    where s.id=new.subject_id and s.batch_id=test_row.batch_id
  ) then
    raise exception 'Section subject does not belong to the test batch';
  end if;
  return new;
end;
$$;
revoke all on function private.validate_assessment_test_section() from public;
