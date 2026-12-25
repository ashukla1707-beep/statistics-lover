# Question paper extraction

The Question Bank supports two extraction paths:

- **PDF question papers:** processed by the protected `question-paper-extract` Supabase Edge Function using the OpenAI Responses API. The PDF is sent after an explicit consent checkbox. The request includes the source PDF as both selectable text and rendered page images to preserve equations, diagrams and option layout.
- **Single images:** processed locally in the browser with Tesseract.js OCR. This path is rule-based and is less reliable for complex mathematics.

## AI PDF import workflow

1. Select a PDF (maximum 15 MB and 20 pages).
2. Review and tick the AI-processing consent checkbox.
3. The browser sends the PDF to the authenticated Supabase Edge Function.
4. The Edge Function verifies the user's active account and teacher/content-manager/admin/owner role.
5. The function uploads the PDF to OpenAI Files, calls the Responses API using a strict JSON Schema, and requests deletion of the temporary OpenAI file after extraction.
6. The result is returned as editable question cards with source page, question type, options, answer-key provenance, confidence and warnings.
7. Teachers review and edit all cards before saving questions as drafts. Extraction does not publish anything automatically.

## What the AI is asked to preserve

- Question text, numbering, page references and shared passage/context.
- MCQ option order and original labels.
- Fractions, powers, roots, summations, subscripts, superscripts, Greek letters, matrices and piecewise expressions in KaTeX-compatible LaTeX.
- Explicit answer keys such as `Question 1 Answer-A`, answer lines and answer-key sections.
- Warnings where the formula, options or answer key are uncertain.

The model is instructed not to solve questions or invent correct answers. If an answer key is missing or ambiguous, options are left unmarked for the teacher to complete.

## Limits and configuration

- AI PDF limit: 15 MB, 20 pages, and 100 questions per request.
- Local image OCR limit: 20 MB.
- The Supabase Edge Function is named `question-paper-extract` and requires JWT verification.
- Add `OPENAI_API_KEY` as a Supabase Edge Function secret. Never add it to Vite/Vercel client environment variables or expose it to the browser.
- Optional `QUESTION_IMPORT_MODEL` Edge Function secret overrides the default model (`gpt-6.3-astra`).
- OpenAI API usage is billed separately from a ChatGPT subscription. Usage cost depends on the number and visual complexity of PDF pages and the model output.

## Privacy and retention

AI PDF import is not local-only. The browser displays an explicit consent checkbox before it sends a PDF to the protected Edge Function. The PDF is then sent to OpenAI for analysis. Statistics Lover requests deletion of the temporary OpenAI Files object after processing; provider-side API data handling and retention terms still apply. The question data is returned to the browser and is only saved to the Question Bank when the teacher chooses Save as drafts.

The OpenAI API key is held only as a Supabase Edge Function secret. It is not placed in frontend code, Vercel client variables, or browser requests.

## Dependencies

- `pdfjs-dist`: local page counting and PDF page-limit validation; also used for local OCR fallback.
- `tesseract.js`: local OCR for uploaded images.
- Supabase Edge Functions: authenticated server-side proxy to OpenAI.
- OpenAI Responses API: vision-capable PDF reading and Structured Outputs.

## Review requirements

AI extraction is a draft-assistance tool, not a correctness guarantee. Teachers must review every question, formula, option and answer key before saving. Low-confidence cards and any warnings should be checked against the source PDF.
