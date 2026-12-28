import ReactMarkdown from 'react-markdown'
import rehypeKatex from 'rehype-katex'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import 'katex/dist/katex.min.css'

interface RichContentProps {
  content: string | null | undefined
  className?: string
}

function normalizeMathDelimiters(value: string) {
  return value
    .replace(/\\\\\(/g, '$')
    .replace(/\\\\\)/g, '$')
    .replace(/\\\\\[/g, '$$')
    .replace(/\\\\\]/g, '$$')
}

export function RichContent({ content, className }: RichContentProps) {
  const source = normalizeMathDelimiters(content ?? '')
  if (!source.trim()) return null

  return (
    <div className={['rich-content', className].filter(Boolean).join(' ')}>
      <ReactMarkdown remarkPlugins={[remarkMath, remarkGfm]} rehypePlugins={[rehypeKatex]}>
        {source}
      </ReactMarkdown>
    </div>
  )
}
