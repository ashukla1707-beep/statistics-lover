type FullscreenDocumentElement = HTMLElement & {
  webkitRequestFullscreen?: () => Promise<void> | void
}

/**
 * Must be called synchronously from the user's Watch recording click.
 * Fullscreen permission is tied to the transient user gesture, so requesting
 * it after the destination player has finished loading is too late.
 */
export function requestPlaybackFullscreenFromGesture() {
  if (typeof document === 'undefined' || document.fullscreenElement) return

  const root = document.documentElement as FullscreenDocumentElement
  try {
    const request = typeof root.requestFullscreen === 'function'
      ? root.requestFullscreen({ navigationUI: 'hide' })
      : root.webkitRequestFullscreen?.()

    if (request && typeof request.then === 'function') {
      void request.catch(() => {
        // Browsers without document-level fullscreen keep the responsive
        // inline player; they must not block navigation or playback.
      })
    }
  } catch {
    // Unsupported/blocked fullscreen is a graceful inline-player fallback.
  }
}

let pendingRecordingVideoFullscreen = false

/** Arm the recording route to request fullscreen on the actual video element.
 * The destination video is mounted synchronously with flushSync from the
 * Watch click, so the request still runs inside the original user gesture. */
export function armNativeVideoFullscreenFromGesture() {
  pendingRecordingVideoFullscreen = true
}

/** Consumed by the destination video ref during the same synchronous click. */
export function consumeNativeVideoFullscreenGesture() {
  if (!pendingRecordingVideoFullscreen) return false
  pendingRecordingVideoFullscreen = false
  return true
}

export const armRecordingVideoFullscreenFromGesture = armNativeVideoFullscreenFromGesture
export const consumeRecordingVideoFullscreenGesture = consumeNativeVideoFullscreenGesture
