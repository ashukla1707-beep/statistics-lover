# Local question extraction setup

Question Bank extraction runs in the teacher's browser. It does not call Gemini, OpenAI, or another AI API, and it does not upload the source file to Supabase.

## How it works

- PDF.js reads selectable text from ordinary PDFs.
- For scanned PDF pages and uploaded images, Tesseract.js performs OCR locally in the browser.
- OCR output is split into possible questions using simple numbering and option patterns. This is rule-based parsing, not semantic AI.
- The teacher reviews and edits every question, selects correct answers, and saves questions as drafts.

## Limits

- Maximum source size: 20 MB.
- Maximum PDF length: 30 pages per file.
- OCR language choices: English, Hindi, or English + Hindi. Language data and the OCR worker are downloaded by the browser and may be cached.
- Handwriting, tables, diagrams, multi-column layouts, and mathematical notation may be misread. Tesseract does not reliably convert equations to LaTeX.
- The parser does not infer correct answers. Teachers must mark correct options or enter expected answers before saving.
- Processing uses the teacher's device CPU and memory. Large/high-resolution PDFs may take time.

## Dependencies

- `pdfjs-dist` (Apache-2.0): PDF text extraction and page rendering.
- `tesseract.js` (Apache-2.0): in-browser OCR.

No API key, Edge Function, private Storage bucket, or database migration is required for extraction.

## Privacy

The selected file is read through the browser File API and processed locally. Only the reviewed question data is sent to the existing Supabase question-saving service when the teacher chooses to save drafts. OCR worker code and language data are downloaded from the package's configured public distribution sources; the source document itself is not sent to those services.
