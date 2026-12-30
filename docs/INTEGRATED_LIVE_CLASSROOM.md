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

Create a LiveKit Cloud project at https://cloud.livekit.io and generate a project API key.

In Supabase **Development** → Edge Functions → Secrets, add:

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

Use the same project's API key for webhook signing. The webhook function validates the JWT signature, issuer and SHA-256 payload hash before accepting events.

The relevant Supabase Development Edge Functions are:

- `livekit-token` — requires a valid Supabase user JWT.
- `livekit-webhook` — accepts LiveKit's signed webhook JWT and validates it itself.

## Test checklist

1. Add LiveKit Development secrets and configure the webhook URL/event subscriptions.
2. Create or edit a published/scheduled live lecture with a future start time and duration.
3. Verify a row appears in `live_classroom_sessions` with `join_opens_at = scheduled_at - 15 minutes`.
4. Verify an enrolled student sees the live classroom link; a non-enrolled account must be denied.
5. Join as teacher and student from separate browser sessions. Confirm signed join/leave events appear in `live_classroom_webhook_events` and participant connection seconds accumulate.
6. At the scheduled end, verify `lecture_attendance` is finalized as Present/Late/Absent and a manual override remains unchanged.

## Current rollout boundary

The scheduling migration and both Edge Functions are deployed to the Supabase Development project. The LiveKit Cloud project keys and webhook destination are external provider configuration and are not yet set. Until those three secrets and the webhook are configured, the classroom route can show schedule state but cannot establish an audio/video connection. Production is unchanged.
