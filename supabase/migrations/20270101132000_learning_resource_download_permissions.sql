-- Resource downloads are opt-in. Existing and new resources default to in-app viewing only.
alter table public.learning_resource_sources
  add column if not exists downloadable boolean not null default false;

comment on column public.learning_resource_sources.downloadable is
  'Whether a batch-enrolled student may explicitly download this protected learning resource. In-app preview remains available independently.';

create or replace function public.get_batch_learning_resource_download_flags(target_batch uuid)
returns table (
  resource_id uuid,
  downloadable boolean
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    r.id as resource_id,
    coalesce(s.downloadable, false) as downloadable
  from public.learning_resources r
  join public.learning_resource_sources s on s.resource_id = r.id
  where r.batch_id = target_batch
    and private.has_batch_access(target_batch)
    and r.status = 'published'::public.academic_content_status
    and (r.release_at is null or r.release_at <= now())
  order by r.position, r.created_at;
$$;

revoke all on function public.get_batch_learning_resource_download_flags(uuid) from public;
revoke all on function public.get_batch_learning_resource_download_flags(uuid) from anon;
grant execute on function public.get_batch_learning_resource_download_flags(uuid) to authenticated;

comment on function public.get_batch_learning_resource_download_flags(uuid) is
  'Returns only download permission flags for currently released learning resources in a batch the signed-in student can access. It never returns source URLs.';
