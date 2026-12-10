'use client'

import { useEffect } from 'react'
import * as Sentry from '@sentry/nextjs'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { ReportFailureLink } from '@/app/components/report-failure-link'
import { createSafeOperationalError, getSafeErrorDetails } from '@/app/lib/privacy-safe-errors'

export default function ContactsError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  useEffect(() => {
    console.error('Contacts error boundary caught', getSafeErrorDetails(error))
    Sentry.captureException(createSafeOperationalError('error-boundary', 'contacts'), {
      extra: { ...getSafeErrorDetails(error), digest: error.digest },
    })
  }, [error])

  return (
    <div className="flex flex-1 items-center justify-center p-6">
      <div className="max-w-md space-y-4 text-center">
        <h2 className="text-lg font-semibold text-[rgb(var(--foreground))]">Contacts unavailable</h2>
        <p className="text-sm text-[rgb(var(--muted))]">
          Failed to load your contacts. Check your connection and try again.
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
        <button
          onClick={reset}
          className="rounded-lg bg-[rgb(var(--primary-strong))] px-4 py-2 text-sm font-medium text-white hover:opacity-90 transition-opacity"
        >
          Retry
        </button>
        {/* Its own block puts it below Retry; skipped in Android so no empty block adds space. */}
        {!isAndroidBundle && <div><ReportFailureLink code="contacts_crashed" /></div>}
        <p className="text-xs text-[rgb(var(--muted))]">
          If this keeps happening, contact us at{' '}
          {isAndroidBundle ? 'info@silentsuite.io' : (
            <a href="mailto:info@silentsuite.io" className="text-emerald-500 hover:underline">
              info@silentsuite.io
            </a>
          )}
        </p>
      </div>
    </div>
  )
}
