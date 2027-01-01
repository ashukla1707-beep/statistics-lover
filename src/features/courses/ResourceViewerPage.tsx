import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { GlobalWorkerOptions, getDocument } from 'pdfjs-dist'
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { useLocation, useNavigate, useParams } from 'react-router-dom'
import { loadBatchLearningResources, type StudentLearningResource } from './learningService'

GlobalWorkerOptions.workerSrc = pdfWorkerUrl

type PdfDocument = Awaited<ReturnType<typeof getDocument>['promise']>
type RouteState = { returnTo?: string; resource?: StudentLearningResource }

export function ResourceViewerPage() {
  const { batchId = '', resourceId = '' } = useParams()
  const location = useLocation()
  const navigate = useNavigate()
  const routeState = location.state as RouteState | null
  const returnTo = routeState?.returnTo || `/learn/${batchId}`
  const navigationResource = routeState?.resource
  const safeNavigationResource = useMemo(() => {
    if (
      !navigationResource
      || navigationResource.id !== resourceId
      || navigationResource.provider !== 'google_drive'
    ) return null
    try {
      const url = new URL(navigationResource.actionUrl, window.location.origin)
      return url.origin === window.location.origin
        && url.pathname === `/__sl-drive-playback/resource/${resourceId}`
        ? navigationResource
        : null
    } catch {
      return null
    }
  }, [navigationResource, resourceId])

  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const renderTaskRef = useRef<{ cancel: () => void } | null>(null)
  const [loadedResource, setLoadedResource] = useState<StudentLearningResource | null>(null)
  const [loadedDocument, setLoadedDocument] = useState<{ resourceId: string; document: PdfDocument } | null>(null)
  const [resourceLoadError, setResourceLoadError] = useState<{ resourceId: string; message: string } | null>(null)
  const [pageNumber, setPageNumber] = useState(1)
  const [scale, setScale] = useState(1)
  const [rendering, setRendering] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)

  const resource = safeNavigationResource ?? (loadedResource?.id === resourceId ? loadedResource : null)
  const documentProxy = loadedDocument?.resourceId === resourceId ? loadedDocument.document : null
  const pageCount = documentProxy?.numPages ?? 0
  const loading = !resource && resourceLoadError?.resourceId !== resourceId
  const error = previewError ?? (resourceLoadError?.resourceId === resourceId ? resourceLoadError.message : null)

  const goBack = useCallback(() => {
    const historyIndex = (window.history.state as { idx?: number } | null)?.idx
    if (typeof historyIndex === 'number' && historyIndex > 0) navigate(-1)
    else navigate(returnTo, { replace: true })
  }, [navigate, returnTo])

  useEffect(() => {
    if (safeNavigationResource || !batchId || !resourceId) return
    let active = true
    void loadBatchLearningResources(batchId)
      .then((resources) => {
        if (!active) return
        const match = resources.find((item) => item.id === resourceId)
        if (!match || match.provider !== 'google_drive') {
          setResourceLoadError({ resourceId, message: 'This resource is not available for your account.' })
          return
        }
        setLoadedResource(match)
        setResourceLoadError(null)
      })
      .catch((cause: unknown) => {
        if (active) setResourceLoadError({
          resourceId,
          message: cause instanceof Error ? cause.message : 'We could not load this resource.',
        })
      })
    return () => { active = false }
  }, [batchId, resourceId, safeNavigationResource])

  useEffect(() => {
    if (!resource) return
    let active = true
    const loadingTask = getDocument({
      url: resource.actionUrl,
      withCredentials: true,
      disableAutoFetch: false,
      disableRange: false,
    })
    void loadingTask.promise
      .then((document) => {
        if (!active) return
        setLoadedDocument({ resourceId: resource.id, document })
        setPageNumber(1)
        setPreviewError(null)
      })
      .catch((cause: unknown) => {
        if (!active) return
        setPreviewError(cause instanceof Error
          ? cause.message.includes('Invalid PDF')
            ? 'This file is not a PDF that can be previewed inside the learning page.'
            : cause.message
          : 'The document preview could not be opened.')
      })
    return () => {
      active = false
      void loadingTask.destroy()
    }
  }, [resource])

  useEffect(() => {
    if (!documentProxy || !canvasRef.current) return
    let active = true
    setRendering(true)
    renderTaskRef.current?.cancel()
    void documentProxy.getPage(pageNumber).then(async (page) => {
      if (!active || !canvasRef.current) return
      const viewport = page.getViewport({ scale })
      const outputScale = Math.min(window.devicePixelRatio || 1, 2)
      const canvas = canvasRef.current
      const context = canvas.getContext('2d', { alpha: false })
      if (!context) throw new Error('This browser cannot render the document preview.')

      canvas.width = Math.floor(viewport.width * outputScale)
      canvas.height = Math.floor(viewport.height * outputScale)
      canvas.style.width = `${Math.floor(viewport.width)}px`
      canvas.style.height = `${Math.floor(viewport.height)}px`

      const task = page.render({
        canvas,
        canvasContext: context,
        viewport,
        transform: outputScale === 1 ? undefined : [outputScale, 0, 0, outputScale, 0, 0],
        background: '#ffffff',
      })
      renderTaskRef.current = task
      await task.promise
    }).catch((cause: unknown) => {
      if (active && !(cause instanceof Error && cause.name === 'RenderingCancelledException')) {
        setPreviewError(cause instanceof Error ? cause.message : 'The document page could not be rendered.')
      }
    }).finally(() => {
      if (active) setRendering(false)
    })

    return () => {
      active = false
      renderTaskRef.current?.cancel()
      renderTaskRef.current = null
    }
  }, [documentProxy, pageNumber, scale])

  const safeDownloadUrl = useMemo(() => {
    if (!resource?.actionUrl || !resource.downloadable) return null
    return `${resource.actionUrl}${resource.actionUrl.includes('?') ? '&' : '?'}download=1`
  }, [resource])

  return (
    <main className="protected-resource-viewer" onContextMenu={(event) => event.preventDefault()}>
      <header className="protected-resource-toolbar">
        <button className="protected-resource-back" type="button" onClick={goBack}>← Back to course</button>
        <div className="protected-resource-heading">
          <span>STATISTICS LOVER · PROTECTED RESOURCE</span>
          <h1>{resource?.title ?? 'Study material'}</h1>
          <small>{resource?.fileName || 'In-page document viewer'}</small>
        </div>
        <div className="protected-resource-actions">
          {safeDownloadUrl && <a className="button button-small button-secondary" href={safeDownloadUrl}>Download (allowed)</a>}
        </div>
      </header>

      {error ? (
        <section className="protected-resource-message" role="alert">
          <h2>Preview unavailable</h2>
          <p>{error}</p>
          {!resource?.downloadable && <small>Downloads are disabled for this resource. Ask your teacher to enable download permission in the resource editor if this file needs to be downloaded.</small>}
          <button className="button button-small" type="button" onClick={goBack}>Back to course</button>
        </section>
      ) : loading || !documentProxy ? (
        <section className="protected-resource-message" aria-live="polite">
          <span className="protected-resource-spinner" />
          <h2>{loading ? 'Checking resource access…' : 'Opening document…'}</h2>
          <p>The protected file is being loaded inside Statistics Lover.</p>
        </section>
      ) : (
        <>
          <nav className="protected-resource-controls" aria-label="Document controls">
            <div className="protected-resource-page-controls">
              <button type="button" disabled={pageNumber <= 1 || rendering} onClick={() => setPageNumber((value) => Math.max(1, value - 1))}>Previous</button>
              <span>Page <strong>{pageNumber}</strong> of {pageCount}</span>
              <button type="button" disabled={pageNumber >= pageCount || rendering} onClick={() => setPageNumber((value) => Math.min(pageCount, value + 1))}>Next</button>
            </div>
            <div className="protected-resource-zoom-controls">
              <button type="button" disabled={scale <= 0.6} onClick={() => setScale((value) => Math.max(0.6, Math.round((value - 0.1) * 10) / 10))}>−</button>
              <span>{Math.round(scale * 100)}%</span>
              <button type="button" disabled={scale >= 1.8} onClick={() => setScale((value) => Math.min(1.8, Math.round((value + 0.1) * 10) / 10))}>+</button>
            </div>
          </nav>
          <section className="protected-resource-document" aria-label="Protected document">
            <div className="protected-resource-page">
              <canvas ref={canvasRef} aria-label={`Page ${pageNumber} of ${pageCount}`} />
              <div className="protected-resource-watermark" aria-hidden="true">STATISTICS LOVER · FOR ENROLLED LEARNING ONLY</div>
            </div>
            {rendering && <span className="protected-resource-rendering">Rendering page…</span>}
          </section>
          <footer className="protected-resource-footer">
            <span>Protected in-page preview · Downloading is {resource?.downloadable ? 'allowed by your instructor' : 'disabled'}</span>
            <button type="button" onClick={goBack}>Back to course</button>
          </footer>
        </>
      )}
    </main>
  )
}
