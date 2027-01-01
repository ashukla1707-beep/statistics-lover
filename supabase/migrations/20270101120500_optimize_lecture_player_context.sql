-- One authorized query for the lecture player route. Avoids loading every subject,
-- module and lecture in the batch just to resolve one selected lecture.
-- Google Drive references remain masked exactly as in the student delivery RPC.

create or replace function public.get_student_lecture_player_context(
  target_batch uuid,
  target_lecture uuid
)
returns table (
  lecture_id uuid,
  lecture_title text,
  duration_minutes integer,
  module_title text,
  subject_title text,
  batch_title text,
  course_title text,
  action_kind public.delivery_action_kind,
  provider public.delivery_provider,
  action_url text,
  label text
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    l.id,
    l.title,
    l.duration_minutes,
    m.title,
    s.title,
    b.title,
    c.title,
    ds.action_kind,
    ds.provider,
    case
      when ds.provider = 'google_drive'::public.delivery_provider then ''
      else ds.provider_reference
    end as action_url,
    coalesce(ds.label, 'Watch recording') as label
  from public.lectures l
  join public.modules m on m.id = l.module_id
  join public.subjects s on s.id = m.subject_id
  join public.batches b on b.id = s.batch_id
  join public.courses c on c.id = b.course_id
  left join lateral (
    select source.action_kind, source.provider, source.provider_reference, source.label
    from public.lecture_delivery_sources source
    where source.lecture_id = l.id
      and source.action_kind = 'watch'::public.delivery_action_kind
      and (source.available_from is null or source.available_from <= now())
      and (source.available_until is null or source.available_until > now())
    limit 1
  ) ds on true
  where l.id = target_lecture
    and s.batch_id = target_batch
    and private.is_active_user()
    and private.has_batch_access(target_batch)
    and b.status <> 'archived'::public.batch_status
    and s.status = 'published'::public.academic_content_status
    and m.status = 'published'::public.academic_content_status
    and l.status = 'published'::public.lecture_status
    and l.delivery_mode in (
      'recorded'::public.lecture_delivery_mode,
      'hybrid'::public.lecture_delivery_mode
    )
    and (l.release_at is null or l.release_at <= now());
$$;

revoke all on function public.get_student_lecture_player_context(uuid,uuid) from public, anon;
grant execute on function public.get_student_lecture_player_context(uuid,uuid) to authenticated;

comment on function public.get_student_lecture_player_context(uuid,uuid) is
  'Returns only the selected released lecture and minimal player metadata for an enrolled active student. Google Drive action URLs are masked.';
