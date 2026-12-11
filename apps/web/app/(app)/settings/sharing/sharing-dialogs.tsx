'use client'

import { useEffect, useId, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import { useAndroidOverlayBack } from '@/app/lib/use-android-overlay-back'

const FOCUSABLE = 'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled])'

function canTakeFocus(element: HTMLElement | null): element is HTMLElement {
  return !!element && element.isConnected && !element.matches(':disabled')
}

/** The topmost open modal other than `except`, so focus never falls back to the page behind it. */
function topDialog(except: HTMLElement | null): HTMLElement | null {
  const dialogs = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]'))
    .filter((dialog) => dialog !== except && !except?.contains(dialog))
  return dialogs[dialogs.length - 1] ?? null
}

/**
 * Returns focus to the element that opened a dialog. When that element is gone or disabled,
 * focus moves to the dialog still open underneath, if any, so keyboard focus stays in a modal.
 */
function restoreFocus(previouslyFocused: HTMLElement | null, closing: HTMLElement | null) {
  if (canTakeFocus(previouslyFocused)) {
    previouslyFocused.focus()
    return
  }
  topDialog(closing)?.focus()
}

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
  // Focus can sit on the dialog itself after the control that held it went away.
  if (document.activeElement === dialog) {
    event.preventDefault()
    if (event.shiftKey) last.focus()
    else first.focus()
  } else if (event.shiftKey && document.activeElement === first) {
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
    const dialog = dialogRef.current
    cancelRef.current?.focus()
    return () => restoreFocus(previouslyFocused, dialog)
  }, [])

  // Both buttons are disabled while sending; hold focus on the dialog itself in the same commit,
  // before a browser can drop focus from a disabled button to the page behind.
  useLayoutEffect(() => {
    if (submitting) dialogRef.current?.focus()
  }, [submitting])

  // Portal to <body>: <main> is its own stacking context, so the mobile bottom nav would
  // otherwise paint over this dialog's actions.
  return createPortal(
    <div
      data-testid="sharing-dialog-backdrop"
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4"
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
        tabIndex={-1}
        onKeyDown={(event) => trapKeys(event, dialogRef.current, !submitting, onCancel)}
        // Bounded height: on a short screen the text scrolls while the fingerprint and actions stay visible.
        className="flex max-h-full w-full max-w-md flex-col gap-4 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--background))] p-6 shadow-xl outline-none"
      >
        <h3 id={titleId} className="text-sm font-semibold text-[rgb(var(--foreground))]">{title}</h3>
        <div id={descriptionId} data-testid="fingerprint-dialog-body" className="min-h-0 flex-1 space-y-2 overflow-y-auto text-xs text-[rgb(var(--muted))]">
          {children}
        </div>
        <code className="block shrink-0 break-all rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-3 font-mono text-xs text-[rgb(var(--foreground))]">
          {fingerprint}
        </code>
        <div className="flex shrink-0 justify-end gap-2">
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
    </div>,
    document.body,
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
    const dialog = dialogRef.current
    closeRef.current?.focus()
    return () => restoreFocus(previouslyFocused, dialog)
  }, [])

  // When the focused control is removed or disabled (a removed member, a sent invite),
  // focus would drop to the page behind the sheet; keep it on the sheet instead.
  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const observer = new MutationObserver(() => {
      if (topDialog(null) !== dialog) return
      const active = document.activeElement as HTMLElement | null
      const lost = !active || active === document.body || !active.isConnected || (dialog.contains(active) && !canTakeFocus(active))
      if (lost) dialog.focus()
    })
    observer.observe(dialog, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] })
    return () => observer.disconnect()
  }, [])

  // Portal to <body>: <main> is its own stacking context, so the mobile bottom nav would
  // otherwise paint over this dialog's actions.
  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 md:p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && canClose) onClose()
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={(event) => trapKeys(event, dialogRef.current, canClose, onClose)}
        className="flex h-full w-full flex-col outline-none bg-[rgb(var(--background))] md:h-auto md:max-h-[90vh] md:max-w-lg md:rounded-lg md:border md:border-[rgb(var(--border))] md:shadow-xl"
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
    </div>,
    document.body,
  )
}
