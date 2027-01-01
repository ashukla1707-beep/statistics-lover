-- Keep all Google Drive learning-resource URLs server-side.
-- Student metadata still includes the resource ID/provider/labels, but the source URL
-- is resolved only by the authenticated lecture-recording-playback gateway.

create or replace function private.get_batch_learning_resources(target_batch uuid)
returns table (
  resource_id uuid,
  resource_scope public.learning_resource_scope,
  subject_id uuid,
  module_id uuid,
  lecture_id uuid,
  resource_kind public.learning_resource_kind,
  title text,
  description text,
  provider public.learning_resource_provider,
  action_url text,
  action_label text,
  file_name text,
  mime_type text,
  size_bytes bigint,
  resource_position integer
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    r.id,
    r.scope,
    r.subject_id,
    r.module_id,
    r.lecture_id,
    r.kind,
    r.title,
    r.description,
    s.provider,
    case
      when s.provider = 'google_drive'::public.learning_resource_provider then ''
      else s.provider_reference
    end as action_url,
    coalesce(
      s.action_label,
      case r.kind
        when 'study_material'::public.learning_resource_kind then 'Open material'
        when 'notes'::public.learning_resource_kind then 'Open notes'
        when 'pyq'::public.learning_resource_kind then 'Open PYQ'
        when 'reference'::public.learning_resource_kind then 'Open resource'
      end
    ) as action_label,
    s.file_name,
    s.mime_type,
    s.size_bytes,
    r.position
  from public.learning_resources r
  join public.learning_resource_sources s on s.resource_id = r.id
  where r.batch_id = target_batch
    and private.has_batch_access(target_batch)
    and r.status = 'published'::public.academic_content_status
    and (r.release_at is null or r.release_at <= now())
  order by r.position, r.created_at;
$$;

revoke all on function private.get_batch_learning_resources(uuid) from public;
grant execute on function private.get_batch_learning_resources(uuid) to authenticated;

create or replace function public.get_batch_learning_resources(target_batch uuid)
returns table (
  resource_id uuid,
  resource_scope public.learning_resource_scope,
  subject_id uuid,
  module_id uuid,
  lecture_id uuid,
  resource_kind public.learning_resource_kind,
  title text,
  description text,
  provider public.learning_resource_provider,
  action_url text,
  action_label text,
  file_name text,
  mime_type text,
  size_bytes bigint,
  resource_position integer
)
language sql
stable
security invoker
set search_path = ''
as $$
  select * from private.get_batch_learning_resources(target_batch);
$$;

revoke all on function public.get_batch_learning_resources(uuid) from public;
grant execute on function public.get_batch_learning_resources(uuid) to authenticated;

comment on function public.get_batch_learning_resources(uuid) is
  'Returns released learning resources only for students with batch access. Google Drive provider URLs are deliberately omitted and resolved only by the authenticated streaming gateway.';
