import type { SyncedPreferenceValues } from '@silentsuite/core'
import { MS_PER_DAY } from '@/app/lib/constants'

/** The account must have been in use this long before the first feedback card. */
export const FEEDBACK_PROMPT_FIRST_AFTER_MS = 14 * MS_PER_DAY
/** At most one feedback card per this period, counted from when it last appeared on any device. */
export const FEEDBACK_PROMPT_INTERVAL_MS = 30 * MS_PER_DAY
/** Quiet time after the app starts, so the card never greets a user who just opened the app. */
export const FEEDBACK_PROMPT_START_DELAY_MS = 20_000

export type FeedbackPromptPreferences = Pick<
  SyncedPreferenceValues,
  'feedbackPromptFirstSeenAt' | 'feedbackPromptLastShownAt' | 'feedbackPromptOff'
>

export interface FeedbackPromptContext {
  /** The synced preferences of the current account have loaded in this tab. */
  preferencesReady: boolean
  pathname: string | null
  /** A sync error, failed list, blocked restore or offline state is showing. */
  syncProblem: boolean
  /** Another unrequested popup (What's new) already appeared in this page load. */
  otherPopupShown: boolean
  /** A modal dialog or editor is open, or the user is typing. */
  busy: boolean
  /** Time since the card's host mounted. */
  sinceStartMs: number
}

/** A device clock this far ahead is wrong; its time is ignored rather than holding the card off for months. */
export const FEEDBACK_PROMPT_MAX_CLOCK_AHEAD_MS = 2 * MS_PER_DAY

/** A recorded time, or 0 when unset or too far in the future to trust. */
export function feedbackPromptTime(value: number, now: number): number {
  return value > 0 && value <= now + FEEDBACK_PROMPT_MAX_CLOCK_AHEAD_MS ? value : 0
}

/** Whether the account's synced state asks for the card now. */
export function feedbackPromptDue(prefs: FeedbackPromptPreferences, now: number): boolean {
  const firstSeen = feedbackPromptTime(prefs.feedbackPromptFirstSeenAt, now)
  const lastShown = feedbackPromptTime(prefs.feedbackPromptLastShownAt, now)
  if (prefs.feedbackPromptOff || !firstSeen) return false
  if (now - firstSeen < FEEDBACK_PROMPT_FIRST_AFTER_MS) return false
  return !lastShown || now - lastShown >= FEEDBACK_PROMPT_INTERVAL_MS
}

/** Whether nothing on screen or in the sync state rules the card out right now. */
export function feedbackPromptAllowed(context: FeedbackPromptContext): boolean {
  return context.preferencesReady
    && !context.syncProblem
    && !context.otherPopupShown
    && !context.busy
    && context.sinceStartMs >= FEEDBACK_PROMPT_START_DELAY_MS
    && !(context.pathname ?? '').startsWith('/settings/report')
}

/** An open modal (dialogs and editors mark themselves aria-modal) or focus in a text field. */
export function userIsBusy(doc: Document): boolean {
  if (doc.querySelector('[aria-modal="true"]')) return true
  const active = doc.activeElement
  if (!active || active === doc.body) return false
  return active.matches('input, textarea, select') || !!active.closest('[contenteditable]:not([contenteditable="false"])')
}
