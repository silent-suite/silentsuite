import 'fake-indexeddb/auto'
import { describe, it, expect, afterEach, beforeEach, onTestFinished, vi } from 'vitest'
import { openHeldNoteRecords, useEtebaseStore } from '../use-etebase-store'
import { useCalendarStore } from '../use-calendar-store'
import { useCalendarListStore } from '../use-calendar-list-store'
import { useTaskListStore } from '../use-task-list-store'
import { useContactListStore } from '../use-contact-list-store'
import { useNotebookStore } from '../use-notebook-store'
import { AccountBoundaryChangedError, LOGOUT_GENERATION_KEY, bumpAccountEpoch, getAccountEpoch, releaseLogoutGeneration } from '@/app/lib/account-epoch'
import { bindNoteContactLinkSync } from '@/app/lib/note-contact-links/trigger'
import { publishAndroidPresentation } from '@/app/lib/android-presentation'

const offlineQueueMock = vi.hoisted(() => ({
  enqueue: vi.fn(async () => {}),
  reopenAfterSessionEnd: vi.fn(async () => {}),
  getAll: vi.fn(async () => []),
  remove: vi.fn(async () => {}),
  removeItemMutations: vi.fn(async () => 0),
  isOfflineError: vi.fn(() => false),
  // The queue's closed-world rule (#744): only a content-free note or contact update is legacy.
  isLegacyEntry: (entry: { type: string; sealed?: unknown; content?: unknown; collectionType: string }) => (
    entry.type === 'update' && !entry.sealed && typeof entry.content !== 'string'
    && (entry.collectionType === 'notes' || entry.collectionType === 'contacts')
  ),
}))

const coreMock = vi.hoisted(() => ({
  restoreSession: vi.fn(),
  getAccountFingerprint: vi.fn(),
  setCollectionKeyPinStore: vi.fn(),
  listCollections: vi.fn(),
  createCollection: vi.fn(),
  listItems: vi.fn(),
  getCollection: vi.fn(),
  fetchItemFresh: vi.fn(),
  prepareItem: vi.fn(),
  isMarkdownNoteItem: vi.fn(() => true),
  // The real core contract: a revision only for an SDK object saved at that etag.
  savedRevisionOf: vi.fn((item: any) => {
    const lastEtag = item?.encryptedItem?.lastEtag
    return typeof lastEtag === 'string' && lastEtag.length > 0 && lastEtag === item.etag ? lastEtag : null
  }),
  SyncEngine: vi.fn(),
  createItem: vi.fn(),
  deleteItem: vi.fn(),
  updateCollectionMeta: vi.fn(),
  updateItem: vi.fn(),
  listIncomingInvitations: vi.fn(),
  listOutgoingInvitations: vi.fn(),
  cancelOutgoingInvitation: vi.fn(),
  acceptInvitation: vi.fn(),
  rejectInvitation: vi.fn(),
  inviteToCollection: vi.fn(),
  fetchUserProfile: vi.fn(),
  getPublicKeyFingerprint: vi.fn(),
  snapshotInvitation: vi.fn(),
  listCollectionMembers: vi.fn(),
  removeCollectionMember: vi.fn(),
  leaveCollection: vi.fn(),
  modifyCollectionMemberAccess: vi.fn(),
}))

const toastStoreMock = vi.hoisted(() => ({
  showErrorToast: vi.fn(),
}))

const dataCacheMock = vi.hoisted(() => ({
  ensureEncryptedEnvelope: vi.fn(async () => true),
  ensureFingerprint: vi.fn(async () => true),
  putItem: vi.fn(async () => {}),
  collectionKeyPinStore: { update: vi.fn() },
}))

const androidBuild = vi.hoisted(() => ({ android: false }))
vi.mock('@/app/lib/android-bundle', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/android-bundle')>(),
  get isAndroidBundle() { return androidBuild.android },
}))

// Stub the offline queue so isOfflineError + enqueue don't try to open IndexedDB.
vi.mock('@/app/lib/offline-queue', () => offlineQueueMock)

vi.mock('@silentsuite/core', () => coreMock)

vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: {
    getState: () => ({ recordUsage: vi.fn(async () => {}) }),
  },
}))

vi.mock('@/app/lib/secure-storage', () => ({
  secureGet: vi.fn(async () => null),
  secureSet: vi.fn(async () => {}),
  secureRemove: vi.fn(async () => {}),
  secureClear: vi.fn(async () => {}),
  migrateFromLocalStorage: vi.fn(async () => {}),
}))

vi.mock('@/app/stores/use-toast-store', () => toastStoreMock)

vi.mock('@/app/lib/data-cache', () => dataCacheMock)
// Changes kept at a session end return at the start (#1267); a refused session ends it.
const keptMock = vi.hoisted(() => ({
  restoreKeptChanges: vi.fn(async () => ({ restored: 0, unreadable: 0, unreadableIds: [] as string[], changedIds: [] as string[] })),
  reportUnreadableKeptChanges: vi.fn(async () => {}),
  deleteOtherKeptChanges: vi.fn(async () => {}),
}))
vi.mock('@/app/lib/kept-changes', async (importOriginal) => ({ ...await importOriginal<object>(), ...keptMock }))
const refusalMock = vi.hoisted(() => ({ endSessionOnSyncRefusal: vi.fn(async () => true) }))
vi.mock('@/app/lib/sync-session-refusal', async (importOriginal) => ({ ...await importOriginal<object>(), ...refusalMock }))

beforeEach(() => {
  offlineQueueMock.enqueue.mockClear()
  offlineQueueMock.getAll.mockReset().mockResolvedValue([])
  offlineQueueMock.remove.mockClear()
  offlineQueueMock.removeItemMutations.mockReset().mockResolvedValue(0)
  offlineQueueMock.isOfflineError.mockReset().mockReturnValue(false)
  coreMock.listCollections.mockReset()
  coreMock.createCollection.mockReset()
  // A refresh reads each collection through core's pin-checked fetch.
  coreMock.getCollection.mockReset().mockImplementation((account: any, uid: string) => account.getCollectionManager().fetch(uid))
  coreMock.restoreSession.mockReset()
  coreMock.getAccountFingerprint.mockReset()
  coreMock.listItems.mockReset()
  coreMock.isMarkdownNoteItem.mockReset().mockReturnValue(true)
  coreMock.SyncEngine.mockReset()
  coreMock.createItem.mockReset()
  coreMock.deleteItem.mockReset()
  coreMock.updateCollectionMeta.mockReset()
  coreMock.updateItem.mockReset()
  coreMock.listIncomingInvitations.mockReset()
  coreMock.listOutgoingInvitations.mockReset()
  coreMock.cancelOutgoingInvitation.mockReset()
  coreMock.acceptInvitation.mockReset()
  coreMock.rejectInvitation.mockReset()
  coreMock.inviteToCollection.mockReset()
  coreMock.fetchUserProfile.mockReset()
  coreMock.getPublicKeyFingerprint.mockReset()
  coreMock.snapshotInvitation.mockReset()
  coreMock.listCollectionMembers.mockReset()
  coreMock.removeCollectionMember.mockReset()
  coreMock.leaveCollection.mockReset()
  coreMock.modifyCollectionMemberAccess.mockReset()
  toastStoreMock.showErrorToast.mockReset()
  dataCacheMock.ensureEncryptedEnvelope.mockReset().mockResolvedValue(true)
  dataCacheMock.ensureFingerprint.mockReset().mockResolvedValue(true)
  dataCacheMock.putItem.mockReset().mockResolvedValue(undefined)
  useEtebaseStore.setState({ accountFingerprint: 'test-account-fingerprint' })
  sessionStorage.clear()
})

interface MockItemManager {
  create: ReturnType<typeof vi.fn>
  batch: ReturnType<typeof vi.fn>
}

interface MockSyncEngine {
  pause: ReturnType<typeof vi.fn>
  resume: ReturnType<typeof vi.fn>
}

function mockItem(uid: string, content: string, isDeleted = false) {
  return {
    uid,
    isDeleted,
    getContent: vi.fn(async () => content),
  }
}

function loadedDomainLoadState() {
  return { calendar: 'loaded' as const, tasks: 'loaded' as const, contacts: 'loaded' as const, notes: 'loaded' as const, preferences: 'unknown' as const }
}

function unknownDomainLoadState() {
  return { calendar: 'unknown' as const, tasks: 'unknown' as const, contacts: 'unknown' as const, notes: 'unknown' as const, preferences: 'unknown' as const }
}

function mockCollection(uid: string, meta: Record<string, string> = {}) {
  return {
    uid,
    getMeta: vi.fn(() => meta),
  }
}

function setupStoreWithMocks(itemManager: MockItemManager, syncEngine: MockSyncEngine) {
  const collection = { uid: 'col-1' }
  const account = {
    getCollectionManager: () => ({
      getItemManager: () => itemManager,
    }),
  }
  useEtebaseStore.setState({
    account: account as any,
    collections: { calendar: [collection as any], tasks: [], contacts: [], notes: [], preferences: [] },
    itemCache: new Map(),
    itemTypeMap: new Map(),
    itemCollectionMap: new Map(),
    isInitialized: true,
    domainLoadState: loadedDomainLoadState(),
    syncEngine: syncEngine as any,
  })
}

function setupStoreWithCollections(itemManagerByUid: Record<string, MockItemManager>, syncEngine: MockSyncEngine) {
  const collections = [{ uid: 'col-1' }, { uid: 'col-2' }]
  const account = {
    getCollectionManager: () => ({
      getItemManager: (collection: { uid: string }) => itemManagerByUid[collection.uid],
    }),
  }
  useEtebaseStore.setState({
    account: account as any,
    collections: { calendar: collections as any[], tasks: [], contacts: [], notes: [], preferences: [] },
    itemCache: new Map(),
    itemTypeMap: new Map(),
    itemCollectionMap: new Map(),
    isInitialized: true,
    domainLoadState: loadedDomainLoadState(),
    syncEngine: syncEngine as any,
  })
}

describe('useEtebaseStore.initialize restore diagnostics', () => {
  beforeEach(() => {
    useEtebaseStore.setState({
      account: null,
      collections: { calendar: [], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map(),
      itemTypeMap: new Map(),
      itemCollectionMap: new Map(),
      isInitialized: false,
      syncEngine: null,
    })
  })

  it('does not hand a pending durable session to the SDK', async () => {
    const realStorage = await vi.importActual<typeof import('@/app/lib/secure-storage')>('@/app/lib/secure-storage')
    const { secureGet } = await import('@/app/lib/secure-storage')
    releaseLogoutGeneration()
    await realStorage.secureSet('etebase_session', 'synthetic-session', { persist: true })
    const generation = 'synthetic-pending-sign-out'
    localStorage.setItem(LOGOUT_GENERATION_KEY, generation)
    localStorage.setItem(`silentsuite-device-signout-pending/${generation}`, '1')
    vi.mocked(secureGet).mockImplementationOnce(() => realStorage.secureGet('etebase_session'))
    try {
      await useEtebaseStore.getState().initialize()
      expect(coreMock.restoreSession).not.toHaveBeenCalled()
      expect(useEtebaseStore.getState().account).toBeNull()
      await realStorage.secureClear(() => true)
      expect(await realStorage.isStoredSessionRemoved(() => true)).toBe(true)
    } finally {
      localStorage.removeItem(LOGOUT_GENERATION_KEY)
      localStorage.removeItem(`silentsuite-device-signout-pending/${generation}`)
      await realStorage.secureClear()
    }
  })

  it('discards an SDK restore result from before another tab signed out', async () => {
    const { secureGet } = await import('@/app/lib/secure-storage')
    releaseLogoutGeneration()
    vi.mocked(secureGet).mockResolvedValueOnce('synthetic-session')
    let resolveRestore!: (account: object) => void
    coreMock.restoreSession.mockImplementationOnce(() => new Promise(resolve => { resolveRestore = resolve }))
    coreMock.getAccountFingerprint.mockReturnValueOnce('synthetic-fingerprint')
    coreMock.listCollections.mockRejectedValueOnce(new Error('offline'))
    const initialize = useEtebaseStore.getState().initialize()
    try {
      await vi.waitFor(() => expect(coreMock.restoreSession).toHaveBeenCalledTimes(1))
      localStorage.setItem(LOGOUT_GENERATION_KEY, 'synthetic-completed-sign-out')
      resolveRestore({})
      await initialize
      expect(useEtebaseStore.getState().account).toBeNull()
    } finally {
      localStorage.removeItem(LOGOUT_GENERATION_KEY)
      releaseLogoutGeneration()
    }
  })

  it('records a redacted failed restoreSession phase diagnostic', async () => {
    const { secureGet } = await import('@/app/lib/secure-storage')
    vi.mocked(secureGet).mockResolvedValueOnce('raw-session-secret')
    coreMock.restoreSession.mockRejectedValueOnce(new Error('raw-session-secret user@example.com'))

    await useEtebaseStore.getState().initialize()

    const raw = sessionStorage.getItem('silentsuite.restore-diagnostics.v1') ?? ''
    expect(raw).toContain('"phase":"restoreSession"')
    expect(raw).toContain('"status":"failed"')
    expect(raw).toContain('"errorName":"Error"')
    expect(raw).not.toContain('raw-session-secret')
    expect(raw).not.toContain('user@example.com')
    expect(toastStoreMock.showErrorToast).toHaveBeenCalledWith('Failed to restore session. Please try signing in again.')
  })

  it('records a failed sessionRead phase diagnostic when secure session read throws', async () => {
    const { secureGet } = await import('@/app/lib/secure-storage')
    vi.mocked(secureGet).mockRejectedValueOnce(new Error('raw-session-secret user@example.com'))

    await useEtebaseStore.getState().initialize()

    const raw = sessionStorage.getItem('silentsuite.restore-diagnostics.v1') ?? ''
    expect(raw).toContain('"phase":"sessionRead"')
    expect(raw).toContain('"status":"failed"')
    expect(raw).toContain('"failedPhase":"sessionRead"')
    expect(raw).not.toContain('raw-session-secret')
    expect(raw).not.toContain('user@example.com')
    expect(toastStoreMock.showErrorToast).toHaveBeenCalledWith('Failed to restore session. Please try signing in again.')
  })

  it('does not publish initialization failure state when an old secure read rejects after an account boundary', async () => {
    const { secureGet } = await import('@/app/lib/secure-storage')
    let rejectRead!: (error: Error) => void
    let markReadStarted!: () => void
    const readStarted = new Promise<void>((resolve) => {
      markReadStarted = resolve
    })
    vi.mocked(secureGet).mockImplementationOnce(() => {
      markReadStarted()
      return new Promise((_resolve, reject) => {
        rejectRead = reject
      })
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const initialize = useEtebaseStore.getState().initialize()
    await readStarted
    bumpAccountEpoch()
    useEtebaseStore.setState({ isInitialized: false, restoreBlocked: false })
    rejectRead(new Error('old account read failed'))
    await initialize

    expect(useEtebaseStore.getState().isInitialized).toBe(false)
    expect(useEtebaseStore.getState().restoreBlocked).toBe(false)
    expect(sessionStorage.getItem('silentsuite.restore-diagnostics.v1')).toBeNull()
    expect(toastStoreMock.showErrorToast).not.toHaveBeenCalled()
    expect(errorSpy).not.toHaveBeenCalled()
    errorSpy.mockRestore()
  })
})

describe('useEtebaseStore.initialize restoreBlocked flag', () => {
  beforeEach(() => {
    useEtebaseStore.setState({
      account: null,
      collections: { calendar: [], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map(),
      itemTypeMap: new Map(),
      itemCollectionMap: new Map(),
      isInitialized: false,
      restoreBlocked: false,
      syncEngine: null,
    })
  })

  async function getSecureStorage() {
    return import('@/app/lib/secure-storage')
  }

  it('defaults restoreBlocked to false', () => {
    expect(useEtebaseStore.getState().restoreBlocked).toBe(false)
  })

  it('does not create Notes on sign-in, but still loads and tracks existing notebooks', async () => {
    const { secureGet } = await getSecureStorage()
    vi.mocked(secureGet).mockResolvedValue('raw-session')
    coreMock.restoreSession.mockResolvedValue({ id: 'account' })
    coreMock.getAccountFingerprint.mockReturnValue('fingerprint')
    coreMock.listCollections.mockResolvedValue([])
    coreMock.createCollection.mockImplementation(async (_account, type) => mockCollection(type))
    coreMock.listItems.mockResolvedValue({ items: [], stoken: null, done: true })
    const track = vi.fn()
    coreMock.SyncEngine.mockImplementation(function (this: any) {
      this.trackCollection = track
      this.onStokenAdvance = vi.fn()
      this.start = vi.fn(async () => {})
    })
    await useEtebaseStore.getState().initialize()
    expect(coreMock.createCollection.mock.calls.map((call) => call[1])).toEqual(['etebase.vevent', 'etebase.vtodo', 'etebase.vcard'])
    expect(useEtebaseStore.getState().collections.notes).toEqual([])
    expect(useEtebaseStore.getState().domainLoadState.notes).toBe('loaded')

    coreMock.createCollection.mockClear()
    coreMock.listCollections.mockImplementation(async (_account, type) => [mockCollection(type)])
    useEtebaseStore.setState({ isInitialized: false, account: null, syncEngine: null })
    await useEtebaseStore.getState().initialize()
    expect(coreMock.createCollection).not.toHaveBeenCalled()
    expect(useEtebaseStore.getState().collections.notes).toHaveLength(1)
    expect(coreMock.listItems).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ uid: 'etebase.md.note' }), null)
    expect(track).toHaveBeenCalledWith('etebase.md.note', 'etebase.md.note')
  })

  it('requests private link discovery on a successful idle SyncEngine poll', async () => {
    const { secureGet } = await getSecureStorage()
    vi.mocked(secureGet).mockResolvedValue('raw-session')
    coreMock.restoreSession.mockResolvedValue({ id: 'account' })
    coreMock.getAccountFingerprint.mockReturnValue('fingerprint')
    coreMock.listCollections.mockImplementation(async (_account, type) => [mockCollection(type)])
    coreMock.listItems.mockResolvedValue({ items: [], stoken: null, done: true })
    const refresh = vi.fn()
    onTestFinished(bindNoteContactLinkSync({ refresh, reset: vi.fn(), moved: vi.fn() }))
    let idlePoll: ((success: boolean) => void) | undefined
    coreMock.SyncEngine.mockImplementation(function (this: any, _options, poll) {
      idlePoll = poll
      this.trackCollection = vi.fn()
      this.onStokenAdvance = vi.fn()
      this.start = vi.fn(async () => {})
    })
    await useEtebaseStore.getState().initialize()
    expect(refresh).not.toHaveBeenCalled()
    idlePoll?.(true)
    expect(refresh).toHaveBeenCalledExactlyOnceWith(getAccountEpoch())
  })

  it('sets restoreBlocked when there is no saved session, without toast or removal', async () => {
    const { secureGet, secureRemove } = await getSecureStorage()
    vi.mocked(secureGet).mockResolvedValueOnce(null)

    await useEtebaseStore.getState().initialize()

    expect(useEtebaseStore.getState().restoreBlocked).toBe(true)
    expect(toastStoreMock.showErrorToast).not.toHaveBeenCalled()
    expect(vi.mocked(secureRemove)).not.toHaveBeenCalled()
  })

  it('sets restoreBlocked on a non-offline restoreSession failure and preserves the session', async () => {
    const { secureGet, secureRemove } = await getSecureStorage()
    vi.mocked(secureGet).mockResolvedValueOnce('raw-session')
    coreMock.restoreSession.mockRejectedValueOnce(new Error('bad session blob'))
    offlineQueueMock.isOfflineError.mockReturnValue(false)

    await useEtebaseStore.getState().initialize()

    const state = useEtebaseStore.getState()
    expect(state.restoreBlocked).toBe(true)
    expect(state.isInitialized).toBe(true)
    expect(vi.mocked(secureRemove)).not.toHaveBeenCalled()
    expect(toastStoreMock.showErrorToast).toHaveBeenCalledWith(
      'Failed to restore session. Please try signing in again.',
    )
  })

  it('does NOT set restoreBlocked on an offline restore error, and shows no toast', async () => {
    const { secureGet } = await getSecureStorage()
    vi.mocked(secureGet).mockResolvedValueOnce('raw-session')
    coreMock.restoreSession.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    offlineQueueMock.isOfflineError.mockReturnValue(true)

    await useEtebaseStore.getState().initialize()

    expect(useEtebaseStore.getState().restoreBlocked).toBe(false)
    expect(toastStoreMock.showErrorToast).not.toHaveBeenCalled()
  })

  it('does NOT set restoreBlocked when a post-restore listItems phase fails (Slice 3 boundary)', async () => {
    const { secureGet } = await getSecureStorage()
    vi.mocked(secureGet).mockResolvedValueOnce('raw-session')
    coreMock.restoreSession.mockResolvedValueOnce({ id: 'account' })
    coreMock.getAccountFingerprint.mockReturnValueOnce('fingerprint')
    coreMock.listCollections.mockImplementation(async () => [mockCollection('col-1')])
    coreMock.listItems
      .mockRejectedValueOnce(new Error('server 500 on listItems'))
      .mockResolvedValue({ items: [], stoken: null, done: true })
    coreMock.SyncEngine.mockImplementation(function (this: any) {
      this.trackCollection = vi.fn()
      this.onStokenAdvance = vi.fn()
      this.start = vi.fn(async () => {})
    })
    offlineQueueMock.isOfflineError.mockReturnValue(false)

    await useEtebaseStore.getState().initialize()

    const state = useEtebaseStore.getState()
    // restoreSession succeeded; the failure is in listItems:calendar, which is a
    // Slice 3 concern, NOT an unlock case.
    expect(state.restoreBlocked).toBe(false)
    expect(state.isInitialized).toBe(true)
    expect(state.domainLoadState).toMatchObject({ calendar: 'failed', tasks: 'loaded', contacts: 'loaded', notes: 'loaded' })
    expect(state.syncEngine).toBeTruthy()
  })

  it('leaves restoreBlocked false on a fully successful restore', async () => {
    const { secureGet } = await getSecureStorage()
    vi.mocked(secureGet).mockResolvedValueOnce('raw-session')
    coreMock.restoreSession.mockResolvedValueOnce({ id: 'account' })
    coreMock.getAccountFingerprint.mockReturnValueOnce('fingerprint')
    coreMock.listCollections.mockImplementation(async () => [mockCollection('col-1')])
    coreMock.listItems.mockResolvedValue({ items: [], stoken: null, done: true })
    coreMock.SyncEngine.mockImplementation(function (this: any) {
      this.trackCollection = vi.fn()
      this.onStokenAdvance = vi.fn()
      this.start = vi.fn(async () => {})
    })

    await useEtebaseStore.getState().initialize()

    const state = useEtebaseStore.getState()
    expect(state.restoreBlocked).toBe(false)
    expect(state.isInitialized).toBe(true)
    expect(state.domainLoadState).toMatchObject({ calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded' })
    expect(toastStoreMock.showErrorToast).not.toHaveBeenCalled()
  })

  it('resets restoreBlocked to false on destroy()', async () => {
    const { secureGet } = await getSecureStorage()
    vi.mocked(secureGet).mockResolvedValueOnce(null)
    await useEtebaseStore.getState().initialize()
    expect(useEtebaseStore.getState().restoreBlocked).toBe(true)

    useEtebaseStore.getState().destroy()

    expect(useEtebaseStore.getState().restoreBlocked).toBe(false)
    expect(useEtebaseStore.getState().domainLoadState).toEqual(unknownDomainLoadState())
  })
})

describe('useEtebaseStore.initialize incremental domain loading', () => {
  beforeEach(() => {
    useEtebaseStore.setState({
      account: null,
      collections: { calendar: [], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map(),
      itemTypeMap: new Map(),
      itemCollectionMap: new Map(),
      isInitialized: false,
      restoreBlocked: false,
      domainLoadState: unknownDomainLoadState(),
      syncEngine: null,
    })
  })

  function mockSuccessfulSyncEngine() {
    coreMock.SyncEngine.mockImplementation(function (this: any) {
      this.trackCollection = vi.fn()
      this.onStokenAdvance = vi.fn()
      this.start = vi.fn(async () => {})
    })
  }

  async function primeSuccessfulRestore() {
    const { secureGet } = await import('@/app/lib/secure-storage')
    vi.mocked(secureGet).mockResolvedValueOnce('raw-session')
    coreMock.restoreSession.mockResolvedValueOnce({ id: 'account' })
    coreMock.getAccountFingerprint.mockReturnValueOnce('fingerprint')
    coreMock.listCollections.mockImplementation(async (_account: unknown, colType: string) => {
      if (colType === 'etebase.vevent') return [mockCollection('cal-1')]
      if (colType === 'etebase.vtodo') return [mockCollection('task-1')]
      if (colType === 'etebase.vcard') return [mockCollection('contact-1')]
      if (colType === 'etebase.md.note') return [mockCollection('note-1')]
      return []
    })
    mockSuccessfulSyncEngine()
  }

  it('quietly cancels deferred initial item enumeration after an account boundary', async () => {
    await primeSuccessfulRestore()
    let resolveList!: (value: { items: any[]; stoken: null; done: boolean }) => void
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => { markStarted = resolve })
    coreMock.listItems.mockImplementationOnce(() => {
      markStarted()
      return new Promise((resolve) => { resolveList = resolve })
    })
    const onDomainLoaded = vi.fn()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const initialize = useEtebaseStore.getState().initialize({ onDomainLoaded })
    await started
    bumpAccountEpoch()
    useEtebaseStore.setState({
      account: { id: 'new-account' },
      itemCache: new Map(),
      itemTypeMap: new Map(),
      itemCollectionMap: new Map(),
      domainLoadState: unknownDomainLoadState(),
      isInitialized: false,
    })
    sessionStorage.removeItem('silentsuite.restore-diagnostics.v1')
    resolveList({ items: [mockItem('old-private-item', 'PRIVATE_OLD_PLAINTEXT')], stoken: null, done: true })
    await initialize

    expect(warnSpy).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('silentsuite.restore-diagnostics.v1')).toBeNull()
    expect(onDomainLoaded).not.toHaveBeenCalled()
    expect(useEtebaseStore.getState().itemCache.size).toBe(0)
    expect(useEtebaseStore.getState().isInitialized).toBe(false)
    warnSpy.mockRestore()
  })

  it('invokes onDomainLoaded in calendar → tasks → contacts order with completed state visible', async () => {
    await primeSuccessfulRestore()
    coreMock.listItems.mockImplementation(async (_account: unknown, collection: { uid: string }) => {
      if (collection.uid === 'cal-1') return { items: [mockItem('event-1', 'VEVENT')], stoken: null, done: true }
      if (collection.uid === 'task-1') return { items: [mockItem('task-item-1', 'VTODO')], stoken: null, done: true }
      if (collection.uid === 'note-1') return { items: [mockItem('note-item-1', '# Hello')], stoken: null, done: true }
      return { items: [mockItem('contact-item-1', 'VCARD')], stoken: null, done: true }
    })

    const events: { type: string; status: string }[] = []
    let calendarItemsAtCalendarCallback = -1
    let calendarStatusAtCalendarCallback = 'unseen'
    await useEtebaseStore.getState().initialize({
      onDomainLoaded: (event) => {
        events.push({ type: event.type, status: event.status })
        if (event.type === 'calendar') {
          const state = useEtebaseStore.getState()
          calendarItemsAtCalendarCallback = state.itemCache.size
          calendarStatusAtCalendarCallback = state.domainLoadState.calendar
        }
      },
    })

    expect(events.map((e) => `${e.type}:${e.status}`)).toEqual([
      'calendar:loaded',
      'tasks:loaded',
      'contacts:loaded',
      'notes:loaded',
    ])
    // Calendar was published as loaded, with its item already in the cache,
    // before tasks/contacts were enumerated.
    expect(calendarStatusAtCalendarCallback).toBe('loaded')
    expect(calendarItemsAtCalendarCallback).toBe(1)
    expect(useEtebaseStore.getState().isInitialized).toBe(true)
  })

  it('skips a note whose metadata does not decode and still loads the other notes', async () => {
    await primeSuccessfulRestore()
    const unreadable = { ...mockItem('note-unreadable', '# Unreadable'), getMeta: vi.fn(() => { throw new Error('Decryption failed') }) }
    coreMock.listItems.mockImplementation(async (_account: unknown, collection: { uid: string }) => {
      if (collection.uid === 'note-1') {
        return { items: [mockItem('note-item-1', '# One'), unreadable, mockItem('note-item-2', '# Two')], stoken: null, done: true }
      }
      return { items: [], stoken: null, done: true }
    })
    const events: string[] = []

    await useEtebaseStore.getState().initialize({ onDomainLoaded: (event) => { events.push(`${event.type}:${event.status}`) } })

    // Precondition: the load really read this note's metadata.
    expect(unreadable.getMeta).toHaveBeenCalled()
    expect(events).toContain('notes:loaded')
    const state = useEtebaseStore.getState()
    expect(state.domainLoadState.notes).toBe('loaded')
    expect([state.itemCache.has('note-item-1'), state.itemCache.has('note-item-2'), state.itemCache.has('note-unreadable')]).toEqual([true, true, false])
  })

  it('marks a failed domain without aborting later domains and still starts sync', async () => {
    await primeSuccessfulRestore()
    coreMock.listItems.mockImplementation(async (_account: unknown, collection: { uid: string }) => {
      if (collection.uid === 'task-1') throw new Error('server 500 on tasks')
      return { items: [], stoken: null, done: true }
    })

    const events: string[] = []
    await useEtebaseStore.getState().initialize({
      onDomainLoaded: (event) => {
        events.push(`${event.type}:${event.status}`)
      },
    })

    expect(events).toEqual(['calendar:loaded', 'tasks:failed', 'contacts:loaded', 'notes:loaded'])
    const state = useEtebaseStore.getState()
    expect(state.domainLoadState).toMatchObject({ calendar: 'loaded', tasks: 'failed', contacts: 'loaded', notes: 'loaded' })
    expect(state.restoreBlocked).toBe(false)
    expect(state.isInitialized).toBe(true)
    expect(state.syncEngine).toBeTruthy()
  })

  it('preserves calendar map mutations made during early paint while slower domains continue loading', async () => {
    await primeSuccessfulRestore()
    const originalCalendarItem = mockItem('event-1', 'VEVENT')
    const userCreatedCalendarItem = mockItem('event-user', 'VEVENT')
    coreMock.listItems.mockImplementation(async (_account: unknown, collection: { uid: string }) => {
      if (collection.uid === 'cal-1') return { items: [originalCalendarItem], stoken: null, done: true }
      if (collection.uid === 'task-1') return { items: [mockItem('task-1', 'VTODO')], stoken: null, done: true }
      if (collection.uid === 'contact-1') return { items: [mockItem('contact-1', 'VCARD')], stoken: null, done: true }
      return { items: [], stoken: null, done: true }
    })

    await useEtebaseStore.getState().initialize({
      onDomainLoaded: (event) => {
        if (event.type !== 'calendar') return
        const itemCache = new Map(useEtebaseStore.getState().itemCache)
        const itemTypeMap = new Map(useEtebaseStore.getState().itemTypeMap)
        const itemCollectionMap = new Map(useEtebaseStore.getState().itemCollectionMap)
        itemCache.delete('event-1')
        itemTypeMap.delete('event-1')
        itemCollectionMap.delete('event-1')
        itemCache.set('event-user', userCreatedCalendarItem)
        itemTypeMap.set('event-user', 'calendar')
        itemCollectionMap.set('event-user', 'cal-1')
        useEtebaseStore.setState({ itemCache, itemTypeMap, itemCollectionMap })
      },
    })

    const finalState = useEtebaseStore.getState()
    expect(finalState.itemCache.has('event-1')).toBe(false)
    expect(finalState.itemCache.get('event-user')).toBe(userCreatedCalendarItem)
    expect(finalState.itemTypeMap.get('event-user')).toBe('calendar')
    expect(finalState.itemCollectionMap.get('event-user')).toBe('cal-1')
    expect(finalState.itemTypeMap.get('task-1')).toBe('tasks')
    expect(finalState.itemTypeMap.get('contact-1')).toBe('contacts')
  })

  it('emits only privacy-safe aggregate fields in the domain event payload', async () => {
    await primeSuccessfulRestore()
    coreMock.listItems.mockImplementation(async (_account: unknown, collection: { uid: string }) => {
      if (collection.uid === 'cal-1') return { items: [mockItem('event-1', 'VEVENT')], stoken: null, done: true }
      return { items: [], stoken: null, done: true }
    })

    const captured: Record<string, unknown>[] = []
    await useEtebaseStore.getState().initialize({
      onDomainLoaded: (event) => {
        captured.push({ ...event })
      },
    })

    expect(captured).toHaveLength(4)
    for (const event of captured) {
      expect(Object.keys(event).sort()).toEqual([
        'collectionCount',
        'itemCount',
        'pageCount',
        'status',
        'type',
      ])
      expect(typeof event.itemCount).toBe('number')
      expect(typeof event.pageCount).toBe('number')
      expect(typeof event.collectionCount).toBe('number')
    }
    const calendarEvent = captured.find((e) => e.type === 'calendar')
    expect(calendarEvent).toMatchObject({ type: 'calendar', status: 'loaded', itemCount: 1, collectionCount: 1 })
  })

  it('restores the encrypted replay envelope after the fingerprint check', async () => {
    await primeSuccessfulRestore()
    coreMock.listItems.mockResolvedValue({ items: [], stoken: null, done: true })

    await useEtebaseStore.getState().initialize()

    expect(dataCacheMock.ensureFingerprint).toHaveBeenCalledWith('fingerprint', expect.any(Number))
    expect(dataCacheMock.ensureEncryptedEnvelope).toHaveBeenCalledWith(expect.any(Number))
    expect(dataCacheMock.ensureFingerprint.mock.invocationCallOrder[0]).toBeLessThan(dataCacheMock.ensureEncryptedEnvelope.mock.invocationCallOrder[0]!)
  })

  it('continues restore when encrypted cache envelope setup fails', async () => {
    await primeSuccessfulRestore()
    dataCacheMock.ensureFingerprint.mockResolvedValueOnce(true)
    dataCacheMock.ensureEncryptedEnvelope.mockRejectedValueOnce(new Error('quota'))
    coreMock.listItems.mockResolvedValue({ items: [], stoken: null, done: true })

    await useEtebaseStore.getState().initialize()

    expect(useEtebaseStore.getState().isInitialized).toBe(true)
    expect(useEtebaseStore.getState().domainLoadState).toMatchObject({ calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded' })
  })

  it('quietly cancels cache setup after an account boundary without logging', async () => {
    await primeSuccessfulRestore()
    let releaseFingerprint!: () => void
    dataCacheMock.ensureFingerprint.mockImplementationOnce(() => new Promise<boolean>((resolve) => {
      releaseFingerprint = () => resolve(true)
    }))
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const initialize = useEtebaseStore.getState().initialize()
    await vi.waitFor(() => expect(dataCacheMock.ensureFingerprint).toHaveBeenCalled())
    bumpAccountEpoch()
    releaseFingerprint()
    await initialize

    expect(dataCacheMock.ensureEncryptedEnvelope).not.toHaveBeenCalled()
    expect(coreMock.listCollections).not.toHaveBeenCalled()
    expect(warnSpy).not.toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  it('does not create default collections when the account changes during listing', async () => {
    await primeSuccessfulRestore()
    let releaseList!: (collections: unknown[]) => void
    coreMock.listCollections.mockImplementationOnce(() => new Promise((resolve) => { releaseList = resolve }))

    const initialize = useEtebaseStore.getState().initialize()
    await vi.waitFor(() => expect(coreMock.listCollections).toHaveBeenCalledTimes(1))
    bumpAccountEpoch()
    releaseList([])
    await initialize

    expect(coreMock.createCollection).not.toHaveBeenCalled()
    expect(coreMock.listCollections).toHaveBeenCalledTimes(1)
  })

  it('returns kept changes to the queue before it lists collections (#1267)', async () => {
    await primeSuccessfulRestore()
    coreMock.listItems.mockResolvedValue({ items: [], stoken: null, done: true })
    keptMock.restoreKeptChanges.mockClear()
    keptMock.reportUnreadableKeptChanges.mockClear()
    coreMock.listCollections.mockClear()

    await useEtebaseStore.getState().initialize()

    expect(keptMock.restoreKeptChanges).toHaveBeenCalledTimes(1)
    expect(keptMock.restoreKeptChanges).toHaveBeenCalledWith({ account: { id: 'account' }, accountFingerprint: 'fingerprint', accountEpoch: expect.any(Number), itemRevision: expect.any(Function) })
    // The queue takes this account's writes again, even after its last session ended here.
    expect(offlineQueueMock.reopenAfterSessionEnd).toHaveBeenCalledWith('fingerprint')
    expect(offlineQueueMock.reopenAfterSessionEnd.mock.invocationCallOrder[0]).toBeLessThan(keptMock.restoreKeptChanges.mock.invocationCallOrder[0]!)
    expect(keptMock.restoreKeptChanges.mock.invocationCallOrder[0]).toBeLessThan(coreMock.listCollections.mock.invocationCallOrder[0]!)
    expect(keptMock.reportUnreadableKeptChanges).toHaveBeenCalledWith(null, [], [])
  })

  it('leaves kept changes kept while the cache may still be another account\'s, and starts anyway (#1267)', async () => {
    await primeSuccessfulRestore()
    coreMock.listItems.mockResolvedValue({ items: [], stoken: null, done: true })
    keptMock.restoreKeptChanges.mockClear()
    keptMock.deleteOtherKeptChanges.mockClear()
    coreMock.listCollections.mockClear()
    dataCacheMock.ensureFingerprint.mockRejectedValueOnce(new Error('synthetic storage failure'))

    await useEtebaseStore.getState().initialize()

    expect(dataCacheMock.ensureFingerprint).toHaveBeenCalledWith('fingerprint', expect.any(Number))
    expect(keptMock.restoreKeptChanges).not.toHaveBeenCalled()
    // Another account's kept changes still go: that needs no cache.
    expect(keptMock.deleteOtherKeptChanges).toHaveBeenCalledWith('fingerprint', expect.any(Number))
    expect(coreMock.listCollections).toHaveBeenCalled()
  })

  it('reopens held note text only once kept changes are back in the queue (#1267)', async () => {
    await primeSuccessfulRestore()
    coreMock.listItems.mockResolvedValue({ items: [], stoken: null, done: true })
    let returnKept!: () => void
    keptMock.restoreKeptChanges.mockClear()
    keptMock.restoreKeptChanges.mockImplementationOnce(() => new Promise((resolve) => {
      returnKept = () => resolve({ restored: 1, unreadable: 0, unreadableIds: [], changedIds: [] })
    }))

    const starting = useEtebaseStore.getState().initialize()
    await vi.waitFor(() => expect(keptMock.restoreKeptChanges).toHaveBeenCalledTimes(1))
    // The account is published, so the notes page reopens held text while the kept changes return.
    expect(useEtebaseStore.getState().account).toEqual({ id: 'account' })
    let opened = false
    const opening = openHeldNoteRecords().then((records) => { opened = true; return records })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(opened).toBe(false)

    returnKept()
    expect(await Promise.race([opening, new Promise((resolve) => setTimeout(() => resolve('still waiting'), 1000))])).toEqual([])
    await starting
  })

  it('reports kept changes of this account that did not open (#1267)', async () => {
    await primeSuccessfulRestore()
    coreMock.listItems.mockResolvedValue({ items: [], stoken: null, done: true })
    keptMock.restoreKeptChanges.mockResolvedValueOnce({ restored: 1, unreadable: 2, unreadableIds: ['kept-1', 'kept-2'], changedIds: [] })
    keptMock.reportUnreadableKeptChanges.mockClear()

    await useEtebaseStore.getState().initialize()

    expect(keptMock.reportUnreadableKeptChanges).toHaveBeenCalledWith('fingerprint', ['kept-1', 'kept-2'], [])
  })

  it('reads the server revision of each kept change\'s item, each collection once, and reports those that changed (#1267)', async () => {
    await primeSuccessfulRestore()
    coreMock.listItems.mockResolvedValue({ items: [], stoken: null, done: true })
    const record = (itemUid: string, collectionUid = 'list-1') => ({ id: itemUid, type: 'update', collectionType: 'tasks', collectionUid, itemUid, createdAt: 1, retryCount: 0, status: 'pending' })
    let revisions: unknown[] = []
    keptMock.restoreKeptChanges.mockImplementationOnce((async (input: { itemRevision: (entry: unknown) => Promise<string | null> }) => {
      revisions = []
      for (const entry of [record('task-1'), record('task-2'), record('task-3', 'gone-list'), record('task-4', 'deleted-list'), record('task-5')]) {
        revisions.push(await input.itemRevision(entry).catch((err: Error) => err.message))
      }
      return { restored: 0, unreadable: 0, unreadableIds: [], changedIds: ['kept-3'] }
    }) as never)
    coreMock.getCollection.mockImplementation(async (_account: unknown, uid: string) => {
      if (uid === 'gone-list') throw Object.assign(new Error('synthetic'), { name: 'NotFoundError' })
      return { uid, isDeleted: uid === 'deleted-list' }
    })
    // A deleted item, and an item in a deleted collection, may still answer with a revision.
    const items: Record<string, unknown> = {
      'task-1': { uid: 'task-1', etag: 'rev-1', isDeleted: false },
      'task-2': { uid: 'task-2', etag: 'rev-2', isDeleted: true },
      'task-4': { uid: 'task-4', etag: 'rev-4', isDeleted: false },
    }
    coreMock.fetchItemFresh.mockImplementation(async (_account: unknown, _collection: unknown, uid: string) => items[uid] ?? null)
    keptMock.reportUnreadableKeptChanges.mockClear()
    try {
      await useEtebaseStore.getState().initialize()

      // Its revision, or null when the item or its collection is gone or deleted.
      expect(revisions).toEqual(['rev-1', null, null, null, null])
      expect(coreMock.getCollection.mock.calls.filter(([, uid]) => uid === 'list-1')).toHaveLength(1)
      expect(keptMock.reportUnreadableKeptChanges).toHaveBeenCalledWith('fingerprint', [], ['kept-3'])
    } finally {
      coreMock.getCollection.mockReset()
      coreMock.fetchItemFresh.mockReset()
    }
  })

  it('lets a failed read of a kept change\'s item revision throw, so that change stays kept (#1267)', async () => {
    await primeSuccessfulRestore()
    coreMock.listItems.mockResolvedValue({ items: [], stoken: null, done: true })
    let outcome: unknown = null
    keptMock.restoreKeptChanges.mockImplementationOnce((async (input: { itemRevision: (entry: unknown) => Promise<string | null> }) => {
      outcome = await input.itemRevision({ id: 'a', type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-1', createdAt: 1, retryCount: 0, status: 'pending' })
        .then(() => 'read', (err: Error) => err.message)
      return { restored: 0, unreadable: 0, unreadableIds: [], changedIds: [] }
    }) as never)
    coreMock.getCollection.mockRejectedValue(new Error('synthetic network failure'))
    try {
      await useEtebaseStore.getState().initialize()
      expect(outcome).toBe('synthetic network failure')
    } finally {
      coreMock.getCollection.mockReset()
    }
  })

  it('ends the session when the sync server refuses it during the start (#1267)', async () => {
    await primeSuccessfulRestore()
    const unauthorized = Object.assign(new Error('synthetic refusal'), { name: 'UnauthorizedError' })
    coreMock.listCollections.mockRejectedValue(unauthorized)
    refusalMock.endSessionOnSyncRefusal.mockClear()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await useEtebaseStore.getState().initialize()

    expect(refusalMock.endSessionOnSyncRefusal).toHaveBeenCalledWith(unauthorized)
    errorSpy.mockRestore()
  })

  it('remains backwards-compatible when called with no options', async () => {
    await primeSuccessfulRestore()
    coreMock.listItems.mockResolvedValue({ items: [], stoken: null, done: true })

    await useEtebaseStore.getState().initialize()

    const state = useEtebaseStore.getState()
    expect(state.isInitialized).toBe(true)
    expect(state.domainLoadState).toMatchObject({ calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded' })
  })
})

describe('useEtebaseStore nested offline queue boundary errors', () => {
  it('quietly cancels a stale nested enqueue rejection', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    coreMock.createItem.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    offlineQueueMock.isOfflineError.mockReturnValue(true)
    offlineQueueMock.enqueue.mockRejectedValueOnce(new AccountBoundaryChangedError())
    useEtebaseStore.setState({
      account: { id: 'old' } as any,
      accountFingerprint: 'old-fingerprint',
      collections: { calendar: [{ uid: 'old-calendar' }] as any[], tasks: [], contacts: [], notes: [], preferences: [] },
    })

    await expect(useEtebaseStore.getState().createItem('calendar', 'OLD', 'old-temp')).resolves.toBeNull()

    expect(offlineQueueMock.enqueue).toHaveBeenCalledWith(expect.objectContaining({ tempId: 'old-temp' }), {
      accountEpoch: expect.any(Number),
      accountFingerprint: 'old-fingerprint',
    })
    expect(errorSpy).not.toHaveBeenCalled()
    expect(toastStoreMock.showErrorToast).not.toHaveBeenCalled()
    errorSpy.mockRestore()
  })
})

describe('useEtebaseStore.createItem failure reporting', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>

  // The real class, so the name the store matches on is tied to offline-queue.ts, not to a copy here.
  async function queueRefusal() {
    const { OfflineQueueRefusedError } = await vi.importActual<typeof import('@/app/lib/offline-queue')>('@/app/lib/offline-queue')
    return new OfflineQueueRefusedError('Offline queue refuses to persist plaintext notes create content without encrypted local persistence.')
  }

  // A new note is sent as a transaction that depends on its notebook as read fresh.
  const transaction = vi.fn(async (_items: unknown[], _deps?: unknown[]) => {})
  const account = { id: 'acct', getCollectionManager: () => ({ getItemManager: () => ({ transaction }) }) }
  const liveNotebook = { uid: 'notebook-1', isDeleted: false, etag: 'notebook-rev', item: { uid: 'notebook-1' } }

  beforeEach(() => {
    useEtebaseStore.setState({
      account: account as any,
      accountFingerprint: 'fingerprint',
      collections: { calendar: [], tasks: [], contacts: [], notes: [{ uid: 'notebook-1' }] as any[], preferences: [] },
    })
    coreMock.getCollection.mockResolvedValue(liveNotebook)
    coreMock.prepareItem.mockResolvedValue({ uid: 'new-note' })
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    transaction.mockReset()
    coreMock.getCollection.mockReset()
    coreMock.prepareItem.mockReset()
    errorSpy.mockRestore()
  })

  it('without the options, a queue refusal still shows the generic offline-sync toast (other callers unchanged)', async () => {
    transaction.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    offlineQueueMock.isOfflineError.mockReturnValue(true)
    offlineQueueMock.enqueue.mockRejectedValueOnce(await queueRefusal())

    await expect(useEtebaseStore.getState().createItem('notes', 'text', undefined, 'notebook-1')).resolves.toBeNull()

    expect(toastStoreMock.showErrorToast).toHaveBeenCalledTimes(1)
    expect(toastStoreMock.showErrorToast).toHaveBeenCalledWith('Failed to save note for offline sync. Please try again.')
  })

  it('without the options, another failure still shows the generic toast', async () => {
    transaction.mockRejectedValueOnce(new Error('server said no'))

    await expect(useEtebaseStore.getState().createItem('notes', 'text', undefined, 'notebook-1')).resolves.toBeNull()

    expect(toastStoreMock.showErrorToast).toHaveBeenCalledTimes(1)
    expect(toastStoreMock.showErrorToast).toHaveBeenCalledWith('Failed to save note. Please try again.')
  })

  it('with the options, a queue refusal shows no toast and reports queue-refused', async () => {
    transaction.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    offlineQueueMock.isOfflineError.mockReturnValue(true)
    offlineQueueMock.enqueue.mockRejectedValueOnce(await queueRefusal())
    const onRefused = vi.fn()

    await expect(useEtebaseStore.getState().createItem('notes', 'text', undefined, 'notebook-1', undefined, undefined, { suppressErrorToast: true, onRefused })).resolves.toBeNull()

    expect(offlineQueueMock.enqueue).toHaveBeenCalledTimes(1)
    expect(toastStoreMock.showErrorToast).not.toHaveBeenCalled()
    expect(onRefused).toHaveBeenCalledTimes(1)
    expect(onRefused).toHaveBeenCalledWith('queue-refused')
  })

  it('with the options, a queue that fails another way reports failed', async () => {
    transaction.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    offlineQueueMock.isOfflineError.mockReturnValue(true)
    offlineQueueMock.enqueue.mockRejectedValueOnce(new Error('IndexedDB is unavailable'))
    const onRefused = vi.fn()

    await useEtebaseStore.getState().createItem('notes', 'text', undefined, 'notebook-1', undefined, undefined, { suppressErrorToast: true, onRefused })

    expect(toastStoreMock.showErrorToast).not.toHaveBeenCalled()
    expect(onRefused).toHaveBeenCalledWith('failed')
  })

  it('with the options, a request that fails for another reason shows no toast and reports failed', async () => {
    transaction.mockRejectedValueOnce(new Error('server said no'))
    const onRefused = vi.fn()

    await expect(useEtebaseStore.getState().createItem('notes', 'text', undefined, 'notebook-1', undefined, undefined, { suppressErrorToast: true, onRefused })).resolves.toBeNull()

    expect(toastStoreMock.showErrorToast).not.toHaveBeenCalled()
    expect(onRefused).toHaveBeenCalledTimes(1)
    expect(onRefused).toHaveBeenCalledWith('failed')
  })

  it('reads the notebook fresh and sends the note depending on it, and never through core.createItem', async () => {
    const onRefused = vi.fn()

    await expect(useEtebaseStore.getState().createItem('notes', 'text', undefined, 'notebook-1', undefined, undefined, { suppressErrorToast: true, onRefused })).resolves.toBe('new-note')

    expect(coreMock.getCollection).toHaveBeenCalledWith(account, 'notebook-1')
    expect(transaction).toHaveBeenCalledWith([{ uid: 'new-note' }], [liveNotebook.item])
    expect(coreMock.createItem).not.toHaveBeenCalled()
    expect(onRefused).not.toHaveBeenCalled()
  })

  it('with the options, a notebook found deleted shows no toast, sends nothing and reports notebook-deleted', async () => {
    coreMock.getCollection.mockResolvedValue({ ...liveNotebook, isDeleted: true })
    const onRefused = vi.fn()

    await expect(useEtebaseStore.getState().createItem('notes', 'text', undefined, 'notebook-1', undefined, undefined, { suppressErrorToast: true, onRefused })).resolves.toBeNull()

    expect(transaction).not.toHaveBeenCalled()
    expect(offlineQueueMock.enqueue).not.toHaveBeenCalled()
    expect(toastStoreMock.showErrorToast).not.toHaveBeenCalled()
    expect(onRefused).toHaveBeenCalledExactlyOnceWith('notebook-deleted')
  })

  it('without the options, a notebook found deleted shows its own toast, not a try again', async () => {
    coreMock.getCollection.mockResolvedValue({ ...liveNotebook, isDeleted: true })

    await expect(useEtebaseStore.getState().createItem('notes', 'text', undefined, 'notebook-1')).resolves.toBeNull()

    expect(toastStoreMock.showErrorToast).toHaveBeenCalledExactlyOnceWith('No note was created: this notebook is no longer available to this account.')
  })

  it('with the options, a create the queue accepted is not reported as refused', async () => {
    transaction.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    offlineQueueMock.isOfflineError.mockReturnValue(true)
    const onRefused = vi.fn()

    await expect(useEtebaseStore.getState().createItem('notes', 'text', 'temp-1', 'notebook-1', undefined, undefined, { suppressErrorToast: true, onRefused })).resolves.toBeNull()

    expect(offlineQueueMock.enqueue).toHaveBeenCalledTimes(1)
    expect(onRefused).not.toHaveBeenCalled()
    expect(toastStoreMock.showErrorToast).not.toHaveBeenCalled()
  })
})

describe('useEtebaseStore.createItemsBatch', () => {
  beforeEach(() => {
    offlineQueueMock.enqueue.mockClear()
    offlineQueueMock.getAll.mockReset().mockResolvedValue([])
    offlineQueueMock.remove.mockClear()
    offlineQueueMock.isOfflineError.mockReset().mockReturnValue(false)
    useCalendarStore.setState({
      events: [],
      syncStatus: 'synced',
      currentView: 'week',
      currentDate: new Date('2026-01-01T00:00:00Z'),
      selectedEventId: null,
    })
    useEtebaseStore.setState({
      account: null,
      collections: { calendar: [], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map(),
      itemTypeMap: new Map(),
      itemCollectionMap: new Map(),
      isInitialized: false,
      syncEngine: null,
    })
  })

  it('uploads items in batches of 20 (not 50)', async () => {
    let nextUid = 0
    const itemManager: MockItemManager = {
      create: vi.fn(async () => ({ uid: `item-${nextUid++}` })),
      batch: vi.fn(async () => {}),
    }
    const syncEngine: MockSyncEngine = { pause: vi.fn(), resume: vi.fn() }
    setupStoreWithMocks(itemManager, syncEngine)

    const contents = Array.from({ length: 50 }, (_, i) => ({
      content: `c${i}`,
      tempId: `t${i}`,
    }))
    const uids = await useEtebaseStore.getState().createItemsBatch('calendar', contents)

    // 50 items / 20-per-batch = 3 batches (20, 20, 10)
    expect(itemManager.batch).toHaveBeenCalledTimes(3)
    expect(itemManager.batch.mock.calls[0]![0]).toHaveLength(20)
    expect(itemManager.batch.mock.calls[1]![0]).toHaveLength(20)
    expect(itemManager.batch.mock.calls[2]![0]).toHaveLength(10)
    expect(uids.filter((u) => u !== null)).toHaveLength(50)
  })

  it('pauses the sync engine for the duration of the import', async () => {
    const itemManager: MockItemManager = {
      create: vi.fn(async () => ({ uid: 'x' })),
      batch: vi.fn(async () => {}),
    }
    const syncEngine: MockSyncEngine = { pause: vi.fn(), resume: vi.fn() }
    setupStoreWithMocks(itemManager, syncEngine)

    await useEtebaseStore.getState().createItemsBatch('calendar', [
      { content: 'a', tempId: 't1' },
    ])

    expect(syncEngine.pause).toHaveBeenCalledTimes(1)
    expect(syncEngine.resume).toHaveBeenCalledTimes(1)
  })

  it('routes batch creates to the requested collection uid', async () => {
    const firstManager: MockItemManager = {
      create: vi.fn(async () => ({ uid: 'wrong' })),
      batch: vi.fn(async () => {}),
    }
    const secondManager: MockItemManager = {
      create: vi.fn(async () => ({ uid: 'right' })),
      batch: vi.fn(async () => {}),
    }
    const syncEngine: MockSyncEngine = { pause: vi.fn(), resume: vi.fn() }
    setupStoreWithCollections({ 'col-1': firstManager, 'col-2': secondManager }, syncEngine)

    const uids = await useEtebaseStore.getState().createItemsBatch('calendar', [
      { content: 'a', tempId: 't1' },
    ], 'col-2')

    expect(firstManager.create).not.toHaveBeenCalled()
    expect(secondManager.create).toHaveBeenCalledTimes(1)
    expect(uids).toEqual(['right'])
    expect(useEtebaseStore.getState().itemCollectionMap.get('right')).toBe('col-2')
  })

  it('does not fall back to the first collection when the requested collection uid is missing', async () => {
    const itemManager: MockItemManager = {
      create: vi.fn(async () => ({ uid: 'wrong' })),
      batch: vi.fn(async () => {}),
    }
    const syncEngine: MockSyncEngine = { pause: vi.fn(), resume: vi.fn() }
    setupStoreWithCollections({ 'col-1': itemManager }, syncEngine)

    const uids = await useEtebaseStore.getState().createItemsBatch('calendar', [
      { content: 'a', tempId: 't1' },
    ], 'missing-col')

    expect(uids).toEqual([null])
    expect(itemManager.create).not.toHaveBeenCalled()
    expect(itemManager.batch).not.toHaveBeenCalled()
    expect(syncEngine.pause).not.toHaveBeenCalled()
    expect(syncEngine.resume).not.toHaveBeenCalled()
  })

  it('resumes the sync engine even when the import throws', async () => {
    const itemManager: MockItemManager = {
      create: vi.fn(async () => {
        throw new Error('crypto blew up')
      }),
      batch: vi.fn(),
    }
    const syncEngine: MockSyncEngine = { pause: vi.fn(), resume: vi.fn() }
    setupStoreWithMocks(itemManager, syncEngine)

    await useEtebaseStore.getState().createItemsBatch('calendar', [
      { content: 'a', tempId: 't1' },
    ])

    expect(syncEngine.pause).toHaveBeenCalledTimes(1)
    expect(syncEngine.resume).toHaveBeenCalledTimes(1)
  })

  it('retries a transient batch failure with backoff and recovers', async () => {
    let nextUid = 0
    let batchCallCount = 0
    const itemManager: MockItemManager = {
      create: vi.fn(async () => ({ uid: `item-${nextUid++}` })),
      batch: vi.fn(async () => {
        batchCallCount++
        if (batchCallCount === 1) throw new Error('500 server error')
      }),
    }
    const syncEngine: MockSyncEngine = { pause: vi.fn(), resume: vi.fn() }
    setupStoreWithMocks(itemManager, syncEngine)

    vi.useFakeTimers()
    const promise = useEtebaseStore
      .getState()
      .createItemsBatch(
        'calendar',
        Array.from({ length: 5 }, (_, i) => ({ content: `c${i}`, tempId: `t${i}` })),
      )
    // Drain the retry backoff timers (1s) plus the local-crypto + post awaits.
    await vi.runAllTimersAsync()
    const uids = await promise
    vi.useRealTimers()

    expect(itemManager.batch).toHaveBeenCalledTimes(2)
    expect(uids.filter((u) => u !== null)).toHaveLength(5)
  })

  it('returns partial uids and stops when retries are exhausted', async () => {
    let nextUid = 0
    let batchCallCount = 0
    const itemManager: MockItemManager = {
      create: vi.fn(async () => ({ uid: `item-${nextUid++}` })),
      batch: vi.fn(async () => {
        batchCallCount++
        // First batch (items 0-19) succeeds; second batch fails permanently.
        if (batchCallCount === 1) return
        throw new Error('500 server error')
      }),
    }
    const syncEngine: MockSyncEngine = { pause: vi.fn(), resume: vi.fn() }
    setupStoreWithMocks(itemManager, syncEngine)

    vi.useFakeTimers()
    const promise = useEtebaseStore.getState().createItemsBatch(
      'calendar',
      Array.from({ length: 30 }, (_, i) => ({ content: `c${i}`, tempId: `t${i}` })),
    )
    await vi.runAllTimersAsync()
    const uids = await promise
    vi.useRealTimers()

    // First batch (20) succeeded; second batch retried 3 times then gave up.
    expect(itemManager.batch).toHaveBeenCalledTimes(1 + 3)
    expect(uids.slice(0, 20).every((u) => typeof u === 'string')).toBe(true)
    expect(uids.slice(20).every((u) => u === null)).toBe(true)
  })
  describe('upload facts for import reports', () => {
    const serverError = (status: number) => Object.assign(new Error(`${status} boom`), { name: 'ServerError', status })

    async function run(batch: () => Promise<void>, count = 5) {
      let nextUid = 0
      const itemManager: MockItemManager = { create: vi.fn(async () => ({ uid: `item-${nextUid++}` })), batch: vi.fn(batch) }
      setupStoreWithMocks(itemManager, { pause: vi.fn(), resume: vi.fn() })
      const report = { retried: false } as { retried: boolean; error?: unknown }
      vi.useFakeTimers()
      const promise = useEtebaseStore.getState().createItemsBatch('calendar',
        Array.from({ length: count }, (_, i) => ({ content: `c${i}`, tempId: `t${i}` })), undefined, undefined, { report })
      await vi.runAllTimersAsync()
      await promise
      vi.useRealTimers()
      return { retried: report.retried, error: (report.error as { name?: string } | undefined)?.name }
    }

    it('says whether a batch was retried and keeps the final failure', async () => {
      expect(await run(async () => {})).toEqual({ retried: false, error: undefined })
      let calls = 0
      expect(await run(async () => { if (++calls === 1) throw serverError(503) })).toEqual({ retried: true, error: undefined })
      expect(await run(async () => { throw serverError(503) })).toEqual({ retried: true, error: 'ServerError' })
      expect(await run(async () => { throw Object.assign(new Error('denied'), { name: 'PermissionDeniedError' }) }))
        .toEqual({ retried: true, error: 'PermissionDeniedError' })
    })

    it('keeps the failure of work queued offline, for the cause only', async () => {
      offlineQueueMock.isOfflineError.mockReturnValue(true)
      const offline = Object.assign(new Error('Failed to fetch'), { name: 'NetworkError' })
      expect(await run(async () => { throw offline })).toEqual({ retried: false, error: 'NetworkError' })
    })
  })

  it('cancels after an item create crosses the account boundary', async () => {
    let releaseCreate!: () => void
    const itemManager: MockItemManager = {
      create: vi.fn(() => new Promise((resolve) => { releaseCreate = () => resolve({ uid: 'old-created' }) })),
      batch: vi.fn(async () => {}),
    }
    setupStoreWithMocks(itemManager, { pause: vi.fn(), resume: vi.fn() })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const mutation = useEtebaseStore.getState().createItemsBatch('calendar', [{ content: 'OLD', tempId: 'old' }])
    await vi.waitFor(() => expect(itemManager.create).toHaveBeenCalled())
    bumpAccountEpoch()
    releaseCreate()

    await expect(mutation).resolves.toEqual([null])
    expect(itemManager.batch).not.toHaveBeenCalled()
    expect(useEtebaseStore.getState().itemCache.has('old-created')).toBe(false)
    expect(errorSpy).not.toHaveBeenCalled()
    expect(toastStoreMock.showErrorToast).not.toHaveBeenCalled()
    errorSpy.mockRestore()
  })

  it('cancels after the cooperative yield crosses the account boundary', async () => {
    let nextUid = 0
    const itemManager: MockItemManager = {
      create: vi.fn(async () => ({ uid: `old-${nextUid++}` })),
      batch: vi.fn(async () => {}),
    }
    setupStoreWithMocks(itemManager, { pause: vi.fn(), resume: vi.fn() })
    const timerSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void) => {
      bumpAccountEpoch()
      callback()
      return 1
    }) as typeof setTimeout)

    const result = await useEtebaseStore.getState().createItemsBatch('calendar',
      Array.from({ length: 26 }, (_, i) => ({ content: `OLD-${i}`, tempId: `old-${i}` })))
    timerSpy.mockRestore()

    expect(result).toEqual(Array(26).fill(null))
    expect(itemManager.batch).not.toHaveBeenCalled()
    expect(useEtebaseStore.getState().itemCache.size).toBe(0)
    expect(toastStoreMock.showErrorToast).not.toHaveBeenCalled()
  })

  it('cancels after retry backoff crosses the account boundary without another batch attempt', async () => {
    const itemManager: MockItemManager = {
      create: vi.fn(async () => ({ uid: 'old-retry' })),
      batch: vi.fn(async () => { throw new Error('transient') }),
    }
    setupStoreWithMocks(itemManager, { pause: vi.fn(), resume: vi.fn() })
    const timerSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void) => {
      bumpAccountEpoch()
      callback()
      return 1
    }) as typeof setTimeout)

    const result = await useEtebaseStore.getState().createItemsBatch('calendar', [{ content: 'OLD', tempId: 'old' }])
    timerSpy.mockRestore()

    expect(result).toEqual([null])
    expect(itemManager.batch).toHaveBeenCalledTimes(1)
    expect(useEtebaseStore.getState().itemCache.size).toBe(0)
    expect(toastStoreMock.showErrorToast).not.toHaveBeenCalled()
  })

  it('does not publish or cache batch-created items after the account epoch changes', async () => {
    let releaseBatch!: () => void
    const batchGate = new Promise<void>((resolve) => { releaseBatch = resolve })
    const itemManager: MockItemManager = {
      create: vi.fn(async () => ({ uid: 'old-batch-item' })),
      batch: vi.fn(() => batchGate),
    }
    const syncEngine: MockSyncEngine = { pause: vi.fn(), resume: vi.fn() }
    setupStoreWithMocks(itemManager, syncEngine)

    const mutation = useEtebaseStore.getState().createItemsBatch('calendar', [{ content: 'OLD', tempId: 'old-temp' }])
    await vi.waitFor(() => expect(itemManager.batch).toHaveBeenCalled())
    bumpAccountEpoch()
    useEtebaseStore.setState({ itemCache: new Map(), itemTypeMap: new Map(), itemCollectionMap: new Map() })
    releaseBatch()

    await expect(mutation).resolves.toEqual([null])
    expect(useEtebaseStore.getState().itemCache.has('old-batch-item')).toBe(false)
    expect(syncEngine.resume).not.toHaveBeenCalled()
    expect(toastStoreMock.showErrorToast).not.toHaveBeenCalled()
  })
})

describe('useEtebaseStore.updateItem account boundary', () => {
  it('does not publish or cache an update that resolves after the account epoch changes', async () => {
    let releaseUpdate!: (item: unknown) => void
    coreMock.updateItem.mockImplementationOnce(() => new Promise((resolve) => { releaseUpdate = resolve }))
    const oldItem = { uid: 'item-old' }
    useEtebaseStore.setState({
      account: { id: 'old-account' } as any,
      collections: { calendar: [{ uid: 'col-1' }] as any[], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map([['item-old', oldItem]]),
      itemTypeMap: new Map([['item-old', 'calendar']]),
      itemCollectionMap: new Map([['item-old', 'col-1']]),
    })

    const mutation = useEtebaseStore.getState().updateItem('calendar', 'item-old', 'OLD CONTENT')
    await vi.waitFor(() => expect(coreMock.updateItem).toHaveBeenCalled())
    bumpAccountEpoch()
    useEtebaseStore.setState({ itemCache: new Map(), itemTypeMap: new Map(), itemCollectionMap: new Map() })
    releaseUpdate({ uid: 'item-old', oldAccount: true })
    await mutation

    expect(useEtebaseStore.getState().itemCache.size).toBe(0)
    expect(dataCacheMock.putItem).not.toHaveBeenCalled()
    expect(toastStoreMock.showErrorToast).not.toHaveBeenCalled()
  })
})

describe('useEtebaseStore.moveItem', () => {
  beforeEach(() => {
    offlineQueueMock.enqueue.mockClear()
    offlineQueueMock.isOfflineError.mockReset().mockReturnValue(false)
    useEtebaseStore.setState({
      account: null,
      collections: { calendar: [], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map(),
      itemTypeMap: new Map(),
      itemCollectionMap: new Map(),
      isInitialized: false,
      syncEngine: null,
    })
  })

  it('recreates the item in the target collection, deletes the source item, and remaps local caches', async () => {
    const account = { id: 'account' }
    const sourceCollection = { uid: 'col-1' }
    const targetCollection = { uid: 'col-2' }
    const sourceItem = { uid: 'item-old' }
    const targetItem = { uid: 'item-new' }
    coreMock.createItem.mockResolvedValue(targetItem)
    coreMock.deleteItem.mockResolvedValue(undefined)
    useEtebaseStore.setState({
      account: account as any,
      collections: { calendar: [sourceCollection, targetCollection] as any[], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map([['item-old', sourceItem]]),
      itemTypeMap: new Map([['item-old', 'calendar']]),
      itemCollectionMap: new Map([['item-old', 'col-1']]),
      isInitialized: true,
      domainLoadState: loadedDomainLoadState(),
      syncEngine: null,
    })

    const result = await useEtebaseStore.getState().moveItem('calendar', 'item-old', 'VEVENT content', 'col-2')
    const state = useEtebaseStore.getState()

    expect(result).toBe('item-new')
    expect(coreMock.createItem).toHaveBeenCalledWith(account, targetCollection, 'VEVENT content', undefined)
    expect(coreMock.deleteItem).toHaveBeenCalledWith(account, sourceCollection, sourceItem)
    expect(state.itemCache.has('item-old')).toBe(false)
    expect(state.itemTypeMap.has('item-old')).toBe(false)
    expect(state.itemCollectionMap.has('item-old')).toBe(false)
    expect(state.itemCache.get('item-new')).toBe(targetItem)
    expect(state.itemTypeMap.get('item-new')).toBe('calendar')
    expect(state.itemCollectionMap.get('item-new')).toBe('col-2')
  })

  it('recreates the item with the given metadata, so a moved note keeps its title', async () => {
    const transaction = vi.fn(async () => {})
    const account = { id: 'account', getCollectionManager: () => ({ getItemManager: () => ({ transaction }) }) }
    const sourceCollection = { uid: 'nb-1' }
    const targetCollection = { uid: 'nb-2' }
    // The target notebook as read fresh before the copy is sent; the copy depends on it.
    const freshTarget = { uid: 'nb-2', isDeleted: false, item: { uid: 'nb-2' } }
    const sourceItem = { uid: 'note-old' }
    const targetItem = { uid: 'note-new' }
    coreMock.getCollection.mockResolvedValueOnce(freshTarget)
    coreMock.prepareItem.mockResolvedValueOnce(targetItem)
    coreMock.deleteItem.mockResolvedValue(undefined)
    useEtebaseStore.setState({
      account: account as any,
      collections: { calendar: [], tasks: [], contacts: [], notes: [sourceCollection, targetCollection] as any[], preferences: [] },
      itemCache: new Map([['note-old', sourceItem]]),
      itemTypeMap: new Map([['note-old', 'notes']]),
      itemCollectionMap: new Map([['note-old', 'nb-1']]),
      isInitialized: true,
      domainLoadState: loadedDomainLoadState(),
      syncEngine: null,
    })

    const meta = { name: 'Shopping', mtime: 1700000000000 }
    const result = await useEtebaseStore.getState().moveItem('notes', 'note-old', '- milk', 'nb-2', undefined, meta)

    expect(result).toBe('note-new')
    expect(coreMock.prepareItem).toHaveBeenCalledWith(expect.anything(), '- milk', meta)
    expect(transaction).toHaveBeenCalledWith([targetItem], [freshTarget.item])
    expect(coreMock.createItem).not.toHaveBeenCalled()
    expect(useEtebaseStore.getState().itemCollectionMap.get('note-new')).toBe('nb-2')
  })

  it('keeps the created target item and queues source delete if the source delete fails offline', async () => {
    const account = { id: 'account' }
    const sourceCollection = { uid: 'col-1' }
    const targetCollection = { uid: 'col-2' }
    const sourceItem = { uid: 'item-old' }
    const targetItem = { uid: 'item-new' }
    const offlineError = new TypeError('Failed to fetch')
    coreMock.createItem.mockResolvedValue(targetItem)
    coreMock.deleteItem.mockRejectedValueOnce(offlineError)
    offlineQueueMock.isOfflineError.mockReturnValue(true)
    useEtebaseStore.setState({
      account: account as any,
      collections: { calendar: [sourceCollection, targetCollection] as any[], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map([['item-old', sourceItem]]),
      itemTypeMap: new Map([['item-old', 'calendar']]),
      itemCollectionMap: new Map([['item-old', 'col-1']]),
      isInitialized: true,
      domainLoadState: loadedDomainLoadState(),
      syncEngine: null,
    })

    const result = await useEtebaseStore.getState().moveItem('calendar', 'item-old', 'VEVENT content', 'col-2')
    const state = useEtebaseStore.getState()

    expect(result).toBe('item-new')
    expect(coreMock.createItem).toHaveBeenCalledWith(account, targetCollection, 'VEVENT content', undefined)
    expect(coreMock.deleteItem).toHaveBeenCalledTimes(1)
    expect(offlineQueueMock.enqueue).toHaveBeenCalledWith({
      type: 'delete',
      collectionType: 'calendar',
      collectionUid: 'col-1',
      itemUid: 'item-old',
    }, {
      accountEpoch: expect.any(Number),
      accountFingerprint: 'test-account-fingerprint',
    })
    expect(state.itemCache.get('item-old')).toBe(sourceItem)
    expect(state.itemCache.get('item-new')).toBe(targetItem)
    expect(state.itemCollectionMap.get('item-old')).toBe('col-1')
    expect(state.itemCollectionMap.get('item-new')).toBe('col-2')
  })

  it('quietly cancels when the source delete completes after an account switch', async () => {
    let releaseDelete!: () => void
    coreMock.createItem.mockResolvedValue({ uid: 'old-target' })
    coreMock.deleteItem.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseDelete = resolve }))
    useEtebaseStore.setState({
      account: { id: 'old' } as any,
      collections: { calendar: [{ uid: 'source' }, { uid: 'target' }] as any[], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map([['old-source', { uid: 'old-source' }]]),
      itemTypeMap: new Map([['old-source', 'calendar']]),
      itemCollectionMap: new Map([['old-source', 'source']]),
    })

    const move = useEtebaseStore.getState().moveItem('calendar', 'old-source', 'OLD', 'target')
    await vi.waitFor(() => expect(coreMock.deleteItem).toHaveBeenCalledTimes(1))
    bumpAccountEpoch()
    useEtebaseStore.setState({ itemCache: new Map(), itemTypeMap: new Map(), itemCollectionMap: new Map() })
    releaseDelete()

    await expect(move).resolves.toBeNull()
    expect(useEtebaseStore.getState().itemCache.size).toBe(0)
    expect(offlineQueueMock.enqueue).not.toHaveBeenCalled()
    expect(dataCacheMock.putItem).not.toHaveBeenCalled()
    expect(toastStoreMock.showErrorToast).not.toHaveBeenCalled()
  })
})

describe('useEtebaseStore sharing account boundary', () => {
  it('does not return stale invitation results', async () => {
    let release!: (value: any[]) => void
    coreMock.listIncomingInvitations.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
    useEtebaseStore.setState({ account: { id: 'old' } as any })
    const listing = useEtebaseStore.getState().listIncomingInvitations()
    await vi.waitFor(() => expect(coreMock.listIncomingInvitations).toHaveBeenCalled())
    bumpAccountEpoch()
    release([{ uid: 'old-invite' }])
    await expect(listing).resolves.toEqual([])
  })

  it('does not log or toast an old-account sharing error', async () => {
    let reject!: (error: Error) => void
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    coreMock.listCollectionMembers.mockImplementationOnce(() => new Promise((_resolve, rejectPromise) => { reject = rejectPromise }))
    useEtebaseStore.setState({
      account: { id: 'old' } as any,
      collections: { calendar: [{ uid: 'old-col' }] as any[], tasks: [], contacts: [], notes: [], preferences: [] },
    })
    const listing = useEtebaseStore.getState().listCollectionMembers('calendar', 'old-col')
    await vi.waitFor(() => expect(coreMock.listCollectionMembers).toHaveBeenCalled())
    bumpAccountEpoch()
    reject(new Error('old failure'))
    await expect(listing).resolves.toEqual([])
    expect(errorSpy).not.toHaveBeenCalled()
    expect(toastStoreMock.showErrorToast).not.toHaveBeenCalled()
    errorSpy.mockRestore()
  })
})

describe('useEtebaseStore sharing key confirmation', () => {
  const originalReconcile = useEtebaseStore.getState().reconcileCollections
  const reconcile = vi.fn(async () => {})

  function sharingKey(seed: number) {
    return new Uint8Array(32).map((_, index) => (seed + index) & 0xff)
  }

  function hex(bytes: Uint8Array) {
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  }

  function setupSharing(type: 'calendar' | 'tasks' | 'contacts' | 'notes' = 'calendar') {
    const account = { id: 'sharing-account' }
    const collection = { uid: `${type}-shared` }
    const collections: Record<string, any[]> = { calendar: [], tasks: [], contacts: [], notes: [], preferences: [] }
    collections[type] = [collection]
    useEtebaseStore.setState({ account: account as any, collections: collections as any, accountFingerprint: 'sharing-account-fp' })
    return { account, collection }
  }

  function invitation(overrides: Record<string, unknown> = {}) {
    return {
      uid: 'invite-1',
      version: 1,
      username: 'me@example.com',
      collection: 'remote-col',
      accessLevel: 2,
      signedEncryptionKey: new Uint8Array([5, 6, 7, 8]),
      fromUsername: 'friend@example.com',
      fromPubkey: sharingKey(70),
      ...overrides,
    }
  }

  async function prepare(type: 'calendar' | 'tasks' | 'contacts' | 'notes' = 'calendar', key = sharingKey(1)) {
    const fixture = setupSharing(type)
    coreMock.fetchUserProfile.mockResolvedValueOnce({ pubkey: key })
    const pending = await useEtebaseStore.getState().prepareCollectionInvite(type, fixture.collection.uid, 'friend@example.com', 'readWrite')
    return { ...fixture, key, pending }
  }

  beforeEach(() => {
    coreMock.getPublicKeyFingerprint.mockImplementation((key: unknown) => {
      if (!(key instanceof Uint8Array) || key.length !== 32) throw new Error('invalid sharing key')
      return hex(key)
    })
    coreMock.snapshotInvitation.mockImplementation((inv: any) => {
      if (!(inv?.fromPubkey instanceof Uint8Array) || inv.fromPubkey.length !== 32 || !(inv?.signedEncryptionKey instanceof Uint8Array)) {
        throw new Error('malformed invitation')
      }
      return Object.freeze({ ...inv, fromPubkey: inv.fromPubkey.slice(), signedEncryptionKey: inv.signedEncryptionKey.slice() })
    })
    coreMock.inviteToCollection.mockResolvedValue(undefined)
    coreMock.acceptInvitation.mockResolvedValue(undefined)
    coreMock.rejectInvitation.mockResolvedValue(undefined)
    reconcile.mockClear()
    useEtebaseStore.setState({ reconcileCollections: reconcile })
  })

  afterEach(() => {
    useEtebaseStore.setState({ reconcileCollections: originalReconcile })
  })

  it('no longer exposes an unconfirmed one-step invite action', () => {
    expect('inviteToCollection' in useEtebaseStore.getState()).toBe(false)
  })

  it.each(['calendar', 'tasks', 'contacts', 'notes'] as const)('invites to a %s collection only with the key captured at prepare time', async (type) => {
    const { account, collection, key, pending } = await prepare(type, sharingKey(1))

    expect(pending).not.toBeNull()
    expect(pending!.fingerprint).toBe(hex(key))
    expect(Object.isFrozen(pending)).toBe(true)
    expect(Object.values(pending!).some((value) => value instanceof Uint8Array)).toBe(false)
    expect(coreMock.fetchUserProfile).toHaveBeenCalledWith(account, 'friend@example.com')
    expect(coreMock.inviteToCollection).not.toHaveBeenCalled()

    await expect(useEtebaseStore.getState().confirmCollectionInvite(pending!)).resolves.toBe(true)

    expect(coreMock.fetchUserProfile).toHaveBeenCalledTimes(1)
    expect(coreMock.inviteToCollection).toHaveBeenCalledTimes(1)
    const [calledAccount, calledCollection, calledUsername, calledKey, calledAccess] = coreMock.inviteToCollection.mock.calls[0]
    expect(calledAccount).toBe(account)
    expect(calledCollection).toBe(collection)
    expect(calledUsername).toBe('friend@example.com')
    expect(hex(calledKey)).toBe(hex(key))
    expect(calledAccess).toBe('readWrite')
  })

  it('keeps the captured key when the fetched profile array is mutated after prepare', async () => {
    const key = sharingKey(3)
    const expected = hex(key)
    const { pending } = await prepare('calendar', key)
    key.fill(0)

    await expect(useEtebaseStore.getState().confirmCollectionInvite(pending!)).resolves.toBe(true)
    expect(hex(coreMock.inviteToCollection.mock.calls[0][3])).toBe(expected)
    expect(pending!.fingerprint).toBe(expected)
  })

  it('is single-use and does nothing after discard', async () => {
    const first = await prepare()
    const store = useEtebaseStore.getState()
    const results = await Promise.all([store.confirmCollectionInvite(first.pending!), store.confirmCollectionInvite(first.pending!)])
    expect(results.sort()).toEqual([false, true])
    expect(coreMock.inviteToCollection).toHaveBeenCalledTimes(1)

    const second = await prepare()
    useEtebaseStore.getState().discardCollectionInvite(second.pending!)
    await expect(useEtebaseStore.getState().confirmCollectionInvite(second.pending!)).resolves.toBe(false)
    expect(coreMock.inviteToCollection).toHaveBeenCalledTimes(1)
  })

  it('returns no pending invite when the account changes before the profile fetch resolves', async () => {
    const { collection } = setupSharing()
    coreMock.fetchUserProfile.mockImplementationOnce(async () => {
      bumpAccountEpoch()
      return { pubkey: sharingKey(1) }
    })
    await expect(useEtebaseStore.getState().prepareCollectionInvite('calendar', collection.uid, 'friend@example.com', 'readOnly')).resolves.toBeNull()
    expect(coreMock.getPublicKeyFingerprint).not.toHaveBeenCalled()
    expect(toastStoreMock.showErrorToast).not.toHaveBeenCalled()
  })

  it('does not invite when the account epoch changes before confirm', async () => {
    const { pending } = await prepare()
    bumpAccountEpoch()
    await expect(useEtebaseStore.getState().confirmCollectionInvite(pending!)).resolves.toBe(false)
    expect(coreMock.inviteToCollection).not.toHaveBeenCalled()
    expect(toastStoreMock.showErrorToast).not.toHaveBeenCalled()
  })

  it('re-checks the account boundary after the confirm import and before dispatch', async () => {
    const { pending } = await prepare()
    coreMock.getPublicKeyFingerprint.mockImplementationOnce(() => {
      bumpAccountEpoch()
      return pending!.fingerprint
    })
    await expect(useEtebaseStore.getState().confirmCollectionInvite(pending!)).resolves.toBe(false)
    expect(coreMock.inviteToCollection).not.toHaveBeenCalled()
  })

  it('does not invite after the account, collection, or same-uid collection object changes', async () => {
    const replacedAccount = await prepare()
    useEtebaseStore.setState({ account: { id: 'other-account' } as any })
    await expect(useEtebaseStore.getState().confirmCollectionInvite(replacedAccount.pending!)).resolves.toBe(false)

    const removed = await prepare()
    useEtebaseStore.setState({ collections: { calendar: [], tasks: [], contacts: [], notes: [], preferences: [] } as any })
    await expect(useEtebaseStore.getState().confirmCollectionInvite(removed.pending!)).resolves.toBe(false)

    const replaced = await prepare()
    useEtebaseStore.setState({ collections: { calendar: [{ uid: replaced.collection.uid }], tasks: [], contacts: [], notes: [], preferences: [] } as any })
    await expect(useEtebaseStore.getState().confirmCollectionInvite(replaced.pending!)).resolves.toBe(false)

    const fingerprintChanged = await prepare()
    useEtebaseStore.setState({ accountFingerprint: 'another-account-fp' })
    await expect(useEtebaseStore.getState().confirmCollectionInvite(fingerprintChanged.pending!)).resolves.toBe(false)

    expect(coreMock.inviteToCollection).not.toHaveBeenCalled()
  })

  it.each(['missing-col', 'default', 'all', ''])('refuses to prepare an invite for collection uid "%s"', async (uid) => {
    setupSharing()
    await expect(useEtebaseStore.getState().prepareCollectionInvite('calendar', uid, 'friend@example.com', 'readOnly')).resolves.toBeNull()
    expect(coreMock.fetchUserProfile).not.toHaveBeenCalled()
  })

  it('fails closed on a malformed profile key and lets a fresh fetch retry after an error', async () => {
    const { collection } = setupSharing()
    coreMock.fetchUserProfile.mockResolvedValueOnce({ pubkey: new Uint8Array(16) })
    await expect(useEtebaseStore.getState().prepareCollectionInvite('calendar', collection.uid, 'friend@example.com', 'readOnly')).resolves.toBeNull()
    coreMock.fetchUserProfile.mockRejectedValueOnce(new Error('profile lookup failed'))
    await expect(useEtebaseStore.getState().prepareCollectionInvite('calendar', collection.uid, 'friend@example.com', 'readOnly')).resolves.toBeNull()
    expect(toastStoreMock.showErrorToast).toHaveBeenCalledTimes(2)

    coreMock.fetchUserProfile.mockResolvedValueOnce({ pubkey: sharingKey(9) })
    const pending = await useEtebaseStore.getState().prepareCollectionInvite('calendar', collection.uid, 'friend@example.com', 'readOnly')
    expect(pending?.fingerprint).toBe(hex(sharingKey(9)))
    expect(coreMock.fetchUserProfile).toHaveBeenCalledTimes(3)
    expect(coreMock.inviteToCollection).not.toHaveBeenCalled()
  })

  it('lists incoming invitations as key-free views with a safe sender fallback', async () => {
    setupSharing()
    coreMock.listIncomingInvitations.mockResolvedValueOnce([invitation(), invitation({ uid: 'invite-2', fromUsername: undefined })])
    const views = await useEtebaseStore.getState().listIncomingInvitations()

    expect(views).toHaveLength(2)
    expect(Object.keys(views[0]).sort()).toEqual(['accessLevel', 'senderFingerprint', 'senderName', 'uid'])
    expect(views.every((view) => Object.isFrozen(view))).toBe(true)
    expect(views[0]).toMatchObject({ uid: 'invite-1', senderName: 'friend@example.com', accessLevel: 2, senderFingerprint: hex(sharingKey(70)) })
    expect(views[1].senderName).toBeNull()
  })

  it('accepts only the list-time snapshot, unaffected by mutation or a later refresh', async () => {
    const { account } = setupSharing()
    const original = invitation()
    coreMock.listIncomingInvitations.mockResolvedValueOnce([original])
    const [view] = await useEtebaseStore.getState().listIncomingInvitations()
    original.fromPubkey.fill(0)
    original.signedEncryptionKey.fill(0)
    coreMock.listIncomingInvitations.mockResolvedValueOnce([invitation({ fromPubkey: sharingKey(200), signedEncryptionKey: new Uint8Array([1]) })])
    await useEtebaseStore.getState().listIncomingInvitations()

    await expect(useEtebaseStore.getState().acceptInvitation(view, view.senderFingerprint!)).resolves.toBe(true)
    expect(coreMock.acceptInvitation).toHaveBeenCalledTimes(1)
    const [calledAccount, snapshot, confirmedKey] = coreMock.acceptInvitation.mock.calls[0]
    expect(calledAccount).toBe(account)
    expect(hex(snapshot.fromPubkey)).toBe(hex(sharingKey(70)))
    expect(Array.from(snapshot.signedEncryptionKey)).toEqual([5, 6, 7, 8])
    expect(hex(confirmedKey)).toBe(hex(sharingKey(70)))
    expect(reconcile).toHaveBeenCalledTimes(1)
  })

  it('refuses accept with a wrong fingerprint, a stale account, or a second submit', async () => {
    setupSharing()
    coreMock.listIncomingInvitations.mockResolvedValue([invitation()])
    const [wrong] = await useEtebaseStore.getState().listIncomingInvitations()
    await expect(useEtebaseStore.getState().acceptInvitation(wrong, 'not-the-displayed-fingerprint')).resolves.toBe(false)

    const [twice] = await useEtebaseStore.getState().listIncomingInvitations()
    const store = useEtebaseStore.getState()
    const results = await Promise.all([store.acceptInvitation(twice, twice.senderFingerprint!), store.acceptInvitation(twice, twice.senderFingerprint!)])
    expect(results.sort()).toEqual([false, true])
    expect(coreMock.acceptInvitation).toHaveBeenCalledTimes(1)

    const [stale] = await useEtebaseStore.getState().listIncomingInvitations()
    bumpAccountEpoch()
    await expect(useEtebaseStore.getState().acceptInvitation(stale, stale.senderFingerprint!)).resolves.toBe(false)
    await expect(useEtebaseStore.getState().rejectInvitation(stale)).resolves.toBe(false)

    const [replacedAccount] = await useEtebaseStore.getState().listIncomingInvitations()
    useEtebaseStore.setState({ account: { id: 'other-account' } as any })
    await expect(useEtebaseStore.getState().acceptInvitation(replacedAccount, replacedAccount.senderFingerprint!)).resolves.toBe(false)
    await expect(useEtebaseStore.getState().rejectInvitation(replacedAccount)).resolves.toBe(false)

    expect(coreMock.acceptInvitation).toHaveBeenCalledTimes(1)
    expect(coreMock.rejectInvitation).not.toHaveBeenCalled()
  })

  it('fails closed for a malformed sender key while still allowing reject', async () => {
    setupSharing()
    coreMock.listIncomingInvitations.mockResolvedValueOnce([invitation({ fromPubkey: new Uint8Array(5) })])
    const [view] = await useEtebaseStore.getState().listIncomingInvitations()

    expect(view.senderFingerprint).toBeNull()
    await expect(useEtebaseStore.getState().acceptInvitation(view, '')).resolves.toBe(false)
    expect(coreMock.acceptInvitation).not.toHaveBeenCalled()
    await expect(useEtebaseStore.getState().rejectInvitation(view)).resolves.toBe(true)
    expect(coreMock.rejectInvitation).toHaveBeenCalledTimes(1)
  })
})

describe('useEtebaseStore.deleteItemsInCollection', () => {
  beforeEach(() => {
    useEtebaseStore.setState({
      account: null,
      collections: { calendar: [], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map(),
      itemTypeMap: new Map(),
      itemCollectionMap: new Map(),
      isInitialized: false,
      syncEngine: null,
    })
  })

  it('refuses to clear a collection before that domain is fully loaded', async () => {
    const itemManager = { batch: vi.fn(async () => {}) }
    const account = {
      getCollectionManager: () => ({
        getItemManager: () => itemManager,
      }),
    }

    useEtebaseStore.setState({
      account: account as any,
      collections: { calendar: [{ uid: 'col-1' }] as any[], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map([['item-1', { uid: 'item-1', delete: vi.fn() }]]),
      itemTypeMap: new Map([['item-1', 'calendar']]),
      itemCollectionMap: new Map([['item-1', 'col-1']]),
      isInitialized: true,
      domainLoadState: { ...loadedDomainLoadState(), calendar: 'failed' },
      syncEngine: null,
    })

    const deleted = await useEtebaseStore.getState().deleteItemsInCollection('calendar', 'col-1')

    expect(deleted).toBe(0)
    expect(itemManager.batch).not.toHaveBeenCalled()
    expect(toastStoreMock.showErrorToast).toHaveBeenCalledWith(
      "This data hasn't finished loading yet. Retry sync, then try again.",
    )
  })

  it('deletes only items in the requested collection and clears local maps', async () => {
    const deleteItemOne = { uid: 'item-1', delete: vi.fn() }
    const deleteItemTwo = { uid: 'item-2', delete: vi.fn() }
    const keepItem = { uid: 'item-3', delete: vi.fn() }
    const itemManager = { batch: vi.fn(async () => {}) }
    const account = {
      getCollectionManager: () => ({
        getItemManager: () => itemManager,
      }),
    }

    useEtebaseStore.setState({
      account: account as any,
      collections: { calendar: [{ uid: 'col-1' }, { uid: 'col-2' }] as any[], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map([
        ['item-1', deleteItemOne],
        ['item-2', deleteItemTwo],
        ['item-3', keepItem],
      ]),
      itemTypeMap: new Map([
        ['item-1', 'calendar'],
        ['item-2', 'calendar'],
        ['item-3', 'calendar'],
      ]),
      itemCollectionMap: new Map([
        ['item-1', 'col-1'],
        ['item-2', 'col-1'],
        ['item-3', 'col-2'],
      ]),
      isInitialized: true,
      domainLoadState: loadedDomainLoadState(),
      syncEngine: null,
    })

    const deleted = await useEtebaseStore.getState().deleteItemsInCollection('calendar', 'col-1')
    const state = useEtebaseStore.getState()

    expect(deleted).toBe(2)
    expect(deleteItemOne.delete).toHaveBeenCalledTimes(1)
    expect(deleteItemTwo.delete).toHaveBeenCalledTimes(1)
    expect(keepItem.delete).not.toHaveBeenCalled()
    expect(itemManager.batch).toHaveBeenCalledWith([deleteItemOne, deleteItemTwo])
    expect(state.itemCache.has('item-1')).toBe(false)
    expect(state.itemCache.has('item-2')).toBe(false)
    expect(state.itemCache.get('item-3')).toBe(keepItem)
    expect(state.itemCollectionMap.get('item-3')).toBe('col-2')
  })

  it('clears local-only queued items for the requested collection', async () => {
    const account = {
      getCollectionManager: () => ({
        getItemManager: () => ({ batch: vi.fn() }),
      }),
    }

    offlineQueueMock.getAll.mockResolvedValueOnce([
      {
        id: 'queue-1',
        type: 'create',
        collectionType: 'calendar',
        collectionUid: 'col-1',
        tempId: 'temp-1',
        createdAt: 1,
        retryCount: 0,
        status: 'pending',
      },
    ])

    useEtebaseStore.setState({
      account: account as any,
      collections: { calendar: [{ uid: 'col-1' }] as any[], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map(),
      itemTypeMap: new Map(),
      itemCollectionMap: new Map(),
      isInitialized: true,
      domainLoadState: loadedDomainLoadState(),
      syncEngine: null,
    })
    useCalendarStore.setState({
      events: [{ id: 'temp-1', calendarId: 'col-1', title: 'Queued event' } as any],
      selectedEventId: 'temp-1',
    })

    const deleted = await useEtebaseStore.getState().deleteItemsInCollection('calendar', 'col-1')

    expect(deleted).toBe(1)
    expect(offlineQueueMock.remove).toHaveBeenCalledWith('queue-1', {
      accountEpoch: expect.any(Number),
      accountFingerprint: 'test-account-fingerprint',
    })
    expect(useCalendarStore.getState().events).toHaveLength(0)
    expect(useCalendarStore.getState().selectedEventId).toBeNull()
  })

  it('removes locally confirmed deletes when a later clear batch fails', async () => {
    const items = Array.from({ length: 21 }, (_, index) => ({ uid: `item-${index}`, delete: vi.fn() }))
    let batchCalls = 0
    const itemManager = {
      batch: vi.fn(async () => {
        batchCalls++
        if (batchCalls === 2) throw new Error('server error')
      }),
    }
    const account = {
      getCollectionManager: () => ({
        getItemManager: () => itemManager,
      }),
    }
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    useEtebaseStore.setState({
      account: account as any,
      collections: { calendar: [{ uid: 'col-1' }] as any[], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map(items.map((item) => [item.uid, item])),
      itemTypeMap: new Map(items.map((item) => [item.uid, 'calendar' as const])),
      itemCollectionMap: new Map(items.map((item) => [item.uid, 'col-1'])),
      isInitialized: true,
      domainLoadState: loadedDomainLoadState(),
      syncEngine: null,
    })
    useCalendarStore.setState({
      events: [
        { id: 'item-0', calendarId: 'col-1', title: 'Deleted remotely' } as any,
        { id: 'item-20', calendarId: 'col-1', title: 'Still pending' } as any,
      ],
    })

    const deleted = await useEtebaseStore.getState().deleteItemsInCollection('calendar', 'col-1')
    const state = useEtebaseStore.getState()

    expect(deleted).toBe(0)
    expect(itemManager.batch).toHaveBeenCalledTimes(2)
    expect(state.itemCache.has('item-0')).toBe(false)
    expect(state.itemCache.has('item-19')).toBe(false)
    expect(state.itemCache.has('item-20')).toBe(true)
    expect(useCalendarStore.getState().events.map((event) => event.id)).toEqual(['item-20'])
    errorSpy.mockRestore()
  })
})

describe('useEtebaseStore.refreshCollection', () => {
  beforeEach(() => {
    useEtebaseStore.setState({
      account: null,
      collections: { calendar: [], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map(),
      itemTypeMap: new Map(),
      itemCollectionMap: new Map(),
      isInitialized: false,
      syncEngine: null,
    })
  })

  it('refreshes one concrete collection without removing same-type items from others', async () => {
    const staleItem = mockItem('old-col-1', 'old calendar')
    const survivorItem = mockItem('keep-col-2', 'other calendar')
    const freshItem = mockItem('new-col-1', 'fresh calendar')
    const collections = [{ uid: 'col-1' }, { uid: 'col-2' }]
    const itemManagers = {
      'col-1': {
        list: vi.fn(async () => ({ data: [freshItem], stoken: null, done: true })),
      },
      'col-2': {
        list: vi.fn(async () => ({ data: [], stoken: null, done: true })),
      },
    }
    const account = {
      getCollectionManager: () => ({
        fetch: vi.fn(async (uid: string) => ({ uid })),
        getItemManager: (collection: { uid: keyof typeof itemManagers }) => itemManagers[collection.uid],
      }),
    }

    useEtebaseStore.setState({
      account: account as any,
      collections: { calendar: collections as any[], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map([
        ['old-col-1', staleItem],
        ['keep-col-2', survivorItem],
      ]),
      itemTypeMap: new Map([
        ['old-col-1', 'calendar'],
        ['keep-col-2', 'calendar'],
      ]),
      itemCollectionMap: new Map([
        ['old-col-1', 'col-1'],
        ['keep-col-2', 'col-2'],
      ]),
      isInitialized: true,
      domainLoadState: loadedDomainLoadState(),
      syncEngine: null,
    })

    const result = await useEtebaseStore.getState().refreshCollection('calendar', 'col-1')
    const state = useEtebaseStore.getState()

    expect(result).toEqual([{ uid: 'new-col-1', content: 'fresh calendar', collectionUid: 'col-1', revision: null }])
    expect(state.itemCache.has('old-col-1')).toBe(false)
    expect(state.itemCache.get('new-col-1')).toBe(freshItem)
    expect(state.itemCollectionMap.get('new-col-1')).toBe('col-1')
    expect(state.itemCache.get('keep-col-2')).toBe(survivorItem)
    expect(state.itemCollectionMap.get('keep-col-2')).toBe('col-2')
    expect(state.domainLoadState.calendar).toBe('loaded')
    expect(itemManagers['col-2'].list).not.toHaveBeenCalled()
  })

  it('removes a collection a refresh finds deleted on the server as a reconcile would', async () => {
    const liveItem = mockItem('live-item', 'live calendar')
    const goneItem = mockItem('gone-item', 'deleted calendar')
    const itemManagers = {
      'col-1': { list: vi.fn(async () => ({ data: [liveItem], stoken: null, done: true })) },
      'col-2': { list: vi.fn(async () => ({ data: [], stoken: null, done: true })) },
    }
    const account = {
      getCollectionManager: () => ({
        fetch: vi.fn(async (uid: string) => ({ uid, isDeleted: uid === 'col-2' })),
        getItemManager: (collection: { uid: keyof typeof itemManagers }) => itemManagers[collection.uid],
      }),
    }
    const syncEngine = { trackCollection: vi.fn(), untrackCollection: vi.fn() }
    const queued = { id: 1, type: 'create', collectionType: 'calendar', collectionUid: 'col-2', content: 'x' }
    const sealed = { id: 2, type: 'create', collectionType: 'calendar', collectionUid: 'col-2', sealed: {} }
    const sibling = { id: 3, type: 'create', collectionType: 'calendar', collectionUid: 'col-1', content: 'y' }
    offlineQueueMock.getAll.mockResolvedValue([queued, sealed, sibling] as never)
    onTestFinished(() => { offlineQueueMock.getAll.mockReset().mockResolvedValue([]) })

    useEtebaseStore.setState({
      account: account as any,
      collections: { calendar: [{ uid: 'col-1' }, { uid: 'col-2' }] as any[], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map([['gone-item', goneItem]]),
      itemTypeMap: new Map([['gone-item', 'calendar']]),
      itemCollectionMap: new Map([['gone-item', 'col-2']]),
      isInitialized: true,
      domainLoadState: loadedDomainLoadState(),
      syncEngine: syncEngine as any,
    })
    useCalendarStore.setState({ events: [{ id: 'gone-item', calendarId: 'col-2', title: 'Gone' } as any] })

    const result = await useEtebaseStore.getState().refreshCollection('calendar')
    const state = useEtebaseStore.getState()

    expect(result.map((entry) => entry.uid)).toEqual(['live-item'])
    expect(state.collections.calendar.map((collection: any) => collection.uid)).toEqual(['col-1'])
    expect(state.resolveCollectionUid('calendar', 'col-2')).toBeNull()
    expect(state.itemCache.has('gone-item')).toBe(false)
    expect(state.itemCollectionMap.has('gone-item')).toBe(false)
    expect(useCalendarStore.getState().events).toEqual([])
    expect(syncEngine.untrackCollection).toHaveBeenCalledWith('col-2')
    expect(syncEngine.untrackCollection).not.toHaveBeenCalledWith('col-1')
    expect(offlineQueueMock.remove.mock.calls.map(([id]) => id)).toEqual([1])
    expect(itemManagers['col-2'].list).not.toHaveBeenCalled()
  })

  it.each([
    { hidden: true, outcome: 'keeps' },
    { hidden: false, outcome: 'removes' },
  ])('$outcome the queued work and cached items of a deleted Android domain (hidden during the fetch: $hidden)', async ({ hidden }) => {
    androidBuild.android = true
    publishAndroidPresentation({ calendar: true, tasks: true, contacts: true })
    onTestFinished(() => {
      publishAndroidPresentation({ calendar: true, tasks: true, contacts: true })
      androidBuild.android = false
      offlineQueueMock.getAll.mockReset().mockResolvedValue([])
    })
    let resolveFetch!: (collection: { uid: string; isDeleted: boolean }) => void
    const account = {
      getCollectionManager: () => ({
        fetch: vi.fn(() => new Promise((resolve) => { resolveFetch = resolve })),
      }),
    }
    const syncEngine = { trackCollection: vi.fn(), untrackCollection: vi.fn() }
    const queued = { id: 1, type: 'create', collectionType: 'calendar', collectionUid: 'col-1', content: 'x' }
    offlineQueueMock.getAll.mockResolvedValue([queued] as never)
    const cachedItem = mockItem('cached-item', 'cached calendar')
    useEtebaseStore.setState({
      account: account as any,
      collections: { calendar: [{ uid: 'col-1' }] as any[], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map([['cached-item', cachedItem]]),
      itemTypeMap: new Map([['cached-item', 'calendar']]),
      itemCollectionMap: new Map([['cached-item', 'col-1']]),
      isInitialized: true,
      domainLoadState: loadedDomainLoadState(),
      syncEngine: syncEngine as any,
    })

    const refresh = useEtebaseStore.getState().refreshCollection('calendar')
    await vi.waitFor(() => expect(resolveFetch).toBeDefined())
    if (hidden) publishAndroidPresentation({ calendar: false, tasks: true, contacts: true })
    resolveFetch({ uid: 'col-1', isDeleted: true })
    await refresh
    const state = useEtebaseStore.getState()

    if (hidden) {
      expect(state.collections.calendar.map((collection: any) => collection.uid)).toEqual(['col-1'])
      expect(state.itemCache.get('cached-item')).toBe(cachedItem)
      expect(syncEngine.untrackCollection).not.toHaveBeenCalled()
      expect(offlineQueueMock.remove).not.toHaveBeenCalled()
    } else {
      expect(state.collections.calendar).toEqual([])
      expect(state.itemCache.has('cached-item')).toBe(false)
      expect(syncEngine.untrackCollection).toHaveBeenCalledWith('col-1')
      expect(offlineQueueMock.remove.mock.calls.map(([id]) => id)).toEqual([1])
    }
  })

  it('removes a deleted collection even when a later collection in the same refresh fails', async () => {
    const goneItem = mockItem('gone-item', 'deleted calendar')
    const siblingItem = mockItem('sibling-item', 'cached sibling')
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const account = {
      getCollectionManager: () => ({
        fetch: vi.fn(async (uid: string) => {
          if (uid === 'col-2') throw new Error('network down')
          return { uid, isDeleted: true }
        }),
      }),
    }
    const syncEngine = { trackCollection: vi.fn(), untrackCollection: vi.fn() }

    useEtebaseStore.setState({
      account: account as any,
      collections: { calendar: [{ uid: 'col-1' }, { uid: 'col-2' }] as any[], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map([['gone-item', goneItem], ['sibling-item', siblingItem]]),
      itemTypeMap: new Map([['gone-item', 'calendar'], ['sibling-item', 'calendar']]),
      itemCollectionMap: new Map([['gone-item', 'col-1'], ['sibling-item', 'col-2']]),
      isInitialized: true,
      domainLoadState: loadedDomainLoadState(),
      syncEngine: syncEngine as any,
    })

    const result = await useEtebaseStore.getState().refreshCollection('calendar')
    const state = useEtebaseStore.getState()

    expect(result).toEqual([{ uid: 'sibling-item', content: 'cached sibling', collectionUid: 'col-2', revision: null }])
    expect(state.collections.calendar.map((collection: any) => collection.uid)).toEqual(['col-2'])
    expect(state.resolveCollectionUid('calendar', 'col-1')).toBeNull()
    expect(state.itemCache.has('gone-item')).toBe(false)
    expect(state.itemCache.get('sibling-item')).toBe(siblingItem)
    expect(state.domainLoadState.calendar).toBe('failed')
    expect(syncEngine.untrackCollection).toHaveBeenCalledWith('col-1')
    expect(syncEngine.untrackCollection).not.toHaveBeenCalledWith('col-2')
    errorSpy.mockRestore()
  })

  it('preserves and returns existing items when a network refresh fails', async () => {
    const existingItem = mockItem('existing', 'existing calendar')
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const account = {
      getCollectionManager: () => ({
        fetch: vi.fn(async () => {
          throw new Error('network down')
        }),
      }),
    }

    useEtebaseStore.setState({
      account: account as any,
      collections: { calendar: [{ uid: 'col-1' }] as any[], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map([['existing', existingItem]]),
      itemTypeMap: new Map([['existing', 'calendar']]),
      itemCollectionMap: new Map([['existing', 'col-1']]),
      isInitialized: true,
      domainLoadState: loadedDomainLoadState(),
      syncEngine: null,
    })

    const result = await useEtebaseStore.getState().refreshCollection('calendar')
    const state = useEtebaseStore.getState()

    expect(result).toEqual([{ uid: 'existing', content: 'existing calendar', collectionUid: 'col-1', revision: null }])
    expect(state.itemCache.get('existing')).toBe(existingItem)
    expect(state.itemCollectionMap.get('existing')).toBe('col-1')
    expect(state.domainLoadState.calendar).toBe('failed')
    errorSpy.mockRestore()
  })

  it('still fails a calendar refresh on an item whose metadata does not decode, rather than skipping it', async () => {
    const existingItem = mockItem('existing', 'existing calendar')
    const unreadable = { ...mockItem('unreadable', 'unreadable calendar'), getMeta: vi.fn(() => { throw new Error('Decryption failed') }) }
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const account = {
      getCollectionManager: () => ({
        fetch: vi.fn(async () => ({ uid: 'col-1' })),
        getItemManager: () => ({ list: vi.fn(async () => ({ data: [unreadable], stoken: null, done: true })) }),
      }),
    }
    useEtebaseStore.setState({
      account: account as any,
      collections: { calendar: [{ uid: 'col-1' }] as any[], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map([['existing', existingItem]]),
      itemTypeMap: new Map([['existing', 'calendar']]),
      itemCollectionMap: new Map([['existing', 'col-1']]),
      isInitialized: true,
      domainLoadState: loadedDomainLoadState(),
      syncEngine: null,
    })
    const report = { unreadable: 0 }

    await useEtebaseStore.getState().refreshCollection('calendar', undefined, report)

    // Precondition: the refresh really read that item's metadata.
    expect(unreadable.getMeta).toHaveBeenCalled()
    // Its callers read a skipped item as absent, so the refresh fails as before.
    expect(useEtebaseStore.getState().domainLoadState.calendar).toBe('failed')
    expect(report.unreadable).toBe(0)
    expect(useEtebaseStore.getState().itemCache.get('existing')).toBe(existingItem)
    errorSpy.mockRestore()
  })

  it('does not mark a failed domain loaded after only one collection refresh succeeds', async () => {
    const existingItem = mockItem('existing-col-2', 'existing calendar')
    const freshItem = mockItem('fresh-col-1', 'fresh calendar')
    const collections = [{ uid: 'col-1' }, { uid: 'col-2' }]
    const itemManagers = {
      'col-1': { list: vi.fn(async () => ({ data: [freshItem], stoken: null, done: true })) },
      'col-2': { list: vi.fn(async () => ({ data: [existingItem], stoken: null, done: true })) },
    }
    const account = {
      getCollectionManager: () => ({
        fetch: vi.fn(async (uid: string) => ({ uid })),
        getItemManager: (collection: { uid: keyof typeof itemManagers }) => itemManagers[collection.uid],
      }),
    }

    useEtebaseStore.setState({
      account: account as any,
      collections: { calendar: collections as any[], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map([['existing-col-2', existingItem]]),
      itemTypeMap: new Map([['existing-col-2', 'calendar']]),
      itemCollectionMap: new Map([['existing-col-2', 'col-2']]),
      isInitialized: true,
      domainLoadState: { ...loadedDomainLoadState(), calendar: 'failed' },
      syncEngine: null,
    })

    const scoped = await useEtebaseStore.getState().refreshCollection('calendar', 'col-1')
    expect(scoped).toEqual([{ uid: 'fresh-col-1', content: 'fresh calendar', collectionUid: 'col-1', revision: null }])
    expect(useEtebaseStore.getState().domainLoadState.calendar).toBe('failed')
    expect(useEtebaseStore.getState().itemCache.get('existing-col-2')).toBe(existingItem)
    expect(itemManagers['col-2'].list).not.toHaveBeenCalled()

    await useEtebaseStore.getState().refreshCollection('calendar')
    expect(useEtebaseStore.getState().domainLoadState.calendar).toBe('loaded')
    expect(itemManagers['col-2'].list).toHaveBeenCalledTimes(1)
  })

  it('does not publish an old-account refresh after the account epoch changes', async () => {
    let releaseList!: (value: { data: any[]; stoken: null; done: true }) => void
    let markListStarted!: () => void
    const listStarted = new Promise<void>((resolve) => {
      markListStarted = resolve
    })
    const staleItem = mockItem('stale-account-item', 'old account calendar')
    const oldAccount = {
      getCollectionManager: () => ({
        fetch: vi.fn(async (uid: string) => ({ uid })),
        getItemManager: () => ({
          list: vi.fn(() => {
            markListStarted()
            return new Promise<{ data: any[]; stoken: null; done: true }>((resolve) => {
              releaseList = resolve
            })
          }),
        }),
      }),
    }
    useEtebaseStore.setState({
      account: oldAccount as any,
      collections: { calendar: [{ uid: 'old-calendar' }] as any[], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map(),
      itemTypeMap: new Map(),
      itemCollectionMap: new Map(),
      isInitialized: true,
      domainLoadState: loadedDomainLoadState(),
      syncEngine: null,
    })

    const refresh = useEtebaseStore.getState().refreshCollection('calendar', 'old-calendar')
    await listStarted

    bumpAccountEpoch()
    useEtebaseStore.setState({
      account: { id: 'new-account' } as any,
      collections: { calendar: [], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map(),
      itemTypeMap: new Map(),
      itemCollectionMap: new Map(),
      domainLoadState: loadedDomainLoadState(),
    })
    releaseList({ data: [staleItem], stoken: null, done: true })

    await expect(refresh).rejects.toBeInstanceOf(AccountBoundaryChangedError)
    expect(useEtebaseStore.getState().itemCache.size).toBe(0)
    expect(useEtebaseStore.getState().collections.calendar).toEqual([])
  })

  it('does not mark the new account failed when an old-account refresh rejects', async () => {
    let rejectList!: (error: Error) => void
    let markListStarted!: () => void
    const listStarted = new Promise<void>((resolve) => {
      markListStarted = resolve
    })
    const oldAccount = {
      getCollectionManager: () => ({
        fetch: vi.fn(async (uid: string) => ({ uid })),
        getItemManager: () => ({
          list: vi.fn(() => {
            markListStarted()
            return new Promise((_resolve, reject) => {
              rejectList = reject
            })
          }),
        }),
      }),
    }

    useEtebaseStore.setState({
      account: oldAccount as any,
      collections: { calendar: [{ uid: 'old-calendar' }] as any[], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map(),
      itemTypeMap: new Map(),
      itemCollectionMap: new Map(),
      isInitialized: true,
      domainLoadState: loadedDomainLoadState(),
      syncEngine: null,
    })

    const refresh = useEtebaseStore.getState().refreshCollection('calendar', 'old-calendar')
    await listStarted

    bumpAccountEpoch()
    useEtebaseStore.setState({
      account: { id: 'new-account' } as any,
      collections: { calendar: [], tasks: [], contacts: [], notes: [], preferences: [] },
      domainLoadState: loadedDomainLoadState(),
    })
    rejectList(new Error('old account request failed'))

    await expect(refresh).rejects.toBeInstanceOf(AccountBoundaryChangedError)
    expect(useEtebaseStore.getState().domainLoadState.calendar).toBe('loaded')
    expect(useEtebaseStore.getState().itemCache.size).toBe(0)
  })

  it('does not return old-account plaintext when cached content resolves after a boundary', async () => {
    let resolveContent!: (content: string) => void
    const getContent = vi.fn(() => new Promise<string>((resolve) => { resolveContent = resolve }))
    useEtebaseStore.setState({
      itemCache: new Map([['old-item', { getContent }]]),
      itemTypeMap: new Map([['old-item', 'calendar']]),
      itemCollectionMap: new Map([['old-item', 'old-calendar']]),
    })

    const fetch = useEtebaseStore.getState().fetchAllItems('calendar')
    await vi.waitFor(() => expect(getContent).toHaveBeenCalled())
    bumpAccountEpoch()
    useEtebaseStore.setState({ itemCache: new Map(), itemTypeMap: new Map(), itemCollectionMap: new Map() })
    resolveContent('PRIVATE_OLD_ACCOUNT_PLAINTEXT')

    await expect(fetch).rejects.toBeInstanceOf(AccountBoundaryChangedError)
    expect(useEtebaseStore.getState().itemCache.size).toBe(0)
  })
})

describe('useEtebaseStore item listing page cursor guard', () => {
  // A runaway listing on code without the guard must fail the test, not hang the worker.
  const RUNAWAY = 50

  function stuckPage(stoken: string | null) {
    let calls = 0
    return async () => {
      calls += 1
      if (calls > RUNAWAY) throw new Error('runaway listing')
      return { stoken, done: false }
    }
  }

  beforeEach(() => {
    useEtebaseStore.setState({
      account: null,
      collections: { calendar: [], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map(),
      itemTypeMap: new Map(),
      itemCollectionMap: new Map(),
      isInitialized: false,
      restoreBlocked: false,
      syncEngine: null,
    })
  })

  it.each([
    ['a repeated', 'same-stoken'],
    ['a missing', null],
  ])('fails the initial domain load on %s stoken while not done', async (_label, stoken) => {
    const { secureGet } = await import('@/app/lib/secure-storage')
    vi.mocked(secureGet).mockResolvedValue('raw-session')
    coreMock.restoreSession.mockResolvedValue({ id: 'account' })
    coreMock.getAccountFingerprint.mockReturnValue('fingerprint')
    coreMock.listCollections.mockImplementation(async (_account, type) => [mockCollection(type)])
    const page = stuckPage(stoken)
    coreMock.listItems.mockImplementation(async (_account: unknown, collection: { uid: string }) => (
      collection.uid === 'etebase.vevent' ? { items: [], ...(await page()) } : { items: [], stoken: null, done: true }
    ))
    coreMock.SyncEngine.mockImplementation(function (this: any) {
      this.trackCollection = vi.fn()
      this.onStokenAdvance = vi.fn()
      this.start = vi.fn(async () => {})
    })

    await useEtebaseStore.getState().initialize()

    const calendarCalls = coreMock.listItems.mock.calls.filter((call) => call[1].uid === 'etebase.vevent')
    expect(calendarCalls.length).toBeLessThanOrEqual(2)
    expect(useEtebaseStore.getState().domainLoadState.calendar).toBe('failed')
    expect(useEtebaseStore.getState().domainLoadState.tasks).toBe('loaded')
  })

  it.each([
    ['a repeated', 'same-stoken'],
    ['a missing', null],
  ])('fails refreshCollection on %s stoken instead of reporting a complete listing', async (_label, stoken) => {
    const page = stuckPage(stoken)
    const list = vi.fn(async () => ({ data: [mockItem('item-1', 'first page')], ...(await page()) }))
    const account = {
      getCollectionManager: () => ({
        fetch: vi.fn(async (uid: string) => ({ uid })),
        getItemManager: () => ({ list }),
      }),
    }
    useEtebaseStore.setState({
      account: account as any,
      collections: { calendar: [{ uid: 'col-1' }] as any[], tasks: [], contacts: [], notes: [], preferences: [] },
      isInitialized: true,
      domainLoadState: loadedDomainLoadState(),
    })

    await useEtebaseStore.getState().refreshCollection('calendar', 'col-1')

    expect(list.mock.calls.length).toBeLessThanOrEqual(2)
    expect(useEtebaseStore.getState().domainLoadState.calendar).toBe('failed')
  })

  it('caps the number of pages even when every stoken is new', async () => {
    const { nextItemPageStoken } = await import('../use-etebase-store')
    const next = nextItemPageStoken(3)
    expect(next({ stoken: 'a', done: false })).toBe('a')
    expect(next({ stoken: 'b', done: false })).toBe('b')
    expect(() => next({ stoken: 'c', done: false })).toThrow(/more than 3 pages/)
  })
})

describe('useEtebaseStore.reconcileCollections', () => {
  beforeEach(() => {
    offlineQueueMock.getAll.mockReset().mockResolvedValue([])
    offlineQueueMock.remove.mockClear()
    useCalendarStore.setState({
      events: [],
      selectedEventId: null,
      syncStatus: 'synced',
      currentView: 'week',
      currentDate: new Date('2026-01-01T00:00:00Z'),
    })
    useCalendarListStore.setState({
      calendars: [{ id: 'deleted-cal', name: 'Deleted', color: '#ef4444', visible: true }],
      defaultCalendarId: 'deleted-cal',
    })
    useTaskListStore.setState({
      lists: [{ id: 'tasks-1', name: 'Tasks', color: '#3b82f6', visible: true }],
      activeListId: 'tasks-1',
    })
    useContactListStore.setState({
      lists: [{ id: 'contacts-1', name: 'Contacts', color: '#8b5cf6', visible: true }],
      activeListId: 'contacts-1',
    })
    useNotebookStore.setState({
      lists: [{ id: 'notes-1', name: 'Personal Notes', color: '#f59e0b', visible: true }],
      activeListId: 'notes-1',
    })
    useEtebaseStore.setState({
      account: null,
      collections: { calendar: [], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map(),
      itemTypeMap: new Map(),
      itemCollectionMap: new Map(),
      isInitialized: false,
      syncEngine: null,
    })
  })

  it('removes a remotely deleted calendar and does not rehydrate its events', async () => {
    const account = { id: 'account' }
    const deletedCalendar = mockCollection('deleted-cal', { name: 'Deleted', color: '#ef4444' })
    const replacementCalendar = mockCollection('new-default-cal', { name: 'Personal Calendar', color: '#10b981' })
    const taskCollection = mockCollection('tasks-1', { name: 'Tasks', color: '#3b82f6' })
    const contactCollection = mockCollection('contacts-1', { name: 'Contacts', color: '#8b5cf6' })
    const noteCollection = mockCollection('notes-1', { name: 'Personal Notes', color: '#f59e0b' })
    const syncEngine = {
      pause: vi.fn(),
      resume: vi.fn(),
      trackCollection: vi.fn(),
      untrackCollection: vi.fn(),
      setStoken: vi.fn(),
    }
    coreMock.listCollections.mockImplementation(async (_account: unknown, collectionType: string) => {
      if (collectionType === 'etebase.vevent') return []
      if (collectionType === 'etebase.vtodo') return [taskCollection]
      if (collectionType === 'etebase.vcard') return [contactCollection]
      if (collectionType === 'etebase.md.note') return [noteCollection]
      return []
    })
    coreMock.createCollection.mockResolvedValue(replacementCalendar)

    useEtebaseStore.setState({
      account: account as any,
      collections: { calendar: [deletedCalendar] as any[], tasks: [taskCollection] as any[], contacts: [contactCollection] as any[], notes: [noteCollection] as any[], preferences: [] },
      itemCache: new Map([['event-1', mockItem('event-1', 'deleted event')]]),
      itemTypeMap: new Map([['event-1', 'calendar']]),
      itemCollectionMap: new Map([['event-1', 'deleted-cal']]),
      isInitialized: true,
      syncEngine: syncEngine as any,
    })
    useCalendarStore.setState({
      events: [{ id: 'event-1', calendarId: 'deleted-cal', title: 'Deleted event' } as any],
      selectedEventId: 'event-1',
    })

    await useEtebaseStore.getState().reconcileCollections()
    const state = useEtebaseStore.getState()

    expect(coreMock.createCollection).toHaveBeenCalledWith(account, 'etebase.vevent', expect.objectContaining({ name: 'Personal Calendar' }))
    expect(state.collections.calendar.map((collection) => collection.uid)).toEqual(['new-default-cal'])
    expect(state.itemCache.has('event-1')).toBe(false)
    expect(state.itemTypeMap.has('event-1')).toBe(false)
    expect(state.itemCollectionMap.has('event-1')).toBe(false)
    expect(useCalendarStore.getState().events).toEqual([])
    expect(useCalendarStore.getState().selectedEventId).toBeNull()
    expect(useCalendarListStore.getState().calendars.map((calendar) => calendar.id)).toEqual(['new-default-cal'])
    expect(syncEngine.pause).toHaveBeenCalledTimes(1)
    expect(syncEngine.resume).toHaveBeenCalledTimes(1)
    expect(syncEngine.untrackCollection).toHaveBeenCalledWith('deleted-cal')
    expect(syncEngine.trackCollection).toHaveBeenCalledWith('etebase.vevent', 'new-default-cal')
  })

  it('does not continue queued cleanup after the account changes', async () => {
    let releaseQueue!: (entries: any[]) => void
    offlineQueueMock.getAll.mockImplementationOnce(() => new Promise((resolve) => { releaseQueue = resolve }))
    const oldCalendar = mockCollection('old-cal')
    const newCalendar = mockCollection('replacement-cal')
    const tasks = mockCollection('tasks-1')
    const contacts = mockCollection('contacts-1')
    const notes = mockCollection('notes-1')
    coreMock.listCollections.mockImplementation(async (_account: unknown, collectionType: string) => {
      if (collectionType === 'etebase.vevent') return [newCalendar]
      if (collectionType === 'etebase.vtodo') return [tasks]
      if (collectionType === 'etebase.vcard') return [contacts]
      if (collectionType === 'etebase.md.note') return [notes]
      return []
    })
    const oldSyncEngine = { pause: vi.fn(), resume: vi.fn(), untrackCollection: vi.fn(), trackCollection: vi.fn() }
    useEtebaseStore.setState({
      account: { id: 'old' } as any,
      collections: { calendar: [oldCalendar] as any[], tasks: [tasks] as any[], contacts: [contacts] as any[], notes: [notes] as any[], preferences: [] },
      itemCache: new Map(),
      itemTypeMap: new Map(),
      itemCollectionMap: new Map(),
      syncEngine: oldSyncEngine as any,
    })

    const reconcile = useEtebaseStore.getState().reconcileCollections()
    await vi.waitFor(() => expect(offlineQueueMock.getAll).toHaveBeenCalled())
    bumpAccountEpoch()
    useEtebaseStore.setState({
      account: { id: 'new' } as any,
      collections: { calendar: [], tasks: [], contacts: [], notes: [], preferences: [] },
    })
    releaseQueue([{ id: 'old-queued', type: 'create', collectionType: 'calendar', collectionUid: 'old-cal' }])

    await expect(reconcile).resolves.toBeUndefined()
    expect(offlineQueueMock.remove).not.toHaveBeenCalled()
    expect(oldSyncEngine.resume).not.toHaveBeenCalled()
    expect(useEtebaseStore.getState().collections.calendar).toEqual([])
  })
})

describe('useEtebaseStore.updateCollectionMeta', () => {
  beforeEach(() => {
    useCalendarListStore.setState({
      calendars: [{ id: 'cal-1', name: 'Work', color: '#111111', visible: false }],
      defaultCalendarId: 'cal-1',
    })
    useTaskListStore.setState({
      lists: [{ id: 'tasks-1', name: 'Work Tasks', color: '#222222', visible: false }],
      activeListId: 'tasks-1',
    })
    useContactListStore.setState({
      lists: [{ id: 'contacts-1', name: 'Work Contacts', color: '#333333', visible: false }],
      activeListId: 'contacts-1',
    })
    useNotebookStore.setState({
      lists: [{ id: 'notes-1', name: 'Work Notes', color: '#444444', visible: false }],
      activeListId: 'notes-1',
    })
    useEtebaseStore.setState({
      account: null,
      collections: { calendar: [], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map(),
      itemTypeMap: new Map(),
      itemCollectionMap: new Map(),
      isInitialized: false,
      syncEngine: null,
    })
  })

  it('persists calendar color through collection metadata while preserving existing metadata', async () => {
    const account = { id: 'account' }
    const collection = mockCollection('cal-1', {
      name: 'Work',
      description: 'Keep this',
      color: '#111111',
    })
    const updatedCollection = mockCollection('cal-1', {
      name: 'Work',
      description: 'Keep this',
      color: '#ff0000',
    })
    coreMock.updateCollectionMeta.mockResolvedValue(updatedCollection)
    useEtebaseStore.setState({
      account: account as any,
      collections: { calendar: [collection] as any[], tasks: [], contacts: [], notes: [], preferences: [] },
      isInitialized: true,
    })

    const result = await useEtebaseStore.getState().updateCollectionMeta('calendar', 'cal-1', { color: '#ff0000' })

    expect(result).toBe(true)
    expect(coreMock.updateCollectionMeta).toHaveBeenCalledWith(account, collection, {
      name: 'Work',
      description: 'Keep this',
      color: '#ff0000',
      mtime: expect.any(Number),
    })
    expect(useEtebaseStore.getState().collections.calendar[0]).toBe(updatedCollection)
    expect(useCalendarListStore.getState().calendars[0]).toMatchObject({
      id: 'cal-1',
      name: 'Work',
      color: '#ff0000',
      visible: false,
    })
  })

  it('persists task-list color through collection metadata while preserving existing metadata', async () => {
    const account = { id: 'account' }
    const collection = mockCollection('tasks-1', {
      name: 'Work Tasks',
      description: 'Keep this',
      color: '#222222',
    })
    const updatedCollection = mockCollection('tasks-1', {
      name: 'Work Tasks',
      description: 'Keep this',
      color: '#ff0000',
    })
    coreMock.updateCollectionMeta.mockResolvedValue(updatedCollection)
    useEtebaseStore.setState({
      account: account as any,
      collections: { calendar: [], tasks: [collection] as any[], contacts: [], notes: [], preferences: [] },
      isInitialized: true,
    })

    const result = await useEtebaseStore.getState().updateCollectionMeta('tasks', 'tasks-1', { color: '#ff0000' })

    expect(result).toBe(true)
    expect(coreMock.updateCollectionMeta).toHaveBeenCalledWith(account, collection, {
      name: 'Work Tasks',
      description: 'Keep this',
      color: '#ff0000',
      mtime: expect.any(Number),
    })
    expect(useEtebaseStore.getState().collections.tasks[0]).toBe(updatedCollection)
    expect(useTaskListStore.getState().lists[0]).toMatchObject({
      id: 'tasks-1',
      name: 'Work Tasks',
      color: '#ff0000',
      visible: false,
    })
  })

  it('carries each shared calendar and task list access level into the list stores', async () => {
    const account = { id: 'account' }
    const readOnlyCalendar = { ...mockCollection('cal-1', { name: 'Work', color: '#111111' }), accessLevel: 0 }
    const updatedCalendar = { ...mockCollection('cal-1', { name: 'Work', color: '#ff0000' }), accessLevel: 0 }
    const readWriteTasks = { ...mockCollection('tasks-1', { name: 'Work Tasks', color: '#222222' }), accessLevel: 2 }
    coreMock.updateCollectionMeta.mockResolvedValue(updatedCalendar)
    useEtebaseStore.setState({
      account: account as any,
      collections: { calendar: [readOnlyCalendar] as any[], tasks: [readWriteTasks] as any[], contacts: [], notes: [], preferences: [] },
      isInitialized: true,
    })

    await expect(useEtebaseStore.getState().updateCollectionMeta('calendar', 'cal-1', { color: '#ff0000' })).resolves.toBe(true)

    expect(useCalendarListStore.getState().calendars).toEqual([expect.objectContaining({ id: 'cal-1', accessLevel: 0 })])
    expect(useTaskListStore.getState().lists).toEqual([expect.objectContaining({ id: 'tasks-1', accessLevel: 2 })])
  })

  it('persists contact-list color through collection metadata while preserving existing metadata', async () => {
    const account = { id: 'account' }
    const collection = mockCollection('contacts-1', {
      name: 'Work Contacts',
      description: 'Keep this',
      color: '#333333',
    })
    const updatedCollection = mockCollection('contacts-1', {
      name: 'Work Contacts',
      description: 'Keep this',
      color: '#ff0000',
    })
    coreMock.updateCollectionMeta.mockResolvedValue(updatedCollection)
    useEtebaseStore.setState({
      account: account as any,
      collections: { calendar: [], tasks: [], contacts: [collection] as any[], notes: [], preferences: [] },
      isInitialized: true,
    })

    const result = await useEtebaseStore.getState().updateCollectionMeta('contacts', 'contacts-1', { color: '#ff0000' })

    expect(result).toBe(true)
    expect(coreMock.updateCollectionMeta).toHaveBeenCalledWith(account, collection, {
      name: 'Work Contacts',
      description: 'Keep this',
      color: '#ff0000',
      mtime: expect.any(Number),
    })
    expect(useEtebaseStore.getState().collections.contacts[0]).toBe(updatedCollection)
    expect(useContactListStore.getState().lists[0]).toMatchObject({
      id: 'contacts-1',
      name: 'Work Contacts',
      color: '#ff0000',
      visible: false,
    })
  })

  it.each([
    ['calendar', 'cal-1', 'calendar', 'calendar'] as const,
    ['tasks', 'tasks-1', 'task list', 'tasks'] as const,
    ['contacts', 'contacts-1', 'address book', 'contacts'] as const,
  ])('returns false and preserves local state when %s collection metadata update fails', async (type, collectionUid, label, collectionKey) => {
    const account = { id: 'account' }
    const collection = mockCollection(collectionUid, {
      name: 'Original',
      description: 'Keep this',
      color: '#111111',
    })
    coreMock.updateCollectionMeta.mockRejectedValue(new Error('upload failed'))
    useEtebaseStore.setState({
      account: account as any,
      collections: {
        calendar: type === 'calendar' ? [collection] as any[] : [],
        tasks: type === 'tasks' ? [collection] as any[] : [],
        contacts: type === 'contacts' ? [collection] as any[] : [],
        preferences: [],
      },
      isInitialized: true,
    })

    const result = await useEtebaseStore.getState().updateCollectionMeta(type, collectionUid, { color: '#ff0000' })

    expect(result).toBe(false)
    expect(useEtebaseStore.getState().collections[collectionKey][0]).toBe(collection)
    expect(toastStoreMock.showErrorToast).toHaveBeenCalledWith(`Failed to update ${label}. Please try again.`)
  })

  it('persists notebook renames through collection metadata and refreshes the notebook store', async () => {
    const account = { id: 'account' }
    const collection = mockCollection('notes-1', { name: 'Work Notes', color: '#444444' })
    const updatedCollection = mockCollection('notes-1', { name: 'Journal', color: '#444444' })
    coreMock.updateCollectionMeta.mockResolvedValue(updatedCollection)
    useEtebaseStore.setState({
      account: account as any,
      collections: { calendar: [], tasks: [], contacts: [], notes: [collection] as any[], preferences: [] },
      isInitialized: true,
    })

    const result = await useEtebaseStore.getState().updateCollectionMeta('notes', 'notes-1', { name: 'Journal' })

    expect(result).toBe(true)
    expect(coreMock.updateCollectionMeta).toHaveBeenCalledWith(account, collection, {
      name: 'Journal',
      color: '#444444',
      mtime: expect.any(Number),
    })
    expect(useEtebaseStore.getState().collections.notes[0]).toBe(updatedCollection)
    expect(useNotebookStore.getState().lists[0]).toMatchObject({
      id: 'notes-1',
      name: 'Journal',
      color: '#444444',
      visible: false,
    })
  })
})
