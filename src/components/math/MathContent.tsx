import { useMemo } from 'react'
import katex from 'katex'
import 'katex/dist/katex.min.css'
import '../../styles/math-content.css'

type MathPart = { kind: 'text' | 'math'; value: string; display?: boolean }

function splitMath(value: string): MathPart[] {
  const parts: MathPart[] = []
  const pattern = /(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\]|(?<!\\)\$(?!\$)[^\n$]+(?<!\\)\$)/g
  let cursor = 0
  for (const match of value.matchAll(pattern)) {
    const token = match[0]
    const index = match.index ?? 0
    if (index > cursor) parts.push({ kind: 'text', value: value.slice(cursor, index) })
    const display = token.startsWith('$$') || token.startsWith('\\[')
    const delimiter = token.startsWith('$$') ? 2 : (token.startsWith('\\[') || token.startsWith('\\(') ? 2 : 1)
    parts.push({ kind: 'math', value: token.slice(delimiter, token.length - delimiter), display })
    cursor = index + token.length
  }
  if (cursor < value.length) parts.push({ kind: 'text', value: value.slice(cursor) })
  return parts.length ? parts : [{ kind: 'text', value }]
}

export function MathContent({ content, className }: { content: string | null | undefined; className?: string }) {
  const parts = useMemo(() => splitMath(content ?? ''), [content])
  return <span className={['math-content', className].filter(Boolean).join(' ')}>
    {parts.map((part, index) => part.kind === 'text'
      ? <span className="math-content-text" key={index}>{part.value}</span>
      : <span className={part.display ? 'math-content-display' : 'math-content-inline'} key={index} dangerouslySetInnerHTML={{ __html: katex.renderToString(part.value, { displayMode: Boolean(part.display), throwOnError: false, strict: 'warn', trust: false, output: 'htmlAndMathml', maxExpand: 1000, maxSize: 10 }) }} />)}
  </span>
}
