-- Explicitly deny direct client access to automatic-attendance internal tables.
-- All access is mediated by authenticated playback RPCs or service-role-only import RPCs.
create policy lecture_video_attendance_progress_deny_client_access
on public.lecture_video_attendance_progress
for all to authenticated using (false) with check (false);

create policy google_meet_attendance_imports_deny_client_access
on public.google_meet_attendance_imports
for all to authenticated using (false) with check (false);
