import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import {
  Participant,
  Room,
  RoomEvent,
  ScreenSharePresets,
  Track,
} from 'livekit-client'
import { BackLink } from '../../components/ui/BackLink'
import { getLiveClassroomState, type LiveClassroomState } from './liveClassroomService'
import {
  allowLiveClassroomMicrophonesForAll,
  endLiveClassroomSession,
  setLiveClassroomStudentMedia,
  startLiveClassroomRecording,
  stopLiveClassroomRecording,
  muteLiveClassroomMicrophonesForAll,
  type RecordingRunState,
} from './liveClassroomRecordingService'
import '../../styles/live-classroom.css'

const MICROPHONE_CONTROL_TOPIC = 'statistics-lover-microphone-control'

function getParticipantMetadata(participant: Participant): Record<string, unknown> {
  try {
    return JSON.parse(participant.metadata || '{}') as Record<string, unknown>
  } catch {
    return {}
  }
}

function isStudentParticipant(participant: Participant) {
  return getParticipantMetadata(participant).recordingRole === 'student'
}

function isTeacherParticipant(participant: Participant) {
  return getParticipantMetadata(participant).recordingRole === 'teacher'
}

type MediaPermissionOverrides = Record<string, { cameraAllowed?: boolean; microphoneAllowed?: boolean }>

function canParticipantPublishSource(participant: Participant, source: Track.Source, overrides: MediaPermissionOverrides = {}) {
  const metadata = getParticipantMetadata(participant)
  const override = source === Track.Source.Camera
    ? overrides[participant.identity]?.cameraAllowed
    : overrides[participant.identity]?.microphoneAllowed
  if (typeof override === 'boolean') return override

  // These flags are written only by the authenticated server-side permission action.
  // Prefer them over a possibly stale remote ParticipantPermission snapshot while the
  // permission-change signal is propagating to every room participant.
  const metadataPermission = source === Track.Source.Camera
    ? metadata.cameraAllowed
    : metadata.microphoneAllowed
  if (typeof metadataPermission === 'boolean') return metadataPermission

  const permissions = participant.permissions
  if (permissions) {
    if (!permissions.canPublish) return false
    if (permissions.canPublishSources.length > 0) {
      const sourcePermissionValue = source === Track.Source.Camera
        ? 1
        : source === Track.Source.Microphone
          ? 2
          : -1
      return permissions.canPublishSources.some((allowedSource) => {
        if (typeof allowedSource === 'number') return allowedSource === sourcePermissionValue
        const normalizedSource = String(allowedSource).toLowerCase().replace(/-/g, '_')
        return normalizedSource === source
          || normalizedSource === (source === Track.Source.Camera ? 'camera' : 'microphone')
      })
    }
    return metadata.recordingRole === 'teacher'
  }

  return metadata.recordingRole === 'teacher'
}
function isCameraAllowed(participant: Participant, overrides: MediaPermissionOverrides = {}) {
  return canParticipantPublishSource(participant, Track.Source.Camera, overrides)
}

function isMicrophoneAllowed(participant: Participant, overrides: MediaPermissionOverrides = {}) {
  return canParticipantPublishSource(participant, Track.Source.Microphone, overrides)
}

function reconcileRoomSubscriptions(activeRoom: Room, overrides: MediaPermissionOverrides = {}) {
  const localParticipant = activeRoom.localParticipant
  const localIsStudent = isStudentParticipant(localParticipant)
  const localIsTeacher = isTeacherParticipant(localParticipant)
  if (!localIsStudent && !localIsTeacher) return

  for (const participant of activeRoom.remoteParticipants.values()) {
    if (localIsStudent) {
      const teacher = isTeacherParticipant(participant)
      const student = isStudentParticipant(participant)
      for (const publication of participant.trackPublications.values()) {
        let shouldSubscribe = false
        if (teacher) {
          shouldSubscribe = publication.source === Track.Source.Camera
            || publication.source === Track.Source.Microphone
            || publication.source === Track.Source.ScreenShare
        } else if (student) {
          shouldSubscribe = publication.source === Track.Source.Microphone
            && isMicrophoneAllowed(participant, overrides)
        }
        if (publication.isSubscribed !== shouldSubscribe) publication.setSubscribed(shouldSubscribe)
      }
      continue
    }

    // Teachers explicitly receive only the microphone tracks that have been approved.
    // This keeps permission changes deterministic instead of relying on auto-subscribe timing.
    if (localIsTeacher && isStudentParticipant(participant)) {
      const microphonePublication = participant.getTrackPublication(Track.Source.Microphone)
      if (!microphonePublication) continue
      const shouldSubscribe = isMicrophoneAllowed(participant, overrides)
      if (microphonePublication.isSubscribed !== shouldSubscribe) {
        microphonePublication.setSubscribed(shouldSubscribe)
      }
    }
  }
}
function formatTime(value?: string) {
  if (!value) return '—'
  return new Date(value).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
}

function getInitialRecordingDelay(startAt: number) {
  return Math.max(0, startAt - Date.now() + 1000)
}

const TEACHER_CAMERA_CAPTURE_OPTIONS = {
  resolution: { width: 1920, height: 1080 },
  frameRate: 30,
}
const STUDENT_CAMERA_CAPTURE_OPTIONS = {
  resolution: { width: 1280, height: 720 },
  frameRate: 30,
}

// Keep the full 1080p/30 primary layer for the recording compositor and
// publish a 720p/15 fallback so constrained links do not fall back to tiny
// low-resolution layers. Text clarity takes priority over frame rate.
const TEACHER_SCREEN_SHARE_PUBLISH_OPTIONS = {
  screenShareEncoding: ScreenSharePresets.h1080fps30.encoding,
  screenShareSimulcastLayers: [ScreenSharePresets.h720fps15],
  degradationPreference: 'maintain-resolution' as const,
}

function logLocalVideoDiagnostics(room: Room, source: Track.Source, reason: string) {
  const publication = room.localParticipant.getTrackPublication(source)
  const track = publication?.track
  if (!track) {
    console.info('LIVE_CLASSROOM_VIDEO_QUALITY', {
      reason,
      source,
      published: false,
      connectionQuality: room.localParticipant.connectionQuality,
    })
    return
  }

  const mediaSettings = track.mediaStreamTrack.getSettings()
  void track.getRTCStatsReport().then((report) => {
    const outbound = report
      ? [...report.values()]
        .filter((stat) => stat.type === 'outbound-rtp')
        .map((stat) => {
          const values = stat as unknown as Record<string, unknown>
          return {
            frameWidth: values.frameWidth ?? null,
            frameHeight: values.frameHeight ?? null,
            framesPerSecond: values.framesPerSecond ?? null,
            bytesSent: values.bytesSent ?? null,
            packetsLost: values.packetsLost ?? null,
            qualityLimitationReason: values.qualityLimitationReason ?? null,
          }
        })
      : []

    console.info('LIVE_CLASSROOM_VIDEO_QUALITY', {
      reason,
      source,
      connectionQuality: room.localParticipant.connectionQuality,
      capture: {
        width: mediaSettings.width ?? null,
        height: mediaSettings.height ?? null,
        frameRate: mediaSettings.frameRate ?? null,
      },
      outbound,
    })
  }).catch((cause: unknown) => {
    console.debug('LIVE_CLASSROOM_VIDEO_STATS_UNAVAILABLE', {
      source,
      reason,
      message: cause instanceof Error ? cause.message : 'Stats unavailable',
    })
  })
}

function ParticipantAudio({ participant }: { participant: Participant }) {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const audio = participant.getTrackPublication(Track.Source.Microphone)?.track

  useEffect(() => {
    const element = audioRef.current
    if (!audio || !element) return
    element.autoplay = true
    element.muted = false
    element.volume = 1
    audio.attach(element)
    void element.play().catch(() => undefined)
    return () => { audio.detach(element) }
  }, [audio])

  return <audio ref={audioRef} autoPlay playsInline className="live-classroom-remote-audio" />
}

function VideoTile({
  participant,
  local,
  screenShare = false,
  onOpenImmersive,
  immersive = false,
}: {
  participant: Participant
  local: boolean
  screenShare?: boolean
  onOpenImmersive?: () => void
  immersive?: boolean
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const video = participant.getTrackPublication(screenShare ? Track.Source.ScreenShare : Track.Source.Camera)?.track

  useEffect(() => {
    const element = videoRef.current
    if (!video || !element) return
    element.autoplay = true
    element.playsInline = true
    element.muted = local || screenShare
    video.attach(element)
    void element.play().catch(() => undefined)
    return () => { video.detach(element) }
  }, [video, local, screenShare])

  return (
    <article className={`live-classroom-tile${screenShare ? ' live-classroom-tile-screen' : ''}${immersive ? ' live-classroom-tile-immersive' : ''}`}
      onDoubleClick={screenShare && onOpenImmersive ? onOpenImmersive : undefined}
    >
      <div className="live-classroom-video">
        {video ? (
          <video ref={videoRef} autoPlay playsInline muted={local || screenShare} />
        ) : (
          <div className="live-classroom-avatar">{(participant.name || participant.identity).slice(0, 1).toUpperCase()}</div>
        )}
      </div>
      {screenShare && onOpenImmersive && (
        <button
          className="live-classroom-screen-expand"
          type="button"
          aria-label={immersive ? 'Exit full-screen shared screen' : 'Show shared screen full screen'}
          onClick={(event) => {
            event.stopPropagation()
            onOpenImmersive()
          }}
        >
          {immersive ? 'Exit screen view' : '⛶ Expand screen'}
        </button>
      )}
      <div className="live-classroom-participant-name">
        {screenShare ? 'Screen shared by ' : ''}{participant.name || (local ? 'You' : 'Participant')}{local ? ' · You' : ''}
      </div>
    </article>
  )
}

export function LiveClassroomPage() {
  const { batchId = '', lectureId = '' } = useParams()
  const [classState, setClassState] = useState<LiveClassroomState | null>(null)
  const [participants, setParticipants] = useState<Participant[]>([])
  const [room, setRoom] = useState<Room | null>(null)
  const [busy, setBusy] = useState(false)
  const [microphoneEnabled, setMicrophoneEnabled] = useState(true)
  const [microphoneAllowed, setMicrophoneAllowed] = useState(true)
  const [microphoneRequestPending, setMicrophoneRequestPending] = useState(false)
  const [pendingMicrophoneRequests, setPendingMicrophoneRequests] = useState<string[]>([])
  const [microphoneActionIdentity, setMicrophoneActionIdentity] = useState<string | null>(null)
  const [allMicrophonesBusy, setAllMicrophonesBusy] = useState(false)
  const [allMicrophonesAction, setAllMicrophonesAction] = useState<'allow' | 'mute' | null>(null)
  const [studentPermissionsExpanded, setStudentPermissionsExpanded] = useState(false)
  const [handRaiseNotifications, setHandRaiseNotifications] = useState<Array<{ id: string; identity: string; name: string }>>([])
  const [mediaPermissionNotice, setMediaPermissionNotice] = useState<string | null>(null)
  const [mediaPermissionOverrides, setMediaPermissionOverrides] = useState<MediaPermissionOverrides>({})
  const [cameraEnabled, setCameraEnabled] = useState(true)
  const [cameraAllowed, setCameraAllowed] = useState(true)
  const [cameraRequestPending, setCameraRequestPending] = useState(false)
  const [pendingCameraRequests, setPendingCameraRequests] = useState<string[]>([])
  const [screenShareEnabled, setScreenShareEnabled] = useState(false)
  const [featuredScreenShare, setFeaturedScreenShare] = useState<string | null>(null)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [immersiveScreenShare, setImmersiveScreenShare] = useState<string | null>(null)
  const [endingClass, setEndingClass] = useState(false)
  const [recordingStatus, setRecordingStatus] = useState<RecordingRunState | null>(null)
  const [recordingMessage, setRecordingMessage] = useState<string | null>(null)
  const [networkQuality, setNetworkQuality] = useState('unknown')
  const [error, setError] = useState<string | null>(null)
  const screenShareSupported = typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getDisplayMedia)
  const roomRef = useRef<Room | null>(null)
  const callContainerRef = useRef<HTMLElement | null>(null)
  const recordingStartTimerRef = useRef<number | null>(null)
  const videoDiagnosticsTimerRef = useRef<number | null>(null)
  const handRaiseNotificationTimersRef = useRef<Map<string, number>>(new Map())
  const pendingHandRaiseIdentitiesRef = useRef<Set<string>>(new Set())
  const handRaiseNotificationSequenceRef = useRef(0)
  const mediaPermissionOverridesRef = useRef<MediaPermissionOverrides>({})
  const screenShareSubscriptionRetriesRef = useRef<Set<string>>(new Set())

  function showHandRaiseNotification(student: Participant) {
    const identity = student.identity
    if (pendingHandRaiseIdentitiesRef.current.has(identity)) return
    pendingHandRaiseIdentitiesRef.current.add(identity)
    const sequence = ++handRaiseNotificationSequenceRef.current
    const id = identity + '-' + sequence.toString()
    const name = student.name || 'A student'
    setHandRaiseNotifications((current) => [{ id, identity, name }, ...current].slice(0, 3))
    const timer = window.setTimeout(() => {
      setHandRaiseNotifications((current) => current.filter((item) => item.id !== id))
      handRaiseNotificationTimersRef.current.delete(id)
    }, 8000)
    handRaiseNotificationTimersRef.current.set(id, timer)
  }

  function dismissHandRaiseNotification(id: string) {
    const timer = handRaiseNotificationTimersRef.current.get(id)
    if (timer !== undefined) window.clearTimeout(timer)
    handRaiseNotificationTimersRef.current.delete(id)
    setHandRaiseNotifications((current) => current.filter((item) => item.id !== id))
  }

  function clearHandRaiseNotifications() {
    for (const timer of handRaiseNotificationTimersRef.current.values()) window.clearTimeout(timer)
    handRaiseNotificationTimersRef.current.clear()
    pendingHandRaiseIdentitiesRef.current.clear()
    setHandRaiseNotifications([])
  }

  function setMediaPermissionOverride(identity: string, changes: { cameraAllowed?: boolean; microphoneAllowed?: boolean }) {
    const next = {
      ...mediaPermissionOverridesRef.current,
      [identity]: { ...mediaPermissionOverridesRef.current[identity], ...changes },
    }
    mediaPermissionOverridesRef.current = next
    setMediaPermissionOverrides(next)
  }

  const refreshState = useCallback(async () => {
    if (!lectureId) return
    try {
      const next = await getLiveClassroomState(lectureId, false)
      setClassState(next)
      // The database-backed state is authoritative. The initial StartEgress
      // response can still say "starting" after LiveKit has emitted
      // egress_started, so allow this poll to advance the visible indicator.
      if (next.recordingState) {
        setRecordingStatus(next.recordingState)
        if (next.recordingState === 'recording') {
          setRecordingMessage('● Recording · private draft')
        } else if (next.recordingState === 'processing') {
          setRecordingMessage('Recording is finalizing…')
        } else {
          setRecordingMessage('Recording is starting…')
        }
      }
      setError(next.error ?? null)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not check the classroom schedule.')
    }
  }, [lectureId])

  useEffect(() => {
    const onFullscreenChange = () => {
      setIsFullscreen(document.fullscreenElement === callContainerRef.current)
      if (!document.fullscreenElement && immersiveScreenShare) setImmersiveScreenShare(null)
    }
    document.addEventListener('fullscreenchange', onFullscreenChange)
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange)
  }, [immersiveScreenShare])

  useEffect(() => {
    if (!immersiveScreenShare) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setFeaturedScreenShare(immersiveScreenShare)
      setImmersiveScreenShare(null)
      if (document.fullscreenElement === callContainerRef.current) {
        void document.exitFullscreen().catch(() => undefined)
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [immersiveScreenShare])

  useEffect(() => {
    const initial = window.setTimeout(() => { void refreshState() }, 0)
    // During a live call, check recording state frequently so the indicator
    // changes shortly after LiveKit confirms EGRESS_ACTIVE.
    const poll = window.setInterval(() => { void refreshState() }, room ? 3_000 : 15_000)
    return () => {
      window.clearTimeout(initial)
      window.clearInterval(poll)
    }
  }, [refreshState, room])

  useEffect(() => {
    if (!classState?.endsAt || !roomRef.current) return
    const finishAtScheduledEnd = async () => {
      if (classState.canManageRecording) {
        try {
          const result = await stopLiveClassroomRecording(lectureId)
          setRecordingStatus(result.state)
          setRecordingMessage(result.message ?? 'Recording is finalizing and will be checked before publication.')
        } catch (cause) {
          setRecordingMessage(cause instanceof Error ? cause.message : 'Recording stop confirmation failed.')
        }
      }
      const activeRoom = roomRef.current
      roomRef.current = null
      if (activeRoom) await activeRoom.disconnect()
      setRoom(null)
      setError('The scheduled class has ended.')
      setClassState((current) => current ? { ...current, state: 'ended' } : current)
    }

    const remaining = Date.parse(classState.endsAt) - Date.now()
    if (remaining <= 0) {
      void finishAtScheduledEnd()
      return
    }
    const timer = window.setTimeout(() => { void finishAtScheduledEnd() }, remaining)
    return () => window.clearTimeout(timer)
  }, [classState?.endsAt, classState?.canManageRecording, lectureId, room])

  const updateParticipants = useCallback((activeRoom: Room) => {
    const allParticipants = [activeRoom.localParticipant, ...activeRoom.remoteParticipants.values()]
    setParticipants(allParticipants)
    setNetworkQuality(String(activeRoom.localParticipant.connectionQuality || 'unknown').toLowerCase())
    setScreenShareEnabled(Boolean(activeRoom.localParticipant.getTrackPublication(Track.Source.ScreenShare)))
    const activeSharers = allParticipants.filter((participant) =>
      Boolean(participant.getTrackPublication(Track.Source.ScreenShare))
    )
    setFeaturedScreenShare((current) => {
      if (current && activeSharers.some((participant) => participant.identity === current)) return current
      const teacherShare = activeSharers.find((participant) => isTeacherParticipant(participant))
      return (teacherShare ?? activeSharers[0])?.identity ?? null
    })
    setImmersiveScreenShare((current) =>
      current && activeSharers.some((participant) => participant.identity === current) ? current : null
    )
  }, [])

  async function joinClassroom() {
    if (!lectureId || busy || roomRef.current) return
    setBusy(true)
    setError(null)
    try {
      const access = await getLiveClassroomState(lectureId, true)
      setClassState(access)
      if (access.state !== 'open' || !access.serverUrl || !access.participantToken) {
        setError(access.state === 'scheduled'
          ? 'The classroom has not opened yet.'
          : access.state === 'ended'
            ? 'The scheduled class has ended.'
            : access.error || 'The classroom is not available.')
        return
      }

      const nextRoom = new Room({
        adaptiveStream: true,
        dynacast: true,
        videoCaptureDefaults: STUDENT_CAMERA_CAPTURE_OPTIONS,
        audioCaptureDefaults: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        publishDefaults: {
          videoEncoding: { maxBitrate: 4_000_000, maxFramerate: 30 },
          screenShareEncoding: ScreenSharePresets.h1080fps30.encoding,
          screenShareSimulcastLayers: [ScreenSharePresets.h720fps15],
        },
      })
      roomRef.current = nextRoom
      const refreshRoomMedia = () => {
        reconcileRoomSubscriptions(nextRoom, mediaPermissionOverridesRef.current)
        updateParticipants(nextRoom)
      }
      nextRoom.on(RoomEvent.ParticipantConnected, refreshRoomMedia)
      nextRoom.on(RoomEvent.ParticipantDisconnected, refreshRoomMedia)
      nextRoom.on(RoomEvent.TrackSubscribed, (_track, publication, participant) => {
        screenShareSubscriptionRetriesRef.current.delete(publication.trackSid)
        if (participant && isTeacherParticipant(participant)
          && publication.source === Track.Source.ScreenShare) {
          setError((current) => current === 'Reconnecting to teacher shared screen…' ? null : current)
        }
        refreshRoomMedia()
      })
      nextRoom.on(RoomEvent.TrackSubscriptionFailed, (trackSid) => {
        if (!isStudentParticipant(nextRoom.localParticipant)
          || screenShareSubscriptionRetriesRef.current.has(trackSid)) return
        const teacher = [...nextRoom.remoteParticipants.values()].find((participant) =>
          isTeacherParticipant(participant) && participant.trackPublications.has(trackSid)
        )
        const publication = teacher?.trackPublications.get(trackSid)
        if (!teacher || !publication || publication.source !== Track.Source.ScreenShare) return

        screenShareSubscriptionRetriesRef.current.add(trackSid)
        setError('Reconnecting to the teacher shared screen…')
        window.setTimeout(() => {
          if (roomRef.current !== nextRoom) return
          const currentPublication = teacher.trackPublications.get(trackSid)
          if (currentPublication && !currentPublication.isSubscribed) currentPublication.setSubscribed(true)
        }, 500)
      })
      nextRoom.on(RoomEvent.TrackUnsubscribed, refreshRoomMedia)
      nextRoom.on(RoomEvent.LocalTrackPublished, (publication) => {
        refreshRoomMedia()
        if (publication.source === Track.Source.Camera || publication.source === Track.Source.ScreenShare) {
          logLocalVideoDiagnostics(nextRoom, publication.source, 'track-published')
        }
      })
      nextRoom.on(RoomEvent.LocalTrackUnpublished, refreshRoomMedia)
      nextRoom.on(RoomEvent.TrackPublished, (publication, participant) => {
        const localParticipant = nextRoom.localParticipant
        if (isStudentParticipant(localParticipant)
          && isTeacherParticipant(participant)
          && [Track.Source.Camera, Track.Source.Microphone, Track.Source.ScreenShare].includes(publication.source)
          && !publication.isSubscribed) {
          publication.setSubscribed(true)
        }
        if (isTeacherParticipant(localParticipant)
          && isStudentParticipant(participant)
          && publication.source === Track.Source.Microphone
          && isMicrophoneAllowed(participant, mediaPermissionOverridesRef.current)
          && !publication.isSubscribed) {
          publication.setSubscribed(true)
        }
        refreshRoomMedia()
      })
      nextRoom.on(RoomEvent.TrackUnpublished, refreshRoomMedia)
      nextRoom.on(RoomEvent.TrackSubscriptionPermissionChanged, refreshRoomMedia)
      nextRoom.on(RoomEvent.Reconnected, refreshRoomMedia)
      nextRoom.on(RoomEvent.TrackMuted, refreshRoomMedia)
      nextRoom.on(RoomEvent.TrackUnmuted, refreshRoomMedia)
      nextRoom.on(RoomEvent.ParticipantMetadataChanged, (_previousMetadata, participant) => {
        setMediaPermissionOverride(participant.identity, {
          cameraAllowed: isCameraAllowed(participant),
          microphoneAllowed: isMicrophoneAllowed(participant),
        })
        reconcileRoomSubscriptions(nextRoom, mediaPermissionOverridesRef.current)
        updateParticipants(nextRoom)
        if (participant.identity === nextRoom.localParticipant.identity) {
          const micAllowed = isMicrophoneAllowed(participant)
          const camAllowed = isCameraAllowed(participant)
          setMicrophoneAllowed(micAllowed)
          setCameraAllowed(camAllowed)
          setMicrophoneRequestPending(false)
          setCameraRequestPending(false)
          const disableRevokedMedia = async () => {
            if (!micAllowed) {
              await nextRoom.localParticipant.setMicrophoneEnabled(false).catch(() => undefined)
              setMicrophoneEnabled(false)
            }
            if (!camAllowed) {
              await nextRoom.localParticipant.setCameraEnabled(false).catch(() => undefined)
              setCameraEnabled(false)
            }
          }
          void disableRevokedMedia()
        }
      })
      nextRoom.on(RoomEvent.ParticipantPermissionsChanged, (_previousPermissions, participant) => {
        const microphoneNowAllowed = isMicrophoneAllowed(participant, mediaPermissionOverridesRef.current)
        const cameraNowAllowed = isCameraAllowed(participant, mediaPermissionOverridesRef.current)
        setMediaPermissionOverride(participant.identity, {
          microphoneAllowed: microphoneNowAllowed,
          cameraAllowed: cameraNowAllowed,
        })
        if (participant.identity === nextRoom.localParticipant.identity) {
          setMicrophoneAllowed(microphoneNowAllowed)
          setCameraAllowed(cameraNowAllowed)
        }
        reconcileRoomSubscriptions(nextRoom, mediaPermissionOverridesRef.current)
        updateParticipants(nextRoom)
      })
      nextRoom.on(RoomEvent.DataReceived, (payload, sender, _kind, topic) => {
        if (!access.canManageRecording || topic !== MICROPHONE_CONTROL_TOPIC || !sender || !isStudentParticipant(sender)) return
        try {
          const message = JSON.parse(new TextDecoder().decode(payload)) as {
            type?: unknown
            microphone?: unknown
            camera?: unknown
          }
          if (message.type === 'request-microphone') {
            setPendingMicrophoneRequests((current) => current.includes(sender.identity)
              ? current
              : [...current, sender.identity])
            showHandRaiseNotification(sender)
          } else if (message.type === 'cancel-microphone-request') {
            pendingHandRaiseIdentitiesRef.current.delete(sender.identity)
            setPendingMicrophoneRequests((current) => current.filter((identity) => identity !== sender.identity))
          } else if (message.type === 'request-camera') {
            setPendingCameraRequests((current) => current.includes(sender.identity)
              ? current
              : [...current, sender.identity])
          } else if (message.type === 'request-media') {
            if (message.microphone === true) {
              setPendingMicrophoneRequests((current) => current.includes(sender.identity)
                ? current
                : [...current, sender.identity])
              showHandRaiseNotification(sender)
            }
            if (message.camera === true) {
              setPendingCameraRequests((current) => current.includes(sender.identity)
                ? current
                : [...current, sender.identity])
            }
          } else if (message.type === 'cancel-camera-request') {
            setPendingCameraRequests((current) => current.filter((identity) => identity !== sender.identity))
          }
        } catch {
          // Ignore malformed classroom control packets.
        }
      })
      nextRoom.on(RoomEvent.ConnectionQualityChanged, () => {
        updateParticipants(nextRoom)
        logLocalVideoDiagnostics(nextRoom, Track.Source.Camera, 'connection-quality-changed')
        if (nextRoom.localParticipant.getTrackPublication(Track.Source.ScreenShare)) {
          logLocalVideoDiagnostics(nextRoom, Track.Source.ScreenShare, 'connection-quality-changed')
        }
      })
      nextRoom.on(RoomEvent.Disconnected, () => {
        setRoom(null)
        roomRef.current = null
        setParticipants([])
        setNetworkQuality('unknown')
        if (recordingStartTimerRef.current !== null) window.clearTimeout(recordingStartTimerRef.current)
        recordingStartTimerRef.current = null
        if (videoDiagnosticsTimerRef.current !== null) window.clearInterval(videoDiagnosticsTimerRef.current)
        videoDiagnosticsTimerRef.current = null
        setScreenShareEnabled(false)
        setFeaturedScreenShare(null)
        setImmersiveScreenShare(null)
        screenShareSubscriptionRetriesRef.current.clear()
        clearHandRaiseNotifications()
        setStudentPermissionsExpanded(false)
      })

      await nextRoom.connect(access.serverUrl, access.participantToken)
      reconcileRoomSubscriptions(nextRoom, mediaPermissionOverridesRef.current)
      for (const participant of nextRoom.remoteParticipants.values()) {
        if (!isTeacherParticipant(participant)) continue
        for (const source of [Track.Source.Camera, Track.Source.Microphone, Track.Source.ScreenShare]) {
          const publication = participant.getTrackPublication(source)
          if (publication && !publication.isSubscribed) publication.setSubscribed(true)
        }
      }
      const localMicrophoneAllowed = access.canManageRecording === true
        || isMicrophoneAllowed(nextRoom.localParticipant)
      const localCameraAllowed = access.canManageRecording === true
        || isCameraAllowed(nextRoom.localParticipant)
      if (access.canManageRecording) {
        await nextRoom.localParticipant.setMicrophoneEnabled(true)
      }
      if (localCameraAllowed) {
        await nextRoom.localParticipant.setCameraEnabled(
          true,
          access.canManageRecording ? TEACHER_CAMERA_CAPTURE_OPTIONS : STUDENT_CAMERA_CAPTURE_OPTIONS,
        )
      }
      setRoom(nextRoom)
      updateParticipants(nextRoom)
      reconcileRoomSubscriptions(nextRoom, mediaPermissionOverridesRef.current)
      setMicrophoneAllowed(localMicrophoneAllowed)
      setMicrophoneEnabled(access.canManageRecording === true)
      setMicrophoneRequestPending(false)
      setPendingMicrophoneRequests([])
      setCameraAllowed(localCameraAllowed)
      setCameraEnabled(localCameraAllowed)
      if (access.canManageRecording && localCameraAllowed) {
        logLocalVideoDiagnostics(nextRoom, Track.Source.Camera, 'classroom-joined')
        if (videoDiagnosticsTimerRef.current !== null) window.clearInterval(videoDiagnosticsTimerRef.current)
        videoDiagnosticsTimerRef.current = window.setInterval(() => {
          if (roomRef.current !== nextRoom) return
          logLocalVideoDiagnostics(nextRoom, Track.Source.Camera, 'periodic')
          if (nextRoom.localParticipant.getTrackPublication(Track.Source.ScreenShare)) {
            logLocalVideoDiagnostics(nextRoom, Track.Source.ScreenShare, 'periodic')
          }
        }, 15_000)
      }
      setCameraRequestPending(false)
      setPendingCameraRequests([])
      setScreenShareEnabled(false)
      setFeaturedScreenShare(null)

      if (access.canManageRecording && access.scheduledAt) {
        const startAt = Date.parse(access.scheduledAt)
        const endAt = access.endsAt ? Date.parse(access.endsAt) : Number.POSITIVE_INFINITY

        const scheduleRecordingStart = (delay: number) => {
          if (!roomRef.current || Date.now() >= endAt) return
          if (recordingStartTimerRef.current !== null) {
            window.clearTimeout(recordingStartTimerRef.current)
          }
          recordingStartTimerRef.current = window.setTimeout(() => {
            recordingStartTimerRef.current = null
            void attemptRecordingStart()
          }, Math.max(0, delay))
        }

        const attemptRecordingStart = async () => {
          if (!roomRef.current) return
          if (Date.now() >= endAt) {
            setRecordingStatus('failed')
            setRecordingMessage('The scheduled class ended before recording could start.')
            return
          }

          // Browser timers can fire slightly early (or be throttled in a background tab).
          // Retry the server-side schedule gate instead of treating "waiting" as success.
          if (Date.now() < startAt) {
            setRecordingStatus('waiting')
            setRecordingMessage('Class recording will start automatically at the scheduled lecture time.')
            scheduleRecordingStart(Math.min(5000, Math.max(500, startAt - Date.now() + 500)))
            return
          }

          setRecordingStatus('starting')
          setRecordingMessage('Starting private class recording…')
          try {
            const result = await startLiveClassroomRecording(lectureId, `${window.location.origin}/recording-template`)
            if (result.state === 'waiting') {
              setRecordingStatus('waiting')
              setRecordingMessage(result.message ?? 'Waiting for the scheduled lecture start…')
              scheduleRecordingStart(3000)
              return
            }
            setRecordingStatus(result.state)
            setRecordingMessage(result.message ?? (result.state === 'recording'
              ? 'Class recording is running. It will remain private until you publish it.'
              : null))
          } catch (cause) {
            setRecordingStatus('failed')
            setRecordingMessage(cause instanceof Error
              ? cause.message
              : 'The class recording could not be started.')
          }
        }

        const initialDelay = getInitialRecordingDelay(startAt)
        setRecordingStatus(initialDelay > 0 ? 'waiting' : 'starting')
        setRecordingMessage(initialDelay > 0
          ? 'Class recording will start automatically at the scheduled lecture time.'
          : 'Starting private class recording…')
        scheduleRecordingStart(initialDelay)
      }
    } catch (cause) {
      roomRef.current?.disconnect()
      roomRef.current = null
      setRoom(null)
      setError(cause instanceof Error ? cause.message : 'Could not join the classroom.')
    } finally {
      setBusy(false)
    }
  }

  async function toggleMicrophone() {
    if (!room || !microphoneAllowed) return
    const next = !microphoneEnabled
    try {
      await room.localParticipant.setMicrophoneEnabled(next)
      setMicrophoneEnabled(next)
      setError(null)
    } catch (cause) {
      setError(cause instanceof Error
        ? `Microphone could not be ${next ? 'started' : 'muted'}: ${cause.message}`
        : 'Microphone could not be changed. Check browser microphone permission and selected input.')
    }
  }

  async function requestMediaAccess() {
    if (!room || (microphoneAllowed && cameraAllowed) || microphoneRequestPending || cameraRequestPending) return
    const requestMicrophone = !microphoneAllowed
    const requestCamera = !cameraAllowed
    const payload = new TextEncoder().encode(JSON.stringify({
      type: 'request-media',
      microphone: requestMicrophone,
      camera: requestCamera,
    }))
    await room.localParticipant.publishData(payload, {
      reliable: true,
      topic: MICROPHONE_CONTROL_TOPIC,
    })
    setMicrophoneRequestPending(requestMicrophone)
    setCameraRequestPending(requestCamera)
  }

  async function changeStudentMedia(student: Participant, mediaType: 'camera' | 'microphone', enabled: boolean) {
    if (!room || !classState?.canManageRecording || !isStudentParticipant(student)) return
    setMicrophoneActionIdentity(student.identity)
    setError(null)
    try {
      const result = await setLiveClassroomStudentMedia(lectureId, student.identity, mediaType, enabled)
      setMediaPermissionOverride(student.identity, {
        cameraAllowed: result.cameraAllowed ?? (mediaType === 'camera' ? enabled : isCameraAllowed(student, mediaPermissionOverridesRef.current)),
        microphoneAllowed: result.microphoneAllowed ?? (mediaType === 'microphone' ? enabled : isMicrophoneAllowed(student, mediaPermissionOverridesRef.current)),
      })
      reconcileRoomSubscriptions(room, mediaPermissionOverridesRef.current)
      if (mediaType === 'microphone') {
        setPendingMicrophoneRequests((current) => current.filter((identity) => identity !== student.identity))
      } else {
        setPendingCameraRequests((current) => current.filter((identity) => identity !== student.identity))
      }
      updateParticipants(room)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : `Student ${mediaType} permission could not be updated.`)
    } finally {
      setMicrophoneActionIdentity(null)
    }
  }

  async function allowMicrophonesForEveryone() {
    if (!room || !classState?.canManageRecording || allMicrophonesBusy) return
    setAllMicrophonesBusy(true)
    setAllMicrophonesAction('allow')
    setMediaPermissionNotice(null)
    setError(null)
    try {
      const result = await allowLiveClassroomMicrophonesForAll(lectureId)
      setMediaPermissionNotice(result.message ?? `Microphone access allowed for ${result.updatedCount ?? 0} student(s).`)
      if (result.studentIdentities?.length) {
        const approved = result.studentIdentities
        for (const identity of approved) {
          setMediaPermissionOverride(identity, { microphoneAllowed: true })
          pendingHandRaiseIdentitiesRef.current.delete(identity)
        }
        setPendingMicrophoneRequests((current) => current.filter((identity) => !approved.includes(identity)))
        reconcileRoomSubscriptions(room, mediaPermissionOverridesRef.current)
      }
      updateParticipants(room)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Microphone access could not be allowed for everyone.')
    } finally {
      setAllMicrophonesAction(null)
      setAllMicrophonesBusy(false)
    }
  }

  async function muteMicrophonesForEveryone() {
    if (!room || !classState?.canManageRecording || allMicrophonesBusy) return
    if (!window.confirm('Mute every connected student and revoke microphone access? Students can raise their hand to request access again.')) return
    setAllMicrophonesBusy(true)
    setAllMicrophonesAction('mute')
    setMediaPermissionNotice(null)
    setError(null)
    try {
      const result = await muteLiveClassroomMicrophonesForAll(lectureId)
      setMediaPermissionNotice(result.message ?? `Muted ${result.updatedCount ?? 0} student microphone(s) and revoked their access.`)
      const mutedIdentities = result.studentIdentities ?? []
      for (const identity of mutedIdentities) {
        setMediaPermissionOverride(identity, { microphoneAllowed: false })
        pendingHandRaiseIdentitiesRef.current.delete(identity)
      }
      setPendingMicrophoneRequests((current) => current.filter((identity) => !mutedIdentities.includes(identity)))
      reconcileRoomSubscriptions(room, mediaPermissionOverridesRef.current)
      updateParticipants(room)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Student microphones could not be muted for everyone.')
    } finally {
      setAllMicrophonesAction(null)
      setAllMicrophonesBusy(false)
    }
  }

  async function toggleCamera() {
    if (!room || !cameraAllowed) return
    const next = !cameraEnabled
    try {
      await room.localParticipant.setCameraEnabled(
        next,
        classState?.canManageRecording ? TEACHER_CAMERA_CAPTURE_OPTIONS : STUDENT_CAMERA_CAPTURE_OPTIONS,
      )
      setCameraEnabled(next)
      if (next && classState?.canManageRecording) {
        logLocalVideoDiagnostics(room, Track.Source.Camera, 'camera-enabled')
      }
      setError(null)
    } catch (cause) {
      setError(cause instanceof Error
        ? `Camera could not be ${next ? 'started' : 'stopped'}: ${cause.message}`
        : 'Camera could not be changed. Check browser camera permission.')
    }
  }

  async function toggleScreenShare() {
    if (!room) return
    if (!screenShareEnabled && !screenShareSupported) {
      setError('Screen sharing is not supported by this browser. Please use a desktop browser with screen-capture support, such as the latest Chrome or Edge.')
      return
    }
    try {
      const next = !screenShareEnabled
      await room.localParticipant.setScreenShareEnabled(next, next ? {
        resolution: { width: 1920, height: 1080, frameRate: 30 },
        contentHint: 'detail',
        audio: false,
      } : undefined, next ? TEACHER_SCREEN_SHARE_PUBLISH_OPTIONS : undefined)
      setScreenShareEnabled(next)
      if (next) logLocalVideoDiagnostics(room, Track.Source.ScreenShare, 'screen-share-enabled')
      setError(null)
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Screen sharing could not be started.'
      setError(/getDisplayMedia|not supported|unsupported/i.test(message)
        ? 'This browser does not support screen sharing. Try the latest desktop Chrome or Edge browser.'
        : message)
    }
  }

  async function toggleFullscreen() {
    const call = callContainerRef.current
    if (!call) return
    try {
      if (document.fullscreenElement === call) {
        await document.exitFullscreen()
      } else {
        await call.requestFullscreen()
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Full-screen mode is not available in this browser.')
    }
  }

  function toggleImmersiveScreenShare(identity: string) {
    setFeaturedScreenShare(identity)
    if (immersiveScreenShare === identity) {
      setImmersiveScreenShare(null)
      if (document.fullscreenElement === callContainerRef.current) {
        void document.exitFullscreen().catch(() => undefined)
      }
      return
    }

    setImmersiveScreenShare(identity)
    const call = callContainerRef.current
    if (call?.requestFullscreen && !document.fullscreenElement) {
      void call.requestFullscreen().catch(() => undefined)
    }
  }

  async function endClassForEveryone() {
    if (!room || !classState?.canManageRecording || endingClass) return
    if (!window.confirm('End this class for everyone? All students will be disconnected and the recording will be finalized.')) return
    setEndingClass(true)
    setError(null)
    try {
      const result = await endLiveClassroomSession(lectureId)
      if (recordingStartTimerRef.current !== null) window.clearTimeout(recordingStartTimerRef.current)
      recordingStartTimerRef.current = null
      setRecordingMessage(result.message || 'Class ended. The recording is being finalized.')
      setClassState((current) => current ? { ...current, state: 'ended' } : current)
      leaveClassroom()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The class could not be ended. Please retry.')
    } finally {
      setEndingClass(false)
    }
  }

  function leaveClassroom() {
    if (recordingStartTimerRef.current !== null) window.clearTimeout(recordingStartTimerRef.current)
    recordingStartTimerRef.current = null
    if (videoDiagnosticsTimerRef.current !== null) window.clearInterval(videoDiagnosticsTimerRef.current)
    videoDiagnosticsTimerRef.current = null
    roomRef.current?.disconnect()
    roomRef.current = null
    setRoom(null)
    setParticipants([])
    setNetworkQuality('unknown')
    setScreenShareEnabled(false)
    setFeaturedScreenShare(null)
    setMicrophoneRequestPending(false)
    setCameraRequestPending(false)
    setPendingMicrophoneRequests([])
    setPendingCameraRequests([])
    setStudentPermissionsExpanded(false)
    clearHandRaiseNotifications()
  }

  useEffect(() => () => {
    if (recordingStartTimerRef.current !== null) window.clearTimeout(recordingStartTimerRef.current)
    if (videoDiagnosticsTimerRef.current !== null) window.clearInterval(videoDiagnosticsTimerRef.current)
    for (const timer of handRaiseNotificationTimersRef.current.values()) window.clearTimeout(timer)
    handRaiseNotificationTimersRef.current.clear()
    roomRef.current?.disconnect()
    roomRef.current = null
  }, [])

  const isOpen = classState?.state === 'open'
  const isScheduled = classState?.state === 'scheduled'
  const localParticipantIdentity = room?.localParticipant.identity
  const studentView = Boolean(room && isStudentParticipant(room.localParticipant))
  const visibleParticipants = studentView
    ? participants.filter((participant) =>
      participant.identity === localParticipantIdentity || isTeacherParticipant(participant)
    )
    : participants
  const teacherStudents = participants.filter((participant) =>
    participant.identity !== localParticipantIdentity && isStudentParticipant(participant)
  )
  const hasVisibleScreenShare = visibleParticipants.some((participant) =>
    Boolean(participant.getTrackPublication(Track.Source.ScreenShare))
  )

  return (
    <section className="live-classroom-page">
      <div className="live-classroom-ambient" aria-hidden="true" />
      <div className="container live-classroom-shell">
        <BackLink to={`/learn/${batchId}`}>Back to learning space</BackLink>
        <header className="live-classroom-heading">
          <div className="live-classroom-heading-copy">
          <span className="eyebrow">Statistics Lover Live Classroom</span>
          <h1>{classState?.lectureTitle || 'Live class'}</h1>
          <p>Join your class, collaborate with your teacher and follow the lesson in real time.</p>
          </div>
          <div className="live-classroom-heading-mark">
            <img src="/brand/statistics-lover-live-logo.webp" alt="Statistics Lover" width={64} height={64} decoding="async" />
          </div>
        </header>

        {!room && (
          <section className={`live-classroom-status-card${classState?.state === 'ended' ? ' is-ended' : ''}`}>
            {isScheduled ? (
              <>
                <span className="live-classroom-status">Scheduled</span>
                <h2>Classroom opens automatically</h2>
                <p>Early joining opens 15 minutes before the scheduled start. No teacher or admin needs to start attendance.</p>
                <dl>
                  <div><dt>Scheduled start</dt><dd>{formatTime(classState?.scheduledAt)}</dd></div>
                  <div><dt>Join opens</dt><dd>{formatTime(classState?.joinOpensAt)}</dd></div>
                </dl>
                <p className="live-classroom-countdown">
                  {classState?.minutesUntilOpen === 0 ? 'Opening now…' : `Opens in about ${classState?.minutesUntilOpen ?? '—'} minutes`}
                </p>
              </>
            ) : classState?.state === 'ended' ? (
              <>
                <span className="live-classroom-status">Ended</span>
                <h2>This class has ended</h2>
                <p>{recordingMessage || 'Attendance will be finalized automatically from the recorded participant connection times.'}</p>
                <p>Scheduled end: {formatTime(classState.endsAt)}</p>
              </>
            ) : (
              <>
                <span className="live-classroom-status">Checking schedule</span>
                <h2>Preparing your classroom</h2>
                <p>The classroom will become available automatically 15 minutes before its scheduled start.</p>
              </>
            )}
            {isOpen && (
              <button className="button live-classroom-join" type="button" onClick={() => void joinClassroom()} disabled={busy}>
                {busy ? 'Connecting…' : 'Join live classroom'}
              </button>
            )}
          </section>
        )}

        {room && (
          <section
            className={`live-classroom-call${studentView && immersiveScreenShare ? ' is-screen-immersive' : ''}`}
            ref={callContainerRef}
          >
            <div className="live-classroom-audio-sinks" aria-hidden="true">
              {participants.filter((participant) =>
                participant.identity !== room.localParticipant.identity
                && (isTeacherParticipant(participant) || isStudentParticipant(participant))
              ).map((participant) => (
                <ParticipantAudio
                  key={participant.identity}
                  participant={participant}
                  
                />
              ))}
            </div>
            {studentView && immersiveScreenShare && visibleParticipants.some((participant) =>
              participant.identity === immersiveScreenShare
              && Boolean(participant.getTrackPublication(Track.Source.ScreenShare))
            ) ? (
              <div className="live-classroom-screen-immersive" role="dialog" aria-modal="true" aria-label="Teacher shared screen">
                {visibleParticipants.filter((participant) => participant.identity === immersiveScreenShare).map((participant) => (
                  <VideoTile
                    key={participant.identity}
                    participant={participant}
                    local={participant.identity === room.localParticipant.identity}
                    screenShare
                    immersive
                    
                    onOpenImmersive={() => toggleImmersiveScreenShare(participant.identity)}
                  />
                ))}
              </div>
            ) : (
              <>

            <div className="live-classroom-call-label"><span className="live-classroom-live-dot" /> LIVE SESSION <span className="live-classroom-call-divider" /> <span>{classState?.lectureTitle || 'Live class'}</span></div>
            {!studentView && handRaiseNotifications.length > 0 && (
              <div className="live-classroom-hand-raise-notifications" aria-live="polite" aria-relevant="additions">
                {handRaiseNotifications.map((notification) => (
                  <div className="live-classroom-hand-raise-toast" role="status" key={notification.id}>
                    <span className="live-classroom-hand-raise-icon" aria-hidden="true">✋</span>
                    <div>
                      <strong>{notification.name} raised their hand</strong>
                      <span>Requesting microphone access</span>
                    </div>
                    <button type="button" aria-label={`Dismiss ${notification.name}'s hand raise notification`} onClick={() => dismissHandRaiseNotification(notification.id)}>×</button>
                  </div>
                ))}
              </div>
            )}
            <div className="live-classroom-call-top">
              <div><span className="live-classroom-status live-classroom-status-open">Live</span><p>Participants: {participants.length}</p>
                {classState?.canManageRecording && (recordingStatus || classState?.recordingState) && <p className={`live-classroom-recording-status is-${recordingStatus || classState?.recordingState}`}>
                  {(recordingStatus || classState?.recordingState) === 'recording'
                    ? '● Recording · private draft'
                    : recordingMessage || (recordingStatus || classState?.recordingState)}
                </p>}
              </div>
              <div className="live-classroom-session-meta"><span className={`live-classroom-network is-${networkQuality}`}><i /> Connection: {networkQuality === 'excellent' ? 'Excellent' : networkQuality === 'good' ? 'Good' : networkQuality === 'poor' ? 'Weak' : networkQuality === 'lost' ? 'Reconnecting' : 'Checking'}</span><p>Scheduled end: {formatTime(classState?.endsAt)}</p></div>
            </div>
            {(hasVisibleScreenShare || (!studentView && classState?.canManageRecording && teacherStudents.length > 0)) && (
              <div className="live-classroom-screen-picker" aria-label="Classroom view and teacher controls">
                {hasVisibleScreenShare && visibleParticipants.filter((participant) => participant.getTrackPublication(Track.Source.ScreenShare)).map((participant) => (
                  <button
                    className={`button button-secondary live-classroom-screen-select${featuredScreenShare === participant.identity ? ' is-selected' : ''}`}
                    type="button"
                    key={participant.identity}
                    onClick={() => setFeaturedScreenShare(participant.identity)}
                    aria-pressed={featuredScreenShare === participant.identity}
                  >
                    View {participant.name || 'teacher'}’s shared screen
                  </button>
                ))}
                {!studentView && hasVisibleScreenShare && (
                  <button
                    className="button button-secondary live-classroom-screen-select"
                    type="button"
                    onClick={() => setFeaturedScreenShare(null)}
                    aria-pressed={featuredScreenShare === null}
                  >
                    Show everyone
                  </button>
                )}
                {!studentView && classState?.canManageRecording && teacherStudents.length > 0 && (
                  <button
                    className={`button button-secondary live-classroom-screen-select live-classroom-permissions-toggle${studentPermissionsExpanded ? ' is-selected' : ''}`}
                    type="button"
                    onClick={() => setStudentPermissionsExpanded((expanded) => !expanded)}
                    aria-expanded={studentPermissionsExpanded}
                    aria-controls="live-classroom-student-permissions"
                  >
                    Student permissions
                    {pendingMicrophoneRequests.length > 0 && (
                      <span className="live-classroom-permission-count">{pendingMicrophoneRequests.length}</span>
                    )}
                    <span aria-hidden="true">{studentPermissionsExpanded ? '−' : '+'}</span>
                  </button>
                )}
              </div>
            )}
            {!studentView && classState?.canManageRecording && teacherStudents.length > 0 && studentPermissionsExpanded && (
              <section id="live-classroom-student-permissions" className="live-classroom-audio-approvals" aria-label="Student camera and microphone permissions">
                <div className="live-classroom-audio-approvals-heading">
                  <div>
                    <h3>Student permissions</h3>
                    <p>Allow microphones for everyone, mute all student microphones, or manage each student’s camera and microphone separately.</p>
                  </div>
                  <div className="live-classroom-permission-actions">
                    <button
                      className="button live-classroom-grant-all"
                      type="button"
                      disabled={allMicrophonesBusy}
                      onClick={() => void allowMicrophonesForEveryone()}
                    >
                      {allMicrophonesAction === 'allow' ? 'Allowing…' : 'Allow mic for everyone'}
                    </button>
                    <button
                      className="button live-classroom-mute-all"
                      type="button"
                      disabled={allMicrophonesBusy}
                      onClick={() => void muteMicrophonesForEveryone()}
                    >
                      {allMicrophonesAction === 'mute' ? 'Muting everyone…' : 'Mute everyone'}
                    </button>
                  </div>
                  <span>{teacherStudents.filter((participant) =>
                    isCameraAllowed(participant) || isMicrophoneAllowed(participant)
                  ).length} student(s) with access</span>
                </div>
                {mediaPermissionNotice && <p className="live-classroom-permission-notice" role="status">{mediaPermissionNotice}</p>}
                <div className="live-classroom-audio-approvals-list">
                  {teacherStudents.map((participant) => {
                    const cameraGranted = isCameraAllowed(participant, mediaPermissionOverrides)
                    const microphoneGranted = isMicrophoneAllowed(participant, mediaPermissionOverrides)
                    const cameraRequested = pendingCameraRequests.includes(participant.identity)
                    const microphoneRequested = pendingMicrophoneRequests.includes(participant.identity)
                    const busyForStudent = microphoneActionIdentity === participant.identity
                    return (
                      <div className="live-classroom-audio-approval" key={participant.identity}>
                        <div className="live-classroom-student-access-copy">
                          <strong>{participant.name || 'Student'}</strong>
                          <span className={cameraRequested ? 'is-requested' : cameraGranted ? 'is-approved' : ''}>
                            Camera · {cameraRequested ? 'Requested' : cameraGranted ? 'Allowed' : 'Locked'}
                          </span>
                          <span className={microphoneRequested ? 'is-requested' : microphoneGranted ? 'is-approved' : ''}>
                            Microphone · {microphoneRequested ? 'Requested to speak' : microphoneGranted ? 'Allowed' : 'Locked'}
                          </span>
                        </div>
                        <div className="live-classroom-student-access-actions">
                          <button
                            className="button button-secondary"
                            type="button"
                            disabled={microphoneActionIdentity !== null}
                            onClick={() => void changeStudentMedia(participant, 'camera', !cameraGranted)}
                          >
                            {busyForStudent ? 'Updating…' : cameraGranted ? 'Revoke camera' : 'Allow camera'}
                          </button>
                          <button
                            className="button button-secondary"
                            type="button"
                            disabled={microphoneActionIdentity !== null}
                            onClick={() => void changeStudentMedia(participant, 'microphone', !microphoneGranted)}
                          >
                            {busyForStudent ? 'Updating…' : microphoneGranted ? 'Revoke mic' : 'Allow mic'}
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </section>
            )}
                        <div className={`live-classroom-grid${featuredScreenShare ? ' has-featured-screen' : ''}${studentView ? ' student-focused' : ''}`}>
              {visibleParticipants.map((participant) => (
                <Fragment key={participant.identity}>
                  {participant.getTrackPublication(Track.Source.ScreenShare) && featuredScreenShare === participant.identity && (
                    <div className="live-classroom-featured-screen" key={`${participant.identity}-screen`}>
                      <VideoTile
                        participant={participant}
                        local={participant.identity === room.localParticipant.identity}
                        screenShare
                        
                        onOpenImmersive={studentView ? () => toggleImmersiveScreenShare(participant.identity) : undefined}
                      />
                    </div>
                  )}
                  <div key={`${participant.identity}-camera`} className={featuredScreenShare === participant.identity ? 'live-classroom-featured-presenter' : ''}>
                    <VideoTile
                    participant={participant}
                    local={participant.identity === room.localParticipant.identity}
                    
                  />
                  </div>
                  {participant.getTrackPublication(Track.Source.ScreenShare) && !featuredScreenShare && (
                    <VideoTile key={`${participant.identity}-screen`}
                        participant={participant}
                        local={participant.identity === room.localParticipant.identity}
                        screenShare
                        
                        onOpenImmersive={studentView ? () => toggleImmersiveScreenShare(participant.identity) : undefined}
                      />
                  )}
                </Fragment>
              ))}
            </div>
            <div className="live-classroom-controls">
              <button
                className={`button live-classroom-control${microphoneEnabled ? '' : ' is-off'}`}
                type="button"
                onClick={() => void toggleMicrophone()}
                disabled={!microphoneAllowed}
                aria-label={!microphoneAllowed ? 'Microphone locked by teacher' : microphoneEnabled ? 'Mute microphone' : 'Unmute microphone'}
                title={!microphoneAllowed ? 'The teacher must allow your microphone first' : microphoneEnabled ? 'Mute microphone' : 'Unmute microphone'}
              >
                {!microphoneAllowed ? 'Microphone locked' : microphoneEnabled ? 'Mute microphone' : 'Unmute microphone'}
              </button>
              {!classState?.canManageRecording && (!microphoneAllowed || !cameraAllowed) && (
                <button
                  className="button live-classroom-control live-classroom-request-media"
                  type="button"
                  disabled={microphoneRequestPending || cameraRequestPending}
                  onClick={() => void requestMediaAccess().catch((cause: unknown) =>
                    setError(cause instanceof Error ? cause.message : 'Your media access request could not be sent.')
                  )}
                >
                  {microphoneRequestPending || cameraRequestPending
                    ? 'Access request sent'
                    : !microphoneAllowed && !cameraAllowed
                      ? 'Raise hand · Request mic & camera'
                      : microphoneAllowed
                        ? 'Request camera access'
                        : 'Raise hand · Request mic'}
                </button>
              )}
              <button className={`button live-classroom-control${cameraEnabled ? '' : ' is-off'}`} type="button" onClick={() => void toggleCamera()} disabled={!cameraAllowed} aria-label={!cameraAllowed ? 'Camera locked by teacher' : cameraEnabled ? 'Turn camera off' : 'Turn camera on'} title={!cameraAllowed ? 'The teacher must allow your camera first' : cameraEnabled ? 'Turn camera off' : 'Turn camera on'}>
                {!cameraAllowed ? 'Camera locked' : cameraEnabled ? 'Turn camera off' : 'Turn camera on'}
              </button>
              {classState?.canManageRecording && <button className={`button live-classroom-control live-classroom-share${screenShareEnabled ? ' is-active' : ''}`} type="button" disabled={!screenShareEnabled && !screenShareSupported} onClick={() => void toggleScreenShare()} aria-label={screenShareEnabled ? 'Stop sharing screen' : 'Share screen'} title={!screenShareSupported ? 'Screen sharing is not supported in this browser' : screenShareEnabled ? 'Stop sharing screen' : 'Share screen'}>
                {screenShareEnabled ? 'Stop sharing screen' : screenShareSupported ? 'Share screen' : 'Screen share unavailable'}
              </button>}
              <button className="button live-classroom-control live-classroom-fullscreen" type="button" onClick={() => void toggleFullscreen()} aria-label={isFullscreen ? 'Exit full screen' : 'Enter full screen'}>
                {isFullscreen ? 'Exit full screen' : 'Full screen'}
              </button>
              {classState?.canManageRecording && (
                <button className="button live-classroom-control live-classroom-end" type="button" onClick={() => void endClassForEveryone()} disabled={endingClass}>
                  {endingClass ? 'Ending class…' : 'End class'}
                </button>
              )}
              <button className="button live-classroom-control live-classroom-leave" type="button" onClick={leaveClassroom}><span aria-hidden="true">↗</span> Leave</button>
            </div>
              </>
            )}
          </section>
        )}

        {error && <p className="live-classroom-error" role="alert">{error}</p>}
        {!room && !isOpen && classState?.state !== 'ended' && (
          <p className="live-classroom-refresh">This page checks the schedule automatically every 15 seconds.</p>
        )}
      </div>
    </section>
  )
}
