import { useEffect, useRef } from 'react'
import { useLocation } from 'react-router-dom'

export function RouteFocus() {
  const { pathname, search, hash, state } = useLocation()
  const previousRoute = useRef(`${pathname}${search}`)

  useEffect(() => {
    const nextRoute = `${pathname}${search}`
    const routeChanged = previousRoute.current !== nextRoute
    const preserveRestoredPosition = Boolean((state as { restoreScroll?: boolean } | null)?.restoreScroll)
    previousRoute.current = nextRoute

    const frame = window.requestAnimationFrame(() => {
      if (routeChanged && !preserveRestoredPosition) {
        if (hash) {
          const targetId = decodeURIComponent(hash.slice(1))
          document.getElementById(targetId)?.scrollIntoView({ block: 'start', behavior: 'instant' })
        } else {
          // Every in-app route starts at its own top, never at the previous page's scroll offset.
          window.scrollTo({ left: 0, top: 0, behavior: 'instant' })
        }
      }
      document.getElementById('main-content')?.focus({ preventScroll: true })
    })

    return () => window.cancelAnimationFrame(frame)
  }, [pathname, search, hash, state])

  return null
}
