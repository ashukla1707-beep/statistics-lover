import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router-dom'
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

type NativeFullscreenVideo = HTMLVideoElement & {
  webkitEnterFullscreen?: () => void
  webkitExitFullscreen?: () => void
  webkitDisplayingFullscreen?: boolean
}

function getNativeFullscreenElement() {
  const fullscreenDocument = document as Document & { webkitFullscreenElement?: Element | null }
  return document.fullscreenElement ?? fullscreenDocument.webkitFullscreenElement ?? null
}

export function LecturePlayerPage() {
  const { batchId = '', lectureId = '' } = useParams()
  const navigate = useNavigate()
  const location = useLocation()
  const routeState = location.state as {
    returnTo?: string
    enterNativeFullscreen?: boolean
    watchProvider?: 'google_drive' | 'supabase_storage'
  } | null
  const returnTo = routeState?.returnTo || `/learn/${batchId}`
  const shouldEnterFullscreen = routeState?.enterNativeFullscreen === true
  const [fullscreenLaunchPending, setFullscreenLaunchPending] = useState(shouldEnterFullscreen)

  const navigateBackToCourse = useCallback(() => {
    const historyIndex = (window.history.state as { idx?: number } | null)?.idx
    if (typeof historyIndex === 'number' && historyIndex > 0) {
      navigate(-1)
    } else {
      navigate(returnTo, { replace: true })
    }
  }, [navigate, returnTo])

  const stageRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const nativeFullscreenEnteredRef = useRef(false)
  const nativeFullscreenExitHandledRef = useRef(false)
  const webkitFullscreenFallbackTimerRef = useRef<number | null>(null)

  const attachVideoElement = useCallback((element: HTMLVideoElement | null) => {
    videoRef.current = element
    if (!element || !shouldEnterFullscreen) return

    const video = element as NativeFullscreenVideo
    nativeFullscreenExitHandledRef.current = false
    video.controls = true

    const releaseLaunchSurface = () => setFullscreenLaunchPending(false)
    try {
      if (typeof video.requestFullscreen === 'function') {
        void video.requestFullscreen().then(() => {
          nativeFullscreenEnteredRef.current = true
          nativeFullscreenExitHandledRef.current = false
          releaseLaunchSurface()
        }).catch(() => {
          nativeFullscreenEnteredRef.current = false
          releaseLaunchSurface()
        })
      } else if (typeof video.webkitEnterFullscreen === 'function') {
        webkitFullscreenFallbackTimerRef.current = window.setTimeout(() => {
          if (!nativeFullscreenEnteredRef.current) releaseLaunchSurface()
        }, 2200)
        video.webkitEnterFullscreen()
      } else {
        releaseLaunchSurface()
      }
    } catch {
      releaseLaunchSurface()
    }
  }, [shouldEnterFullscreen])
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

    // Start the protected media route and the student lecture-access query
    // together. The previous sequence waited for the context RPC before
    // registering/synchronizing the Drive Service Worker, leaving the video
    // element empty in native fullscreen for longer than the local R2 player.
    const contextRequest = loadStudentLecturePlayerContext(batchId, lectureId)
    const drivePlaybackRequest = routeState?.watchProvider === 'google_drive'
      ? loadStudentDriveRecordingPlayback(lectureId)
      : Promise.resolve(null)
    const privateVideoRequest = routeState?.watchProvider === 'supabase_storage'
      ? loadStudentLectureVideoPlayback(batchId, lectureId).catch(() => null)
      : Promise.resolve(null)

    void Promise.all([contextRequest, drivePlaybackRequest, privateVideoRequest])
      .then(async ([context, drivePlaybackUrl, privateVideoUrl]) => {
        if (!active) return
        if (!context) {
          setState((current) => ({
            ...current,
            error: 'This recording is not available for your account right now.',
            loaded: true,
          }))
          setFullscreenLaunchPending(false)
          return
        }

        const lecture = {
          id: context.lectureId,
          title: context.lectureTitle,
          durationMinutes: context.durationMinutes,
        }

        let action = context.action
        if (action?.actionKind === 'watch' && action.provider === 'google_drive') {
          const playbackUrl = drivePlaybackUrl
            ?? (routeState?.watchProvider === 'google_drive'
              ? null
              : await loadStudentDriveRecordingPlayback(lectureId))
          action = playbackUrl ? { ...action, actionUrl: playbackUrl } : null
        } else if (!action) {
          const resolvedPrivateVideoUrl = privateVideoUrl
            ?? (routeState?.watchProvider === 'supabase_storage'
              ? null
              : await loadStudentLectureVideoPlayback(batchId, lectureId).catch(() => null))
          action = resolvedPrivateVideoUrl
            ? {
              lectureId,
              actionKind: 'watch',
              provider: 'supabase_storage',
              actionUrl: resolvedPrivateVideoUrl,
              label: 'Watch private video',
            }
            : null
        }

        if (!action) {
          setState({
            courseTitle: context.courseTitle,
            batchTitle: context.batchTitle,
            lecture,
            subjectTitle: context.subjectTitle,
            moduleTitle: context.moduleTitle,
            action: null,
            error: 'This recording is not available for your account right now.',
            loaded: true,
          })
          setFullscreenLaunchPending(false)
          return
        }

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
      })
      .catch(() => {
        if (active) {
          setState((current) => ({
            ...current,
            error: 'We could not load this recording right now.',
            loaded: true,
          }))
          setFullscreenLaunchPending(false)
        }
      })

    return () => { active = false }
  }, [batchId, lectureId, routeState?.watchProvider])

  useEffect(() => {
    const video = videoRef.current as NativeFullscreenVideo | null
    if (!video) return

    const handleFullscreenChange = () => {
      const active = getNativeFullscreenElement() === video || Boolean(video.webkitDisplayingFullscreen)
      if (active) {
        nativeFullscreenEnteredRef.current = true
        nativeFullscreenExitHandledRef.current = false
        setFullscreenLaunchPending(false)
        if (webkitFullscreenFallbackTimerRef.current !== null) {
          window.clearTimeout(webkitFullscreenFallbackTimerRef.current)
          webkitFullscreenFallbackTimerRef.current = null
        }
        return
      }

      if (nativeFullscreenEnteredRef.current && !nativeFullscreenExitHandledRef.current) {
        nativeFullscreenEnteredRef.current = false
        nativeFullscreenExitHandledRef.current = true
        navigateBackToCourse()
      }
    }
    const handleWebkitBegin = () => {
      nativeFullscreenEnteredRef.current = true
      nativeFullscreenExitHandledRef.current = false
      setFullscreenLaunchPending(false)
      if (webkitFullscreenFallbackTimerRef.current !== null) {
        window.clearTimeout(webkitFullscreenFallbackTimerRef.current)
        webkitFullscreenFallbackTimerRef.current = null
      }
    }
    const handleWebkitEnd = () => {
      if (!nativeFullscreenEnteredRef.current || nativeFullscreenExitHandledRef.current) return
      nativeFullscreenEnteredRef.current = false
      nativeFullscreenExitHandledRef.current = true
      navigateBackToCourse()
    }

    document.addEventListener('fullscreenchange', handleFullscreenChange)
    document.addEventListener('webkitfullscreenchange', handleFullscreenChange)
    video.addEventListener('webkitbeginfullscreen', handleWebkitBegin as EventListener)
    video.addEventListener('webkitendfullscreen', handleWebkitEnd as EventListener)
    handleFullscreenChange()

    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange)
      document.removeEventListener('webkitfullscreenchange', handleFullscreenChange)
      video.removeEventListener('webkitbeginfullscreen', handleWebkitBegin as EventListener)
      video.removeEventListener('webkitendfullscreen', handleWebkitEnd as EventListener)
      if (webkitFullscreenFallbackTimerRef.current !== null) {
        window.clearTimeout(webkitFullscreenFallbackTimerRef.current)
        webkitFullscreenFallbackTimerRef.current = null
      }
    }
  }, [navigateBackToCourse])

  const requestNativeFullscreen = useCallback(() => {
    const video = videoRef.current as NativeFullscreenVideo | null
    if (!video) return
    try {
      if (typeof video.requestFullscreen === 'function') {
        void video.requestFullscreen().catch(() => undefined)
      } else {
        video.webkitEnterFullscreen?.()
      }
    } catch {
      // Keep playback available when this browser does not allow fullscreen.
    }
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return
      const target = event.target
      if (target instanceof HTMLElement) {
        if (target.isContentEditable || ['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(target.tagName)) return
      }

      const video = videoRef.current as NativeFullscreenVideo | null
      if (!video) return
      const key = event.key.toLowerCase()
      let handled = true

      switch (key) {
        case ' ':
        case 'k':
          event.preventDefault()
          if (video.paused) {
            void video.play().catch(() => undefined)
          } else {
            video.pause()
          }
          break
        case 'arrowleft':
          event.preventDefault()
          video.currentTime = Math.max(0, video.currentTime - 5)
          break
        case 'j':
          event.preventDefault()
          video.currentTime = Math.max(0, video.currentTime - 10)
          break
        case 'arrowright':
          event.preventDefault()
          video.currentTime = Math.min(
            Number.isFinite(video.duration) ? video.duration : video.currentTime + 5,
            video.currentTime + 5,
          )
          break
        case 'l':
          event.preventDefault()
          video.currentTime = Math.min(
            Number.isFinite(video.duration) ? video.duration : video.currentTime + 10,
            video.currentTime + 10,
          )
          break
        case 'arrowup':
          event.preventDefault()
          video.volume = Math.min(1, video.volume + 0.05)
          break
        case 'arrowdown':
          event.preventDefault()
          video.volume = Math.max(0, video.volume - 0.05)
          break
        case 'm':
          event.preventDefault()
          video.muted = !video.muted
          break
        case 'f':
          event.preventDefault()
          if (getNativeFullscreenElement() === video) {
            void document.exitFullscreen?.().catch(() => undefined)
          } else if (video.webkitDisplayingFullscreen) {
            video.webkitExitFullscreen?.()
          } else {
            requestNativeFullscreen()
          }
          break
        default:
          handled = false
      }

      if (handled) event.stopPropagation()
    }

    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [requestNativeFullscreen])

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

  if (state.loaded && (state.error || !state.lecture || !state.action)) {
    return (
      <main className={`lecture-player-page${fullscreenLaunchPending ? ' is-launching-native-fullscreen' : ''}`}>
        <div className="lecture-player-shell lecture-player-shell-error">
          <button type="button" className="lecture-player-back" onClick={navigateBackToCourse}>← Back to course</button>
          <div className="lecture-player-error">
            <h1>Recording unavailable</h1>
            <p>{state.error}</p>
          </div>
        </div>
      </main>
    )
  }

  return (
    <main className={`lecture-player-page${fullscreenLaunchPending ? ' is-launching-native-fullscreen' : ''}`}>
      <div className="lecture-player-shell">
        <div className="lecture-player-toolbar">
          <button type="button" className="lecture-player-back" onClick={navigateBackToCourse}>← Back to course</button>
          <span className="lecture-player-brand">Statistics Lover</span>
        </div>

        <header className="lecture-player-heading">
          <div>
            <span className="lecture-player-kicker">Recorded lecture</span>
            <h1>{state.lecture?.title ?? 'Loading recording…'}</h1>
            <p>{state.subjectTitle || 'Course'} · {state.moduleTitle || 'Recording'}</p>
          </div>
          {state.lecture?.durationMinutes && <span className="lecture-player-duration">{state.lecture.durationMinutes} min</span>}
        </header>

        <div
          ref={stageRef}
          className="lecture-player-stage"
          role="region"
          tabIndex={0}
          aria-label={`${state.lecture?.title ?? 'Recording'} recording`}
        >
          <div className="lecture-player-media">
            {state.action && state.action.provider !== 'supabase_storage' && state.action.provider !== 'google_drive' ? (
              <iframe
                src={state.action.actionUrl}
                title={`${state.lecture?.title ?? 'Recording'} recording`}
                allow="autoplay; fullscreen"
                allowFullScreen
                referrerPolicy="no-referrer"
              />
            ) : (
              <video
                ref={attachVideoElement}
                src={state.action?.provider === 'supabase_storage' || state.action?.provider === 'google_drive'
                  ? state.action.actionUrl
                  : undefined}
                title={`${state.lecture?.title ?? 'Recording'} recording`}
                controls
                autoPlay
                playsInline
                preload={state.action?.provider === 'google_drive' ? 'auto' : 'metadata'}
                controlsList="nodownload"
                crossOrigin="anonymous"
                onPlaying={() => {
                  setFullscreenLaunchPending(false)
                }}
              />
            )}
            {!state.loaded && <div className="lecture-player-loading" role="status">Loading your secure recording…</div>}
          </div>

          {state.action && state.action.provider !== 'supabase_storage' && state.action.provider !== 'google_drive' && (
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
            <strong>{state.courseTitle || 'Statistics Lover'}</strong>
            <span>{state.batchTitle || 'Loading course…'}</span>
          </div>
          <small>Access verified for your enrollment · {state.action?.provider === 'supabase_storage' ? 'Private video · signed link expires in 60 minutes' : state.action?.provider === 'google_drive' ? 'Protected Google Drive relay · source link hidden' : state.action?.provider ?? 'Checking recording access…'}</small>
        </div>
      </div>
    </main>
  )
}
