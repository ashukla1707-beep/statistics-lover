# AI question extraction setup

This feature branch includes the upload/review UI and the Edge Function source. It is not deployed, and this setup has not been applied to any Supabase project.

## Required setup in a development Supabase project

1. Review and run `ASSESSMENT_QUESTION_SOURCE_STORAGE_SETUP.sql` in the SQL Editor of a **development** project only. It creates a private `assessment-question-sources` bucket with staff-only upload/read/delete policies.
2. Deploy both `supabase/functions/extract-assessment-questions/index.ts` and `supabase/functions/generate-assessment-questions/index.ts` as Edge Functions named `extract-assessment-questions` and `generate-assessment-questions`. Keep JWT verification enabled for both.
3. In Edge Function Secrets, configure:
   - `OPENAI_API_KEY` — your OpenAI API key (add it directly in the dashboard; never put it in the browser or repository).
   - `SUPABASE_URL` and `SUPABASE_ANON_KEY` (or `SUPABASE_PUBLISHABLE_KEY`) if they are not already supplied by the Edge Function runtime.
   - Optional: `OPENAI_EXTRACTION_MODEL` (defaults to `gpt-4.1`).
   - Optional: `OPENAI_GENERATION_MODEL` (defaults to `gpt-4.1`) for AI question generation.
   - Optional: `APP_ORIGIN` to restrict CORS to the app origin.
4. Test with a non-sensitive sample image and PDF using a teacher account. Confirm original files remain private and the returned questions are drafts until reviewed and saved.

## Security and behaviour

- The function verifies the Supabase user token and checks the `user_roles` table for teacher, content_manager, admin, or owner.
- Storage paths are scoped to the authenticated user's ID. The source bucket is private.
- The OpenAI key is read only by the Edge Function.
- The extraction response is limited to 100 questions; generation is limited to 25 questions per batch. Generated and extracted questions must be reviewed; nothing is published automatically.
- Generation supports topic, subject, optional syllabus context, difficulty, type and quantity. Exact normalized prompt matches are flagged in the review UI; teachers must decide whether to keep or discard potential duplicates.
- Handwriting and mathematical OCR can be imperfect. Low-confidence or illegible content must be corrected by a teacher before saving.

## Not done

No bucket, policy, Edge Function, secret, database migration, or production setting has been changed by committing these source files. Deployment and database setup require a separate explicit approval.
