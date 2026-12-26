import { useMemo } from 'react'
import katex from 'katex'
import 'katex/dist/katex.min.css'
import '../../styles/math-content.css'

type MathPart = { kind: 'text' | 'math'; value: string; display?: boolean }

const MATH_DELIMITERS = [
  { open: '$$', close: '$$', display: true },
  { open: '\\[', close: '\\]', display: true },
  { open: '\\(', close: '\\)', display: false },
  { open: '$', close: '$', display: false },
] as const

function isEscaped(value: string, index: number): boolean {
  let slashes = 0
  for (let cursor = index - 1; cursor >= 0 && value[cursor] === '\\\\'; cursor--) slashes++
  return slashes % 2 === 1
}

function findOpening(value: string, from: number): { index: number; delimiter: typeof MATH_DELIMITERS[number] } | null {
  for (let index = from; index < value.length; index++) {
    if (isEscaped(value, index)) continue
    for (const delimiter of MATH_DELIMITERS) {
      if (value.startsWith(delimiter.open, index)) {
        if (delimiter.open === '$' && (value.startsWith('$$', index) || value[index + 1] === '$')) continue
        return { index, delimiter }
      }
    }
  }
  return null
}

function splitMath(value: string): MathPart[] {
  const parts: MathPart[] = []
  let cursor = 0

  while (cursor < value.length) {
    const opening = findOpening(value, cursor)
    if (!opening) break

    if (opening.index > cursor) {
      parts.push({ kind: 'text', value: value.slice(cursor, opening.index) })
    }

    const contentStart = opening.index + opening.delimiter.open.length
    const closingIndex = value.indexOf(opening.delimiter.close, contentStart)
    if (closingIndex < 0 || isEscaped(value, closingIndex)) {
      parts.push({ kind: 'text', value: value.slice(opening.index) })
      return parts
    }

    const expression = value.slice(contentStart, closingIndex)
    if (!expression.trim()) {
      parts.push({ kind: 'text', value: value.slice(opening.index, closingIndex + opening.delimiter.close.length) })
    } else {
      parts.push({ kind: 'math', value: expression, display: opening.delimiter.display })
    }
    cursor = closingIndex + opening.delimiter.close.length
  }

  if (cursor < value.length) parts.push({ kind: 'text', value: value.slice(cursor) })
  return parts.length ? parts : [{ kind: 'text', value }]
}

export function MathContent({ content, className }: { content: string | null | undefined; className?: string }) {
  const parts = useMemo(() => splitMath(content ?? ''), [content])
  return <span className={['math-content', className].filter(Boolean).join(' ')}>
    {parts.map((part, index) => part.kind === 'text'
      ? <span className="math-content-text" key={index}>{part.value}</span>
      : <span className={part.display ? 'math-content-display' : 'math-content-inline'} key={index} dangerouslySetInnerHTML={{ __html: katex.renderToString(part.value, { displayMode: Boolean(part.display), throwOnError: false, strict: 'warn', trust: false, output: 'htmlAndmathml', maxExpand: 1000, maxSize: 10 }) }} />)}
  </span>
}
