import { Upload } from 'tus-js-client'
import { requireSupabase } from '../../services/supabase/client'

export const LECTURE_VIDEO_BUCKET = 'lecture-videos'
export const MAX_LECTURE_VIDEO_BYTES = 45 * 1024 * 1024
const TUS_CHUNK_BYTES = 6 * 1024 * 1024

export type LectureVideoMime = 'video/mp4' | 'video/webm'
export type LectureVideoStatus = 'uploading' | 'ready' | 'failed'

export interface ManagedLectureVideoAsset {
  id: string
  lectureId: string
  bucketId: string
  objectPath: string
  fileName: string
  mimeType: LectureVideoMime
  fileSizeBytes: number
  status: LectureVideoStatus
  errorMessage: string | null
  createdBy: string
  completedAt: string | null
  durationSeconds: number | null
}

type VideoAssetRow = {
  id: string
  lecture_id: string
  bucket_id: string
  object_path: string
  file_name: string
  mime_type: LectureVideoMime
  file_size_bytes: number
  status: LectureVideoStatus
  error_message: string | null
  created_by: string
  completed_at: string | null
  duration_seconds: number | null
}
type StartedUploadRow = { asset_id: string; bucket_id: string; object_path: string }
const videoAssetColumns = 'id,lecture_id,bucket_id,object_path,file_name,mime_type,file_size_bytes,status,error_message,created_by,completed_at,duration_seconds'

function mapAsset(row: VideoAssetRow): ManagedLectureVideoAsset {
  return {
    id: row.id,
    lectureId: row.lecture_id,
    bucketId: row.bucket_id,
    objectPath: row.object_path,
    fileName: row.file_name,
    mimeType: row.mime_type,
    fileSizeBytes: Number(row.file_size_bytes),
    status: row.status,
    errorMessage: row.error_message,
    createdBy: row.created_by,
    completedAt: row.completed_at,
    durationSeconds: row.duration_seconds === null ? null : Number(row.duration_seconds),
  }
}

export function getLectureVideoMimeType(file: Pick<File, 'name' | 'type'>): LectureVideoMime | null {
  const extension = file.name.toLowerCase().split('.').pop()
  const expected = extension === 'mp4' ? 'video/mp4' : extension === 'webm' ? 'video/webm' : null
  if (!expected || (file.type && file.type !== expected && file.type !== 'application/octet-stream')) return null
  return expected
}

export function validateLectureVideoFile(file: Pick<File, 'name' | 'type' | 'size'>): string | null {
  if (!getLectureVideoMimeType(file)) return 'Choose an MP4 or WebM video.'
  if (!Number.isFinite(file.size) || file.size < 1) return 'The selected video is empty.'
  if (file.size > MAX_LECTURE_VIDEO_BYTES) return 'The current Supabase Free plan supports videos up to 45 MiB each.'
  return null
}

export function formatVideoBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function readVideoDurationSeconds(file: File): Promise<number> {
  if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return Promise.reject(new Error('This browser cannot read video metadata for attendance tracking.'))
  }
  const objectUrl = URL.createObjectURL(file)
  const video = document.createElement('video')
  video.preload = 'metadata'
  return new Promise((resolve, reject) => {
    const cleanup = () => { video.removeAttribute('src'); video.load(); URL.revokeObjectURL(objectUrl) }
    video.onloadedmetadata = () => {
      const duration = Math.ceil(video.duration)
      cleanup()
      if (!Number.isFinite(duration) || duration < 10 || duration > 21600) {
        reject(new Error('Automatic attendance requires a video between 10 seconds and 6 hours long.'))
        return
      }
      resolve(duration)
    }
    video.onerror = () => {
      cleanup()
      reject(new Error('The selected video metadata could not be read. Choose a playable MP4 or WebM file.'))
    }
    video.src = objectUrl
  })
}
export async function getManagedLectureVideoAsset(lectureId: string): Promise<ManagedLectureVideoAsset | null> {
  const { data, error } = await requireSupabase()
    .from('lecture_video_assets')
    .select(videoAssetColumns)
    .eq('lecture_id', lectureId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) throw error
  return data ? mapAsset(data as VideoAssetRow) : null
}

async function startUploadRecord(lectureId: string, file: File, mimeType: LectureVideoMime) {
  const client = requireSupabase()
  const { data: sessionData, error: sessionError } = await client.auth.getSession()
  if (sessionError) throw sessionError
  const userId = sessionData.session?.user.id
  if (!userId) throw new Error('Your session has expired. Sign in again before uploading.')

  const current = await getManagedLectureVideoAsset(lectureId)
  if (current?.status === 'ready') throw new Error('This lecture already has a private video. Remove it before replacing it.')
  if (current?.status === 'uploading') {
    if (
      current.createdBy !== userId
      || current.fileName !== file.name
      || current.fileSizeBytes !== file.size
      || current.mimeType !== mimeType
    ) {
      throw new Error('A video upload is already in progress. Resume it with the same file before starting another upload.')
    }

    // Recover the rare case where TUS finished but the completion RPC response was lost.
    const { data: completed, error: completionError } = await client.rpc('complete_lecture_video_upload', {
      target_asset_id: current.id,
    })
    if (!completionError && completed) {
      const ready = await getManagedLectureVideoAsset(lectureId)
      if (ready?.id === current.id && ready.status === 'ready') {
        return { assetId: ready.id, bucketId: ready.bucketId, objectPath: ready.objectPath, alreadyReady: true as const }
      }
    }
    return { assetId: current.id, bucketId: current.bucketId, objectPath: current.objectPath, alreadyReady: false as const }
  }

  const { data, error } = await client.rpc('start_lecture_video_upload', {
    target_lecture_id: lectureId,
    target_file_name: file.name,
    target_mime_type: mimeType,
    target_file_size_bytes: file.size,
  })
  if (error) throw error
  const row = (data as StartedUploadRow[] | null)?.[0]
  if (!row) throw new Error('The video upload could not be initialized.')
  return { assetId: row.asset_id, bucketId: row.bucket_id, objectPath: row.object_path, alreadyReady: false as const }
}

function runTusUpload(
  file: File,
  bucketId: string,
  objectPath: string,
  mimeType: LectureVideoMime,
  onProgress?: (percent: number) => void,
): Promise<void> {
  const supabaseUrl = import.meta.env.VITE_SUPABASE_URL?.trim()
  const publishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim()
  if (!supabaseUrl || !publishableKey) throw new Error('Supabase upload configuration is missing.')

  let projectRef: string
  try {
    projectRef = new URL(supabaseUrl).hostname.split('.')[0]
  } catch {
    throw new Error('The Supabase project URL is invalid.')
  }
  if (!projectRef) throw new Error('The Supabase project URL is invalid.')

  const endpoint = `https://${projectRef}.storage.supabase.co/storage/v1/upload/resumable`
  return new Promise((resolve, reject) => {
    void requireSupabase().auth.getSession().then(({ data, error }) => {
      if (error) throw error
      const accessToken = data.session?.access_token
      if (!accessToken) throw new Error('Your session has expired. Sign in again before uploading.')

      const upload = new Upload(file, {
        endpoint,
        retryDelays: [0, 3000, 5000, 10000, 20000],
        headers: { authorization: `Bearer ${accessToken}`, apikey: publishableKey },
        uploadDataDuringCreation: true,
        removeFingerprintOnSuccess: true,
        chunkSize: TUS_CHUNK_BYTES,
        metadata: { bucketName: bucketId, objectName: objectPath, contentType: mimeType, cacheControl: '0' },
        onError: reject,
        onProgress: (uploaded, total) => onProgress?.(Math.min(100, Math.round((uploaded / total) * 100))),
        onSuccess: () => { onProgress?.(100); resolve() },
      })

      void upload.findPreviousUploads()
        .then((previous) => {
          if (previous.length > 0) upload.resumeFromPreviousUpload(previous[0])
          upload.start()
        })
        .catch(reject)
    }).catch(reject)
  })
}

export async function uploadLectureVideo(
  lectureId: string,
  file: File,
  onProgress?: (percent: number) => void,
): Promise<ManagedLectureVideoAsset> {
  const validation = validateLectureVideoFile(file)
  if (validation) throw new Error(validation)
  const mimeType = getLectureVideoMimeType(file)
  if (!mimeType) throw new Error('Choose an MP4 or WebM video.')

  const client = requireSupabase()
  const durationSeconds = await readVideoDurationSeconds(file)
  const target = await startUploadRecord(lectureId, file, mimeType)
  const { error: durationError } = await client.rpc('set_lecture_video_duration', {
    target_asset_id: target.assetId,
    target_duration_seconds: durationSeconds,
  })
  if (durationError) throw durationError
  if (target.alreadyReady) {
    const completedAsset = await getManagedLectureVideoAsset(lectureId)
    if (completedAsset) return completedAsset
  }

  // On network interruption keep the DB row in "uploading"; tus-js-client can resume the same URL later.
  await runTusUpload(file, target.bucketId, target.objectPath, mimeType, onProgress)
  const { data, error } = await client.rpc('complete_lecture_video_upload', { target_asset_id: target.assetId })
  if (error) throw error
  if (!data) throw new Error('The upload finished but could not be verified.')

  const asset = await getManagedLectureVideoAsset(lectureId)
  if (!asset || asset.id !== target.assetId || asset.status !== 'ready') {
    throw new Error('The uploaded video did not become available for playback.')
  }
  return asset
}

export async function removeManagedLectureVideo(asset: ManagedLectureVideoAsset): Promise<void> {
  if (asset.status !== 'ready') throw new Error('Only a completed lecture video can be removed.')
  const client = requireSupabase()
  const { error: storageError } = await client.storage.from(asset.bucketId).remove([asset.objectPath])
  if (storageError) throw storageError
  const { error } = await client.rpc('delete_lecture_video_asset', { target_asset_id: asset.id })
  if (error) throw error
}
