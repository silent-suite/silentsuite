import { act, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSyncedPreferences, serializePreferences } from '@silentsuite/core'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { DISPLAY_VERSION, MS_PER_DAY } from '@/app/lib/constants'
import { FEEDBACK_PROMPT_START_DELAY_MS } from '@/app/lib/feedback-prompt'
import { resetSessionPopupForTests } from '@/app/lib/session-popup'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { usePreferencesSyncStore } from '@/app/stores/use-preferences-sync-store'
import { FEEDBACK_PROMPT_CHECK_MS, FeedbackPrompt } from '../feedback-prompt'
import { ReleaseNotesDialog } from '../release-notes-dialog'

vi.mock('@/release-notes/current.json', () => ({
  default: { en: { changes: ['A web change.'], experimental: [] } },
}))
vi.mock('next/navigation', () => ({ usePathname: () => '/calendar' }))

const NOW = 1_800_000_000_000

/** Loads an account whose feedback card is due, and which has or has not seen this release. */
async function loadAccount(seenRelease: boolean) {
  const preferences = createSyncedPreferences({
    feedbackPromptFirstSeenAt: NOW - 20 * MS_PER_DAY,
    lastSeenReleaseNotes: seenRelease ? DISPLAY_VERSION : '',
  })
  await act(() => usePreferencesSyncStore.getState().loadFromRemote([{ uid: 'preferences', content: serializePreferences(preferences) }]))
}

async function waitPastStart() {
  await act(async () => { await vi.advanceTimersByTimeAsync(FEEDBACK_PROMPT_START_DELAY_MS + 2 * FEEDBACK_PROMPT_CHECK_MS) })
}

function renderShell() {
  renderWithIntl(<><FeedbackPrompt /><ReleaseNotesDialog /></>)
}

describe("feedback card and What's new in one page load", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW })
    resetSessionPopupForTests()
    usePreferencesSyncStore.getState().destroy()
    usePreferencesStore.getState().resetSyncedPreferences()
    usePreferencesSyncStore.setState({ pushNow: vi.fn(async () => true) })
    useEtebaseStore.setState({ account: {} })
  })

  afterEach(() => { vi.useRealTimers() })

  it("shows only What's new when both are due, even after it is dismissed", async () => {
    renderShell()
    await loadAccount(false)
    expect(screen.getByRole('dialog', { name: `What's new in ${DISPLAY_VERSION}` })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'OK' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    await waitPastStart()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(usePreferencesStore.getState().feedbackPromptLastShownAt).toBe(0)
  })

  it("shows the feedback card when What's new has nothing to show", async () => {
    renderShell()
    await loadAccount(true)
    await waitPastStart()
    expect(screen.getByRole('dialog', { name: 'How is SilentSuite working for you?' })).toBeInTheDocument()
  })
})
