# Statistics Lover — local question extraction

The in-app Question Bank importer uses PDF.js and Tesseract.js in the browser. The selected PDF or image is processed on the current device; the source document is not uploaded to an OCR server or paid AI API.

## Supported sources and limits

- PDF, JPEG, PNG and WebP files.
- Maximum source-file size: 20 MB.
- Maximum PDF length: 30 pages per extraction.
- Selectable PDF text is read directly where available.
- Scanned PDF pages and image files are processed with Tesseract.js.
- English, Hindi, or English + Hindi OCR language selection.

The PDF.js worker and Tesseract core runtime are bundled with the application. Tesseract language data is fetched from the configured language-data host on first use and cached by the browser. Internet access is therefore required to obtain language data unless the browser already has it cached.

## Extraction workflow

1. Select a PDF or supported image in Question Bank.
2. PDF.js reads the page text where it is selectable.
3. If a page has insufficient readable text, the page is rendered locally and passed to Tesseract.js.
4. The local parser creates editable question candidates with source-page references and a confidence estimate.
5. Staff review the question text, formulas, question type, options and answer keys, then save selected items as drafts.

OCR is not an answer-solving system. It does not infer a correct option or numeric answer where the source does not make that information explicit. Review every extracted candidate before publication.

## Mathematical notation and diagrams

Mathematical notation can be imperfect, especially in scanned pages, low-resolution images, multi-column layouts and papers using unusual fonts. Selectable tagged PDF mathematics can be reconstructed more accurately than scanned mathematical notation, but every formula still requires review.

The text extraction workflow does **not** automatically detect, crop or attach figures, graphs, tables or geometry diagrams. During question review, use the per-question image attachment control to upload a manually cropped figure from the source. Supported attachments are PNG, JPEG, WebP or GIF up to 10 MB. These visuals are stored in the private `question-visuals` bucket and saved with the question; they are not included in the source-PDF upload.

## Device resources

The current in-app Tesseract workflow does not require WebGPU, `shader-f16`, a multi-gigabyte PaddleOCR model download or a dedicated extraction computer. The browser still needs sufficient memory to render PDF pages and process images.

## Privacy and cost

- The source PDF/image remains on the current device during text extraction and OCR.
- No shared extraction worker, server-side OCR service, rented GPU or paid AI inference API is used.
- OCR language data is a separate browser download and may be cached by the browser.
- Attached question figures are uploaded only after a staff member explicitly selects them for a question; they are stored in the private question-visuals bucket and served through authorised signed URLs.
