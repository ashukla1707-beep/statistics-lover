import { RichContent } from './RichContent'

export function RichContentPreview({ content, label = 'Live preview' }: { content: string; label?: string }) {
  if (!content.trim()) return null
  return (
    <div className="rich-content-editor-preview">
      <span className="rich-content-editor-preview-label">{label}</span>
      <RichContent content={content} />
    </div>
  )
}
