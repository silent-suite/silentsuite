'use client'

import { useId, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { useAndroidOverlayBack } from '@/app/lib/use-android-overlay-back'

const FOCUSABLE = 'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled])'

/** Keeps Tab inside the dialog and closes it on Escape. */
function trapKeys(event: KeyboardEvent<HTMLDivElement>, dialog: HTMLDivElement | null, canClose: boolean, onClose: () => void) {
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    if (canClose) onClose()
    return
  }
  if (event.key !== 'Tab') return
  const focusable = Array.from(dialog?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])
  if (focusable.length === 0) {
    event.preventDefault()
    return
  }
  const first = focusable[0]
  const last = focusable[focusable.length - 1]
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault()
    first.focus()
  }
}

export function FingerprintConfirmDialog({
  title,
  fingerprint,
  confirmLabel,
  submitting,
  onConfirm,
  onCancel,
  children,
}: {
  title: string
  fingerprint: string
  confirmLabel: string
  submitting: boolean
  onConfirm: () => void
  onCancel: () => void
  children: ReactNode
}) {
  const titleId = useId()
  const descriptionId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  useAndroidOverlayBack(true, onCancel, !submitting)

  // Layout effect: focus moves in the commit that shows the dialog, never a task later.
  useLayoutEffect(() => {
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null
    cancelRef.current?.focus()
    return () => {
      previouslyFocused?.focus()
    }
  }, [])

  return (
    <div
      data-testid="sharing-dialog-backdrop"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !submitting) onCancel()
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        onKeyDown={(event) => trapKeys(event, dialogRef.current, !submitting, onCancel)}
        className="w-full max-w-md rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--background))] p-6 shadow-xl space-y-4"
      >
        <h3 id={titleId} className="text-sm font-semibold text-[rgb(var(--foreground))]">{title}</h3>
        <div id={descriptionId} className="space-y-2 text-xs text-[rgb(var(--muted))]">
          {children}
        </div>
        <code className="block break-all rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-3 font-mono text-xs text-[rgb(var(--foreground))]">
          {fingerprint}
        </code>
        <div className="flex justify-end gap-2">
          <button
            ref={cancelRef}
            type="button"
            onClick={onCancel}
            disabled={submitting}
            className="max-md:min-h-[44px] rounded-lg border border-[rgb(var(--border))] px-3 py-2 text-xs font-medium text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={submitting}
            className="max-md:min-h-[44px] rounded-lg bg-[rgb(var(--primary-strong))] px-3 py-2 text-xs font-medium text-white hover:bg-[rgb(var(--primary-strong-hover))] disabled:opacity-50"
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

/** Full-screen sheet on phones, modal on wider screens. Same focus and Back handling as the fingerprint dialog. */
export function SheetDialog({
  title,
  canClose = true,
  onClose,
  children,
  footer,
}: {
  title: string
  canClose?: boolean
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
}) {
  const titleId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  useAndroidOverlayBack(true, onClose, canClose)

  useLayoutEffect(() => {
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null
    closeRef.current?.focus()
    return () => {
      previouslyFocused?.focus()
    }
  }, [])

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 md:p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && canClose) onClose()
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={(event) => trapKeys(event, dialogRef.current, canClose, onClose)}
        className="flex h-full w-full flex-col bg-[rgb(var(--background))] md:h-auto md:max-h-[90vh] md:max-w-lg md:rounded-lg md:border md:border-[rgb(var(--border))] md:shadow-xl"
      >
        <div className="flex items-center justify-between gap-3 border-b border-[rgb(var(--border))] px-4 py-3">
          <h3 id={titleId} className="min-w-0 truncate text-sm font-semibold text-[rgb(var(--foreground))]">{title}</h3>
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            disabled={!canClose}
            aria-label="Close"
            className="max-md:min-h-[44px] max-md:min-w-[44px] inline-flex items-center justify-center rounded-lg p-2 text-[rgb(var(--muted))] hover:bg-[rgb(var(--surface))] disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-4">{children}</div>
        {footer && <div className="flex justify-end gap-2 border-t border-[rgb(var(--border))] px-4 py-3">{footer}</div>}
      </div>
    </div>
  )
}
