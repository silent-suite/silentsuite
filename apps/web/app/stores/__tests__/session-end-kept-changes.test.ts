// @vitest-environment node
// Session ends without Log out keep the account's pending changes sealed with
// its own Etebase key (#1267). Real auth store, Etebase store teardown, note
// store, offline queue, data cache, secure storage and kept-changes store on
// fake-indexeddb, with the real Etebase SDK and a saved synthetic account.
// Billing and the sync server's logout route are stubbed; every other request
// the SDK could make is recorded. All data is synthetic.
import { readFileSync } from 'node:fs'
import type * as Etebase from 'etebase'
import { resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Node's realm for bytes, encoders and crypto, as the pinned SDK and libsodium
 * require; a real jsdom supplies only the DOM names Node lacks (storage, cookies).
 * The SDK picks its transport when it loads, so a recording XMLHttpRequest goes
 * in before anything is imported: every request the SDK could make is seen.
 */
const harness = vi.hoisted(() => {
  const nodeProcess = (globalThis as any).process
  const { createRequire } = nodeProcess.getBuiltinModule('node:module')
  const path = nodeProcess.getBuiltinModule('node:path')
  const requireWeb = createRequire(path.resolve(__dirname, '../../../package.json'))
  requireWeb('fake-indexeddb/auto')
  const { JSDOM } = requireWeb('jsdom')
  const jsdom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
  const window = jsdom.window
  const replaced: [string, PropertyDescriptor | undefined][] = []
  const install = (name: string, value: unknown) => {
    replaced.push([name, Object.getOwnPropertyDescriptor(globalThis, name)])
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  }
  install('window', window)
  for (const name of Object.getOwnPropertyNames(window)) {
    // DOM names only: never anything Node already provides.
    if (name in globalThis) continue
    const value = window[name]
    install(name, typeof value === 'function' && !/^[A-Z]/.test(name) ? value.bind(window) : value)
  }
  const requests: string[] = []
  class RecordingXMLHttpRequest {
    open(method: string, url: string) { requests.push(`${method} ${url}`) }
    setRequestHeader() {}
    send() { requests.push('send') }
  }
  install('XMLHttpRequest', RecordingXMLHttpRequest)
  return {
    requests,
    restore() {
      for (const [name, descriptor] of replaced.reverse()) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else delete (globalThis as any)[name]
      }
      window.close()
    },
  }
})
const requests = harness.requests
/** Held note record puts into the offline queue; while set, IndexedDB refuses them, as a full disk does. */
const idbFaults = vi.hoisted(() => ({ failHeldNotePuts: false, heldNotePuts: 0, failKeptPuts: false }))
const buildMode = vi.hoisted(() => ({ selfHosted: false, android: false }))
const hooks = vi.hoisted(() => ({
  failSecureClear: false,
  failSecureRead: false,
  failKeptDelete: false,
  failKeep: false,
  // While set, the local data cache's owner cannot be read.
  failMetaRead: false,
  // While set, the stored session cannot be read: it reads as none, and the store's own check throws.
  failStoredSessionRead: false,
  // While set, the next hold of page-only note text waits for it; holdWaiting and holdReturned say where it is.
  holdGate: null as Promise<void> | null,
  // While set, the next stored-only read of the session comes back empty, as one that failed once.
  failNextStoredSessionRead: false,
  holdWaiting: false,
  holdReturned: false,
  // While set, a keep waits for it: the session end is under way.
  keepGate: null as Promise<void> | null,
  // While set, the time each storage step of a keep may take.
  storageStepMs: null as number | null,
  // While set, runs as a keep ends, before the session end goes on.
  afterKeep: null as null | (() => void),
}))

vi.mock('@/app/lib/self-hosted', async importOriginal => {
  const real = await importOriginal<typeof import('@/app/lib/self-hosted')>()
  return { ...real, get isSelfHosted() { return buildMode.selfHosted } }
})
vi.mock('@/app/lib/android-bundle', async importOriginal => {
  const real = await importOriginal<typeof import('@/app/lib/android-bundle')>()
  return { ...real, get isAndroidBundle() { return buildMode.android } }
})
vi.mock('@/app/stores/use-toast-store', () => ({ showErrorToast: vi.fn() }))
vi.mock('@/app/lib/secure-storage', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/app/lib/secure-storage')>()
  return {
    ...real,
    secureClear: async (...args: Parameters<typeof real.secureClear>) => {
      if (hooks.failSecureClear) throw new Error('synthetic storage failure')
      return real.secureClear(...args)
    },
    // A read that fails comes back empty, as secure storage reports one.
    secureGet: async (...args: Parameters<typeof real.secureGet>) => {
      if (hooks.failNextStoredSessionRead && args[1]?.storedOnly) {
        hooks.failNextStoredSessionRead = false
        return null
      }
      return hooks.failSecureRead || (hooks.failStoredSessionRead && args[1]?.storedOnly) ? null : real.secureGet(...args)
    },
    isStoredSessionRemoved: async (...args: Parameters<typeof real.isStoredSessionRemoved>) => {
      if (hooks.failStoredSessionRead) throw new Error('synthetic storage failure')
      return real.isStoredSessionRemoved(...args)
    },
  }
})
// The time each session end waits for a replay in another tab to let go of the queue.
const queueWaits = vi.hoisted(() => [] as number[])
vi.mock('@/app/lib/offline-queue', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/app/lib/offline-queue')>()
  return {
    ...real,
    holdQueueForSessionEnd: (...args: Parameters<typeof real.holdQueueForSessionEnd>) => {
      queueWaits.push(args[1])
      return real.holdQueueForSessionEnd(...args)
    },
  }
})
vi.mock('@/app/lib/data-cache', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/app/lib/data-cache')>()
  return {
    ...real,
    readMeta: async () => {
      if (hooks.failMetaRead) throw new Error('synthetic storage failure')
      return real.readMeta()
    },
  }
})
vi.mock('@/app/stores/use-note-store', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/app/stores/use-note-store')>()
  return {
    ...real,
    holdNoteTextOnlyInPage: async (...args: Parameters<typeof real.holdNoteTextOnlyInPage>) => {
      const gate = hooks.holdGate
      if (!gate) return real.holdNoteTextOnlyInPage(...args)
      hooks.holdGate = null
      hooks.holdWaiting = true
      await gate
      try {
        return await real.holdNoteTextOnlyInPage(...args)
      } finally {
        hooks.holdReturned = true
      }
    },
  }
})
vi.mock('@/app/lib/kept-changes', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/app/lib/kept-changes')>()
  return {
    ...real,
    deleteKeptChanges: async (...args: Parameters<typeof real.deleteKeptChanges>) => {
      if (hooks.failKeptDelete) throw new Error('synthetic storage failure')
      return real.deleteKeptChanges(...args)
    },
    keepChanges: async (...args: Parameters<typeof real.keepChanges>) => {
      await hooks.keepGate
      if (hooks.failKeep) throw new Error('synthetic storage failure')
      const kept = await real.keepChanges(hooks.storageStepMs === null ? args[0] : { ...args[0], storageStepMs: hooks.storageStepMs })
      hooks.afterKeep?.()
      return kept
    },
  }
})
const etebaseLogIn = vi.hoisted(() => vi.fn())
vi.mock('@/app/lib/etebase-auth', async importOriginal => ({
  ...await importOriginal<typeof import('@/app/lib/etebase-auth')>(),
  etebaseLogIn,
  issueBillingLinkProof: vi.fn().mockResolvedValue('synthetic-proof'),
}))

const fetchMock = vi.fn()
const syncLogoutMock = vi.fn()
const realFetch = globalThis.fetch
vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input)
  if (url.endsWith('/api/v1/authentication/logout/')) return syncLogoutMock(input, init)
  if (url.includes('/auth/') || url.endsWith('/subscription')) return fetchMock(input, init)
  requests.push(`fetch ${url}`)
  return realFetch(input, init)
})
vi.stubGlobal('BroadcastChannel', undefined)
{
  const proto = (globalThis as any).IDBObjectStore.prototype
  const realPut = proto.put
  proto.put = function (this: IDBObjectStore, value: any, ...rest: unknown[]) {
    if (this.name === 'mutations' && value?.type === 'sealed-update' && value?.collectionType === 'notes' && value?.held) {
      idbFaults.heldNotePuts += 1
      if (idbFaults.failHeldNotePuts) throw new DOMException('synthetic: storage is full', 'QuotaExceededError')
    }
    // A write that throws inside the account guard aborts its transaction with no error.
    if (this.name === 'changes' && this.transaction.db.name === 'silentsuite-kept-changes' && idbFaults.failKeptPuts) {
      throw new DOMException('synthetic: the write was refused', 'DataCloneError')
    }
    return realPut.call(this, value, ...rest)
  }
}

import { endSessionOnSyncRefusal } from '@/app/lib/sync-session-refusal'
import { CHANGES_NOT_KEPT_MESSAGE, endSessionAfterSyncRefusal, NOTE_TEXT_NOT_STORED_MESSAGE, refusedSessionWasReplaced, SERVER_SESSION_DELETE_WAIT_MS, useAuthStore } from '../use-auth-store'
import { showErrorToast } from '@/app/stores/use-toast-store'
import { openHeldNoteRecords, useEtebaseStore } from '../use-etebase-store'
import { beginClosingNoteSave, endClosingNoteSave, getHeldNoteDraft, holdNoteDraft, holdNoteTextOnlyInPage, isNoteSaveClosing, registerNoteEditor, resetNoteLifecycle, useNoteStore } from '../use-note-store'
import { bumpAccountEpoch, getAccountEpoch, isCurrentAccountEpoch, releaseLogoutGeneration } from '@/app/lib/account-epoch'
import { secureClear, secureGet, secureSet } from '@/app/lib/secure-storage'
import { clearAll as clearQueue, enqueue, getAll, holdQueueForSessionEnd, holdReplayLock, putKeptEntries, reopenAfterSessionEnd, _resetForTests as resetQueue } from '@/app/lib/offline-queue'
import { clearAll as clearCache, ensureEncryptedEnvelope, ensureFingerprint, getMeta, openQueuePayload, sealedPayloadDigest, sealQueuePayload } from '@/app/lib/data-cache'
import { deleteKeptChanges, keepChanges, readKeptChangesSummary, reportNotKept, restoreKeptChanges, useKeptChangesStore, type KeepingAccount } from '@/app/lib/kept-changes'
import { captureSignOutAccount, countLocalOnlyChanges } from '@/app/lib/local-only-changes'
import { installLocks } from '@/app/lib/__tests__/web-locks-test-utils'

const fixture = JSON.parse(readFileSync(resolve(__dirname, '../../../../../packages/core/fixtures/note-contact-link-root-v1.json'), 'utf8'))
const userA = { id: 'synthetic-user-A', email: 'a@synthetic.invalid', planId: 'pro', isAdmin: false, onboardedAt: null }

let account: KeepingAccount
let fingerprint: string
const saved: string = fixture.savedSyntheticAccount

beforeAll(async () => {
  const core = await import('@silentsuite/core')
  account = await core.restoreSession('', saved) as unknown as KeepingAccount
  fingerprint = core.getAccountFingerprint(account as never)
})

afterAll(() => {
  vi.unstubAllGlobals()
  harness.restore()
})

// Web Locks, as every browser this app supports has them: without them nothing kept returns.
let uninstallLocks: () => void
afterEach(async () => {
  // Every session end lets go of the queue once it ends, whichever way it ended (#1267).
  const lock = await holdReplayLock('exclusive', 3000)
  lock?.()
  uninstallLocks()
  expect(lock).not.toBeNull()
})

beforeEach(async () => {
  uninstallLocks = installLocks()
  // Each test is a new page: refusals marked for an earlier account boundary do not carry over.
  bumpAccountEpoch()
  buildMode.selfHosted = false
  buildMode.android = false
  hooks.failSecureClear = false
  hooks.failSecureRead = false
  hooks.failKeptDelete = false
  hooks.failKeep = false
  hooks.failMetaRead = false
  hooks.failStoredSessionRead = false
  hooks.holdGate = null
  hooks.holdWaiting = false
  hooks.failNextStoredSessionRead = false
  hooks.holdReturned = false
  hooks.keepGate = null
  hooks.afterKeep = null
  queueWaits.length = 0
  hooks.storageStepMs = null
  idbFaults.failHeldNotePuts = false
  idbFaults.failKeptPuts = false
  idbFaults.heldNotePuts = 0
  reportNotKept(null)
  vi.mocked(showErrorToast).mockClear()
  releaseLogoutGeneration()
  document.cookie = 'is_admin=; path=/; max-age=0'
  fetchMock.mockReset().mockResolvedValue(new Response(null, { status: 204 }))
  syncLogoutMock.mockReset().mockResolvedValue(new Response(null, { status: 204 }))
  etebaseLogIn.mockReset()
  resetNoteLifecycle()
  localStorage.clear()
  sessionStorage.clear()
  await resetQueue()
  await clearQueue()
  await clearCache()
  await secureClear()
  await deleteKeptChanges()
  useEtebaseStore.setState({ syncEngine: null, account: null, accountFingerprint: null })
  useNoteStore.setState({ notes: [] })
  useAuthStore.setState({ user: null, isAuthenticated: false, isLoading: false, error: null, pendingSignup: null, subscriptionStatus: null, ...{ hostedAccess: null } } as Partial<ReturnType<typeof useAuthStore.getState>>)
  requests.length = 0
})

/** Signed in as the synthetic account, with one pending change only on this device. */
async function signInWithPendingChange() {
  await secureSet('etebase_session', saved, { persist: true, owner: userA.id })
  useAuthStore.setState({ user: userA, isAuthenticated: true })
  useEtebaseStore.setState({ account: account as never, accountFingerprint: fingerprint })
  await ensureFingerprint(fingerprint, getAccountEpoch())
  expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
  await enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-1' }, { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
  expect((await getAll()).filter(record => record.accountFingerprint === fingerprint)).toHaveLength(1)
}

/** The test account's session with the given token, as a sign-in would make it. */
async function sessionWithToken(token: string) {
  const core = await import('@silentsuite/core')
  const session = await core.restoreSession('', saved)
  session.authToken = token
  return session
}

/** A change another account kept on this device earlier. */
async function keepAnotherAccountsChange() {
  const other = 'another synthetic account'
  await putKeptEntries([{ id: 'other-1', type: 'delete', collectionType: 'tasks', itemUid: 'x', createdAt: 1, retryCount: 0, status: 'pending', accountFingerprint: other }],
    { accountEpoch: getAccountEpoch(), accountFingerprint: other })
  await keepChanges({ account, accountFingerprint: other, current: () => true })
  expect((await readKeptChangesSummary(other))?.count).toBe(1)
  return other
}

const TYPED = 'typed only in this page'

/** An open editor whose typing is in no record yet. */
async function openEditorWithPageOnlyText() {
  useNoteStore.setState({ notes: [{ id: 'note-1', notebookId: 'notebook-1', title: 'Synthetic', content: 'saved text', created_at: new Date(0), updated_at: new Date(0), revision: 'rev-1' } as never] })
  const base = { title: 'Synthetic', content: 'saved text', revision: 'rev-1' }
  registerNoteEditor('note-1', {
    periodGen: () => 0,
    isClean: () => false,
    chainIdle: () => true,
    base: () => base,
    flushAndWait: async () => {},
    draft: () => ({ title: 'Synthetic', content: TYPED }),
  })
  expect((await getAll()).filter(record => record.collectionType === 'notes')).toEqual([])
}

/** The same account signs in again: the note texts its kept changes give back. */
async function signInAgainAndReopenNoteText() {
  useEtebaseStore.setState({ account: account as never, accountFingerprint: fingerprint })
  await ensureFingerprint(fingerprint, getAccountEpoch())
  expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
  await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() })
  const reopened = await openHeldNoteRecords()
  return reopened === 'not-ready' ? reopened : reopened.map(entry => entry.draft.content)
}

/**
 * Holds a write on the kept-changes store open, as storage that does not answer: every other
 * write there waits. Resolves to its release.
 */
async function holdKeptChangesStore(): Promise<() => Promise<void>> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('silentsuite-kept-changes', 1)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  let holding = true
  const tx = db.transaction('changes', 'readwrite')
  const done = new Promise<void>((resolve) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => resolve()
  })
  const again = () => {
    if (holding) tx.objectStore('changes').get('synthetic-none').onsuccess = again
  }
  again()
  return async () => {
    holding = false
    await done
    db.close()
  }
}

function unauthorized(): Error {
  return Object.assign(new Error('synthetic refusal'), { name: 'UnauthorizedError' })
}

/** Billing's routes called so far, as method and path. */
function billingCalls(): string[] {
  return fetchMock.mock.calls.map(([input, init]) => `${init?.method ?? 'GET'} ${new URL(String(input instanceof Request ? input.url : input)).pathname}`)
}

describe('session end without Log out (#1267)', () => {
  it('control: the recorder sees a request the SDK makes', async () => {
    const manager = (account as unknown as { getCollectionManager(): { list(type: string): Promise<unknown> } }).getCollectionManager()
    void manager.list('silentsuite.kept-change.v1').catch(() => undefined)
    await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0))
  })

  it('a refused Billing session keeps the pending change sealed, with no request, then clears the rest', async () => {
    await signInWithPendingChange()
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(useAuthStore.getState().user).toBeNull()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(await getAll()).toEqual([])
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
    // Sealing went to no server: only Billing's own routes were called.
    expect(requests).toEqual([])
    expect(billingCalls()).toEqual(['POST /auth/refresh', 'DELETE /auth/session'])
    // It must end, so it waits up to a minute for a replay in another tab before it gives up keeping.
    expect(queueWaits).toEqual([60_000])
  })

  it('keeps each change with the revision of its item the server last confirmed, which a return checks against the server', async () => {
    await signInWithPendingChange()
    // An item of the real SDK, as read from the server, then edited in this page: the edit, refused,
    // gave it a revision of its own, which the server never had.
    const collections = (account as unknown as Etebase.Account).getCollectionManager()
    const collection = await collections.create('etebase.vtodo', { name: 'Synthetic' }, '')
    const item = await collections.getItemManager(collection).create({ name: 'Synthetic' }, 'saved text')
    ;(item as unknown as { encryptedItem: { __markSaved(): void } }).encryptedItem.__markSaved()
    const onServer = item.etag
    await item.setContent('edited offline')
    expect(item.etag).not.toBe(onServer)
    useEtebaseStore.setState({ itemCache: new Map([['task-1', item]]) as never })
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)

    await ensureFingerprint(fingerprint, getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    const input = { account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() }
    const asked: string[] = []
    const changed = await restoreKeptChanges({ ...input, itemRevision: async (record) => {
      asked.push(record.itemUid!)
      return 'rev-later'
    } })
    expect([asked, changed.restored, changed.changedIds.length]).toEqual([['task-1'], 0, 1])
    // Still kept: a start that finds the server's revision it was kept with sends it.
    expect((await restoreKeptChanges({ ...input, itemRevision: async () => onServer })).restored).toBe(1)
  })

  it('keeps no revision another account\'s items had in this page', async () => {
    await signInWithPendingChange()
    // This tab's store went to another account; the session end keeps with the stored session.
    useEtebaseStore.setState({ account: null, accountFingerprint: 'another synthetic account', itemCache: new Map([['task-1', { uid: 'task-1', etag: 'rev-other', encryptedItem: { lastEtag: 'rev-other' } }]]) as never })
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)

    await ensureFingerprint(fingerprint, getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    const itemRevision = vi.fn(async () => 'rev-other')
    expect((await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch(), itemRevision })).restored).toBe(1)
    expect(itemRevision).not.toHaveBeenCalled()
  })

  it('keeps note text that was only in the page', async () => {
    await signInWithPendingChange()
    useNoteStore.setState({ notes: [{ id: 'note-1', notebookId: 'notebook-1', title: 'Synthetic', content: 'saved text', created_at: new Date(0), updated_at: new Date(0), revision: 'rev-1' } as never] })
    const base = { title: 'Synthetic', content: 'saved text', revision: 'rev-1' }
    registerNoteEditor('note-1', {
      periodGen: () => 0,
      isClean: () => false,
      chainIdle: () => true,
      base: () => base,
      flushAndWait: async () => {},
      draft: () => ({ title: 'Synthetic', content: 'typed only in this page' }),
    })
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    // The queued change and the held note text.
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(2)
    expect(await getAll()).toEqual([])
  })

  it('lets a closing note save finish while the session end waits for it', async () => {
    await signInWithPendingChange()
    expect(isCurrentAccountEpoch(getAccountEpoch())).toBe(true)
    // An editor the sign-out closed still saves; like a request, its save ends on a timer turn.
    beginClosingNoteSave('note-1')
    setTimeout(() => endClosingNoteSave('note-1'), 20)
    expect(isNoteSaveClosing('note-1')).toBe(true)

    const started = Date.now()
    await holdNoteTextOnlyInPage([], 1500)

    expect(isNoteSaveClosing('note-1')).toBe(false)
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('keeps text refused because its notebook was deleted, and returns it held for that notebook', async () => {
    await signInWithPendingChange()
    useNoteStore.setState({ notes: [{ id: 'note-1', notebookId: 'notebook-1', title: 'Synthetic', content: 'saved text', created_at: new Date(0), updated_at: new Date(0), revision: 'rev-1' } as never] })
    const draft = { title: 'Synthetic', content: 'refused: its notebook was deleted elsewhere' }
    holdNoteDraft('note-1', { draft, base: { title: 'Synthetic', content: 'saved text', revision: 'rev-1' }, failed: 'notebook-deleted' })
    await vi.waitFor(async () => expect((await getAll()).filter(record => record.held === 'retry-exhausted')).toHaveLength(1))
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(2)
    expect(await getAll()).toEqual([])

    // The same account signs in again: the text comes back held for the notebook that is gone,
    // so the notice and the editor treat it as any text refused for a deleted notebook.
    useEtebaseStore.setState({ account: account as never, accountFingerprint: fingerprint })
    await ensureFingerprint(fingerprint, getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    expect(await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() })).toEqual({ restored: 2, unreadable: 0, unreadableIds: [], changedIds: [] })
    expect(await openHeldNoteRecords()).toEqual([expect.objectContaining({ itemUid: 'note-1', collectionUid: 'notebook-1', reason: 'retry-exhausted', draft })])
    expect(requests).toEqual([])
  })

  it('the Android app\'s bundle keeps the change the same way, leaving other accounts\' queue records', async () => {
    buildMode.android = true
    const other = 'another synthetic account'
    await putKeptEntries([{ id: 'other-1', type: 'delete', collectionType: 'tasks', itemUid: 'x', createdAt: 1, retryCount: 0, status: 'pending', accountFingerprint: other }],
      { accountEpoch: getAccountEpoch(), accountFingerprint: other })
    await signInWithPendingChange()
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    // Before, the bundle kept the record in the queue but deleted the key its payload needs.
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect((await getAll()).map(record => record.id)).toEqual(['other-1'])
    expect(requests).toEqual([])
  })

  it('deletes this account\'s kept changes when its stored session cannot be deleted', async () => {
    const other = await keepAnotherAccountsChange()
    await signInWithPendingChange()
    hooks.failSecureClear = true
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    // The session that stayed would open them.
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(saved)
    expect(await readKeptChangesSummary(fingerprint)).toBeNull()
    expect((await readKeptChangesSummary(other))?.count).toBe(1)
    expect(requests).toEqual([])
  })

  it('still deletes them when the stored session can be neither deleted nor read', async () => {
    const other = await keepAnotherAccountsChange()
    await signInWithPendingChange()
    hooks.failSecureClear = true
    hooks.failSecureRead = true
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(await readKeptChangesSummary(fingerprint)).toBeNull()
    expect((await readKeptChangesSummary(other))?.count).toBe(1)
  })

  it('a refusal that gives way to a newer sign-in is tried again at the next refusal', async () => {
    await signInWithPendingChange()

    expect(endSessionAfterSyncRefusal()).toBe(true)
    // The same account signs in again before that session end runs.
    useAuthStore.setState({ user: { ...userA } })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(useAuthStore.getState().user).toEqual(userA)
    expect(await readKeptChangesSummary(fingerprint)).toBeNull()

    expect(endSessionAfterSyncRefusal()).toBe(true)

    await vi.waitFor(async () => expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1))
    expect(useAuthStore.getState().user).toBeNull()
  })

  it('Log out deletes kept changes', async () => {
    await keepAnotherAccountsChange()
    await signInWithPendingChange()

    await useAuthStore.getState().logout()

    expect(await readKeptChangesSummary()).toBeNull()
    expect(await getAll()).toEqual([])
  })

  it('Log out counts the kept changes of another account that it deletes', async () => {
    await signInWithPendingChange()
    // A tab of another account in this browser kept that account's change.
    await keepAnotherAccountsChange()
    expect(await readKeptChangesSummary(fingerprint)).toBeNull()

    expect(await countLocalOnlyChanges(captureSignOutAccount())).toBe(2)
    await useAuthStore.getState().logout()

    expect(await readKeptChangesSummary()).toBeNull()
  })

  it('a sign-in after a Log out that could not delete them deletes them first', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    expect((await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })).kept).toBe(1)
    hooks.failKeptDelete = true

    await useAuthStore.getState().logout()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)

    hooks.failKeptDelete = false
    etebaseLogIn.mockResolvedValue({ savedSession: saved, accountFingerprint: fingerprint })
    await useAuthStore.getState().login(userA.email, 'synthetic password', undefined, false)

    expect(useAuthStore.getState().isAuthenticated).toBe(true)
    expect(await readKeptChangesSummary()).toBeNull()
  })

  it('a failed sign-in keeps the kept changes', async () => {
    await signInWithPendingChange()
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
    await useAuthStore.getState().refreshSession()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)

    etebaseLogIn.mockResolvedValue({ savedSession: saved, accountFingerprint: fingerprint })
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }))
    await useAuthStore.getState().login(userA.email, 'synthetic password', undefined, false)

    expect(useAuthStore.getState().isAuthenticated).toBe(false)
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(requests).toEqual([])
  })

  it('a sync-server 401 on a self-hosted server ends the session, keeping the change, without Billing', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)

    await vi.waitFor(async () => expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1))
    await vi.waitFor(async () => expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull())
    expect(useAuthStore.getState().user).toBeNull()
    expect(await getAll()).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
    expect(requests).toEqual([])
    // It stays signed in when it cannot keep, so it waits no longer than a replay does.
    expect(queueWaits).toEqual([10_000])
  })

  it('a sync-server 401 ends the session when the session stored is this tab\'s own', async () => {
    await signInWithPendingChange()
    const own = await sessionWithToken('synthetic-own-token')
    useEtebaseStore.setState({ account: own as never })
    await secureSet('etebase_session', await own.save(), { persist: true, owner: userA.id })

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)

    await vi.waitFor(async () => expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1))
    await vi.waitFor(async () => expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull())
    expect(useAuthStore.getState().user).toBeNull()
  })

  it('a sync-server 401 in a tab whose stored session another sign-in replaced since leaves that session and the queue', async () => {
    await signInWithPendingChange()
    useEtebaseStore.setState({ account: await sessionWithToken('synthetic-refused-token') as never })
    // Another tab signed in again: the session stored now holds another token.
    const laterSaved = await (await sessionWithToken('synthetic-later-token')).save()
    await secureSet('etebase_session', laterSaved, { persist: true, owner: userA.id })

    // Not ended: each refused write shows its own error, as before.
    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(false)
    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(false)

    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(useAuthStore.getState()).toMatchObject({ user: userA, isAuthenticated: true })
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(laterSaved)
    expect((await getAll()).filter(record => record.accountFingerprint === fingerprint)).toHaveLength(1)
    expect(await readKeptChangesSummary()).toBeNull()
    // No session end was marked, so saves still queue.
    await expect(enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-2' }, { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }))
      .resolves.toEqual(expect.any(String))
    expect(requests).toEqual([])
  })

  it("a sync-server 401 in a tab whose stored session is now another account's signs this tab out, in this tab only", async () => {
    await signInWithPendingChange()
    await openEditorWithPageOnlyText()
    // Another tab signed in as another account: the session stored now is that account's. Only the
    // stored session shows it here: the cache names no account.
    useEtebaseStore.setState({ account: await sessionWithToken('synthetic-refused-token') as never, accountFingerprint: 'synthetic tab account' })
    const laterSaved = await (await sessionWithToken('synthetic-later-token')).save()
    await secureSet('etebase_session', laterSaved, { persist: true, owner: userA.id })
    await clearCache()
    const before = getAccountEpoch()

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(false)

    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect(useEtebaseStore.getState()).toMatchObject({ account: null, accountFingerprint: null })
    // Writes made for this tab's account are refused from now on.
    expect(getAccountEpoch()).not.toBe(before)
    await expect(enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-2' }, { accountEpoch: before, accountFingerprint: 'synthetic tab account' }))
      .rejects.toBeDefined()
    // The other account's session and queue stay as they are, and nothing is kept for either.
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(laterSaved)
    expect((await getAll()).filter(record => record.accountFingerprint === fingerprint)).toHaveLength(1)
    expect(await readKeptChangesSummary()).toBeNull()
    // The text only in this page could not be kept: the sign-in page says so.
    expect(useKeptChangesStore.getState().notKept).toBe('note-text')
    expect(requests).toEqual([])
  })

  it("a sync-server 401 in a tab whose local data cache is now another account's, with no session stored, signs this tab out, in this tab only", async () => {
    await signInWithPendingChange()
    // Another tab signed in as another account without storing its session: only the cache shows it.
    useEtebaseStore.setState({ account: await sessionWithToken('synthetic-refused-token') as never, accountFingerprint: 'synthetic tab account' })
    await secureClear()
    const before = getAccountEpoch()

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(false)

    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect(useEtebaseStore.getState().account).toBeNull()
    expect(getAccountEpoch()).not.toBe(before)
    // That account's queue and cache stay as they are, and nothing is kept for either.
    expect((await getAll()).filter(record => record.accountFingerprint === fingerprint)).toHaveLength(1)
    expect((await getMeta())?.accountFingerprint).toBe(fingerprint)
    expect(await readKeptChangesSummary()).toBeNull()
    expect(useKeptChangesStore.getState().notKept).toBeNull()
    expect(requests).toEqual([])
  })

  it("a sync-server 401 whose keep sees another account sign in here meanwhile keeps this account's changes and clears none of that account's", async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    let openGate!: () => void
    hooks.keepGate = new Promise<void>((resolve) => { openGate = resolve })

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)
    // As this end begins, before it holds the page's note text and keeps, another account signs in in
    // another tab, without storing its session: its cache, and a change it queues.
    const other = 'another synthetic account'
    await ensureFingerprint(other, getAccountEpoch())
    await putKeptEntries([{ id: 'other-1', type: 'delete', collectionType: 'tasks', itemUid: 'x', createdAt: 1, retryCount: 0, status: 'pending', accountFingerprint: other }],
      { accountEpoch: getAccountEpoch(), accountFingerprint: other })
    openGate()
    // The session end lets go of the queue once it is done.
    const unlock = await holdReplayLock('exclusive', 5000)
    unlock!()

    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    // This account's change is kept for its next sign-in; that account's cache and queue stay. The
    // stored session is this account's, as when the end began, and goes: that sign-in stored none.
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect((await getAll()).map((record) => record.id)).toEqual(['other-1'])
    expect((await getMeta())?.accountFingerprint).toBe(other)
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
    expect(requests).toEqual([])
  })

  it('a sync-server 401 whose re-check cannot read the stored session clears nothing: another sign-in is not ruled out', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    let openGate!: () => void
    hooks.keepGate = new Promise<void>((resolve) => { openGate = resolve })

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)
    // From the keep on, after the end read the device and held the queue, the stored session cannot
    // be read: one stored since is not ruled out.
    await vi.waitFor(() => expect(queueWaits).toHaveLength(1))
    hooks.failStoredSessionRead = true
    openGate()
    const unlock = await holdReplayLock('exclusive', 5000)
    unlock!()
    hooks.failStoredSessionRead = false

    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    // Signed out in this tab only: the cache and the stored session stay.
    expect((await getMeta())?.accountFingerprint).toBe(fingerprint)
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(saved)
    expect(requests).toEqual([])
  })

  it('a Billing rejection whose re-check reads the stored session as none once still sees the session another sign-in stored since', async () => {
    await signInWithPendingChange()
    let openGate!: () => void
    hooks.keepGate = new Promise<void>((resolve) => { openGate = resolve })
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
    const ending = useAuthStore.getState().refreshSession()
    await vi.waitFor(() => expect(queueWaits).toHaveLength(1))
    // Another tab signed in again after the end read the device; this end's next read of it fails once.
    const laterSaved = await (await sessionWithToken('synthetic-later-token')).save()
    await secureSet('etebase_session', laterSaved, { persist: true, owner: userA.id })
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(laterSaved)
    hooks.failNextStoredSessionRead = true
    openGate()

    expect(await ending).toBe(false)
    // The re-check met the failed read.
    expect(hooks.failNextStoredSessionRead).toBe(false)
    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    // Signed out in this tab only: the session the other tab stored, its Billing session and the cache stay.
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(laterSaved)
    expect((await getMeta())?.accountFingerprint).toBe(fingerprint)
    expect(billingCalls()).toEqual(['POST /auth/refresh'])
  })

  it('a sync-server 401 in a tab whose local data cache cannot be read ends in this tab only: it keeps its changes, removes its own stored session and clears nothing another sign-in could own', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    // The session stored is this tab's own. Only the cache could show another sign-in, one that
    // stored none: a change that sign-in queued stays.
    const refused = await sessionWithToken('synthetic-refused-token')
    useEtebaseStore.setState({ account: refused as never })
    const own = await refused.save()
    await secureSet('etebase_session', own, { persist: true, owner: userA.id })
    const other = 'another synthetic account'
    await putKeptEntries([{ id: 'other-1', type: 'delete', collectionType: 'tasks', itemUid: 'x', createdAt: 1, retryCount: 0, status: 'pending', accountFingerprint: other }],
      { accountEpoch: getAccountEpoch(), accountFingerprint: other })
    hooks.failMetaRead = true

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)
    await vi.waitFor(() => expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false }))
    const unlock = await holdReplayLock('exclusive', 5000)
    unlock!()
    hooks.failMetaRead = false

    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
    expect((await getAll()).map((record) => record.id)).toEqual(['other-1'])
    expect((await getMeta())?.accountFingerprint).toBe(fingerprint)
    expect(requests).toEqual([])
  })

  it('reads no stored session for a sync-server 401 in a tab with no one signed in', async () => {
    await signInWithPendingChange()
    useEtebaseStore.setState({ account: await sessionWithToken('synthetic-refused-token') as never })
    await secureSet('etebase_session', await (await sessionWithToken('synthetic-later-token')).save(), { persist: true, owner: userA.id })
    useAuthStore.setState({ user: null, isAuthenticated: false })

    expect(await refusedSessionWasReplaced(getAccountEpoch())).toBe(false)
  })

  it('a sync-server 401 keeps note text that was only in the page', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    await openEditorWithPageOnlyText()
    let heldAtSignOut = -1
    const stopWatching = useAuthStore.subscribe((state) => {
      if (state.user === null && heldAtSignOut < 0) heldAtSignOut = idbFaults.heldNotePuts
    })

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)

    await vi.waitFor(async () => expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull())
    await vi.waitFor(() => expect(useEtebaseStore.getState().account).toBeNull())
    stopWatching()
    // The text went to its record before the page signed out.
    expect(heldAtSignOut).toBeGreaterThan(0)
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(2)
    expect(showErrorToast).not.toHaveBeenCalled()
    expect(await signInAgainAndReopenNoteText()).toEqual([TYPED])
    expect(requests).toEqual([])
  })

  /**
   * Another tab of the account ends its session: it keeps the queue and clears it, then clears the
   * local data cache there, as its own end does, the stored envelope key included. This tab keeps its
   * envelope key in memory only, as a real second tab does.
   */
  async function anotherTabEndedTheSession() {
    const ended = await holdQueueForSessionEnd(fingerprint, 1000)
    await keepChanges({ account: account as never, accountFingerprint: fingerprint, current: () => true, hold: ended! })
    await clearQueue(undefined, true)
    ended!.release()
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open('silentsuite-data-cache')
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const db = request.result
        const tx = db.transaction(['items', 'meta', 'crypto'], 'readwrite')
        for (const store of ['items', 'meta', 'crypto']) tx.objectStore(store).clear()
        tx.oncomplete = () => { db.close(); resolve() }
        tx.onerror = () => reject(tx.error)
      }
    })
    // This tab's key is still ready in memory, but nothing can be sealed without the stored one.
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    expect(await sealQueuePayload('synthetic payload', `${fingerprint}|notes|note-1`, getAccountEpoch())).toBeNull()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(await getAll()).toEqual([])
    await expect(enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-2' }, { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }))
      .rejects.toThrow('The session of this account ended on this device')
  }

  it('a sync-server 401 in a second tab, after another tab of the account ended its session, says the note text only in its page was not stored and stays signed in', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    await openEditorWithPageOnlyText()
    await anotherTabEndedTheSession()

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)

    // That end cleared the stored envelope key, so this tab cannot seal its text: it stays, and says so.
    await vi.waitFor(() => expect(showErrorToast).toHaveBeenCalledWith(NOTE_TEXT_NOT_STORED_MESSAGE))
    expect(useAuthStore.getState().user).toEqual(userA)
    expect(useEtebaseStore.getState().account).not.toBeNull()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect((await getAll()).filter(record => record.collectionType === 'notes')).toEqual([])
    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(false)
    expect(requests).toEqual([])
  })

  it('a Billing rejection in a second tab, after another tab of the account ended its session, signs out and says the note text only in its page was not kept', async () => {
    await signInWithPendingChange()
    await openEditorWithPageOnlyText()
    await anotherTabEndedTheSession()
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    // That end cleared the stored envelope key, so this tab cannot seal its text; a Billing rejection
    // still signs out, and the sign-in page says the note text was not kept.
    expect(useAuthStore.getState().user).toBeNull()
    expect(useKeptChangesStore.getState().notKept).toBe('note-text')
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(await signInAgainAndReopenNoteText()).toEqual([])
  })

  it('a sync-server 401 keeps the session and its note text when storage refuses that text, and says so', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    await openEditorWithPageOnlyText()
    idbFaults.failHeldNotePuts = true

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)

    await vi.waitFor(() => expect(showErrorToast).toHaveBeenCalledWith(NOTE_TEXT_NOT_STORED_MESSAGE))
    // The write was refused, and the page did not sign out: the text stays reachable in it.
    expect(idbFaults.heldNotePuts).toBeGreaterThan(0)
    expect(useAuthStore.getState().user).toEqual(userA)
    expect(await secureGet('etebase_session', { storedOnly: true })).not.toBeNull()
    expect(getHeldNoteDraft('note-1')?.draft.content).toBe(TYPED)
    expect(await readKeptChangesSummary()).toBeNull()
    expect((await getAll()).filter(record => record.accountFingerprint === fingerprint)).toHaveLength(1)
    // Later refusals leave the session too, as before, so their callers show their usual errors.
    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(false)
    expect(useAuthStore.getState().user).toEqual(userA)
    expect(showErrorToast).toHaveBeenCalledTimes(1)
  })

  it('a sync-server 401 saves typing on a note with a queued edit into that edit, then keeps it', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    // An offline edit of note-1 is queued; its open editor holds newer typing on that edit's text.
    const QUEUED = 'queued offline'
    const binding = `${fingerprint}|notes|note-1`
    const queuedEdit = {
      v: 2,
      kind: 'note',
      body: { content: QUEUED, meta: { name: 'Synthetic', mtime: 1 } },
      base: { revision: 'rev-1', digest: await sealedPayloadDigest(['note', 'Synthetic', 'saved text']) },
      prior: [],
    }
    const sealed = await sealQueuePayload(JSON.stringify(queuedEdit), binding, getAccountEpoch())
    await enqueue({ type: 'sealed-update', collectionType: 'notes', collectionUid: 'notebook-1', itemUid: 'note-1', sealed: sealed!, rev: 1 },
      { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
    useNoteStore.setState({ notes: [{ id: 'note-1', notebookId: 'notebook-1', title: 'Synthetic', content: QUEUED, created_at: new Date(0), updated_at: new Date(0), revision: null } as never] })
    const base = { title: 'Synthetic', content: QUEUED, revision: null }
    let clean = false
    registerNoteEditor('note-1', {
      periodGen: () => 0,
      isClean: () => clean,
      chainIdle: () => true,
      base: () => base,
      // The editor's own save: on a note with queued work, it replaces that work on this device.
      flushAndWait: async () => {
        const core = await import('@silentsuite/core')
        const outcome = await useEtebaseStore.getState().updateItem('notes', 'note-1', TYPED, {
          meta: core.noteToItemMeta({ title: 'Synthetic', updated_at: new Date() }),
          sealIntent: 'note',
          base,
          collectionUid: 'notebook-1',
          persistEncryptedOfflineContent: true,
        })
        clean = outcome === 'queued'
      },
      draft: () => ({ title: 'Synthetic', content: TYPED }),
    })
    expect((await getAll()).filter(record => record.collectionType === 'notes')).toHaveLength(1)

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)

    await vi.waitFor(() => expect(useEtebaseStore.getState().account).toBeNull())
    expect(useAuthStore.getState().user).toBeNull()
    expect(clean).toBe(true)
    expect(idbFaults.heldNotePuts).toBe(0)
    expect(showErrorToast).not.toHaveBeenCalled()
    // The task change and the note's queued edit, which now holds the typing.
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(2)
    useEtebaseStore.setState({ account: account as never, accountFingerprint: fingerprint })
    await ensureFingerprint(fingerprint, getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() })
    const notes = (await getAll()).filter(record => record.collectionType === 'notes')
    expect(notes).toHaveLength(1)
    const opened = await openQueuePayload(notes[0]!.sealed!, binding)
    expect(opened.kind === 'opened' ? JSON.parse(opened.plaintext).body.content : opened.kind).toBe(TYPED)
    expect(requests).toEqual([])
  })

  it('a sync-server 401 keeps the session when storing its note text fails in any other way, and says so', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    useNoteStore.setState({ notes: [{ id: 'note-1', notebookId: 'notebook-1', title: 'Synthetic', content: 'saved text', created_at: new Date(0), updated_at: new Date(0), revision: 'rev-1' } as never] })
    // The page text read at the start works; the store step then throws.
    let reads = 0
    registerNoteEditor('note-1', {
      periodGen: () => 0,
      isClean: () => false,
      chainIdle: () => true,
      base: () => ({ title: 'Synthetic', content: 'saved text', revision: 'rev-1' }),
      flushAndWait: async () => {},
      draft: () => {
        reads += 1
        if (reads > 2) throw new Error('synthetic: editor unavailable')
        return { title: 'Synthetic', content: TYPED }
      },
    })

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)

    await vi.waitFor(() => expect(showErrorToast).toHaveBeenCalledWith(NOTE_TEXT_NOT_STORED_MESSAGE))
    expect(reads).toBeGreaterThan(2)
    expect(useAuthStore.getState().user).toEqual(userA)
    expect(await secureGet('etebase_session', { storedOnly: true })).not.toBeNull()
    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(false)
  })

  it('counts a closing save still running at the deadline as note text not stored', async () => {
    await signInWithPendingChange()
    beginClosingNoteSave('note-1')
    try {
      expect(await holdNoteTextOnlyInPage([], 50)).toBe(false)
    } finally {
      endClosingNoteSave('note-1')
    }
    expect(await holdNoteTextOnlyInPage([], 50)).toBe(true)
  })

  it('a sync-server 401 on the hosted server also ends the Billing session', async () => {
    await signInWithPendingChange()

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)

    await vi.waitFor(async () => expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull())
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(fetchMock.mock.calls.map(([input, init]) => `${init?.method} ${String(input)}`)).toEqual([expect.stringMatching(/^DELETE .*\/auth\/session$/)])
  })

  it('a sync-server 401 whose changes cannot be kept leaves the session signed in, with each change and its key, and says so', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    const sealed = await sealQueuePayload('synthetic payload', 'synthetic binding', getAccountEpoch())
    expect(sealed).not.toBeNull()
    hooks.failKeep = true

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)

    await vi.waitFor(() => expect(showErrorToast).toHaveBeenCalledWith(CHANGES_NOT_KEPT_MESSAGE))
    // As before #1267, nothing is cleared, and Log out still counts and deletes them. No queue is
    // left behind a signed-out page, where a failed sign-in would delete it.
    expect(useAuthStore.getState()).toMatchObject({ user: userA, isAuthenticated: true })
    expect(useEtebaseStore.getState().account).not.toBeNull()
    expect(await secureGet('etebase_session', { storedOnly: true })).not.toBeNull()
    expect((await getAll()).filter(record => record.accountFingerprint === fingerprint)).toHaveLength(1)
    expect((await openQueuePayload(sealed!, 'synthetic binding')).kind).toBe('opened')
    expect(await readKeptChangesSummary()).toBeNull()
    expect(useKeptChangesStore.getState().notKept).toBeNull()
    // Each later refusal shows its own write's error, as before.
    expect(endSessionAfterSyncRefusal()).toBe(false)
    // The session stays, so its saves queue again.
    await expect(enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-2' }, { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }))
      .resolves.toEqual(expect.any(String))
    expect(requests).toEqual([])
  })

  it('a sync-server 401 keeps the changes before it signs out, with notes read-only and saves refused meanwhile', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    let openGate!: () => void
    hooks.keepGate = new Promise<void>((resolve) => { openGate = resolve })

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)
    await vi.waitFor(() => expect(useNoteStore.getState().editingPaused).toBe(true))
    // Still signed in while it keeps: nothing has closed yet.
    expect(useAuthStore.getState()).toMatchObject({ user: userA, isAuthenticated: true })
    const save = enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-2' }, { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
      .then(() => 'queued', (err: Error) => err.name)

    openGate()
    await vi.waitFor(() => expect(useAuthStore.getState().user).toBeNull())
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    await vi.waitFor(() => expect(useNoteStore.getState().editingPaused).toBe(false))
    // A save made while it kept is not deleted with the queue: it was not queued, and its page says so.
    expect(['OfflineQueueRefusedError', 'AccountBoundaryChangedError']).toContain(await save)
    expect(await getAll()).toEqual([])
  })

  it('a Billing rejection after a sync-server 401 that stayed compares with what the device holds then, and clears as usual', async () => {
    await signInWithPendingChange()
    hooks.failKeep = true
    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)
    await vi.waitFor(() => expect(showErrorToast).toHaveBeenCalledWith(CHANGES_NOT_KEPT_MESSAGE))
    expect(useAuthStore.getState()).toMatchObject({ user: userA, isAuthenticated: true })
    hooks.failKeep = false
    // This tab saves its own session again (as an email change does): no other sign-in.
    const resaved = await sessionWithToken((useEtebaseStore.getState().account as { authToken: string }).authToken)
    const before = await secureGet('etebase_session', { storedOnly: true })
    await secureSet('etebase_session', await resaved.save(), { persist: true, owner: userA.id })
    expect(await secureGet('etebase_session', { storedOnly: true })).not.toBe(before)
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(useAuthStore.getState().user).toBeNull()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(await getAll()).toEqual([])
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
    expect(billingCalls()).toEqual(['POST /auth/refresh', 'DELETE /auth/session'])
  })

  it('a Billing rejection that keeps while a sync-server 401 of the session turns out not to end compares with what the device held as the 401 began, and clears as usual', async () => {
    await signInWithPendingChange()
    let openHold!: () => void
    hooks.holdGate = new Promise<void>((resolve) => { openHold = resolve })
    let openKeep!: () => void
    hooks.keepGate = new Promise<void>((resolve) => { openKeep = resolve })

    // The 401 reads the device, then holds the page's note text.
    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)
    await vi.waitFor(() => expect(hooks.holdWaiting).toBe(true))
    // Meanwhile Billing refuses the session too: that end signs out and keeps, with the 401's reading.
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
    const ending = useAuthStore.getState().refreshSession()
    await vi.waitFor(() => expect(queueWaits).toHaveLength(1))
    // The 401 goes on, finds the session already signed out, and leaves the end to Billing.
    openHold()
    await vi.waitFor(() => expect(hooks.holdReturned).toBe(true))
    await new Promise((resolve) => setTimeout(resolve, 0))
    openKeep()

    expect(await ending).toBe(false)
    expect(useAuthStore.getState().user).toBeNull()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(await getAll()).toEqual([])
    expect(await getMeta()).toBeNull()
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
    expect(billingCalls()).toEqual(['POST /auth/refresh', 'DELETE /auth/session'])
  })

  it('a Billing rejection while the page has no account open yet (a restore) still deletes its own stored session when the cache cannot be read', async () => {
    await signInWithPendingChange()
    // As on a restore: the session is stored, and no account is open in this page yet.
    useEtebaseStore.setState({ account: null, accountFingerprint: null } as never)
    hooks.failMetaRead = true
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)
    hooks.failMetaRead = false

    expect(useAuthStore.getState().user).toBeNull()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    // Ended in this tab only: the cache stays, and the stored session, the account ending, goes.
    expect((await getMeta())?.accountFingerprint).toBe(fingerprint)
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
  })

  it('an end that cannot read the cache leaves a stored session that opens as another account than the one ending', async () => {
    await signInWithPendingChange()
    // The page's account is another one than the stored session's: that session is not this end's.
    useEtebaseStore.setState({ accountFingerprint: 'another synthetic account' } as never)
    hooks.failMetaRead = true
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)
    hooks.failMetaRead = false

    expect(useAuthStore.getState().user).toBeNull()
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(saved)
  })

  it('a sync-server 401 whose changes cannot be kept never signs out, so nothing closes and notes become editable again', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    hooks.failKeep = true
    const users: unknown[] = []
    const stop = useAuthStore.subscribe((state) => { users.push(state.user) })
    try {
      expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)
      await vi.waitFor(() => expect(showErrorToast).toHaveBeenCalledWith(CHANGES_NOT_KEPT_MESSAGE))
    } finally {
      stop()
    }
    // A running import, an open dialog or an editor would have closed with a sign-out.
    expect(users).not.toContain(null)
    expect(useAuthStore.getState()).toMatchObject({ user: userA, isAuthenticated: true })
    await vi.waitFor(() => expect(useNoteStore.getState().editingPaused).toBe(false))
  })

  it('a sync-server 401 whose account boundary moves while it keeps stops there and lets go of the queue', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    let openGate!: () => void
    hooks.keepGate = new Promise<void>((resolve) => { openGate = resolve })

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)
    await vi.waitFor(() => expect(useNoteStore.getState().editingPaused).toBe(true))
    // A sign-in lands meanwhile.
    bumpAccountEpoch()
    openGate()

    await vi.waitFor(() => expect(useNoteStore.getState().editingPaused).toBe(false))
    expect(useAuthStore.getState().user).toEqual(userA)
    // The queue is free again (checked after each test as well).
    const lock = await holdReplayLock('exclusive', 3000)
    lock?.()
    expect(lock).not.toBeNull()
  })

  it('a sync-server 401 whose account boundary moves just as its keep ends stops there, signed in', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    let keepEnded = false
    hooks.afterKeep = () => {
      bumpAccountEpoch()
      keepEnded = true
    }
    const users: unknown[] = []
    const stop = useAuthStore.subscribe((state) => { users.push(state.user) })
    try {
      expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)
      await vi.waitFor(() => expect(keepEnded).toBe(true))
      await vi.waitFor(() => expect(useNoteStore.getState().editingPaused).toBe(false))
    } finally {
      stop()
    }
    // Kept, but another account boundary began: that one decides who is signed in, not this end.
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(users).not.toContain(null)
    expect(showErrorToast).not.toHaveBeenCalled()
  })

  it('a Billing rejection during a sync-server 401 keep joins it, and the queue stays held until the Billing end clears it', async () => {
    await signInWithPendingChange()
    let openGate!: () => void
    hooks.keepGate = new Promise<void>((resolve) => { openGate = resolve })
    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)
    await vi.waitFor(() => expect(useNoteStore.getState().editingPaused).toBe(true))
    // Billing refuses the refresh meanwhile and ends the session too; its server-session delete waits.
    let finishDelete!: () => void
    const deleting = new Promise<void>((resolve) => { finishDelete = resolve })
    fetchMock.mockImplementation(async (_input: unknown, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        await deleting
        return new Response(null, { status: 204 })
      }
      return new Response(null, { status: 401 })
    })
    const ending = useAuthStore.getState().refreshSession()
    await vi.waitFor(() => expect(useAuthStore.getState().user).toBeNull())

    openGate()
    await vi.waitFor(() => expect(billingCalls()).toContain('DELETE /auth/session'))
    await vi.waitFor(() => expect(useNoteStore.getState().editingPaused).toBe(false))
    // The 401's end is done; the Billing end has not cleared the queue yet, so it still holds it.
    expect(await holdReplayLock('exclusive', 50)).toBeNull()

    finishDelete()
    expect(await ending).toBe(false)
    await vi.waitFor(async () => expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull())
    // One end of the session, so one delete of its server session.
    expect(billingCalls().filter((call) => call === 'DELETE /auth/session')).toHaveLength(1)
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
  })

  it('a Billing rejection lets go of the queue when the server takes its session delete and never answers', async () => {
    await signInWithPendingChange()
    let deleteSignal: AbortSignal | undefined
    fetchMock.mockImplementation(async (_input: unknown, init?: RequestInit) => {
      if (init?.method !== 'DELETE') return new Response(null, { status: 401 })
      deleteSignal = init.signal ?? undefined
      // Only an abort ends this request.
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('The request was aborted', 'AbortError')))
      })
    })

    const ended = await Promise.race([
      useAuthStore.getState().refreshSession().then(() => 'ended'),
      new Promise((resolve) => setTimeout(() => resolve('still waiting'), SERVER_SESSION_DELETE_WAIT_MS + 3_000)),
    ])
    expect(ended).toBe('ended')
    expect(deleteSignal?.aborted).toBe(true)
    // Kept and cleared, and the queue is free for every tab again.
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
    const lock = await holdReplayLock('exclusive', 1000)
    lock?.()
    expect(lock).not.toBeNull()
  }, 20_000)

  it('deletes kept changes and the record that the session ended 30 days on, at the next start', async () => {
    const longAgo = Date.now() - 30 * 24 * 60 * 60 * 1000 - 1_000
    const guard = () => ({ accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
    const task = (itemUid: string) => ({ type: 'delete' as const, collectionType: 'tasks' as const, collectionUid: 'list-1', itemUid })
    const storedKept = async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('silentsuite-kept-changes', 1)
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      try {
        return await new Promise<number>((resolve, reject) => {
          const request = db.transaction('changes', 'readonly').objectStore('changes').count()
          request.onsuccess = () => resolve(request.result)
          request.onerror = () => reject(request.error)
        })
      } finally {
        db.close()
      }
    }
    await enqueue(task('task-1'), guard())
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true, now: longAgo })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(longAgo)
    try {
      const ended = await holdQueueForSessionEnd(fingerprint, 1000)
      ended!.release()
    } finally {
      clock.mockRestore()
    }
    expect(await storedKept()).toBe(1)
    await expect(enqueue(task('task-2'), guard())).rejects.toThrow()
    buildMode.selfHosted = true

    await useAuthStore.getState().restoreSession()

    await vi.waitFor(async () => {
      expect(await storedKept()).toBe(0)
      await enqueue(task('task-2'), guard())
    })
    expect((await getAll()).map((queued) => queued.itemUid)).toEqual(['task-2'])
  })

  it('a Billing rejection whose account boundary moves while it keeps stops there and lets go of the queue', async () => {
    await signInWithPendingChange()
    let openGate!: () => void
    hooks.keepGate = new Promise<void>((resolve) => { openGate = resolve })
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
    const ending = useAuthStore.getState().refreshSession()
    await vi.waitFor(() => expect(useAuthStore.getState().user).toBeNull())
    bumpAccountEpoch()
    openGate()

    expect(await ending).toBe(false)
    expect(billingCalls()).not.toContain('DELETE /auth/session')
    const lock = await holdReplayLock('exclusive', 3000)
    lock?.()
    expect(lock).not.toBeNull()
  })

  it('a sync-server 401 whose keep waits on storage that does not answer leaves the session signed in and says so', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    hooks.storageStepMs = 50
    const release = await holdKeptChangesStore()
    try {
      expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)

      await vi.waitFor(() => expect(showErrorToast).toHaveBeenCalledWith(CHANGES_NOT_KEPT_MESSAGE), { timeout: 3000 })
      expect(useAuthStore.getState()).toMatchObject({ user: userA, isAuthenticated: true })
    } finally {
      // Once storage answers, the keep stops there: the change stays queued and nothing is kept.
      await release()
    }
    await vi.waitFor(async () => {
      const lock = await holdReplayLock('exclusive', 10)
      lock?.()
      expect(lock).not.toBeNull()
    })
    expect((await getAll()).filter(record => record.accountFingerprint === fingerprint)).toHaveLength(1)
    expect(await readKeptChangesSummary()).toBeNull()
  })

  it('a sync-server 401 whose kept write throws, which aborts it like an account change, still leaves the session signed in', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    idbFaults.failKeptPuts = true

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)

    await vi.waitFor(() => expect(showErrorToast).toHaveBeenCalledWith(CHANGES_NOT_KEPT_MESSAGE))
    expect(useAuthStore.getState()).toMatchObject({ user: userA, isAuthenticated: true })
    expect((await getAll()).filter(record => record.accountFingerprint === fingerprint)).toHaveLength(1)
    expect(await readKeptChangesSummary()).toBeNull()
  })

  it('a Billing rejection stops this page\'s sync before it waits to keep the changes', async () => {
    await signInWithPendingChange()
    const stop = vi.fn()
    useEtebaseStore.setState({ syncEngine: { stop } as never })
    // A replay in another tab holds the queue, so the keep waits.
    const release = await holdReplayLock('shared')
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
    const ended = useAuthStore.getState().refreshSession()

    await vi.waitFor(() => expect(stop).toHaveBeenCalled())
    expect(useAuthStore.getState().user).toBeNull()
    expect(await readKeptChangesSummary(fingerprint)).toBeNull()
    release?.()

    expect(await ended).toBe(false)
    await vi.waitFor(async () => expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1))
    expect(requests).toEqual([])
  })

  it('a Billing rejection whose kept write throws says on the sign-in page that changes were deleted', async () => {
    await signInWithPendingChange()
    idbFaults.failKeptPuts = true
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(useAuthStore.getState().user).toBeNull()
    expect(await getAll()).toEqual([])
    expect(useKeptChangesStore.getState().notKept).toBe('changes')
  })

  it('in the Android app bundle, a keep that fails says on the sign-in page that changes were deleted, as the key and copies they need go', async () => {
    buildMode.android = true
    await signInWithPendingChange()
    idbFaults.failKeptPuts = true
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(useAuthStore.getState().user).toBeNull()
    expect((await getAll()).filter(record => record.accountFingerprint === fingerprint)).toHaveLength(1)
    expect(useKeptChangesStore.getState().notKept).toBe('changes')
  })

  it('a sync-server 401 whose keep fails part way leaves the session signed in, with Log out counting the kept and the queued', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    // A sealed note edit whose queue key cannot be read: it stays queued, while the delete, which
    // needs no key, is kept before the keep fails.
    const sealed = await sealQueuePayload('synthetic payload', `${fingerprint}|notes|note-1`, getAccountEpoch())
    await putKeptEntries([{
      id: 'record-note-1', type: 'sealed-update', collectionType: 'notes', collectionUid: 'notebook-1', itemUid: 'note-1',
      sealed: sealed!, rev: 1, held: 'retry-exhausted', createdAt: 100, retryCount: 0, status: 'pending', accountFingerprint: fingerprint,
    }], { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
    const get = IDBObjectStore.prototype.get
    const spy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['get']>) {
      if (this.transaction.db.name === 'silentsuite-data-cache' && this.name === 'crypto') throw new DOMException('synthetic failure', 'UnknownError')
      return get.apply(this, args)
    })
    try {
      expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)
      await vi.waitFor(() => expect(showErrorToast).toHaveBeenCalledWith(CHANGES_NOT_KEPT_MESSAGE))
    } finally {
      spy.mockRestore()
    }

    expect(useAuthStore.getState()).toMatchObject({ user: userA, isAuthenticated: true })
    // Nothing is deleted: one change is kept, returned at the next start, and one stays queued.
    expect((await getAll()).map(record => record.id)).toEqual(['record-note-1'])
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(await countLocalOnlyChanges(captureSignOutAccount())).toBe(2)
  })

  it('a later session end tries again to keep what a refused session could not', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    hooks.failKeep = true
    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)
    await vi.waitFor(() => expect(showErrorToast).toHaveBeenCalledWith(CHANGES_NOT_KEPT_MESSAGE))
    expect(useAuthStore.getState().user).toEqual(userA)

    // Storage takes them now; the session ends another way.
    hooks.failKeep = false
    buildMode.selfHosted = false
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(useAuthStore.getState().user).toBeNull()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(useKeptChangesStore.getState().notKept).toBeNull()
  })

  it('a Billing rejection tells the sign-in page that note text storage refused was not kept, and counts only what was', async () => {
    await signInWithPendingChange()
    await openEditorWithPageOnlyText()
    idbFaults.failHeldNotePuts = true
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(idbFaults.heldNotePuts).toBeGreaterThan(0)
    expect(useAuthStore.getState().user).toBeNull()
    // Said on the sign-in page, which counts the queued change only.
    expect(useKeptChangesStore.getState().notKept).toBe('note-text')
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
  })

  it('the sign-in page no longer says what was not kept once someone signs in', async () => {
    buildMode.selfHosted = true
    reportNotKept('changes')
    etebaseLogIn.mockResolvedValue({ savedSession: saved, accountFingerprint: fingerprint })

    await useAuthStore.getState().login(userA.email, 'synthetic password', undefined, false)

    expect(useAuthStore.getState().isAuthenticated).toBe(true)
    expect(useKeptChangesStore.getState().notKept).toBeNull()
  })

  it('a Billing rejection whose changes cannot be kept still deletes them', async () => {
    await signInWithPendingChange()
    hooks.failKeep = true
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(useAuthStore.getState().user).toBeNull()
    expect(await getAll()).toEqual([])
    expect(await readKeptChangesSummary()).toBeNull()
  })

  it('a Billing rejection whose keep fails after the note text was stored tells the sign-in page that changes were deleted', async () => {
    await signInWithPendingChange()
    await openEditorWithPageOnlyText()
    hooks.failKeep = true
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    // The text went to its held record, and the failed keep deleted that record with the rest.
    expect(idbFaults.heldNotePuts).toBeGreaterThan(0)
    expect(useAuthStore.getState().user).toBeNull()
    expect(await getAll()).toEqual([])
    expect(await readKeptChangesSummary()).toBeNull()
    expect(useKeptChangesStore.getState().notKept).toBe('changes')
  })

  it('a Billing rejection with changes queued and no key to seal them says they were deleted', async () => {
    await signInWithPendingChange()
    // No open account and no stored session: nothing can seal them.
    useEtebaseStore.setState({ account: null, accountFingerprint: null })
    hooks.failSecureRead = true
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(await getAll()).toEqual([])
    expect(useKeptChangesStore.getState().notKept).toBe('changes')
  })

  it('a session end with nothing queued and no key says nothing was lost', async () => {
    useAuthStore.setState({ user: userA, isAuthenticated: true })
    hooks.failSecureRead = true
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(useAuthStore.getState().user).toBeNull()
    expect(useKeptChangesStore.getState().notKept).toBeNull()
  })

  it('a 401 on a save made while a session end keeps the changes is part of that end, not an error', async () => {
    await signInWithPendingChange()
    let openGate!: () => void
    hooks.keepGate = new Promise<void>((resolve) => { openGate = resolve })
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
    const ending = useAuthStore.getState().refreshSession()
    await vi.waitFor(() => expect(useAuthStore.getState().user).toBeNull())

    // The closing save of an editor the sign-out closed is refused; the keep has not finished.
    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)

    openGate()
    expect(await ending).toBe(false)
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
  })

  it('an edit another tab queues between the keep and the clear is refused, never deleted with the queue', async () => {
    await signInWithPendingChange()
    let endServerSession!: () => void
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      // Billing's session delete comes after the keep and before the queue is cleared: it waits.
      .mockImplementationOnce(() => new Promise<Response>((resolve) => {
        endServerSession = () => resolve(new Response(null, { status: 204 }))
      }))
    const ending = useAuthStore.getState().refreshSession()
    await vi.waitFor(() => expect(billingCalls()).toContain('DELETE /auth/session'))
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)

    // Another tab of this account, still signed in there, queues an edit now. Its account boundary
    // is its own, so it goes as far as it can before this tab's session end moves on.
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }
    const edit = enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-2' }, guard)
      .then(() => 'queued', (err: Error) => err.name)
    await Promise.race([edit, new Promise((resolve) => setTimeout(resolve, 100))])
    endServerSession()
    expect(await ending).toBe(false)

    // Its save failed, and says so, rather than landing in a queue about to be cleared.
    expect(await edit).toBe('OfflineQueueRefusedError')
    expect(await getAll()).toEqual([])
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)

    // Once a session of the account starts again here, its edits queue again.
    await reopenAfterSessionEnd(fingerprint)
    await expect(enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-3' }, { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }))
      .resolves.toEqual(expect.any(String))
  })

  it('a 401 for a request made before a newer sign-in leaves that session alone', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()

    const refusal = endSessionOnSyncRefusal(unauthorized())
    // A sign-in lands while the refusal is on its way to the auth store.
    bumpAccountEpoch()

    expect(await refusal).toBe(false)
    expect(useAuthStore.getState().user).toEqual(userA)
    expect(await getAll()).toHaveLength(1)
    expect(await readKeptChangesSummary()).toBeNull()
  })

  it('any other sync failure leaves the session alone', async () => {
    await signInWithPendingChange()

    expect(await endSessionOnSyncRefusal(new TypeError('Failed to fetch'))).toBe(false)

    expect(useAuthStore.getState().user).toEqual(userA)
    expect(await getAll()).toHaveLength(1)
    expect(await readKeptChangesSummary()).toBeNull()
  })
})
