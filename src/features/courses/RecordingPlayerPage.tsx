import Hls, { type Level } from 'hls.js'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router-dom'
import { requireSupabase } from '../../services/supabase/client'
import '../../styles/live-classroom.css'

type QualityOption = { index: number; label: string }
type FullscreenDocument = Document & { webkitFullscreenElement?: Element | null }
type FullscreenVideo = HTMLVideoElement & {
  webkitEnterFullscreen?: () => void
  webkitDisplayingFullscreen?: boolean
}

function getFullscreenElement() {
  const fullscreenDocument = document as FullscreenDocument
  return document.fullscreenElement ?? fullscreenDocument.webkitFullscreenElement ?? null
}

function formatPlaybackTime(value: number) {
  if (!Number.isFinite(value) || value < 0) return '0:00'
  const total = Math.floor(value)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    : `${minutes}:${String(seconds).padStart(2, '0')}`
}

function getQualityLabel(level: Level) {
  if (level.height) return `${level.height}p`
  if (level.bitrate) return `${Math.round(level.bitrate / 1000)} kbps`
  return 'Auto'
}

export function RecordingPlayerPage() {
  const { recordingId = '' } = useParams()
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const hlsRef = useRef<Hls | null>(null)
  const controlsTimerRef = useRef<number | null>(null)
  const nativeFullscreenEnteredRef = useRef(false)
  const nativeFullscreenExitHandledRef = useRef(false)
  const playbackStartedRef = useRef(false)
  const webkitFullscreenFallbackTimerRef = useRef<number | null>(null)
  const resumeKey = recordingId ? `sl-recording-position:${recordingId}` : ''

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [duration, setDuration] = useState(0)
  const [currentTime, setCurrentTime] = useState(() => {
    if (!resumeKey) return 0
    try {
      const saved = Number(localStorage.getItem(resumeKey))
      return Number.isFinite(saved) && saved > 5 ? saved : 0
    } catch { return 0 }
  })
  const [playing, setPlaying] = useState(false)
  const [muted, setMuted] = useState(false)
  const [playbackRate, setPlaybackRate] = useState(1)
  const [qualityOptions, setQualityOptions] = useState<QualityOption[]>([])
  const [qualityIndex, setQualityIndex] = useState(-1)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [nativeControlsEnabled, setNativeControlsEnabled] = useState(false)
  const [controlsVisible, setControlsVisible] = useState(true)
  const [autoplayBlocked, setAutoplayBlocked] = useState(false)
  const navigate = useNavigate()
  const location = useLocation()
  const routeState = location.state as { returnTo?: string; enterNativeFullscreen?: boolean } | null
  const returnTo = routeState?.returnTo || '/dashboard'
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

  const attachVideoElement = useCallback((element: HTMLVideoElement | null) => {
    videoRef.current = element
    if (!element || !shouldEnterFullscreen) return

    const video = element as FullscreenVideo
    nativeFullscreenExitHandledRef.current = false
    setNativeControlsEnabled(true)
    video.controls = true

    const releaseLaunchSurface = () => setFullscreenLaunchPending(false)
    const requestFallbackTimer = () => {
      if (webkitFullscreenFallbackTimerRef.current !== null) {
        window.clearTimeout(webkitFullscreenFallbackTimerRef.current)
      }
      webkitFullscreenFallbackTimerRef.current = window.setTimeout(() => {
        if (!nativeFullscreenEnteredRef.current) releaseLaunchSurface()
      }, 2200)
    }

    try {
      if (typeof video.requestFullscreen === 'function') {
        void video.requestFullscreen().then(() => {
          nativeFullscreenEnteredRef.current = true
          nativeFullscreenExitHandledRef.current = false
          setIsFullscreen(true)
          releaseLaunchSurface()
        }).catch(() => {
          nativeFullscreenEnteredRef.current = false
          releaseLaunchSurface()
        })
      } else if (typeof video.webkitEnterFullscreen === 'function') {
        requestFallbackTimer()
        video.webkitEnterFullscreen()
      } else {
        releaseLaunchSurface()
      }
    } catch {
      releaseLaunchSurface()
    }
  }, [shouldEnterFullscreen])

  const clearControlsTimer = useCallback(() => {
    if (controlsTimerRef.current !== null) {
      window.clearTimeout(controlsTimerRef.current)
      controlsTimerRef.current = null
    }
  }, [])

  const scheduleControlsHide = useCallback(() => {
    clearControlsTimer()
    if (!playing || loading || error) return
    controlsTimerRef.current = window.setTimeout(() => {
      setControlsVisible(false)
      controlsTimerRef.current = null
    }, 5000)
  }, [clearControlsTimer, error, loading, playing])

  const revealControls = useCallback(() => {
    setControlsVisible(true)
    scheduleControlsHide()
  }, [scheduleControlsHide])

  const seekTo = useCallback((time: number) => {
    const video = videoRef.current
    if (!video || !Number.isFinite(video.duration)) return
    const next = Math.max(0, Math.min(video.duration, time))
    video.currentTime = next
    setCurrentTime(next)
    revealControls()
  }, [revealControls])

  const togglePlay = useCallback(() => {
    const video = videoRef.current
    if (!video) return
    if (video.paused) {
      void video.play()
        .then(() => setAutoplayBlocked(false))
        .catch(() => setAutoplayBlocked(true))
    } else {
      video.pause()
    }
    revealControls()
  }, [revealControls])

  useEffect(() => {
    if (!recordingId) return

    let active = true
    let hls: Hls | null = null
    let playlistUrl: string | null = null
    const video = videoRef.current

    async function loadRecording() {
      if (!video) return
      setLoading(true)
      setError(null)
      setAutoplayBlocked(false)
      setQualityOptions([])
      setQualityIndex(-1)

      try {
        const client = requireSupabase()
        const { data: refreshed, error: refreshError } = await client.auth.refreshSession()
        const accessToken = refreshed.session?.access_token
        const supabaseUrl = import.meta.env.VITE_SUPABASE_URL?.trim()
        const publishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim()
        if (refreshError || !accessToken) throw new Error('Your login session has expired. Sign in again.')
        if (!supabaseUrl || !publishableKey) throw new Error('Playback configuration is missing.')

        const response = await fetch(
          `${supabaseUrl}/functions/v1/lecture-recording-playback?recordingId=${encodeURIComponent(recordingId)}`,
          {
            method: 'GET',
            headers: { apikey: publishableKey, Authorization: `Bearer ${accessToken}` },
            cache: 'no-store',
          },
        )

        if (!response.ok) {
          const payload = await response.json().catch(() => null) as { error?: string } | null
          throw new Error(payload?.error || `The recording could not be loaded (HTTP ${response.status}).`)
        }

        const responseType = response.headers.get('content-type') || ''
        if (responseType.includes('application/json')) {
          const payload = await response.json() as { format?: string; playbackUrl?: string; error?: string }
          if (payload.format !== 'mp4' || !payload.playbackUrl) {
            throw new Error(payload.error || 'The saved MP4 playback URL was not returned.')
          }
          if (!active) return
          video.src = payload.playbackUrl
          video.load()
          return
        }

        const manifest = await response.text()
        if (!manifest.startsWith('#EXTM3U')) throw new Error('The recording playlist is invalid.')
        if (!active) return

        playlistUrl = URL.createObjectURL(new Blob([manifest], { type: 'application/vnd.apple.mpegurl' }))

        if (Hls.isSupported()) {
          hls = new Hls({ enableWorker: true, lowLatencyMode: false, backBufferLength: 90 })
          hlsRef.current = hls
          hls.on(Hls.Events.ERROR, (_event, data) => {
            if (!active || !data.fatal) return
            setError(data.type === Hls.ErrorTypes.NETWORK_ERROR
              ? 'The recording stream could not be reached. Reload the page to refresh its private playback links.'
              : 'The recording could not be decoded by this browser.')
            setLoading(false)
          })
          hls.on(Hls.Events.MANIFEST_PARSED, () => {
            if (!active || !hls) return
            setQualityOptions(hls.levels.map((level, index) => ({ index, label: getQualityLabel(level) })))
            setLoading(false)
          })
          hls.loadSource(playlistUrl)
          hls.attachMedia(video)
        } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
          video.src = playlistUrl
          video.load()
        } else {
          throw new Error('This browser does not support HLS video playback.')
        }
      } catch (cause) {
        if (active) {
          setError(cause instanceof Error ? cause.message : 'The recording could not be loaded.')
          setLoading(false)
        }
      }
    }

    void loadRecording()
    return () => {
      active = false
      hls?.destroy()
      hlsRef.current = null
      if (video) {
        video.pause()
        video.removeAttribute('src')
        video.load()
      }
      if (playlistUrl) URL.revokeObjectURL(playlistUrl)
    }
  }, [recordingId])

  useEffect(() => {
    const video = videoRef.current
    if (!video) return

    const onTime = () => {
      setCurrentTime(video.currentTime)
      if (resumeKey && video.duration && video.currentTime > 5 && video.currentTime < video.duration - 5) {
        try { localStorage.setItem(resumeKey, String(video.currentTime)) } catch { /* Storage may be unavailable. */ }
      }
    }
    const onDuration = () => setDuration(Number.isFinite(video.duration) ? video.duration : 0)
    const onLoadedMetadata = () => {
      onDuration()
      setLoading(false)
      if (resumeKey) {
        try {
          const saved = Number(localStorage.getItem(resumeKey))
          if (Number.isFinite(saved) && saved > 5 && Number.isFinite(video.duration) && saved < video.duration - 5) {
            video.currentTime = saved
            setCurrentTime(saved)
          }
        } catch {
          // Continue from the beginning when local storage is unavailable.
        }
      }
      void video.play()
        .then(() => setAutoplayBlocked(false))
        .catch(() => setAutoplayBlocked(true))
    }
    const onPlay = () => {
      playbackStartedRef.current = true
      setPlaying(true)
      setControlsVisible(true)
      setAutoplayBlocked(false)
    }
    const onPause = () => {
      setPlaying(false)
      setControlsVisible(true)
    }
    const onVolumeChange = () => setMuted(video.muted)
    const onEnded = () => {
      setPlaying(false)
      setControlsVisible(true)
      setAutoplayBlocked(false)
      if (resumeKey) {
        try { localStorage.removeItem(resumeKey) } catch { /* Storage may be unavailable. */ }
      }
    }

    video.addEventListener('timeupdate', onTime)
    video.addEventListener('durationchange', onDuration)
    video.addEventListener('loadedmetadata', onLoadedMetadata)
    video.addEventListener('play', onPlay)
    video.addEventListener('pause', onPause)
    video.addEventListener('volumechange', onVolumeChange)
    video.addEventListener('ended', onEnded)
    return () => {
      video.removeEventListener('timeupdate', onTime)
      video.removeEventListener('durationchange', onDuration)
      video.removeEventListener('loadedmetadata', onLoadedMetadata)
      video.removeEventListener('play', onPlay)
      video.removeEventListener('pause', onPause)
      video.removeEventListener('volumechange', onVolumeChange)
      video.removeEventListener('ended', onEnded)
    }
  }, [resumeKey])

  useEffect(() => {
    if (!playing || loading || error) {
      clearControlsTimer()
      return
    }
    scheduleControlsHide()
    return clearControlsTimer
  }, [clearControlsTimer, error, loading, playing, scheduleControlsHide])

  useEffect(() => {
    const onFullscreen = () => {
      const video = videoRef.current as FullscreenVideo | null
      const active = getFullscreenElement() === videoRef.current || Boolean(video?.webkitDisplayingFullscreen)
      if (active) {
        nativeFullscreenEnteredRef.current = true
        nativeFullscreenExitHandledRef.current = false
        setIsFullscreen(true)
        setFullscreenLaunchPending(false)
        setControlsVisible(true)
        if (webkitFullscreenFallbackTimerRef.current !== null) {
          window.clearTimeout(webkitFullscreenFallbackTimerRef.current)
          webkitFullscreenFallbackTimerRef.current = null
        }
        return
      }
      setIsFullscreen(false)
      if (nativeFullscreenEnteredRef.current && !nativeFullscreenExitHandledRef.current) {
        nativeFullscreenEnteredRef.current = false
        nativeFullscreenExitHandledRef.current = true
        if (playbackStartedRef.current) navigateBackToCourse()
        else setFullscreenLaunchPending(false)
      }
    }
    const onWebkitBeginFullscreen = () => {
      nativeFullscreenEnteredRef.current = true
      nativeFullscreenExitHandledRef.current = false
      setIsFullscreen(true)
      setFullscreenLaunchPending(false)
      if (webkitFullscreenFallbackTimerRef.current !== null) {
        window.clearTimeout(webkitFullscreenFallbackTimerRef.current)
        webkitFullscreenFallbackTimerRef.current = null
      }
    }
    const onWebkitEndFullscreen = () => {
      if (!nativeFullscreenEnteredRef.current || nativeFullscreenExitHandledRef.current) return
      nativeFullscreenEnteredRef.current = false
      nativeFullscreenExitHandledRef.current = true
      setIsFullscreen(false)
      if (playbackStartedRef.current) navigateBackToCourse()
      else setFullscreenLaunchPending(false)
    }

    const video = videoRef.current as FullscreenVideo | null
    document.addEventListener('fullscreenchange', onFullscreen)
    document.addEventListener('webkitfullscreenchange', onFullscreen)
    video?.addEventListener('webkitbeginfullscreen', onWebkitBeginFullscreen as EventListener)
    video?.addEventListener('webkitendfullscreen', onWebkitEndFullscreen as EventListener)
    onFullscreen()

    return () => {
      document.removeEventListener('fullscreenchange', onFullscreen)
      document.removeEventListener('webkitfullscreenchange', onFullscreen)
      if (webkitFullscreenFallbackTimerRef.current !== null) {
        window.clearTimeout(webkitFullscreenFallbackTimerRef.current)
        webkitFullscreenFallbackTimerRef.current = null
      }
      video?.removeEventListener('webkitbeginfullscreen', onWebkitBeginFullscreen as EventListener)
      video?.removeEventListener('webkitendfullscreen', onWebkitEndFullscreen as EventListener)
    }
  }, [navigateBackToCourse])

  useEffect(() => () => clearControlsTimer(), [clearControlsTimer])

  const changeQuality = (value: string) => {
    const next = Number(value)
    setQualityIndex(next)
    if (hlsRef.current) hlsRef.current.currentLevel = next
    revealControls()
  }

  const changeSpeed = (value: string) => {
    const next = Number(value)
    setPlaybackRate(next)
    if (videoRef.current) videoRef.current.playbackRate = next
    revealControls()
  }

  const requestNativeFullscreen = useCallback(() => {
    const video = videoRef.current as FullscreenVideo | null
    if (!video) return
    try {
      video.controls = true
      setNativeControlsEnabled(true)
      if (typeof video.requestFullscreen === 'function') {
        void video.requestFullscreen().then(() => {
          nativeFullscreenEnteredRef.current = true
          nativeFullscreenExitHandledRef.current = false
          setIsFullscreen(true)
        }).catch(() => {
          video.controls = false
          setNativeControlsEnabled(false)
        })
      } else if (typeof video.webkitEnterFullscreen === 'function') {
        video.webkitEnterFullscreen()
        nativeFullscreenEnteredRef.current = true
        setIsFullscreen(true)
      }
    } catch {
      video.controls = false
      setNativeControlsEnabled(false)
      // Native video fullscreen is optional; playback remains available inline.
    }
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return
      const target = event.target
      if (target instanceof HTMLElement) {
        if (target.isContentEditable || ['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(target.tagName)) return
      }

      const key = event.key.toLowerCase()
      const video = videoRef.current
      let handled = true

      switch (key) {
        case ' ':
        case 'k':
          event.preventDefault()
          togglePlay()
          break
        case 'arrowleft':
          event.preventDefault()
          seekTo((video?.currentTime ?? currentTime) - 5)
          break
        case 'j':
          event.preventDefault()
          seekTo((video?.currentTime ?? currentTime) - 10)
          break
        case 'arrowright':
          event.preventDefault()
          seekTo((video?.currentTime ?? currentTime) + 5)
          break
        case 'l':
          event.preventDefault()
          seekTo((video?.currentTime ?? currentTime) + 10)
          break
        case 'arrowup':
          if (video) {
            event.preventDefault()
            video.volume = Math.min(1, video.volume + 0.05)
          } else handled = false
          break
        case 'arrowdown':
          if (video) {
            event.preventDefault()
            video.volume = Math.max(0, video.volume - 0.05)
          } else handled = false
          break
        case 'm':
          if (video) {
            event.preventDefault()
            video.muted = !video.muted
          } else handled = false
          break
        case 'f':
          event.preventDefault()
          if (document.fullscreenElement) {
            void document.exitFullscreen().catch(() => undefined)
          } else {
            requestNativeFullscreen()
          }
          break
        default:
          handled = false
      }

      if (handled) {
        event.stopPropagation()
        revealControls()
      }
    }

    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [currentTime, requestNativeFullscreen, revealControls, seekTo, togglePlay])

  const qualityValue = qualityOptions.some((option) => option.index === qualityIndex) ? String(qualityIndex) : '-1'
  const hasAdaptiveQuality = qualityOptions.length > 0

  return (
    <section className={`live-classroom-page recording-page recording-player-page${fullscreenLaunchPending ? ' is-launching-native-fullscreen' : ''}`}>
      <div className="live-classroom-ambient" aria-hidden="true" />
      <div className="container live-classroom-shell recording-player-shell">
        <header className="recording-player-page-header">
          <button type="button" className="back-link recording-player-back" onClick={navigateBackToCourse}>← Back to course</button>
          <div className="live-classroom-heading">
            <div className="live-classroom-heading-copy">
              <span className="eyebrow">Statistics Lover · Saved class</span>
              <h1>Class recording</h1>
              <p>Continue learning at your own pace. Your playback position is saved on this device.</p>
            </div>
            <div className="live-classroom-heading-mark" aria-hidden="true"><span>SL</span><i /></div>
          </div>
        </header>

        <section
          className={`live-classroom-call recording-player-card${controlsVisible ? '' : ' is-controls-hidden'}`}
          onPointerMove={revealControls}
          onPointerDown={revealControls}
          onTouchStart={revealControls}
          onPointerLeave={() => playing && scheduleControlsHide()}
          onFocusCapture={revealControls}
        >
          <div className="recording-player-stage" onClick={revealControls}>
            <video
              ref={attachVideoElement}
              playsInline
              preload="metadata"
              className="recording-player-video"
              controls={nativeControlsEnabled}
              controlsList="nodownload"
              onDoubleClick={requestNativeFullscreen}
            />
            {loading && <div className="recording-player-loading"><span className="recording-player-spinner" />Loading your recording…</div>}
            {error && <div className="recording-player-error" role="alert">{error}</div>}
            {autoplayBlocked && !playing && !loading && !error && (
              <button type="button" className="recording-player-autoplay" onClick={togglePlay}>
                <span aria-hidden="true">▶</span>
                <strong>Tap to start playback</strong>
              </button>
            )}

            <div className="recording-player-control-overlay" aria-hidden={!controlsVisible}>
              <div className="recording-player-control-scrim">
                <div className="recording-player-topline">
                  <span className="recording-player-live-label"><i /> CLASS RECORDING</span>
                  <span className="recording-player-top-hint">{isFullscreen ? 'Press Esc to exit' : 'Controls hide after 5 seconds'}</span>
                </div>

                <div className="recording-player-timeline">
                  <input
                    aria-label="Recording timeline"
                    type="range"
                    min={0}
                    max={Math.max(duration, 0)}
                    step="0.1"
                    value={Math.min(currentTime, duration || 0)}
                    disabled={!duration || loading}
                    onChange={(event) => seekTo(Number(event.target.value))}
                  />
                  <div className="recording-player-time"><span>{formatPlaybackTime(currentTime)}</span><span>{formatPlaybackTime(duration)}</span></div>
                </div>

                <div className="recording-player-toolbar">
                  <div className="recording-player-transport">
                    <button type="button" onClick={() => seekTo(currentTime - 10)} disabled={!duration} aria-label="Back 10 seconds" title="Back 10 seconds">−10</button>
                    <button type="button" className="recording-player-play" onClick={togglePlay} disabled={loading || Boolean(error)} aria-label={playing ? 'Pause' : 'Play'}>
                      {playing ? 'Ⅱ' : '▶'}
                      <span>{playing ? 'Pause' : 'Play'}</span>
                    </button>
                    <button type="button" onClick={() => seekTo(currentTime + 10)} disabled={!duration} aria-label="Forward 10 seconds" title="Forward 10 seconds">+10</button>
                    <button type="button" onClick={() => {
                      if (videoRef.current) videoRef.current.muted = !videoRef.current.muted
                    }} aria-label={muted ? 'Unmute' : 'Mute'} title={muted ? 'Unmute' : 'Mute'}>
                      {muted ? 'Unmute' : 'Mute'}
                    </button>
                  </div>

                  <div className="recording-player-options">
                    <label>Speed
                      <select value={playbackRate} onChange={(event) => changeSpeed(event.target.value)} aria-label="Playback speed">
                        {[0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map((speed) => <option key={speed} value={speed}>{speed}×</option>)}
                      </select>
                    </label>
                    <label>Quality
                      <select value={qualityValue} onChange={(event) => changeQuality(event.target.value)} disabled={!hasAdaptiveQuality} aria-label="Playback quality">
                        <option value="-1">{hasAdaptiveQuality ? 'Auto' : 'Original · 1080p'}</option>
                        {qualityOptions.map((option) => <option key={option.index} value={option.index}>{option.label}</option>)}
                      </select>
                    </label>
                  </div>
                </div>
                <div className="recording-player-keyboard-hint">Space play/pause · ←/→ 5 sec · J/L 10 sec · M mute · F native fullscreen</div>
              </div>
            </div>
          </div>
          {loading && <p className="recording-player-status" role="status">Preparing your private recording…</p>}
          {(!hasAdaptiveQuality && !loading && !error) && <p className="recording-player-status">Original recording · 1080p maximum · single rendition</p>}
          {error && <p className="recording-player-status recording-player-status-error" role="alert">{error}</p>}
        </section>
      </div>
    </section>
  )
}
