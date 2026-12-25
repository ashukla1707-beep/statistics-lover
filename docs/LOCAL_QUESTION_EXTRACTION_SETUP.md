# Statistics Lover question extraction

Statistics Lover provides two extraction modes in the existing Question Bank. Both create editable review cards and use the normal draft-saving workflow.

## 1. Shared computers (primary)

The PDF is uploaded to the private Supabase Storage bucket `question-imports` and a job is added to the private `question_extraction_jobs` queue. One of the enabled, online workers registered to the signed-in admin/owner account claims the job. Multiple computers can run at once; PostgreSQL row locking ensures each job is claimed by one worker only.

Each worker runs its own local open-source OCR model on the host computer. It registers a persistent unique device ID plus OS, architecture, processor, RAM, model version and supported capabilities. Workers only claim jobs submitted by their registered owner account. The scheduler distributes jobs automatically among eligible workers.

The worker uses PyMuPDF to read selectable text first, then PaddleOCR on CPU for pages with little selectable text. It returns page-tagged text; the browser runs the common question/MCQ parser and shows editable review cards. Temporary source PDFs are deleted by the worker after processing, and result rows are deleted by the requesting browser after retrieval.

### Registering multiple computers
- Install the worker from `tools/question-extraction-worker` on each trusted Windows, macOS or Linux computer.
- Use the same `WORKER_OWNER_USER_ID` (the admin/owner UUID shown in Question Bank) on every computer.
- Leave `WORKER_ID` blank; each computer generates and persists a unique device ID.
- Give each device a distinct `WORKER_NAME`.
- Refresh the device list in Question Bank to see OS, CPU, RAM, model and online status. Disable or re-enable devices from that list.
- Each worker processes one PDF at a time. Multiple computers can process different PDFs concurrently.

### Security
Each worker uses a Supabase service-role key stored in its private local `.env`. That key bypasses RLS and grants full project access, so install the worker only on computers you personally control. Never put the key in browser code or Git, and never share it with anyone. The shared computer queue is account-scoped: a worker only claims jobs whose `requested_by` matches its `WORKER_OWNER_USER_ID`.

### Limits
- Maximum PDF input: 20 MB.
- Worker page limit: 100 pages by default.
- OCR and mathematical notation quality depend on document quality and the model. PaddleOCR is not a dedicated symbolic-math recogniser; formulas and diagrams still require review.
- No paid AI API, rented GPU or per-question fee is required. The host computer supplies compute, electricity and internet.
- Keep the worker computer awake and connected while jobs are processed. Offline devices remain registered but cannot receive jobs.

See `tools/question-extraction-worker/README.md` for installation and startup instructions.

## 2. Basic local fallback

The optional browser path keeps the file on the current device. PDF.js extracts selectable PDF text, and Tesseract.js can read scanned pages or images locally. This fallback is useful when no shared worker is online, but it is less suitable for mathematics-heavy scans and complex page layouts.

## Common parsing and review

Both modes use the same question parser. It detects common Question/Q1/1./1) headings, A-E option labels (including inline options), groups multi-line option text, tracks every source page, and reads a separate Answer Key section when its question-number mapping is explicit. It marks a correct option only when an explicit printed key matches a detected option. Clear phrases such as “select all that apply” can identify multiple-correct questions; ambiguous items remain editable for teacher review.

Review every question, option, formula and answer key before saving as a draft. The parser is heuristic; unusual layouts, two-column pages, diagrams and mathematical formula OCR still need manual correction.

## Privacy and cost

- Basic local fallback: files stay in the current browser and are not sent to the shared worker or an AI API.
- Shared computers: PDFs are uploaded to private Supabase Storage and removed by the worker after processing. Worker access is scoped to the configured owner account's jobs. Completed result text is deleted after browser retrieval; abandoned failed jobs are purged after seven days when a worker is active.
- No OpenAI API, MegaExams API, paid OCR API, rented GPU or per-question AI fee is required.
- Ordinary Supabase quotas, network bandwidth, computer electricity and internet costs still apply.

## Database migrations
- 0043_shared_question_extraction_workers.sql: private job queue, worker registry, restricted claim function, private PDF bucket and RLS policies.
- 0044_harden_shared_question_extraction_jobs.sql: owner/file-path constraint and stale-job recovery.
- 0045_index_shared_question_extraction_scope.sql: foreign-key indexes.
- 0046_extraction_result_retention.sql: owner cleanup policy and terminal-job retention.
- 0047_multi_extraction_worker_devices.sql: account-scoped device registry, hardware/model metadata, device disable/enable controls and multi-worker queue scheduling.