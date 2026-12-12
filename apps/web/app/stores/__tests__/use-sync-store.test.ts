import { describe, it, expect, beforeEach, onTestFinished, vi } from 'vitest'
import { useSyncStore } from '../use-sync-store'
import { getPendingCount, getStaleEntries, remove, replay } from '@/app/lib/offline-queue'
import { bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { bindNoteContactLinkSync } from '@/app/lib/note-contact-links/trigger'
import { useDomainSnapshotStore } from '@/app/stores/use-domain-snapshot-store'

const activityOutcome = vi.hoisted(() => vi.fn())
vi.mock('@/app/lib/sync-activity', () => ({ recordSyncOutcome: activityOutcome, recordActivity: vi.fn() }))
const etebaseMock = vi.hoisted(() => ({
  state: {
    account: {} as unknown,
    accountFingerprint: 'test-account',
    syncEngine: null as { syncNow: ReturnType<typeof vi.fn>; getStatus: () => string } | null,
    domainLoadState: { tasks: 'loaded', contacts: 'loaded', calendar: 'loaded', notes: 'loaded', preferences: 'unknown' },
    reconcileCollections: vi.fn().mockResolvedValue(undefined),
    refreshCollection: vi.fn().mockResolvedValue([]),
    replayQueuedMutation: vi.fn(),
    moveItem: vi.fn(),
  },
}))

const calendarStoreMock = vi.hoisted(() => ({
  events: [] as { id: string; calendarId?: string }[],
  syncFromRemote: vi.fn(),
}))

const preferencesSyncMock = vi.hoisted(() => ({
  loadFromRemote: vi.fn(async () => {}),
  pushNow: vi.fn(async () => true),
  setRemoteItemUid: vi.fn(),
}))

// Mock the heavy dependencies that simulateSyncCycle imports dynamically
vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: {
    getState: () => etebaseMock.state,
  },
}))

vi.mock('@silentsuite/core', () => ({
  deserializeTask: vi.fn(),
  deserializeContact: vi.fn(),
  deserializeCalendarEvent: vi.fn(),
  noteFromEtebaseItem: vi.fn((uid: string, content: string) => ({ id: uid, uid, title: 'note', content })),
}))

vi.mock('@/app/stores/use-task-store', () => ({
  useTaskStore: { getState: () => ({ syncFromRemote: vi.fn() }) },
}))

const contactStoreMock = vi.hoisted(() => ({ syncFromRemote: vi.fn() }))

vi.mock('@/app/stores/use-contact-store', () => ({
  useContactStore: { getState: () => contactStoreMock },
}))

vi.mock('@/app/stores/use-note-store', () => ({
  useNoteStore: { getState: () => ({ syncFromRemote: vi.fn() }) },
}))

vi.mock('@/app/stores/use-calendar-store', () => ({
  useCalendarStore: {
    getState: () => ({
      events: calendarStoreMock.events,
      syncFromRemote: (events: { id: string; calendarId?: string }[]) => {
        calendarStoreMock.events = events
        calendarStoreMock.syncFromRemote(events)
      },
    }),
  },
}))

vi.mock('@/app/stores/use-preferences-sync-store', () => ({
  usePreferencesSyncStore: {
    getState: () => preferencesSyncMock,
  },
}))

vi.mock('@/app/lib/offline-queue', () => ({
  ReplayNotConfirmedError: class ReplayNotConfirmedError extends Error {},
  replay: vi.fn().mockResolvedValue([]),
  getPendingCount: vi.fn().mockResolvedValue(0),
  getFailedCount: vi.fn().mockResolvedValue(0),
  getHeldCount: vi.fn().mockResolvedValue(0),
  onCountChange: vi.fn().mockReturnValue(() => {}),
  getStaleEntries: vi.fn().mockResolvedValue([]),
  remove: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/app/stores/use-toast-store', () => ({
  showErrorToast: vi.fn(),
}))

// A refused session token ends the session in the auth store (#1267); here only that it was asked to.
const refusal = vi.hoisted(() => ({ endSessionOnSyncRefusal: vi.fn(async () => true) }))
vi.mock('@/app/lib/sync-session-refusal', async (importOriginal) => ({ ...await importOriginal<object>(), ...refusal }))
const keptChanges = vi.hoisted(() => ({ dropReturnedKeptChange: vi.fn(async (_keptId: string) => {}) }))
vi.mock('@/app/lib/kept-changes', () => keptChanges)

function resetStore() {
  etebaseMock.state.account = {}
  etebaseMock.state.accountFingerprint = 'test-account'
  etebaseMock.state.syncEngine = null
  etebaseMock.state.domainLoadState = { tasks: 'loaded', contacts: 'loaded', calendar: 'loaded', notes: 'loaded', preferences: 'unknown' }
  etebaseMock.state.reconcileCollections.mockReset().mockResolvedValue(undefined)
  etebaseMock.state.refreshCollection.mockReset().mockResolvedValue([])
  etebaseMock.state.replayQueuedMutation.mockReset()
  etebaseMock.state.moveItem.mockReset()
  calendarStoreMock.events = []
  calendarStoreMock.syncFromRemote.mockReset()
  preferencesSyncMock.loadFromRemote.mockClear()
  preferencesSyncMock.pushNow.mockClear()
  preferencesSyncMock.setRemoteItemUid.mockClear()
  useSyncStore.setState({
    syncStatus: 'synced',
    lastSyncedAt: null,
    isOnline: true,
    error: null,
    pendingQueueCount: 0,
    failedQueueCount: 0,
    partialLoad: false,
    partialLoadDomainCount: 0,
  })
}

/** Wait for all pending microtasks/promises to flush */
function flushPromises() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0))
}

describe('useSyncStore', () => {
  beforeEach(() => {
    resetStore()
  })

  it('counts one failure when an inner poll handles an error and the outer refresh completes', async () => {
    activityOutcome.mockClear()
    // An incomplete poll can deliver other collections and leave the engine synced.
    etebaseMock.state.syncEngine = {
      syncNow: vi.fn(async (report: (success: boolean) => void) => report(false)),
      getStatus: () => 'synced',
    }
    useSyncStore.getState().simulateSyncCycle()
    await vi.waitFor(() => expect(activityOutcome).toHaveBeenCalledOnce())
    expect(activityOutcome).toHaveBeenCalledWith(getAccountEpoch(), 'sync_failed')
    expect(useSyncStore.getState().syncStatus).toBe('synced')
  })

  it('keeps the previous timestamp and failure on a deferred manual snapshot until a genuine result arrives', async () => {
    activityOutcome.mockClear()
    const previous = new Date(12345)
    useSyncStore.setState({ syncStatus: 'error', error: 'Prior error', lastSyncedAt: previous })
    const refreshSnapshots = vi.fn().mockResolvedValueOnce('deferred').mockResolvedValueOnce(false)
    etebaseMock.state.syncEngine = Object.assign({ syncNow: vi.fn(), getStatus: () => 'synced' },
      { appliesSnapshots: true, refreshSnapshots })
    useSyncStore.getState().simulateSyncCycle()
    await vi.waitFor(() => expect(useSyncStore.getState().syncStatus).toBe('error'))
    expect(activityOutcome).not.toHaveBeenCalled()
    expect(useSyncStore.getState()).toMatchObject({ error: 'Prior error', lastSyncedAt: previous })
    useSyncStore.getState().simulateSyncCycle()
    await vi.waitFor(() => expect(activityOutcome).toHaveBeenCalledExactlyOnceWith(getAccountEpoch(), 'sync_failed'))
    expect(useSyncStore.getState()).toMatchObject({ syncStatus: 'error', lastSyncedAt: previous })
  })

  it('setSyncStatus updates the status', () => {
    useSyncStore.getState().setSyncStatus('syncing')
    expect(useSyncStore.getState().syncStatus).toBe('syncing')
  })

  it('setOnline updates online state', () => {
    useSyncStore.getState().setOnline(false)
    expect(useSyncStore.getState().isOnline).toBe(false)
  })

  it('setError updates error state', () => {
    useSyncStore.getState().setError('Connection lost')
    expect(useSyncStore.getState().error).toBe('Connection lost')

    useSyncStore.getState().setError(null)
    expect(useSyncStore.getState().error).toBeNull()
  })

  it('simulateSyncCycle transitions synced→syncing→synced', async () => {
    expect(useSyncStore.getState().syncStatus).toBe('synced')

    useSyncStore.getState().simulateSyncCycle()
    expect(useSyncStore.getState().syncStatus).toBe('syncing')

    // The cycle uses dynamic imports and Promises — wait for them to resolve
    await flushPromises()
    expect(useSyncStore.getState().syncStatus).toBe('synced')
    expect(useSyncStore.getState().lastSyncedAt).toBeInstanceOf(Date)
    expect(preferencesSyncMock.loadFromRemote).toHaveBeenCalledTimes(1)
    expect(preferencesSyncMock.pushNow).not.toHaveBeenCalled()
  })

  it.each(['manual sync', 'online recovery'])('requests private link discovery after %s', async (trigger) => {
    const refresh = vi.fn()
    onTestFinished(bindNoteContactLinkSync({ refresh, reset: vi.fn(), moved: vi.fn() }))
    if (trigger === 'manual sync') {
      useSyncStore.getState().simulateSyncCycle()
    } else {
      onTestFinished(useSyncStore.getState().initializeSync())
      await flushPromises()
      useSyncStore.getState().setOnline(false)
      window.dispatchEvent(new Event('online'))
      expect(useSyncStore.getState().isOnline).toBe(true)
      await vi.waitFor(() => expect(etebaseMock.state.reconcileCollections).toHaveBeenCalled())
    }
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledExactlyOnceWith(getAccountEpoch()))
  })

  it('keeps a failed engine poll visible after successful full domain refreshes', async () => {
    activityOutcome.mockClear()
    const previous = new Date('2026-01-01T00:00:00Z')
    useSyncStore.setState({ lastSyncedAt: previous })
    const getStatus = vi.fn(() => 'error')
    etebaseMock.state.syncEngine = { syncNow: vi.fn().mockResolvedValue(undefined), getStatus }
    useSyncStore.getState().simulateSyncCycle()
    await flushPromises()

    expect(etebaseMock.state.refreshCollection).toHaveBeenCalledTimes(4)
    expect(calendarStoreMock.syncFromRemote).toHaveBeenCalled()
    expect(useSyncStore.getState()).toMatchObject({ syncStatus: 'error', lastSyncedAt: previous, partialLoad: false })
    expect(useSyncStore.getState().error).toBeTruthy()
    expect(activityOutcome).toHaveBeenCalledExactlyOnceWith(getAccountEpoch(), 'sync_failed')

    getStatus.mockReturnValue('synced')
    useSyncStore.getState().simulateSyncCycle()
    await flushPromises()
    expect(useSyncStore.getState().syncStatus).toBe('synced')
    expect(useSyncStore.getState().lastSyncedAt!.getTime()).toBeGreaterThan(previous.getTime())
    expect(useSyncStore.getState().error).toBeNull()
    expect(activityOutcome.mock.calls).toEqual([[getAccountEpoch(), 'sync_failed'], [getAccountEpoch(), 'success']])
  })

  it('never age-purges unconfirmed or checkpointed queue entries during sync', async () => {
    vi.mocked(getStaleEntries).mockResolvedValueOnce([{
      id: 'old-unconfirmed', type: 'move', collectionType: 'calendar',
      collectionUid: 'source', targetCollectionUid: 'target', itemUid: 'item-1',
      content: 'encrypted-at-rest-content', createdAt: 0, retryCount: 0,
      status: 'pending', accountFingerprint: 'test-account',
      replayPhase: 'target-confirmed', confirmedTargetUid: 'target-item',
    }])

    useSyncStore.getState().simulateSyncCycle()
    await vi.waitFor(() => expect(useSyncStore.getState().syncStatus).toBe('synced'))

    expect(getStaleEntries).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
  })

  it('simulateSyncCycle does nothing when offline', () => {
    useSyncStore.getState().setOnline(false)
    useSyncStore.getState().simulateSyncCycle()

    // Should remain synced (not transition to syncing)
    expect(useSyncStore.getState().syncStatus).toBe('synced')
  })

  it('quietly cancels a manual sync cycle when the account epoch changes', async () => {
    let releaseReconcile!: () => void
    etebaseMock.state.reconcileCollections.mockImplementationOnce(() => new Promise<void>((resolve) => {
      releaseReconcile = resolve
    }))

    useSyncStore.getState().simulateSyncCycle()
    await flushPromises()
    bumpAccountEpoch()
    useSyncStore.setState({ syncStatus: 'synced', error: null, lastSyncedAt: null })
    releaseReconcile()
    await flushPromises()
    await flushPromises()

    expect(etebaseMock.state.refreshCollection).not.toHaveBeenCalled()
    expect(preferencesSyncMock.loadFromRemote).not.toHaveBeenCalled()
    expect(useSyncStore.getState()).toMatchObject({ syncStatus: 'synced', error: null, lastSyncedAt: null })
  })

  it('supports offline→syncing→synced transition', async () => {
    // Go offline
    useSyncStore.getState().setSyncStatus('offline')
    useSyncStore.getState().setOnline(false)
    expect(useSyncStore.getState().syncStatus).toBe('offline')

    // Come back online
    useSyncStore.getState().setOnline(true)
    useSyncStore.getState().simulateSyncCycle()
    expect(useSyncStore.getState().syncStatus).toBe('syncing')

    await flushPromises()
    expect(useSyncStore.getState().syncStatus).toBe('synced')
  })

  it('reconciles collection deletion from another device before refreshing items', async () => {
    const syncNow = vi.fn().mockResolvedValue(undefined)
    etebaseMock.state.syncEngine = { syncNow, getStatus: () => 'synced' }

    useSyncStore.getState().simulateSyncCycle()

    await flushPromises()
    await flushPromises()
    expect(etebaseMock.state.reconcileCollections).toHaveBeenCalledTimes(1)
    expect(syncNow).toHaveBeenCalledTimes(1)
    expect(etebaseMock.state.refreshCollection).toHaveBeenCalledTimes(4)
    expect(etebaseMock.state.refreshCollection).toHaveBeenCalledWith('tasks')
    expect(etebaseMock.state.refreshCollection).toHaveBeenCalledWith('contacts')
    expect(etebaseMock.state.refreshCollection).toHaveBeenCalledWith('calendar')
    expect(etebaseMock.state.refreshCollection).toHaveBeenCalledWith('notes')

    const reconcileOrder = etebaseMock.state.reconcileCollections.mock.invocationCallOrder[0]!
    const firstRefreshOrder = etebaseMock.state.refreshCollection.mock.invocationCallOrder[0]!
    expect(reconcileOrder).toBeLessThan(firstRefreshOrder)
  })

  it('publishes reloaded contacts with their unsupported properties through the real deserializer (#865)', async () => {
    // Contacts deserialize through the real core parser, so the mock cannot fabricate preservation.
    const actual = await vi.importActual<typeof import('@silentsuite/core')>('@silentsuite/core')
    const { serializeContact } = actual
    const core = await import('@silentsuite/core')
    vi.mocked(core.deserializeContact).mockImplementation(actual.deserializeContact)
    const extras = ['X-TESTA:testA', 'X-TestB:testB', 'item4.URL:https://example.invalid', 'item4.X-ABLabel:Site']
    const content = ['BEGIN:VCARD', 'VERSION:3.0', 'UID:reload-865', 'FN:John Doe', 'TEL;TYPE=cell:+1 234 567890', ...extras, 'REV:20261024T000000Z', 'END:VCARD'].join('\r\n')
    contactStoreMock.syncFromRemote.mockClear()
    etebaseMock.state.refreshCollection.mockImplementation(async (type: string) =>
      type === 'contacts' ? [{ uid: 'reload-item', collectionUid: 'contacts-1', revision: 'rev-1', content }] : [])

    useSyncStore.getState().simulateSyncCycle()
    await vi.waitFor(() => expect(contactStoreMock.syncFromRemote).toHaveBeenCalledTimes(1))

    const published = contactStoreMock.syncFromRemote.mock.calls[0]![0] as import('@silentsuite/core').Contact[]
    expect(published).toHaveLength(1)
    expect(published[0]).toMatchObject({ id: 'reload-item', listId: 'contacts-1', revision: 'rev-1', displayName: 'John Doe', unknownProperties: extras })
    const edited = serializeContact({ ...published[0]!, displayName: 'John Q. Doe' })
    expect(edited).toContain('FN:John Q. Doe')
    expect(edited.split('\r\n').filter((line) => extras.includes(line))).toEqual(extras)
    vi.mocked(core.deserializeContact).mockReset()
  })

  it('skips an event or task that does not parse instead of failing the whole sync cycle', async () => {
    // The core parsers throw these for an item without DTSTART or without a VTODO.
    const core = await import('@silentsuite/core')
    vi.mocked(core.deserializeCalendarEvent).mockImplementation(((content: string) => {
      if (content.includes('Secret title')) throw new Error('VEVENT missing required DTSTART property')
      return { title: 'Kept' }
    }) as never)
    vi.mocked(core.deserializeTask).mockImplementation(((content: string) => {
      if (!content.includes('VTODO')) throw new Error('VCALENDAR contains no VTODO component')
      return { title: 'Kept task' }
    }) as never)
    const goodEvent = 'BEGIN:VEVENT DTSTART SUMMARY:Kept'
    const noDtstart = 'BEGIN:VEVENT UID:bad-event SUMMARY:Secret title'
    const goodTask = 'BEGIN:VTODO SUMMARY:Kept task'
    const noVtodo = 'BEGIN:VCALENDAR END:VCALENDAR'
    etebaseMock.state.refreshCollection.mockImplementation(async (type: string) => {
      if (type === 'calendar') return [
        { uid: 'item-bad', collectionUid: 'cal-1', content: noDtstart },
        { uid: 'item-good', collectionUid: 'cal-1', content: goodEvent },
      ]
      if (type === 'tasks') return [
        { uid: 'task-bad', collectionUid: 'list-1', content: noVtodo },
        { uid: 'task-good', collectionUid: 'list-1', content: goodTask },
      ]
      return []
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    try {
      useSyncStore.getState().simulateSyncCycle()
      await vi.waitFor(() => expect(useSyncStore.getState().syncStatus).toBe('synced'))

      expect(calendarStoreMock.syncFromRemote).toHaveBeenCalledTimes(1)
      expect(calendarStoreMock.events.map((event) => event.id)).toEqual(['item-good'])
      expect(preferencesSyncMock.loadFromRemote).toHaveBeenCalledTimes(1)
      // Only a count is reported: no uid, title or content of the bad item.
      const logged = JSON.stringify(warn.mock.calls)
      expect(logged).toMatch(/1 calendar/)
      expect(logged).toMatch(/1 tasks?/)
      expect(logged).not.toMatch(/bad-event|item-bad|task-bad|Secret title/)
    } finally {
      warn.mockRestore()
      vi.mocked(core.deserializeCalendarEvent).mockReset()
      vi.mocked(core.deserializeTask).mockReset()
    }
  })

  it('does not replace a domain store when that domain refresh failed', async () => {
    etebaseMock.state.refreshCollection.mockImplementation(async (type: string) => {
      if (type === 'calendar') {
        etebaseMock.state.domainLoadState = { ...etebaseMock.state.domainLoadState, calendar: 'failed' }
        return []
      }
      return []
    })
    calendarStoreMock.events = [{ id: 'existing', calendarId: 'cal-1' }]

    useSyncStore.getState().simulateSyncCycle()

    await flushPromises()
    await flushPromises()
    expect(calendarStoreMock.syncFromRemote).not.toHaveBeenCalled()
    expect(calendarStoreMock.events).toEqual([{ id: 'existing', calendarId: 'cal-1' }])
    expect(useSyncStore.getState().partialLoad).toBe(true)
    expect(useSyncStore.getState().partialLoadDomainCount).toBe(1)
  })

  it('ends the session when a replayed change is refused with 401, and the queue still sees the failure (#1267)', async () => {
    const unauthorized = Object.assign(new Error('synthetic refusal'), { name: 'UnauthorizedError' })
    etebaseMock.state.replayQueuedMutation.mockRejectedValue(unauthorized)
    refusal.endSessionOnSyncRefusal.mockClear()
    vi.mocked(getPendingCount).mockResolvedValueOnce(1)
    let seen: unknown
    vi.mocked(replay).mockImplementationOnce(async (executeMutation) => {
      const entry = { id: 'queue-1', type: 'delete' as const, collectionType: 'tasks' as const, itemUid: 'task-1', createdAt: 1, retryCount: 0, status: 'pending' as const }
      seen = await executeMutation(entry as never, async () => {}).catch((err) => err)
      return [{ entry, success: false }]
    })

    await useSyncStore.getState().replayOfflineQueue()

    expect(seen).toBe(unauthorized)
    expect(refusal.endSessionOnSyncRefusal).toHaveBeenCalledWith(unauthorized)
  })

  it('leaves a later session alone when a request sent before it is refused with 401 (#1267)', async () => {
    const unauthorized = Object.assign(new Error('synthetic refusal'), { name: 'UnauthorizedError' })
    // The account changes while the request is out.
    etebaseMock.state.replayQueuedMutation.mockImplementationOnce(async () => {
      bumpAccountEpoch()
      throw unauthorized
    })
    refusal.endSessionOnSyncRefusal.mockClear()
    vi.mocked(getPendingCount).mockResolvedValueOnce(1)
    let seen: unknown
    vi.mocked(replay).mockImplementationOnce(async (executeMutation) => {
      const entry = { id: 'queue-1', type: 'delete' as const, collectionType: 'tasks' as const, itemUid: 'task-1', createdAt: 1, retryCount: 0, status: 'pending' as const }
      seen = await executeMutation(entry as never, async () => {}).catch((err) => err)
      return []
    })

    await useSyncStore.getState().replayOfflineQueue().catch(() => {})

    expect(seen).toBe(unauthorized)
    expect(refusal.endSessionOnSyncRefusal).not.toHaveBeenCalled()
  })

  it('sends a change returned from being kept only after deleting its kept copy (#1267)', async () => {
    const order: string[] = []
    keptChanges.dropReturnedKeptChange.mockReset().mockImplementation(async (keptId) => { order.push(`drop ${keptId}`) })
    etebaseMock.state.replayQueuedMutation.mockImplementation(async () => {
      order.push('send')
      return { remoteMutationConfirmed: true }
    })
    vi.mocked(getPendingCount).mockResolvedValueOnce(1)
    vi.mocked(replay).mockImplementationOnce(async (executeMutation) => {
      const entry = { id: 'queue-1', type: 'delete' as const, collectionType: 'tasks' as const, itemUid: 'task-1', createdAt: 1, retryCount: 0, status: 'pending' as const, keptId: 'kept-1' }
      await executeMutation(entry as never, async () => {})
      return [{ entry, success: true }]
    })

    await useSyncStore.getState().replayOfflineQueue()

    expect(order).toEqual(['drop kept-1', 'send'])
  })

  it('does not send a returned change whose kept copy could not be deleted, and spends no retry on it (#1267)', async () => {
    keptChanges.dropReturnedKeptChange.mockReset().mockRejectedValueOnce(new Error('synthetic storage failure'))
    vi.mocked(getPendingCount).mockResolvedValueOnce(1)
    let seen: unknown
    vi.mocked(replay).mockImplementationOnce(async (executeMutation) => {
      const entry = { id: 'queue-1', type: 'delete' as const, collectionType: 'tasks' as const, itemUid: 'task-1', createdAt: 1, retryCount: 0, status: 'pending' as const, keptId: 'kept-1' }
      seen = await executeMutation(entry as never, async () => {}).catch((err) => err)
      return [{ entry, success: false }]
    })

    await useSyncStore.getState().replayOfflineQueue()

    const { ReplayNotConfirmedError } = await import('@/app/lib/offline-queue')
    expect(seen).toBeInstanceOf(ReplayNotConfirmedError)
    expect(etebaseMock.state.replayQueuedMutation).not.toHaveBeenCalled()
  })

  it('ends the session when a manual sync cycle is refused with 401 (#1267)', async () => {
    const unauthorized = Object.assign(new Error('synthetic refusal'), { name: 'UnauthorizedError' })
    etebaseMock.state.reconcileCollections.mockRejectedValueOnce(unauthorized)
    refusal.endSessionOnSyncRefusal.mockClear()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    useSyncStore.getState().simulateSyncCycle()
    await vi.waitFor(() => expect(refusal.endSessionOnSyncRefusal).toHaveBeenCalledWith(unauthorized))
    errorSpy.mockRestore()
  })

  it('replays queued collection moves and remaps the calendar event id', async () => {
    etebaseMock.state.account = {}
    etebaseMock.state.replayQueuedMutation.mockResolvedValue({ remoteMutationConfirmed: true, itemUid: 'item-new' })
    calendarStoreMock.events = [{ id: 'item-old', calendarId: 'cal-a' }]
    vi.mocked(getPendingCount).mockResolvedValueOnce(1)
    vi.mocked(replay).mockImplementationOnce(async (executeMutation) => {
      const entry = {
        id: 'queue-1',
        type: 'move' as const,
        collectionType: 'calendar' as const,
        collectionUid: 'cal-a',
        targetCollectionUid: 'cal-b',
        itemUid: 'item-old',
        content: 'VEVENT content',
        createdAt: 1,
        retryCount: 0,
        status: 'pending' as const,
      }
      const result = await executeMutation(entry)
      return [{ entry, success: true, itemUid: result.itemUid }]
    })

    await expect(useSyncStore.getState().replayOfflineQueue()).resolves.toBe(1)

    expect(etebaseMock.state.replayQueuedMutation).toHaveBeenCalledWith(expect.objectContaining({ type: 'move', itemUid: 'item-old' }), expect.objectContaining({ accountFingerprint: 'test-account' }), undefined)
    expect(calendarStoreMock.syncFromRemote).toHaveBeenCalledWith([{ id: 'item-new', calendarId: 'cal-b' }])
  })

  // #748: a queued change could not be replayed while initial collection
  // discovery had failed; the cycle that recovers discovery replays it.
  it('replays the queue once reconcile recovers discovery and starts the SyncEngine, before refreshing', async () => {
    const syncNow = vi.fn().mockResolvedValue(undefined)
    etebaseMock.state.reconcileCollections.mockImplementationOnce(async () => {
      etebaseMock.state.syncEngine = { syncNow, getStatus: () => 'synced' }
    })
    vi.mocked(replay).mockClear()
    vi.mocked(getPendingCount).mockResolvedValueOnce(1)

    useSyncStore.getState().simulateSyncCycle()
    await vi.waitFor(() => expect(useSyncStore.getState().syncStatus).toBe('synced'))

    expect(replay).toHaveBeenCalledTimes(1)
    expect(replay).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ accountFingerprint: 'test-account' }))
    const replayOrder = vi.mocked(replay).mock.invocationCallOrder[0]!
    expect(etebaseMock.state.reconcileCollections.mock.invocationCallOrder[0]!).toBeLessThan(replayOrder)
    expect(replayOrder).toBeLessThan(syncNow.mock.invocationCallOrder[0]!)
    expect(replayOrder).toBeLessThan(etebaseMock.state.refreshCollection.mock.invocationCallOrder[0]!)
  })

  it('quietly cancels the recovery cycle when the account epoch changes during its replay', async () => {
    const syncNow = vi.fn().mockResolvedValue(undefined)
    etebaseMock.state.reconcileCollections.mockImplementationOnce(async () => {
      etebaseMock.state.syncEngine = { syncNow, getStatus: () => 'synced' }
    })
    vi.mocked(replay).mockClear()
    vi.mocked(getPendingCount).mockResolvedValueOnce(1)
    vi.mocked(replay).mockImplementationOnce(async () => {
      bumpAccountEpoch()
      return []
    })

    useSyncStore.getState().simulateSyncCycle()
    await flushPromises()
    await flushPromises()
    await flushPromises()

    expect(replay).toHaveBeenCalledTimes(1)
    expect(syncNow).not.toHaveBeenCalled()
    expect(etebaseMock.state.refreshCollection).not.toHaveBeenCalled()
    expect(preferencesSyncMock.loadFromRemote).not.toHaveBeenCalled()
    expect(useSyncStore.getState()).toMatchObject({ error: null, lastSyncedAt: null })
  })

  // Guard: a steady-state cycle (engine already running) does not replay, so a
  // manual sync never spends retry budget beyond the existing replay callers.
  it('does not replay the queue from a cycle whose SyncEngine was already running', async () => {
    etebaseMock.state.syncEngine = { syncNow: vi.fn().mockResolvedValue(undefined), getStatus: () => 'synced' }
    vi.mocked(replay).mockClear()
    vi.mocked(getPendingCount).mockResolvedValue(1)

    try {
      useSyncStore.getState().simulateSyncCycle()
      await vi.waitFor(() => expect(useSyncStore.getState().syncStatus).toBe('synced'))
      expect(replay).not.toHaveBeenCalled()
    } finally {
      vi.mocked(getPendingCount).mockResolvedValue(0)
    }
  })
})

// ── WEB-07 review follow-up: snapshot marks follow the store write ──
// Retry publishes 'loaded' for a recovered domain inside refreshCollection,
// while a slower sibling refresh is still in flight. Export readiness must not
// see that domain as ready until its items have reached the UI store.

describe('simulateSyncCycle marks a domain snapshot only after its store write (WEB-07)', () => {
  beforeEach(() => {
    resetStore()
    useDomainSnapshotStore.setState({ appliedEpoch: {} })
  })

  it('does not mark a recovered domain while a sibling refresh is still running', async () => {
    let releaseCalendar!: (items: unknown[]) => void
    etebaseMock.state.refreshCollection.mockImplementation((type: string) =>
      type === 'calendar' ? new Promise((resolve) => { releaseCalendar = resolve }) : Promise.resolve([]),
    )

    useSyncStore.getState().simulateSyncCycle()
    await vi.waitFor(() => expect(releaseCalendar).toBeTypeOf('function'))
    await flushPromises()

    expect(useDomainSnapshotStore.getState().appliedEpoch).toEqual({})

    releaseCalendar([])
    await vi.waitFor(() => expect(useSyncStore.getState().syncStatus).toBe('synced'))

    const epoch = getAccountEpoch()
    expect(useDomainSnapshotStore.getState().appliedEpoch).toEqual({ tasks: epoch, contacts: epoch, calendar: epoch })
  })

  it('does not mark a domain whose refresh did not load', async () => {
    etebaseMock.state.domainLoadState = { ...etebaseMock.state.domainLoadState, contacts: 'failed' }

    useSyncStore.getState().simulateSyncCycle()
    await vi.waitFor(() => expect(useSyncStore.getState().syncStatus).toBe('synced'))

    expect(useDomainSnapshotStore.getState().appliedEpoch.contacts).toBeUndefined()
    expect(useDomainSnapshotStore.getState().appliedEpoch.tasks).toBe(getAccountEpoch())
  })
})
