import Hls, { type Level } from 'hls.js'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import { BackLink } from '../../components/ui/BackLink'
import { requireSupabase } from '../../services/supabase/client'
import '../../styles/live-classroom.css'

type QualityOption = { index: number; label: string }

type FullscreenTarget = HTMLElement & {
  webkitRequestFullscreen?: () => Promise<void> | void
}

type FullscreenDocument = Document & {
  webkitFullscreenElement?: Element | null
  webkitExitFullscreen?: () => Promise<void> | void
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
  const playerCardRef = useRef<HTMLElement | null>(null)
  const hlsRef = useRef<Hls | null>(null)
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
  const [playbackRate, setPlaybackRate] = useState(1)
  const [qualityOptions, setQualityOptions] = useState<QualityOption[]>([])
  const [qualityIndex, setQualityIndex] = useState(-1)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [autoplayBlocked, setAutoplayBlocked] = useState(false)

  const seekTo = useCallback((time: number) => {
    const video = videoRef.current
    if (!video || !Number.isFinite(video.duration)) return
    const next = Math.max(0, Math.min(video.duration, time))
    video.currentTime = next
    setCurrentTime(next)
  }, [])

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
  }, [])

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
          video.addEventListener('error', () => {
            if (active) {
              setError('The temporary class video could not be streamed. Refresh to request a new private playback link.')
              setLoading(false)
            }
          }, { once: true })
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
          video.addEventListener('error', () => {
            if (active) {
              setError('This browser could not play the saved recording.')
              setLoading(false)
            }
          }, { once: true })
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

      // Continue from the last saved position automatically when there is one.
      if (resumeKey) {
        try {
          const saved = Number(localStorage.getItem(resumeKey))
          if (Number.isFinite(saved) && saved > 5 && Number.isFinite(video.duration) && saved < video.duration - 5) {
            video.currentTime = saved
            setCurrentTime(saved)
          }
        } catch {
          // Playback still starts from the beginning when local storage is unavailable.
        }
      }

      // Browsers may block audible autoplay. When that happens, the player shows
      // an explicit one-tap Play action rather than leaving a silent black screen.
      void video.play()
        .then(() => setAutoplayBlocked(false))
        .catch(() => setAutoplayBlocked(true))
    }
    const onPlay = () => {
      setPlaying(true)
      setAutoplayBlocked(false)
    }
    const onPause = () => setPlaying(false)
    const onEnded = () => {
      setPlaying(false)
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
    video.addEventListener('ended', onEnded)
    return () => {
      video.removeEventListener('timeupdate', onTime)
      video.removeEventListener('durationchange', onDuration)
      video.removeEventListener('loadedmetadata', onLoadedMetadata)
      video.removeEventListener('play', onPlay)
      video.removeEventListener('pause', onPause)
      video.removeEventListener('ended', onEnded)
    }
  }, [resumeKey])


  const changeQuality = (value: string) => {
    const next = Number(value)
    setQualityIndex(next)
    if (hlsRef.current) hlsRef.current.currentLevel = next
  }

  const changeSpeed = (value: string) => {
    const next = Number(value)
    setPlaybackRate(next)
    if (videoRef.current) videoRef.current.playbackRate = next
  }

  const toggleFullscreen = useCallback(async () => {
    const target = playerCardRef.current as FullscreenTarget | null
    if (!target) return

    const fullscreenDocument = document as FullscreenDocument
    const currentFullscreen = getFullscreenElement()

    try {
      if (currentFullscreen === target) {
        if (typeof document.exitFullscreen === 'function') {
          await document.exitFullscreen()
        } else {
          await fullscreenDocument.webkitExitFullscreen?.()
        }
        return
      }

      if (typeof target.requestFullscreen === 'function') {
        await target.requestFullscreen({ navigationUI: 'hide' } as FullscreenOptions)
      } else {
        await target.webkitRequestFullscreen?.()
      }
    } catch {
      setError('Full-screen mode is not available in this browser.')
    }
  }, [])


  useEffect(() => {
    const onFullscreen = () => setIsFullscreen(getFullscreenElement() === playerCardRef.current)
    document.addEventListener('fullscreenchange', onFullscreen)
    document.addEventListener('webkitfullscreenchange', onFullscreen)
    return () => {
      document.removeEventListener('fullscreenchange', onFullscreen)
      document.removeEventListener('webkitfullscreenchange', onFullscreen)
    }
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return
      const target = event.target
      if (target instanceof HTMLElement) {
        const tag = target.tagName
        if (target.isContentEditable || ['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(tag)) return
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
          void toggleFullscreen()
          break
        default:
          handled = false
      }

      if (handled) event.stopPropagation()
    }

    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [currentTime, seekTo, togglePlay, toggleFullscreen])

  const qualityValue = qualityOptions.some((option) => option.index === qualityIndex) ? String(qualityIndex) : '-1'
  const hasAdaptiveQuality = qualityOptions.length > 0

  return (
    <section className="live-classroom-page recording-page">
      <div className="live-classroom-ambient" aria-hidden="true" />
      <div className="container live-classroom-shell">
        <BackLink to="/dashboard">Back to dashboard</BackLink>
        <header className="live-classroom-heading">
          <div className="live-classroom-heading-copy">
            <span className="eyebrow">Statistics Lover · Saved class</span>
            <h1>Class recording</h1>
            <p>Continue learning at your own pace. Your playback position is saved on this device.</p>
          </div>
          <div className="live-classroom-heading-mark" aria-hidden="true"><span>SL</span><i /></div>
        </header>
        <section ref={playerCardRef} className="live-classroom-call recording-player-card">
          <div className="recording-player-stage">
            <video ref={videoRef} playsInline preload="metadata" className="recording-player-video" controls={false} controlsList="nodownload" />
            {loading && <div className="recording-player-loading">Loading private recording…</div>}
            {error && <div className="recording-player-error" role="alert">{error}</div>}
            {autoplayBlocked && !playing && !loading && !error && (
              <button type="button" className="recording-player-autoplay" onClick={togglePlay}>
                <span aria-hidden="true">▶</span>
                <strong>Tap to start playback</strong>
              </button>
            )}
          </div>
          <div className="recording-player-controls" aria-label="Recording playback controls">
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
            <div className="recording-player-control-row">
              <div className="recording-player-transport">
                <button type="button" onClick={() => seekTo(currentTime - 10)} disabled={!duration} aria-label="Back 10 seconds" title="Back 10 seconds">−10</button>
                <button type="button" className="recording-player-play" onClick={togglePlay} disabled={loading || Boolean(error)} aria-label={playing ? 'Pause' : 'Play'}>{playing ? 'Pause' : 'Play'}</button>
                <button type="button" onClick={() => seekTo(currentTime + 10)} disabled={!duration} aria-label="Forward 10 seconds" title="Forward 10 seconds">+10</button>
              </div>
              <div className="recording-player-options">
                <label>Speed
                  <select value={playbackRate} onChange={(event) => changeSpeed(event.target.value)}>
                    {[0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map((speed) => <option key={speed} value={speed}>{speed}×</option>)}
                  </select>
                </label>
                <label>Quality
                  <select value={qualityValue} onChange={(event) => changeQuality(event.target.value)} disabled={!hasAdaptiveQuality}>
                    <option value="-1">{hasAdaptiveQuality ? 'Auto' : 'Original · 1080p max'}</option>
                    {qualityOptions.map((option) => <option key={option.index} value={option.index}>{option.label}</option>)}
                  </select>
                </label>
                <button type="button" onClick={() => void toggleFullscreen()} title={isFullscreen ? 'Exit full screen' : 'Full screen'}>{isFullscreen ? 'Exit full screen' : 'Full screen'}</button>
              </div>
            </div>
          </div>
          <div className="recording-player-footer">
            {(!hasAdaptiveQuality) && <small>Quality: single 1080p MP4 rendition · no alternate variants.</small>}
            <small>Keyboard: Space/K play · ←/→ 5 sec · J/L 10 sec · M mute · F fullscreen</small>
          </div>
          {(!recordingId || error) && <p className="live-classroom-error" role="alert">{!recordingId ? 'A recording was not specified.' : error}</p>}
          <p className="delivery-window-note">Playback links are temporary. Reload the page if a long recording is interrupted after the private links expire.</p>
        </section>
      </div>
    </section>
  )
}
