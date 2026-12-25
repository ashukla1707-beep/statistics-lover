import os
import time
import socket
import traceback
import threading
import platform
import uuid
from pathlib import Path
from importlib.metadata import version, PackageNotFoundError
from datetime import datetime, timezone
from typing import Any

import fitz
import psutil
from dotenv import load_dotenv
from paddleocr import PaddleOCR
from supabase import create_client, Client

load_dotenv()

SUPABASE_URL = os.environ["SUPABASE_URL"]
SUPABASE_SERVICE_ROLE_KEY = os.environ["SUPABASE_SERVICE_ROLE_KEY"]
WORKER_OWNER_USER_ID = os.environ["WORKER_OWNER_USER_ID"]
WORKER_NAME = os.environ.get("WORKER_NAME", socket.gethostname())[:160]

def load_or_create_worker_id() -> str:
    configured = os.environ.get("WORKER_ID", "").strip()
    if configured:
        return configured[:120]
    config_dir = Path.home() / ".statistics-lover-worker"
    config_dir.mkdir(parents=True, exist_ok=True)
    identity_file = config_dir / "worker-id.txt"
    if identity_file.exists():
        value = identity_file.read_text(encoding="utf-8").strip()
        if value:
            return value[:120]
    value = str(uuid.uuid4())
    identity_file.write_text(value, encoding="utf-8")
    return value

WORKER_ID = load_or_create_worker_id()
PLATFORM = platform.system() + " " + platform.release()
ARCHITECTURE = platform.machine()
PROCESSOR = (platform.processor() or platform.machine())[:200]
MEMORY_GB = round(psutil.virtual_memory().total / (1024 ** 3), 2)

def package_version(name: str) -> str | None:
    try:
        return version(name)
    except PackageNotFoundError:
        return None

MODEL_NAME = os.environ.get("MODEL_NAME", "PaddleOCR CPU")
MODEL_VERSION = package_version("paddleocr") or "unknown"
CAPABILITIES = ["pdf-text", "scanned-ocr", "cpu", "page-markers"]
POLL_SECONDS = int(os.environ.get("POLL_SECONDS", "5"))
MAX_PAGES = int(os.environ.get("MAX_PAGES", "100"))
OCR_DPI = int(os.environ.get("OCR_DPI", "180"))

supabase: Client = create_client(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
ocr = PaddleOCR(use_angle_cls=True, lang="en", use_gpu=False, show_log=False)


def heartbeat(status: str) -> None:
    supabase.table("question_extraction_workers").upsert({
        "worker_id": WORKER_ID,
        "owner_user_id": WORKER_OWNER_USER_ID,
        "worker_name": WORKER_NAME,
        "status": status,
        "last_seen": datetime.now(timezone.utc).isoformat(),
        "version": "0.2.0",
        "platform": PLATFORM[:80],
        "architecture": ARCHITECTURE[:80],
        "processor": PROCESSOR,
        "memory_gb": MEMORY_GB,
        "model_name": MODEL_NAME,
        "model_version": MODEL_VERSION,
        "capabilities": CAPABILITIES,
    }).execute()


def extract_pdf(pdf_bytes: bytes) -> tuple[str, int]:
    document = fitz.open(stream=pdf_bytes, filetype="pdf")
    if document.page_count < 1 or document.page_count > MAX_PAGES:
        raise ValueError(f"PDF must contain 1 to {MAX_PAGES} pages; received {document.page_count}.")

    page_blocks: list[str] = []
    total_pages = document.page_count
    for page_index, page in enumerate(document, start=1):
        text = page.get_text("text", sort=True).strip()
        if len(text) < 40:
            pixmap = page.get_pixmap(dpi=OCR_DPI, alpha=False)
            image = pixmap.tobytes("png")
            import tempfile
            with tempfile.NamedTemporaryFile(suffix=".png") as image_file:
                image_file.write(image)
                image_file.flush()
                lines = ocr.ocr(image_file.name, cls=True) or []
            recognised: list[str] = []
            for block in lines:
                for item in block or []:
                    if item and len(item) > 1 and item[1]:
                        recognised.append(str(item[1][0]).strip())
            text = "\n".join(value for value in recognised if value)

        if text:
            page_blocks.append(f"[[PAGE:{page_index}]]\n{text}")

    document.close()
    return "\n\n".join(page_blocks).strip(), total_pages


def process_job(job: dict[str, Any]) -> None:
    job_id = job["id"]
    file_path = job["file_path"]
    stop_heartbeat = threading.Event()

    def keep_worker_online() -> None:
        while not stop_heartbeat.wait(25):
            try:
                heartbeat("busy")
                # Refresh the claimed job heartbeat so another worker only
                # reclaims it after this process has genuinely stopped.
                supabase.table("question_extraction_jobs").update({
                    "updated_at": datetime.now(timezone.utc).isoformat(),
                }).eq("id", job_id).eq("status", "processing").eq("worker_id", WORKER_ID).execute()
            except Exception as heartbeat_error:
                print(f"Worker heartbeat failed: {heartbeat_error}")

    heartbeat_thread = threading.Thread(target=keep_worker_online, daemon=True)
    heartbeat_thread.start()
    try:
        heartbeat("busy")
        download = supabase.storage.from_("question-imports").download(file_path)
        text, page_count = extract_pdf(download)
        if not text:
            raise ValueError("No readable text found. Check whether the PDF is a scan or is password protected.")

        supabase.table("question_extraction_jobs").update({
            "status": "completed",
            "result_text": text,
            "page_count": page_count,
            "completed_at": datetime.now(timezone.utc).isoformat(),
            "error_message": None,
        }).eq("id", job_id).execute()
    except Exception as error:
        message = str(error)[:2000]
        supabase.table("question_extraction_jobs").update({
            "status": "failed",
            "error_message": message,
            "completed_at": datetime.now(timezone.utc).isoformat(),
        }).eq("id", job_id).execute()
        print(f"Job {job_id} failed: {message}")
        traceback.print_exc()
    finally:
        stop_heartbeat.set()
        heartbeat_thread.join(timeout=2)
        try:
            supabase.storage.from_("question-imports").remove([file_path])
        except Exception as cleanup_error:
            print(f"Could not delete source PDF for job {job_id}: {cleanup_error}")
        heartbeat("idle")


def main() -> None:
    print(f"Statistics Lover extraction worker starting: {WORKER_NAME} ({WORKER_ID})")
    heartbeat("idle")
    while True:
        try:
            device = supabase.table("question_extraction_workers").select("disabled_at").eq("worker_id", WORKER_ID).maybe_single().execute().data
            if not device or device.get("disabled_at") is not None:
                print(f"Worker {WORKER_NAME} ({WORKER_ID}) is disabled or no longer registered. Stopping.")
                heartbeat("idle")
                return
            claimed = supabase.rpc("claim_question_extraction_job", {
                "target_worker": WORKER_ID,
            }).execute().data
            if claimed:
                job = claimed[0] if isinstance(claimed, list) else claimed
                process_job(job)
            else:
                heartbeat("idle")
                time.sleep(POLL_SECONDS)
        except KeyboardInterrupt:
            heartbeat("idle")
            raise
        except Exception as error:
            print(f"Worker loop error: {error}")
            traceback.print_exc()
            time.sleep(max(POLL_SECONDS, 10))


if __name__ == "__main__":
    main()
