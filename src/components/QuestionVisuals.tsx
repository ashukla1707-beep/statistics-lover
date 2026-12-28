import type { QuestionVisual } from '../features/admin/questionBankService'
import './question-visuals.css'

export function QuestionVisuals({ visuals, compact = false }: { visuals: QuestionVisual[]; compact?: boolean }) {
  if (!visuals.length) return null
  return <div className={compact ? 'question-visuals is-compact' : 'question-visuals'}>
    {visuals.map((visual, index) => {
      if (visual.kind === 'image') {
        let url: URL | null = null
        try { url = new URL(visual.source) } catch { /* Invalid URLs are not rendered. */ }
        if (!url || url.protocol !== 'https:') return <p className="question-visual-warning" key={index}>Image skipped: only valid HTTPS image URLs are supported.</p>
        return <figure className="question-visual-image" key={index}><img src={url.toString()} alt={visual.alt || 'Question illustration'} loading="lazy" referrerPolicy="no-referrer"/><figcaption>{visual.alt || 'Question illustration'}</figcaption></figure>
      }
      return <div className="question-visual-source" key={index}><strong>{visual.kind === 'tikz' ? 'TikZ diagram source' : 'PGFPlots graph source'}</strong><p>This drawing source is preserved with the question. Browser rendering is not enabled for this source yet.</p><pre>{visual.source}</pre></div>
    })}
  </div>
}
