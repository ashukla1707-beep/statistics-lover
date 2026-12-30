# Integrated Live Classroom

Statistics Lover owns the lecture schedule, student authorization, classroom entry and attendance calculation. LiveKit supplies realtime audio/video transport. Google Meet, Google Drive automation and Apps Script are not part of this classroom path.

## Automatic session lifecycle

A live-class session is created or updated automatically when a lecture is saved with all of the following:

- Delivery mode is `live` or `hybrid`.
- Lecture status is `scheduled`, `live` or `published`.
- A scheduled start time is present.
- Duration is between 10 and 360 minutes.

The database creates one stable LiveKit room name per lecture. The room becomes joinable 15 minutes before the scheduled start. Supabase Cron checks the session lifecycle every minute. At the scheduled end, it closes the attendance calculation and finalizes each eligible enrollment. No teacher or admin start-attendance action exists.

The room is created by LiveKit automatically when the first authorized participant connects. Only a short-lived token minted by the `livekit-token` Edge Function can join the room. The token endpoint checks the user's enrollment or teacher assignment server-side.

## Attendance rules

- A student must accumulate at least 50% of the scheduled lecture duration to be Present.
- A student who meets the 50% threshold but first joins more than five minutes after the scheduled start is Late.
- Students below the threshold, including students who never join, are Absent.
- Early joining is allowed from 15 minutes before the start, but time before the scheduled start is not counted.
- Reconnects are accumulated; duplicate webhook event IDs are ignored.
- Automatic LiveKit attendance never overwrites a row whose source is `manual`.

Attendance is based on signed LiveKit server webhooks, not a client-side timer. The scheduled end caps counted participation time even if a browser remains connected longer.

## Development setup

The LiveKit Cloud project **Statistics Lover Development** is already configured for Supabase Development. The project URL, API key and secret are stored in Edge Function Secrets; do not create another key or expose these values in source control.

The following existing secrets must remain configured in Supabase **Development** → Edge Functions → Secrets:

- `LIVEKIT_URL` — the project's WebSocket URL, normally `wss://...`.
- `LIVEKIT_API_KEY` — the project's API key.
- `LIVEKIT_API_SECRET` — the corresponding API secret.

Do not put these values in GitHub, frontend environment variables, or the browser.

In the LiveKit Cloud project, create a webhook destination with this URL:

```text
https://wjsudutyvsssfhrdqvbr.supabase.co/functions/v1/livekit-webhook
```

Subscribe to:

- `room_started`
- `room_finished`
- `participant_joined`
- `participant_left`
- `participant_connection_aborted`
- `egress_started`
- `egress_updated`
- `egress_ended`

The egress event subscriptions are required for recording lifecycle updates. Use the same project's API key for webhook signing. The webhook function validates the JWT signature, issuer and SHA-256 payload hash before accepting events.

The relevant Supabase Development Edge Functions are:

- `livekit-token` — validates a Supabase user bearer token, verifies enrollment/staff authorization and issues a scoped room token. It also exposes whether a recording is in progress so all room participants can see the recording notice.
- `livekit-webhook` — validates LiveKit's signed webhook JWT and payload checksum. It handles both participant attendance events and Egress lifecycle events.
- `livekit-recording` — teacher/admin-only Egress start/stop and draft publish/unpublish controls. The function authenticates the user itself; gateway JWT verification is disabled only because the function performs that check.
- `lecture-recording-playback` — validates the user, enrollment and publication state, then rewrites the HLS playlist with short-lived signed URLs for private segments.

## Screen sharing and automatic recording

- Assigned teachers and administrators see the **Share screen** control in the in-app classroom. It uses LiveKit screen-share video and optional screen-share audio tracks. Students can see the shared screen alongside participant video.
- When an authorized teacher/admin joins the class, the browser schedules Egress to start at the lecture's scheduled start. If the teacher joins after the scheduled start, it starts immediately.
- LiveKit Egress uses a room-composite `grid` template and HLS output with six-second segments. The default LiveKit recording view includes camera and screen-share tracks.
- Recordings are stored in the private `lecture-recordings` bucket. The S3 access keys are used only server-side by `livekit-recording`; never expose them in the browser, Vercel frontend variables or Git.
- When the class reaches its scheduled end, the classroom asks Egress to stop before disconnecting. Room-composite Egress is also tied to the room lifecycle and stops when the room ends.
- `egress_ended` moves the row to `processing`. The webhook verifies that the HLS playlist and at least one media segment are readable in private Storage before the row becomes `ready`; otherwise it is marked `failed`.
- Every new recording starts as a **private draft**. A teacher/admin can preview it in **Live & Recorded Access** under the selected lecture, then publish it for enrolled students. It can be unpublished later.
- The student learning page shows **Watch class recording** only after a recording is ready and published. Playback checks enrollment and batch/content status and signs each HLS object temporarily; raw bucket paths are never public.

## Private recording storage setup — still required

The private bucket and database schema are provisioned in Development, but Egress cannot write recordings until the Supabase Storage S3 credentials have been generated and added to Development Edge Function Secrets.

In Supabase Dashboard → **Storage → S3 Configuration**, generate an S3 access key pair and copy the endpoint and region shown there. Then add these four secrets under **Edge Functions → Secrets** in the Development project:

- `SUPABASE_S3_ACCESS_KEY_ID`
- `SUPABASE_S3_SECRET_ACCESS_KEY`
- `SUPABASE_S3_ENDPOINT` — copy the exact Storage S3 endpoint from the dashboard.
- `SUPABASE_S3_REGION` — copy the exact Storage S3 region from the dashboard.

Do not send the access key or secret key in chat, commit them, or put them in browser/Vercel frontend configuration. Supabase S3 access keys are server credentials with broad bucket access and bypass Storage RLS.

## Test checklist

1. Confirm the existing LiveKit Development secrets and webhook endpoint; ensure the webhook subscribes to participant events plus `egress_started`, `egress_updated` and `egress_ended`.
2. Generate Supabase Storage S3 credentials and add the four `SUPABASE_S3_*` Edge Function Secrets in Development.
3. Create or edit a published/scheduled live lecture with a future start time and duration.
4. Verify a row appears in `live_classroom_sessions` with `join_opens_at = scheduled_at - 15 minutes`.
5. Join as an assigned teacher and student from separate browser sessions. Verify screen sharing, microphone audio and the visible recording notice.
6. At the scheduled start, verify a `live_classroom_recordings` row and LiveKit Egress `egress_started` event. Confirm HLS segments are uploaded to the private bucket.
7. At scheduled end, verify Egress stops; `egress_ended` arrives; the playlist and a media segment are verified; the row becomes `ready` and remains `draft`.
8. As teacher/admin, preview the draft in **Live & Recorded Access**, then publish it. Verify an enrolled student sees **Watch class recording** and playback works; an un-enrolled student and an unpublished draft must be denied.
9. Unpublish the recording and verify student access is denied again.
10. Separately verify automatic attendance finalization at the threshold and that manual overrides remain unchanged.

## Current rollout boundary

The integrated classroom, recording database schema, private bucket, and four relevant Edge Functions are deployed to Supabase Development. The existing LiveKit Cloud project secrets and webhook are configured. **Supabase Storage S3 credentials are still required** before recording can start; the recording endpoint returns a setup-required response until those secrets exist. End-to-end Egress upload/playback has not yet been tested. Production is unchanged.
