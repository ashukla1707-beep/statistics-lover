-- A forward seek beyond the accepted playback frontier must not poison the heartbeat's cursor.
-- Preserve the last credited position until the student returns and watches through it.
create or replace function private.heartbeat_lecture_video_attendance(
  target_batch uuid,target_lecture uuid,target_session_token uuid,target_position_seconds integer,target_is_playing boolean
)
returns table(watched_seconds integer,duration_seconds integer,completion_percent numeric,completed boolean,newly_completed boolean)
language plpgsql security definer set search_path=''
as $$
declare
  caller_id uuid:=auth.uid();
  target_enrollment uuid;
  progress_row public.lecture_video_attendance_progress%rowtype;
  elapsed_seconds numeric;
  max_credit integer;
  position_delta integer;
  credited_seconds integer:=0;
  next_watched integer;
  next_max_position integer;
  next_completed boolean;
  was_completed boolean;
  attendance_note text;
begin
  if caller_id is null or not private.is_active_user() then raise exception 'An active signed-in account is required.'; end if;
  if not private.has_batch_access(target_batch) then raise exception 'This batch is not available to your account.'; end if;
  select e.id into target_enrollment from public.enrollments e
  where e.student_id=caller_id and e.batch_id=target_batch
    and e.status in ('active'::public.enrollment_status,'completed'::public.enrollment_status)
    and (e.access_starts_at is null or e.access_starts_at<=now())
    and (e.access_ends_at is null or e.access_ends_at>now())
  order by e.enrolled_at desc limit 1;
  if target_enrollment is null then raise exception 'An eligible enrollment was not found for this recording.'; end if;
  if target_position_seconds is null or target_position_seconds<0 then raise exception 'Video position is invalid.'; end if;
  select p.* into progress_row from public.lecture_video_attendance_progress p
  where p.lecture_id=target_lecture and p.enrollment_id=target_enrollment and p.session_token=target_session_token for update;
  if not found then raise exception 'This playback session has expired. Restart the recording to resume attendance tracking.'; end if;
  if target_position_seconds>progress_row.duration_seconds then raise exception 'Video position exceeds the registered recording duration.'; end if;

  was_completed:=progress_row.completed_at is not null;
  elapsed_seconds:=greatest(0,extract(epoch from (clock_timestamp()-progress_row.last_heartbeat_at)));
  max_credit:=least(20,greatest(0,ceil(elapsed_seconds*1.15)::integer+1));
  position_delta:=target_position_seconds-progress_row.last_position_seconds;
  if target_is_playing and elapsed_seconds between 5 and 45 and position_delta>0 and position_delta<=max_credit
    and target_position_seconds<=progress_row.max_position_seconds+max_credit then
    credited_seconds:=greatest(0,least(position_delta,target_position_seconds-progress_row.max_position_seconds));
  end if;
  next_watched:=least(progress_row.duration_seconds,progress_row.watched_seconds+credited_seconds);
  next_max_position:=case when credited_seconds>0 then greatest(progress_row.max_position_seconds,target_position_seconds) else progress_row.max_position_seconds end;
  next_completed:=next_watched>=ceil(progress_row.duration_seconds*0.80)::integer
    and next_max_position>=ceil(progress_row.duration_seconds*0.80)::integer;
  update public.lecture_video_attendance_progress p
  set watched_seconds=next_watched,max_position_seconds=next_max_position,
      last_position_seconds=case
        when target_position_seconds>progress_row.max_position_seconds+max_credit then progress_row.max_position_seconds
        else target_position_seconds
      end,
      last_heartbeat_at=clock_timestamp(),
      completed_at=case when next_completed then coalesce(p.completed_at,clock_timestamp()) else p.completed_at end,
      updated_at=clock_timestamp()
  where p.id=progress_row.id;
  if next_completed then
    attendance_note:='Automatically marked after watching at least 80% of the unique recording timeline.';
    insert into public.lecture_attendance(lecture_id,enrollment_id,status,note,attendance_source,watched_seconds,watch_duration_seconds,completion_percent,auto_marked_at)
    values(target_lecture,target_enrollment,'present'::public.attendance_status,attendance_note,'recorded_video',
      next_watched,progress_row.duration_seconds,round((next_watched::numeric/progress_row.duration_seconds::numeric)*100,2),clock_timestamp())
    on conflict(lecture_id,enrollment_id) do update
    set status='present'::public.attendance_status,note=excluded.note,attendance_source='recorded_video',
      watched_seconds=excluded.watched_seconds,watch_duration_seconds=excluded.watch_duration_seconds,
      completion_percent=excluded.completion_percent,
      auto_marked_at=coalesce(public.lecture_attendance.auto_marked_at,excluded.auto_marked_at),marked_at=clock_timestamp()
    where public.lecture_attendance.attendance_source<>'manual';
  end if;
  return query select next_watched,progress_row.duration_seconds,
    round((next_watched::numeric/progress_row.duration_seconds::numeric)*100,2),
    next_completed,(next_completed and not was_completed);
end;
$$;