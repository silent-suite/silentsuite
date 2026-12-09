import 'fake-indexeddb/auto'
import { StrictMode, useLayoutEffect } from 'react'
import { useContactStore } from '@/app/stores/use-contact-store'
import { act, fireEvent, render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ReportProblemPage from '@/app/(app)/settings/report/page'
import { PartialLoadBanner } from '@/app/components/partial-load-banner'
import { SyncIndicator } from '@/app/components/SyncIndicator'
import { activityOwner, establishReportSelection, takeReportSelection } from '@/app/lib/sync-activity'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { enqueue, getAll } from '@/app/lib/offline-queue'
import {
  accessActivityLog,
  accessReportActivity,
  _resetForTests as resetDataCache,
  _setEncryptedCacheAvailableForTests,
  _setEnvelopeKeyForTests,
} from '@/app/lib/data-cache'
import { TEST_FINGERPRINT, queueGuard, resetRealOfflineQueue } from '@/app/stores/__tests__/offline-queue-store-test-utils'

// #748 residual: a reload restores the session while the server is unreachable,
// so collection discovery fails; the transport then becomes healthy without
// another page load. SyncProvider, the Etebase store, the sync store and the
// offline queue (fake-indexeddb) are real. Only the session restore, fingerprint,
// live SyncEngine and the Etebase SDK account (the transport boundary) are fakes.
const engineControl = vi.hoisted(() => ({ instances: [] as any[], real: false }))
const coreMock = vi.hoisted(() => {
  class FakeSyncEngine {
    trackCollection = vi.fn()
    untrackCollection = vi.fn()
    setStoken = vi.fn()
    onStokenAdvance = vi.fn()
    onChange = vi.fn(() => vi.fn())
    onStatusChange = vi.fn(() => vi.fn())
    start = vi.fn(async () => {})
    stop = vi.fn()
    pause = vi.fn()
    resume = vi.fn()
    syncNow = vi.fn(async () => {})
    getStatus = vi.fn(() => 'synced' as const)
    constructor(_options: unknown, readonly reportPollResult: (success: boolean) => void) {
      engineControl.instances.push(this)
    }
  }
  return {
    restoreSession: vi.fn(),
    getAccountFingerprint: vi.fn(),
    SyncEngine: FakeSyncEngine,
  }
})
const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn() }))
const sentryMock = vi.hoisted(() => ({ captureException: vi.fn() }))

vi.mock('@silentsuite/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@silentsuite/core')>()
  return {
    ...actual, ...coreMock,
    deserializeContact: vi.fn(actual.deserializeContact),
    SyncEngine: class {
      constructor(...args: ConstructorParameters<typeof actual.SyncEngine>) {
        return engineControl.real ? new actual.SyncEngine(...args) : new coreMock.SyncEngine(args[0], args[1]!)
      }
    },
  }
})
vi.mock('@/app/lib/secure-storage', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/secure-storage')>(),
  secureGet: vi.fn(async () => 'raw-session'),
}))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
vi.mock('@sentry/nextjs', () => sentryMock)
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: {
    getState: () => ({ initialize: vi.fn(async () => {}), seedFromVisibleItems: vi.fn(), recordUsage: vi.fn() }),
  },
}))
import { secureGet } from '@/app/lib/secure-storage'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { usePreferencesSyncStore } from '@/app/stores/use-preferences-sync-store'
import { useCalendarStore } from '@/app/stores/use-calendar-store'
import { useTaskStore } from '@/app/stores/use-task-store'
import { SyncProvider } from '../sync-provider'

vi.setConfig({ testTimeout: 15_000 })

const CALENDAR = 'etebase.vevent'
const TASKS = 'etebase.vtodo'
const CONTACTS = 'etebase.vcard'
const PREFERENCES = 'silentsuite.preferences'
const NOTES = 'etebase.md.note'
const VISIBLE = ['calendar', 'tasks', 'contacts', 'notes'] as const

const vtodo = (summary: string) => [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//SilentSuite//EN',
  'BEGIN:VTODO',
  'UID:logical-task-1',
  `SUMMARY:${summary}`,
  'STATUS:NEEDS-ACTION',
  'END:VTODO',
  'END:VCALENDAR',
].join('\r\n')
const SERVER_CONTENT = vtodo('Server title')
const EDITED_CONTENT = vtodo('Edited while offline')

/**
 * Fake Etebase SDK account over an in-memory server. Every method that is a
 * network request in the real SDK rejects with a browser-style fetch failure
 * while `transport.reachable` is false.
 */
function fakeServer({ trackCursors = false, calendarUids = ['calendar-1'] } = {}) {
  const transport = {
    reachable: true, discoveryFails: false,
    unreadableItems: new Set<string>(), failedCollections: new Set<string>(), failedMetadata: new Set<string>(), missingMetadata: new Set<string>(),
  }
  const request = async <T,>(respond: () => T): Promise<T> => {
    if (!transport.reachable) throw new TypeError('Failed to fetch')
    return respond()
  }
  const uploaded = new Map<string, string>()
  const makeItem = (uid: string, initial: string) => {
    let content = initial
    let meta: Record<string, unknown> = { name: uid }
    uploaded.set(uid, initial)
    const item = {
      uid,
      isDeleted: false,
      getContent: async () => {
        if (transport.unreadableItems.has(uid)) throw new Error('synthetic private event')
        return content
      },
      setContent: async (next: string) => { content = next },
      getMeta: () => meta,
      setMeta: (next: Record<string, unknown>) => { meta = next },
      delete: () => { item.isDeleted = true },
      _clone: () => ({
        uid,
        encryptedItem: { lastEtag: 'server-revision' },
        isDeleted: false,
        delete() { this.isDeleted = true },
      }),
    }
    return item
  }
  const collection = (uid: string) => ({ uid, isDeleted: false, verify: () => true, getMeta: () => ({ name: uid }) })
  const collectionsByType: Record<string, any[]> = {
    [CALENDAR]: calendarUids.map(collection),
    [TASKS]: [collection('tasks-1')],
    [CONTACTS]: [collection('contacts-1')],
    [NOTES]: [],
    [PREFERENCES]: [collection('preferences-1')],
  }
  const itemsByCollection = new Map<string, any[]>([['tasks-1', [makeItem('task-1', SERVER_CONTENT)]]])

  const list = vi.fn((type: string) => request(() => {
    if (transport.discoveryFails && type === CALENDAR) throw new Error('Collection discovery unavailable')
    return { data: collectionsByType[type] ?? [], stoken: 'end', done: true }
  }))
  const create = vi.fn(async (type: string) => collection(`created-${type}`))
  const upload = vi.fn((created: any) => request(() => { void created }))
  const batch = vi.fn((items: any[]) => request(async () => {
    for (const item of items) uploaded.set(item.uid, await item.getContent())
  }))
  const transaction = vi.fn((items: { uid: string; isDeleted: boolean }[]) => request(() => {
    for (const item of items) {
      if (item.isDeleted) uploaded.delete(item.uid)
    }
  }))
  const revisions = new Map<string, number>()
  const listItems = vi.fn((uid: string, stoken?: string) => request(() => {
    if (transport.failedCollections.has(uid)) throw new TypeError('Failed to fetch')
    const revision = revisions.get(uid)
    const cursor = trackCursors ? (revision ? `${uid}-cursor-${revision}` : `${uid}-cursor`) : null
    return {
      data: stoken && stoken === cursor ? [] : itemsByCollection.get(uid) ?? [],
      stoken: cursor,
      done: true,
    }
  }))
  const manager = {
    list,
    create,
    upload,
    fetch: vi.fn((uid: string) => request(() => {
      if (transport.missingMetadata.has(uid)) throw Object.assign(new Error('Collection is missing'), { name: 'NotFoundError' })
      if (transport.failedMetadata.has(uid)) throw new TypeError('Failed to fetch collection metadata')
      return Object.values(collectionsByType).flat().find((entry) => entry.uid === uid)
    })),
    getItemManager: (owner: { uid: string }) => ({
      list: ({ stoken }: { stoken?: string } = {}) => listItems(owner.uid, stoken),
      create: vi.fn(async (_meta: unknown, content: string) => makeItem(`created-item-${uploaded.size}`, content)),
      batch,
      transaction,
    }),
  }
  const account = { getCollectionManager: () => manager }
  coreMock.restoreSession.mockResolvedValue(account)
  return { transport, list, fetch: manager.fetch, listItems, create, upload, batch, transaction,
    setCalendarEvent: (calendarUid = 'calendar-1', uid = 'event-1', title = 'Server event') => {
      if (itemsByCollection.has(calendarUid)) revisions.set(calendarUid, (revisions.get(calendarUid) ?? 0) + 1)
      itemsByCollection.set(calendarUid, [makeItem(uid, [
        'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', `UID:logical-${uid}`,
        'DTSTART:20260601T120000Z', 'DTEND:20260601T130000Z', `SUMMARY:${title}`,
        'END:VEVENT', 'END:VCALENDAR',
      ].join('\r\n'))])
    },
    setContact: (uid = 'contact-1') => {
      itemsByCollection.set('contacts-1', [makeItem(uid, ['BEGIN:VCARD', 'VERSION:3.0', 'FN:Server contact', 'END:VCARD'].join('\r\n'))])
    },
    uploadedContent: (uid: string) => uploaded.get(uid) }
}

function visibleDomainState() {
  const state = useEtebaseStore.getState().domainLoadState
  return Object.fromEntries(VISIBLE.map((key) => [key, state[key]]))
}

const queuedEdit = () => enqueue(
  { type: 'update', collectionType: 'tasks', collectionUid: 'tasks-1', itemUid: 'task-1', content: EDITED_CONTENT },
  queueGuard(),
)

describe('SyncProvider network initialization with a queued offline change (#748)', () => {
  beforeEach(async () => {
    await resetRealOfflineQueue()
    await resetDataCache()
    _setEnvelopeKeyForTests(await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']))
    _setEncryptedCacheAvailableForTests(true)
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useSyncStore.setState(useSyncStore.getInitialState(), true)
    useTaskStore.setState({ tasks: [] })
    useCalendarStore.setState({ events: [] })
    usePreferencesSyncStore.getState().destroy()
    coreMock.restoreSession.mockReset()
    coreMock.getAccountFingerprint.mockReset().mockReturnValue(TEST_FINGERPRINT)
    toastMock.showErrorToast.mockReset()
    sentryMock.captureException.mockReset()
    engineControl.instances.length = 0
    engineControl.real = false
  })

  it('control: a healthy initialization replays the queued change during startup', async () => {
    const server = fakeServer()
    await queuedEdit()

    const { unmount } = render(<SyncProvider><div /></SyncProvider>)
    try {
      await waitFor(() => expect(server.uploadedContent('task-1')).toBe(EDITED_CONTENT))
      await waitFor(async () => expect(await getAll(queueGuard())).toEqual([]))
      // The replay is followed by a sync cycle; let it settle.
      await waitFor(() => expect(engineControl.instances[0]?.syncNow).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(useSyncStore.getState().syncStatus).toBe('synced'))

      expect(visibleDomainState()).toEqual({ calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded' })
      expect(server.batch).toHaveBeenCalledTimes(1)
      expect(useSyncStore.getState().pendingQueueCount).toBe(0)
      expect(useTaskStore.getState().tasks.map((task) => [task.id, task.title])).toEqual([['task-1', 'Edited while offline']])
      expect(sentryMock.captureException).not.toHaveBeenCalled()
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    } finally {
      unmount()
    }
  })

  it.each([false, true])('replays the queued change after discovery recovers (real engine %s)', async (real) => {
    engineControl.real = real
    const server = fakeServer()
    server.transport.reachable = false
    const onLine = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false)
    await queuedEdit()

    const { unmount } = render(<SyncProvider><div /></SyncProvider>)
    try {
      // Reload while the server is unreachable: the session restores, discovery fails.
      await waitFor(() => expect(useSyncStore.getState()).toMatchObject({ syncStatus: 'offline', partialLoad: true }))
      expect(useSyncStore.getState().lastSyncedAt).toBeNull()
      const failed = useEtebaseStore.getState()
      expect(coreMock.restoreSession).toHaveBeenCalledTimes(1)
      expect(server.list).toHaveBeenCalledWith(CALENDAR)
      expect(failed.account).toBeTruthy()
      expect(failed.accountFingerprint).toBe(TEST_FINGERPRINT)
      expect(failed.isInitialized).toBe(true)
      expect(failed.restoreBlocked).toBe(false)
      expect(failed.collections).toEqual({ calendar: [], tasks: [], contacts: [], notes: [], preferences: [] })
      expect(failed.syncEngine).toBeNull()
      expect(engineControl.instances).toHaveLength(0)
      expect(visibleDomainState()).toEqual({ calendar: 'failed', tasks: 'failed', contacts: 'failed', notes: 'failed' })
      expect(useSyncStore.getState().isOnline).toBe(false)
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      expect(server.create).not.toHaveBeenCalled()
      expect(server.batch).not.toHaveBeenCalled()
      expect(await getAll(queueGuard())).toEqual([
        expect.objectContaining({ type: 'update', itemUid: 'task-1', collectionUid: 'tasks-1', status: 'pending', retryCount: 0 }),
      ])
      const syncedBeforeReconnect = useSyncStore.getState().lastSyncedAt

      // The transport becomes healthy without another page load.
      server.transport.reachable = true
      onLine.mockReturnValue(true)
      act(() => { window.dispatchEvent(new Event('online')) })

      // The existing reconnect path rediscovers collections and reloads every domain.
      await waitFor(() => expect(visibleDomainState()).toEqual({ calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded' }))
      await waitFor(() => expect(useSyncStore.getState().lastSyncedAt).not.toBe(syncedBeforeReconnect))
      expect(useSyncStore.getState().syncStatus).toBe('synced')
      expect(useSyncStore.getState().isOnline).toBe(true)
      expect(useEtebaseStore.getState().collections.tasks.map((entry: any) => entry.uid)).toEqual(['tasks-1'])
      expect(useEtebaseStore.getState().itemCache.has('task-1')).toBe(true)
      if (real) expect(useEtebaseStore.getState().syncEngine?.appliesSnapshots).toBe(true)
      else {
        expect(engineControl.instances).toHaveLength(1)
        expect(engineControl.instances[0].start).toHaveBeenCalledTimes(1)
      }
      expect(server.create).not.toHaveBeenCalled()
      expect(sentryMock.captureException).not.toHaveBeenCalled()

      // Intended assertion: the change queued before the reload reaches the server.
      await waitFor(async () => {
        expect(await getAll(queueGuard())).toEqual([])
        expect(server.uploadedContent('task-1')).toBe(EDITED_CONTENT)
      }, { timeout: 3_000 })
      expect(useSyncStore.getState().pendingQueueCount).toBe(0)
    } finally {
      useEtebaseStore.getState().syncEngine?.stop()
      unmount()
      onLine.mockRestore()
    }
  })

  it('delivers an eligible conditional delete by UID while collection discovery fails', async () => {
    const server = fakeServer()
    server.transport.discoveryFails = true
    await enqueue({
      type: 'delete', collectionType: 'tasks', collectionUid: 'tasks-1', itemUid: 'task-1', expectedEtag: 'server-revision',
    }, queueGuard())

    const { unmount } = render(<SyncProvider><div /></SyncProvider>)
    try {
      await waitFor(() => expect(useSyncStore.getState().syncStatus).toBe('error'))
      expect(useEtebaseStore.getState().syncEngine).toBeNull()
      await waitFor(() => expect(server.transaction).toHaveBeenCalledTimes(1))
      expect(server.transaction).toHaveBeenCalledWith(
        [expect.objectContaining({ uid: 'task-1', encryptedItem: { lastEtag: 'server-revision' }, isDeleted: true })],
        undefined,
      )
      expect(server.uploadedContent('task-1')).toBeUndefined()
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    } finally {
      unmount()
    }
  })

  it('delivers a queued edit when a separate reconcile starts the missing engine', async () => {
    const server = fakeServer()
    server.transport.discoveryFails = true
    await queuedEdit()

    const { unmount } = render(<SyncProvider><div /></SyncProvider>)
    try {
      await waitFor(() => expect(useSyncStore.getState().syncStatus).toBe('error'))
      expect(useEtebaseStore.getState().syncEngine).toBeNull()
      expect(await getAll(queueGuard())).toEqual([
        expect.objectContaining({ itemUid: 'task-1', status: 'pending', retryCount: 0 }),
      ])

      server.transport.discoveryFails = false
      await act(() => useEtebaseStore.getState().reconcileCollections())
      expect(engineControl.instances).toHaveLength(1)

      await waitFor(async () => {
        expect(server.uploadedContent('task-1')).toBe(EDITED_CONTENT)
        expect(await getAll(queueGuard())).toEqual([])
      })
      expect(server.batch).toHaveBeenCalledTimes(1)
      expect(useSyncStore.getState().pendingQueueCount).toBe(0)
    } finally {
      unmount()
    }
  })

  it('leaves sync idle without recording success when the local session is missing', async () => {
    vi.mocked(secureGet).mockResolvedValueOnce(null)
    const { unmount } = render(<SyncProvider><div /></SyncProvider>)
    try {
      await waitFor(() => expect(useEtebaseStore.getState().restoreBlocked).toBe(true))
      await waitFor(() => expect(useSyncStore.getState()).toMatchObject({ syncStatus: 'synced', lastSyncedAt: null }))
      expect(coreMock.restoreSession).not.toHaveBeenCalled()
      expect(engineControl.instances).toHaveLength(0)
    } finally {
      unmount()
    }
  })

  it('retries failed discovery while the browser remains online', async () => {
    const server = fakeServer()
    server.transport.discoveryFails = true
    await queuedEdit()
    const timeout = vi.spyOn(globalThis, 'setTimeout')
    const { unmount } = render(<StrictMode><SyncProvider><div /></SyncProvider></StrictMode>)
    try {
      await waitFor(() => expect(useSyncStore.getState()).toMatchObject({
        syncStatus: 'error', isOnline: true, partialLoad: true, lastSyncedAt: null,
      }))
      expect(useEtebaseStore.getState().syncEngine).toBeNull()

      const scheduledRetry = () => {
        const index = timeout.mock.calls.findLastIndex(([, ms]) => ms === 30_000)
        expect(index).toBeGreaterThanOrEqual(0)
        clearTimeout(timeout.mock.results[index]?.value)
        act(() => (timeout.mock.calls[index]?.[0] as () => void)())
      }

      server.list.mockClear()
      scheduledRetry()
      act(() => useSyncStore.getState().simulateSyncCycle())
      await waitFor(() => expect(server.list).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(useSyncStore.getState().syncStatus).toBe('error'))
      expect(useSyncStore.getState().lastSyncedAt).toBeNull()
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()

      server.transport.discoveryFails = false
      scheduledRetry()
      await waitFor(() => expect(useSyncStore.getState()).toMatchObject({
        syncStatus: 'synced', isOnline: true, partialLoad: false,
      }))
      expect(engineControl.instances).toHaveLength(1)
      expect(useSyncStore.getState().lastSyncedAt).toBeInstanceOf(Date)
      expect(useTaskStore.getState().tasks.map((task) => [task.id, task.title])).toEqual([['task-1', 'Edited while offline']])
      expect(server.batch).toHaveBeenCalledTimes(1)
      expect(await getAll(queueGuard())).toEqual([])
      expect(usePreferencesSyncStore.getState().status).toBe('ready')
    } finally {
      unmount()
      timeout.mockRestore()
    }
  })

  it('keeps applying a healthy calendar’s deltas while another tracked calendar is missing', async () => {
    engineControl.real = true
    const server = fakeServer({ trackCursors: true, calendarUids: ['calendar-1', 'calendar-2'] })
    server.setCalendarEvent('calendar-1', 'event-1', 'Cached event')
    server.setCalendarEvent('calendar-2', 'event-2', 'Original title')
    const { unmount } = render(<SyncProvider><div /></SyncProvider>)
    try {
      await waitFor(() => expect(useEtebaseStore.getState().isInitialized).toBe(true))
      const engine = useEtebaseStore.getState().syncEngine
      expect(visibleDomainState().calendar).toBe('loaded')
      expect(engine.getStoken('calendar-1')).toBe('calendar-1-cursor')
      expect(engine.getStoken('calendar-2')).toBe('calendar-2-cursor')
      const outcome = vi.fn()

      server.transport.missingMetadata.add('calendar-1')
      server.fetch.mockClear()
      await act(() => engine.syncNow(outcome))

      server.setCalendarEvent('calendar-2', 'event-2', 'Updated remotely')
      server.listItems.mockClear()
      await act(() => engine.syncNow(outcome))

      expect(outcome.mock.calls).toEqual([[false], [false]])
      expect(server.fetch.mock.calls.filter(([uid]) => uid === 'calendar-1')).toHaveLength(2)
      expect(server.listItems.mock.calls.filter(([uid]) => uid === 'calendar-2')).toEqual([['calendar-2', 'calendar-2-cursor']])
      expect(engine.getStoken('calendar-1')).toBe('calendar-1-cursor')
      expect(engine.getStoken('calendar-2')).toBe('calendar-2-cursor-1')
      expect(useCalendarStore.getState().events.map(({ id, title }) => [id, title])).toEqual([
        ['event-1', 'Cached event'], ['event-2', 'Updated remotely'],
      ])
      expect(visibleDomainState().calendar).toBe('loaded')
      expect(useSyncStore.getState()).toMatchObject({ partialLoad: false, partialLoadDomainCount: 0 })
    } finally {
      unmount()
      useEtebaseStore.getState().syncEngine?.stop()
    }
  })

  it('shows a report link after Sync now fails to fetch calendar metadata and clears the warning after a healthy poll', async () => {
    engineControl.real = true
    const server = fakeServer({ trackCursors: true })
    server.setCalendarEvent()
    const previousAuth = useAuthStore.getState().isAuthenticated
    useAuthStore.setState({ isAuthenticated: true })
    const mounted = renderWithIntl(<SyncProvider><div onClick={event => {
      if ((event.target as Element).closest('a')) event.preventDefault()
    }}><SyncIndicator /><PartialLoadBanner /></div></SyncProvider>)
    try {
      await waitFor(() => expect(useEtebaseStore.getState().isInitialized).toBe(true))
      await waitFor(() => expect(usePreferencesSyncStore.getState().status).toBe('ready'))
      const engine = useEtebaseStore.getState().syncEngine
      expect(engine.getStoken('calendar-1')).toBe('calendar-1-cursor')
      expect(useCalendarStore.getState().events.map((event) => event.id)).toEqual(['event-1'])

      server.transport.failedMetadata.add('calendar-1')
      server.transport.failedCollections.add('preferences-1')
      fireEvent.click(mounted.getByRole('button', { name: 'Sync now' }))
      await waitFor(() => expect(useSyncStore.getState().syncStatus).toBe('error'))
      expect(visibleDomainState()).toEqual({ calendar: 'failed', tasks: 'loaded', contacts: 'loaded', notes: 'loaded' })
      expect(useSyncStore.getState()).toMatchObject({ partialLoad: true, partialLoadDomainCount: 1 })
      expect(usePreferencesSyncStore.getState().status).toBe('failed')
      expect(useCalendarStore.getState().events.map((event) => event.id)).toEqual(['event-1'])
      expect(engine.getStoken('calendar-1')).toBe('calendar-1-cursor')
      expect(mounted.getByRole('link', { name: 'Report this failure' })).toHaveAttribute('href', '/settings/report?reason=domain&domains=calendar')
      await waitFor(async () => {
        const owner = activityOwner()
        expect(owner).toBeTruthy()
        expect((await accessActivityLog(owner!)).entries).toEqual(expect.arrayContaining([
          expect.objectContaining({ code: 'calendar_load_failed', count: 1 }),
        ]))
        expect((await accessReportActivity(owner!)).history).toContainEqual(
          expect.objectContaining({ kind: 'failed', stage: 'download', reason: 'download_failed', service: 'calendar' }),
        )
      })
      fireEvent.click(mounted.getByRole('link', { name: 'Report this failure' }))
      window.history.replaceState(null, '', '/settings/report?reason=domain&domains=calendar')
      const report = renderWithIntl(<ReportProblemPage />)
      const preview = await report.findByLabelText('Activity log that will be included')
      const selected = {
        kind: 'failed', hours_ago: 0, stage: 'download', reason: 'download_failed', service: 'calendar',
      }
      expect(preview.textContent).toContain(JSON.stringify(selected, null, 2).split('\n').slice(1, -1).map(line => '  ' + line).join('\n'))
      expect(preview.textContent).not.toContain('calendar-1')

      server.transport.failedMetadata.clear()
      server.transport.failedCollections.clear()
      server.listItems.mockClear()
      await act(() => engine.syncNow())
      await waitFor(() => expect(usePreferencesSyncStore.getState().status).toBe('ready'))
      expect(useSyncStore.getState()).toMatchObject({ syncStatus: 'synced', partialLoad: false, partialLoadDomainCount: 0 })
      expect(visibleDomainState()).toEqual({ calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded' })
      expect(useCalendarStore.getState().events.map((event) => event.id)).toEqual(['event-1'])
      expect(server.listItems.mock.calls.filter(([uid]) => uid === 'calendar-1')).toEqual([['calendar-1', undefined]])
      expect(server.listItems.mock.calls.filter(([uid]) => uid === 'tasks-1')).toEqual([['tasks-1', 'tasks-1-cursor']])
      expect(server.listItems.mock.calls.filter(([uid]) => uid === 'contacts-1')).toEqual([['contacts-1', 'contacts-1-cursor']])
      expect(mounted.queryByRole('link', { name: 'Report this failure' })).toBeNull()
      await waitFor(async () => expect((await accessReportActivity(activityOwner()!)).history).toContainEqual(
        expect.objectContaining({ kind: 'recovered', stage: 'download', service: 'calendar' }),
      ))
      expect(preview.textContent).not.toContain('recovered')
      report.unmount()

      server.listItems.mockClear()
      await act(() => engine.syncNow())
      expect(server.listItems.mock.calls.filter(([uid]) => uid === 'calendar-1')).toEqual([['calendar-1', 'calendar-1-cursor']])
      expect(useCalendarStore.getState().events.map((event) => event.id)).toEqual(['event-1'])
    } finally {
      window.history.replaceState(null, '', '/')
      mounted.unmount()
      useEtebaseStore.getState().syncEngine?.stop()
      useAuthStore.setState({ isAuthenticated: previousAuth })
    }
  })

  it('keeps session failure evidence only once the same authenticated generation binds its cache', async () => {
    fakeServer()
    coreMock.restoreSession.mockRejectedValueOnce(new Error('synthetic private session detail'))
    const previousAuth = useAuthStore.getState().isAuthenticated
    useAuthStore.setState({ isAuthenticated: true })
    try {
      await act(() => useEtebaseStore.getState().initialize())
      expect(activityOwner()).toBeNull()
      await act(() => useEtebaseStore.getState().initialize())
      await waitFor(async () => {
        const { history } = await accessReportActivity(activityOwner()!)
        expect(history.filter(row => row.stage === 'session')).toEqual([
          expect.objectContaining({ kind: 'failed', stage: 'session', reason: 'session_failed' }),
          expect.objectContaining({ kind: 'recovered', stage: 'session' }),
        ])
        expect(JSON.stringify(history)).not.toContain('synthetic private session detail')
      })
    } finally {
      useEtebaseStore.getState().syncEngine?.stop()
      useAuthStore.setState({ isAuthenticated: previousAuth })
    }
  })

  it('records an apply failure after a real engine download without including the error or item', async () => {
    engineControl.real = true
    const server = fakeServer({ trackCursors: true })
    server.setCalendarEvent()
    const previousAuth = useAuthStore.getState().isAuthenticated
    useAuthStore.setState({ isAuthenticated: true })
    const mounted = renderWithIntl(<SyncProvider><PartialLoadBanner /></SyncProvider>)
    try {
      await waitFor(() => expect(useEtebaseStore.getState().isInitialized).toBe(true))
      server.setCalendarEvent('calendar-1', 'event-1', 'Synthetic update')
      server.transport.unreadableItems.add('event-1')
      const engine = useEtebaseStore.getState().syncEngine
      await act(() => engine.syncNow())
      await waitFor(async () => {
        const { history } = await accessReportActivity(activityOwner()!)
        expect(history).toContainEqual(expect.objectContaining({
          kind: 'failed', stage: 'apply', reason: 'apply_failed', service: 'calendar',
        }))
        expect(JSON.stringify(history)).not.toMatch(/event-1|synthetic private event/)
      })
    } finally {
      mounted.unmount()
      useEtebaseStore.getState().syncEngine?.stop()
      useAuthStore.setState({ isAuthenticated: previousAuth })
    }
  })

  it('records a startup parse failure in the history only, with its cause and without content', async () => {
    const server = fakeServer()
    server.setContact()
    const core = await import('@silentsuite/core')
    const parse = vi.mocked(core.deserializeContact)
    const original = parse.getMockImplementation()
    parse.mockImplementation(() => { throw new Error('synthetic private contact') })
    const previousAuth = useAuthStore.getState().isAuthenticated
    useAuthStore.setState({ isAuthenticated: true })
    const mounted = renderWithIntl(<SyncProvider><PartialLoadBanner /></SyncProvider>)
    try {
      await waitFor(() => expect(useEtebaseStore.getState().isInitialized).toBe(true))
      await waitFor(async () => {
        const { history } = await accessReportActivity(activityOwner()!)
        expect(history).toContainEqual(expect.objectContaining({
          kind: 'failed', stage: 'apply', reason: 'apply_failed', service: 'contacts', cause: 'other',
        }))
        expect(JSON.stringify(history)).not.toMatch(/synthetic private contact|contact-1/)
      })
      // As before, an unapplied startup load marks the list failed, and a guided report does not
      // select this history row.
      expect(useEtebaseStore.getState().domainLoadState.contacts).toBe('failed')
      establishReportSelection('domain', ['contacts'])
      expect(takeReportSelection('domain')).toBeUndefined()
    } finally {
      parse.mockImplementation(original!)
      mounted.unmount()
      useEtebaseStore.getState().syncEngine?.stop()
      useAuthStore.setState({ isAuthenticated: previousAuth })
    }
  })

  it('recovers a failed initial calendar snapshot and preference read on the next real engine poll', async () => {
    engineControl.real = true
    const server = fakeServer()
    server.setCalendarEvent()
    server.transport.failedCollections.add('calendar-1')
    server.transport.failedCollections.add('preferences-1')
    const { unmount } = render(<SyncProvider><div /></SyncProvider>)
    try {
      await waitFor(() => expect(useEtebaseStore.getState().isInitialized).toBe(true))
      await waitFor(() => expect(usePreferencesSyncStore.getState().status).toBe('failed'))
      expect(useSyncStore.getState()).toMatchObject({ partialLoad: true, partialLoadDomainCount: 1 })
      expect(useCalendarStore.getState().events).toEqual([])

      server.transport.failedCollections.clear()
      await act(() => useEtebaseStore.getState().syncEngine.syncNow())
      await waitFor(() => expect(usePreferencesSyncStore.getState().status).toBe('ready'))
      expect(useSyncStore.getState()).toMatchObject({ partialLoad: false, partialLoadDomainCount: 0 })
      expect(useCalendarStore.getState().events.map((event) => event.id)).toEqual(['event-1'])
    } finally {
      unmount()
      useEtebaseStore.getState().syncEngine?.stop()
    }
  })

  it('recovers failed calendar and preference reads on a successful poll without change events', async () => {
    const server = fakeServer()
    server.setCalendarEvent()
    const { unmount } = render(<SyncProvider><div /></SyncProvider>)
    try {
      await waitFor(() => expect(useSyncStore.getState().syncStatus).toBe('synced'))
      await waitFor(() => expect(usePreferencesSyncStore.getState().status).toBe('ready'))
      expect(useCalendarStore.getState().events.map((event) => event.id)).toEqual(['event-1'])

      server.transport.failedCollections.add('calendar-1')
      server.transport.failedCollections.add('preferences-1')
      act(() => useSyncStore.getState().simulateSyncCycle())
      await waitFor(() => expect(useSyncStore.getState()).toMatchObject({ syncStatus: 'synced', partialLoadDomainCount: 1 }))
      expect(usePreferencesSyncStore.getState().status).toBe('failed')
      expect(useCalendarStore.getState().events.map((event) => event.id)).toEqual(['event-1'])

      server.listItems.mockClear()
      act(() => engineControl.instances[0].reportPollResult(false))
      expect(server.listItems).not.toHaveBeenCalled()

      server.transport.failedCollections.clear()
      act(() => {
        engineControl.instances[0].reportPollResult(true)
        engineControl.instances[0].reportPollResult(true)
      })
      await waitFor(() => expect(useSyncStore.getState().partialLoad).toBe(false))
      await waitFor(() => expect(usePreferencesSyncStore.getState().status).toBe('ready'))
      expect(useCalendarStore.getState().events.map((event) => event.id)).toEqual(['event-1'])
      expect(server.listItems.mock.calls.map(([uid]) => uid).sort()).toEqual(['calendar-1', 'preferences-1'])

      act(() => engineControl.instances[0].reportPollResult(true))
      expect(server.listItems).toHaveBeenCalledTimes(2)
    } finally {
      unmount()
    }
  })

})

function ContactTitle({ painted }: { painted: (name: string) => void }) {
  const name = useContactStore(s => s.contacts.find(c => c.id === '500')?.displayName ?? '')
  useLayoutEffect(() => { painted(name) }, [name, painted])
  return <output>{name}</output>
}

describe('real engine and provider over an in-memory SDK server', () => {
  it('starts from the last snapshot page, applies a between-snapshot edit and only parses the next changed row', async () => {
    await resetRealOfflineQueue()
    await resetDataCache()
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useSyncStore.setState(useSyncStore.getInitialState(), true)
    useContactStore.setState({contacts: []})
    engineControl.real = true
    const core = await import('@silentsuite/core')
    const parse = vi.mocked(core.deserializeContact)
    parse.mockClear()
    const counts = { full: 0, content: 0 }
    const contact = (id: number, title: string) => ({
      uid: String(id), isDeleted: false, etag: title, encryptedItem: {lastEtag: title},
      getMeta: () => ({}), getContent: async () => {
        counts.content++
        return ['BEGIN:VCARD', 'VERSION:3.0', 'FN:' + title, 'N:' + title + ';;;;', 'END:VCARD'].join('\r\n')
      },
    })
    const rows = Array.from({length: 1000}, (_, i) => contact(i, 'Original ' + i))
    const types = [CALENDAR, TASKS, CONTACTS, NOTES]
    let revision = 0
    let pollStart = 0
    const bookCursors: (string | undefined)[] = []
    const makeCollection = (uid: string) => ({uid, verify: () => true, getMeta: () => ({name: uid})})
    const manager = {
      list: async (type: string) => ({data: types.includes(type) ? [makeCollection(type)] : [], done: true}),
      fetch: async (uid: string) => makeCollection(uid),
      getItemManager: (col: {uid: string}) => ({
        list: async ({stoken}: {stoken?: string}) => {
          if (col.uid !== CONTACTS) return {data: [], stoken: 'empty', done: true}
          bookCursors.push(stoken)
          if (!stoken) {
            counts.full++
            return {data: rows.slice(0, 500), stoken: 'next-page', done: false}
          }
          if (stoken === 'next-page') {
            const last = rows.slice(500)
            // The other client edits the book after this response has been composed.
            const baselineRevision = revision
            if (revision === 0) {
              rows[500] = contact(500, 'Between snapshot and poll')
              revision = 1
            }
            return {data: last, stoken: 'rev' + baselineRevision, done: true}
          }
          pollStart = performance.now()
          return {data: stoken === 'rev' + revision ? [] : [rows[500]], stoken: 'rev' + revision, done: true}
        },
      }),
    }
    coreMock.restoreSession.mockResolvedValue({getCollectionManager: () => manager})
    coreMock.getAccountFingerprint.mockReturnValue(TEST_FINGERPRINT)
    const commits = new Map<string, number>()
    const painted = (name: string) => { commits.set(name, performance.now()) }
    const mounted = render(<SyncProvider><ContactTitle painted={painted}/></SyncProvider>)
    try {
      await waitFor(() => expect(mounted.getByText('Between snapshot and poll')).toBeTruthy())
      await waitFor(() => expect(useEtebaseStore.getState().isInitialized).toBe(true))
      expect(bookCursors).toEqual([undefined, 'next-page', 'rev0'])
      expect(parse).toHaveBeenCalledTimes(1001)
      const engine = useEtebaseStore.getState().syncEngine!
      const full = counts.full
      const samples = []
      const timed = process.env.SS_SYNC_TIMING === '1'
      for (let i = 0; i < (timed ? 3 : 1); i++) {
        const name = 'Second client edit ' + i
        const content = counts.content
        parse.mockClear()
        const edited = performance.now()
        rows[500] = contact(500, name)
        revision++
        if (timed) {
          await waitFor(() => expect(mounted.getByText(name)).toBeTruthy(), {timeout: 35000, interval: 100})
        } else {
          await act(async () => { await engine.syncNow() })
          expect(mounted.getByText(name)).toBeTruthy()
        }
        expect(counts.full).toBe(full)
        expect(counts.content - content).toBe(1)
        expect(parse).toHaveBeenCalledTimes(1)
        samples.push({pollToDomMs: commits.get(name)! - pollStart, secondClientToDomMs: commits.get(name)! - edited})
      }
      if (timed) process.stdout.write('SYNC_DOM_TIMINGS ' + JSON.stringify(samples) + '\n')
      await act(async () => { await engine.syncNow() })
      expect(parse).toHaveBeenCalledTimes(1)
      expect(counts.full).toBe(full)
      engine.stop()
      mounted.unmount()
      useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
      useContactStore.setState({contacts: []})
      const priorLists = bookCursors.length
      const next = render(<SyncProvider><ContactTitle painted={painted}/></SyncProvider>)
      try {
        await waitFor(() => expect(useEtebaseStore.getState().isInitialized).toBe(true))
        expect(bookCursors.slice(priorLists)).toEqual([undefined, 'next-page', 'rev' + revision])
        expect(counts.full).toBe(full + 1)
      } finally { next.unmount() }
    } finally {
      useEtebaseStore.getState().syncEngine?.stop()
      mounted.unmount()
      engineControl.real = false
    }
  }, 110000)
})
