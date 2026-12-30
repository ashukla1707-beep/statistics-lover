-- Expand the batch-purge blocker check to catch cross-batch enrollment
-- and submission links before a cascade could affect another batch.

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

  select jsonb_build_object(
    'tests', (select count(*) from public.assessment_tests where batch_id = target_batch),
    'schedules', (select count(*) from public.assessment_test_schedules where test_id = any(test_ids)),
    'testSections', (select count(*) from public.assessment_test_sections where test_id = any(test_ids)),
    'testQuestionPlacements', (select count(*) from public.assessment_test_questions tq
      join public.assessment_test_sections ts on ts.id = tq.section_id where ts.test_id = any(test_ids)),
    'attempts', (select count(*) from public.assessment_attempts where schedule_id = any(schedule_ids)),
    'attemptQuestionSnapshots', (select count(*) from public.assessment_attempt_questions aq
      join public.assessment_attempts a on a.id = aq.attempt_id where a.schedule_id = any(schedule_ids)),
    'attemptAnswers', (select count(*) from public.assessment_attempt_answers aa
      join public.assessment_attempt_questions aq on aq.id = aa.attempt_question_id
      join public.assessment_attempts a on a.id = aq.attempt_id where a.schedule_id = any(schedule_ids)),
    'attemptOptions', (select count(*) from public.assessment_attempt_options ao
      join public.assessment_attempt_questions aq on aq.id = ao.attempt_question_id
      join public.assessment_attempts a on a.id = aq.attempt_id where a.schedule_id = any(schedule_ids)),
    'enrollments', (select count(*) from public.enrollments where batch_id = target_batch),
    'assignments', (select count(*) from public.assignments where batch_id = target_batch),
    'assignmentSubmissions', (select count(distinct s.id) from public.assignment_submissions s
      left join public.assignments a on a.id = s.assignment_id
      where a.batch_id = target_batch or s.enrollment_id = any(enrollment_ids)),
    'announcements', (select count(*) from public.announcements
      where batch_id = target_batch or subject_id = any(subject_ids)),
    'notificationOutbox', (select count(*) from public.notification_outbox
      where announcement_id = any(announcement_ids)),
    'inAppNotifications', (select count(*) from public.in_app_notifications
      where source_type = 'announcement' and source_id = any(announcement_ids)),
    'learningResources', (select count(*) from public.learning_resources where batch_id = target_batch),
    'learningResourceSources', (select count(*) from public.learning_resource_sources s
      join public.learning_resources r on r.id = s.resource_id where r.batch_id = target_batch),
    'teacherAssignments', (select count(*) from public.teacher_assignments
      where batch_id = target_batch or subject_id = any(subject_ids)),
    'batchOffers', (select count(*) from public.batch_offers where batch_id = target_batch),
    'commerceOrders', (select count(*) from public.commerce_orders where batch_id = target_batch),
    'commercePayments', (select count(*) from public.commerce_payments p
      join public.commerce_orders o on o.id = p.order_id where o.batch_id = target_batch),
    'commerceReceipts', (select count(*) from public.commerce_receipts r
      join public.commerce_orders o on o.id = r.order_id where o.batch_id = target_batch),
    'lectureAttendance', (select count(*) from public.lecture_attendance
      where enrollment_id = any(enrollment_ids) or lecture_id = any(lecture_ids)),
    'lectureDeliverySources', (select count(*) from public.lecture_delivery_sources where lecture_id = any(lecture_ids)),
    'lectureVideoAssets', (select count(*) from public.lecture_video_assets where lecture_id = any(lecture_ids)),
    'lectures', (select count(*) from public.lectures where id = any(lecture_ids)),
    'modules', (select count(*) from public.modules where id = any(module_ids)),
    'subjects', (select count(*) from public.subjects where id = any(subject_ids)),
    'studentsAffected', v_students,
    'questionBankQuestionsPreserved', v_question_bank
  ) into v_counts;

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
    + (select count(*) from public.lecture_attendance a
      join public.enrollments e on e.id = a.enrollment_id
      where a.lecture_id = any(lecture_ids) and e.batch_id <> target_batch)
    + (select count(*) from public.assessment_test_schedule_enrollments se
      join public.assessment_test_schedules sc on sc.id = se.schedule_id
      join public.assessment_tests t on t.id = sc.test_id
      join public.enrollments e on e.id = se.enrollment_id
      where (t.batch_id = target_batch and e.batch_id <> target_batch)
         or (t.batch_id <> target_batch and e.batch_id = target_batch))
    + (select count(*) from public.assessment_attempts a
      join public.assessment_test_schedules sc on sc.id = a.schedule_id
      join public.assessment_tests t on t.id = sc.test_id
      join public.enrollments e on e.id = a.enrollment_id
      where (t.batch_id = target_batch and e.batch_id <> target_batch)
         or (t.batch_id <> target_batch and e.batch_id = target_batch))
    + (select count(*) from public.lecture_attendance a
      join public.enrollments e on e.id = a.enrollment_id
      join public.lectures l on l.id = a.lecture_id
      join public.modules m on m.id = l.module_id
      join public.subjects s on s.id = m.subject_id
      where (e.batch_id = target_batch and s.batch_id <> target_batch)
         or (e.batch_id <> target_batch and s.batch_id = target_batch))
    + (select count(*) from public.assignment_submissions ss
      join public.enrollments e on e.id = ss.enrollment_id
      join public.assignments a on a.id = ss.assignment_id
      where (a.batch_id = target_batch and e.batch_id <> target_batch)
         or (a.batch_id <> target_batch and e.batch_id = target_batch))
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
    'crossBatchReferencesBlockingDeletion', v_cross_batch_refs,
    'externalOrdersBlockingDeletion', v_external_offer_orders,
    'counts', v_counts
  );
end;
$function$;
