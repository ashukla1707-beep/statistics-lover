# AI question extraction setup

This feature branch includes the upload/review UI and the Edge Function source. It is not deployed, and this setup has not been applied to any Supabase project.

## Required setup in a development Supabase project

1. Review and run `ASSESSMENT_QUESTION_SOURCE_STORAGE_SETUP.sql` in the SQL Editor of a **development** project only. It creates a private `assessment-question-sources` bucket with staff-only upload/read/delete policies.
2. Deploy `supabase/functions/extract-assessment-questions/index.ts` as the `extract-assessment-questions` Edge Function. Keep JWT verification enabled.
3. In Edge Function Secrets, configure:
   - `GEMINI_API_KEY` — your Google AI Studio API key (add it directly in the dashboard; never put it in the browser or repository).
   - `SUPABASE_URL` and `SUPABASE_ANON_KEY` (or `SUPABASE_PUBLISHABLE_KEY`) if they are not already supplied by the Edge Function runtime.
   - Optional: `OPENAI_EXTRACTION_MODEL` (defaults to `gpt-4.1`).
   - Optional: `OPENAI_GENERATION_MODEL` (defaults to `gpt-4.1`) for AI question generation.
   - Optional: `APP_ORIGIN` to restrict CORS to the app origin.
4. Test with a non-sensitive sample image and PDF using a teacher account. Confirm original files remain private and the returned questions are drafts until reviewed and saved.

## Security and behaviour

- The function verifies the Supabase user token and checks the `user_roles` table for teacher, content_manager, admin, or owner.
- Storage paths are scoped to the authenticated user's ID. The source bucket is private.
- The Gemini key is read only by the Edge Function.
- The extraction response is limited to 100 questions. Extracted questions must be reviewed; nothing is published automatically.
- Handwriting and mathematical OCR can be imperfect. Low-confidence or illegible content must be corrected by a teacher before saving.

## Not done

No bucket, policy, Edge Function, secret, database migration, or production setting has been changed by committing these source files. Deployment and database setup require a separate explicit approval.
