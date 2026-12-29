# Statistics Lover — Exam Platform Expansion

Status: approved for development on `feature/exam-platform-expansion` (2026-12-16).
Production deployment and production database changes are not authorized by this plan.

## Product scope

Build a first-party examination workflow inspired by common online exam platforms, with Statistics Lover branding and a statistics-first mathematical authoring experience.

### Study material, question bank and test builder
- Keep three distinct modules: Study Material, Question Bank and Test Builder.
- Study Material supports theory, notes, formulas, diagrams/images and solved examples, organized by batch, course, subject, chapter and topic.
- Question Bank is independently scoped to a batch and subject (with chapter/topic organization). Questions are authored for that scope; do not automatically share or reuse questions across batches or subjects.
- Unlimited question records; pagination is a display concern, not a question-count cap.
- Manual creation/editing for single-choice, multiple-select, numeric, short-answer and (planned) descriptive questions.
- Rich mathematical content with editable LaTeX and rendered preview in prompts, options, explanations and solutions.
- Preserve source attribution, difficulty, marks, negative marks and batch/course/subject/chapter/topic scope.
- Test Builder creates assessments from the question bank belonging to the selected batch and subject only. Teachers can also add extra questions directly inside Test Builder for that test, without first adding them to the Question Bank. Inline extra questions belong to that test and do not automatically enter the Question Bank or become shared across batches/subjects.
- Keep correct answers and answer keys protected from student-facing reads.

### Import and local extraction
- Bulk import currently supports CSV, Excel (.xlsx) and Word (.docx) files with a preview, row-level validation and safe retry of only unsaved rows; legacy .xls/.doc and direct PDF table import remain unsupported. All imported questions are saved as drafts.
- Browser-based PDF text extraction and local OCR for images/scanned pages (Tesseract.js); no external AI API. Teachers review and save extracted questions as drafts.
- AI question generation is intentionally excluded; questions are created manually or imported from files.
- Extract selectable PDF text and use browser-local OCR for scanned pages/images. Rule-based parsing creates editable draft candidates; mathematical notation and diagrams require manual correction.
- Never infer correct answers. Require staff to review questions, mark answers and explicitly save drafts.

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
3. **Image/PDF extraction:** process source files in the browser with PDF.js and Tesseract.js; parse question candidates with rules and provide a staff review queue. No external AI API or Edge Function is used.
4. **Student exam UX:** strengthen question palette, review states, autosave/resume and mathematical rendering.
5. **Analytics:** existing released-result and question-level analytics extended with chronological score trends for student and staff views, using existing RPC data. Module-level insights and timing metrics remain future work where snapshot data supports them.
6. **PDF output:** export papers, keys and solutions with stable equation layout.

## Technical and safety boundaries

- Continue development from `develop`; this work is isolated on `feature/exam-platform-expansion`.
- Supabase remains the system of record. Schema changes must be versioned migrations and applied to a development environment first.
- Keep answer keys server-protected; student delivery must use secure attempt snapshots/RPCs.
- OCR runs in the browser; source files are not uploaded for extraction. OCR engine/language assets are downloaded and may be cached by the browser.
- Only reviewed question data is sent to Supabase when a teacher explicitly saves it as a draft.
- OCR text is untrusted input: validate question type, option shape and answer shape before save. Do not infer correct answers.
- Do not enable production deployment, apply production migrations, or alter payment settings as part of this work without separate explicit approval.

## Product architecture decision (2026-12-16)

- Study Material contains teaching content (theory/notes, formulas, diagrams and solved examples); it is not a question-selection workflow.
- Question Bank is separate and independently scoped to each batch and subject. Questions are created for that scope rather than selected from a global reusable pool.
- Test Builder is separate and uses only the Question Bank for its selected batch and subject.

## Initial audit findings (2026-12-16)

- Existing Question Bank already supports manual entry for single-choice, multiple-choice, numeric and short-text questions.
- Existing Test Builder composes tests from reusable bank questions and supports sections.
- The inspected question/test schema and save RPCs do not show a fixed 10-question cap. Question Bank uses pagination (20 per page), which is not a storage limit. Continue tracing the actual reported 10-question behavior through the remaining UI and database paths before changing constraints.
- Existing attempt snapshots preserve question prompt and options, so rich mathematical content must be included in snapshots to ensure old attempts remain immutable and render consistently.
- The current web package does not yet declare a math-rendering dependency. Select and lock a compatible renderer before implementing rendered previews; do not rely on a fragile browser CDN.
- PDF/image question extraction is browser-local and does not require a provider API key, Storage bucket, Edge Function or database migration.
