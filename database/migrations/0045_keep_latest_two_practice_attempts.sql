-- Retain only the two newest practice attempts for each student and schedule.
-- Original scheduled attempts (is_practice = false) are never removed.
create or replace function private.keep_latest_two_assessment_practice_attempts()
returns trigger
language plpgsql
security definer
set search_path=''
as $$
begin
  if new.is_practice then
    delete from public.assessment_attempts older
    where older.schedule_id = new.schedule_id
      and older.enrollment_id = new.enrollment_id
      and older.is_practice = true
      and older.id not in (
        select recent.id
        from public.assessment_attempts recent
        where recent.schedule_id = new.schedule_id
          and recent.enrollment_id = new.enrollment_id
          and recent.is_practice = true
        order by recent.created_at desc, recent.id desc
        limit 2
      );
  end if;
  return new;
end;
$$;

drop trigger if exists assessment_attempts_keep_latest_two_practice on public.assessment_attempts;
create trigger assessment_attempts_keep_latest_two_practice
after insert on public.assessment_attempts
for each row
when (new.is_practice = true)
execute function private.keep_latest_two_assessment_practice_attempts();
