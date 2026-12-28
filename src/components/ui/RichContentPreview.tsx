import { RichContent } from './RichContent'

interface RichContentPreviewProps {
  content: string
}

export function RichContentPreview({ content }: RichContentPreviewProps) {
  if (!content.trim()) return null
  return (
    <div className="rich-content-editor-preview">
      <span className="rich-content-editor-preview-label">Live preview</span>
      <RichContent content={content} />
    </div>
  )
}
