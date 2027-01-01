-- Restrict signed URL creation for announcement media to staff, assigned teachers,
-- and students who have an active in-app notification for that announcement.
drop policy if exists announcement_media_read_authorized on storage.objects;

create policy announcement_media_read_authorized
on storage.objects for select to authenticated
using(
  bucket_id='announcement-media'
  and private.is_active_user()
  and exists(
    select 1
    from public.announcement_attachments attachment
    join public.announcements announcement
      on announcement.id=attachment.announcement_id
    where attachment.storage_path=objects.name
      and (
        private.has_any_role(array['content_manager','admin','owner']::public.app_role[])
        or private.has_teacher_announcement_access(
          announcement.scope,announcement.batch_id,announcement.subject_id
        )
        or exists(
          select 1
          from public.in_app_notifications notification
          where notification.user_id=(select auth.uid())
            and notification.source_type='announcement'
            and notification.source_id=announcement.id
            and notification.available_at<=now()
            and (notification.expires_at is null or notification.expires_at>now())
        )
      )
  )
);
