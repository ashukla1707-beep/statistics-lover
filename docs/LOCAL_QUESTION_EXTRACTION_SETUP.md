# Local question extraction

Statistics Lover performs PDF and image extraction in the user's browser. There is no OpenAI API, paid OCR endpoint, hosted inference backend or per-page extraction charge.

## PDF workflow: PaddleOCR-VL WebGPU

1. Select a PDF in the existing Question Bank page.
2. Click **Check device compatibility**. The page checks WebGPU, a compatible adapter, `shader-f16`, GPU buffer limits, device memory and available browser storage.
3. If compatible, the teacher starts **Download model & extract**. No model weights are downloaded before this explicit action.
4. On first use, the browser downloads approximately 2.04 GB of pinned PaddleOCR-VL 1.6 WebGPU model assets from the public Hugging Face model repository. The browser package caches assets using the Cache API; later uses on that same browser profile can reuse the cache.
5. PDF.js renders each page to a canvas and the local PaddleOCR-VL engine runs OCR through WebGPU. The PDF bytes and rendered pages stay in the browser.
6. The local question parser separates question headings/options and produces editable review cards. Teachers review every formula, option and answer key before saving draft questions to Supabase.

The model runtime is distributed by `@sotaocr/paddleocr-vl-webgpu`. Its code and model artifacts are Apache-2.0 according to the upstream third-party notices. The integration uses only the inference engine and browser diagnostics. It does not use the separately licensed full SotaOCR document pipeline.

## Device requirements

- A secure HTTPS browser with WebGPU.
- A WebGPU adapter supporting `shader-f16` and the minimum buffer limits.
- Approximately 2.5 GB of available browser storage for the first download and cache.
- 8 GB of device memory is recommended. Devices with unknown or lower memory can show a warning and require an explicit “Try anyway” confirmation; inference may fail from memory pressure.
- The model download is about 2.04 GB and needs an internet connection once per browser profile/device.
- Model files are cached per device/browser; they are not shared between a teacher's phone, Mac and laptop.
- Browser storage may be evicted by the browser or user. If that happens, model assets will be downloaded again.

The compatibility screen is a best-effort capability check. It cannot guarantee that a browser, GPU driver or operating system will remain stable during a large inference workload.

## Limits

- Local model PDF limit: 20 pages per extraction.
- Source file limit: 20 MB.
- Model page inference runs sequentially to reduce peak memory use.
- The first model download is large; model loading and page processing may take several minutes depending on device and network.
- The current integration uses PaddleOCR-VL's page-level OCR task plus our own question/option parser. It is not the upstream full-document layout pipeline. Mathematics formulas, diagrams and question boundaries still require teacher review.
- When WebGPU is unavailable or the device is incompatible, a **basic local extraction** fallback is offered. It uses PDF.js/Tesseract and is less accurate for mathematical layouts.
- Single uploaded images continue to use local Tesseract.js OCR.

## Dependencies

- `@sotaocr/paddleocr-vl-webgpu`: local PaddleOCR-VL 1.6 inference with Rust/WASM/WebGPU.
- `pdfjs-dist`: local PDF page counting and rendering.
- `tesseract.js`: local OCR fallback for images and basic PDF fallback.
- `katex` / `MathContent`: local mathematical formula rendering.

## Privacy and cost

The source PDF is never sent to OpenAI, MegaExams, Supabase Storage or another extraction server. The model files are downloaded from the public model host, but that transfer does not include the user's question paper. The question content is only written to the Statistics Lover database when the teacher chooses to save reviewed drafts.

There is no per-extraction API fee. First-time download uses internet bandwidth and local storage, and inference uses the user's own CPU/GPU, memory, power and device. Supabase remains responsible for normal account, question-bank and application data synchronisation.

## Model attribution and license

- Browser inference package: `@sotaocr/paddleocr-vl-webgpu`, Apache License 2.0.
- Model: PaddleOCR-VL 1.6 WebGPU deployment artifacts, upstream source and license details are recorded in the package's `THIRD_PARTY_NOTICES.md`.
- The model is hosted in the public Hugging Face repository `glebkudr/PaddleOCR-VL-1.6-WebGPU`.

## Review requirements

Local model extraction is a drafting aid, not a correctness guarantee. Teachers must review every question, formula, option and answer key. No question is published automatically.
