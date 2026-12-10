'use client'

import { useEffect, useId, useRef, useState, type FocusEvent, type KeyboardEvent } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { buttonVariants } from '@silentsuite/ui'
import { ACTIVITY_DOMAINS } from '@/app/lib/activity-log'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { feedbackPromptAllowed, feedbackPromptDue, feedbackPromptTime, userIsBusy } from '@/app/lib/feedback-prompt'
import { markSessionPopupShown, sessionPopupShown } from '@/app/lib/session-popup'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { usePreferencesSyncStore } from '@/app/stores/use-preferences-sync-store'
import { useSyncStore } from '@/app/stores/use-sync-store'

export const FEEDBACK_PROMPT_CHECK_MS = 5_000

function syncProblem(): boolean {
  const sync = useSyncStore.getState()
  const etebase = useEtebaseStore.getState()
  return !sync.isOnline || sync.partialLoad || sync.syncStatus === 'error' || sync.failedQueueCount > 0
    || etebase.restoreBlocked || ACTIVITY_DOMAINS.some((domain) => etebase.domainLoadState[domain] === 'failed')
}

/** A failed save is kept locally and goes out with the next one; at worst another device asks once more. */
function savePreferences() {
  void usePreferencesSyncStore.getState().pushNow().catch(() => {})
}

/**
 * Monthly "How is SilentSuite working for you?" card. Its timing lives in the account's
 * encrypted synced preferences, so every device follows the same schedule.
 */
export function FeedbackPrompt() {
  const t = useTranslations('FeedbackPrompt')
  const pathname = usePathname()
  const pathnameRef = useRef(pathname)
  pathnameRef.current = pathname
  const [open, setOpen] = useState(false)
  const cardRef = useRef<HTMLDivElement>(null)
  const returnFocusRef = useRef<Element | null>(null)
  const titleId = useId()
  const bodyId = useId()

  useEffect(() => {
    if (isAndroidBundle) return
    const startedAt = Date.now()
    const timer = window.setInterval(() => {
      const epoch = getAccountEpoch()
      const sync = usePreferencesSyncStore.getState()
      const preferencesReady = sync.status === 'ready' && sync.operationEpoch === epoch
      const prefs = usePreferencesStore.getState()
      const now = Date.now()
      // The 14 days start the first time this account runs a client with the card.
      if (preferencesReady && !feedbackPromptTime(prefs.feedbackPromptFirstSeenAt, now)) {
        prefs.updateFeedbackPrompt({ feedbackPromptFirstSeenAt: now })
        savePreferences()
        return
      }
      if (!feedbackPromptDue(prefs, now)) return
      if (!feedbackPromptAllowed({
        preferencesReady,
        pathname: pathnameRef.current,
        syncProblem: syncProblem(),
        otherPopupShown: sessionPopupShown(),
        busy: userIsBusy(document),
        sinceStartMs: now - startedAt,
      })) return
      window.clearInterval(timer)
      markSessionPopupShown()
      // Recorded on appearance, so another device skips this month even if the card is ignored.
      prefs.updateFeedbackPrompt({ feedbackPromptLastShownAt: now })
      savePreferences()
      setOpen(true)
    }, FEEDBACK_PROMPT_CHECK_MS)
    return () => window.clearInterval(timer)
  }, [])

  // The card is not modal and never takes focus: a polite status line announces it, and
  // it is reachable with Tab like the rest of the page.
  const status = <div role="status" className="sr-only">{open ? t('title') : ''}</div>
  if (!open) return status

  const close = () => {
    const card = cardRef.current
    const target = returnFocusRef.current
    // Only hand focus back if it is still in the card; never pull it from where the user moved it.
    if (card?.contains(document.activeElement) && target instanceof HTMLElement && target.isConnected) target.focus()
    setOpen(false)
  }

  const turnOff = () => {
    usePreferencesStore.getState().updateFeedbackPrompt({ feedbackPromptOff: true })
    savePreferences()
    close()
  }

  // Where focus came from when it entered the card, to hand it back on close.
  const onFocus = (event: FocusEvent) => {
    if (!cardRef.current?.contains(event.relatedTarget as Node | null)) returnFocusRef.current = event.relatedTarget
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return
    event.stopPropagation()
    close()
  }

  const action = 'max-md:min-h-[44px]'

  return (
    <>
      {status}
      <div
        ref={cardRef}
        role="dialog"
        aria-modal="false"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        onFocus={onFocus}
        onKeyDown={onKeyDown}
        data-feedback-prompt=""
        className="fixed inset-x-0 bottom-0 z-[55] rounded-t-2xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom))] text-[rgb(var(--foreground))] shadow-2xl md:inset-x-auto md:bottom-6 md:right-6 md:w-[360px] md:rounded-xl md:pb-5"
      >
        <h2 id={titleId} className="text-base font-semibold">{t('title')}</h2>
        <p id={bodyId} className="mt-1.5 text-sm text-[rgb(var(--muted))]">{t('body')}</p>
        <div className="mt-4 flex flex-wrap gap-2">
          <Link href="/settings/report?kind=problem" onClick={() => setOpen(false)}
            className={buttonVariants({ className: action })}>
            {t('reportProblem')}
          </Link>
          <Link href="/settings/report?kind=feature" onClick={() => setOpen(false)}
            className={buttonVariants({ variant: 'outline', className: `${action} border-[rgb(var(--border))] hover:bg-[rgb(var(--background))]` })}>
            {t('suggestFeature')}
          </Link>
        </div>
        <div className="mt-3 flex items-center justify-between gap-3">
          <button type="button" onClick={close} className={`${action} py-1 text-sm font-medium hover:underline`}>
            {t('notNow')}
          </button>
          <button type="button" onClick={turnOff} className={`${action} text-xs text-[rgb(var(--muted))] underline hover:text-[rgb(var(--foreground))]`}>
            {t('dontAskAgain')}
          </button>
        </div>
      </div>
    </>
  )
}
