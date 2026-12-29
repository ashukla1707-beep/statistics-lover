-- Include immutable visual snapshots in student attempt and released-result payloads.
create or replace function private.get_assessment_attempt_payload(target_attempt uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare payload jsonb;
begin
  if not private.owns_assessment_attempt(target_attempt) or not private.is_active_user() then raise exception 'Attempt not found'; end if;
  update public.assessment_attempts set status='expired'::public.assessment_attempt_status
  where id=target_attempt and status='in_progress'::public.assessment_attempt_status and expires_at<=now();

  select jsonb_build_object(
    'attempt',jsonb_build_object('id',a.id,'schedule_id',a.schedule_id,'test_id',t.id,'title',t.title,'instructions',t.instructions,
      'attempt_number',a.attempt_number,'status',a.status,'started_at',a.started_at,'expires_at',a.expires_at),
    'sections',coalesce((
      select jsonb_agg(jsonb_build_object('title',section_data.section_title,'position',section_data.section_position,'questions',section_data.questions)
        order by section_data.section_position)
      from (
        select aq.section_title,aq.section_position,
          jsonb_agg(jsonb_build_object(
            'id',aq.id,'position',aq.question_position,'type',aq.question_type,'prompt',aq.prompt,'visual_content',aq.visual_content,'marks',aq.marks,'negative_marks',aq.negative_marks,
            'options',coalesce((select jsonb_agg(jsonb_build_object('id',ao.id,'text',ao.option_text,'position',ao.position) order by ao.position)
              from public.assessment_attempt_options ao where ao.attempt_question_id=aq.id),'[]'::jsonb),
            'answer',jsonb_build_object('selected_option_ids',coalesce(ans.selected_option_ids,array[]::uuid[]),
              'answer_text',ans.answer_text,'numeric_answer',ans.numeric_answer,'saved_at',ans.saved_at)
          ) order by aq.question_position) as questions
        from public.assessment_attempt_questions aq
        left join public.assessment_attempt_answers ans on ans.attempt_question_id=aq.id
        where aq.attempt_id=a.id group by aq.section_title,aq.section_position
      ) section_data
    ),'[]'::jsonb)
  ) into payload
  from public.assessment_attempts a join public.assessment_test_schedules s on s.id=a.schedule_id join public.assessment_tests t on t.id=s.test_id
  where a.id=target_attempt;
  return payload;
end;
$$;
revoke all on function private.get_assessment_attempt_payload(uuid) from public;
grant execute on function private.get_assessment_attempt_payload(uuid) to authenticated;

create or replace function public.get_assessment_attempt_payload(target_attempt uuid)
returns jsonb language sql volatile security invoker set search_path='' as $$
  select private.get_assessment_attempt_payload(target_attempt);
$$;
revoke all on function public.get_assessment_attempt_payload(uuid) from public;
grant execute on function public.get_assessment_attempt_payload(uuid) to authenticated;

create or replace function private.get_assessment_attempt_result(target_attempt uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare result_payload jsonb; a public.assessment_attempts;
begin
  if not private.owns_assessment_attempt(target_attempt) or not private.is_active_user() then raise exception 'Attempt not found'; end if;

  select * into a from public.assessment_attempts where id=target_attempt;
  if a.status='in_progress'::public.assessment_attempt_status then
    if now()>=a.expires_at then perform private.score_assessment_attempt(target_attempt); select * into a from public.assessment_attempts where id=target_attempt;
    else raise exception 'Attempt has not been submitted'; end if;
  elsif a.score is null then
    perform private.score_assessment_attempt(target_attempt); select * into a from public.assessment_attempts where id=target_attempt;
  end if;

  if not private.assessment_result_is_released(target_attempt) then
    return jsonb_build_object('released',false,'attempt_id',a.id,'status',a.status,'submitted_at',a.submitted_at);
  end if;

  select jsonb_build_object(
    'released',true,'attempt_id',a.id,'status',a.status,'score',a.score,'max_score',a.max_score,
    'correct_count',a.correct_count,'incorrect_count',a.incorrect_count,'unanswered_count',a.unanswered_count,'submitted_at',a.submitted_at,
    'questions',coalesce((
      select jsonb_agg(jsonb_build_object(
        'id',q.id,'section_title',q.section_title,'section_position',q.section_position,'question_position',q.question_position,
        'type',q.question_type,'prompt',q.prompt,'visual_content',q.visual_content,'marks',q.marks,'negative_marks',q.negative_marks,
        'was_answered',q.was_answered,'is_correct',q.is_correct,'awarded_score',q.awarded_score,
        'selected_option_ids',coalesce(ans.selected_option_ids,array[]::uuid[]),'answer_text',ans.answer_text,'numeric_answer',ans.numeric_answer,
        'correct_option_ids',coalesce((select array_agg(o.id order by o.position) from public.assessment_attempt_options o where o.attempt_question_id=q.id and o.is_correct),array[]::uuid[]),
        'correct_answer_text',q.answer_text_key,'correct_numeric_answer',q.numeric_answer_key,'numeric_tolerance',q.numeric_tolerance,
        'options',coalesce((select jsonb_agg(jsonb_build_object('id',o.id,'text',o.option_text,'position',o.position) order by o.position)
          from public.assessment_attempt_options o where o.attempt_question_id=q.id),'[]'::jsonb)
      ) order by q.section_position,q.question_position)
      from public.assessment_attempt_questions q left join public.assessment_attempt_answers ans on ans.attempt_question_id=q.id
      where q.attempt_id=a.id
    ),'[]'::jsonb)
  ) into result_payload;
  return result_payload;
end;
$$;
revoke all on function private.get_assessment_attempt_result(uuid) from public;
grant execute on function private.get_assessment_attempt_result(uuid) to authenticated;

create or replace function public.get_assessment_attempt_result(target_attempt uuid)
returns jsonb language sql volatile security invoker set search_path='' as $$
  select private.get_assessment_attempt_result(target_attempt);
$$;
revoke all on function public.get_assessment_attempt_result(uuid) from public;
grant execute on function public.get_assessment_attempt_result(uuid) to authenticated;
