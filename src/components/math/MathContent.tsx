import { useMemo, type ReactNode } from 'react'
import katex from 'katex'
import 'katex/dist/katex.min.css'
import { InlineSvgDiagram } from '../QuestionVisuals'
import '../../styles/math-content.css'

type MathPart = { kind: 'text' | 'math' | 'svg'; value: string; display?: boolean }

const MATH_DELIMITERS = [
  { open: '$$', close: '$$', display: true },
  { open: '\\[', close: '\\]', display: true },
  { open: '\\(', close: '\\)', display: false },
  { open: '$', close: '$', display: false },
] as const

function isEscaped(value: string, index: number): boolean {
  let slashes = 0
  for (let cursor = index - 1; cursor >= 0 && value[cursor] === '\\'; cursor--) slashes++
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


function splitContent(value: string): MathPart[] {
  const parts: MathPart[] = []
  const svgPattern = /<svg\\b[\\s\\S]*?<\\/svg\\s*>/gi
  let cursor = 0
  let match: RegExpExecArray | null

  while ((match = svgPattern.exec(value))) {
    if (match.index > cursor) parts.push(...splitMath(value.slice(cursor, match.index)))
    parts.push({ kind: 'svg', value: match[0] })
    cursor = svgPattern.lastIndex
  }

  if (cursor < value.length) parts.push(...splitMath(value.slice(cursor)))
  return parts.length ? parts : splitMath(value)
}


function renderTextFormatting(value: string, keyPrefix = 'text'): ReactNode[] {
  const nodes: ReactNode[] = []
  const command = /\\(textbf|textit|emph)\s*\{/g
  let cursor = 0
  let match: RegExpExecArray | null
  let part = 0

  while ((match = command.exec(value))) {
    let depth = 1
    let end = command.lastIndex
    for (; end < value.length && depth > 0; end++) {
      if (value[end] === '\\') { end++; continue }
      if (value[end] === '{') depth++
      else if (value[end] === '}') depth--
    }
    if (depth !== 0) continue

    const contentEnd = end - 1
    if (match.index > cursor) nodes.push(value.slice(cursor, match.index))
    const children = renderTextFormatting(value.slice(command.lastIndex, contentEnd), keyPrefix + '-' + part)
    const key = keyPrefix + '-' + part++
    nodes.push(match[1] === 'textbf'
      ? <strong key={key}>{children}</strong>
      : <em key={key}>{children}</em>)
    cursor = end
    command.lastIndex = end
  }

  if (cursor < value.length) nodes.push(value.slice(cursor))
  return nodes.length ? nodes : [value]
}

export function MathContent({ content, className }: { content: string | null | undefined; className?: string }) {
  const parts = useMemo(() => splitContent(content ?? ''), [content])
  return <span className={['math-content', className].filter(Boolean).join(' ')}>
    {parts.map((part, index) => part.kind === 'svg'
      ? <InlineSvgDiagram source={part.value} key={index}/>
      : part.kind === 'text'
        ? <span className="math-content-text" key={index}>{renderTextFormatting(part.value, 'math-text-' + index)}</span>
        : <span className={part.display ? 'math-content-display' : 'math-content-inline'} key={index} dangerouslySetInnerHTML={{ __html: katex.renderToString(part.value, { displayMode: Boolean(part.display), throwOnError: false, strict: 'warn', trust: false, output: 'htmlAndMathml', maxExpand: 1000, maxSize: 10 }) }} />)}
  </span>
}
