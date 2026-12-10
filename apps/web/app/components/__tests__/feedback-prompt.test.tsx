import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { MS_PER_DAY } from '@/app/lib/constants'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { FEEDBACK_PROMPT_START_DELAY_MS } from '@/app/lib/feedback-prompt'
import { markSessionPopupShown, resetSessionPopupForTests, sessionPopupShown } from '@/app/lib/session-popup'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { useToastStore } from '@/app/stores/use-toast-store'
import { FEEDBACK_PROMPT_CHECK_MS, FeedbackPrompt } from '../feedback-prompt'

const env = vi.hoisted(() => ({
  android: false,
  pathname: '/calendar',
  prefSync: { status: 'ready', operationEpoch: 0 as number | null, pushNow: (() => Promise.resolve(true)) as () => Promise<boolean> },
  sync: { isOnline: true, partialLoad: false, syncStatus: 'synced', failedQueueCount: 0 },
  etebase: { restoreBlocked: false, domainLoadState: {} as Record<string, string> },
}))

vi.mock('@/app/lib/android-bundle', () => ({ get isAndroidBundle() { return env.android } }))
vi.mock('next/navigation', () => ({ usePathname: () => env.pathname }))
vi.mock('@/app/stores/use-preferences-sync-store', () => ({ usePreferencesSyncStore: { getState: () => env.prefSync } }))
vi.mock('@/app/stores/use-sync-store', () => ({ useSyncStore: { getState: () => env.sync } }))
vi.mock('@/app/stores/use-etebase-store', () => ({ useEtebaseStore: { getState: () => env.etebase } }))

const NOW = 1_800_000_000_000
const pushNow = vi.fn(() => Promise.resolve(true))

function setFeedbackState(firstSeenDaysAgo: number, lastShownDaysAgo: number | null = null) {
  usePreferencesStore.setState({
    feedbackPromptFirstSeenAt: firstSeenDaysAgo ? NOW - firstSeenDaysAgo * MS_PER_DAY : 0,
    feedbackPromptLastShownAt: lastShownDaysAgo === null ? 0 : NOW - lastShownDaysAgo * MS_PER_DAY,
    feedbackPromptOff: false,
  })
}

/** Lets the start delay pass, plus one check. */
async function waitPastStart() {
  await act(async () => { await vi.advanceTimersByTimeAsync(FEEDBACK_PROMPT_START_DELAY_MS + FEEDBACK_PROMPT_CHECK_MS) })
}

describe('FeedbackPrompt', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW })
    resetSessionPopupForTests()
    usePreferencesStore.getState().resetSyncedPreferences()
    useToastStore.setState({ toasts: [] })
    pushNow.mockClear()
    pushNow.mockImplementation(() => Promise.resolve(true))
    Object.assign(env, { android: false, pathname: '/calendar' })
    Object.assign(env.prefSync, { status: 'ready', operationEpoch: getAccountEpoch(), pushNow })
    Object.assign(env.sync, { isOnline: true, partialLoad: false, syncStatus: 'synced', failedQueueCount: 0 })
    Object.assign(env.etebase, { restoreBlocked: false, domainLoadState: {} })
  })

  afterEach(() => {
    vi.useRealTimers()
    document.body.innerHTML = ''
  })

  it('records the first-seen time once preferences have loaded, and does not ask yet', async () => {
    env.prefSync.status = 'loading'
    renderWithIntl(<FeedbackPrompt />)
    await waitPastStart()
    expect(usePreferencesStore.getState().feedbackPromptFirstSeenAt).toBe(0)

    env.prefSync.status = 'ready'
    await act(async () => { await vi.advanceTimersByTimeAsync(FEEDBACK_PROMPT_CHECK_MS) })
    const firstSeen = usePreferencesStore.getState().feedbackPromptFirstSeenAt
    expect(firstSeen).toBeGreaterThan(0)
    expect(pushNow).toHaveBeenCalledTimes(1)

    await act(async () => { await vi.advanceTimersByTimeAsync(10 * FEEDBACK_PROMPT_CHECK_MS) })
    expect(usePreferencesStore.getState().feedbackPromptFirstSeenAt).toBe(firstSeen)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('appears after the start delay once due, records the time and takes the session slot', async () => {
    setFeedbackState(15)
    document.body.insertAdjacentHTML('beforeend', '<button id="toolbar">toolbar</button>')
    document.getElementById('toolbar')!.focus()
    renderWithIntl(<FeedbackPrompt />)
    await act(async () => { await vi.advanceTimersByTimeAsync(FEEDBACK_PROMPT_START_DELAY_MS - 1) })
    expect(screen.getByRole('status')).toHaveTextContent('')
    expect(screen.queryByRole('dialog')).toBeNull()

    await act(async () => { await vi.advanceTimersByTimeAsync(FEEDBACK_PROMPT_CHECK_MS) })
    const card = screen.getByRole('dialog', { name: 'How is SilentSuite working for you?' })
    expect(card).toHaveAttribute('aria-modal', 'false')
    expect(card).toHaveAccessibleDescription("If something isn't working or you're missing a feature, tell me. I read every report.")
    // Announced politely; focus stays where the user left it.
    expect(screen.getByRole('status')).toHaveTextContent('How is SilentSuite working for you?')
    expect(document.getElementById('toolbar')).toHaveFocus()
    expect(usePreferencesStore.getState().feedbackPromptLastShownAt).toBeGreaterThan(NOW)
    expect(usePreferencesStore.getState().syncedPreferenceUpdatedAt.feedbackPromptLastShownAt).toBeGreaterThan(0)
    expect(pushNow).toHaveBeenCalledTimes(1)
    expect(sessionPopupShown()).toBe(true)
    expect(screen.getByRole('link', { name: 'Report a problem' })).toHaveAttribute('href', '/settings/report?kind=problem')
    expect(screen.getByRole('link', { name: 'Suggest a feature' })).toHaveAttribute('href', '/settings/report?kind=feature')
  })

  it('stays away when another device showed it within 30 days', async () => {
    setFeedbackState(100, 29)
    renderWithIntl(<FeedbackPrompt />)
    await waitPastStart()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(pushNow).not.toHaveBeenCalled()
  })

  it("leaves the session to What's new when it already appeared", async () => {
    setFeedbackState(15)
    markSessionPopupShown()
    renderWithIntl(<FeedbackPrompt />)
    await waitPastStart()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it.each<[string, () => void, () => void]>([
    ['on the report form', () => { env.pathname = '/settings/report' }, () => { env.pathname = '/tasks' }],
    ['during a sync problem', () => { env.sync.partialLoad = true }, () => { env.sync.partialLoad = false }],
    ['while a list failed to load', () => { env.etebase.domainLoadState = { notes: 'failed' } }, () => { env.etebase.domainLoadState = {} }],
    ['while offline', () => { env.sync.isOnline = false }, () => { env.sync.isOnline = true }],
    ['while a dialog is open', () => { document.body.insertAdjacentHTML('beforeend', '<div id="m" aria-modal="true"></div>') }, () => { document.getElementById('m')!.remove() }],
  ])('waits %s and appears once it clears', async (_, block, unblock) => {
    setFeedbackState(15)
    block()
    const { rerender } = renderWithIntl(<FeedbackPrompt />)
    await waitPastStart()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(usePreferencesStore.getState().feedbackPromptLastShownAt).toBe(0)

    unblock()
    rerender(<FeedbackPrompt />) // a route change re-renders the shell
    await act(async () => { await vi.advanceTimersByTimeAsync(FEEDBACK_PROMPT_CHECK_MS) })
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('never appears in the Android app bundle', async () => {
    env.android = true
    setFeedbackState(0)
    renderWithIntl(<FeedbackPrompt />)
    await waitPastStart()
    expect(usePreferencesStore.getState().feedbackPromptFirstSeenAt).toBe(0)
    setFeedbackState(15)
    await waitPastStart()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('closes on Escape from inside the card and returns focus to where it came from', async () => {
    setFeedbackState(15)
    document.body.insertAdjacentHTML('beforeend', '<button id="before">before</button>')
    const before = document.getElementById('before')!
    before.focus()
    renderWithIntl(<FeedbackPrompt />)
    await waitPastStart()
    expect(before).toHaveFocus()
    screen.getByRole('button', { name: 'Not now' }).focus()
    fireEvent.keyDown(screen.getByRole('button', { name: 'Not now' }), { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(before).toHaveFocus()
    expect(usePreferencesStore.getState().feedbackPromptOff).toBe(false)
  })

  it('records a fresh first-seen time over one from a clock far ahead', async () => {
    usePreferencesStore.setState({ feedbackPromptFirstSeenAt: NOW + 3 * MS_PER_DAY })
    renderWithIntl(<FeedbackPrompt />)
    await act(async () => { await vi.advanceTimersByTimeAsync(FEEDBACK_PROMPT_CHECK_MS) })
    expect(usePreferencesStore.getState().feedbackPromptFirstSeenAt).toBe(NOW + FEEDBACK_PROMPT_CHECK_MS)
    expect(pushNow).toHaveBeenCalledTimes(1)
  })

  it('appears at most once per page load', async () => {
    setFeedbackState(15)
    renderWithIntl(<FeedbackPrompt />)
    await waitPastStart()
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }))
    setFeedbackState(100, 40)
    await waitPastStart()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it("stops for good on Don't ask again, even when that could not sync yet", async () => {
    setFeedbackState(15)
    renderWithIntl(<FeedbackPrompt />)
    await waitPastStart()
    pushNow.mockImplementation(() => Promise.resolve(false))
    fireEvent.click(screen.getByRole('button', { name: "Don't ask again" }))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(usePreferencesStore.getState().feedbackPromptOff).toBe(true)
    expect(pushNow).toHaveBeenCalledTimes(2)
    expect(useToastStore.getState().toasts).toEqual([])
  })
})
