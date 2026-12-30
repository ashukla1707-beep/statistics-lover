-- Fix declaration and population of batch enrollment IDs before
-- collecting assignment submission attachment paths.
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
  enrollment_ids uuid[] := array[]::uuid[];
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

  if coalesce((v_preview->>'crossBatchReferencesBlockingDeletion')::bigint, 0) > 0 then
    raise exception 'Deletion blocked: records in another batch still reference this batch taxonomy. Resolve those cross-batch references first; no unrelated batch data was changed.';
  end if;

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
  select coalesce(array_agg(id), array[]::uuid[]) into enrollment_ids
  from public.enrollments where batch_id = target_batch;

  -- Queue private video object cleanup before lecture asset metadata cascades.
  insert into private.batch_deletion_storage_cleanup
    (deletion_id, batch_id, bucket_id, object_path, created_by)
  select distinct v_deletion_id, target_batch, a.bucket_id, a.object_path, auth.uid()
  from public.lecture_video_assets a
  where a.lecture_id = any(lecture_ids)
  on conflict (deletion_id, bucket_id, object_path) do nothing;

  -- Queue student assignment attachments before assignment/enrollment
  -- cascades remove their metadata. The Storage cleanup path uses the
  -- existing Admin/Owner DELETE policy on assignment-submissions.
  insert into private.batch_deletion_storage_cleanup
    (deletion_id, batch_id, bucket_id, object_path, created_by)
  select distinct v_deletion_id, target_batch, 'assignment-submissions',
         s.attachment_path, auth.uid()
  from public.assignment_submissions s
  left join public.assignments a on a.id = s.assignment_id
  where (a.batch_id = target_batch or s.enrollment_id = any(enrollment_ids))
    and s.attachment_path is not null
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

  -- Cross-batch references are rejected above rather than silently widened,
  -- detached, or cascaded into unrelated student content.

  -- Snapshot all five origin labels explicitly before batch/subject taxonomy
  -- is detached. Keep this data with reusable Question Bank rows.
  update public.assessment_questions q
  set origin_course_title = coalesce(q.origin_course_title, c.title),
      origin_batch_title = coalesce(q.origin_batch_title, b.title),
      origin_subject_title = coalesce(q.origin_subject_title, s.title)
  from public.subjects s
  join public.batches b on b.id = s.batch_id
  join public.courses c on c.id = b.course_id
  where s.batch_id = target_batch
    and q.subject_id = s.id;

  update public.assessment_questions q
  set origin_module_title = coalesce(q.origin_module_title, m.title)
  from public.modules m
  where m.id = q.module_id and m.id = any(module_ids);

  update public.assessment_questions q
  set origin_lecture_title = coalesce(q.origin_lecture_title, l.title)
  from public.lectures l
  where l.id = q.lecture_id and l.id = any(lecture_ids);

  -- Detach only taxonomy IDs after preserving their source labels. This
  -- must happen before deleting the batch, because the capture trigger needs
  -- the live subject -> batch -> course relationship.
  update public.assessment_questions
  set subject_id = null, module_id = null, lecture_id = null
  where subject_id = any(subject_ids)
     or module_id = any(module_ids)
     or lecture_id = any(lecture_ids);

  -- Existing batch/subject triggers remain as a fallback for other delete paths.
  -- The existing BEFORE DELETE trigger snapshots course/batch/subject origin
  -- into reusable questions before subjects are detached from their batch.
  delete from public.batches where id = target_batch;

  -- Lecture/module triggers preserve origin titles; FK actions null their
  -- question-bank taxonomy IDs. Question rows, options, keys and visuals stay.
  delete from public.lectures where id = any(lecture_ids);
  delete from public.modules where id = any(module_ids);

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
    'crossBatchReferencesBlockingDeletion', v_preview->'crossBatchReferencesBlockingDeletion',
    'storageCleanupPending', v_pending_media
  );
end;
$function$;
