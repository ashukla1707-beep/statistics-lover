# Automatic attendance setup

Statistics Lover supports two automatic attendance sources. The app does not use Google Meet's live participant API for student evaluation. Google's documentation says the Meet REST API is not intended for performance tracking or user evaluation within a domain. Live-class attendance is imported from Meet's built-in attendance report instead.

## Recorded lectures in Statistics Lover

New MP4/WebM videos uploaded to the private lecture-videos bucket register their duration from the staff uploader's local video metadata. A student is automatically marked **Present** after watching at least 80% of the recording's unique forward timeline.

- The tracker runs only for the native Statistics Lover private video player.
- Replaying the same section does not increase the unique watched-time counter.
- Large forward seeks, backward replays and long disconnected intervals do not earn progress.
- The player resumes from the furthest accepted point.
- A manual staff record always overrides an automated record.
- Existing private video uploads without registered duration must be re-uploaded to enable automatic attendance.
- Google Drive iframe recordings do not expose watch progress to the app and remain manual for recorded-video attendance.

## Live Google Meet classes

Google Meet's built-in Attendance tracking must be enabled for the meeting. Google currently lists Workspace Essentials, Business Plus, Enterprise Starter, Enterprise Essentials, Enterprise Standard, Enterprise Plus, Education Plus and the Teaching and Learning Upgrade as eligible editions. A personal free Google account is not on this eligibility list. Workspace administrators can disable attendance reporting, and Education Plus / Teaching and Learning Upgrade users receive reports automatically for meetings with two or more participants. After the meeting, the organiser receives an attendance spreadsheet containing participant name/email and join/exit/duration details.

### One-time setup

1. In Google Drive, create a folder such as **Statistics Lover Attendance Reports**.
2. Open the Apps Script editor at https://script.google.com/, create a standalone project and paste scripts/google-meet-attendance-import.gs.
3. In **Project Settings → Script Properties**, add:
   - **SUPABASE_FUNCTION_URL**: https://wjsudutyvsssfhrdqvbr.supabase.co/functions/v1/google-meet-attendance-import
   - **IMPORT_SECRET**: the same long random value configured as the Supabase Edge Function secret **GOOGLE_MEET_ATTENDANCE_IMPORT_SECRET**
   - **ATTENDANCE_REPORT_FOLDER_ID**: the ID of the Drive folder created in step 1.
4. Run installStatisticsLoverAttendanceTrigger() once and approve the requested Google Drive, Sheets and URL Fetch permissions.
5. In Supabase Development → Edge Functions → Secrets, set GOOGLE_MEET_ATTENDANCE_IMPORT_SECRET to the same random value used in Script Properties.

### After each live class

1. Enable **Attendance tracking** in the Google Calendar event's conference settings or in Meet's Host controls.
2. After the meeting, locate the organiser's Google Sheets attendance report.
3. In Statistics Lover Admin → Attendance, select the matching live/hybrid lecture and copy the displayed filename prefix **SL-ATTENDANCE-<lecture UUID>**.
4. Rename the report to start with that prefix, then move it into the configured Drive folder.
5. The time-based script scans the folder every five minutes and imports the report. A file is imported only once; moving the same report again does not duplicate attendance.

### Live-class classification defaults

- A matched participant who stayed for at least 50% of the scheduled lecture duration is **Present** when they joined within the first five minutes.
- The same duration with a join later than five minutes after the scheduled start is **Late**.
- A missing email match or attendance duration below 50% of the scheduled lecture is **Absent**.
- Students whose email is absent from the Meet report (for example, phone dial-ins without a matching email) cannot be matched automatically and will be treated as absent. Staff can correct these cases manually.
- Imported Meet rows never overwrite an existing **manual** staff record.

The importer requires the Supabase Edge Function secret to be configured before it will accept reports. Production is not modified by this feature branch.
