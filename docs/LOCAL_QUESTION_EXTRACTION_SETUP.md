# Statistics Lover question extraction

Statistics Lover provides two extraction modes in the existing Question Bank. Both create editable review cards and use the normal draft-saving workflow.

## 1. Local device (default)

The selected PDF or image remains in the current browser.

### Digital PDFs
- PDF.js reads selectable text directly from the PDF.
- Text is extracted one page at a time.
- MathML embedded in tagged/accessible PDFs is converted to LaTeX where supported.
- Page markers are preserved so reviewers can compare extracted questions with source pages.

### Scanned PDFs and images
- Tesseract.js performs OCR in the browser. Its Web Worker and version-pinned WASM core are copied into the same-origin app assets during the build, so the browser does not need to execute a worker script from a third-party CDN.
- English, Hindi, and English + Hindi are supported.
- OCR language data (English/Hindi) is downloaded from the public Tesseract tessdata host on first use and cached in browser storage. This download contains language data only; the user's PDF is never sent to that host.
- PDF and image contents are not uploaded for OCR.

### Limits
- Maximum input size: 20 MB.
- Maximum PDF length: 30 pages.
- PDF pages are processed sequentially to limit memory use.
- No WebGPU, GPU, large model download, OpenAI API key, or paid extraction endpoint is required. The JavaScript worker and CPU/WebAssembly core are served from Statistics Lover itself.
- OCR quality depends on scan quality, font, layout, language and mathematical notation. Tesseract is not a dedicated maths formula recognizer. The parser is heuristic and cannot reliably distinguish all numerical, short-answer and multiple-correct formats. Review equations, options and answer keys carefully.

## 2. Shared computer

The selected PDF is uploaded to the private Supabase Storage bucket question-imports, and a job is added to the private question_extraction_jobs queue. A computer controlled by the Statistics Lover owner runs the worker in tools/question-extraction-worker.

The worker claims a queued job through a restricted RPC, downloads the PDF using a service-role key stored only in the worker's local .env, uses PyMuPDF to read selectable text first, and uses open-source PaddleOCR on CPU for pages with little selectable text. It stores page-tagged extracted text, then deletes the uploaded source PDF.

The browser receives the result, runs the same question parser and deletes the completed job row after retrieval. Failed jobs are retained for up to seven days; an active worker purges older terminal jobs when claiming new work. A job that becomes stale during processing is requeued after three minutes without a job heartbeat.

### Host requirements
- Windows, macOS or Linux computer that can stay powered on and connected while jobs are processed.
- Python 3.10 or 3.11 on 64-bit hardware. Linux x86-64 is the most straightforward PaddlePaddle CPU installation; wheel availability varies by platform.
- 8 GB RAM recommended for multi-page documents.
- Outbound HTTPS to Supabase; no inbound public port is required.
- A Supabase service-role key stored only in the worker's local .env. Never put it in Vercel, VITE variables, browser code or Git.

See tools/question-extraction-worker/README.md for installation and startup instructions.

The worker is online when its heartbeat is newer than 90 seconds. Keep it running; if offline, jobs wait until it reconnects. It uses CPU and requires no GPU rental or per-request AI API charges. The host computer supplies processing power, electricity and internet.

## Common parsing and review

Both modes use the same question parser. It detects common Question/Q1/1./1) headings, A-E option labels (including inline options), groups multi-line option text, tracks every source page, and reads a separate Answer Key section when its question-number mapping is explicit. It marks a correct option only when an explicit printed key matches a detected option. Clear phrases such as “select all that apply” can identify multiple-correct questions; ambiguous items remain editable for teacher review.

Review every question, option, formula and answer key before saving as a draft. The parser is heuristic; unusual layouts, two-column pages, diagrams and mathematical formula OCR still need manual correction.

## Privacy and cost

- Local device: files stay in the current browser and are not sent to the shared worker or an AI API.
- Shared computer: PDFs are uploaded to private Supabase Storage and removed by the worker after processing. The service-role key stays on the host computer. Completed result text is deleted after browser retrieval; abandoned failed jobs are purged after seven days when the worker is active.
- No OpenAI API, MegaExams API, paid OCR API, rented GPU or per-question AI fee is required.
- Ordinary Supabase quotas, network bandwidth, computer electricity and internet costs still apply.

## Database migrations
- 0043_shared_question_extraction_workers.sql: private job queue, worker registry, restricted claim function, private PDF bucket and RLS policies.
- 0044_harden_shared_question_extraction_jobs.sql: owner/file-path constraint and stale-job recovery.
- 0045_index_shared_question_extraction_scope.sql: foreign-key indexes.
- 0046_extraction_result_retention.sql: owner cleanup policy and terminal-job retention.