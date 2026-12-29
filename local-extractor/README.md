# Statistics Lover Local Extractor (experimental)

A localhost-only companion runtime for document AI on the user's computer. It does not send PDFs to a remote service.

## Current status

This is the runtime foundation, not a finished OCR engine. It provides health and device compatibility endpoints. It deliberately refuses extraction until the PaddleOCR-VL inference adapter has been installed and validated.

## Initial targets

- Windows x64
- Linux x64
- macOS Apple Silicon (runtime compatibility still needs validation)
- Android/iOS are not supported by this desktop runtime.

## Windows quick start

1. Install Python 3.11 (64-bit).
2. Open PowerShell in this folder.
3. Run these commands:

    py -3.11 -m venv .venv
    .\.venv\Scripts\Activate.ps1
    python -m pip install --upgrade pip
    pip install -r requirements.txt
    uvicorn app:app --host 127.0.0.1 --port 8765

4. Open http://127.0.0.1:8765/health and http://127.0.0.1:8765/device.

## Security

- Binds to loopback only; never expose port 8765 to a LAN or the internet.
- No wildcard CORS.
- Model download must be user-initiated, show exact size and licence, verify disk space/checksums, and support cancellation/resume.
- No model is downloaded automatically by this foundation.
- Never mark a model ready until model files and inference pass a smoke test.

## Next engineering gate

Integrate the official PaddleOCR-VL inference API for the selected PaddlePaddle backend. Test the real Statistics Lover examination PDFs for text, math notation, MCQ boundaries, diagrams, memory and runtime before enabling extraction.
