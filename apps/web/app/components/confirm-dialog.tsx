'use client'

import { useCallback, useEffect, useRef } from 'react'
import { AlertTriangle } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useFocusTrap } from '@/app/lib/use-focus-trap'

interface ConfirmDialogProps {
  title: string
  message: string
  confirmLabel?: string
  cancelLabel?: string
  variant?: 'danger' | 'warning'
  /** 'no' keeps the message out of a browser's page translation, for a message that carries user text. */
  messageTranslate?: 'yes' | 'no'
  onConfirm: () => void
  onCancel: () => void
}

export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  cancelLabel,
  variant = 'danger',
  messageTranslate,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const t = useTranslations('SharedChrome')
  const cancelRef = useRef<HTMLButtonElement>(null)
  const dialogContainerRef = useRef<HTMLDivElement>(null)

  useFocusTrap(dialogContainerRef)

  useEffect(() => {
    cancelRef.current?.focus()
  }, [])

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel()
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [onCancel])

  // The backdrop must not be aria-hidden: the dialog is its child and would be
  // hidden with it. aria-modal on the dialog already makes the rest inert.
  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4"
      onClick={onCancel}
    >
      <div
        ref={dialogContainerRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        aria-describedby="confirm-message"
        className="w-full max-w-sm rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--background))] p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3">
          <div
            className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full ${
              variant === 'danger' ? 'bg-red-500/10' : 'bg-amber-500/10'
            }`}
          >
            <AlertTriangle
              className={`h-5 w-5 ${
                variant === 'danger' ? 'text-red-400' : 'text-amber-400'
              }`}
            />
          </div>
          <div className="min-w-0">
            <h3
              id="confirm-title"
              className="text-base font-semibold text-[rgb(var(--foreground))]"
            >
              {title}
            </h3>
            <p
              id="confirm-message"
              translate={messageTranslate}
              className="mt-1 text-sm text-[rgb(var(--muted))]"
            >
              {message}
            </p>
          </div>
        </div>

        <div className="mt-5 flex justify-end gap-2">
          <button
            ref={cancelRef}
            onClick={onCancel}
            className="rounded-lg px-4 py-2 max-md:min-h-[44px] text-sm font-medium text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
          >
            {cancelLabel ?? t('cancel')}
          </button>
          <button
            onClick={onConfirm}
            className={`rounded-lg px-4 py-2 max-md:min-h-[44px] text-sm font-medium text-white transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 ${
              variant === 'danger'
                ? 'bg-red-600 hover:bg-red-500 focus-visible:ring-red-500'
                : 'bg-amber-600 hover:bg-amber-500 focus-visible:ring-amber-500'
            }`}
          >
            {confirmLabel ?? t('delete')}
          </button>
        </div>
      </div>
    </div>
  )
}
