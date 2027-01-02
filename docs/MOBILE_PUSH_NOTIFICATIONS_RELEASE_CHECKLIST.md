# Mobile push notifications — release checklist

In-app notifications remain the canonical record. Android push is an additional delivery surface for notifications marked important. Ordinary updates remain in the inbox only.

## Important-event policy

- Admin announcements: in-app always; Android push only when **Send as important mobile notification** is selected.
- Live classes: scheduled notice, 15-minute reminder, class-started notice and cancellation/reschedule updates.
- Learning content: published study material/notes/PYQs/references; future releases dispatch at the configured release time.
- Live-class recordings: push when the recording is ready and published.
- Tests: new schedule notice, 24-hour reminder and 1-hour (or 15-minute when created close to opening) reminder.
- Assignments: publication notice and 24-hour deadline reminder.
- Payment success: important confirmation.
- Other in-app notification kinds do not create a push job unless explicitly marked important.

The notification row is inserted first. Push outbox enqueue is isolated in its own exception handler, so a provider or queue problem never removes the in-app notification. Delivery retries use backoff; invalid/unregistered FCM tokens are deactivated.

## Firebase Android setup required

1. In Firebase Console, create/select the Statistics Lover Firebase project and register **both** Android app IDs because the CI workflow builds both variants:
   - Release: **com.statisticslover.app**
   - Debug: **com.statisticslover.app.debug** (the Gradle debug variant adds the `.debug` application ID suffix).
   Download `google-services.json` only after both apps are registered, and verify it contains a matching client for each package.
2. Add the file to the Android repository at `app/google-services.json` (or store its base64 content as GitHub Actions secret `FIREBASE_GOOGLE_SERVICES_JSON`). Do not commit credentials or service-account private keys.
3. In Firebase Project Settings → Service accounts, generate a private key for a service account that can send Firebase Cloud Messaging messages. Store the JSON privately; do not commit it.
4. Add these Supabase Edge Function secrets:
   - `FCM_SERVICE_ACCOUNT_JSON`: complete service-account JSON.
   - `MOBILE_PUSH_DISPATCH_TOKEN`: random high-entropy string, at least 32 characters.
5. Add the same dispatch token to Supabase Vault under `mobile_push_dispatch_token`.
6. After applying both migrations and deploying `mobile-push-dispatch`, run `select public.enable_mobile_push_dispatch();` as the owner. This installs the one-minute retry worker.
7. Build and distribute the signed Android APK with Firebase config included. Existing installs need the new APK to obtain an FCM token and register this device.

## Rollout and verification

- Apply the migrations to Development only after review; do not apply them to Production as part of branch testing.
- Deploy the Edge Function with JWT verification disabled; it authenticates the internal cron request using `x-mobile-push-token`.
- Register a test student's device, publish an urgent announcement and verify: in-app row, one outbox job per active device, FCM send result, lock-screen notification, tap-to-open route.
- Repeat with a scheduled live class, a class start, a published resource, a published recording, an upcoming test and an assignment deadline.
- Verify Android 13+ notification permission behavior and token refresh. On devices without Google Play services, FCM is unavailable and the in-app inbox remains functional.
- Do not store service-account credentials or FCM tokens in source control. Device tokens are stored in a table inaccessible to client roles and are only returned to the service-role delivery RPC.
