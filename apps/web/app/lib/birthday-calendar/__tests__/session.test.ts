import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useBirthdayMarkerStore } from '../markers'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { runBirthdayCalendar } from '../orchestrate'
import { scheduleBirthdayReconcile } from '../session'

vi.mock('../orchestrate', () => ({ runBirthdayCalendar: vi.fn(async () => ({ status: 'done', sourceTokens: { inventoryToken: 'inv', books: [] } })) }))

describe('birthday session facade', () => {
  /** An account whose local data shows an active Birthdays calendar it administers. */
  function signIn(accessLevel = 1) {
    const account = { user: { username: 'me' } }
    useEtebaseStore.setState({
      account,
      accountFingerprint: 'fp-1',
      collections: { ...useEtebaseStore.getInitialState().collections, calendar: [{ uid: 'bday-1', accessLevel }] },
    } as any)
    useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: 'fp-1', activeIds: ['bday-1'] } })
    useAuthStore.setState({ user: { isAdmin: true } } as any)
    useSyncStore.setState({ isOnline: true })
  }

  beforeEach(() => {
    useBirthdayMarkerStore.setState({ snapshot: null })
  })

  afterEach(() => {
    vi.clearAllMocks()
    vi.useRealTimers()
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
  })

  it('runs the post-checked engine after the debounce when the captured account is still current', async () => {
    vi.useFakeTimers()
    signIn()

    scheduleBirthdayReconcile()
    await vi.advanceTimersByTimeAsync(5000)
    // A run that passes its checks loads the transport with import() before the engine; wait for that.
    await vi.dynamicImportSettled()

    expect(runBirthdayCalendar).toHaveBeenCalledTimes(1)
  })

  it('does not run when the Birthdays calendar is turned off during the debounce', async () => {
    vi.useFakeTimers()
    signIn()

    scheduleBirthdayReconcile()
    useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: 'fp-1', activeIds: [] } })
    await vi.advanceTimersByTimeAsync(5000)
    await vi.dynamicImportSettled()

    expect(runBirthdayCalendar).not.toHaveBeenCalled()
  })

  it.each([
    ['no active Birthdays calendar', () => useBirthdayMarkerStore.setState({ snapshot: null })],
    ['an active Birthdays calendar shared in without Admin access', () => signIn(2)],
  ])('does not schedule a passive run with %s, whatever the old experiment flag says', async (_label, arrange) => {
    vi.useFakeTimers()
    localStorage.setItem('silentsuite-experimental-birthdays-v1', '["fp-1"]')
    signIn()
    arrange()

    scheduleBirthdayReconcile()
    await vi.advanceTimersByTimeAsync(5000)
    await vi.dynamicImportSettled()

    expect(runBirthdayCalendar).not.toHaveBeenCalled()
    localStorage.clear()
  })

  it('does not run when the captured epoch changes during the debounce', async () => {
    vi.useFakeTimers()
    signIn()
    const epoch = getAccountEpoch()

    scheduleBirthdayReconcile()
    bumpAccountEpoch()
    await vi.advanceTimersByTimeAsync(5000)
    // A run that passes its checks loads the transport with import() before the engine; wait for that.
    await vi.dynamicImportSettled()

    expect(getAccountEpoch()).not.toBe(epoch)
    expect(runBirthdayCalendar).not.toHaveBeenCalled()
  })
})
