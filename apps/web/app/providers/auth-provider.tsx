'use client'

import { useState, useEffect, useRef } from 'react'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { useAuthStore, watchSignedOutElsewhere } from '@/app/stores/use-auth-store'

const DEGRADED_RETRY_INTERVAL_MS = 60_000 // retry billing every 60s in degraded mode

function LoadingSpinner() {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-[rgb(var(--background))]">
      <div className="flex h-12 w-12 items-center justify-center rounded-xl">
        <span className="h-11 w-11 bg-contain bg-center bg-no-repeat" style={{ backgroundImage: "url('/logo-shield.svg')" }} aria-hidden="true" />
      </div>
      <div className="flex flex-col items-center gap-2">
        <span className="text-sm font-semibold tracking-[-0.04em]">
          <span className="text-[rgb(var(--primary))]">app.</span><span className="text-[rgb(var(--foreground))]">silentsuite</span><span className="text-[rgb(var(--primary))]">.io</span>
        </span>
        <div className="flex items-center gap-2">
          <div className="h-1.5 w-1.5 animate-pulse rounded-full bg-[rgb(var(--primary))]" />
          <span className="text-xs text-[rgb(var(--muted))]">Decrypting your workspace...</span>
        </div>
      </div>
    </div>
  )
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const restoreSession = useAuthStore((s) => s.restoreSession)
  const fetchSubscription = useAuthStore((s) => s.fetchSubscription)
  const retryBillingConnection = useAuthStore((s) => s.retryBillingConnection)
  const isDegraded = useAuthStore((s) => s.isDegraded())
  const desktopCheckAt = useAuthStore((s) => s.desktopCheckAt)
  const [isInitialized, setIsInitialized] = useState(false)
  const retryTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)

  useEffect(() => {
    restoreSession()
      .then(() => fetchSubscription())
      .finally(() => setIsInitialized(true))
  }, [restoreSession, fetchSubscription])

  // A logout in another tab ends this tab's account too.
  useEffect(() => watchSignedOutElsewhere(), [])

  useEffect(() => {
    if (!isDesktopBundle || desktopCheckAt == null) return
    const check = () => { void fetchSubscription() }
    const onVisibility = () => { if (document.visibilityState === 'visible') check() }
    const timer = setTimeout(check, Math.min(Math.max(0, desktopCheckAt - Date.now()), 2_147_483_647))
    window.addEventListener('focus', check)
    window.addEventListener('pageshow', check)
    window.addEventListener('online', check)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('focus', check)
      window.removeEventListener('pageshow', check)
      window.removeEventListener('online', check)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [desktopCheckAt, fetchSubscription])

  // Auto-retry billing connection when in degraded mode
  useEffect(() => {
    if (!isDesktopBundle && isDegraded && isInitialized) {
      retryTimerRef.current = setInterval(() => {
        retryBillingConnection()
      }, DEGRADED_RETRY_INTERVAL_MS)
    }
    return () => {
      if (retryTimerRef.current) {
        clearInterval(retryTimerRef.current)
        retryTimerRef.current = null
      }
    }
  }, [isDegraded, isInitialized, retryBillingConnection])

  if (!isInitialized) {
    return <LoadingSpinner />
  }

  return <>{children}</>
}
