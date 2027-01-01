import { requireSupabase } from '../../services/supabase/client'

export type ManagedLiveClassroomRecordingStatus = 'starting' | 'recording' | 'processing' | 'ready' | 'failed'

export interface LiveClassroomR2StorageStats {
  bucketLabel: string
  objectCount: number
  totalBytes: number
  checkedAt: string
}
export type ManagedLiveClassroomRecordingVisibility = 'draft' | 'published'

export interface ManagedLiveClassroomRecording {
  id: string
  lectureId: string
  sessionId: string
  egressId: string | null
  bucketId: string
  objectPrefix: string
  playlistPath: string | null
  filePath: string | null
  temporaryDeletedAt: string | null
  status: ManagedLiveClassroomRecordingStatus
  visibility: ManagedLiveClassroomRecordingVisibility
  startedAt: string
  endedAt: string | null
  durationSeconds: number | null
  fileSizeBytes: number | null
  segmentCount: number | null
  publishedAt: string | null
  failureReason: string | null
}

type RecordingRow = {
  id: string
  lecture_id: string
  session_id: string
  egress_id: string | null
  bucket_id: string
  object_prefix: string
  playlist_path: string | null
  file_path: string | null
  temporary_deleted_at: string | null
  status: ManagedLiveClassroomRecordingStatus
  visibility: ManagedLiveClassroomRecordingVisibility
  started_at: string
  ended_at: string | null
  duration_seconds: number | null
  file_size_bytes: number | null
  segment_count: number | null
  published_at: string | null
  failure_reason: string | null
}

const columns = 'id,lecture_id,session_id,egress_id,bucket_id,object_prefix,playlist_path,file_path,temporary_deleted_at,status,visibility,started_at,ended_at,duration_seconds,file_size_bytes,segment_count,published_at,failure_reason'

function mapRecording(row: RecordingRow): ManagedLiveClassroomRecording {
  return {
    id: row.id,
    lectureId: row.lecture_id,
    sessionId: row.session_id,
    egressId: row.egress_id,
    bucketId: row.bucket_id,
    objectPrefix: row.object_prefix,
    playlistPath: row.playlist_path,
    filePath: row.file_path,
    temporaryDeletedAt: row.temporary_deleted_at,
    status: row.status,
    visibility: row.visibility,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    durationSeconds: row.duration_seconds,
    fileSizeBytes: row.file_size_bytes === null ? null : Number(row.file_size_bytes),
    segmentCount: row.segment_count,
    publishedAt: row.published_at,
    failureReason: row.failure_reason,
  }
}

export async function listManagedLiveClassroomRecordings(lectureId: string): Promise<ManagedLiveClassroomRecording[]> {
  const { data, error } = await requireSupabase()
    .from('live_classroom_recordings')
    .select(columns)
    .eq('lecture_id', lectureId)
    .order('created_at', { ascending: false })
  if (error) throw error
  return ((data ?? []) as RecordingRow[]).map(mapRecording)
}

export async function updateLiveClassroomRecordingVisibility(
  recordingId: string,
  action: 'publish' | 'unpublish',
): Promise<void> {
  const client = requireSupabase()
  const { data: refreshed, error: refreshError } = await client.auth.refreshSession()
  const accessToken = refreshed.session?.access_token
  if (refreshError || !accessToken) {
    throw new Error('Your login session has expired. Sign in again before updating the recording.')
  }

  const { data, error } = await client.functions.invoke('livekit-recording', {
    body: { action, recordingId },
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
  if (data?.error) throw new Error(String(data.error))
}

async function invokeRecordingAction(recordingId: string, action: string): Promise<{ downloadUrl?: string }> {
  const client = requireSupabase()
  const { data: refreshed, error: refreshError } = await client.auth.refreshSession()
  const accessToken = refreshed.session?.access_token
  if (refreshError || !accessToken) {
    throw new Error('Your login session has expired. Sign in again before managing the recording.')
  }

  const { data, error } = await client.functions.invoke('livekit-recording', {
    body: { action, recordingId },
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
  if (data?.error) throw new Error(String(data.error))
  return data ?? {}
}

export async function getLiveClassroomRecordingDownloadUrl(recordingId: string): Promise<string> {
  const result = await invokeRecordingAction(recordingId, 'download')
  if (!result.downloadUrl || typeof result.downloadUrl !== 'string') {
    throw new Error('A temporary download link was not returned.')
  }
  return result.downloadUrl
}

export async function deleteTemporaryLiveClassroomRecording(recordingId: string): Promise<void> {
  await invokeRecordingAction(recordingId, 'deleteTemporary')
}

export async function forceDeleteTemporaryLiveClassroomRecording(recordingId: string): Promise<void> {
  await invokeRecordingAction(recordingId, 'forceDeleteTemporary')
}


export async function getLiveClassroomR2StorageStats(): Promise<LiveClassroomR2StorageStats> {
  const client = requireSupabase()
  const { data: refreshed, error: refreshError } = await client.auth.refreshSession()
  const accessToken = refreshed.session?.access_token
  if (refreshError || !accessToken) {
    throw new Error('Your login session has expired. Sign in again before viewing R2 storage.')
  }

  const { data, error } = await client.functions.invoke('livekit-recording', {
    body: { action: 'storageStats' },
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
  if (data?.error) throw new Error(String(data.error))
  if (
    typeof data?.objectCount !== 'number'
    || typeof data?.totalBytes !== 'number'
    || typeof data?.checkedAt !== 'string'
  ) {
    throw new Error('The R2 bucket storage response was incomplete.')
  }
  return {
    bucketLabel: typeof data.bucketLabel === 'string' ? data.bucketLabel : 'R2 bucket',
    objectCount: data.objectCount,
    totalBytes: data.totalBytes,
    checkedAt: data.checkedAt,
  }
}
