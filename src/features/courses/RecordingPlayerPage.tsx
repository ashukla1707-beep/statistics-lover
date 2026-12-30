import Hls from 'hls.js'
import { useEffect, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import { BackLink } from '../../components/ui/BackLink'
import { requireSupabase } from '../../services/supabase/client'
import '../../styles/live-classroom.css'

export function RecordingPlayerPage() {
  const { recordingId = '' } = useParams()
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!recordingId) {
      setError('A recording was not specified.')
      setLoading(false)
      return
    }

    let active = true
    let hls: Hls | null = null
    let playlistUrl: string | null = null
    const video = videoRef.current

    async function loadRecording() {
      if (!video) return
      setLoading(true)
      setError(null)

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
            headers: {
              apikey: publishableKey,
              Authorization: `Bearer ${accessToken}`,
            },
            cache: 'no-store',
          },
        )

        if (!response.ok) {
          const payload = await response.json().catch(() => null) as { error?: string } | null
          throw new Error(payload?.error || `The recording could not be loaded (HTTP ${response.status}).`)
        }

        const manifest = await response.text()
        if (!manifest.startsWith('#EXTM3U')) throw new Error('The recording playlist is invalid.')
        if (!active) return

        playlistUrl = URL.createObjectURL(new Blob([manifest], { type: 'application/vnd.apple.mpegurl' }))

        if (Hls.isSupported()) {
          hls = new Hls({
            enableWorker: true,
            lowLatencyMode: false,
            backBufferLength: 90,
          })
          hls.on(Hls.Events.ERROR, (_event, data) => {
            if (!active || !data.fatal) return
            setError(data.type === Hls.ErrorTypes.NETWORK_ERROR
              ? 'The recording stream could not be reached. Reload the page to refresh its private playback links.'
              : 'The recording could not be decoded by this browser.')
            setLoading(false)
          })
          hls.on(Hls.Events.MANIFEST_PARSED, () => {
            if (active) setLoading(false)
          })
          hls.loadSource(playlistUrl)
          hls.attachMedia(video)
        } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
          video.src = playlistUrl
          video.addEventListener('loadedmetadata', () => { if (active) setLoading(false) }, { once: true })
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
      if (video) {
        video.pause()
        video.removeAttribute('src')
        video.load()
      }
      if (playlistUrl) URL.revokeObjectURL(playlistUrl)
    }
  }, [recordingId])

  return (
    <section className="live-classroom-page">
      <div className="container live-classroom-shell">
        <BackLink to="/dashboard">Back to dashboard</BackLink>
        <header className="live-classroom-heading">
          <span className="eyebrow">Statistics Lover · Saved class</span>
          <h1>Class recording</h1>
          <p>This private recording is available only to enrolled students after publication, or to assigned staff reviewing a draft.</p>
        </header>
        <section className="live-classroom-call recording-player-card">
          <video ref={videoRef} controls playsInline preload="metadata" className="recording-player-video" />
          {loading && <p className="live-classroom-refresh" role="status">Loading private recording…</p>}
          {error && <p className="live-classroom-error" role="alert">{error}</p>}
          <p className="delivery-window-note">Playback links are temporary. Reload the page if a long recording is interrupted after the private links expire.</p>
        </section>
      </div>
    </section>
  )
}
