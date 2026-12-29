from __future__ import annotations

import json
import os
import tempfile
import time
from pathlib import Path

import streamlit as st
from paddleocr import PaddleOCRVL

APP_DIR = Path(__file__).resolve().parent
OUTPUT_DIR = APP_DIR / "outputs"
OUTPUT_DIR.mkdir(exist_ok=True)
MAX_UPLOAD_MB = 100

st.set_page_config(page_title="Statistics Lover AI Extractor", page_icon="📄", layout="wide")
st.title("Statistics Lover — Local AI Extractor")
st.caption("Standalone document AI • PaddleOCR-VL • Local processing")

@st.cache_resource(show_spinner="Loading PaddleOCR-VL locally…")
def load_pipeline(device: str):
    return PaddleOCRVL(device=device, pipeline_version="v1.8")

with st.sidebar:
    st.header("Runtime")
    device = st.selectbox("Processing device", ["cpu", "gpu:0"], index=0,
        help="Choose GPU only if the supported PaddlePaddle GPU runtime and CUDA are installed.")
    st.info("The first run downloads model weights from the official model host. Later runs reuse the local cache.")
    st.caption("No external AI API. No cloud extraction queue. Files are processed by this computer.")

uploaded = st.file_uploader("Choose an examination PDF or image",
    type=["pdf", "png", "jpg", "jpeg", "webp"])
if uploaded:
    if uploaded.size > MAX_UPLOAD_MB * 1024 * 1024:
        st.error(f"File exceeds the {MAX_UPLOAD_MB} MB safety limit.")
        st.stop()
    st.write(f"**Selected:** {uploaded.name} · {uploaded.size / 1024 / 1024:.1f} MB")
    if st.button("Extract with local AI", type="primary", use_container_width=True):
        suffix = Path(uploaded.name).suffix.lower()
        with tempfile.TemporaryDirectory(prefix="sl-extract-") as tmp:
            input_path = Path(tmp) / ("input" + suffix)
            input_path.write_bytes(uploaded.getvalue())
            try:
                start = time.perf_counter()
                pipeline = load_pipeline(device)
                results = list(pipeline.predict(input=str(input_path), use_queues=False))
                elapsed = time.perf_counter() - start
                if not results:
                    st.warning("The model returned no page results.")
                    st.stop()

                # Save full structured model outputs and per-page Markdown.
                job_dir = OUTPUT_DIR / time.strftime("%Y%m%d-%H%M%S")
                job_dir.mkdir(parents=True, exist_ok=True)
                page_markdown = []
                for index, result in enumerate(results, start=1):
                    result.save_to_json(save_path=str(job_dir / f"page-{index:04d}.json"))
                    result.save_to_markdown(save_path=str(job_dir / f"page-{index:04d}.md"))
                    md = getattr(result, "markdown", {}) or {}
                    texts = md.get("markdown_texts", []) if isinstance(md, dict) else []
                    if isinstance(texts, list):
                        page_markdown.append("\n\n".join(str(x) for x in texts))
                    else:
                        page_markdown.append(str(texts))
                combined = "\n\n---\n\n".join(page_markdown)
                (job_dir / "combined.md").write_text(combined, encoding="utf-8")
                st.session_state["last_job"] = str(job_dir)
                st.session_state["last_markdown"] = combined
                st.session_state["last_elapsed"] = elapsed
                st.session_state["last_pages"] = len(results)
            except Exception as exc:
                st.exception(exc)
                st.error("Extraction failed. Check the terminal for the full runtime log.")

if "last_job" in st.session_state:
    st.divider()
    st.success(f"Processed {st.session_state['last_pages']} page result(s) in {st.session_state['last_elapsed']:.1f} seconds.")
    st.warning("OCR output is a draft. Verify every equation, question boundary, option and diagram before using it.")
    st.subheader("Recognised document content")
    st.markdown(st.session_state["last_markdown"])
    job = Path(st.session_state["last_job"])
    st.download_button("Download combined Markdown",
        data=(job / "combined.md").read_bytes(),
        file_name="statistics-lover-extraction.md",
        mime="text/markdown")
    json_files = sorted(job.glob("*.json"))
    if json_files:
        bundle = {p.name: json.loads(p.read_text(encoding="utf-8")) for p in json_files}
        st.download_button("Download page JSON",
            data=json.dumps(bundle, ensure_ascii=False, indent=2).encode("utf-8"),
            file_name="statistics-lover-extraction.json",
            mime="application/json")
