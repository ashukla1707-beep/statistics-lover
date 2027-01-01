-- Batch lifecycle: archive expired batches in the Asia/Kolkata calendar and
-- enforce archived-state access rules at the database boundary.

create or replace function private.has_batch_access(target_batch uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select
    private.is_active_user()
    and exists (
      select 1
      from public.batches b
      join public.enrollments e on e.batch_id = b.id
      where b.id = target_batch
        and b.status <> 'archived'::public.batch_status
        and e.student_id = auth.uid()
        and e.status in (
          'active'::public.enrollment_status,
          'completed'::public.enrollment_status
        )
        and (e.access_starts_at is null or e.access_starts_at <= now())
        and (e.access_ends_at is null or e.access_ends_at > now())
    );
$function$;

create or replace function private.has_subject_access(target_subject uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select
    private.is_active_user()
    and exists (
      select 1
      from public.subjects s
      where s.id = target_subject
        and s.status = 'published'::public.academic_content_status
        and s.batch_id is not null
        and private.has_batch_access(s.batch_id)
    );
$function$;

create or replace function private.has_teacher_batch_access(target_batch uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select
    private.is_active_user()
    and private.has_role('teacher'::public.app_role)
    and exists (
      select 1
      from public.batches b
      join public.teacher_assignments ta on ta.batch_id = b.id
      where b.id = target_batch
        and b.status <> 'archived'::public.batch_status
        and ta.teacher_id = auth.uid()
        and private.teacher_assignment_current(ta.is_active, ta.starts_at, ta.ends_at)
    );
$function$;

create or replace function private.has_teacher_batch_manage_access(target_batch uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select
    private.is_active_user()
    and private.has_role('teacher'::public.app_role)
    and exists (
      select 1
      from public.batches b
      join public.teacher_assignments ta on ta.batch_id = b.id
      where b.id = target_batch
        and b.status <> 'archived'::public.batch_status
        and ta.teacher_id = auth.uid()
        and ta.subject_id is null
        and private.teacher_assignment_current(ta.is_active, ta.starts_at, ta.ends_at)
    );
$function$;

create or replace function private.get_batch_assignments(target_batch uuid)
returns table(
  assignment_id uuid, assignment_scope public.learning_resource_scope,
  subject_id uuid, module_id uuid, lecture_id uuid, context_title text,
  title text, instructions text, release_at timestamptz, due_at timestamptz,
  allow_late boolean, max_score numeric, assignment_position integer,
  submission_id uuid, submission_status public.assignment_submission_status,
  submission_text text, attachment_path text, submitted_at timestamptz,
  score numeric, feedback text, graded_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $function$
  select
    a.id, a.scope, a.subject_id, a.module_id, a.lecture_id,
    case a.scope
      when 'subject'::public.learning_resource_scope then subj.title
      when 'module'::public.learning_resource_scope then mod.title
      when 'lecture'::public.learning_resource_scope then lec.title
      else 'Batch assignment'
    end,
    a.title, a.instructions, a.release_at, a.due_at, a.allow_late,
    a.max_score, a.position, sub.id, sub.status, sub.submission_text,
    sub.attachment_path, sub.submitted_at, sub.score, sub.feedback, sub.graded_at
  from public.assignments a
  join public.enrollments e on e.batch_id = a.batch_id and e.student_id = auth.uid()
  left join public.subjects subj on subj.id = a.subject_id
  left join public.modules mod on mod.id = a.module_id
  left join public.lectures lec on lec.id = a.lecture_id
  left join public.assignment_submissions sub on sub.assignment_id = a.id and sub.enrollment_id = e.id
  where a.batch_id = target_batch
    and e.status in ('active'::public.enrollment_status, 'completed'::public.enrollment_status)
    and a.status = 'published'::public.academic_content_status
    and (a.release_at is null or a.release_at <= now())
    and private.has_batch_access(target_batch)
  order by a.position, a.due_at nulls last, a.created_at;
$function$;

create or replace function private.get_my_batch_attendance(target_batch uuid)
returns table(
  lecture_id uuid, lecture_title text, subject_title text, module_title text,
  scheduled_at timestamptz, attendance_status public.attendance_status,
  note text, marked_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $function$
  select l.id, l.title, s.title, m.title, l.scheduled_at, a.status, a.note, a.marked_at
  from public.enrollments e
  join public.lecture_attendance a on a.enrollment_id = e.id
  join public.lectures l on l.id = a.lecture_id
  join public.modules m on m.id = l.module_id
  join public.subjects s on s.id = m.subject_id
  where e.student_id = auth.uid()
    and e.batch_id = target_batch
    and e.status in ('active'::public.enrollment_status, 'completed'::public.enrollment_status)
    and private.has_batch_access(target_batch)
  order by coalesce(l.scheduled_at, a.marked_at) desc;
$function$;

-- A database-side guard covers both scheduled and practice attempt creation,
-- even if a client bypasses the UI or calls the RPC directly.
create or replace function private.prevent_new_attempt_for_archived_batch()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if exists (
    select 1
    from public.assessment_test_schedules s
    join public.assessment_tests t on t.id = s.test_id
    join public.batches b on b.id = t.batch_id
    where s.id = new.schedule_id
      and b.status = 'archived'::public.batch_status
  ) then
    raise exception 'This batch is archived. New assessment attempts are unavailable.';
  end if;
  return new;
end;
$function$;

drop trigger if exists assessment_attempts_block_archived_batch on public.assessment_attempts;
create trigger assessment_attempts_block_archived_batch
before insert on public.assessment_attempts
for each row execute function private.prevent_new_attempt_for_archived_batch();

-- End dates are inclusive. At 00:00 Asia/Kolkata on the following day,
-- ends_on is strictly earlier than the current local date.
create or replace function private.archive_expired_batches()
returns integer
language plpgsql
security definer
set search_path = ''
as $function$
declare
  archived_count integer;
begin
  update public.batches
  set status = 'archived'::public.batch_status,
      updated_at = now()
  where status <> 'archived'::public.batch_status
    and ends_on is not null
    and ends_on < (now() at time zone 'Asia/Kolkata')::date;

  get diagnostics archived_count = row_count;
  return archived_count;
end;
$function$;

revoke all on function private.archive_expired_batches() from public, anon, authenticated;

create extension if not exists pg_cron with schema pg_catalog;

do $schedule$
declare
  existing_job bigint;
begin
  select jobid into existing_job
  from cron.job
  where jobname = 'statistics-lover-archive-expired-batches'
  limit 1;

  if existing_job is not null then
    perform cron.unschedule(existing_job);
  end if;

  -- Supabase database cron timezone is GMT/UTC: 18:30 UTC = 00:00 IST.
  perform cron.schedule(
    'statistics-lover-archive-expired-batches',
    '30 18 * * *',
    $job$select private.archive_expired_batches();$job$
  );
end;
$schedule$;
