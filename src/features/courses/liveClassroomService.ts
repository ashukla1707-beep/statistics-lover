import { requireSupabase } from '../../services/supabase/client'

export type LiveClassroomState = {
  state: 'scheduled' | 'open' | 'ended' | 'unavailable'
  lectureId: string
  lectureTitle?: string
  scheduledAt?: string
  joinOpensAt?: string
  endsAt?: string
  minutesUntilOpen?: number
  roomName?: string
  serverUrl?: string
  participantToken?: string
  participantName?: string
  error?: string
}

export async function getLiveClassroomState(
  lectureId: string,
  issueToken = false,
): Promise<LiveClassroomState> {
  const { data, error } = await requireSupabase().functions.invoke('livekit-token', {
    body: { lectureId, issueToken },
  })
  if (error) throw error
  return data as LiveClassroomState
}
