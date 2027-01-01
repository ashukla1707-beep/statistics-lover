import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import {
  loadStudentLecturePlayerContext,
  loadStudentLectureVideoPlayback,
  loadStudentDriveRecordingPlayback,
  type LectureDeliveryAction,
} from './learningService'

type PlayerContext = {
  courseTitle: string
  batchTitle: string
  lecture: { id: string; title: string; durationMinutes: number | null } | null
  subjectTitle: string
  moduleTitle: string
  action: LectureDeliveryAction | null
  error: string | null
  loaded: boolean
}

const DRIVE_DESKTOP_WIDTH = 1024
const DRIVE_DESKTOP_HEIGHT = 576

function isTouchDevice() {
  return typeof window !== 'undefined' && window.matchMedia('(hover: none) and (pointer: coarse)').matches
}

function syncTouchPlayerScale(stage: HTMLDivElement | null) {
  if (!stage) return

  if (!isTouchDevice()) {
    stage.style.removeProperty('--drive-player-scale')
    return
  }

  const rect = stage.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return

  const scale = Math.min(rect.width / DRIVE_DESKTOP_WIDTH, rect.height / DRIVE_DESKTOP_HEIGHT)
  stage.style.setProperty('--drive-player-scale', String(Math.max(scale, 0.1)))
}

function queuePlayerScaleSync(stage: HTMLDivElement | null) {
  window.requestAnimationFrame(() => {
    syncTouchPlayerScale(stage)
    window.requestAnimationFrame(() => syncTouchPlayerScale(stage))
  })
}

export function LecturePlayerPage() {
  const { batchId = '', lectureId = '' } = useParams()

  const stageRef = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<PlayerContext>({
    courseTitle: '',
    batchTitle: '',
    lecture: null,
    subjectTitle: '',
    moduleTitle: '',
    action: null,
    error: null,
    loaded: false,
  })

  useEffect(() => {
    if (!batchId || !lectureId) return
    let active = true

    void loadStudentLecturePlayerContext(batchId, lectureId)
      .then(async (context) => {
        if (!context) {
          if (active) setState((current) => ({
            ...current,
            error: 'This recording is not available for your account right now.',
            loaded: true,
          }))
          return
        }

        const lecture = {
          id: context.lectureId,
          title: context.lectureTitle,
          durationMinutes: context.durationMinutes,
        }

        let action = context.action
        if (action?.actionKind === 'watch' && action.provider === 'google_drive') {
          const playbackUrl = await loadStudentDriveRecordingPlayback(lectureId)
          action = playbackUrl ? { ...action, actionUrl: playbackUrl } : null
        } else if (!action) {
          // Only look up a private Supabase Storage asset when no configured
          // external/Drive watch source exists.
          const privateVideoUrl = await loadStudentLectureVideoPlayback(batchId, lectureId).catch(() => null)
          action = privateVideoUrl
            ? {
              lectureId,
              actionKind: 'watch',
              provider: 'supabase_storage',
              actionUrl: privateVideoUrl,
              label: 'Watch private video',
            }
            : null
        }

        if (!action) {
          if (active) setState({
            courseTitle: context.courseTitle,
            batchTitle: context.batchTitle,
            lecture,
            subjectTitle: context.subjectTitle,
            moduleTitle: context.moduleTitle,
            action: null,
            error: 'This recording is not available for your account right now.',
            loaded: true,
          })
          return
        }

        if (active) {
          setState({
            courseTitle: context.courseTitle,
            batchTitle: context.batchTitle,
            lecture,
            subjectTitle: context.subjectTitle,
            moduleTitle: context.moduleTitle,
            action,
            error: null,
            loaded: true,
          })
        }
      })
      .catch(() => {
        if (active) setState((current) => ({
          ...current,
          error: 'We could not load this recording right now.',
          loaded: true,
        }))
      })

    return () => { active = false }
  }, [batchId, lectureId])

  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return

    const handleViewportChange = () => queuePlayerScaleSync(stage)
    const resizeObserver = typeof ResizeObserver === 'undefined'
      ? null
      : new ResizeObserver(handleViewportChange)

    resizeObserver?.observe(stage)
    window.addEventListener('resize', handleViewportChange)
    window.visualViewport?.addEventListener('resize', handleViewportChange)
    screen.orientation?.addEventListener('change', handleViewportChange)
    queuePlayerScaleSync(stage)

    return () => {
      resizeObserver?.disconnect()
      window.removeEventListener('resize', handleViewportChange)
      window.visualViewport?.removeEventListener('resize', handleViewportChange)
      screen.orientation?.removeEventListener('change', handleViewportChange)
      stage.style.removeProperty('--drive-player-scale')
    }
  }, [state.loaded])

  const backPath = useMemo(() => `/learn/${batchId}`, [batchId])

  if (!state.loaded) return <div className="lecture-player-loading">Loading recording…</div>

  if (state.error || !state.lecture || !state.action) {
    return (
      <main className="lecture-player-page">
        <div className="lecture-player-shell lecture-player-shell-error">
          <Link className="lecture-player-back" to={backPath}>← Back to course</Link>
          <div className="lecture-player-error">
            <h1>Recording unavailable</h1>
            <p>{state.error}</p>
          </div>
        </div>
      </main>
    )
  }

  return (
    <main className="lecture-player-page">
      <div className="lecture-player-shell">
        <div className="lecture-player-toolbar">
          <Link className="lecture-player-back" to={backPath}>← Back to course</Link>
          <span className="lecture-player-brand">Statistics Lover</span>
        </div>

        <header className="lecture-player-heading">
          <div>
            <span className="lecture-player-kicker">Recorded lecture</span>
            <h1>{state.lecture.title}</h1>
            <p>{state.subjectTitle} · {state.moduleTitle}</p>
          </div>
          {state.lecture.durationMinutes && <span className="lecture-player-duration">{state.lecture.durationMinutes} min</span>}
        </header>

        <div
          ref={stageRef}
          className="lecture-player-stage"
          role="region"
          aria-label={`${state.lecture.title} recording`}
        >
          <div className="lecture-player-media">
            {state.action.provider === 'supabase_storage' || state.action.provider === 'google_drive' ? (
              <video
                src={state.action.actionUrl}
                title={`${state.lecture.title} recording`}
                controls
                autoPlay
                playsInline
                preload={state.action.provider === 'google_drive' ? 'auto' : 'metadata'}
                controlsList="nodownload"
                crossOrigin="anonymous"
              />
            ) : (
              <iframe
                src={state.action.actionUrl}
                title={`${state.lecture.title} recording`}
                allow="autoplay; fullscreen"
                allowFullScreen
                referrerPolicy="no-referrer"
              />
            )}
          </div>

          {state.action.provider !== 'supabase_storage' && state.action.provider !== 'google_drive' && (
            <div className="lecture-player-overlay">
              <div className="lecture-player-corner-controls">
                <span className="lecture-player-drive-brand-blocker" aria-hidden="true">
                  <img src="/brand/statistics-lover-logo-clean.jpg?v=20261004-5" alt="" draggable={false}/>
                </span>
              </div>
            </div>
          )}
        </div>

        <div className="lecture-player-meta">
          <div>
            <strong>{state.courseTitle}</strong>
            <span>{state.batchTitle}</span>
          </div>
          <small>Access verified for your enrollment · {state.action.provider === 'supabase_storage' ? 'Private video · signed link expires in 60 minutes' : state.action.provider === 'google_drive' ? 'Protected Google Drive relay · source link hidden' : state.action.provider}</small>
        </div>
      </div>
    </main>
  )
}
