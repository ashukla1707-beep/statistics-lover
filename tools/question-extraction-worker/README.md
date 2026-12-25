# Statistics Lover shared extraction computer

This worker lets authorised Statistics Lover users submit PDFs from Android, Mac or another laptop and process them on a computer that you control. It uses PyMuPDF and CPU-based PaddleOCR; it does not call OpenAI or another paid AI API. Multiple computers can run this worker at the same time, each with its own persistent device ID and local OCR model.

## What it does
- Polls the private question_extraction_jobs queue in Supabase.
- Claims one queued job atomically.
- Downloads the PDF from the private question-imports bucket.
- Uses PyMuPDF text extraction first. If a page has little selectable text, it renders that page and uses PaddleOCR on CPU.
- Writes page-tagged text to the requester's private job row.
- Deletes the source PDF after processing.
- Registers the device under one Statistics Lover admin/owner account with OS, architecture, processor, RAM, model version and capabilities.
- Sends a heartbeat so Question Bank can show worker availability.
- Polls an account-scoped queue; other admins' jobs are not claimed.
- Supports multiple workers concurrently; database row locking ensures a job is claimed by only one worker.
- Stops claiming jobs after the device is disabled in Statistics Lover.
- Updates the active job heartbeat; another worker can reclaim it if the process dies and the heartbeat becomes stale for more than three minutes.

The browser runs the same question/option parser and shows editable review cards. Each computer is registered under an admin/owner account and only claims jobs submitted by that same account. The worker never saves or publishes questions directly.

## Requirements
- A computer that can remain powered on and connected to the internet while jobs are processed.
- Python 3.10 or 3.11 on 64-bit Windows, macOS or Linux. PaddlePaddle wheel availability varies by OS and Python version; Linux x86-64 is the most straightforward CPU setup.
- Outbound HTTPS access to Supabase. No inbound port or public IP is required.
- 8 GB RAM recommended for multi-page papers.
- A private Supabase service-role key, used only by trusted host computers and never placed in browser code or Git. Each host needs its own private `.env`. All hosts use the same admin account UUID, but each gets a separate generated worker ID.
- The UUID of the Statistics Lover admin/owner account that owns the worker.

## One-time setup
1. Confirm migrations 0043 through 0047 have been applied to the Statistics Lover Supabase project.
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
6. Set `WORKER_OWNER_USER_ID` to the UUID shown in Question Bank → Shared computers. Use the same owner UUID on every computer you register.
7. Set a readable `WORKER_NAME`. Leave `WORKER_ID` blank so the worker generates and saves a unique device ID automatically. Each computer receives its own ID.
8. Start the worker with: `python worker.py`

The first PaddleOCR start may download open-source OCR model assets. This is not an API call; each computer needs internet access for the initial model download. The model is cached locally on that computer.

In Question Bank, open Shared computer and press **Refresh devices**. The new computer should appear with its operating system, processor, RAM, PaddleOCR version and online status. Install the worker on additional computers using the same owner UUID; each computer registers itself independently.

## Daily operation
- Keep the computer awake and the worker process running.
- The account owner can submit jobs from any authorised device. Any enabled worker registered to that same owner can claim the job.
- Multiple computers may process jobs simultaneously. Each worker processes one job at a time by default.
- Queued jobs wait while the worker is offline.
- The worker reclaims jobs whose heartbeat is stale for more than three minutes.
- Completed results are deleted by the requesting browser after retrieval. Failed jobs are retained for up to seven days and purged as the worker claims new work.
- Disable or revoke an unused computer in the Question Bank device list; the worker will stop claiming jobs.
- Do not run the worker with a service-role key on a shared/public computer. The key bypasses RLS and gives full project access.

## Privacy and security
- The PDF is uploaded only in Shared computers mode. Basic local fallback does not upload the PDF.
- The Storage bucket is private. Users can upload only under their own user/subject/job path and read only their own job rows.
- The service-role key remains on each trusted host computer in its private `.env`. This key bypasses RLS and grants full project access; only install the worker on computers you personally control. Never commit, message or expose this key.
- The worker deletes the source PDF after processing. The browser deletes the completed result row after receiving the text.
- Do not expose the worker to inbound internet traffic. It makes outbound requests to Supabase only.

## Accuracy and limitations
This is a free CPU OCR pipeline, not a vision-language model. Digital PDFs usually retain better text than scanned pages. Scanned mathematical formulas, diagrams, multi-column reading order and unusual fonts may need manual correction. The worker returns page-tagged text; it does not determine correct answers or auto-publish questions. Review every extracted question before saving it as a draft.