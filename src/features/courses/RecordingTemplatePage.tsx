import { useEffect, useRef, useState } from 'react'
import {
  RemoteTrackPublication,
  RemoteTrack,
  Participant,
  Room,
  RoomEvent,
  Track,
  VideoQuality,
  type RemoteParticipant,
} from 'livekit-client'
import '../../styles/recording-template.css'

type RecordingTrack = {
  identity: string
  source: Track.Source
  track: RemoteTrack
}

type RecordingParticipantMetadata = {
  recordingRole?: unknown
  microphoneAllowed?: unknown
}

function getParticipantMetadata(participant: Participant): RecordingParticipantMetadata {
  try {
    return JSON.parse(participant.metadata || '{}') as RecordingParticipantMetadata
  } catch {
    return {}
  }
}

function isTeacher(participant: Participant) {
  return getParticipantMetadata(participant).recordingRole === 'teacher'
}

function hasApprovedStudentMicrophone(participant: Participant) {
  const metadata = getParticipantMetadata(participant)
  return metadata.recordingRole === 'student' && metadata.microphoneAllowed === true
}

function getPresenter(room: Room): RemoteParticipant | null {
  const teachers = [...room.remoteParticipants.values()].filter(isTeacher)
  return teachers.find((participant) => Boolean(
    participant.getTrackPublication(Track.Source.ScreenShare),
  )) ?? teachers.find((participant) => Boolean(
    participant.getTrackPublication(Track.Source.Camera)
      || participant.getTrackPublication(Track.Source.Microphone),
  )) ?? teachers[0] ?? null
}

function isRecordableSource(source: Track.Source) {
  return source === Track.Source.Camera
    || source === Track.Source.Microphone
    || source === Track.Source.ScreenShare
}

function RecordingVideo({ track, className }: { track: RemoteTrack; className: string }) {
  const videoRef = useRef<HTMLVideoElement | null>(null)

  useEffect(() => {
    const element = videoRef.current
    if (!element) return
    track.attach(element)
    return () => { track.detach(element) }
  }, [track])

  return <video ref={videoRef} className={className} autoPlay playsInline muted />
}

function RecordingAudio({ track }: { track: RemoteTrack }) {
  const audioRef = useRef<HTMLAudioElement | null>(null)

  useEffect(() => {
    const element = audioRef.current
    if (!element) return
    track.attach(element)
    return () => { track.detach(element) }
  }, [track])

  return <audio ref={audioRef} autoPlay />
}

export function RecordingTemplatePage() {
  const [presenterIdentity, setPresenterIdentity] = useState<string | null>(null)
  const [tracks, setTracks] = useState<RecordingTrack[]>([])
  const [error, setError] = useState<string | null>(() => {
    const params = new URLSearchParams(window.location.search)
    return params.get('url') && params.get('token') ? null : 'Recording connection details are missing.'
  })

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const serverUrl = params.get('url')
    const token = params.get('token')
    if (!serverUrl || !token) return

    // Recording is a full-frame consumer, not a thumbnail. Disable adaptive
    // element sizing and explicitly request the highest screen-share simulcast
    // layer so a small hidden/initial layout cannot pin the recorder to a low layer.
    const room = new Room({ adaptiveStream: false, dynacast: false })
    let active = true
    let recordingSignalled = false
    let startSignalScheduled = false
    const highQualityRequestedTrackSids = new Set<string>()
    const screenShareDiagnosticsIntervals = new Map<string, number>()

    const logReceivedScreenShareQuality = async (
      track: RemoteTrack,
      participantIdentity: string,
      reason: string,
    ) => {
      try {
        const report = await track.getRTCStatsReport()
        const inbound = report
          ? [...report.values()]
            .filter((stat) => stat.type === 'inbound-rtp')
            .map((stat) => stat as unknown as Record<string, unknown>)
            .filter((stat) => stat.kind === 'video' || stat.mediaType === 'video' || 'frameWidth' in stat)
            .map((stat) => ({
              width: stat.frameWidth ?? null,
              height: stat.frameHeight ?? null,
              framesPerSecond: stat.framesPerSecond ?? null,
              framesDecoded: stat.framesDecoded ?? null,
              framesDropped: stat.framesDropped ?? null,
              packetsLost: stat.packetsLost ?? null,
              jitter: stat.jitter ?? null,
              bytesReceived: stat.bytesReceived ?? null,
            }))
          : []

        console.info('RECORDING_TEMPLATE_SCREEN_QUALITY', {
          reason,
          participantIdentity,
          trackSid: track.sid ?? null,
          currentBitrate: track.currentBitrate ?? null,
          inbound,
        })
      } catch (cause) {
        console.debug('RECORDING_TEMPLATE_SCREEN_STATS_UNAVAILABLE', {
          reason,
          participantIdentity,
          message: cause instanceof Error ? cause.message : 'Receiver stats unavailable',
        })
      }
    }

    const startScreenShareDiagnostics = (track: RemoteTrack, participantIdentity: string) => {
      const key = track.sid || participantIdentity
      const existing = screenShareDiagnosticsIntervals.get(key)
      if (existing !== undefined) window.clearInterval(existing)
      void logReceivedScreenShareQuality(track, participantIdentity, 'subscribed')
      const interval = window.setInterval(() => {
        if (!active) return
        void logReceivedScreenShareQuality(track, participantIdentity, 'periodic')
      }, 15_000)
      screenShareDiagnosticsIntervals.set(key, interval)
    }

    const stopScreenShareDiagnostics = (track: RemoteTrack) => {
      const key = track.sid
      if (!key) return
      const interval = screenShareDiagnosticsIntervals.get(key)
      if (interval !== undefined) window.clearInterval(interval)
      screenShareDiagnosticsIntervals.delete(key)
    }

    const signalRecordingReady = (reason: string) => {
      if (recordingSignalled || startSignalScheduled || !active || room.state !== 'connected') return
      startSignalScheduled = true
      // Let React commit the connected-room view before telling LiveKit to capture it.
      window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
        if (!active || room.state !== 'connected' || recordingSignalled) return
        recordingSignalled = true
        console.info('RECORDING_TEMPLATE_READY', {
          reason,
          presenterConnected: getPresenter(room) !== null,
          remoteParticipantCount: room.remoteParticipants.size,
        })
        console.log('START_RECORDING')
      }))
    }

    const removeParticipantTracks = (identity: string) => {
      setTracks((current) => current.filter((item) => item.identity !== identity))
    }

    const reconcileSubscriptions = () => {
      if (!active) return
      const presenter = getPresenter(room)
      const nextIdentity = presenter?.identity ?? null
      setPresenterIdentity(nextIdentity)

      for (const participant of room.remoteParticipants.values()) {
        const teacherTrack = participant.identity === nextIdentity
          && isTeacher(participant)
        const approvedStudentAudio = hasApprovedStudentMicrophone(participant)
        for (const publication of participant.trackPublications.values()) {
          if (!(publication instanceof RemoteTrackPublication)) continue
          const shouldSubscribe = teacherTrack
            ? isRecordableSource(publication.source)
            : approvedStudentAudio && publication.source === Track.Source.Microphone
          if (teacherTrack && publication.source === Track.Source.ScreenShare) {
            // Ask for the original/highest simulcast layer before subscribing.
            // The receiver may still fall back when network bandwidth requires it.
            if (!highQualityRequestedTrackSids.has(publication.trackSid)) {
              publication.setVideoQuality(VideoQuality.HIGH)
              publication.setVideoFPS(30)
              highQualityRequestedTrackSids.add(publication.trackSid)
            }
          }
          publication.setSubscribed(shouldSubscribe)
        }
      }
    }

    room.on(RoomEvent.ParticipantConnected, reconcileSubscriptions)
    room.on(RoomEvent.ParticipantDisconnected, (participant) => {
      removeParticipantTracks(participant.identity)
      reconcileSubscriptions()
    })
    room.on(RoomEvent.TrackPublished, reconcileSubscriptions)
    room.on(RoomEvent.ParticipantMetadataChanged, reconcileSubscriptions)
    room.on(RoomEvent.TrackUnpublished, (publication, participant) => {
      if (isTeacher(participant) && publication.source === Track.Source.ScreenShare) {
        const intervalKey = [...screenShareDiagnosticsIntervals.keys()].find((key) =>
          key === publication.trackSid
        )
        if (intervalKey) {
          const interval = screenShareDiagnosticsIntervals.get(intervalKey)
          if (interval !== undefined) window.clearInterval(interval)
          screenShareDiagnosticsIntervals.delete(intervalKey)
        }
      }
      setTracks((current) => current.filter((item) =>
        !(item.identity === participant.identity && item.source === publication.source),
      ))
      reconcileSubscriptions()
    })
    room.on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
      if (!active) return
      const teacherTrack = isTeacher(participant)
        && getPresenter(room)?.identity === participant.identity
        && isRecordableSource(publication.source)
      const approvedStudentAudio = hasApprovedStudentMicrophone(participant)
        && publication.source === Track.Source.Microphone
      if (!teacherTrack && !approvedStudentAudio) return
      if (teacherTrack) setPresenterIdentity(participant.identity)
      if (teacherTrack && publication.source === Track.Source.ScreenShare) {
        publication.setVideoQuality(VideoQuality.HIGH)
        publication.setVideoFPS(30)
        startScreenShareDiagnostics(track, participant.identity)
      }
      setTracks((current) => [
        ...current.filter((item) => !(item.identity === participant.identity && item.source === publication.source)),
        { identity: participant.identity, source: publication.source, track },
      ])
      signalRecordingReady('recordable-track-subscribed')
    })
    room.on(RoomEvent.TrackUnsubscribed, (track, publication, participant) => {
      track.detach()
      if (isTeacher(participant) && publication.source === Track.Source.ScreenShare) {
        stopScreenShareDiagnostics(track)
      }
      setTracks((current) => current.filter((item) =>
        !(item.identity === participant.identity && item.source === publication.source),
      ))
      if (isTeacher(participant) && publication.source === Track.Source.Camera) {
        setPresenterIdentity(getPresenter(room)?.identity ?? null)
      }
    })
    room.on(RoomEvent.TrackMuted, (publication, participant) => {
      if (!isTeacher(participant) || publication.source !== Track.Source.Camera) return
      // A muted camera must remove the picture-in-picture tile immediately.
      // If screen sharing continues, the screen remains the only visible video.
      setTracks((current) => current.filter((item) =>
        !(item.identity === participant.identity && item.source === Track.Source.Camera),
      ))
    })
    room.on(RoomEvent.TrackUnmuted, (publication, participant) => {
      if (!active || !isTeacher(participant) || publication.source !== Track.Source.Camera) return
      const track = publication.track
      if (!(track instanceof RemoteTrack)) return
      setPresenterIdentity(getPresenter(room)?.identity ?? participant.identity)
      setTracks((current) => [
        ...current.filter((item) => !(item.identity === participant.identity && item.source === Track.Source.Camera)),
        { identity: participant.identity, source: Track.Source.Camera, track },
      ])
    })
    room.on(RoomEvent.Disconnected, () => {
      for (const interval of screenShareDiagnosticsIntervals.values()) window.clearInterval(interval)
      screenShareDiagnosticsIntervals.clear()
      if (active) console.log('END_RECORDING')
    })

    void room.connect(serverUrl, token, { autoSubscribe: false })
      .then(() => {
        if (!active) return
        reconcileSubscriptions()
        // The connected waiting/presenter layout is now rendered. Only send START_RECORDING
        // after the room is connected and the browser has committed that view.
        signalRecordingReady('room-connected')
      })
      .catch((cause: unknown) => {
        const message = cause instanceof Error ? cause.message : 'The recording layout could not connect to the classroom.'
        console.error('RECORDING_TEMPLATE_CONNECT_ERROR', message)
        if (active) setError(message)
      })

    return () => {
      active = false
      for (const interval of screenShareDiagnosticsIntervals.values()) window.clearInterval(interval)
      screenShareDiagnosticsIntervals.clear()
      room.removeAllListeners()
      void room.disconnect()
    }
  }, [])

  const presenterTracks = tracks.filter((item) => item.identity === presenterIdentity)
  const screenShare = presenterTracks.find((item) => item.source === Track.Source.ScreenShare)?.track
  const camera = presenterTracks.find((item) => item.source === Track.Source.Camera)?.track
  const microphone = presenterTracks.find((item) => item.source === Track.Source.Microphone)?.track
  const approvedStudentMicrophones = tracks.filter((item) =>
    item.source === Track.Source.Microphone && item.identity !== presenterIdentity,
  )

  return (
    <main className="recording-template-stage" aria-label="Teacher lecture recording">
      {error ? (
        <div className="recording-template-error">{error}</div>
      ) : (
        <>
          {screenShare ? (
            <RecordingVideo track={screenShare} className="recording-template-screen" />
          ) : camera ? (
            <RecordingVideo track={camera} className="recording-template-teacher-solo" />
          ) : (
            <div className="recording-template-waiting">Waiting for the teacher…</div>
          )}
          {screenShare && camera && (
            <RecordingVideo track={camera} className="recording-template-teacher-inset" />
          )}
          {microphone && <RecordingAudio track={microphone} />}
          {approvedStudentMicrophones.map((item) => (
            <RecordingAudio key={item.identity} track={item.track} />
          ))}
        </>
      )}
    </main>
  )
}
