# In-app notification repair — release checklist

Branch: `fix/announcement-notification-pipeline`

## Scope for this phase

This phase enables in-app notifications only. Email and WhatsApp are deliberately deferred.

- Fixes the dispatcher to use `profiles.account_status`.
- Keeps the private dispatcher inaccessible to client roles.
- Saves an announcement and its in-app notifications in one transaction.
- Enforces Admin/Content Manager/Teacher scope checks on create and edit.
- Supports global, batch and subject announcement records.
- Reconciles in-app recipients when an announcement audience is edited.
- Adds the student navigation unread badge and individual/mark-all read controls.
- Does not create external outbox jobs, install an external delivery worker, or require Email/WhatsApp credentials or Vault secrets.
- New/edited announcements keep `email_requested` and `whatsapp_requested` false. The legacy channel-settings RPC and private external dispatcher are removed by the migration.

## Post-merge verification

1. Apply the timestamped migration through the normal Supabase migration release process.
2. Confirm no notification-dispatch cron job exists and no external outbox rows remain pending/failed.
3. Publish a global announcement and confirm all eligible active students receive one in-app notification.
4. Publish batch and subject announcements and verify audience selection follows the enrollment rules below.
5. Verify unrelated students receive nothing.
6. Verify a Teacher cannot create or edit announcements outside assigned scope.
7. Verify a future announcement is hidden until the scheduled time and expired announcements are no longer shown.
8. Verify the unread badge increments, individual Mark as read works, and Mark all read clears the count.
9. Edit an announcement's audience and verify removed recipients no longer retain its notification.
10. Verify Email/WhatsApp controls and preferences are absent from the current UI and no external jobs are created.

## Subject audience note

The current enrollment model associates students with batches, not individual subjects. A subject announcement therefore targets active eligible students enrolled in the selected batch, while retaining the selected subject on the announcement. A narrower subject-only audience requires a separate student-to-subject enrollment model.

## Deferred future phase: Email and WhatsApp

When the owner is ready to add external channels, handle them as a separate change:
- Select an Email API and configure provider credentials.
- Configure WhatsApp Business Platform and approved templates if needed.
- Reintroduce recipient preferences, outbox queueing, worker scheduling, retries, delivery reporting and spend controls.
- Preserve in-app as the required primary channel; external failures must never cancel in-app notifications.
