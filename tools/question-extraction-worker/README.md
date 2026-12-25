# Statistics Lover shared extraction computer

This worker lets authorised Statistics Lover users submit PDFs from Android, Mac or another laptop and process them on a computer that you control. It uses PyMuPDF and CPU-based PaddleOCR; it does not call OpenAI or another paid AI API.

## What it does
- Polls the private question_extraction_jobs queue in Supabase.
- Claims one queued job atomically.
- Downloads the PDF from the private question-imports bucket.
- Uses PyMuPDF text extraction first. If a page has little selectable text, it renders that page and uses PaddleOCR on CPU.
- Writes page-tagged text to the requester's private job row.
- Deletes the source PDF after processing.
- Sends a heartbeat so Question Bank can show worker availability.
- Updates the active job heartbeat; another worker can reclaim it if the process dies and the heartbeat becomes stale for more than three minutes.

The browser runs the same question/option parser and shows editable review cards. The worker never saves or publishes questions directly.

## Requirements
- A computer that can remain powered on and connected to the internet while jobs are processed.
- Python 3.10 or 3.11 on 64-bit Windows, macOS or Linux. PaddlePaddle wheel availability varies by OS and Python version; Linux x86-64 is the most straightforward CPU setup.
- Outbound HTTPS access to Supabase. No inbound port or public IP is required.
- 8 GB RAM recommended for multi-page papers.
- A private Supabase service-role key, used only by the worker and never placed in browser code or Git.

## One-time setup
1. Confirm migrations 0043 through 0046 have been applied to the Statistics Lover Supabase project.
2. Install Python 3.10 or 3.11 on the host computer.
3. In this directory, create and activate a virtual environment:

   Windows PowerShell:
       py -3.11 -m venv .venv
       .\.venv\Scripts\Activate.ps1
       pip install -r requirements.txt

   macOS or Linux:
       python3.11 -m venv .venv
       source .venv/bin/activate
       pip install -r requirements.txt

4. Copy .env.example to .env.
5. Set SUPABASE_URL to the project URL and SUPABASE_SERVICE_ROLE_KEY to the service-role key from Supabase Project Settings → API. Keep .env private.
6. Choose a unique WORKER_ID and readable WORKER_NAME.
7. Start the worker with: python worker.py

The first PaddleOCR start may download open-source OCR model assets. This is not an API call; the host computer needs internet access for the initial download.

In Question Bank, select Shared computer and press Check shared computer. The worker is online when its heartbeat is newer than 90 seconds.

## Daily operation
- Keep the computer awake and the worker process running.
- Admins and authorised teachers can submit jobs from other devices.
- Queued jobs wait while the worker is offline.
- The worker reclaims jobs whose heartbeat is stale for more than three minutes.
- Completed results are deleted by the requesting browser after retrieval. Failed jobs are retained for up to seven days and purged as the worker claims new work.
- Do not run the worker with a service-role key on a shared/public computer.

## Privacy and security
- The PDF is uploaded only in Shared computer mode. Local device mode does not upload the PDF.
- The Storage bucket is private. Users can upload only under their own user/subject/job path and read only their own job rows.
- The service-role key remains on the host computer in .env.
- The worker deletes the source PDF after processing. The browser deletes the completed result row after receiving the text.
- Do not expose the worker to inbound internet traffic. It makes outbound requests to Supabase only.

## Accuracy and limitations
This is a free CPU OCR pipeline, not a vision-language model. Digital PDFs usually retain better text than scanned pages. Scanned mathematical formulas, diagrams, multi-column reading order and unusual fonts may need manual correction. The worker returns page-tagged text; it does not determine correct answers or auto-publish questions. Review every extracted question before saving it as a draft.