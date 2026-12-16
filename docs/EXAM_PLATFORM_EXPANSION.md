# Statistics Lover — Exam Platform Expansion

Status: approved for development on `feature/exam-platform-expansion` (2026-12-16).
Production deployment and production database changes are not authorized by this plan.

## Product scope

Build a first-party examination workflow inspired by common online exam platforms, with Statistics Lover branding and a statistics-first mathematical authoring experience.

### Authoring and question bank
- Unlimited question records; pagination is a display concern, not a question-count cap.
- Manual creation/editing for single-choice, multiple-select, numeric, short-answer and (planned) descriptive questions.
- Rich mathematical content with editable LaTeX and rendered preview in prompts, options, explanations and solutions.
- Preserve source attribution, difficulty, marks, negative marks and subject/module/lecture scope.
- Keep correct answers and answer keys protected from student-facing reads.

### Import and AI authoring
- Bulk import currently supports CSV, Excel (.xlsx) and Word (.docx) files with a preview, row-level validation and safe retry of only unsaved rows; legacy .xls/.doc and direct PDF table import remain unsupported. All imported questions are saved as drafts.
- Browser-based PDF text extraction and local OCR for images/scanned pages (Tesseract.js); no external AI API. Teachers review and save extracted questions as drafts.
- AI question generation is intentionally excluded; questions are created manually or imported from files.
- AI question generation has been intentionally removed from scope; teachers create questions manually or import them from supported files.
- Extract question text, options, tables and mathematical expressions; produce editable LaTeX.
- Preserve original source images and extraction confidence/diagnostics for staff review.
- Never auto-publish extracted/generated content. Require staff review and explicit save.

### Test authoring and delivery
- Compose tests from reusable bank questions or create new questions inline without leaving Test Builder.
- Dynamic sections and question counts; no hard-coded 10-question limit.
- Per-question marks/negative marks, test duration, attempts, instructions, randomization and schedule controls.
- Student runner with timer, palette, answered/unanswered/review states, autosave/resume, navigation and submit confirmation.
- Render mathematical content consistently in authoring, student attempt, review and PDF output.

### Analytics and output
- Student and staff analytics based on immutable attempt snapshots: score, accuracy, time, subject/topic strengths, weak areas and attempt trends.
- Printable/exportable question paper, answer key and detailed solution PDF with equation-safe rendering and optional institute branding.

## Delivery phases

1. **Foundation:** audit existing assessment flows and constraints; introduce a shared mathematical-content model/rendering approach; verify there is no database question-count cap; improve manual authoring.
2. **Inline test authoring and import:** create/edit questions from Test Builder; bulk import with validation and deduplication.
3. **Image extraction:** upload printed/handwritten source images or PDFs, extract text/math, preserve originals, and provide a review queue.
4. **AI generation:** generation UI and authenticated Edge Function added on the feature branch; provider setup, runtime validation and end-to-end testing remain pending. Output is editable, duplicate-checked and saved as drafts only.
5. **Student exam UX:** strengthen question palette, review states, autosave/resume and mathematical rendering.
6. **Analytics:** existing released-result and question-level analytics extended with chronological score trends for student and staff views, using existing RPC data. Module-level insights and timing metrics remain future work where snapshot data supports them.
7. **PDF output:** export papers, keys and solutions with stable equation layout.

## Technical and safety boundaries

- Continue development from `develop`; this work is isolated on `feature/exam-platform-expansion`.
- Supabase remains the system of record. Schema changes must be versioned migrations and applied to a development environment first.
- Keep answer keys server-protected; student delivery must use secure attempt snapshots/RPCs.
- Store original uploaded media in a private bucket with authorization and retention rules; do not expose public object URLs.
- AI/OCR calls must run server-side through Supabase Edge Functions. API credentials belong in Supabase Edge Function secrets, never browser code or chat.
- AI output is untrusted draft content: validate type, option shape, answer shape, LaTeX size and media references before save.
- Do not send private student data to AI providers.
- Do not enable production deployment, apply production migrations, or alter payment settings as part of this work without separate explicit approval.

## Initial audit findings (2026-12-16)

- Existing Question Bank already supports manual entry for single-choice, multiple-choice, numeric and short-text questions.
- Existing Test Builder composes tests from reusable bank questions and supports sections.
- The inspected question/test schema and save RPCs do not show a fixed 10-question cap. Question Bank uses pagination (20 per page), which is not a storage limit. Continue tracing the actual reported 10-question behavior through the remaining UI and database paths before changing constraints.
- Existing attempt snapshots preserve question prompt and options, so rich mathematical content must be included in snapshots to ensure old attempts remain immutable and render consistently.
- The current web package does not yet declare a math-rendering dependency. Select and lock a compatible renderer before implementing rendered previews; do not rely on a fragile browser CDN.
- AI image extraction and generation require a server-side provider configuration. The provider key must be configured directly as a Supabase Edge Function secret when that phase is ready.
