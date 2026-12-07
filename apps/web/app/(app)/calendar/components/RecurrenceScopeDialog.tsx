'use client'

import { useCallback, useEffect, useRef } from 'react'
import { useTranslations } from 'next-intl'
import { useFocusTrap } from '@/app/lib/use-focus-trap'

export type RecurrenceScope = 'this' | 'this_and_future' | 'all'

interface RecurrenceScopeDialogProps {
  /** 'edit' or 'delete' — affects wording and styling */
  allowSingle?: boolean
  allowSplit?: boolean
  mode: 'edit' | 'delete'
  /** Called with the chosen scope */
  onConfirm: (scope: RecurrenceScope) => void
  /** Called when the dialog is dismissed without action */
  onCancel: () => void
}

// Message keys in the CalendarEditorScope namespace.
const SCOPE_LABELS = {
  this: 'thisEvent',
  this_and_future: 'thisAndFuture',
  all: 'allEvents',
} as const satisfies Record<RecurrenceScope, string>

const SCOPE_DESCRIPTIONS = {
  this: { edit: 'editThis', delete: 'deleteThis' },
  this_and_future: { edit: 'editFuture', delete: 'deleteFuture' },
  all: { edit: 'editAll', delete: 'deleteAll' },
} as const satisfies Record<RecurrenceScope, Record<'edit' | 'delete', string>>

export function RecurrenceScopeDialog({
  mode,
  onConfirm,
  allowSingle = true,
  allowSplit = true,
  onCancel,
}: RecurrenceScopeDialogProps) {
  const t = useTranslations('CalendarEditorScope')
  const containerRef = useRef<HTMLDivElement>(null)

  // Focus trap
  useFocusTrap(containerRef)

  // Escape to cancel
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') onCancel()
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [onCancel])

  const handleScopeClick = useCallback(
    (scope: RecurrenceScope) => {
      onConfirm(scope)
    },
    [onConfirm],
  )

  const isDelete = mode === 'delete'
  const title = isDelete ? t('deleteTitle') : t('editTitle')
  const focusRing = 'focus:outline-none focus:ring-2 focus:ring-emerald-500/[var(--accent-soft-alpha)] focus:ring-offset-2 focus:ring-offset-[rgb(var(--background))]'

  return (
    <>
      {/* Backdrop */}
      <div className="fixed inset-0 z-[300] bg-slate-950/50 backdrop-blur-sm dark:bg-black/70" onClick={onCancel} />

      {/* Dialog */}
      <div
        ref={containerRef}
        role="dialog"
        aria-label={title}
        aria-modal="true"
        className="fixed inset-0 z-[301] flex items-center justify-center p-4"
      >
        <div className="w-full max-w-md overflow-hidden rounded-3xl border border-[rgb(var(--border))] bg-[rgb(var(--background))] text-[rgb(var(--foreground))] shadow-2xl shadow-black/25 dark:shadow-black/60">
          <div className="border-b border-[rgb(var(--border))] px-5 py-4">
            <h3 className="text-base font-semibold tracking-tight text-[rgb(var(--foreground))]">
              {title}
            </h3>
            <p className="mt-1 text-sm leading-relaxed text-[rgb(var(--muted))]">
              {isDelete ? t('deleteDescription') : t('editDescription')}
            </p>
          </div>

          <div className="space-y-2 px-5 py-4">
            {(['this', 'this_and_future', 'all'] as RecurrenceScope[]).filter(scope => (allowSingle || scope !== 'this') && (allowSplit || scope !== 'this_and_future')).map((scope) => (
              <button
                key={scope}
                onClick={() => handleScopeClick(scope)}
                className={`flex w-full flex-col items-start rounded-2xl border px-4 py-3 text-left shadow-sm shadow-black/5 transition-colors ${focusRing} ${
                  isDelete && scope === 'all'
                    ? 'border-red-500/30 bg-red-500/5 text-red-600 hover:bg-red-500/10 dark:text-red-400'
                    : 'border-[rgb(var(--border))] bg-[rgb(var(--surface))]/60 text-[rgb(var(--foreground))] hover:border-emerald-500/40 hover:bg-[rgb(var(--surface))]'
                }`}
              >
                <span className="text-sm font-semibold">{t(SCOPE_LABELS[scope])}</span>
                <span className="mt-0.5 text-xs leading-relaxed text-[rgb(var(--muted))]">
                  {t(SCOPE_DESCRIPTIONS[scope][mode])}
                </span>
              </button>
            ))}
          </div>

          <div className="flex justify-end border-t border-[rgb(var(--border))] bg-[rgb(var(--surface))]/35 px-5 py-4">
            <button
              onClick={onCancel}
              className={`rounded-full border border-[rgb(var(--border))] px-4 py-2 text-sm font-semibold text-[rgb(var(--muted))] transition-colors hover:bg-[rgb(var(--surface))] hover:text-[rgb(var(--foreground))] ${focusRing}`}
            >
              {t('cancel')}
            </button>
          </div>
        </div>
      </div>
    </>
  )
}
