-- Keep the batch/subject-independent section support while persisting both
-- reusable and test-only question placements in the assessment save RPC.
create or replace function private.save_assessment_test(
  target_test uuid,target_batch uuid,target_scope public.assessment_test_scope,target_subject uuid,target_title text,
  target_description text,target_instructions text,target_status public.academic_content_status,target_duration_minutes integer,
  target_max_attempts integer,target_shuffle_questions boolean,target_shuffle_options boolean,target_sections jsonb
)
returns uuid language plpgsql security definer set search_path='' as $$
declare result_id uuid; section_item jsonb; question_item jsonb; section_id uuid; section_count integer:=0; question_count integer:=0;
begin
  if not private.is_active_user() then raise exception 'Inactive account'; end if;
  if not (
    private.has_any_role(array['content_manager','admin','owner']::public.app_role[])
    or (target_scope='batch'::public.assessment_test_scope and private.has_teacher_batch_manage_access(target_batch))
    or (target_scope='subject'::public.assessment_test_scope and private.has_teacher_subject_access(target_subject))
  ) then raise exception 'Not authorized for this test scope'; end if;
  if target_test is null then
    insert into public.assessment_tests(batch_id,scope,subject_id,title,description,instructions,status,duration_minutes,max_attempts,shuffle_questions,shuffle_options)
    values(target_batch,target_scope,case when target_scope='subject'::public.assessment_test_scope then target_subject else null end,
      trim(target_title),nullif(trim(target_description),''),nullif(trim(target_instructions),''),target_status,target_duration_minutes,
      target_max_attempts,target_shuffle_questions,target_shuffle_options) returning id into result_id;
  else
    if not exists(select 1 from public.assessment_tests t where t.id=target_test and (
      private.has_any_role(array['content_manager','admin','owner']::public.app_role[]) or private.has_teacher_test_access(t.id)
    )) then raise exception 'Test not found or not authorized'; end if;
    update public.assessment_tests set batch_id=target_batch,scope=target_scope,
      subject_id=case when target_scope='subject'::public.assessment_test_scope then target_subject else null end,
      title=trim(target_title),description=nullif(trim(target_description),''),instructions=nullif(trim(target_instructions),''),
      status=target_status,duration_minutes=target_duration_minutes,max_attempts=target_max_attempts,
      shuffle_questions=target_shuffle_questions,shuffle_options=target_shuffle_options where id=target_test;
    result_id:=target_test;
  end if;
  delete from public.assessment_test_sections where test_id=result_id;
  if jsonb_typeof(coalesce(target_sections,'[]'::jsonb))<>'array' then raise exception 'Sections must be an array'; end if;
  for section_item in select * from jsonb_array_elements(coalesce(target_sections,'[]'::jsonb)) loop
    insert into public.assessment_test_sections(test_id,subject_id,title,instructions,position,duration_minutes)
    values(result_id,(section_item->>'subject_id')::uuid,trim(coalesce(section_item->>'title','Section')),
      nullif(trim(coalesce(section_item->>'instructions','')),''),coalesce((section_item->>'position')::integer,section_count),
      nullif(section_item->>'duration_minutes','')::integer) returning id into section_id;
    section_count:=section_count+1;
    for question_item in select * from jsonb_array_elements(coalesce(section_item->'questions','[]'::jsonb)) loop
      insert into public.assessment_test_questions(section_id,question_id,test_only_question,position,marks,negative_marks)
      values(section_id,nullif(question_item->>'question_id','')::uuid,nullif(question_item->'test_only_question','null'::jsonb),
        coalesce((question_item->>'position')::integer,question_count),(question_item->>'marks')::numeric,
        coalesce((question_item->>'negative_marks')::numeric,0));
      question_count:=question_count+1;
    end loop;
  end loop;
  if target_status='published'::public.academic_content_status then
    if section_count<1 then raise exception 'Published tests require at least one section'; end if;
    if not exists(select 1 from public.assessment_test_sections s join public.assessment_test_questions tq on tq.section_id=s.id where s.test_id=result_id)
    then raise exception 'Published tests require at least one question'; end if;
  end if;
  return result_id;
end;
$$;

revoke all on function private.save_assessment_test(uuid,uuid,public.assessment_test_scope,uuid,text,text,text,public.academic_content_status,integer,integer,boolean,boolean,jsonb) from public;
grant execute on function private.save_assessment_test(uuid,uuid,public.assessment_test_scope,uuid,text,text,text,public.academic_content_status,integer,integer,boolean,boolean,jsonb) to authenticated;
