create or replace function private.get_batch_live_classroom_access(target_batch uuid)
returns table(
  lecture_id uuid,
  has_live_classroom boolean,
  class_ended boolean,
  recording_id uuid,
  recording_status text
)
language sql
stable
security definer
set search_path = ''
as $function$
  select
    l.id as lecture_id,
    (session_row.id is not null) as has_live_classroom,
    coalesce(
      session_row.status in ('ended', 'cancelled')
      or session_row.ends_at <= now(),
      false
    ) as class_ended,
    case
      when l.delivery_mode = 'hybrid'::public.lecture_delivery_mode
        and (
          session_row.status in ('ended', 'cancelled')
          or session_row.ends_at <= now()
        )
        and latest_recording.status = 'ready'
        and latest_recording.file_path is not null
        and latest_recording.temporary_deleted_at is null
        and not exists (
          select 1
          from public.lecture_delivery_sources saved_watch
          where saved_watch.lecture_id = l.id
            and saved_watch.action_kind = 'watch'::public.delivery_action_kind
            and saved_watch.provider = 'google_drive'::public.delivery_provider
            and saved_watch.provider_reference like 'https://drive.google.com/file/d/%'
        )
      then latest_recording.id
      else null
    end as recording_id,
    latest_recording.status as recording_status
  from public.lectures l
  join public.modules m on m.id = l.module_id
  join public.subjects s on s.id = m.subject_id
  join public.batches b on b.id = s.batch_id
  left join public.live_classroom_sessions session_row on session_row.lecture_id = l.id
  left join lateral (
    select r.id, r.status, r.file_path, r.temporary_deleted_at
    from public.live_classroom_recordings r
    where r.lecture_id = l.id
    order by r.created_at desc
    limit 1
  ) latest_recording on true
  where s.batch_id = target_batch
    and private.has_batch_access(target_batch)
    and s.status = 'published'::public.academic_content_status
    and m.status = 'published'::public.academic_content_status
    and l.status in (
      'scheduled'::public.lecture_status,
      'live'::public.lecture_status,
      'published'::public.lecture_status
    )
    and l.delivery_mode in (
      'live'::public.lecture_delivery_mode,
      'hybrid'::public.lecture_delivery_mode
    )
    and b.status <> 'archived'
    and (l.release_at is null or l.release_at <= now());
$function$;

revoke all on function private.get_batch_live_classroom_access(uuid) from public, anon;
grant execute on function private.get_batch_live_classroom_access(uuid) to authenticated;

create or replace function public.get_batch_live_classroom_access(target_batch uuid)
returns table(
  lecture_id uuid,
  has_live_classroom boolean,
  class_ended boolean,
  recording_id uuid,
  recording_status text
)
language sql
stable
security invoker
set search_path = ''
as $function$
  select * from private.get_batch_live_classroom_access(target_batch);
$function$;

revoke all on function public.get_batch_live_classroom_access(uuid) from public, anon;
grant execute on function public.get_batch_live_classroom_access(uuid) to authenticated;
