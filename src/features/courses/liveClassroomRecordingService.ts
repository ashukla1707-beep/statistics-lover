import { requireSupabase } from '../../services/supabase/client'

export type RecordingRunState = 'waiting' | 'starting' | 'recording' | 'processing' | 'ready' | 'failed' | 'ended'

export interface RecordingRunResult {
  state: RecordingRunState
  recordingId?: string
  egressId?: string
  message?: string
  error?: string
  microphoneAllowed?: boolean
  cameraAllowed?: boolean
  studentIdentity?: string
  studentIdentities?: string[]
  updatedCount?: number
}

async function invokeRecording(body: Record<string, unknown>): Promise<RecordingRunResult> {
  const client = requireSupabase()
  const { data: refreshed, error: refreshError } = await client.auth.refreshSession()
  const accessToken = refreshed.session?.access_token
  if (refreshError || !accessToken) {
    throw new Error('Your login session has expired. Sign in again before managing the classroom recording.')
  }

  const { data, error } = await client.functions.invoke('livekit-recording', {
    body,
    headers: { Authorization: `Bearer ${accessToken}` },
  })

  if (error) {
    const context = error.context
    let message = error.message
    if (context instanceof Response) {
      try {
        const payload = await context.clone().json() as { error?: string; message?: string }
        message = payload.error || payload.message || message
      } catch {
        // Keep the SDK error when the response is not JSON.
      }
    }
    throw new Error(message)
  }

  const result = data as RecordingRunResult | null
  if (!result || typeof result.state !== 'string') {
    throw new Error('The recording service returned an invalid response.')
  }
  if (result.error) throw new Error(result.error)
  return result
}

export async function startLiveClassroomRecording(lectureId: string, templateBaseUrl: string): Promise<RecordingRunResult> {
  return invokeRecording({ action: 'start', lectureId, templateBaseUrl })
}

export async function stopLiveClassroomRecording(lectureId: string): Promise<RecordingRunResult> {
  return invokeRecording({ action: 'stop', lectureId })
}
export async function setLiveClassroomStudentMedia(
  lectureId: string,
  studentId: string,
  mediaType: 'camera' | 'microphone',
  enabled: boolean,
): Promise<RecordingRunResult> {
  return invokeRecording({ action: 'setStudentMedia', lectureId, studentId, mediaType, enabled })
}

export async function allowLiveClassroomMicrophonesForAll(lectureId: string): Promise<RecordingRunResult> {
  return invokeRecording({ action: 'setAllStudentMicrophones', lectureId, enabled: true })
}

export async function muteLiveClassroomMicrophonesForAll(lectureId: string): Promise<RecordingRunResult> {
  return invokeRecording({ action: 'setAllStudentMicrophones', lectureId, enabled: false })
}

export async function endLiveClassroomSession(lectureId: string): Promise<RecordingRunResult> {
  return invokeRecording({ action: 'endSession', lectureId })
}
