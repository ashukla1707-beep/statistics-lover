# Statistics Lover shared extraction computer

This worker lets authorised Statistics Lover users submit PDFs from Android, Mac or another laptop and process them on a computer that you control. The worker uses CPU-based open-source tools; it does not call OpenAI or another paid AI API.

## What it does

- Polls the private `question_extraction_jobs` queue in Supabase.
- Claims one queued job atomically, so two workers cannot claim the same job.
- Downloads that job's PDF from the private `question-imports` bucket.
- Uses PyMuPDF text extraction first. If a page has little selectable text, it renders that page and uses PaddleOCR on CPU.
- Writes page-tagged text back to the job row.
- Deletes the uploaded source PDF after success or failure.
- Sends an online heartbeat so the Question Bank can show whether the shared computer is available.

The browser then runs the same question/option parser and shows the usual editable review cards. The worker never saves or publishes questions directly.

## Requirements

- A computer that can remain powered on and connected to the internet while jobs are processed.
- Python 3.10 or 3.11 on 64-bit Windows, macOS or Linux. PaddlePaddle wheel availability varies by OS and Python version; Linux x86-64 is the most straightforward CPU setup.
- Outbound HTTPS access to your Supabase project. No inbound port or public IP is required.
- Enough RAM to render and OCR pages. 8 GB is recommended for multi-page papers.
- A private Supabase service-role key. It is only used by the worker and must never be put in the browser or committed to Git.

## One-time setup

1. Apply database migration `0043_shared_question_extraction_workers.sql` to the Statistics Lover project. The migration creates the private job queue, worker heartbeat table, queue-claim function and private PDF bucket.
2. On the computer that will host the worker, install Python 3.10 or 3.11.
3. Open a terminal in this directory and create a virtual environment:

   **Windows PowerShell**
   ```powershell
   py -3.11 -m venv .venv
   .\.venv\Scripts\Activate.ps1
   pip install -r requirements.txt
   ```

   **macOS / Linux**
   ```bash
   python3.11 -m venv .venv
   source .venv/bin/activate
   pip install -r requirements.txt
   ```

4. Copy `.env.example` to `.env`.
5. Set `SUPABASE_URL` to the project URL and `SUPABASE_SERVICE_ROLE_KEY` to the service-role key from Supabase Project Settings → API. Keep `.env` private.
6. Choose a unique `WORKER_ID` and a readable `WORKER_NAME`.
7. Start the worker:

   ```bash
   python worker.py
   ```

The worker prints its startup name and then waits for jobs. In Question Bank, select **Shared computer** and press **Check shared computer**. The worker is considered online when its heartbeat is newer than 90 seconds.

## Daily operation

- Keep the computer awake and the terminal/worker process running.
- You can submit jobs from any authorised admin/teacher device.
- A queued job waits safely while the worker is offline. The browser only submits when it sees a recent worker heartbeat.
- If the worker stops during processing, restart it and inspect the job status. The current worker does not automatically reclaim jobs stuck in `processing`; an admin may need to mark a failed/stale job for retry after verifying the previous worker has stopped.
- Do not run the worker with a service-role key on a shared/public computer.

## Privacy and security

- The input file is uploaded only in **Shared computer** mode. **Local device** mode does not upload the PDF.
- The storage bucket is private. Authenticated users can upload only under their own user folder and can read only their own job records.
- The worker's service-role key remains on the host computer in `.env`.
- The worker deletes the source PDF after processing. The extracted text remains in the job record so the browser can create review cards. Job records should be cleaned up periodically according to your retention policy.
- Do not expose the worker to inbound internet traffic. It only makes outbound requests to Supabase.

## Accuracy and limitations

This is a free CPU OCR pipeline, not a vision-language model. Digital PDFs usually retain better text than scanned pages. Scanned mathematical formulas, diagrams, multi-column reading order and unusual fonts may need manual correction. Every extracted question must be reviewed before saving as a draft. No question is published automatically.
