import { useRef, useState } from 'react'
import { RichContent } from '../../components/ui/RichContent'
import { saveManagedQuestion } from './questionBankService'

interface LatexQuestionImporterProps {
  subjectId: string
  onImported: (count: number) => void
  onClose: () => void
}

function extractQuestions(source: string) {
  const matches = [...source.matchAll(new RegExp(String.raw`\\question\s*\{([\s\S]*?)\}(?:\s*\\begin\{choices\}([\s\S]*?)\\end\{choices\})?`, 'g'))]
  return matches.map((match) => {
    const options = [...(match[2] ?? '').matchAll(new RegExp(String.raw`\\(correctchoice|choice)\s*\{([\s\S]*?)\}`, 'g'))]
      .map((item, index) => ({ text: item[2].trim(), position: index, isCorrect: item[1] === 'correctchoice' }))
    return { prompt: match[1].trim(), options }
  }).filter((item) => item.prompt)
}

export function LatexQuestionImporter({ subjectId, onImported, onClose }: LatexQuestionImporterProps) {
  const [source, setSource] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const questions = extractQuestions(source)

  async function importQuestions() {
    if (!questions.length) { setError('No supported \\question{...} blocks found.'); return }
    const invalid = questions.find((q) => q.options.length > 0 && (q.options.length < 2 || !q.options.some((o) => o.isCorrect)))
    if (invalid) { setError('Each imported choice question needs at least two options and one \\correctchoice.'); return }
    setBusy(true); setError(null)
    try {
      for (const question of questions) {
        const isChoice = question.options.length >= 2
        await saveManagedQuestion({
          id: null, subjectId, moduleId: null, lectureId: null,
          type: isChoice ? (question.options.filter((o) => o.isCorrect).length > 1 ? 'multiple_choice' : 'single_choice') : 'short_text',
          difficulty: 'medium', source: 'original', sourceLabel: '', sourceYear: null,
          prompt: question.prompt, explanation: '', marks: 1, negativeMarks: 0, status: 'draft',
          options: question.options, answerText: isChoice ? '' : 'Add the expected answer after import',
          numericAnswer: null, numericTolerance: 0,
        })
      }
      onImported(questions.length)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Import failed. No further questions were imported.')
    } finally { setBusy(false) }
  }

  return <section className="latex-import-panel">
    <div className="admin-form-subheading"><strong>LaTeX question importer</strong><button type="button" className="admin-text-button" onClick={onClose}>Close</button></div>
    <p>Paste LaTeX source or upload a .tex file. Supported format: <code>{'\\\\question{prompt}'}</code>, followed optionally by <code>{'\\\\begin{choices}'}</code> with <code>{'\\\\choice{...}'}</code> and <code>{'\\\\correctchoice{...}'}</code> entries.</p>
    <div className="latex-import-actions">
      <button type="button" className="button button-small button-secondary" onClick={() => fileRef.current?.click()}>Upload .tex file</button>
      <input ref={fileRef} type="file" accept=".tex,text/plain" hidden onChange={async (event) => { const file = event.target.files?.[0]; if (file) { setSource(await file.text()); setError(null) } event.target.value = '' }} />
      <button type="button" className="admin-text-button" onClick={() => { setSource(''); setError(null) }}>Clear</button>
    </div>
    <textarea rows={10} value={source} onChange={(event) => { setSource(event.target.value); setError(null) }} placeholder={'\\question{Find the mean of $2,4,6$.}\n\\begin{choices}\n\\choice{2}\n\\correctchoice{4}\n\\choice{6}\n\\end{choices}'} />
    <div className="latex-import-preview"><span className="eyebrow">Detected questions: {questions.length}</span>{questions.slice(0, 5).map((q, index) => <div className="latex-import-preview-item" key={index}><strong>Q{index + 1}.</strong><RichContent content={q.prompt}/>{q.options.map((o, i) => <div key={i}>({String.fromCharCode(65 + i)}) <RichContent content={o.text}/>{o.isCorrect ? ' ✓' : ''}</div>)}</div>)}</div>
    {error && <div className="admin-alert admin-alert-error">{error}</div>}
    <div className="admin-form-actions"><button type="button" className="button button-small" disabled={!subjectId || !questions.length || busy} onClick={() => void importQuestions()}>{busy ? 'Importing…' : 'Import questions as drafts'}</button></div>
  </section>
}
