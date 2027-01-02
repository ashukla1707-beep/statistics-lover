import { requireSupabase } from '../../services/supabase/client'

export interface StudentLecture {
  id: string
  title: string
  description: string | null
  status: 'scheduled' | 'live' | 'published'
  deliveryMode: 'live' | 'recorded' | 'hybrid'
  position: number
  scheduledAt: string | null
  durationMinutes: number | null
  releaseAt: string | null
}

export interface StudentModule {
  id: string
  title: string
  description: string | null
  position: number
  lectures: StudentLecture[]
}

export interface StudentSubject {
  id: string
  title: string
  code: string | null
  description: string | null
  position: number
  modules: StudentModule[]
}

export interface StudentLearningResource {
  id: string
  scope: 'batch' | 'subject' | 'module' | 'lecture'
  subjectId: string | null
  moduleId: string | null
  lectureId: string | null
  kind: 'study_material' | 'notes' | 'pyq' | 'reference'
  title: string
  description: string | null
  provider: 'google_drive' | 'external'
  actionUrl: string
  actionLabel: string
  fileName: string | null
  mimeType: string | null
  sizeBytes: number | null
  downloadable: boolean
  position: number
}

export interface LectureDeliveryAction {
  lectureId: string
  actionKind: 'join' | 'watch'
  provider: 'google_meet' | 'google_drive' | 'cloudflare_stream' | 'external' | 'supabase_storage'
  actionUrl: string
  label: string
}

export interface StudentLecturePlayerContext {
  lectureId: string
  lectureTitle: string
  durationMinutes: number | null
  moduleTitle: string
  subjectTitle: string
  batchTitle: string
  courseTitle: string
  action: LectureDeliveryAction | null
}

export interface StudentLiveClassroomAccess {
  lectureId: string
  hasLiveClassroom: boolean
  classEnded: boolean
  recordingId: string | null
  recordingStatus: string | null
}

type SubjectRow = {
  id: string
  title: string
  code: string | null
  description: string | null
  position: number
}

type ModuleRow = {
  id: string
  subject_id: string
  title: string
  description: string | null
  position: number
}

type LectureRow = {
  id: string
  module_id: string
  title: string
  description: string | null
  status: StudentLecture['status']
  delivery_mode: StudentLecture['deliveryMode']
  position: number
  scheduled_at: string | null
  duration_minutes: number | null
  release_at: string | null
}

type LearningResourceRow = {
  resource_id: string
  resource_scope: StudentLearningResource['scope']
  subject_id: string | null
  module_id: string | null
  lecture_id: string | null
  resource_kind: StudentLearningResource['kind']
  title: string
  description: string | null
  provider: StudentLearningResource['provider']
  action_url: string
  action_label: string
  file_name: string | null
  mime_type: string | null
  size_bytes: number | null
  resource_position: number
}

type DeliveryActionRow = {
  lecture_id: string
  action_kind: LectureDeliveryAction['actionKind']
  provider: LectureDeliveryAction['provider']
  action_url: string
  label: string
}

export async function loadBatchLearningContent(batchId: string): Promise<StudentSubject[]> {
  const client = requireSupabase()
  const { data: subjectData, error: subjectError } = await client
    .from('subjects')
    .select('id,title,code,description,position')
    .eq('batch_id', batchId)
    .eq('status', 'published')
    .order('position')
    .order('title')

  if (subjectError) throw subjectError
  const subjects = (subjectData ?? []) as SubjectRow[]
  if (subjects.length === 0) return []

  const subjectIds = subjects.map((subject) => subject.id)
  const { data: moduleData, error: moduleError } = await client
    .from('modules')
    .select('id,subject_id,title,description,position')
    .in('subject_id', subjectIds)
    .eq('status', 'published')
    .order('position')
    .order('title')

  if (moduleError) throw moduleError
  const modules = (moduleData ?? []) as ModuleRow[]
  const moduleIds = modules.map((module) => module.id)

  let lectures: LectureRow[] = []
  if (moduleIds.length > 0) {
    const { data: lectureData, error: lectureError } = await client
      .from('lectures')
      .select('id,module_id,title,description,status,delivery_mode,position,scheduled_at,duration_minutes,release_at')
      .in('module_id', moduleIds)
      .in('status', ['scheduled', 'live', 'published'])
      .order('position')
      .order('title')

    if (lectureError) throw lectureError
    lectures = (lectureData ?? []) as LectureRow[]
  }

  return subjects.map((subject) => ({
    id: subject.id,
    title: subject.title,
    code: subject.code,
    description: subject.description,
    position: subject.position,
    modules: modules
      .filter((module) => module.subject_id === subject.id)
      .map((module) => ({
        id: module.id,
        title: module.title,
        description: module.description,
        position: module.position,
        lectures: lectures
          .filter((lecture) => lecture.module_id === module.id)
          .map((lecture) => ({
            id: lecture.id,
            title: lecture.title,
            description: lecture.description,
            status: lecture.status,
            deliveryMode: lecture.delivery_mode,
            position: lecture.position,
            scheduledAt: lecture.scheduled_at,
            durationMinutes: lecture.duration_minutes,
            releaseAt: lecture.release_at,
          })),
      })),
  }))
}

export async function loadStudentLecturePlayerContext(
  batchId: string,
  lectureId: string,
): Promise<StudentLecturePlayerContext | null> {
  const { data, error } = await requireSupabase().rpc('get_student_lecture_player_context', {
    target_batch: batchId,
    target_lecture: lectureId,
  })
  if (error) throw error

  const row = (data as Array<{
    lecture_id: string
    lecture_title: string
    duration_minutes: number | null
    module_title: string
    subject_title: string
    batch_title: string
    course_title: string
    action_kind: 'join' | 'watch' | null
    provider: LectureDeliveryAction['provider'] | null
    action_url: string | null
    label: string | null
  }> | null)?.[0]
  if (!row) return null

  const action: LectureDeliveryAction | null = row.provider && row.action_kind
    ? {
      lectureId: row.lecture_id,
      actionKind: row.action_kind,
      provider: row.provider,
      actionUrl: row.action_url ?? '',
      label: row.label || (row.action_kind === 'watch' ? 'Watch recording' : 'Join live class'),
    }
    : null

  return {
    lectureId: row.lecture_id,
    lectureTitle: row.lecture_title,
    durationMinutes: row.duration_minutes,
    moduleTitle: row.module_title,
    subjectTitle: row.subject_title,
    batchTitle: row.batch_title,
    courseTitle: row.course_title,
    action,
  }
}

export async function loadBatchDeliveryActions(batchId: string): Promise<LectureDeliveryAction[]> {
  const { data, error } = await requireSupabase().rpc('get_batch_delivery_actions', {
    target_batch: batchId,
  })

  if (error) throw error

  return ((data ?? []) as DeliveryActionRow[]).map((row) => ({
    lectureId: row.lecture_id,
    actionKind: row.action_kind,
    provider: row.provider,
    actionUrl: row.action_url,
    label: row.label,
  }))
}


export async function loadBatchLectureVideoIds(batchId: string): Promise<string[]> {
  const { data, error } = await requireSupabase().rpc('get_batch_lecture_video_ids', { target_batch: batchId })
  if (error) throw error
  return ((data ?? []) as Array<{ lecture_id: string }>).map((row) => row.lecture_id)
}

export async function loadBatchLiveClassroomRecordingIds(batchId: string): Promise<Array<{ lectureId: string; recordingId: string }>> {
  const { data, error } = await requireSupabase().rpc('get_batch_live_classroom_recording_ids', { target_batch: batchId })
  if (error) throw error
  return ((data ?? []) as Array<{ lecture_id: string; recording_id: string }>).map((row) => ({
    lectureId: row.lecture_id,
    recordingId: row.recording_id,
  }))
}

type LiveClassroomAccessRow = {
  lecture_id: string
  has_live_classroom: boolean
  class_ended: boolean
  recording_id: string | null
  recording_status: string | null
}

export async function loadBatchLiveClassroomAccess(batchId: string): Promise<StudentLiveClassroomAccess[]> {
  const { data, error } = await requireSupabase().rpc('get_batch_live_classroom_access', {
    target_batch: batchId,
  })
  if (error) throw error
  return ((data ?? []) as LiveClassroomAccessRow[]).map((row) => ({
    lectureId: row.lecture_id,
    hasLiveClassroom: row.has_live_classroom,
    classEnded: row.class_ended,
    recordingId: row.recording_id,
    recordingStatus: row.recording_status,
  }))
}

type DrivePlaybackSessionMessage = {
  type: 'SET_DRIVE_SESSION' | 'CLEAR_DRIVE_SESSION' | 'PING_DRIVE_SESSION_WORKER'
  accessToken?: string
  publishableKey?: string
  supabaseUrl?: string
  expiresAt?: number
  cloudflarePlaybackUrl?: string
  cloudflareSupabaseFallback?: boolean
}

function configuredCloudflareSupabaseFallback(): boolean {
  return import.meta.env.VITE_CLOUDFLARE_SUPABASE_FALLBACK?.trim().toLowerCase() !== 'false'
}

function configuredCloudflarePlaybackUrl(): string | undefined {
  const value = import.meta.env.VITE_CLOUDFLARE_PLAYBACK_URL?.trim()
  if (!value) return undefined

  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('VITE_CLOUDFLARE_PLAYBACK_URL must be a valid HTTPS origin.')
  }
  const localDevelopment = ['localhost', '127.0.0.1'].includes(url.hostname)
  if (
    (url.protocol !== 'https:' && !(localDevelopment && url.protocol === 'http:'))
    || url.username
    || url.password
    || url.pathname !== '/'
    || url.search
    || url.hash
  ) {
    throw new Error('VITE_CLOUDFLARE_PLAYBACK_URL must be an HTTPS origin without a path.')
  }
  return url.origin
}

function postDrivePlaybackSession(worker: ServiceWorker, message: DrivePlaybackSessionMessage): Promise<void> {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel()
    const timeout = window.setTimeout(() => {
      channel.port1.close()
      reject(new Error('Secure recording session setup timed out.'))
    }, 5000)
    channel.port1.onmessage = (event: MessageEvent<{ ok?: boolean; error?: string; version?: number }>) => {
      window.clearTimeout(timeout)
      channel.port1.close()
      if (event.data?.ok && (message.type !== 'PING_DRIVE_SESSION_WORKER' || event.data.version === 4)) resolve()
      else reject(new Error(event.data?.error || 'This browser needs the latest secure playback worker.'))
    }
    worker.postMessage(message, [channel.port2])
  })
}

export async function syncStudentDrivePlaybackSession(
  accessToken: string | null,
  expiresAt?: number,
): Promise<void> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
  const worker = navigator.serviceWorker.controller
  if (!worker) return
  if (!accessToken) {
    await postDrivePlaybackSession(worker, { type: 'CLEAR_DRIVE_SESSION' })
    return
  }
  await postDrivePlaybackSession(worker, {
    type: 'SET_DRIVE_SESSION',
    accessToken,
    publishableKey: import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim(),
    supabaseUrl: import.meta.env.VITE_SUPABASE_URL?.trim(),
    expiresAt,
    cloudflarePlaybackUrl: configuredCloudflarePlaybackUrl(),
    cloudflareSupabaseFallback: configuredCloudflareSupabaseFallback(),
  })
}

async function loadStudentDrivePlaybackRoute(
  resourceType: 'lecture' | 'resource',
  resourceId: string,
): Promise<string> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    throw new Error('Secure Google Drive playback is not supported by this browser.')
  }
  if (!/^[0-9a-f-]{36}$/i.test(resourceId)) throw new Error('A valid resource ID is required.')

  const client = requireSupabase()
  const { data, error } = await client.auth.getSession()
  if (error || !data.session?.access_token) throw new Error('Sign in again to open this Drive file.')

  const registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' })
  await navigator.serviceWorker.ready

  const waitForControllerReplacement = async (previousWorker: ServiceWorker | null) => {
    await new Promise<void>((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange)
        reject(new Error('The secure Drive player could not update. Refresh the page and try again.'))
      }, 15_000)
      const finish = () => {
        const current = navigator.serviceWorker.controller
        if (!current || current === previousWorker) return
        window.clearTimeout(timeout)
        navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange)
        resolve()
      }
      const onControllerChange = () => finish()
      navigator.serviceWorker.addEventListener('controllerchange', onControllerChange)
      void registration.update().then(finish).catch((cause: unknown) => {
        window.clearTimeout(timeout)
        navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange)
        reject(cause)
      })
    })
  }

  let worker = navigator.serviceWorker.controller
  if (worker) {
    try {
      await postDrivePlaybackSession(worker, { type: 'PING_DRIVE_SESSION_WORKER' })
    } catch {
      worker = null
    }
  }
  if (!worker) {
    await waitForControllerReplacement(navigator.serviceWorker.controller)
    worker = navigator.serviceWorker.controller
    if (!worker) throw new Error('The secure Drive player could not take control of this page. Refresh and try again.')
    await postDrivePlaybackSession(worker, { type: 'PING_DRIVE_SESSION_WORKER' })
  }

  await postDrivePlaybackSession(worker, {
    type: 'SET_DRIVE_SESSION',
    accessToken: data.session.access_token,
    publishableKey: import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim(),
    supabaseUrl: import.meta.env.VITE_SUPABASE_URL?.trim(),
    expiresAt: data.session.expires_at,
    cloudflarePlaybackUrl: configuredCloudflarePlaybackUrl(),
    cloudflareSupabaseFallback: configuredCloudflareSupabaseFallback(),
  })

  return new URL(
    '/__sl-drive-playback/' + resourceType + '/' + encodeURIComponent(resourceId),
    window.location.origin,
  ).toString()
}

export async function loadStudentDriveRecordingPlayback(lectureId: string): Promise<string> {
  return loadStudentDrivePlaybackRoute('lecture', lectureId)
}

export async function loadStudentDriveResourcePlayback(resourceId: string): Promise<string> {
  return loadStudentDrivePlaybackRoute('resource', resourceId)
}

export async function loadStudentLectureVideoPlayback(batchId: string, lectureId: string): Promise<string | null> {
  const client = requireSupabase()
  const { data, error } = await client.rpc('get_lecture_video_playback', {
    target_batch: batchId,
    target_lecture: lectureId,
  })
  if (error) throw error
  const asset = (data as Array<{ bucket_id: string; object_path: string }> | null)?.[0]
  if (!asset) return null

  // Storage checks the private-object SELECT policy again when creating this signed URL.
  const { data: signed, error: signingError } = await client.storage
    .from(asset.bucket_id)
    .createSignedUrl(asset.object_path, 60 * 60)
  if (signingError) throw signingError
  return signed?.signedUrl ?? null
}

export async function loadBatchLearningResources(batchId: string): Promise<StudentLearningResource[]> {
  const client = requireSupabase()
  const [{ data, error }, { data: permissionRows, error: permissionError }] = await Promise.all([
    client.rpc('get_batch_learning_resources', { target_batch: batchId }),
    client.rpc('get_batch_learning_resource_download_flags', { target_batch: batchId }),
  ])

  if (error) throw error
  if (permissionError) throw permissionError

  const downloadableByResource = new Map(
    ((permissionRows ?? []) as Array<{ resource_id: string; downloadable: boolean }>)
      .map((row) => [row.resource_id, row.downloadable === true]),
  )

  return Promise.all(((data ?? []) as LearningResourceRow[]).map(async (row) => ({
    id: row.resource_id,
    scope: row.resource_scope,
    subjectId: row.subject_id,
    moduleId: row.module_id,
    lectureId: row.lecture_id,
    kind: row.resource_kind,
    title: row.title,
    description: row.description,
    provider: row.provider,
    actionUrl: row.provider === 'google_drive'
      ? await loadStudentDriveResourcePlayback(row.resource_id)
      : row.action_url,
    actionLabel: row.action_label,
    fileName: row.file_name,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    downloadable: downloadableByResource.get(row.resource_id) === true,
    position: row.resource_position,
  })))
}
