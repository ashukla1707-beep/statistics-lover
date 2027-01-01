# Announcement & notification repair — release checklist

Branch: `fix/announcement-notification-pipeline`

## What this branch changes

- Fixes the in-app dispatcher to use `profiles.account_status`, the column present in the Development schema.
- Keeps internal dispatchers private. Authenticated users receive access only to the guarded public RPCs; they do not receive direct EXECUTE on the private dispatch functions.
- Adds `save_announcement_with_channels`, which saves the announcement and required in-app notifications in one transaction. Email/WhatsApp outbox creation is a best-effort nested operation: a queueing exception rolls back only the optional external operation, returns an Admin warning, and never cancels successful in-app delivery.
- Checks both the existing and requested announcement scope when a teacher edits an announcement.
- Keeps the old save/channel RPCs as guarded compatibility wrappers.
- Rechecks active account state and email/WhatsApp preferences when a job is claimed, refreshes destination details, and skips no-longer-eligible jobs.
- Adds retry backoff and stale-worker recovery so failures are not retried every minute and crashed jobs do not remain stuck in `processing`.
- Schedules the outbox worker every minute through `pg_cron` and `pg_net`.
- Adds the student navigation unread badge with refresh on route changes, app focus, local notification updates and a 60-second visible-tab refresh.

## Delivery channel guarantee

- In-app notifications are the primary channel. Publishing is successful only when the announcement and its eligible in-app notifications can be committed together.
- Email and WhatsApp are optional additional channels. A failure while creating external outbox rows is isolated and reported to the Admin; it does not roll back the announcement or in-app notifications.
- Provider delivery failures happen later in the worker and likewise do not affect the already-created in-app notifications.
- Do not describe external provider delivery as exactly-once. Outbox deduplication prevents duplicate queue rows, but a worker crash after provider acceptance can still result in a repeated external delivery unless the provider supports an idempotency key.

## Provider and Vault setup still required after migration

The scheduler is installed by the migration, but it intentionally does nothing until the following two values are added to Supabase Vault. Do not put the service-role key in GitHub, browser variables, or this repository.

Run this in the Supabase SQL editor with an Owner/administrator:

```sql
select vault.create_secret(
  'https://wjsudutyvsssfhrdqvbr.supabase.co/functions/v1/notification-dispatch',
  'notification_dispatch_url',
  'Edge Function URL used by the scheduled notification worker'
);

select vault.create_secret(
  '<SERVICE_ROLE_KEY_FROM_SUPABASE_PROJECT_SETTINGS>',
  'notification_dispatch_service_role_key',
  'Service role JWT used only by the scheduled notification worker'
);
```

If either secret already exists, update that Vault secret rather than creating a duplicate.

The existing Edge Function also requires these provider secrets in Supabase Edge Function secrets:

- Email: `RESEND_API_KEY`, `EMAIL_FROM`
- WhatsApp: `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_TEMPLATE_NAME`
- Optional: `WHATSAPP_TEMPLATE_LANGUAGE`, `WHATSAPP_GRAPH_VERSION`

Email remains enabled by default for students; WhatsApp remains opt-in and requires a profile phone number. Provider credentials and an approved WhatsApp template are external setup dependencies.

## Post-merge verification

1. Apply the timestamped migration with the normal Supabase migration release process.
2. Deploy the updated `supabase/functions/notification-dispatch` Edge Function from the merged repository revision.
3. Configure the Resend and WhatsApp provider secrets in the Edge Function first. Only after providers are ready, add/verify the two Vault scheduler secrets above; otherwise the worker can exhaust its five retries while credentials are missing.
4. Confirm the cron job exists:
   ```sql
   select jobname, schedule, active
   from cron.job
   where jobname = 'statistics-lover-notification-dispatch';
   ```
5. Publish a test global announcement, then a batch announcement and a subject announcement.
6. Verify an eligible active student sees one in-app notification, the unread badge increments, and mark-read/mark-all-read update the badge.
7. Verify an unrelated student receives no notification.
8. Verify a teacher cannot create or edit an announcement outside assigned scope.
9. Verify a future announcement is hidden until its scheduled time, and an expired announcement is hidden.
10. Simulate an external outbox enqueue failure and verify the announcement plus in-app notifications still commit while the Admin sees an optional-channel warning.
11. Test email and WhatsApp with opted-in and opted-out profiles. Confirm sent jobs are not duplicated; simulate a provider failure and verify retry delay and eventual terminal failure after five attempts.
12. Verify archived/draft announcements do not leave future notifications or pending external deliveries waiting to send.

## Subject audience note

The current enrollment model associates students with batches, not individual subjects. The repair therefore targets the active student enrollments in the selected batch for a subject announcement, while retaining and validating the selected subject on the announcement. It does not invent a student-to-subject roster that the current schema does not contain. A truly narrower subject audience requires a separate subject-enrollment data model.
