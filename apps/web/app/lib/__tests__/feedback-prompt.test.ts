import { afterEach, describe, expect, it } from 'vitest'
import { MS_PER_DAY } from '@/app/lib/constants'
import {
  FEEDBACK_PROMPT_START_DELAY_MS,
  feedbackPromptAllowed,
  feedbackPromptDue,
  feedbackPromptTime,
  userIsBusy,
  type FeedbackPromptContext,
} from '../feedback-prompt'

const NOW = 1_800_000_000_000
const prefs = (firstSeenDaysAgo: number, lastShownDaysAgo: number | null = null, off = false) => ({
  feedbackPromptFirstSeenAt: NOW - firstSeenDaysAgo * MS_PER_DAY,
  feedbackPromptLastShownAt: lastShownDaysAgo === null ? 0 : NOW - lastShownDaysAgo * MS_PER_DAY,
  feedbackPromptOff: off,
})

describe('feedbackPromptDue', () => {
  it('waits until the account has been in use for 14 days', () => {
    expect(feedbackPromptDue(prefs(13.9), NOW)).toBe(false)
    expect(feedbackPromptDue(prefs(14), NOW)).toBe(true)
  })

  it('needs a recorded first-seen time', () => {
    expect(feedbackPromptDue({ feedbackPromptFirstSeenAt: 0, feedbackPromptLastShownAt: 0, feedbackPromptOff: false }, NOW)).toBe(false)
  })

  it('asks again only 30 days after it last appeared on any device', () => {
    expect(feedbackPromptDue(prefs(100, 29.9), NOW)).toBe(false)
    expect(feedbackPromptDue(prefs(100, 30), NOW)).toBe(true)
  })

  it('does not ask when another device with a clock ahead showed it', () => {
    expect(feedbackPromptDue(prefs(100, -1), NOW)).toBe(false)
  })

  it('ignores times more than two days ahead, as from a device with a wrong clock', () => {
    expect(feedbackPromptDue(prefs(100, -2), NOW)).toBe(false)
    expect(feedbackPromptDue(prefs(100, -3), NOW)).toBe(true)
    expect(feedbackPromptDue(prefs(-3), NOW)).toBe(false)
    expect(feedbackPromptTime(NOW + 2 * MS_PER_DAY, NOW)).toBe(NOW + 2 * MS_PER_DAY)
    expect(feedbackPromptTime(NOW + 3 * MS_PER_DAY, NOW)).toBe(0)
  })

  it("never asks again after Don't ask again", () => {
    expect(feedbackPromptDue(prefs(400, 300, true), NOW)).toBe(false)
  })
})

describe('feedbackPromptAllowed', () => {
  const clear: FeedbackPromptContext = {
    preferencesReady: true,
    pathname: '/calendar',
    syncProblem: false,
    otherPopupShown: false,
    busy: false,
    sinceStartMs: FEEDBACK_PROMPT_START_DELAY_MS,
  }

  it('allows the card when nothing rules it out', () => {
    expect(feedbackPromptAllowed(clear)).toBe(true)
  })

  it.each<[string, Partial<FeedbackPromptContext>]>([
    ['preferences have not loaded', { preferencesReady: false }],
    ['the report form is open', { pathname: '/settings/report' }],
    ['a sync problem is showing', { syncProblem: true }],
    ["What's new appeared in this session", { otherPopupShown: true }],
    ['a dialog or editor is open', { busy: true }],
    ['the app has just started', { sinceStartMs: FEEDBACK_PROMPT_START_DELAY_MS - 1 }],
  ])('holds the card while %s', (_, change) => {
    expect(feedbackPromptAllowed({ ...clear, ...change })).toBe(false)
  })
})

describe('userIsBusy', () => {
  afterEach(() => { document.body.innerHTML = '' })

  it('sees modal dialogs and focused text fields, not ordinary focus', () => {
    expect(userIsBusy(document)).toBe(false)
    document.body.innerHTML = '<button id="b">x</button><input id="i"><div id="e" contenteditable="true"><p id="p" tabindex="0">t</p></div>'
    document.getElementById('b')!.focus()
    expect(userIsBusy(document)).toBe(false)
    document.getElementById('i')!.focus()
    expect(userIsBusy(document)).toBe(true)
    document.getElementById('p')!.focus()
    expect(userIsBusy(document)).toBe(true)
    document.getElementById('b')!.focus()
    document.body.insertAdjacentHTML('beforeend', '<div role="dialog" aria-modal="true"></div>')
    expect(userIsBusy(document)).toBe(true)
  })

  it('ignores a non-modal dialog such as the card itself', () => {
    document.body.innerHTML = '<div role="dialog" aria-modal="false"></div>'
    expect(userIsBusy(document)).toBe(false)
  })
})
