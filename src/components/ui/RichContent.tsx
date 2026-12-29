import ReactMarkdown from 'react-markdown'
import rehypeKatex from 'rehype-katex'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import { MathContent } from '../math/MathContent'
import 'katex/dist/katex.min.css'
import '../../styles/rich-content.css'

interface RichContentProps {
  content: string | null | undefined
  className?: string
  inline?: boolean
}

function normalizeMathDelimiters(value: string) {
  return value
    .replace(/\\\(/g, '$')
    .replace(/\\\)/g, '$')
    .replace(/\\\[/g, '$$')
    .replace(/\\\]/g, '$$')
}

export function RichContent({ content, className, inline = false }: RichContentProps) {
  const source = content ?? ''
  if (!source.trim()) return null

  // Preserve the existing parser for the legacy image commands and embedded SVG markup.
  if (/\\(?:QuestionImage|includegraphics)\b|<svg\b/i.test(source)) {
    return <MathContent content={source} className={className} />
  }

  const markdown = (
    <ReactMarkdown
      remarkPlugins={[remarkMath, remarkGfm]}
      rehypePlugins={[rehypeKatex]}
      components={inline ? { p: ({ children }) => <span>{children}</span> } : undefined}
    >
      {normalizeMathDelimiters(source)}
    </ReactMarkdown>
  )

  return inline
    ? <span className={['rich-content rich-content-inline', className].filter(Boolean).join(' ')}>{markdown}</span>
    : <div className={['rich-content', className].filter(Boolean).join(' ')}>{markdown}</div>
}
