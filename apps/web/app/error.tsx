'use client'

import { useEffect } from 'react'
import * as Sentry from '@sentry/nextjs'
import { ReportFailureLink } from '@/app/components/report-failure-link'
import { createSafeOperationalError, getSafeErrorDetails } from '@/app/lib/privacy-safe-errors'
import { useAuthStore } from '@/app/stores/use-auth-store'

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  // The report form needs a signed-in account.
  const signedIn = useAuthStore((s) => s.isAuthenticated)
  useEffect(() => {
    console.error('Global error boundary caught', getSafeErrorDetails(error))
    Sentry.captureException(createSafeOperationalError('error-boundary', 'global'), {
      extra: { ...getSafeErrorDetails(error), digest: error.digest },
    })
  }, [error])

  return (
    <div className="flex min-h-screen items-center justify-center bg-[rgb(var(--background))] p-6">
      <div className="max-w-md space-y-4 text-center">
        <h2 className="text-xl font-semibold text-[rgb(var(--foreground))]">Something went wrong</h2>
        <p className="text-sm text-[rgb(var(--muted))]">
          An unexpected error occurred. Check your connection and try again.
        </p>
        {error.digest && (
          <p className="text-xs text-[rgb(var(--muted))]">
            Error ID: <code className="rounded bg-[rgb(var(--surface))] px-1 py-0.5 font-mono text-xs">{error.digest}</code>
          </p>
        )}
        {process.env.NODE_ENV === 'development' && (
          <pre className="mt-2 max-h-40 overflow-auto rounded bg-[rgb(var(--surface))] p-3 text-left text-xs text-red-400">
            {error.message}
          </pre>
        )}
        <div className="flex items-center justify-center gap-3">
          <button
            onClick={reset}
            className="rounded-lg bg-[rgb(var(--primary-strong))] px-4 py-2 text-sm font-medium text-white hover:bg-[rgb(var(--primary-strong-hover))] transition-colors"
          >
            Try again
          </button>
          <a
            href="/login"
            className="rounded-lg border border-[rgb(var(--border))] px-4 py-2 text-sm font-medium text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] transition-colors"
          >
            Return to login
          </a>
        </div>
        {signedIn && <ReportFailureLink code="page_crashed" fullLoad />}
        <p className="text-xs text-[rgb(var(--muted))]">
          If this keeps happening, contact us at{' '}
          <a href="mailto:info@silentsuite.io" className="text-emerald-500 hover:underline">
            info@silentsuite.io
          </a>
        </p>
      </div>
    </div>
  )
}
