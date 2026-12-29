import { useEffect, useState } from 'react'
import type { QuestionVisual } from '../features/admin/questionBankService'
import { requireSupabase } from '../services/supabase/client'
import { InlineSvgDiagram } from './math/InlineSvgDiagram'
import './question-visuals.css'

type ImageLoadState = {
  source: string
  src: string
  error: string
}

function QuestionImage({ visual }: { visual: QuestionVisual }) {
  const [loadState, setLoadState] = useState<ImageLoadState>({
    source: '',
    src: '',
    error: '',
  })

  useEffect(() => {
    let active = true

    const load = async () => {
      if (visual.source.startsWith('storage://')) {
        const path = visual.source.slice('storage://'.length)
        if (!path.trim()) throw new Error('Invalid image storage path.')
        const { data, error: signingError } = await requireSupabase()
          .storage.from('question-visuals').createSignedUrl(path, 3600)
        if (signingError || !data?.signedUrl) {
          throw signingError ?? new Error('Image unavailable.')
        }
        if (active) {
          setLoadState({ source: visual.source, src: data.signedUrl, error: '' })
        }
        return
      }

      const url = new URL(visual.source)
      if (url.protocol !== 'https:') {
        throw new Error('Only HTTPS image URLs are supported.')
      }
      if (active) {
        setLoadState({ source: visual.source, src: url.toString(), error: '' })
      }
    }

    void load().catch(() => {
      if (active) {
        setLoadState({
          source: visual.source,
          src: '',
          error: 'Question image is currently unavailable.',
        })
      }
    })

    return () => {
      active = false
    }
  }, [visual.source])

  // A previous source's URL must never be displayed while the new source loads.
  if (loadState.source !== visual.source) {
    return <p className="question-visual-warning" role="status">Loading question image…</p>
  }
  if (loadState.error) {
    return <p className="question-visual-warning" role="note">{loadState.error}</p>
  }
  if (!loadState.src) {
    return <p className="question-visual-warning" role="status">Loading question image…</p>
  }

  return (
    <figure className="question-visual-image">
      <img src={loadState.src} alt={visual.alt || 'Question illustration'} loading="lazy" referrerPolicy="no-referrer" />
      {visual.alt && <figcaption>{visual.alt}</figcaption>}
    </figure>
  )
}

export function QuestionVisuals({ visuals, compact = false }: { visuals: QuestionVisual[]; compact?: boolean }) {
  if (!visuals.length) return null
  return (
    <div className={compact ? 'question-visuals is-compact' : 'question-visuals'}>
      {visuals.map((visual, index) => (
        <div className="question-visual-item" key={visual.kind + '-' + index}>
          {visual.kind === 'image'
            ? <QuestionImage visual={visual} />
            : <InlineSvgDiagram source={visual.source} />}
        </div>
      ))}
    </div>
  )
}
