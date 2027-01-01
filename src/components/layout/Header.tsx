import { useEffect, useRef, useState } from 'react'
import brandLogo from '../../assets/statistics-lover-logo-clean.jpg'
import { Link, useLocation } from 'react-router-dom'
import { navigationItems, siteConfig } from '../../config/site'
import { useAuth } from '../../features/auth'
import { loadNotificationSummary } from '../../features/communications/announcementService'

const menuFocusableSelector = 'a[href],button:not([disabled]),[tabindex]:not([tabindex="-1"])'
const NOTIFICATION_UPDATE_EVENT = 'statistics-lover:notifications-updated'

export function Header() {
  const [isMenuOpen, setIsMenuOpen] = useState(false)
  const [unreadCount, setUnreadCount] = useState(0)
  const menuToggleRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLElement>(null)
  const { status, hasAnyRole } = useAuth()
  const location = useLocation()

  const closeMenu = () => {
    setIsMenuOpen(false)
    menuToggleRef.current?.focus({ preventScroll: true })
  }

  useEffect(() => {
    if (status !== 'authenticated') return

    let active = true
    let loadingSummary = false

    const refreshUnreadCount = async () => {
      if (loadingSummary) return
      loadingSummary = true
      try {
        const summary = await loadNotificationSummary()
        if (active) setUnreadCount(summary.unreadCount)
      } catch {
        // Keep the last known count if a transient refresh fails.
      } finally {
        loadingSummary = false
      }
    }

    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') void refreshUnreadCount()
    }

    void refreshUnreadCount()
    const interval = window.setInterval(refreshWhenVisible, 60_000)
    window.addEventListener('focus', refreshWhenVisible)
    window.addEventListener(NOTIFICATION_UPDATE_EVENT, refreshWhenVisible)
    document.addEventListener('visibilitychange', refreshWhenVisible)

    return () => {
      active = false
      window.clearInterval(interval)
      window.removeEventListener('focus', refreshWhenVisible)
      window.removeEventListener(NOTIFICATION_UPDATE_EVENT, refreshWhenVisible)
      document.removeEventListener('visibilitychange', refreshWhenVisible)
    }
  }, [status, location.pathname])

  useEffect(() => {
    if (!isMenuOpen) return

    const scrollY = window.scrollY
    const body = document.body
    const previousBodyStyles = {
      position: body.style.position,
      top: body.style.top,
      left: body.style.left,
      right: body.style.right,
      width: body.style.width,
      overflow: body.style.overflow,
    }

    // Fixed-body locking also prevents background movement in iOS Safari.
    body.style.position = 'fixed'
    body.style.top = `-${scrollY}px`
    body.style.left = '0'
    body.style.right = '0'
    body.style.width = '100%'
    body.style.overflow = 'hidden'

    const focusableItems = () => Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>(menuFocusableSelector) ?? [],
    ).filter((item) => item.getClientRects().length > 0 && window.getComputedStyle(item).visibility !== 'hidden')

    const firstFrame = window.requestAnimationFrame(() => {
      focusableItems()[0]?.focus({ preventScroll: true })
    })

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setIsMenuOpen(false)
        menuToggleRef.current?.focus({ preventScroll: true })
        return
      }

      if (event.key !== 'Tab') return
      const items = focusableItems()
      if (!items.length) {
        event.preventDefault()
        return
      }

      const first = items[0]
      const last = items[items.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }

    document.addEventListener('keydown', onKeyDown)
    return () => {
      window.cancelAnimationFrame(firstFrame)
      document.removeEventListener('keydown', onKeyDown)
      Object.assign(body.style, previousBodyStyles)
      window.scrollTo({ left: 0, top: scrollY, behavior: 'instant' })
    }
  }, [isMenuOpen])

  const canManageAcademics = status === 'authenticated' && hasAnyRole(['content_manager', 'admin', 'owner'])
  const canManageEnrollments = status === 'authenticated' && hasAnyRole(['admin', 'owner'])
  const visibleUnreadCount = status === 'authenticated' ? unreadCount : 0
  const accountTarget = status === 'authenticated'
    ? '/dashboard'
    : status === 'suspended'
      ? '/account-suspended'
      : '/login'
  const accountLabel = status === 'authenticated'
    ? 'Dashboard'
    : status === 'suspended'
      ? 'Account'
      : 'Student Login'

  return (
    <header className="site-header">
      <div className="container header-inner">
        <Link className="brand" to="/" onClick={closeMenu} aria-label="Statistics Lover home">
          <img className="brand-logo" src={brandLogo} alt="Statistics Lover logo" width="52" height="52" decoding="async" fetchPriority="high" />
          <span className="brand-copy">
            <strong>{siteConfig.name}</strong>
            <small>{siteConfig.tagline}</small>
          </span>
        </Link>

        <button
          ref={menuToggleRef}
          className={`menu-toggle ${isMenuOpen ? 'is-open' : ''}`}
          type="button"
          aria-expanded={isMenuOpen}
          aria-controls="primary-navigation"
          aria-label={isMenuOpen ? 'Close navigation' : 'Open navigation'}
          onClick={() => setIsMenuOpen((open) => !open)}
        >
          {isMenuOpen ? (
            <svg className="menu-toggle-icon is-close" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M6.5 6.5L17.5 17.5M17.5 6.5L6.5 17.5" />
            </svg>
          ) : (
            <svg className="menu-toggle-icon is-menu" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M4 6.5H17.5M4 12H14.5M4 17.5H17.5" />
              <circle cx="19.5" cy="12" r="1.5" />
            </svg>
          )}
        </button>

        <div
          className={`mobile-nav-backdrop ${isMenuOpen ? 'is-open' : ''}`}
          aria-hidden="true"
          onClick={closeMenu}
        />

        <nav
          ref={menuRef}
          id="primary-navigation"
          className={`primary-nav ${isMenuOpen ? 'is-open' : ''}`}
          aria-label="Primary navigation"
        >
          <div className="mobile-nav-heading">
            <div className="mobile-nav-heading-copy">
              <span>STATISTICS LOVER</span>
              <strong>Explore</strong>
              <small>Choose where you want to go next</small>
            </div>
          </div>
          <Link to="/store" onClick={closeMenu}>Courses</Link>
          {status === 'authenticated' ? (
            <>
              <Link to="/orders" onClick={closeMenu}>My Orders</Link>
              <Link
                className="notification-nav-link"
                to="/notifications"
                onClick={closeMenu}
                aria-label={visibleUnreadCount > 0 ? `Notifications, ${visibleUnreadCount} unread` : 'Notifications'}
              >
                Notifications
                {visibleUnreadCount > 0 && <span className="notification-nav-badge" aria-hidden="true">{visibleUnreadCount > 99 ? '99+' : visibleUnreadCount}</span>}
              </Link>
              <Link to="/" onClick={closeMenu}>Home</Link>
            </>
          ) : (
            navigationItems.map((item) => (
              <Link key={item.href} to={`/${item.href}`} onClick={closeMenu}>
                {item.label}
              </Link>
            ))
          )}
          {canManageAcademics && <Link to="/admin/overview" onClick={closeMenu}>Admin</Link>}
          {canManageAcademics && <Link to="/admin/content" onClick={closeMenu}>Content</Link>}
          {canManageEnrollments && <Link to="/admin/enrollments" onClick={closeMenu}>Enrollments</Link>}
          <Link className="button button-small" to={accountTarget} onClick={closeMenu}>
            {accountLabel}
          </Link>
        </nav>
      </div>
    </header>
  )
}
