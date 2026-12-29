# Statistics Lover — on-device question extraction

Statistics Lover runs the open-source PaddleOCR-VL vision model directly in the browser. The selected PDF stays on the current device; there is no shared worker, remote OCR server or paid AI API.

## Device compatibility check

Before downloading the model, Question Bank runs browser diagnostics and checks:

- WebGPU and a compatible graphics adapter.
- `shader-f16`, required by this model runtime.
- GPU buffer and storage-buffer limits.
- Available browser storage (at least 2.5 GB before first download).
- Device memory (8 GB is recommended; devices with unknown or lower reported memory require an explicit acknowledgement).

If a hard requirement is missing, the model download button stays disabled. The user can use basic local PDF text/OCR as a fallback or open Statistics Lover on a compatible device. A cached model can be reused; it is not downloaded again unless the browser has cleared its cache.

## Model download and inference

- Model package: `@sotaocr/paddleocr-vl-webgpu`, pinned to version `0.1.0`.
- The model is downloaded on first use and cached in the browser's persistent storage where supported.
- The current model download is approximately 2.04 GB.
- PDF.js renders pages one at a time. The vision model recognises each rendered page directly in the browser.
- The model path supports PDFs up to 20 pages per extraction.
- Progress shows model download/cache status and page inference progress.
- The model engine and PDF resources are disposed after extraction.

No PDF is uploaded for model inference. The model files are downloaded from the model-hosting origin; these are model assets, not user documents.

## Fallback and images

If the device is incompatible, the user can choose basic local extraction. PDF.js reads selectable text, and Tesseract.js processes scanned pages or images. This fallback is less capable with mathematical notation and complex layouts than the vision model.

## Review and saving

The common question parser converts the model's structured output into editable review cards. Question type, options, formula text and answer keys must be checked against the source. Answers are never invented when the model does not return an explicit answer.

Questions are saved through the existing Question Bank workflow as drafts. Nothing is published automatically.

## Privacy and cost

- PDF inference happens on the current device.
- No shared extraction worker or cloud processing queue is used.
- No paid AI API, hosted inference API, or rented GPU is required.
- The browser downloads the model assets once per device and caches them.
- Device compatibility depends on browser, operating system, GPU driver and available storage. Hardware that lacks WebGPU or `shader-f16` cannot run this model.
