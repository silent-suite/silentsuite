'use client'

import { useEffect } from 'react'
import { useRouter, usePathname } from 'next/navigation'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { androidBoundAccount, checkAndroidSession } from '@/app/lib/android-bundle'

export function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { isAuthenticated, isLoading } = useAuthStore()
  const email = useAuthStore((s) => s.user?.email)
  const logout = useAuthStore((s) => s.logout)
  // Inside the Android app a session is shown only for the account the view was
  // opened for, however it was restored. While the session's account is not
  // known it stays hidden and signed in; only a confirmed other account is signed out.
  const androidSession = isAuthenticated ? checkAndroidSession(email, androidBoundAccount()) : 'allowed'

  useEffect(() => {
    if (androidSession === 'mismatch') void logout()
  }, [androidSession, logout])
  const router = useRouter()
  const pathname = usePathname()

  useEffect(() => {
    if (!isLoading && !isAuthenticated) {
      router.replace(`/login?returnTo=${encodeURIComponent(pathname)}`)
    }
  }, [isAuthenticated, isLoading, router, pathname])

  if (!isAuthenticated || androidSession === 'mismatch') return null
  if (androidSession === 'unknown') {
    return <p role="status" className="p-6 text-center text-sm text-[rgb(var(--muted))]">Your account could not be confirmed yet. Check your connection and open this screen again.</p>
  }
  return <>{children}</>
}
