import {
  createContext,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react'
import type { Session } from '@supabase/supabase-js'
import { isSupabaseConfigured, supabase } from '../../services/supabase/client'
import { syncStudentDrivePlaybackSession } from '../courses/learningService'
import type { UserRole } from '../../types/domain'
import {
  loadAuthIdentity,
  signInWithPassword,
  signOutCurrentUser,
  signUpWithPassword,
} from './authService'
import type { AuthSnapshot, SignUpInput, SignUpResult } from './types'

export interface AuthContextValue extends AuthSnapshot {
  isConfigured: boolean
  signIn: (email: string, password: string) => Promise<void>
  signUp: (input: SignUpInput) => Promise<SignUpResult>
  signOut: () => Promise<void>
  refreshIdentity: () => Promise<void>
  hasRole: (role: UserRole) => boolean
  hasAnyRole: (roles: readonly UserRole[]) => boolean
}

export const AuthContext = createContext<AuthContextValue | null>(null)

const initialSnapshot: AuthSnapshot = {
  status: isSupabaseConfigured ? 'booting' : 'anonymous',
  session: null,
  identity: null,
  error: null,
}

export function AuthProvider({ children }: PropsWithChildren) {
  const [snapshot, setSnapshot] = useState<AuthSnapshot>(initialSnapshot)
  const snapshotRef = useRef<AuthSnapshot>(initialSnapshot)
  const loadSequence = useRef(0)
  const authEventSeen = useRef(false)

  const publishSnapshot = useCallback((next: AuthSnapshot) => {
    snapshotRef.current = next
    setSnapshot(next)
  }, [])

  /**
   * Refreshing a Supabase access token is not a new login.
   *
   * Supabase emits TOKEN_REFRESHED when a background tab becomes active and
   * its session is refreshed. Keep the existing authenticated snapshot in
   * place for the same user, otherwise RequireAuth unmounts the whole page
   * while identity is reloaded, which looks like a page refresh and destroys
   * in-memory form/navigation state.
   */
  const hydrateSession = useCallback(async (
    session: Session | null,
    forceIdentityRefresh = false,
  ) => {
    const sequence = ++loadSequence.current
    const current = snapshotRef.current

    if (!session) {
      if (current.status === 'anonymous' && !current.session && !current.identity) return
      publishSnapshot({
        status: 'anonymous',
        session: null,
        identity: null,
        error: null,
      })
      return
    }

    const sameUser = current.identity?.userId === session.user.id || current.session?.user.id === session.user.id

    if (sameUser && current.identity) {
      // Update the tokens while retaining the current page and identity.
      publishSnapshot({
        ...current,
        session,
        error: null,
      })
      if (!forceIdentityRefresh) return
    } else {
      // Keep the previous identity only when it belongs to this exact user.
      // A different login must never inherit the previous account's roles or page.
      const identityBelongsToSession = current.identity?.userId === session.user.id
      publishSnapshot({
        status: identityBelongsToSession ? current.status : 'booting',
        session,
        identity: identityBelongsToSession ? current.identity : null,
        error: null,
      })
    }

    try {
      const identity = await loadAuthIdentity(session.user)
      if (sequence !== loadSequence.current) return

      publishSnapshot({
        status:
          identity.profile?.accountStatus === 'suspended'
            ? 'suspended'
            : 'authenticated',
        session,
        identity,
        error: null,
      })
    } catch (error) {
      if (sequence !== loadSequence.current) return

      const latest = snapshotRef.current
      if (sameUser && latest.identity?.userId === session.user.id) {
        // A temporary network/profile refresh failure must not sign out or
        // unmount an already-authenticated user's active page.
        publishSnapshot({
          ...latest,
          session,
          error: error instanceof Error ? error.message : 'Unable to refresh account.',
        })
        return
      }

      publishSnapshot({
        status: 'anonymous',
        session: null,
        identity: null,
        error: error instanceof Error ? error.message : 'Unable to load account.',
      })
    }
  }, [publishSnapshot])

  useEffect(() => {
    if (!supabase) return

    let active = true

    const { data } = supabase.auth.onAuthStateChange((event, session) => {
      if (!active) return
      authEventSeen.current = true

      // A transient failed token refresh must not blank an existing signed-in page.
      // Supabase will emit SIGNED_OUT separately if the session is actually ended.
      if (event === 'TOKEN_REFRESHED' && !session && snapshotRef.current.identity) return

      // Leave Supabase's auth callback before running profile queries. The
      // Supabase client holds an internal auth lock while this callback runs.
      window.setTimeout(() => {
        if (!active) return
        void syncStudentDrivePlaybackSession(session?.access_token ?? null, session?.expires_at).catch(() => undefined)
        // Only a profile update needs rehydration. Token refresh and repeated
        // signed-in notifications update the token but keep the page mounted.
        void hydrateSession(session, event === 'USER_UPDATED')
      }, 0)
    })

    void supabase.auth.getSession().then(({ data: sessionData, error }) => {
      if (!active || authEventSeen.current) return

      if (error) {
        publishSnapshot({
          status: 'anonymous',
          session: null,
          identity: null,
          error: error.message,
        })
        return
      }

      void hydrateSession(sessionData.session)
    }).catch((error: unknown) => {
      if (!active || authEventSeen.current) return
      publishSnapshot({
        status: 'anonymous',
        session: null,
        identity: null,
        error: error instanceof Error ? error.message : 'Unable to restore session.',
      })
    })

    return () => {
      active = false
      loadSequence.current += 1
      data.subscription.unsubscribe()
    }
  }, [hydrateSession, publishSnapshot])

  const signIn = useCallback(
    async (email: string, password: string) => {
      publishSnapshot({ ...snapshotRef.current, error: null })
      const session = await signInWithPassword(email.trim(), password)
      await hydrateSession(session, true)
    },
    [hydrateSession, publishSnapshot],
  )

  const signUp = useCallback(
    async (input: SignUpInput): Promise<SignUpResult> => {
      publishSnapshot({ ...snapshotRef.current, error: null })
      const session = await signUpWithPassword({
        ...input,
        email: input.email.trim(),
        fullName: input.fullName.trim(),
        phone: input.phone?.trim() || undefined,
      })
      await hydrateSession(session, true)

      return {
        requiresEmailConfirmation: !session,
      }
    },
    [hydrateSession, publishSnapshot],
  )

  const signOut = useCallback(async () => {
    await signOutCurrentUser()
    await hydrateSession(null)
  }, [hydrateSession])

  const refreshIdentity = useCallback(async () => {
    const session = snapshotRef.current.session
    if (!session) return
    await hydrateSession(session, true)
  }, [hydrateSession])

  const hasRole = useCallback(
    (role: UserRole) => snapshot.identity?.roles.includes(role) ?? false,
    [snapshot.identity],
  )

  const hasAnyRole = useCallback(
    (roles: readonly UserRole[]) => roles.some(hasRole),
    [hasRole],
  )

  const value = useMemo<AuthContextValue>(
    () => ({
      ...snapshot,
      isConfigured: isSupabaseConfigured,
      signIn,
      signUp,
      signOut,
      refreshIdentity,
      hasRole,
      hasAnyRole,
    }),
    [snapshot, signIn, signUp, signOut, refreshIdentity, hasRole, hasAnyRole],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
