'use client'

import { useEffect, useState, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { useTranslations } from 'next-intl'
import { AlertCircle, AlertTriangle, CheckCircle, X } from 'lucide-react'
import { useToastStore, type ToastMessage } from '@/app/stores/use-toast-store'

const TOAST_DURATION = 5000

const variantStyles: Record<ToastMessage['variant'], string> = {
  error: 'border-rose-500/30 text-rose-200',
  warning: 'border-amber-500/30 text-amber-200',
  success: 'border-success-500/30 text-success-200',
}

const variantIcons: Record<ToastMessage['variant'], typeof AlertCircle> = {
  error: AlertCircle,
  warning: AlertTriangle,
  success: CheckCircle,
}

const iconStyles: Record<ToastMessage['variant'], string> = {
  error: 'text-rose-400',
  warning: 'text-amber-400',
  success: 'text-success-300',
}

// Stores outside React raise these toasts with their English text, which tests and callers
// match on. They are translated here, where they are shown; any other message passes through.
const STORE_MESSAGE_KEYS: Record<string, string> = {
  'Failed to save task. Please try again.': 'taskSaveFailed',
  'Failed to delete task. Please try again.': 'taskDeleteFailed',
  'Connect to the internet to change Favorites.': 'favoritesOffline',
  'Failed to update favorite. Please try again.': 'favoriteUpdateFailed',
  'Failed to save contact. Please try again.': 'contactSaveFailed',
  'Failed to delete contact. Please try again.': 'contactDeleteFailed',
  'Sync failed. Check your connection.': 'syncFailedCheckConnection',
  'Sync failed. Retrying...': 'syncFailedRetrying',
  'Failed to save event. Please try again.': 'eventSaveFailed',
  'Failed to delete event. Please try again.': 'eventDeleteFailed',
  "This data hasn't finished loading yet. Retry sync, then try again.": 'dataNotLoaded',
  'The Birthdays calendar is managed in Settings and can\u2019t be cleared or deleted here.': 'birthdaysCalendarManaged',
}

// Collection messages name the collection or item type, and some carry counts, so they are
// matched by pattern. Each capture fills the named ICU argument; `kind` uses the collection
// type keys the catalogs select on.
const COLLECTION = '(calendar|task list|address book|notebook)'
const ITEMS = '(events|tasks|contacts|notes)'
const KINDS: Record<string, string> = {
  calendar: 'calendar', 'task list': 'tasks', 'address book': 'contacts', notebook: 'notes',
  events: 'calendar', tasks: 'tasks', contacts: 'contacts', notes: 'notes',
}
const STORE_MESSAGE_PATTERNS: [RegExp, string, string[]][] = [
  [new RegExp(`^Failed to create ${COLLECTION}\\. Please try again\\.$`), 'collectionCreateFailed', ['kind']],
  [new RegExp(`^Failed to delete ${COLLECTION}\\. Please try again\\.$`), 'collectionDeleteFailed', ['kind']],
  [new RegExp(`^Create another ${COLLECTION} before deleting this one\\.$`), 'collectionDeleteLastRefused', ['kind']],
  [new RegExp(`^Only an admin of this shared ${COLLECTION} can delete it\\.$`), 'collectionDeleteAdminOnly', ['kind']],
  [new RegExp(`^Deleted (\\d+) of (\\d+) ${ITEMS}\\. Please try again to delete the rest\\.$`), 'collectionItemsPartlyDeleted', ['deleted', 'total', 'kind']],
  [new RegExp(`^Failed to delete ${ITEMS}\\. Please try again\\.$`), 'collectionItemsDeleteFailed', ['kind']],
]

function translateStoreMessage(message: string, t: (key: string, values?: Record<string, string | number>) => string): string {
  // Own keys only: a message such as "constructor" must not hit Object.prototype.
  if (Object.hasOwn(STORE_MESSAGE_KEYS, message)) return t(STORE_MESSAGE_KEYS[message])
  for (const [pattern, key, names] of STORE_MESSAGE_PATTERNS) {
    const match = pattern.exec(message)
    if (!match) continue
    const values: Record<string, string | number> = {}
    names.forEach((name, i) => {
      values[name] = name === 'kind' ? KINDS[match[i + 1]] : Number(match[i + 1])
    })
    return t(key, values)
  }
  return message
}

function ToastItem({ toast }: { toast: ToastMessage }) {
  const t = useTranslations('SharedToasts')
  const removeToast = useToastStore((s) => s.removeToast)
  const [fadeOut, setFadeOut] = useState(false)

  const dismiss = useCallback(() => {
    setFadeOut(true)
    setTimeout(() => removeToast(toast.id), 300)
  }, [removeToast, toast.id])

  useEffect(() => {
    const fadeTimer = setTimeout(() => setFadeOut(true), TOAST_DURATION - 300)
    const removeTimer = setTimeout(() => removeToast(toast.id), TOAST_DURATION)
    return () => {
      clearTimeout(fadeTimer)
      clearTimeout(removeTimer)
    }
  }, [removeToast, toast.id])

  const Icon = variantIcons[toast.variant]

  return (
    <div
      className={`flex items-center gap-2 rounded-lg border bg-slate-800 px-4 py-2.5 text-sm shadow-lg transition-opacity duration-300 ${variantStyles[toast.variant]} ${fadeOut ? 'opacity-0' : 'opacity-100'}`}
      role={toast.variant === 'error' ? 'alert' : 'status'}
      aria-live={toast.variant === 'error' ? 'assertive' : 'polite'}
    >
      <Icon className={`h-4 w-4 shrink-0 ${iconStyles[toast.variant]}`} />
      <span className="flex-1">{translateStoreMessage(toast.message, t)}</span>
      <button
        onClick={dismiss}
        className="shrink-0 rounded p-0.5 transition-colors hover:bg-white/10"
        aria-label={t('dismiss')}
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}

export function ToastContainer() {
  const toasts = useToastStore((s) => s.toasts)
  const [mounted, setMounted] = useState(false)

  useEffect(() => {
    setMounted(true)
  }, [])

  if (!mounted || toasts.length === 0) return null

  return createPortal(
    <div className="fixed bottom-4 right-4 z-[60] flex flex-col gap-2 max-sm:left-4 max-sm:right-4">
      {toasts.map((toast) => (
        <ToastItem key={toast.id} toast={toast} />
      ))}
    </div>,
    document.body,
  )
}
