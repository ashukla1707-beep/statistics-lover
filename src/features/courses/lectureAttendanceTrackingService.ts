import { requireSupabase } from '../../services/supabase/client'

export interface LectureVideoAttendanceSession {
  sessionToken: string
  watchedSeconds: number
  maxPositionSeconds: number
  durationSeconds: number
  completed: boolean
}

export interface LectureVideoAttendanceProgress {
  watchedSeconds: number
  durationSeconds: number
  completionPercent: number
  completed: boolean
  newlyCompleted: boolean
}

type SessionRow = { session_token: string; watched_seconds: number; max_position_seconds: number; duration_seconds: number; completed: boolean }
type ProgressRow = { watched_seconds: number; duration_seconds: number; completion_percent: number; completed: boolean; newly_completed: boolean }

export async function startLectureVideoAttendance(batchId: string, lectureId: string): Promise<LectureVideoAttendanceSession> {
  const { data, error } = await requireSupabase().rpc('start_lecture_video_attendance', { target_batch: batchId, target_lecture: lectureId })
  if (error) throw error
  const row = (data as SessionRow[] | null)?.[0]
  if (!row?.session_token) throw new Error('The attendance session could not be initialized.')
  return { sessionToken: row.session_token, watchedSeconds: Number(row.watched_seconds), maxPositionSeconds: Number(row.max_position_seconds), durationSeconds: Number(row.duration_seconds), completed: Boolean(row.completed) }
}

export async function heartbeatLectureVideoAttendance(batchId: string, lectureId: string, sessionToken: string, positionSeconds: number, isPlaying: boolean): Promise<LectureVideoAttendanceProgress> {
  const { data, error } = await requireSupabase().rpc('heartbeat_lecture_video_attendance', {
    target_batch: batchId, target_lecture: lectureId, target_session_token: sessionToken,
    target_position_seconds: positionSeconds, target_is_playing: isPlaying,
  })
  if (error) throw error
  const row = (data as ProgressRow[] | null)?.[0]
  if (!row) throw new Error('The attendance progress could not be saved.')
  return { watchedSeconds: Number(row.watched_seconds), durationSeconds: Number(row.duration_seconds), completionPercent: Number(row.completion_percent), completed: Boolean(row.completed), newlyCompleted: Boolean(row.newly_completed) }
}
