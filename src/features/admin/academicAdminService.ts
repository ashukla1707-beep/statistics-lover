import { requireSupabase } from '../../services/supabase/client'

export type CourseStatus = 'draft' | 'published' | 'archived'
export type BatchStatus = 'draft' | 'scheduled' | 'active' | 'completed' | 'archived'

export interface ManagedCourse {
  id: string
  slug: string
  code: string | null
  title: string
  shortDescription: string | null
  description: string | null
  status: CourseStatus
  publishedAt: string | null
  updatedAt: string
}

export interface ManagedBatch {
  id: string
  courseId: string
  slug: string
  code: string | null
  title: string
  description: string | null
  status: BatchStatus
  startsOn: string | null
  endsOn: string | null
  updatedAt: string
}
 
export interface ManagedBatchDeletePreview {
  batchId: string
  batchTitle: string
  batchStatus: BatchStatus
  endsOn: string | null
  coursePreserved: boolean
  studentProfilesPreserved: boolean
  questionBankPreserved: boolean
  questionBankLinksWillBeDetached: number
  crossBatchReferencesBlockingDeletion: number
  externalOrdersBlockingDeletion: number
  counts: {
    tests: number
    schedules: number
    testSections: number
    testQuestionPlacements: number
    attempts: number
    attemptQuestionSnapshots: number
    attemptAnswers: number
    attemptOptions: number
    enrollments: number
    assignments: number
    assignmentSubmissions: number
    assignmentAttachments: number
    announcements: number
    notificationOutbox: number
    inAppNotifications: number
    learningResources: number
    learningResourceSources: number
    teacherAssignments: number
    batchOffers: number
    commerceOrders: number
    commercePayments: number
    commerceReceipts: number
    commerceSandboxOrders: number
    lectureAttendance: number
    lectureDeliverySources: number
    lectureVideoAssets: number
    lectures: number
    modules: number
    subjects: number
    studentsAffected: number
    questionBankQuestionsPreserved: number
  }
}

export interface ManagedBatchDeleteResult {
  deleted: boolean
  batchId: string
  batchTitle: string
  deletionId: string
  counts: ManagedBatchDeletePreview['counts']
  questionBankQuestionsPreserved: number
  crossBatchReferencesBlockingDeletion: number
  storageCleanupPending: number
}

export interface BatchStorageCleanupResult {
  cleaned: number
  pending: number
}

export interface CourseInput {
  slug: string
  code?: string
  title: string
  shortDescription?: string
  description?: string
  status: CourseStatus
}

export interface BatchInput {
  courseId: string
  slug: string
  code?: string
  title: string
  description?: string
  status: BatchStatus
  startsOn?: string
  endsOn?: string
}

type CourseRow = {
  id: string
  slug: string
  code: string | null
  title: string
  short_description: string | null
  description: string | null
  status: CourseStatus
  published_at: string | null
  updated_at: string
}

type BatchRow = {
  id: string
  course_id: string
  slug: string
  code: string | null
  title: string
  description: string | null
  status: BatchStatus
  starts_on: string | null
  ends_on: string | null
  updated_at: string
}

const courseColumns = 'id, slug, code, title, short_description, description, status, published_at, updated_at'
const batchColumns = 'id, course_id, slug, code, title, description, status, starts_on, ends_on, updated_at'

function mapCourse(row: CourseRow): ManagedCourse {
  return {
    id: row.id,
    slug: row.slug,
    code: row.code,
    title: row.title,
    shortDescription: row.short_description,
    description: row.description,
    status: row.status,
    publishedAt: row.published_at,
    updatedAt: row.updated_at,
  }
}

function mapBatch(row: BatchRow): ManagedBatch {
  return {
    id: row.id,
    courseId: row.course_id,
    slug: row.slug,
    code: row.code,
    title: row.title,
    description: row.description,
    status: row.status,
    startsOn: row.starts_on,
    endsOn: row.ends_on,
    updatedAt: row.updated_at,
  }
}

function nullable(value?: string) {
  const normalized = value?.trim()
  return normalized ? normalized : null
}

export async function listManagedCourses(): Promise<ManagedCourse[]> {
  const client = requireSupabase()
  const { data, error } = await client
    .from('courses')
    .select(courseColumns)
    .order('updated_at', { ascending: false })

  if (error) throw error
  return ((data ?? []) as CourseRow[]).map(mapCourse)
}

export async function createManagedCourse(input: CourseInput): Promise<ManagedCourse> {
  const client = requireSupabase()
  const { data, error } = await client
    .from('courses')
    .insert({
      slug: input.slug.trim(),
      code: nullable(input.code),
      title: input.title.trim(),
      short_description: nullable(input.shortDescription),
      description: nullable(input.description),
      status: input.status,
      published_at: input.status === 'published' ? new Date().toISOString() : null,
    })
    .select(courseColumns)
    .single()

  if (error) throw error
  return mapCourse(data as CourseRow)
}

export async function updateManagedCourse(
  courseId: string,
  input: CourseInput,
  existingPublishedAt: string | null,
): Promise<ManagedCourse> {
  const client = requireSupabase()
  const { data, error } = await client
    .from('courses')
    .update({
      slug: input.slug.trim(),
      code: nullable(input.code),
      title: input.title.trim(),
      short_description: nullable(input.shortDescription),
      description: nullable(input.description),
      status: input.status,
      published_at: input.status === 'published'
        ? existingPublishedAt ?? new Date().toISOString()
        : null,
    })
    .eq('id', courseId)
    .select(courseColumns)
    .single()

  if (error) throw error
  return mapCourse(data as CourseRow)
}

export async function deleteManagedCourse(courseId: string): Promise<void> {
  const client = requireSupabase()
  const { error } = await client.from('courses').delete().eq('id', courseId)
  if (error) throw error
}

export async function listManagedBatches(courseId: string): Promise<ManagedBatch[]> {
  const client = requireSupabase()
  const { data, error } = await client
    .from('batches')
    .select(batchColumns)
    .eq('course_id', courseId)
    .order('updated_at', { ascending: false })

  if (error) throw error
  return ((data ?? []) as BatchRow[]).map(mapBatch)
}

export async function createManagedBatch(input: BatchInput): Promise<ManagedBatch> {
  const client = requireSupabase()
  const { data, error } = await client
    .from('batches')
    .insert({
      course_id: input.courseId,
      slug: input.slug.trim(),
      code: nullable(input.code),
      title: input.title.trim(),
      description: nullable(input.description),
      status: input.status,
      starts_on: nullable(input.startsOn),
      ends_on: nullable(input.endsOn),
    })
    .select(batchColumns)
    .single()

  if (error) throw error
  return mapBatch(data as BatchRow)
}

export async function updateManagedBatch(batchId: string, input: BatchInput): Promise<ManagedBatch> {
  const client = requireSupabase()
  const { data, error } = await client
    .from('batches')
    .update({
      course_id: input.courseId,
      slug: input.slug.trim(),
      code: nullable(input.code),
      title: input.title.trim(),
      description: nullable(input.description),
      status: input.status,
      starts_on: nullable(input.startsOn),
      ends_on: nullable(input.endsOn),
    })
    .eq('id', batchId)
    .select(batchColumns)
    .single()

  if (error) throw error
  return mapBatch(data as BatchRow)
}

export async function getManagedBatchDeletePreview(
  batchId: string,
): Promise<ManagedBatchDeletePreview> {
  const { data, error } = await requireSupabase().rpc('get_managed_batch_delete_preview', {
    target_batch: batchId,
  })

  if (error) throw error
  if (!data || typeof data !== 'object') {
    throw new Error('The batch deletion preview could not be loaded.')
  }
  return data as ManagedBatchDeletePreview
}

export async function deleteManagedBatch(batchId: string): Promise<ManagedBatchDeleteResult> {
  const { data, error } = await requireSupabase().rpc('delete_managed_batch', {
    target_batch: batchId,
  })

  if (error) throw error
  if (!data || typeof data !== 'object' || !('deleted' in data) || data.deleted !== true) {
    throw new Error('The database did not confirm that the batch was deleted.')
  }
  return data as ManagedBatchDeleteResult
}

type BatchStorageCleanupItem = {
  id: string
  bucket_id: string
  object_path: string
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error && 'message' in error && typeof error.message === 'string') {
    return error.message
  }
  return 'Storage cleanup failed.'
}

export async function processPendingBatchStorageCleanup(): Promise<BatchStorageCleanupResult> {
  const client = requireSupabase()
  const { data, error } = await client.rpc('get_pending_batch_storage_cleanup_items')
  if (error) throw error

  const items = (data ?? []) as BatchStorageCleanupItem[]
  if (items.length === 0) return { cleaned: 0, pending: 0 }

  const groups = new Map<string, BatchStorageCleanupItem[]>()
  for (const item of items) {
    const group = groups.get(item.bucket_id) ?? []
    group.push(item)
    groups.set(item.bucket_id, group)
  }

  let cleaned = 0
  let pending = 0

  for (const [bucketId, bucketItems] of groups) {
    // Keep each Storage request bounded for large batches.
    for (let offset = 0; offset < bucketItems.length; offset += 100) {
      const chunk = bucketItems.slice(offset, offset + 100)
      const ids = chunk.map((item) => item.id)
      const paths = chunk.map((item) => item.object_path)

      const { error: removeError } = await client.storage.from(bucketId).remove(paths)
      if (removeError) {
        const { error: markError } = await client.rpc('fail_batch_storage_cleanup', {
          target_items: ids,
          target_error: messageOf(removeError),
        })
        if (markError) throw markError
        pending += chunk.length
        continue
      }

      const { data: completed, error: completeError } = await client.rpc('complete_batch_storage_cleanup', {
        target_items: ids,
      })
      if (completeError) throw completeError
      cleaned += Number(completed ?? 0)
    }
  }

  const { data: remaining, error: remainingError } = await client.rpc('get_pending_batch_storage_cleanup_items')
  if (remainingError) throw remainingError

  return {
    cleaned,
    pending: ((remaining ?? []) as BatchStorageCleanupItem[]).length,
  }
}
