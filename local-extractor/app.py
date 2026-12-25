"""Statistics Lover localhost extraction bridge (experimental)."""
from __future__ import annotations
import importlib.util
import os
import platform
import shutil
import subprocess
from pathlib import Path
from typing import Any
import psutil
from fastapi import FastAPI, HTTPException, UploadFile, File
from fastapi.middleware.cors import CORSMiddleware

APP_DIR = Path(__file__).resolve().parent
MODEL_DIR = Path(os.environ.get("STATISTICS_LOVER_MODEL_DIR", APP_DIR / "models"))
MODEL_DIR.mkdir(parents=True, exist_ok=True)
MODEL_MARKER = MODEL_DIR / "paddleocr-vl.ready"
app = FastAPI(title="Statistics Lover Local Extractor", version="0.1.0")
app.add_middleware(CORSMiddleware, allow_origins=[
    "http://localhost:5173", "http://127.0.0.1:5173",
    "https://statistics-lover.vercel.app",
], allow_credentials=False, allow_methods=["GET", "POST"], allow_headers=["Content-Type"])

def device_report() -> dict[str, Any]:
    memory = psutil.virtual_memory()
    disk = shutil.disk_usage(MODEL_DIR)
    machine = platform.machine().lower()
    gpu, gpu_name = "not-detected", None
    try:
        result = subprocess.run(["nvidia-smi", "--query-gpu=name,memory.total",
            "--format=csv,noheader"], capture_output=True, text=True, timeout=3, check=False)
        if result.returncode == 0 and result.stdout.strip():
            gpu, gpu_name = "nvidia", result.stdout.strip().splitlines()[0]
    except (FileNotFoundError, subprocess.TimeoutExpired):
        pass
    return {
        "os": platform.system(), "os_version": platform.version(),
        "architecture": machine, "python": platform.python_version(),
        "cpu": platform.processor() or machine, "logical_cores": os.cpu_count() or 1,
        "ram_total_bytes": memory.total, "ram_available_bytes": memory.available,
        "disk_free_bytes": disk.free, "gpu_backend": gpu, "gpu_name": gpu_name,
        "paddle_installed": importlib.util.find_spec("paddle") is not None,
        "paddleocr_installed": importlib.util.find_spec("paddleocr") is not None,
        "model_ready": MODEL_MARKER.exists(),
    }

@app.get("/health")
def health():
    return {"ok": True, "service": "statistics-lover-local-extractor", "version": app.version}

@app.get("/device")
def device():
    report = device_report()
    os_name, arch = report["os"], report["architecture"]
    if os_name == "Windows" and arch in {"amd64", "x86_64"}: profile = "windows-x64"
    elif os_name == "Darwin" and arch in {"arm64", "aarch64"}: profile = "macos-apple-silicon"
    elif os_name == "Linux" and arch in {"amd64", "x86_64"}: profile = "linux-x64"
    else: profile = "unsupported-or-unverified"
    return {"profile": profile, "recommendation": "needs-model-install-and-runtime-validation", **report}

@app.post("/extract")
async def extract(file: UploadFile = File(...)):
    if not MODEL_MARKER.exists():
        raise HTTPException(status_code=409, detail="PaddleOCR-VL is not installed and validated on this device. Check /device first.")
    raise HTTPException(status_code=501, detail="Inference adapter is not configured. Extraction is disabled rather than returning fabricated results.")
