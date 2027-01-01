# Integrated Live Classroom

Statistics Lover owns the lecture schedule, student authorization, classroom entry and attendance calculation. LiveKit supplies realtime audio/video transport and MP4 recording. LiveKit recordings are downloaded by staff from temporary Cloudflare R2 storage and then manually uploaded to Google Drive; there is no Google OAuth or automatic Drive transfer.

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
- `lecture-recording-playback` — legacy playback for any earlier HLS-format classroom recordings. New classroom recordings use the manual MP4-to-Drive workflow below.

## Screen sharing and automatic MP4 recording

- Assigned teachers and administrators see the **Share screen** control in the in-app classroom. LiveKit room-composite recording captures the classroom layout, including camera and shared-screen content.

- In the live meeting UI, a student sees their own camera tile plus the teacher's camera and active shared screen; other students' camera tiles are hidden. Student clients also unsubscribe from other students' camera and screen-share tracks to avoid unnecessary video delivery. An approved student's microphone audio remains available to the room through a hidden audio-only player.
- Student camera and microphone publishing are both denied by default in the signed join token. Students can raise one hand/request for microphone and camera access together; the teacher can grant each permission independently. The teacher can also use **Allow mic for everyone** to grant microphone publishing permission to all currently connected and eligible students in one action. After approval, each student still turns the relevant device on themselves. Revoking either permission mutes any active published track before the server removes that source permission.
- Student join tokens explicitly set `canPublish: false` while retaining data-channel publishing for raise-hand requests. Teacher grants update both `can_publish: true` and the exact `can_publish_sources` list; revoking the last source sets `can_publish: false`. The frontend reads LiveKit's authoritative `Participant.permissions` state on permission-change events rather than relying only on metadata.
- Remote participant microphone audio is rendered through one dedicated audio element per remote speaker; local microphone audio is never attached to the local participant tile. The classroom listens for LiveKit's audio-playback-blocked event and shows **Enable class sound** so a teacher/student can explicitly unlock browser audio playback. Microphone publish errors are surfaced in the classroom UI instead of silently leaving the mute button unchanged.
- Remote audio sink elements remain mounted in a persistent off-screen container outside the normal/immersive screen-share layout switch. Entering or exiting the student's fullscreen shared-screen view must not unmount the teacher audio sink or interrupt class audio.
- Teacher clients explicitly reconcile remote student microphone subscriptions when a per-student permission is granted/revoked and when an approved student microphone track is published. Student clients continue to receive the teacher's camera, microphone and screen-share tracks and only approved peer microphones. Permission updates must not alter local teacher publications.
- On the teacher client, the immediate permission result returned by the authenticated server action and the corresponding server-managed participant metadata take precedence over a remote LiveKit permission snapshot that may be stale while room events propagate. Student tokens must continue to set `canUpdateOwnMetadata: false`; students cannot self-approve through metadata. Teacher audio sink elements remain mounted for every remote student, while actual microphone subscription remains restricted to students with server-approved microphone permission.
- When a student joins or reconnects while the teacher is already sharing, their client explicitly subscribes to the teacher camera, microphone and screen-share publications. A teacher track published after a student has joined triggers an immediate explicit subscription. The screen-share tile and picker remain present during track-subscription warm-up. Student clients continue to unsubscribe from other students' camera and screen-share tracks and subscribe to another student's microphone only after approval. The selected shared-screen presenter is preserved during participant and permission-state refreshes.
- Staff have a **Full screen** control for the live meeting stage. Students do not see internal recording-status or peer-visibility implementation notices. On a student's view, the teacher's shared-screen tile can be opened by double-tapping it or using **Expand screen**; immersive mode shows only the shared screen, with an **Exit screen view** control and Escape-key support. The teacher/admin also has a separate **End class** action, with a confirmation step. It stops active Egress, closes the LiveKit room for everyone and prevents new joins. Before scheduled start the session is cancelled; after scheduled start the session end is moved to the actual end time and the existing scheduled finalizer completes attendance.
- When an authorized teacher/admin joins, the browser schedules Egress to start at the lecture's scheduled start. If they join after the scheduled start, it starts immediately. The client retries the server-side start request if the request reaches the function slightly before the scheduled timestamp (for example, because of browser timer precision or clock skew), and keeps retrying while the authorized staff member remains connected and the lecture is still in progress.
- LiveKit Egress creates one MP4 file, `class-recording.mp4`, in a private Cloudflare R2 bucket. R2 is temporary staging only; Statistics Lover does not automatically connect to Google Drive.
- The recording uses the public `/recording-template` route as a custom RoomComposite layout. The signed LiveKit participant metadata marks authorized teaching staff as `recordingRole=teacher` and students as `recordingRole=student`. The template connects with `autoSubscribe: false` and subscribes only to the selected teacher/presenter camera, microphone and screen-share tracks, plus a student's microphone when that student's server-controlled `microphoneAllowed` metadata is true. Student cameras are never subscribed or rendered by the recording template.
- Student camera and microphone publishing are both denied by default in the signed join token; students can send data-channel requests for camera or microphone access. The teacher sees these in **Student permissions** and can approve each media type separately for a specific student. The student's camera or microphone control unlocks only after the server accepts the teacher's permission update; the student must then explicitly turn the device on. The teacher can revoke either permission at any time. Revocation mutes any active published track before removing that source from the student's LiveKit publishing permissions.
- The server validates that the requester is the assigned teacher/admin/owner, that the target is a connected student, and that the student is enrolled in the lecture batch. Bulk microphone access is restricted to connected students whose enrollments are valid for the lecture schedule. The trusted permission change updates the participant's LiveKit permission and server-managed metadata; clients cannot change their own metadata to self-approve. The recording template reacts to metadata changes and subscribes only to approved student microphone tracks.
- When the teacher shares a screen, the shared screen fills the main 16:9 canvas with `object-fit: contain`, while the teacher camera appears in a small inset. Without an active share, the teacher camera fills the canvas. The teacher's microphone is always attached; only explicitly approved and unmuted student microphones are mixed into the MP4. Student video and screen-share audio remain excluded.
- Screen sharing requests 1920×1080 at 30 fps with the `detail` content hint and an 8 Mbps publication bitrate. Egress renders at 1920×1080, 30 fps and 8 Mbps video, with 192 kbps audio. Output quality cannot exceed the resolution actually captured by the teacher's browser/display or the quality delivered over the network.
- At the scheduled end, the classroom asks Egress to stop before disconnecting. Room-composite Egress is also tied to room lifecycle and stops when the room ends.
- `egress_ended` moves the database row to `processing`. The webhook checks the expected R2 object with `HeadObject`; only a non-empty MP4 becomes `ready`.
- In **Live & Recorded Access**, assigned staff can download the MP4 through a short-lived signed URL. They upload it to Google Drive manually, paste the HTTPS Drive link into the existing **Watch recording** field, and choose **Save recording access**. Live-only lectures can use this recording-link field too.
- Saving the Drive link uses the existing protected lecture-delivery flow. Students see the Watch recording action only after enrollment, lecture publication/release and availability checks pass. Google Drive's own sharing permissions must also permit the intended students to view the file.
- After verifying that the Drive copy works and the link is saved in Statistics Lover, staff can explicitly delete the temporary R2 object. The database retains the recording metadata and deletion timestamp.
- All R2 keys stay server-side. Never put them in Git, browser code or Vercel frontend variables.

## Development R2 configuration

The private Development bucket `statistics-lover-recordings-temp` and the four `R2_*` Edge Function secrets are configured. Do not recreate credentials, expose values in chat, or commit them. LiveKit and the S3 SDK use region `auto`; keep public bucket access disabled. A bucket lifecycle rule that expires temporary objects after an agreed retention period is recommended as a backstop for recordings that are never manually deleted.

## Test checklist

1. Confirm the existing LiveKit Development secrets and webhook endpoint; ensure the webhook subscribes to participant events plus `egress_started`, `egress_updated` and `egress_ended`.
2. Confirm the existing private R2 bucket and `R2_*` Development Edge Function secrets are still configured; never expose their values.
3. Create or edit a published/scheduled live lecture with a future start time and duration.
4. Verify a row appears in `live_classroom_sessions` with `join_opens_at = scheduled_at - 15 minutes`.
5. Join as an assigned teacher and at least two students from separate browser sessions. Verify that each student sees their own tile, the teacher camera and teacher shared screen only. Confirm other students' camera and screen-share tracks are not subscribed by student clients. Start screen sharing before a second student joins late and verify the late joiner subscribes to the already-active share. Verify Full screen on mobile and desktop. Check teacher/student remote audio, including **Enable class sound** where autoplay is blocked.
   - Use the teacher as speaker: verify the student's normal view hears teacher audio, then open and exit the student's immersive/fullscreen shared-screen view several times; teacher audio must continue without rejoining.
6. As the teacher, allow and revoke camera and microphone access independently for individual connected students. Confirm both are locked by default, student requests appear in the teacher panel, approved media must be enabled by the student, revoked tracks are muted, approved student microphone audio is heard by the room, and student camera video is never recorded. While permissions are granted/revoked, the teacher's own microphone, camera and screen share must remain live, and the teacher must hear the approved student's microphone without rejoining.
7. Use **End class** as the teacher and confirm that all participants are disconnected, new joins are rejected, active recording is stopped, and attendance is finalized by the existing scheduled finalizer. Also verify ending before the scheduled start cancels the session and prevents joins.
8. Verify a recording row and LiveKit Egress `egress_started` event at the scheduled start. If the first request is answered with `waiting`, verify the client retries until the server accepts the start. Confirm the single MP4 is created in the private R2 bucket. In the recording, confirm student cameras are absent, the teacher is the only camera inset, and the teacher's shared screen is the main content. Verify no student audio is present before approval; after one student requests to speak, approve only that student, have them unmute, and confirm their doubt is recorded; revoke permission and confirm their microphone is muted and no longer recorded.
9. At scheduled end, verify Egress stops; `egress_ended` arrives; R2 `HeadObject` confirms a non-empty MP4; the row becomes `ready` and remains a private draft.
10. As assigned staff, download the MP4 through the signed link and verify the file plays. Upload it manually to Google Drive, paste the Drive link into **Watch recording**, save it, and verify the enrolled-student action appears only after lecture/enrollment release rules pass.
11. Delete the temporary R2 object from the staff panel and verify the database deletion timestamp is set while the Google Drive delivery link remains available to eligible students.
12. Separately verify automatic attendance finalization at the threshold and that manual overrides remain unchanged.

## Current rollout boundary

The integrated classroom and recording schema are deployed to Supabase Development. The R2 MP4 migration is applied and the private R2 bucket/secrets are configured. Current Development Edge Functions are `livekit-recording` v10, `livekit-token` v13 and `livekit-webhook` v10 (all ACTIVE). The fullscreen audio-sink and teacher-side approved-microphone subscription fixes are on feature branch `feature/integrated-live-classroom-attendance`; GitHub Quality run #1176 passed migration validation, TypeScript, SVG unit tests, ESLint and build. Matching Vercel Preview `https://statistics-lover-agle2w5sl-statistics-lover.vercel.app` is READY from application commit `2f0851e30e227ccb079a588d8b7253d5ca4cd416`. Two earlier MP4 files have been created, verified non-empty in R2, and marked ready. Separate-device acceptance of the latest fullscreen and permission changes is still pending. Production is unchanged.


## Recording template origin validation — January 2, 2027

The `livekit-recording` start action requires the Egress custom template to be served from the same approved Statistics Lover origin as the classroom page. Keep this host allowlist current when the Vercel or Cloudflare deployment domains change.

Accepted origins:
- `https://statistics-lover.vercel.app` and Vercel project preview aliases matching `statistics-lover-*-statistics-lover.vercel.app`.
- Stable Cloudflare Worker origin `https://statistics-lover.hiddenlovewithstatistics.workers.dev`.
- Cloudflare preview origins matching `<6–16 hex deployment id>-statistics-lover.hiddenlovewithstatistics.workers.dev`.
- The legacy fixed classroom preview hostname retained for compatibility.

The template URL must be exactly the same origin plus `/recording-template`; HTTPS is mandatory and query strings/fragments are rejected. This restriction remains separate from authenticated staff authorization and lecture assignment checks. Unknown hosts must not be broadly accepted.

Ad test 11 exposed the old eight-character-only Cloudflare preview check: the start request returned HTTP 400 before a recording row or Egress job was created. Development `livekit-recording` v23 applies the expanded validation and emits safe host/path/reason diagnostics on rejection. A new live class is still required to prove that Egress starts, finalizes, stores a non-empty MP4 in private R2 and becomes playable. The ended Ad test 11 session has no recoverable recording.
