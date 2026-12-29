-- One-time cleanup: preserve only the two newest practice attempts per student/test.
-- Scheduled/original attempts are unaffected.
with ranked_practice_attempts as (
  select id,
         row_number() over (
           partition by schedule_id, enrollment_id
           order by created_at desc, id desc
         ) as attempt_rank
  from public.assessment_attempts
  where is_practice = true
)
delete from public.assessment_attempts a
using ranked_practice_attempts ranked
where a.id = ranked.id
  and ranked.attempt_rank > 2;
