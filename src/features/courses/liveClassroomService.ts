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
  canManageRecording?: boolean
  recordingState?: 'starting' | 'recording' | 'processing' | null
  error?: string
}

export async function getLiveClassroomState(
  lectureId: string,
  issueToken = false,
): Promise<LiveClassroomState> {
  const supabase = requireSupabase()

  // The app may still hold an access token for an Auth session that has
  // since been revoked/deleted. Refresh first so the Edge Function receives
  // a JWT tied to a currently valid Supabase Auth session.
  const { data: refreshed, error: refreshError } = await supabase.auth.refreshSession()
  const session = refreshed.session
  if (refreshError || !session?.access_token) {
    throw new Error('Your login session has expired. Please sign out and sign in again before joining the live classroom.')
  }

  const { data, error } = await supabase.functions.invoke('livekit-token', {
    body: { lectureId, issueToken },
    headers: {
      Authorization: `Bearer ${session.access_token}`,
    },
  })

  if (error) {
    const context = error.context
    let message = error.message
    if (context instanceof Response) {
      try {
        const payload = await context.clone().json() as { error?: string; msg?: string }
        message = payload.error || payload.msg || message
      } catch {
        // Keep the SDK message when the response is not JSON.
      }
    }
    throw new Error(message)
  }

  return data as LiveClassroomState
}
