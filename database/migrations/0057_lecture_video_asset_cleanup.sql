-- Add an authorized metadata cleanup step after a manager removes the private Storage object.
create or replace function private.delete_lecture_video_asset(target_asset_id uuid)
returns boolean
language plpgsql
security definer
set search_path=''
as $$
declare
  asset public.lecture_video_assets%rowtype;
begin
  if auth.uid() is null or not private.is_active_user() then
    raise exception 'An active signed-in account is required.';
  end if;

  select * into asset
  from public.lecture_video_assets a
  where a.id=target_asset_id
  for update;

  if not found then return true; end if;
  if not private.can_manage_lecture_video(asset.lecture_id) then
    raise exception 'You are not assigned to manage this lecture.';
  end if;

  if exists (
    select 1 from storage.objects o
    where o.bucket_id=asset.bucket_id and o.name=asset.object_path
  ) then
    raise exception 'Remove the private Storage object before deleting its upload record.';
  end if;

  delete from public.lecture_video_assets where id=asset.id;
  return true;
end;
$$;

revoke all on function private.delete_lecture_video_asset(uuid) from public,anon;
grant execute on function private.delete_lecture_video_asset(uuid) to authenticated;

create or replace function public.delete_lecture_video_asset(target_asset_id uuid)
returns boolean
language sql
security invoker
set search_path=''
as $$ select private.delete_lecture_video_asset(target_asset_id); $$;

revoke all on function public.delete_lecture_video_asset(uuid) from public,anon;
grant execute on function public.delete_lecture_video_asset(uuid) to authenticated;
