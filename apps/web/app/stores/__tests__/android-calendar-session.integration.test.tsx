import 'fake-indexeddb/auto'
import { webcrypto } from 'node:crypto'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { serializeCalendarEvent } from '@silentsuite/core'
import { Header } from '@/app/components/header'
import { ProtectedRoute } from '@/app/components/protected-route'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { clearAll as clearQueue, enqueue, getAll } from '@/app/lib/offline-queue'
import { secureClear, secureGet } from '@/app/lib/secure-storage'
import { SyncProvider } from '@/app/providers/sync-provider'
import { showErrorToast } from '@/app/stores/use-toast-store'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useAuthStore } from '../use-auth-store'
import { useCalendarStore } from '../use-calendar-store'
import { useEtebaseStore } from '../use-etebase-store'
import { useSyncStore } from '../use-sync-store'
import { publishAndroidPresentation } from '@/app/lib/android-presentation'

const build = vi.hoisted(() => {
  vi.stubEnv('NEXT_PUBLIC_ANDROID_BUNDLE', 'true')
  return { android: true }
})
vi.mock('@/app/lib/android-bundle', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/android-bundle')>(),
  get isAndroidBundle() { return build.android },
}))

const router = vi.hoisted(() => ({ replace: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => router, usePathname: () => '/calendar/' }))
vi.mock('@/app/components/theme-toggle', () => ({ ThemeToggle: () => null }))
vi.mock('@/app/stores/use-toast-store', () => ({ showErrorToast: vi.fn() }))

const sdk = vi.hoisted(() => ({
  logIn: vi.fn(),
  saveSession: vi.fn(),
  restoreSession: vi.fn(),
  getAccountFingerprint: vi.fn(),
  listCollections: vi.fn(),
  listItems: vi.fn(),
  createItem: vi.fn(),
  deleteItem: vi.fn(),
  SyncEngine: class {
    trackCollection = vi.fn()
    setStoken = vi.fn()
    onStokenAdvance = vi.fn()
    start = vi.fn()
    stop = vi.fn()
    onChange = vi.fn(() => vi.fn())
    onStatusChange = vi.fn(() => vi.fn())
    syncNow = vi.fn()
    getStatus = vi.fn(() => 'synced' as const)
  },
}))
vi.mock('@silentsuite/core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@silentsuite/core')>(),
  ...sdk,
}))

const email = 'calendar@example.test'
const fingerprintA = 'fingerprint-a'
const fingerprintB = 'fingerprint-b'
const calendar = { uid: 'calendar-1', accessLevel: 1, getMeta: () => ({ name: 'Calendar' }) }
const when = new Date('2026-11-29T12:00:00Z')
const event = {
  id: 'event-a', uid: 'event-a', title: 'An event', calendarId: calendar.uid,
  startDate: when, endDate: when, created: when, updated: when, allDay: false,
  location: '', description: '', recurrenceRule: null, alarms: [], exceptions: [],
}
const item = (uid: string) => ({
  uid,
  isDeleted: false,
  getMeta: () => ({}),
  getContent: async () => serializeCalendarEvent({ ...event, id: uid, uid }),
})
const remoteItems = ['event-a', 'event-b', 'ownerless'].map(item)
const refresh = vi.fn()
const exchange = vi.fn()
const deleteSession = vi.fn()
const originalFetch = globalThis.fetch
const offline = () => new TypeError('Failed to fetch')
const billingUser = (overrides = {}) => ({ id: 'calendar-user', email, rememberDevice: true, ...overrides })
const queueOwner = (accountFingerprint: string) => ({ accountEpoch: getAccountEpoch(), accountFingerprint })

beforeEach(async () => {
  build.android = true
  vi.stubGlobal('crypto', webcrypto)
  // Do not let a different simulated tab answer session-presence checks.
  vi.stubGlobal('BroadcastChannel', undefined)
  localStorage.clear()
  sessionStorage.clear()
  localStorage.setItem('silentsuite-android-account', email)
  await secureClear()
  await clearQueue()
  useEtebaseStore.getState().destroy()
  useAuthStore.setState(useAuthStore.getInitialState())
  useSyncStore.setState(useSyncStore.getInitialState())
  router.replace.mockClear()
  vi.mocked(showErrorToast).mockClear()

  refresh.mockReset().mockImplementation(async () => Response.json(billingUser()))
  exchange.mockReset().mockImplementation(async () => Response.json(billingUser()))
  deleteSession.mockReset().mockResolvedValue(new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith('/auth/refresh')) return refresh()
    if (url.endsWith('/auth/token-exchange')) return exchange()
    if (url.endsWith('/auth/session')) return deleteSession()
    if (url.endsWith('/subscription')) return Promise.resolve(Response.json({ status: 'active' }))
    if (url.endsWith('/api/v1/billing/link-proof/')) return Promise.resolve(Response.json({ etebaseLinkProof: 'fixture-proof' }))
    if (url.endsWith('/api/v1/authentication/logout/')) return Promise.resolve(new Response(null, { status: 204 }))
    return originalFetch(input, init)
  })
  sdk.logIn.mockReset().mockResolvedValue({ fingerprint: fingerprintA })
  sdk.saveSession.mockReset().mockImplementation(async ({ fingerprint }) => fingerprint)
  sdk.restoreSession.mockReset().mockImplementation(async (_url, fingerprint) => ({ fingerprint, authToken: 'fixture-token' }))
  sdk.getAccountFingerprint.mockReset().mockImplementation(({ fingerprint }) => fingerprint)
  sdk.listCollections.mockReset().mockImplementation(async (_account, type: string) =>
    type === 'etebase.md.note' ? [] : type === 'etebase.vevent' ? [calendar] : [{ ...calendar, uid: type }])
  sdk.listItems.mockReset().mockImplementation(async (_account, collection) => ({
    items: collection.uid === calendar.uid ? remoteItems : [], done: true, stoken: null,
  }))
  sdk.createItem.mockReset().mockRejectedValue(offline())
  sdk.deleteItem.mockReset().mockResolvedValue(undefined)
})

afterEach(() => { vi.unstubAllGlobals() })

async function login(fingerprint = fingerprintA) {
  sdk.logIn.mockResolvedValueOnce({ fingerprint })
  await useAuthStore.getState().login(email, 'fixture-password', undefined, true)
}

async function initializeVault() {
  await useEtebaseStore.getState().initialize()
  expect(useEtebaseStore.getState().isInitialized).toBe(true)
}

async function queueOfflineDeletion(uid: string) {
  sdk.deleteItem.mockRejectedValueOnce(offline())
  useCalendarStore.setState({ events: [{ ...event, id: uid, uid }] })
  await useCalendarStore.getState().deleteEvent(uid)
  expect(await getAll()).toContainEqual(expect.objectContaining({ type: 'delete', itemUid: uid, collectionType: 'calendar' }))
  expect(useCalendarStore.getState().events).toEqual([])
  sdk.deleteItem.mockClear()
}

async function pendingItems() {
  return (await getAll()).map((entry) => entry.itemUid).sort()
}

async function renderAndDrainCalendar() {
  renderWithIntl(<ProtectedRoute><SyncProvider><h1>Calendar</h1></SyncProvider></ProtectedRoute>)
  expect(await screen.findByRole('heading', { name: 'Calendar' })).toBeVisible()
  await waitFor(() => expect(useSyncStore.getState().syncStatus).toBe('synced'))
}

// An adopted record comes from the same production queue writer used by Stage 1.
function adoptDeletion(fingerprint: string, itemUid: string) {
  return enqueue({ type: 'delete', collectionType: 'calendar', collectionUid: calendar.uid, itemUid }, queueOwner(fingerprint))
}

// The current writer requires an owner. Seed the older, ownerless shape directly.
async function adoptOwnerlessDeletion(withNullFingerprint = false) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('silentsuite-offline-queue')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction('mutations', 'readwrite')
      transaction.objectStore('mutations').put({
        id: 'old-deletion', type: 'delete', collectionType: 'calendar', collectionUid: calendar.uid,
        itemUid: 'ownerless', createdAt: 0, retryCount: 0, status: 'pending',
        ...(withNullFingerprint ? { accountFingerprint: null } : {}),
      })
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
    })
  } finally {
    db.close()
  }
}

describe('Android calendar session and offline deletions', () => {
  it.each([401, 403, 400])('preserves an offline deletion when restore returns %s and replays it after signing back in', async (status) => {
    await login()
    await initializeVault()
    await queueOfflineDeletion('event-a')
    refresh.mockResolvedValueOnce(new Response(null, { status }))
    await useAuthStore.getState().restoreSession()
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
    expect(await pendingItems()).toEqual(['event-a'])

    await login()
    await renderAndDrainCalendar()
    expect(sdk.deleteItem).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fingerprint: fingerprintA }), calendar, remoteItems[0])
    expect(await pendingItems()).toEqual([])
  })

  it('keeps an offline deletion through a failed billing exchange and replays it after a successful login', async () => {
    await login()
    await initializeVault()
    await queueOfflineDeletion('event-a')
    useEtebaseStore.getState().destroy()
    useAuthStore.setState(useAuthStore.getInitialState())
    exchange.mockResolvedValueOnce(new Response(null, { status: 409 }))
    await login()
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
    expect(useAuthStore.getState().error).toBe('Account not fully set up. Please complete signup first.')
    expect(await secureGet('etebase_session')).toBeNull()
    expect(await pendingItems()).toEqual(['event-a'])

    await login()
    await renderAndDrainCalendar()
    expect(sdk.deleteItem).toHaveBeenCalledTimes(1)
    expect(await pendingItems()).toEqual([])
  })

  it('keeps an offline deletion after closing a tab-only session', async () => {
    exchange.mockResolvedValueOnce(Response.json(billingUser({ rememberDevice: false })))
    await login()
    expect(useAuthStore.getState().isAuthenticated).toBe(true)
    await initializeVault()
    await queueOfflineDeletion('event-a')
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
    window.dispatchEvent(new Event('pagehide'))
    sessionStorage.clear()
    useEtebaseStore.getState().destroy()
    useAuthStore.setState(useAuthStore.getInitialState())
    refresh.mockResolvedValueOnce(Response.json(billingUser({ rememberDevice: false })))

    await useAuthStore.getState().restoreSession()
    expect(deleteSession).toHaveBeenCalledTimes(1)
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
    expect(await pendingItems()).toEqual(['event-a'])

    await login()
    await renderAndDrainCalendar()
    expect(sdk.deleteItem).toHaveBeenCalledTimes(1)
    expect(await pendingItems()).toEqual([])
  })

  it('invalidates a refreshed email mismatch with the vault open without mounting the calendar or erasing a deletion', async () => {
    await login()
    await initializeVault()
    await queueOfflineDeletion('event-a')
    const queued = await getAll(queueOwner(fingerprintA))
    expect(queued).toEqual([expect.objectContaining({ itemUid: 'event-a' })])

    const refreshedEmail = 'different@example.test'
    refresh.mockResolvedValueOnce(Response.json(billingUser({ email: refreshedEmail })))
    await expect(useAuthStore.getState().refreshSession()).resolves.toBe(true)
    expect(useAuthStore.getState().user?.email).toBe(refreshedEmail)
    expect(useEtebaseStore.getState().accountFingerprint).toBe(fingerprintA)

    const calendarMounted = vi.fn()
    function Calendar() {
      calendarMounted()
      return <h1>Calendar</h1>
    }
    renderWithIntl(<ProtectedRoute><Calendar /></ProtectedRoute>)
    await waitFor(() => expect(localStorage.getItem('silentsuite-hosted-auth-invalidated')).not.toBeNull())
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
    expect(calendarMounted).not.toHaveBeenCalled()
    expect(router.replace).toHaveBeenCalledWith('/login?returnTo=%2Fcalendar%2F')
    expect(await getAll(queueOwner(fingerprintA))).toEqual(queued)
  })

  it('retries the real session restore and shows the calendar once billing answers', async () => {
    await login()
    useEtebaseStore.getState().destroy()
    useAuthStore.setState(useAuthStore.getInitialState())
    refresh.mockRejectedValueOnce(offline())
    await useAuthStore.getState().restoreSession()

    renderWithIntl(<ProtectedRoute><h1>Calendar</h1></ProtectedRoute>)
    expect(screen.getByRole('status')).toHaveTextContent('Your account could not be confirmed yet.')
    expect(screen.queryByRole('heading', { name: 'Calendar' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('heading', { name: 'Calendar' })).toBeVisible()
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(useAuthStore.getState().subscriptionStatus).toBe('active')
  })

  it('replays the adopted deletion matching the proved fingerprint and keeps the other records', async () => {
    await adoptDeletion(fingerprintA, 'event-a')
    await adoptDeletion(fingerprintB, 'event-b')
    await adoptOwnerlessDeletion()
    await login()
    await renderAndDrainCalendar()
    expect(sdk.deleteItem).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fingerprint: fingerprintA }), calendar, remoteItems[0])
    expect(await pendingItems()).toEqual(['event-b', 'ownerless'])
  })

  it('keeps everything and replays nothing when login could not prove a fingerprint', async () => {
    await adoptDeletion(fingerprintA, 'event-a')
    await adoptDeletion(fingerprintB, 'event-b')
    await adoptOwnerlessDeletion()
    sdk.getAccountFingerprint.mockReturnValueOnce(undefined)
    await login()
    await renderAndDrainCalendar()
    // Even a later fingerprint from SDK initialization in this session cannot authorize replay.
    expect(useEtebaseStore.getState().accountFingerprint).toBe(fingerprintA)
    expect(sdk.deleteItem).not.toHaveBeenCalled()
    expect(await pendingItems()).toEqual(['event-a', 'event-b', 'ownerless'])
  })

  it('continues to refuse creating an event while offline', async () => {
    await login()
    await initializeVault()
    await expect(useCalendarStore.getState().createEvent(event)).rejects.toThrow()
    expect(sdk.createItem).toHaveBeenCalledTimes(1)
    expect(showErrorToast).toHaveBeenCalledWith('Failed to save event for offline sync. Please try again.')
    expect(await pendingItems()).toEqual([])
  })
})

async function openLogoutWarning(menuLabel: string) {
  fireEvent.click(screen.getByRole('button', { name: 'User menu' }))
  fireEvent.click(screen.getByRole('menuitem', { name: menuLabel }))
  return screen.findByRole('dialog', { name: 'Log out with changes on this device?' })
}

async function confirmLogout() {
  fireEvent.click(screen.getByRole('button', { name: 'Log out and delete' }))
  fireEvent.click(screen.getByRole('button', { name: 'Delete and log out' }))
  await waitFor(() => expect(localStorage.getItem('silentsuite-hosted-auth-invalidated')).not.toBeNull())
  expect(useAuthStore.getState().isAuthenticated).toBe(false)
}

describe('Android calendar logout', () => {
  async function openAsBWithBothAccountsPending() {
    await login()
    await initializeVault()
    await queueOfflineDeletion('event-a')
    await adoptOwnerlessDeletion()
    await login(fingerprintB)
    await initializeVault()
    await queueOfflineDeletion('event-b')
    renderWithIntl(<Header />)
    const dialog = await openLogoutWarning('Sign out of web app')
    expect(dialog).toHaveTextContent('1 change is only on this device.')
    return dialog
  }

  it('keeps all three records when the warning is cancelled', async () => {
    await openAsBWithBothAccountsPending()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(useAuthStore.getState().isAuthenticated).toBe(true)
    expect(await pendingItems()).toEqual(['event-a', 'event-b', 'ownerless'])
    expect(sdk.deleteItem).not.toHaveBeenCalled()
  })

  it('syncs B before logging out and leaves A and ownerless records pending and untouched', async () => {
    const dialog = await openAsBWithBothAccountsPending()
    const earlierRecords = (await getAll()).filter((entry) => entry.accountFingerprint !== fingerprintB)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Sync now' }))
    await waitFor(() => expect(localStorage.getItem('silentsuite-hosted-auth-invalidated')).not.toBeNull())
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
    expect(sdk.deleteItem).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fingerprint: fingerprintB }), calendar, remoteItems[1])
    expect(await getAll()).toEqual(earlierRecords)
  })

  it('removes only B entries when Log out and delete is confirmed', async () => {
    await openAsBWithBothAccountsPending()
    await confirmLogout()
    expect(await pendingItems()).toEqual(['event-a', 'ownerless'])
    expect(sdk.deleteItem).not.toHaveBeenCalled()
  })

  it('keeps other Android queue entries when login finishes an incomplete sign-out', async () => {
    await adoptDeletion(fingerprintA, 'event-a')
    await adoptOwnerlessDeletion(true)
    await login(fingerprintB)
    await initializeVault()
    await queueOfflineDeletion('event-b')

    const clear = IDBObjectStore.prototype.clear
    let injected = false
    const spy = vi.spyOn(IDBObjectStore.prototype, 'clear').mockImplementation(function (this: IDBObjectStore) {
      const request = clear.call(this)
      if (this.transaction.db.name === 'silentsuite-data-cache' && !injected) {
        injected = true
        request.addEventListener('success', () => this.transaction.abort())
      }
      return request
    })
    try { await useAuthStore.getState().logout() } finally { spy.mockRestore() }
    expect(injected).toBe(true)
    const generation = localStorage.getItem('silentsuite-logout-generation')
    const marker = `silentsuite-device-signout-pending/${generation}`
    expect(localStorage.getItem(marker)).toBe('1')
    expect(await pendingItems()).toEqual(['event-a', 'ownerless'])

    await login(fingerprintA)
    expect(useAuthStore.getState().isAuthenticated).toBe(true)
    expect(localStorage.getItem(marker)).toBeNull()
    expect(await pendingItems()).toEqual(['event-a', 'ownerless'])
  })

  it('clears nothing on confirmed Log out without a signed-in fingerprint', async () => {
    await adoptDeletion(fingerprintA, 'event-a')
    await adoptOwnerlessDeletion(true)
    await login()
    expect(useEtebaseStore.getState().accountFingerprint).toBeNull()
    renderWithIntl(<Header />)
    expect(await openLogoutWarning('Sign out of web app')).toHaveTextContent('could not check for changes')
    await confirmLogout()
    expect(await pendingItems()).toEqual(['event-a', 'ownerless'])
  })
})

describe('hosted web session controls', () => {
  beforeEach(() => { build.android = false })

  it('keeps clearing the queue after a 401 from restore', async () => {
    await adoptDeletion(fingerprintA, 'event-a')
    await adoptDeletion(fingerprintB, 'event-b')
    refresh.mockResolvedValueOnce(new Response(null, { status: 401 }))
    await useAuthStore.getState().restoreSession()
    expect(await pendingItems()).toEqual([])
  })

  it.each([true, false])('keeps clearing nonmatching records at login (proved fingerprint %s)', async (known) => {
    await adoptDeletion(fingerprintA, 'event-a')
    await adoptDeletion(fingerprintB, 'event-b')
    await adoptOwnerlessDeletion()
    if (!known) sdk.getAccountFingerprint.mockReturnValueOnce(undefined)
    await login()
    expect(await pendingItems()).toEqual(known ? ['event-a'] : [])
  })

  it('still clears the whole queue on confirmed logout', async () => {
    await login()
    await initializeVault()
    await queueOfflineDeletion('event-a')
    await adoptDeletion(fingerprintB, 'event-b')
    await adoptOwnerlessDeletion()
    renderWithIntl(<Header />)
    await openLogoutWarning('Log out')
    await confirmLogout()
    expect(await pendingItems()).toEqual([])
  })

  it('keeps rendering the calendar during an authenticated billing outage', async () => {
    await login()
    refresh.mockRejectedValueOnce(offline())
    await useAuthStore.getState().restoreSession()
    renderWithIntl(<ProtectedRoute><h1>Calendar</h1></ProtectedRoute>)
    expect(screen.getByRole('heading', { name: 'Calendar' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })
})

describe('Android sync mode queue retention', () => {
  it('keeps the queued Calendar deletion intact until Calendar becomes visible again', async () => {
    await login()
    await initializeVault()
    await queueOfflineDeletion('event-a')
    const before = await getAll()

    publishAndroidPresentation({ calendar: false, tasks: true, contacts: true })
    expect(await useSyncStore.getState().replayOfflineQueue()).toBe(0)
    expect(sdk.deleteItem).not.toHaveBeenCalled()
    expect(await getAll()).toEqual(before)

    publishAndroidPresentation({ calendar: true, tasks: true, contacts: true })
    expect(await useSyncStore.getState().replayOfflineQueue()).toBe(1)
    expect(sdk.deleteItem).toHaveBeenCalledTimes(1)
    expect(await pendingItems()).toEqual([])
  })
})
