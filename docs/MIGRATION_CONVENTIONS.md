# Supabase migration conventions

## Active migration directory

The Supabase CLI migration history is maintained exclusively in `supabase/migrations/`.

- New files must be named `YYYYMMDDHHMMSS_description.sql`.
- The 14-digit timestamp must be unique and later than the latest migration already committed.
- Do not rename or renumber a migration that has been applied to a database.
- Before release, compare the committed files with `supabase migration list` for the target environment.

## Legacy migration archive

`database/migrations/` is a historical reference archive retained for project context and review. It contains older four-digit sequence names from multiple independent feature histories. Those names are not the active Supabase CLI migration identifiers and must not be used to apply schema changes.

Do not “resolve” duplicate four-digit prefixes by renaming files in the archive. Make new schema changes in the active timestamped directory instead.

## Verification

Run `npm run check:migrations` before opening a pull request. The check enforces the active directory's filename format and version uniqueness. CI runs the same check.
