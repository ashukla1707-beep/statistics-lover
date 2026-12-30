-- Admin-controlled, dependency-safe and transactional batch purge.
-- Reusable assessment_questions are never deleted; only batch taxonomy links
-- are detached. Private lecture-video files are queued for Storage API cleanup.

create table if not exists private.batch_deletion_storage_cleanup (
  id uuid primary key default gen_random_uuid(),
  deletion_id uuid not null,
  batch_id uuid not null,
  bucket_id text not null,
  object_path text not null,
  created_by uuid not null,
  status text not null default 'pending'
    check (status in ('pending', 'failed', 'completed')),
  attempts integer not null default 0,
  last_error text,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  unique (deletion_id, bucket_id, object_path)
);

revoke all on table private.batch_deletion_storage_cleanup from public, anon, authenticated;

create or replace function private.require_batch_delete_admin()
returns void
language plpgsql
stable
security definer
set search_path = ''
as $function$
begin
  if auth.uid() is null
     or not private.is_active_user()
     or not (
       private.has_role('admin'::public.app_role)
       or private.has_role('owner'::public.app_role)
     ) then
    raise exception 'Only an active Admin or Owner can permanently delete a batch.';
  end if;
end;
$function$;

create or replace function private.get_managed_batch_delete_preview(target_batch uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $function$
declare
  batch_row public.batches%rowtype;
  subject_ids uuid[] := array[]::uuid[];
  module_ids uuid[] := array[]::uuid[];
  lecture_ids uuid[] := array[]::uuid[];
  announcement_ids uuid[] := array[]::uuid[];
  test_ids uuid[] := array[]::uuid[];
  schedule_ids uuid[] := array[]::uuid[];
  enrollment_ids uuid[] := array[]::uuid[];
  offer_ids uuid[] := array[]::uuid[];
  v_students bigint := 0;
  v_question_bank bigint := 0;
  v_cross_batch_refs bigint := 0;
  v_external_offer_orders bigint := 0;
  v_counts jsonb;
begin
  perform private.require_batch_delete_admin();

  select * into batch_row from public.batches where id = target_batch;
  if not found then
    raise exception 'Batch not found.';
  end if;

  select coalesce(array_agg(id), array[]::uuid[]) into subject_ids
  from public.subjects where batch_id = target_batch;
  select coalesce(array_agg(id), array[]::uuid[]) into module_ids
  from public.modules where subject_id = any(subject_ids);
  select coalesce(array_agg(id), array[]::uuid[]) into lecture_ids
  from public.lectures where module_id = any(module_ids);
  select coalesce(array_agg(id), array[]::uuid[]) into test_ids
  from public.assessment_tests where batch_id = target_batch;
  select coalesce(array_agg(id), array[]::uuid[]) into schedule_ids
  from public.assessment_test_schedules where test_id = any(test_ids);
  select coalesce(array_agg(id), array[]::uuid[]) into enrollment_ids
  from public.enrollments where batch_id = target_batch;
  select coalesce(array_agg(id), array[]::uuid[]) into offer_ids
  from public.batch_offers where batch_id = target_batch;
  select coalesce(array_agg(id), array[]::uuid[]) into announcement_ids
  from public.announcements
  where batch_id = target_batch or subject_id = any(subject_ids);

  select count(distinct student_id) into v_students
  from public.enrollments where batch_id = target_batch;

  select count(distinct q.id) into v_question_bank
  from public.assessment_questions q
  where q.subject_id = any(subject_ids)
     or q.module_id = any(module_ids)
     or q.lecture_id = any(lecture_ids);

  select
    (select count(*) from public.assessment_tests where batch_id = target_batch),
    (select count(*) from public.assessment_test_schedules where test_id = any(test_ids)),
    (select count(*) from public.assessment_test_sections where test_id = any(test_ids)),
    (select count(*) from public.assessment_test_questions tq
      join public.assessment_test_sections ts on ts.id = tq.section_id
      where ts.test_id = any(test_ids)),
    (select count(*) from public.assessment_attempts where schedule_id = any(schedule_ids)),
    (select count(*) from public.assessment_attempt_questions aq
      join public.assessment_attempts a on a.id = aq.attempt_id
      where a.schedule_id = any(schedule_ids)),
    (select count(*) from public.assessment_attempt_answers aa
      join public.assessment_attempt_questions aq on aq.id = aa.attempt_question_id
      join public.assessment_attempts a on a.id = aq.attempt_id
      where a.schedule_id = any(schedule_ids)),
    (select count(*) from public.assessment_attempt_options ao
      join public.assessment_attempt_questions aq on aq.id = ao.attempt_question_id
      join public.assessment_attempts a on a.id = aq.attempt_id
      where a.schedule_id = any(schedule_ids)),
    (select count(*) from public.enrollments where batch_id = target_batch),
    (select count(*) from public.assignments where batch_id = target_batch),
    (select count(distinct s.id) from public.assignment_submissions s
      left join public.assignments a on a.id = s.assignment_id
      where a.batch_id = target_batch or s.enrollment_id = any(enrollment_ids)),
    (select count(*) from public.announcements
      where batch_id = target_batch or subject_id = any(subject_ids)),
    (select count(*) from public.notification_outbox
      where announcement_id = any(announcement_ids)),
    (select count(*) from public.learning_resources where batch_id = target_batch),
    (select count(*) from public.learning_resource_sources s
      join public.learning_resources r on r.id = s.resource_id
      where r.batch_id = target_batch),
    (select count(*) from public.teacher_assignments
      where batch_id = target_batch or subject_id = any(subject_ids)),
    (select count(*) from public.batch_offers where batch_id = target_batch),
    (select count(*) from public.commerce_orders where batch_id = target_batch),
    (select count(*) from public.commerce_payments p
      join public.commerce_orders o on o.id = p.order_id where o.batch_id = target_batch),
    (select count(*) from public.commerce_receipts r
      join public.commerce_orders o on o.id = r.order_id where o.batch_id = target_batch),
    (select count(*) from public.lecture_attendance a
      where a.enrollment_id = any(enrollment_ids) or a.lecture_id = any(lecture_ids)),
    (select count(*) from public.lecture_delivery_sources where lecture_id = any(lecture_ids)),
    (select count(*) from public.lecture_video_assets where lecture_id = any(lecture_ids)),
    (select count(*) from public.lectures where id = any(lecture_ids)),
    (select count(*) from public.modules where id = any(module_ids)),
    (select count(*) from public.subjects where id = any(subject_ids)),
    v_students,
    v_question_bank
  into
    v_counts;

  select
    (select count(*) from public.assessment_tests t
      where t.batch_id <> target_batch and t.subject_id = any(subject_ids))
    + (select count(*) from public.assessment_test_sections s
      join public.assessment_tests t on t.id = s.test_id
      where t.batch_id <> target_batch and s.subject_id = any(subject_ids))
    + (select count(*) from public.assignments a
      where a.batch_id <> target_batch
        and (a.subject_id = any(subject_ids) or a.module_id = any(module_ids) or a.lecture_id = any(lecture_ids)))
    + (select count(*) from public.learning_resources r
      where r.batch_id <> target_batch
        and (r.subject_id = any(subject_ids) or r.module_id = any(module_ids) or r.lecture_id = any(lecture_ids)))
    + (select count(*) from public.announcements a
      where a.batch_id is distinct from target_batch and a.subject_id = any(subject_ids))
    + (select count(*) from public.teacher_assignments ta
      where ta.batch_id <> target_batch and ta.subject_id = any(subject_ids))
  into v_cross_batch_refs;

  select count(*) into v_external_offer_orders
  from public.commerce_orders o
  join public.batch_offers bo on bo.id = o.offer_id
  where bo.batch_id = target_batch and o.batch_id <> target_batch;

  return jsonb_build_object(
    'batchId', batch_row.id,
    'batchTitle', batch_row.title,
    'batchStatus', batch_row.status,
    'endsOn', batch_row.ends_on,
    'coursePreserved', true,
    'studentProfilesPreserved', true,
    'questionBankPreserved', true,
    'questionBankLinksWillBeDetached', v_question_bank,
    'crossBatchReferencesWillBeDetached', v_cross_batch_refs,
    'externalOrdersBlockingDeletion', v_external_offer_orders,
    'counts', jsonb_build_object(
      'tests', v_counts[1],
      'schedules', v_counts[2],
      'testSections', v_counts[3],
      'testQuestionPlacements', v_counts[4],
      'attempts', v_counts[5],
      'attemptQuestionSnapshots', v_counts[6],
      'attemptAnswers', v_counts[7],
      'attemptOptions', v_counts[8],
      'enrollments', v_counts[9],
      'assignments', v_counts[10],
      'assignmentSubmissions', v_counts[11],
      'announcements', v_counts[12],
      'notificationOutbox', v_counts[13],
      'learningResources', v_counts[14],
      'learningResourceSources', v_counts[15],
      'teacherAssignments', v_counts[16],
      'batchOffers', v_counts[17],
      'commerceOrders', v_counts[18],
      'commercePayments', v_counts[19],
      'commerceReceipts', v_counts[20],
      'lectureAttendance', v_counts[21],
      'lectureDeliverySources', v_counts[22],
      'lectureVideoAssets', v_counts[23],
      'lectures', v_counts[24],
      'modules', v_counts[25],
      'subjects', v_counts[26],
      'studentsAffected', v_counts[27],
      'questionBankQuestionsPreserved', v_counts[28]
    )
  );
end;
$function$;

create or replace function private.delete_managed_batch(target_batch uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  batch_row public.batches%rowtype;
  subject_ids uuid[] := array[]::uuid[];
  module_ids uuid[] := array[]::uuid[];
  lecture_ids uuid[] := array[]::uuid[];
  test_ids uuid[] := array[]::uuid[];
  schedule_ids uuid[] := array[]::uuid[];
  v_preview jsonb;
  v_deletion_id uuid := gen_random_uuid();
  v_pending_media bigint := 0;
  v_external_offer_orders bigint := 0;
begin
  perform private.require_batch_delete_admin();

  select * into batch_row from public.batches where id = target_batch for update;
  if not found then
    raise exception 'Batch not found.';
  end if;

  -- Recompute under the parent-row lock. New FK-backed dependencies cannot
  -- be added until this transaction commits.
  v_preview := private.get_managed_batch_delete_preview(target_batch);

  if coalesce((v_preview->>'externalOrdersBlockingDeletion')::bigint, 0) > 0 then
    raise exception 'Deletion blocked: an order from another batch references this batch offer. Resolve that cross-batch offer reference first.';
  end if;

  select coalesce(array_agg(id), array[]::uuid[]) into subject_ids
  from public.subjects where batch_id = target_batch;
  select coalesce(array_agg(id), array[]::uuid[]) into module_ids
  from public.modules where subject_id = any(subject_ids);
  select coalesce(array_agg(id), array[]::uuid[]) into lecture_ids
  from public.lectures where module_id = any(module_ids);
  select coalesce(array_agg(id), array[]::uuid[]) into test_ids
  from public.assessment_tests where batch_id = target_batch;
  select coalesce(array_agg(id), array[]::uuid[]) into schedule_ids
  from public.assessment_test_schedules where test_id = any(test_ids);

  -- Queue private video object cleanup before lecture asset metadata cascades.
  insert into private.batch_deletion_storage_cleanup
    (deletion_id, batch_id, bucket_id, object_path, created_by)
  select distinct v_deletion_id, target_batch, a.bucket_id, a.object_path, auth.uid()
  from public.lecture_video_assets a
  where a.lecture_id = any(lecture_ids)
  on conflict (deletion_id, bucket_id, object_path) do nothing;

  -- Attempts restrict schedule/enrollment deletion: remove them first.
  delete from public.assessment_attempts a
  where a.schedule_id = any(schedule_ids);

  -- Payment and receipt rows restrict order deletion. Orders also restrict
  -- offer deletion, so remove them before offers.
  delete from public.commerce_payments p
  using public.commerce_orders o
  where p.order_id = o.id and o.batch_id = target_batch;

  delete from public.commerce_receipts r
  using public.commerce_orders o
  where r.order_id = o.id and o.batch_id = target_batch;

  delete from public.commerce_orders where batch_id = target_batch;

  -- Remove batch-owned rows before the batch parent. These deletes cascade
  -- their own dependent submissions, delivery sources and notification queue.
  delete from public.assessment_tests where batch_id = target_batch;
  delete from public.enrollments where batch_id = target_batch;
  delete from public.assignments where batch_id = target_batch;
  delete from public.announcements where batch_id = target_batch;
  delete from public.learning_resources where batch_id = target_batch;
  delete from public.teacher_assignments where batch_id = target_batch;
  delete from public.batch_offers where batch_id = target_batch;

  -- Preserve records belonging to other batches while removing their links
  -- to the taxonomy being deleted with this batch.
  update public.assessment_tests
  set subject_id = null
  where batch_id <> target_batch and subject_id = any(subject_ids);

  update public.assessment_test_sections s
  set subject_id = null
  from public.assessment_tests t
  where s.test_id = t.id and t.batch_id <> target_batch
    and s.subject_id = any(subject_ids);

  update public.assignments
  set subject_id = null, module_id = null, lecture_id = null
  where batch_id <> target_batch
    and (subject_id = any(subject_ids) or module_id = any(module_ids) or lecture_id = any(lecture_ids));

  update public.learning_resources
  set subject_id = null, module_id = null, lecture_id = null
  where batch_id <> target_batch
    and (subject_id = any(subject_ids) or module_id = any(module_ids) or lecture_id = any(lecture_ids));

  update public.announcements
  set subject_id = null
  where batch_id is distinct from target_batch and subject_id = any(subject_ids);

  update public.teacher_assignments
  set subject_id = null
  where batch_id <> target_batch and subject_id = any(subject_ids);

  -- The existing BEFORE DELETE trigger snapshots course/batch/subject origin
  -- into reusable questions before subjects are detached from their batch.
  delete from public.batches where id = target_batch;

  -- Lecture/module triggers preserve origin titles; FK actions null their
  -- question-bank taxonomy IDs. Question rows, options, keys and visuals stay.
  delete from public.lectures where id = any(lecture_ids);
  delete from public.modules where id = any(module_ids);

  update public.assessment_questions
  set subject_id = null, module_id = null, lecture_id = null
  where subject_id = any(subject_ids)
     or module_id = any(module_ids)
     or lecture_id = any(lecture_ids);

  delete from public.subjects where id = any(subject_ids);

  select count(*) into v_pending_media
  from private.batch_deletion_storage_cleanup
  where deletion_id = v_deletion_id and status <> 'completed';

  return jsonb_build_object(
    'deleted', true,
    'batchId', target_batch,
    'batchTitle', batch_row.title,
    'deletionId', v_deletion_id,
    'counts', v_preview->'counts',
    'questionBankQuestionsPreserved', v_preview->'questionBankLinksWillBeDetached',
    'crossBatchReferencesDetached', v_preview->'crossBatchReferencesWillBeDetached',
    'storageCleanupPending', v_pending_media
  );
end;
$function$;

create or replace function private.get_pending_batch_storage_cleanup_items()
returns table(id uuid, bucket_id text, object_path text)
language plpgsql
security definer
set search_path = ''
as $function$
begin
  perform private.require_batch_delete_admin();
  return query
    select q.id, q.bucket_id, q.object_path
    from private.batch_deletion_storage_cleanup q
    where q.created_by = auth.uid() and q.status in ('pending', 'failed')
    order by q.created_at, q.id;
end;
$function$;

create or replace function private.complete_batch_storage_cleanup(target_items uuid[])
returns integer
language plpgsql
security definer
set search_path = ''
as $function$
declare changed_count integer;
begin
  perform private.require_batch_delete_admin();
  update private.batch_deletion_storage_cleanup
  set status = 'completed', completed_at = now(), last_error = null
  where id = any(target_items) and created_by = auth.uid()
    and status in ('pending', 'failed');
  get diagnostics changed_count = row_count;
  return changed_count;
end;
$function$;

create or replace function private.fail_batch_storage_cleanup(target_items uuid[], target_error text)
returns integer
language plpgsql
security definer
set search_path = ''
as $function$
declare changed_count integer;
begin
  perform private.require_batch_delete_admin();
  update private.batch_deletion_storage_cleanup
  set status = 'failed', attempts = attempts + 1,
      last_error = left(coalesce(target_error, 'Storage cleanup failed.'), 1000)
  where id = any(target_items) and created_by = auth.uid()
    and status in ('pending', 'failed');
  get diagnostics changed_count = row_count;
  return changed_count;
end;
$function$;

create or replace function public.get_managed_batch_delete_preview(target_batch uuid)
returns jsonb
language sql
security invoker
set search_path = ''
as $function$ select private.get_managed_batch_delete_preview(target_batch); $function$;

create or replace function public.delete_managed_batch(target_batch uuid)
returns jsonb
language sql
security invoker
set search_path = ''
as $function$ select private.delete_managed_batch(target_batch); $function$;

create or replace function public.get_pending_batch_storage_cleanup_items()
returns table(id uuid, bucket_id text, object_path text)
language sql
security invoker
set search_path = ''
as $function$ select * from private.get_pending_batch_storage_cleanup_items(); $function$;

create or replace function public.complete_batch_storage_cleanup(target_items uuid[])
returns integer
language sql
security invoker
set search_path = ''
as $function$ select private.complete_batch_storage_cleanup(target_items); $function$;

create or replace function public.fail_batch_storage_cleanup(target_items uuid[], target_error text)
returns integer
language sql
security invoker
set search_path = ''
as $function$ select private.fail_batch_storage_cleanup(target_items, target_error); $function$;

revoke all on function private.require_batch_delete_admin() from public, anon;
revoke all on function private.get_managed_batch_delete_preview(uuid) from public, anon;
revoke all on function private.delete_managed_batch(uuid) from public, anon;
revoke all on function private.get_pending_batch_storage_cleanup_items() from public, anon;
revoke all on function private.complete_batch_storage_cleanup(uuid[]) from public, anon;
revoke all on function private.fail_batch_storage_cleanup(uuid[], text) from public, anon;

grant execute on function private.get_managed_batch_delete_preview(uuid) to authenticated;
grant execute on function private.delete_managed_batch(uuid) to authenticated;
grant execute on function private.get_pending_batch_storage_cleanup_items() to authenticated;
grant execute on function private.complete_batch_storage_cleanup(uuid[]) to authenticated;
grant execute on function private.fail_batch_storage_cleanup(uuid[], text) to authenticated;

revoke all on function public.get_managed_batch_delete_preview(uuid) from public, anon;
revoke all on function public.delete_managed_batch(uuid) from public, anon;
revoke all on function public.get_pending_batch_storage_cleanup_items() from public, anon;
revoke all on function public.complete_batch_storage_cleanup(uuid[]) from public, anon;
revoke all on function public.fail_batch_storage_cleanup(uuid[], text) from public, anon;

grant execute on function public.get_managed_batch_delete_preview(uuid) to authenticated;
grant execute on function public.delete_managed_batch(uuid) to authenticated;
grant execute on function public.get_pending_batch_storage_cleanup_items() to authenticated;
grant execute on function public.complete_batch_storage_cleanup(uuid[]) to authenticated;
grant execute on function public.fail_batch_storage_cleanup(uuid[], text) to authenticated;
