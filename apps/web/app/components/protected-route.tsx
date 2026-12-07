'use client'

import { useEffect, useState } from 'react'
import { useRouter, usePathname } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { androidBoundAccount, checkAndroidSession, isAndroidBundle } from '@/app/lib/android-bundle'

export function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const t = useTranslations('SharedAccess')
  const { isAuthenticated, isLoading } = useAuthStore()
  const email = useAuthStore((s) => s.user?.email)
  const invalidateAndroidSession = useAuthStore((s) => s.invalidateAndroidSession)
  const restoreSession = useAuthStore((s) => s.restoreSession)
  const fetchSubscription = useAuthStore((s) => s.fetchSubscription)
  const [retrying, setRetrying] = useState(false)
  // Inside the Android app a session is shown only for the account the view was
  // opened for, however it was restored. While the session's account is not
  // known it stays hidden and signed in; only a confirmed other account is signed out.
  const androidSession = isAndroidBundle && isAuthenticated ? checkAndroidSession(email, androidBoundAccount()) : 'allowed'

  useEffect(() => {
    if (androidSession === 'mismatch') void invalidateAndroidSession()
  }, [androidSession, invalidateAndroidSession])
  const router = useRouter()
  const pathname = usePathname()

  useEffect(() => {
    if (!isLoading && !isAuthenticated) {
      router.replace(`/login?returnTo=${encodeURIComponent(pathname)}`)
    }
  }, [isAuthenticated, isLoading, router, pathname])

  if (!isAuthenticated || androidSession === 'mismatch') return null
  if (androidSession === 'unknown' || (isAndroidBundle && retrying)) {
    const retry = async () => {
      if (retrying || isLoading) return
      setRetrying(true)
      try {
        await restoreSession()
        await fetchSubscription()
      } finally {
        setRetrying(false)
      }
    }
    return (
      <div className="p-6 text-center text-sm text-[rgb(var(--muted))]">
        <p role="status">{t('accountUnconfirmed')}</p>
        <button
          type="button"
          onClick={() => { void retry() }}
          disabled={retrying || isLoading}
          className="mt-3 min-h-11 rounded-lg border border-current px-4 font-medium text-[rgb(var(--foreground))] disabled:opacity-50"
        >
          {retrying || isLoading ? t('retrying') : t('retry')}
        </button>
      </div>
    )
  }
  return <>{children}</>
}
