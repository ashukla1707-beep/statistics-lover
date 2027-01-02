-- Store completed LiveKit recordings as single MP4 objects in temporary Cloudflare R2.
-- The application exposes a short-lived download URL to assigned staff; Drive links remain
-- ordinary protected lecture delivery sources and are pasted by staff after manual upload.

alter table public.live_classroom_recordings
  add column if not exists file_path text,
  add column if not exists temporary_deleted_at timestamptz;

alter table public.live_classroom_recordings
  alter column playlist_path drop not null;

alter table public.live_classroom_recordings
  drop constraint if exists live_classroom_recording_path_check;

alter table public.live_classroom_recordings
  add constraint live_classroom_recording_path_check
  check (
    (file_path is not null and file_path like object_prefix || '/%')
    or
    (file_path is null and playlist_path is not null and playlist_path like object_prefix || '/%')
  );

create index if not exists live_classroom_recordings_temporary_retention_idx
  on public.live_classroom_recordings(status, temporary_deleted_at, ended_at);

comment on column public.live_classroom_recordings.file_path is
  'Private Cloudflare R2 object key for the completed MP4 recording.';

comment on column public.live_classroom_recordings.temporary_deleted_at is
  'Timestamp when the temporary R2 MP4 was explicitly deleted after staff saved an external recording link.';

comment on table public.live_classroom_recordings is
  'Private temporary MP4 files created by LiveKit Egress. Assigned staff download the file, upload it to their chosen video host, then save the protected lecture delivery link for students.';
