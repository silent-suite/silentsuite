// @vitest-environment node
/**
 * Changes kept at a session end (#1267), with the real Etebase SDK and a saved
 * synthetic account: sealing and opening make no request, a kept change opens
 * only for its own account, and it returns to the queue as the record it was.
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import 'fake-indexeddb/auto'

// The SDK picks its transport when it loads: XMLHttpRequest when one exists, else
// node-fetch. Install a recording XMLHttpRequest first, so every request the SDK
// could make is seen here; fetch is recorded too.
const requests: string[] = []
class RecordingXMLHttpRequest {
  open(method: string, url: string) { requests.push(`${method} ${url}`) }
  setRequestHeader() {}
  send() { requests.push('send') }
}
const realXMLHttpRequest = (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest
const realFetch = globalThis.fetch
;(globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = RecordingXMLHttpRequest
globalThis.fetch = vi.fn(async (input: unknown) => {
  requests.push(`fetch ${String(input)}`)
  throw new Error('no network in this test')
}) as typeof fetch

// Runs once, just before the kept records leave the queue: a replay in another tab.
// beforeGetAll runs before each read of the whole queue, the one a failed keep makes to keep items whole included.
const hooks = vi.hoisted(() => ({ beforeRemove: null as null | (() => Promise<void>), beforePut: null as null | (() => Promise<void>), beforeGetAll: null as null | (() => Promise<void>) }))
vi.mock('@/app/lib/offline-queue', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/app/lib/offline-queue')>()
  return {
    ...real,
    removeKeptEntries: async (...args: Parameters<typeof real.removeKeptEntries>) => {
      await hooks.beforeRemove?.()
      return real.removeKeptEntries(...args)
    },
    putKeptEntries: async (...args: Parameters<typeof real.putKeptEntries>) => {
      await hooks.beforePut?.()
      return real.putKeptEntries(...args)
    },
    getAll: async (...args: Parameters<typeof real.getAll>) => {
      await hooks.beforeGetAll?.()
      return real.getAll(...args)
    },
  }
})

import { AccountBoundaryChangedError, getAccountEpoch } from '@/app/lib/account-epoch'
import { clearAll as clearDataCache, ensureEncryptedEnvelope, ensureFingerprint, getItemsByType, openQueuePayload, putItem, putKeptItems, sealQueuePayload, _resetForTests as resetDataCache } from '@/app/lib/data-cache'
import { getAll, holdQueueForSessionEnd, holdReplayLock, putKeptEntries, remove, replay, _resetForTests as resetQueue, _setEncryptedQueuePersistenceAvailableForTests, type ConfirmedRemoteMutation, type QueueEntry } from '@/app/lib/offline-queue'
import {
  deleteExpiredKeptChanges,
  deleteKeptChanges,
  deleteKeptChangesNow,
  deleteOtherKeptChanges,
  discardChangedKeptChanges,
  discardUnreadableKeptChanges,
  dropReturnedKeptChange,
  keepChanges,
  KEPT_CHANGES_MS,
  MAX_KEEP_ROUNDS,
  readKeptChangeIds,
  readKeptChangesSummary,
  ReplayLockNotGrantedError,
  reportNotKept,
  reportUnreadableKeptChanges,
  restoreKeptChanges,
  StorageStepTimeoutError,
  useKeptChangesStore,
  _resetKeptChangesForTests,
  type KeepingAccount,
} from '@/app/lib/kept-changes'
import { installLocks } from './web-locks-test-utils'

const fixture = JSON.parse(readFileSync(new URL('../../../../../packages/core/fixtures/note-contact-link-root-v1.json', import.meta.url), 'utf8'))

let account: KeepingAccount
let fingerprint: string

async function deleteDatabase(name: string) {
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase(name)
    req.onsuccess = () => resolve()
    req.onerror = () => resolve()
    req.onblocked = () => resolve()
  })
}

beforeAll(async () => {
  const core = await import('@silentsuite/core')
  account = await core.restoreSession('', fixture.savedSyntheticAccount) as unknown as KeepingAccount
  fingerprint = core.getAccountFingerprint(account as never)
})

afterAll(() => {
  ;(globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = realXMLHttpRequest
  globalThis.fetch = realFetch
})

// Web Locks, as every browser this app supports has them: without them nothing kept returns.
let uninstallLocks: () => void
beforeEach(async () => {
  uninstallLocks = installLocks()
  await _resetKeptChangesForTests()
  await resetQueue()
  await resetDataCache()
  for (const name of ['silentsuite-kept-changes', 'silentsuite-offline-queue', 'silentsuite-data-cache']) await deleteDatabase(name)
  requests.length = 0
  hooks.beforeRemove = null
  hooks.beforePut = null
  hooks.beforeGetAll = null
})
afterEach(() => uninstallLocks())

const notePayload = JSON.stringify({ v: 2, kind: 'note', body: { content: 'text only on this device', meta: { name: 'Title', mtime: 1 } }, base: { revision: null, digest: 'a'.repeat(64) }, prior: [] })

/** A held note record sealed under this browser's envelope key, as writeHeldNoteRecord makes one. */
async function queueHeldNote(itemUid = 'note-1'): Promise<QueueEntry> {
  await ensureFingerprint(fingerprint, getAccountEpoch())
  expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
  const sealed = await sealQueuePayload(notePayload, `${fingerprint}|notes|${itemUid}`, getAccountEpoch())
  expect(sealed).not.toBeNull()
  const record: QueueEntry = {
    id: `record-${itemUid}`, type: 'sealed-update', collectionType: 'notes', collectionUid: 'notebook-1', itemUid,
    sealed: sealed!, rev: 1, held: 'retry-exhausted', createdAt: 100, retryCount: 0, status: 'pending', accountFingerprint: fingerprint,
  }
  await putKeptEntries([record], { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
  return record
}

/** Fails the next `times` reads of the stored envelope key, as a storage read error. */
function failKeyReads(times: number) {
  const get = IDBObjectStore.prototype.get
  const failures = { count: 0, restore: () => spy.mockRestore() }
  const spy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['get']>) {
    if (this.transaction.db.name === 'silentsuite-data-cache' && this.name === 'crypto' && failures.count < times) {
      failures.count += 1
      throw new DOMException('synthetic failure', 'UnknownError')
    }
    return get.apply(this, args)
  })
  return failures
}

/** What a session end leaves: no queue, no envelope key, no item copies. */
async function endSessionLocally() {
  await clearDataCache()
  await resetDataCache()
}

/**
 * Aborts the next queue write as Chromium 159 does when the origin's storage is full:
 * every request succeeds, then the commit aborts with QuotaExceededError and no error
 * event (notes repro quota-abort).
 */
function abortNextQueueCommitAsFull() {
  const get = IDBObjectStore.prototype.get
  let armed = true
  const spy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['get']>) {
    const request = get.apply(this, args)
    // The commit guard's read is the last request of every guarded queue write.
    if (armed && this.transaction.db.name === 'silentsuite-offline-queue' && args[0] === '__account_boundary_commit_guard__') {
      armed = false
      const tx = this.transaction as IDBTransaction & { _abort(name: string): void }
      request.addEventListener('success', () => tx._abort('QuotaExceededError'))
    }
    return request
  })
  return () => spy.mockRestore()
}

/** Sets the stored time of every kept change, which is readable and writable without any key. */
async function setStoredKeptAt(keptAt: number) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('silentsuite-kept-changes', 1)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('changes', 'readwrite')
    const store = tx.objectStore('changes')
    const all = store.getAll()
    all.onsuccess = () => { for (const change of all.result) store.put({ ...change, keptAt }) }
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
  db.close()
}

/** The kept changes as stored, read without any key. */
async function readStoredKeptChanges(): Promise<unknown[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('silentsuite-kept-changes', 1)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  const all = await new Promise<unknown[]>((resolve, reject) => {
    const request = db.transaction('changes', 'readonly').objectStore('changes').getAll()
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  db.close()
  return all
}

/** Puts kept changes back as they were stored. */
async function putStoredKeptChanges(changes: readonly unknown[]) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('silentsuite-kept-changes', 1)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('changes', 'readwrite')
    for (const change of changes) tx.objectStore('changes').put(change)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
  db.close()
}

/**
 * Holds a write on one IndexedDB store open, as storage that does not answer: every other
 * transaction on that store waits. Resolves to its release.
 */
async function holdStore(dbName: string, storeName: string): Promise<() => Promise<void>> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(dbName)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  let holding = true
  const tx = db.transaction(storeName, 'readwrite')
  const done = new Promise<void>((resolve) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => resolve()
  })
  const again = () => {
    if (holding) tx.objectStore(storeName).get('synthetic-none').onsuccess = again
  }
  again()
  return async () => {
    holding = false
    await done
    db.close()
  }
}

/** `work`, or 'still waiting' after `ms`: a test of a time limit fails by its assertion, not its own timeout. */
function within<T>(work: Promise<T>, ms = 2000): Promise<T | 'still waiting'> {
  return Promise.race([work, new Promise<'still waiting'>((resolve) => setTimeout(() => resolve('still waiting'), ms))])
}

/** Whether the replay lock can be taken now, as a replay in another tab would take it. */
async function lockIsFree(): Promise<boolean> {
  const release = await holdReplayLock('exclusive', 10)
  release?.()
  return release !== null
}

describe('kept changes (#1267)', () => {
  it('control: the recorder sees a request the SDK makes', async () => {
    const manager = (account as unknown as { getCollectionManager(): { list(type: string): Promise<unknown> } }).getCollectionManager()
    void manager.list('silentsuite.kept-change.v1').catch(() => undefined)
    await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0))
  })

  it('seals and opens a kept change without any request', async () => {
    // Restoring the account from its saved session is local too.
    const core = await import('@silentsuite/core')
    await core.restoreSession('', fixture.savedSyntheticAccount)
    expect(requests).toEqual([])
    const record = await queueHeldNote()
    const kept = await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    expect(kept.kept).toBe(1)
    // The kept record left the queue: it is only in the sealed copy now.
    expect(await getAll()).toEqual([])
    await endSessionLocally()
    await ensureFingerprint(fingerprint, getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    const restored = await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() })
    expect(restored).toEqual({ restored: 1, unreadable: 0, unreadableIds: [], changedIds: [] })
    expect(requests).toEqual([])
    // Back as the record it was, its payload sealed under the new envelope key.
    const [back] = await getAll()
    expect({ ...back, sealed: undefined }).toEqual({ ...record, sealed: undefined, keptId: expect.any(String) })
    const opened = await openQueuePayload(back!.sealed, `${fingerprint}|notes|note-1`, getAccountEpoch())
    expect(opened).toMatchObject({ kind: 'opened', plaintext: notePayload })
    expect(await readKeptChangesSummary()).toBeNull()
  })

  it('returns a connected-calendar intent bound to the server it was made for, also under another server URL', async () => {
    await ensureFingerprint(fingerprint, getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    const bindingFor = (serverUrl: string) => JSON.stringify([serverUrl, fingerprint, 'external-caldav-v1', 'calendar-1', 'event-1'])
    const sealed = await sealQueuePayload('synthetic intent', bindingFor(account.serverUrl), getAccountEpoch())
    const intent: QueueEntry = {
      id: 'intent-1', type: 'replica-intent', collectionType: 'calendar', collectionUid: 'calendar-1', itemUid: 'event-1',
      sealed: sealed!, createdAt: 1, retryCount: 0, status: 'pending', accountFingerprint: fingerprint,
    }
    await putKeptEntries([intent], { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
    expect((await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })).kept).toBe(1)
    await endSessionLocally()
    await ensureFingerprint(fingerprint, getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    // The same account signs in under another server URL.
    const moved: KeepingAccount = { serverUrl: 'https://moved.example.test', getCollectionManager: () => account.getCollectionManager() }

    expect((await restoreKeptChanges({ account: moved, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() })).restored).toBe(1)
    const [back] = await getAll()
    // It opens only for the server it was made for, as before it was kept: never sent to the other.
    expect(await openQueuePayload(back!.sealed, bindingFor(moved.serverUrl), getAccountEpoch())).toEqual({ kind: 'unreadable' })
    expect(await openQueuePayload(back!.sealed, bindingFor(account.serverUrl), getAccountEpoch())).toMatchObject({ kind: 'opened', plaintext: 'synthetic intent' })
  })

  it('stores nothing readable without the account key but the count, sizes and times', async () => {
    await queueHeldNote()
    // A content-free record keeps the display copy it replays from.
    await putItem({ itemUid: 'task-7', collectionType: 'tasks', collectionUid: 'list-7', content: 'SUMMARY:display copy only', lastModified: 7 }, getAccountEpoch())
    await putKeptEntries([{ id: 'update-7', type: 'update', collectionType: 'tasks', collectionUid: 'list-7', itemUid: 'task-7', createdAt: 1, retryCount: 0, status: 'pending', accountFingerprint: fingerprint }],
      { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true, now: 5_000 })
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('silentsuite-kept-changes')
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    const stored = await new Promise<Record<string, unknown>[]>((resolve) => {
      const req = db.transaction('changes').objectStore('changes').getAll()
      req.onsuccess = () => resolve(req.result as Record<string, unknown>[])
    })
    db.close()
    expect(stored).toHaveLength(2)
    for (const change of stored) {
      expect(Object.keys(change).sort()).toEqual(['accountFingerprint', 'id', 'keptAt', 'sealed', 'size'])
      expect(change.keptAt).toBe(5_000)
      const text = new TextDecoder('latin1').decode(change.sealed as Uint8Array)
      for (const secret of ['text only on this device', 'note-1', 'notebook-1', 'sealed-update', 'retry-exhausted', 'display copy only', 'task-7', 'list-7', 'update-7', account.serverUrl]) {
        expect(text).not.toContain(secret)
      }
    }
  })

  it('keeps the display copy a content-free record replays from', async () => {
    await ensureFingerprint(fingerprint, getAccountEpoch())
    await ensureEncryptedEnvelope(getAccountEpoch())
    await putItem({ itemUid: 'task-1', collectionType: 'tasks', collectionUid: 'list-1', content: 'BEGIN:VTODO', lastModified: 7 }, getAccountEpoch())
    const record: QueueEntry = { id: 'update-1', type: 'update', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-1', createdAt: 1, retryCount: 0, status: 'pending', accountFingerprint: fingerprint }
    await putKeptEntries([record], { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    await endSessionLocally()
    await ensureFingerprint(fingerprint, getAccountEpoch())
    await ensureEncryptedEnvelope(getAccountEpoch())
    expect(await getItemsByType('tasks')).toEqual([])
    await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() })
    expect(await getAll()).toEqual([{ ...record, keptId: expect.any(String) }])
    expect(await getItemsByType('tasks')).toEqual([{ itemUid: 'task-1', collectionType: 'tasks', collectionUid: 'list-1', content: 'BEGIN:VTODO', lastModified: 7 }])
  })

  it('never keeps a display copy cached for another account', async () => {
    await ensureFingerprint('another account', getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    await putItem({ itemUid: 'task-1', collectionType: 'tasks', collectionUid: 'list-1', content: 'SUMMARY:another account', lastModified: 7 }, getAccountEpoch())
    // The other account's copy is cached and opens with the stored key, so only the owner check leaves it out.
    expect(await getItemsByType('tasks')).toEqual([{ itemUid: 'task-1', collectionType: 'tasks', collectionUid: 'list-1', content: 'SUMMARY:another account', lastModified: 7 }])
    const update: QueueEntry = { id: 'update-1', type: 'update', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-1', createdAt: 1, retryCount: 0, status: 'pending', accountFingerprint: fingerprint }
    await putKeptEntries([update], { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
    expect((await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })).kept).toBe(1)
    await endSessionLocally()
    await ensureFingerprint(fingerprint, getAccountEpoch())
    await ensureEncryptedEnvelope(getAccountEpoch())
    await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() })
    expect(await getAll()).toEqual([{ ...update, keptId: expect.any(String) }])
    expect(await getItemsByType('tasks')).toEqual([])
  })

  it('never writes a returned display copy into a cache another account owns', async () => {
    await ensureFingerprint('another account', getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    const copy = { itemUid: 'task-1', collectionType: 'tasks', collectionUid: 'list-1', content: 'BEGIN:VTODO', lastModified: 7 }

    await expect(putKeptItems([copy], getAccountEpoch(), fingerprint)).rejects.toThrow('The local cache belongs to another account')

    expect(await getItemsByType('tasks')).toEqual([])
  })

  it('keeps only this account\'s records', async () => {
    await queueHeldNote()
    const other: QueueEntry = { id: 'other-1', type: 'delete', collectionType: 'tasks', itemUid: 'x', createdAt: 1, retryCount: 0, status: 'pending', accountFingerprint: 'another account' }
    await putKeptEntries([other], { accountEpoch: getAccountEpoch(), accountFingerprint: 'another account' })
    expect((await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })).kept).toBe(1)
    expect(await getAll()).toEqual([other])
  })

  it('stores nothing when the account boundary moves during the seal', async () => {
    await queueHeldNote()
    // Counts the seals made: none may be made once the boundary has moved.
    const created = vi.fn()
    const counting: KeepingAccount = {
      serverUrl: account.serverUrl,
      getCollectionManager: () => {
        const manager = account.getCollectionManager()
        return {
          create: (...args) => { created(); return manager.create(...args) },
          cacheSave: (collection) => manager.cacheSave(collection),
          cacheLoad: (bytes) => manager.cacheLoad(bytes),
        }
      },
    }
    let calls = 0
    // The third check, after the payload is opened, sees the boundary move.
    await expect(keepChanges({ account: counting, accountFingerprint: fingerprint, current: () => ++calls < 3 })).rejects.toThrow()
    expect(created).not.toHaveBeenCalled()
    expect(await readKeptChangesSummary()).toBeNull()
    expect(await getAll()).toHaveLength(1)
  })

  it('deletes the kept changes when another account signs in', async () => {
    await queueHeldNote()
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    await endSessionLocally()
    await ensureFingerprint('another account', getAccountEpoch())
    await ensureEncryptedEnvelope(getAccountEpoch())
    expect(await restoreKeptChanges({ account, accountFingerprint: 'another account', accountEpoch: getAccountEpoch() })).toEqual({ restored: 0, unreadable: 0, unreadableIds: [], changedIds: [] })
    expect(await readKeptChangesSummary()).toBeNull()
    expect(await getAll()).toEqual([])
  })

  it('deletes the kept changes of another account at its first start, even when that start cannot take the lock', async () => {
    await queueHeldNote()
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    await endSessionLocally()
    await ensureFingerprint('another account', getAccountEpoch())
    // A request that never ends holds the replay lock.
    const release = await holdReplayLock('shared')
    try {
      await expect(restoreKeptChanges({ account, accountFingerprint: 'another account', accountEpoch: getAccountEpoch(), lockWaitMs: 30 })).rejects.toThrow()
      expect(await readKeptChangesSummary()).toBeNull()
    } finally {
      release?.()
    }
  })

  it('deletes another account\'s kept changes when the cache cannot be checked', async () => {
    await queueHeldNote()
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    // No cache at all: this delete needs none.
    await endSessionLocally()
    expect((await readKeptChangesSummary())?.count).toBe(1)

    await deleteOtherKeptChanges('another account', getAccountEpoch())

    expect(await readKeptChangesSummary()).toBeNull()
  })

  it('keeps this account\'s kept changes when it deletes another account\'s', async () => {
    await queueHeldNote()
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    await endSessionLocally()

    await deleteOtherKeptChanges(fingerprint, getAccountEpoch())

    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
  })

  it('keeps and reports a change that does not open', async () => {
    await queueHeldNote()
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    // Damage the stored bytes: the copy no longer opens with the account key.
    const db = await new Promise<IDBDatabase>((resolve) => {
      const req = indexedDB.open('silentsuite-kept-changes')
      req.onsuccess = () => resolve(req.result)
    })
    await new Promise<void>((resolve) => {
      const tx = db.transaction('changes', 'readwrite')
      const store = tx.objectStore('changes')
      const req = store.getAll()
      req.onsuccess = () => {
        for (const change of req.result as { sealed: Uint8Array }[]) {
          change.sealed[change.sealed.length - 5] ^= 0xff
          store.put(change)
        }
      }
      tx.oncomplete = () => resolve()
    })
    db.close()
    await endSessionLocally()
    await ensureFingerprint(fingerprint, getAccountEpoch())
    await ensureEncryptedEnvelope(getAccountEpoch())
    expect(await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() })).toEqual({ restored: 0, unreadable: 1, unreadableIds: [expect.any(String)], changedIds: [] })
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(await getAll()).toEqual([])
  })

  it('returns a record whose payload did not open as held unreadable', async () => {
    const record = await queueHeldNote()
    // Its ciphertext no longer opens under any envelope key here.
    await putKeptEntries([{ ...record, sealed: { iv: Array(12).fill(1), ct: Array(40).fill(2) } }], { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    await endSessionLocally()
    await ensureFingerprint(fingerprint, getAccountEpoch())
    await ensureEncryptedEnvelope(getAccountEpoch())
    await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() })
    expect(await getAll()).toEqual([{ ...record, sealed: { iv: Array(12).fill(1), ct: Array(40).fill(2) }, held: 'unreadable', keptId: expect.any(String) }])
  })

  it('deletes kept changes after 30 days, and on Delete now', async () => {
    await queueHeldNote()
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true, now: 1_000 })
    expect(await readKeptChangesSummary(undefined, 1_000)).toEqual({ count: 1, keptUntil: 1_000 + KEPT_CHANGES_MS })
    await deleteExpiredKeptChanges(1_000 + KEPT_CHANGES_MS - 1)
    expect((await readKeptChangesSummary(undefined, 1_000))?.count).toBe(1)
    await deleteExpiredKeptChanges(1_000 + KEPT_CHANGES_MS)
    expect(await readKeptChangesSummary(undefined, 1_000)).toBeNull()

    await queueHeldNote('note-2')
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    await deleteKeptChanges()
    expect(await readKeptChangesSummary()).toBeNull()
  })

  it('deletes, and never returns, a change past 30 days by its sealed time whose stored time was moved', async () => {
    await queueHeldNote()
    const now = Date.now()
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true, now: now - KEPT_CHANGES_MS - 1_000 })
    await endSessionLocally()
    // Someone with write access to the browser profile makes it look kept just now.
    await setStoredKeptAt(now)
    expect((await readKeptChangesSummary(undefined, now))?.count).toBe(1)
    await ensureFingerprint(fingerprint, getAccountEpoch())
    await ensureEncryptedEnvelope(getAccountEpoch())

    expect(await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch(), now }))
      .toEqual({ restored: 0, unreadable: 0, unreadableIds: [], changedIds: [] })

    expect(await getAll()).toEqual([])
    expect(await readKeptChangesSummary(undefined, now)).toBeNull()
  })

  it('a return that a full disk stops is a storage failure, not an account change: the change stays kept', async () => {
    const record = await queueHeldNote()
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    await endSessionLocally()
    await ensureFingerprint(fingerprint, getAccountEpoch())
    await ensureEncryptedEnvelope(getAccountEpoch())
    const input = { account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() }
    const restoreAbort = abortNextQueueCommitAsFull()

    let err: unknown
    try {
      err = await restoreKeptChanges(input).catch((caught: unknown) => caught)
    } finally {
      restoreAbort()
    }

    // Taken for an account change, it would stop the start that called it, on every start.
    expect(err).not.toBeInstanceOf(AccountBoundaryChangedError)
    expect((err as DOMException).name).toBe('QuotaExceededError')
    expect(await getAll()).toEqual([])
    expect((await readKeptChangesSummary())?.count).toBe(1)
    // With room again, the next start returns it.
    expect((await restoreKeptChanges(input)).restored).toBe(1)
    expect((await getAll()).map((entry) => entry.id)).toEqual([record.id])
  })

  it('drops the kept copy of a record that finished while it was kept', async () => {
    const record = await queueHeldNote()
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }
    // The replay's acknowledgement deletes the record after it was read and sealed.
    hooks.beforeRemove = async () => { hooks.beforeRemove = null; await remove(record.id, guard) }
    expect(await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })).toEqual({ kept: 0, records: [] })
    // A kept copy would send it a second time after the next sign-in.
    expect(await readKeptChangesSummary()).toBeNull()
    expect(await getAll()).toEqual([])
  })

  it('drops that copy even when the first attempt to delete it fails', async () => {
    const record = await queueHeldNote()
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }
    const openCursor = IDBObjectStore.prototype.openCursor
    let failures = 0
    const spy = vi.spyOn(IDBObjectStore.prototype, 'openCursor').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['openCursor']>) {
      return openCursor.apply(this, args)
    })
    hooks.beforeRemove = async () => {
      hooks.beforeRemove = null
      await remove(record.id, guard)
      // The next delete in the kept store, the finished record's copy, fails once.
      spy.mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['openCursor']>) {
        if (this.transaction.db.name === 'silentsuite-kept-changes' && this.transaction.mode === 'readwrite' && failures === 0) {
          failures += 1
          throw new DOMException('synthetic failure', 'UnknownError')
        }
        return openCursor.apply(this, args)
      })
    }
    try {
      expect(await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })).toEqual({ kept: 0, records: [] })
    } finally {
      spy.mockRestore()
    }
    expect(failures).toBe(1)
    expect(await readKeptChangesSummary()).toBeNull()
  })

  it('reads the queue key once more when the first read fails, so the change still opens', async () => {
    const record = await queueHeldNote()
    const get = IDBObjectStore.prototype.get
    let failures = 0
    const spy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['get']>) {
      if (this.transaction.db.name === 'silentsuite-data-cache' && this.name === 'crypto' && failures === 0) {
        failures += 1
        throw new DOMException('synthetic failure', 'UnknownError')
      }
      return get.apply(this, args)
    })
    try {
      expect((await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })).kept).toBe(1)
    } finally {
      spy.mockRestore()
    }
    expect(failures).toBe(1)
    await endSessionLocally()
    await ensureFingerprint(fingerprint, getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    expect(await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() })).toEqual({ restored: 1, unreadable: 0, unreadableIds: [], changedIds: [] })
    const [back] = await getAll()
    expect({ ...back, sealed: undefined }).toEqual({ ...record, sealed: undefined, keptId: expect.any(String) })
    expect(await openQueuePayload(back!.sealed, `${fingerprint}|notes|note-1`, getAccountEpoch())).toMatchObject({ kind: 'opened', plaintext: notePayload })
  })

  it('leaves a record whose queue key cannot be read in the queue, keeps the rest, then reports it', async () => {
    await queueHeldNote('note-1')
    await queueHeldNote('note-2')
    // Kept in queue order: the first record's two key reads fail, the second's succeed.
    const [unread, readable] = await getAll()
    const failures = failKeyReads(2)
    try {
      await expect(keepChanges({ account, accountFingerprint: fingerprint, current: () => true })).rejects.toMatchObject({ name: 'KeptChangeKeyUnreadError' })
    } finally {
      failures.restore()
    }
    expect(failures.count).toBe(2)
    // Kept as ciphertext it could never open once its key goes: it stays queued, with the key.
    expect(await getAll()).toEqual([unread])
    expect(await openQueuePayload(unread.sealed, `${fingerprint}|notes|${unread.itemUid}`, getAccountEpoch())).toMatchObject({ kind: 'opened', plaintext: notePayload })
    // The other one is kept, and comes back.
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect((await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() })).restored).toBe(1)
    expect((await getAll()).map((record) => record.id)).toEqual([unread.id, readable.id])
  })

  it('leaves a record changed while it was kept in the queue, without its earlier copy, when its key then cannot be read', async () => {
    const record = await queueHeldNote()
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }
    const progressed = { ...record, rev: 2, retryCount: 1 }
    let failures: ReturnType<typeof failKeyReads> | null = null
    hooks.beforeRemove = async () => {
      hooks.beforeRemove = null
      await putKeptEntries([progressed], guard)
      failures = failKeyReads(2)
    }
    try {
      await expect(keepChanges({ account, accountFingerprint: fingerprint, current: () => true })).rejects.toMatchObject({ name: 'KeptChangeKeyUnreadError' })
    } finally {
      failures!.restore()
    }
    expect(failures!.count).toBe(2)
    expect(await getAll()).toEqual([progressed])
    expect(await readKeptChangesSummary()).toBeNull()
  })

  it('leaves a content-free record in the queue when the key of its display copy cannot be read', async () => {
    await queueHeldNote()
    await putItem({ itemUid: 'task-1', collectionType: 'tasks', collectionUid: 'list-1', content: 'BEGIN:VTODO', lastModified: 7 }, getAccountEpoch())
    const update: QueueEntry = { id: 'update-1', type: 'update', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-1', createdAt: 1, retryCount: 0, status: 'pending', accountFingerprint: fingerprint }
    // A delete replays without any display copy.
    const removal: QueueEntry = { id: 'delete-1', type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-2', createdAt: 1, retryCount: 0, status: 'pending', accountFingerprint: fingerprint }
    await putKeptEntries([update, removal], { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
    // Only the stored key: a new start has none in memory.
    await resetDataCache()
    const failures = failKeyReads(2)
    try {
      await expect(keepChanges({ account, accountFingerprint: fingerprint, current: () => true })).rejects.toMatchObject({ name: 'KeptChangeKeyUnreadError' })
    } finally {
      failures.restore()
    }
    expect(failures.count).toBe(2)
    expect(await getAll()).toEqual([update])
    // The held note and the delete are kept.
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(2)
  })

  it('reads the display copy key once more when the first read fails, so the copy is kept', async () => {
    await ensureFingerprint(fingerprint, getAccountEpoch())
    await ensureEncryptedEnvelope(getAccountEpoch())
    await putItem({ itemUid: 'task-1', collectionType: 'tasks', collectionUid: 'list-1', content: 'BEGIN:VTODO', lastModified: 7 }, getAccountEpoch())
    const update: QueueEntry = { id: 'update-1', type: 'update', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-1', createdAt: 1, retryCount: 0, status: 'pending', accountFingerprint: fingerprint }
    await putKeptEntries([update], { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
    await resetDataCache()
    const failures = failKeyReads(1)
    try {
      expect((await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })).kept).toBe(1)
    } finally {
      failures.restore()
    }
    expect(failures.count).toBe(1)
    await endSessionLocally()
    await ensureFingerprint(fingerprint, getAccountEpoch())
    await ensureEncryptedEnvelope(getAccountEpoch())
    await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() })
    expect(await getAll()).toEqual([{ ...update, keptId: expect.any(String) }])
    expect(await getItemsByType('tasks')).toEqual([{ itemUid: 'task-1', collectionType: 'tasks', collectionUid: 'list-1', content: 'BEGIN:VTODO', lastModified: 7 }])
  })

  it('leaves a record still queued as it is at a return, and deletes its older kept copy', async () => {
    const record = await queueHeldNote()
    expect((await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })).kept).toBe(1)
    // A keep that failed later left a newer form of the record in the queue.
    const newer = { ...record, retryCount: record.retryCount + 1 }
    await putKeptEntries([newer], { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
    expect(await getAll()).toEqual([newer])

    expect(await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() })).toEqual({ restored: 0, unreadable: 0, unreadableIds: [], changedIds: [] })
    expect(await getAll()).toEqual([newer])
    expect(await readKeptChangesSummary()).toBeNull()
  })

  it('leaves a content-free record still queued as it is at a return, with the display copy edited since', async () => {
    await ensureFingerprint(fingerprint, getAccountEpoch())
    await ensureEncryptedEnvelope(getAccountEpoch())
    await putItem({ itemUid: 'task-1', collectionType: 'tasks', collectionUid: 'list-1', content: 'SUMMARY:older', lastModified: 7 }, getAccountEpoch())
    const update: QueueEntry = { id: 'update-1', type: 'update', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-1', createdAt: 1, retryCount: 0, status: 'pending', accountFingerprint: fingerprint }
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }
    await putKeptEntries([update], guard)
    expect((await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })).kept).toBe(1)
    // Its removal did not commit, and an edit since changed only the display copy it replays from.
    await putKeptEntries([update], guard)
    await putItem({ itemUid: 'task-1', collectionType: 'tasks', collectionUid: 'list-1', content: 'SUMMARY:newer', lastModified: 8 }, getAccountEpoch())

    expect(await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() })).toEqual({ restored: 0, unreadable: 0, unreadableIds: [], changedIds: [] })
    expect(await getAll()).toEqual([update])
    expect(await getItemsByType('tasks')).toEqual([{ itemUid: 'task-1', collectionType: 'tasks', collectionUid: 'list-1', content: 'SUMMARY:newer', lastModified: 8 }])
    expect(await readKeptChangesSummary()).toBeNull()
  })

  it('replaces a record still queued in the same form with its kept copy, whose payload opens', async () => {
    const record = await queueHeldNote()
    expect((await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })).kept).toBe(1)
    // Its removal did not commit, and the envelope key that sealed it is gone.
    await putKeptEntries([record], { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
    await endSessionLocally()
    await ensureFingerprint(fingerprint, getAccountEpoch())
    await ensureEncryptedEnvelope(getAccountEpoch())
    expect(await openQueuePayload(record.sealed, `${fingerprint}|notes|note-1`, getAccountEpoch())).toEqual({ kind: 'unreadable' })

    expect(await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() })).toEqual({ restored: 1, unreadable: 0, unreadableIds: [], changedIds: [] })
    const [back] = await getAll()
    expect({ ...back, sealed: undefined }).toEqual({ ...record, sealed: undefined, keptId: expect.any(String) })
    expect(await openQueuePayload(back.sealed, `${fingerprint}|notes|note-1`, getAccountEpoch())).toMatchObject({ kind: 'opened', plaintext: notePayload })
  })

  it('replaces a record still queued with its kept copy beside another record of its item from the same keep', async () => {
    const record = await queueHeldNote()
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }
    const sibling: QueueEntry = { id: 'delete-note-1', type: 'delete', collectionType: 'notes', collectionUid: 'notebook-1', itemUid: 'note-1', createdAt: 101, retryCount: 0, status: 'pending', accountFingerprint: fingerprint }
    await putKeptEntries([sibling], guard)
    const copy = { itemUid: 'note-1', collectionType: 'notes', collectionUid: 'notebook-1', content: 'note display copy', lastModified: 7 }
    await putItem(copy, getAccountEpoch())
    expect((await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })).kept).toBe(2)
    // Their removal did not commit, and the envelope key that sealed the edit is gone.
    await putKeptEntries([record, sibling], guard)
    await endSessionLocally()
    await ensureFingerprint(fingerprint, getAccountEpoch())
    await ensureEncryptedEnvelope(getAccountEpoch())

    // The delete's copy goes and its record stays; the edit's copy replaces its record, which the
    // delete's record does not count as newer.
    expect(await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() })).toEqual({ restored: 1, unreadable: 0, unreadableIds: [], changedIds: [] })
    expect((await getAll()).map((queued) => queued.id)).toEqual([record.id, 'delete-note-1'])
    // Its item copy is put back too: no record queued since replays from a newer one.
    expect(await getItemsByType('notes')).toEqual([copy])
    expect(await readKeptChangesSummary()).toBeNull()
  })

  it('keeps a record again, as it is now, when it changed while it was kept', async () => {
    const record = await queueHeldNote()
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }
    const progressed = { ...record, rev: 2, retryCount: 1 }
    hooks.beforeRemove = async () => { hooks.beforeRemove = null; await putKeptEntries([progressed], guard) }
    const kept = await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    expect(kept.kept).toBe(1)
    expect((await readKeptChangesSummary())?.count).toBe(1)
    expect(await getAll()).toEqual([])
    await endSessionLocally()
    await ensureFingerprint(fingerprint, getAccountEpoch())
    await ensureEncryptedEnvelope(getAccountEpoch())
    await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() })
    const [back] = await getAll()
    expect({ ...back, sealed: undefined }).toEqual({ ...progressed, sealed: undefined, keptId: expect.any(String) })
  })

  it('stops after the round cap and drops the copies that could be stale', async () => {
    const record = await queueHeldNote()
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }
    let rounds = 0
    hooks.beforeRemove = async () => {
      rounds += 1
      await putKeptEntries([{ ...record, rev: 1 + rounds, retryCount: rounds }], guard)
    }
    await expect(keepChanges({ account, accountFingerprint: fingerprint, current: () => true })).rejects.toThrow('kept changing')
    expect(rounds).toBe(MAX_KEEP_ROUNDS)
    expect(await readKeptChangesSummary()).toBeNull()
    // Still queued: the session end then clears it as before.
    expect((await getAll()).map((entry) => entry.retryCount)).toEqual([MAX_KEEP_ROUNDS])
  })

  it('stops after the round cap and drops the copies that could be stale when the queue cannot be read afterward', async () => {
    const record = await queueHeldNote()
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }
    let rounds = 0
    let failedReads = 0
    hooks.beforeRemove = async () => {
      rounds += 1
      await putKeptEntries([{ ...record, rev: 1 + rounds, retryCount: rounds }], guard)
      // The next read of the queue is the one after the cap, which keeps items whole: it fails, so
      // only the cap's own drop removes the copies.
      if (rounds === MAX_KEEP_ROUNDS) {
        hooks.beforeGetAll = async () => { hooks.beforeGetAll = null; failedReads += 1; throw new Error('synthetic queue read failure') }
      }
    }
    await expect(keepChanges({ account, accountFingerprint: fingerprint, current: () => true })).rejects.toThrow('kept changing')
    expect(rounds).toBe(MAX_KEEP_ROUNDS)
    expect(failedReads).toBe(1)
    expect(await readKeptChangesSummary()).toBeNull()
    expect((await getAll()).map((entry) => entry.retryCount)).toEqual([MAX_KEEP_ROUNDS])
  })

  it('drops the copies when the kept records cannot be removed from the queue', async () => {
    await queueHeldNote()
    hooks.beforeRemove = async () => { hooks.beforeRemove = null; throw new Error('synthetic queue failure') }
    await expect(keepChanges({ account, accountFingerprint: fingerprint, current: () => true })).rejects.toThrow('synthetic queue failure')
    expect(await readKeptChangesSummary()).toBeNull()
    expect(await getAll()).toHaveLength(1)
  })

  it('drops the copy kept in an earlier round when a later round fails', async () => {
    const record = await queueHeldNote()
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }
    const progressed = { ...record, rev: 2, retryCount: 1 }
    hooks.beforeRemove = async () => { hooks.beforeRemove = null; await putKeptEntries([progressed], guard) }
    // The second round's seal fails.
    let seals = 0
    const failing: KeepingAccount = {
      serverUrl: account.serverUrl,
      getCollectionManager: () => {
        const manager = account.getCollectionManager()
        return {
          create: (...args) => {
            seals += 1
            if (seals > 1) throw new Error('synthetic seal failure')
            return manager.create(...args)
          },
          cacheSave: (collection) => manager.cacheSave(collection),
          cacheLoad: (bytes) => manager.cacheLoad(bytes),
        }
      },
    }
    await expect(keepChanges({ account: failing, accountFingerprint: fingerprint, current: () => true })).rejects.toThrow('synthetic seal failure')
    // The first round's copy is older than the record still queued; returned, it would replace it.
    expect(await readKeptChangesSummary()).toBeNull()
    expect(await getAll()).toEqual([progressed])
  })

  it('drops the copy kept in an earlier round when a later round fails and the queue cannot be read afterward', async () => {
    const record = await queueHeldNote()
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }
    const progressed = { ...record, rev: 2, retryCount: 1 }
    hooks.beforeRemove = async () => { hooks.beforeRemove = null; await putKeptEntries([progressed], guard) }
    let seals = 0
    let failedReads = 0
    const failing: KeepingAccount = {
      serverUrl: account.serverUrl,
      getCollectionManager: () => {
        const manager = account.getCollectionManager()
        return {
          create: (...args) => {
            seals += 1
            if (seals > 1) {
              // The next read of the queue is the one that keeps items whole: it fails too, so only the
              // failed round's own drop removes the earlier copy.
              hooks.beforeGetAll = async () => { hooks.beforeGetAll = null; failedReads += 1; throw new Error('synthetic queue read failure') }
              throw new Error('synthetic seal failure')
            }
            return manager.create(...args)
          },
          cacheSave: (collection) => manager.cacheSave(collection),
          cacheLoad: (bytes) => manager.cacheLoad(bytes),
        }
      },
    }
    await expect(keepChanges({ account: failing, accountFingerprint: fingerprint, current: () => true })).rejects.toThrow('synthetic seal failure')
    expect(seals).toBe(2)
    expect(failedReads).toBe(1)
    expect(await readKeptChangesSummary()).toBeNull()
    expect(await getAll()).toEqual([progressed])
  })

  it('puts an item\'s records kept in an earlier round back in the queue when a later round fails for another record of it', async () => {
    const record = await queueHeldNote()
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }
    // A second record of the same note, which changes while it is kept: the first round keeps only the edit.
    const removal: QueueEntry = { id: 'delete-note-1', type: 'delete', collectionType: 'notes', collectionUid: 'notebook-1', itemUid: 'note-1', createdAt: 200, retryCount: 0, status: 'pending', accountFingerprint: fingerprint }
    await putKeptEntries([removal], guard)
    const progressed = { ...removal, retryCount: 1 }
    hooks.beforeRemove = async () => { hooks.beforeRemove = null; await putKeptEntries([progressed], guard) }
    let seals = 0
    const failing: KeepingAccount = {
      serverUrl: account.serverUrl,
      getCollectionManager: () => {
        const manager = account.getCollectionManager()
        return {
          create: (...args) => {
            seals += 1
            if (seals > 2) throw new Error('synthetic seal failure')
            return manager.create(...args)
          },
          cacheSave: (collection) => manager.cacheSave(collection),
          cacheLoad: (bytes) => manager.cacheLoad(bytes),
        }
      },
    }
    await expect(keepChanges({ account: failing, accountFingerprint: fingerprint, current: () => true })).rejects.toThrow('synthetic seal failure')
    // The note is never split: the edit is queued again as it was, with the id of its copy, which a replay
    // deletes first, beside the delete as it is now, and nothing is kept.
    expect(await getAll()).toEqual([{ ...record, keptId: expect.any(String) }, progressed])
    expect(await readKeptChangesSummary()).toBeNull()
  })

  it('leaves an item\'s records kept in an earlier round kept, not queued again, when its session end no longer holds', async () => {
    await queueHeldNote()
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }
    const removal: QueueEntry = { id: 'delete-note-1', type: 'delete', collectionType: 'notes', collectionUid: 'notebook-1', itemUid: 'note-1', createdAt: 200, retryCount: 0, status: 'pending', accountFingerprint: fingerprint }
    await putKeptEntries([removal], guard)
    const progressed = { ...removal, retryCount: 1 }
    hooks.beforeRemove = async () => { hooks.beforeRemove = null; await putKeptEntries([progressed], guard) }
    // A Log out in another tab ends the session while the second round seals: it clears the queue itself.
    let holds = true
    let seals = 0
    const failing: KeepingAccount = {
      serverUrl: account.serverUrl,
      getCollectionManager: () => {
        const manager = account.getCollectionManager()
        return {
          create: (...args) => {
            seals += 1
            if (seals > 2) { holds = false; throw new AccountBoundaryChangedError() }
            return manager.create(...args)
          },
          cacheSave: (collection) => manager.cacheSave(collection),
          cacheLoad: (bytes) => manager.cacheLoad(bytes),
        }
      },
    }
    await expect(keepChanges({ account: failing, accountFingerprint: fingerprint, current: () => holds })).rejects.toBeInstanceOf(AccountBoundaryChangedError)
    // Queued again now, the edit would outlive the Log out that discards it: it stays kept instead.
    expect(await getAll()).toEqual([progressed])
    expect(await readKeptChangeIds(fingerprint)).toHaveLength(1)
  })

  it('puts an item\'s records kept in an earlier round back in the queue when a later record of it cannot be read', async () => {
    const record = await queueHeldNote()
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }
    const second = await sealQueuePayload(notePayload, `${fingerprint}|notes|note-1`, getAccountEpoch())
    const later: QueueEntry = { ...record, id: 'record-note-1-later', createdAt: 200, sealed: second!, rev: 2 }
    await putKeptEntries([later], guard)
    const progressed = { ...later, retryCount: 1 }
    let failures: ReturnType<typeof failKeyReads> | null = null
    hooks.beforeRemove = async () => {
      hooks.beforeRemove = null
      await putKeptEntries([progressed], guard)
      await resetDataCache()
      failures = failKeyReads(2)
    }
    try {
      await expect(keepChanges({ account, accountFingerprint: fingerprint, current: () => true })).rejects.toMatchObject({ name: 'KeptChangeKeyUnreadError' })
    } finally {
      failures!.restore()
    }
    expect(await getAll()).toEqual([{ ...record, keptId: expect.any(String) }, progressed])
    expect(await readKeptChangesSummary()).toBeNull()
  })

  it('takes a returned record out of the queue again when its kept copy cannot be deleted', async () => {
    await queueHeldNote()
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    await endSessionLocally()
    await ensureFingerprint(fingerprint, getAccountEpoch())
    await ensureEncryptedEnvelope(getAccountEpoch())
    const openCursor = IDBObjectStore.prototype.openCursor
    const spy = vi.spyOn(IDBObjectStore.prototype, 'openCursor').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['openCursor']>) {
      if (this.name === 'changes' && this.transaction.mode === 'readwrite') throw new DOMException('synthetic failure', 'UnknownError')
      return openCursor.apply(this, args)
    })
    try {
      await expect(restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() })).rejects.toBeDefined()
    } finally {
      spy.mockRestore()
    }
    // Sent now and returned again at the next start, it would be sent twice.
    expect(await getAll()).toEqual([])
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
  })

  it('lists and discards only the changes that did not open', async () => {
    const now = Date.now()
    await queueHeldNote('note-1')
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true, now: now - 2_000 })
    await queueHeldNote('note-2')
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true, now: now - 1_000 })
    // The first one kept no longer opens.
    const db = await new Promise<IDBDatabase>((resolve) => {
      const req = indexedDB.open('silentsuite-kept-changes')
      req.onsuccess = () => resolve(req.result)
    })
    await new Promise<void>((resolve) => {
      const tx = db.transaction('changes', 'readwrite')
      const store = tx.objectStore('changes')
      const req = store.getAll()
      req.onsuccess = () => {
        const first = (req.result as { keptAt: number; sealed: Uint8Array }[]).find((change) => change.keptAt === now - 2_000)!
        first.sealed[first.sealed.length - 5] ^= 0xff
        store.put(first)
      }
      tx.oncomplete = () => resolve()
    })
    db.close()
    // No envelope key yet: the second, readable one is not tried and stays kept.
    await endSessionLocally()
    await ensureFingerprint(fingerprint, getAccountEpoch())
    const result = await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() })
    expect(result).toEqual({ restored: 0, unreadable: 1, unreadableIds: [expect.any(String)], changedIds: [] })

    await reportUnreadableKeptChanges(fingerprint, result.unreadableIds)
    expect(useKeptChangesStore.getState().unreadable?.summary.count).toBe(1)
    await discardUnreadableKeptChanges(fingerprint)

    expect(useKeptChangesStore.getState().unreadable).toBeNull()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
  })

  it('tells the sign-in page the wider loss: deleted changes are not narrowed to note text', () => {
    reportNotKept('changes')
    reportNotKept('note-text')
    expect(useKeptChangesStore.getState().notKept).toBe('changes')
    reportNotKept(null)
    reportNotKept('note-text')
    expect(useKeptChangesStore.getState().notKept).toBe('note-text')
  })

  it('counts as unreadable a kept change that opens but holds something else', async () => {
    const manager = account.getCollectionManager()
    const contents = [
      'not JSON',
      // Another account's record, with a valid keep time, so only its fingerprint makes it unreadable.
      JSON.stringify({ v: 1, keptAt: Date.now(), record: { id: 'x', type: 'delete', collectionType: 'tasks', accountFingerprint: 'another account' } }),
      // This account's record, sealed without the time it was kept: its 30 days cannot be told.
      JSON.stringify({ v: 1, record: { id: 'y', type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-y', createdAt: 1, retryCount: 0, status: 'pending', accountFingerprint: fingerprint } }),
      // This account's record, with a revision that is not one: it could never be checked.
      JSON.stringify({ v: 1, keptAt: Date.now(), etag: 5, record: { id: 'z', type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-z', createdAt: 1, retryCount: 0, status: 'pending', accountFingerprint: fingerprint } }),
    ]
    const sealed = await Promise.all(contents.map(async (text) => manager.cacheSave(await manager.create('silentsuite.kept-change.v1', {}, new TextEncoder().encode(text)))))
    const db = await new Promise<IDBDatabase>((resolve) => {
      const req = indexedDB.open('silentsuite-kept-changes', 1)
      req.onupgradeneeded = () => req.result.createObjectStore('changes', { keyPath: 'id' })
      req.onsuccess = () => resolve(req.result)
    })
    await new Promise<void>((resolve) => {
      const tx = db.transaction('changes', 'readwrite')
      sealed.forEach((bytes, index) => tx.objectStore('changes').put({ id: `odd-${index}`, accountFingerprint: fingerprint, keptAt: Date.now(), size: bytes.byteLength, sealed: bytes }))
      tx.oncomplete = () => resolve()
    })
    db.close()
    await ensureFingerprint(fingerprint, getAccountEpoch())
    await ensureEncryptedEnvelope(getAccountEpoch())

    expect(await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() }))
      .toEqual({ restored: 0, unreadable: 4, unreadableIds: ['odd-0', 'odd-1', 'odd-2', 'odd-3'], changedIds: [] })
    expect(await getAll()).toEqual([])
  })
})

describe('kept changes and replays in this browser (#1267)', () => {
  const taskDelete = (id: string): QueueEntry => ({ id, type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: `task-${id}`, createdAt: 1, retryCount: 0, status: 'pending', accountFingerprint: fingerprint })

  /** A replay whose first send waits until `finish` is called. */
  function startReplay() {
    const sent: string[] = []
    let finish!: () => void
    const first = new Promise<void>((resolve) => { finish = resolve })
    const done = replay(async (entry) => {
      sent.push(entry.id)
      if (sent.length === 1) await first
      return { remoteMutationConfirmed: true } satisfies ConfirmedRemoteMutation
    }, { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
    return { sent, finish, done }
  }

  it('returns a kept note edit and a held record of the same note together: the edit replays once, the held text stays held', async () => {
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }
    const binding = `${fingerprint}|notes|note-1`
    // An offline edit of note-1, then text of the same note held later, as a later session end holds it.
    await ensureFingerprint(fingerprint, getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    const sealedEdit = await sealQueuePayload(notePayload.replace('text only on this device', 'queued offline edit'), binding, getAccountEpoch())
    expect(sealedEdit).not.toBeNull()
    await putKeptEntries([{
      id: 'record-edit', type: 'sealed-update', collectionType: 'notes', collectionUid: 'notebook-1', itemUid: 'note-1',
      sealed: sealedEdit!, rev: 1, createdAt: 50, retryCount: 0, status: 'pending', accountFingerprint: fingerprint,
    }], guard)
    await queueHeldNote()
    expect((await getAll()).map((record) => [record.id, record.held ?? null])).toEqual([['record-edit', null], ['record-note-1', 'retry-exhausted']])
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    expect([(await readKeptChangesSummary(fingerprint))?.count, (await getAll()).length]).toEqual([2, 0])
    await endSessionLocally()
    await ensureFingerprint(fingerprint, getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)

    expect(await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() }))
      .toEqual({ restored: 2, unreadable: 0, unreadableIds: [], changedIds: [] })
    const sent: string[] = []
    const send = async (entry: QueueEntry) => {
      sent.push(entry.id)
      return { remoteMutationConfirmed: true } satisfies ConfirmedRemoteMutation
    }
    await replay(send, guard)
    await replay(send, guard)

    // The edit is sent once; the held text is not sent, and stays for the editor to resolve against it.
    expect(sent).toEqual(['record-edit'])
    const left = await getAll()
    expect(left.map((record) => [record.id, record.held ?? null])).toEqual([['record-note-1', 'retry-exhausted']])
    const opened = await openQueuePayload(left[0]!.sealed!, binding)
    expect(opened.kind === 'opened' ? JSON.parse(opened.plaintext).body.content : opened.kind).toBe('text only on this device')
    expect(await readKeptChangesSummary(fingerprint)).toBeNull()
  })

  it('waits for a record being sent, so it is not kept and sent again', async () => {
    await putKeptEntries([taskDelete('a')], { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
    const replaying = startReplay()
    await vi.waitFor(() => expect(replaying.sent).toEqual(['a']))

    const keeping = keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(await getAll()).toHaveLength(1)
    replaying.finish()
    await replaying.done

    expect(await keeping).toEqual({ kept: 0, records: [] })
    expect(await readKeptChangesSummary()).toBeNull()
  })

  it('skips a record kept after the replay read the queue', async () => {
    await putKeptEntries([taskDelete('a'), taskDelete('b')], { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
    const replaying = startReplay()
    await vi.waitFor(() => expect(replaying.sent).toEqual(['a']))

    const keeping = keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    replaying.finish()
    await replaying.done

    expect((await keeping).kept).toBe(1)
    // Sent now and returned at the next sign-in, it would be sent twice.
    expect(replaying.sent).toEqual(['a'])
    expect((await readKeptChangesSummary())?.count).toBe(1)
  })

  it('returns each kept change once when two tabs start at the same time', async () => {
    await queueHeldNote()
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    await endSessionLocally()
    await ensureFingerprint(fingerprint, getAccountEpoch())
    await ensureEncryptedEnvelope(getAccountEpoch())
    const input = { account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() }

    const [one, two] = await Promise.all([restoreKeptChanges(input), restoreKeptChanges(input)])

    expect(one.restored + two.restored).toBe(1)
    expect(await getAll()).toHaveLength(1)
  })

  it('keeps nothing when a replay holds on too long: the record it may be sending stays queued', async () => {
    await queueHeldNote()
    // A request that never ends holds the replay lock.
    const release = await holdReplayLock('shared')
    try {
      await expect(keepChanges({ account, accountFingerprint: fingerprint, current: () => true, lockWaitMs: 30 }))
        .rejects.toBeInstanceOf(ReplayLockNotGrantedError)
      expect([await readKeptChangesSummary(), (await getAll()).length]).toEqual([null, 1])
    } finally {
      release?.()
    }
  })

  it('returns nothing when a replay holds on too long: they stay kept and return at the next start', async () => {
    await queueHeldNote()
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    await endSessionLocally()
    await ensureFingerprint(fingerprint, getAccountEpoch())
    await ensureEncryptedEnvelope(getAccountEpoch())
    const input = { account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch(), lockWaitMs: 30 }
    const release = await holdReplayLock('shared')
    try {
      await expect(restoreKeptChanges(input)).rejects.toBeInstanceOf(ReplayLockNotGrantedError)
      expect([(await readKeptChangesSummary())?.count, (await getAll()).length]).toEqual([1, 0])
    } finally {
      release?.()
    }
    expect(await restoreKeptChanges(input)).toEqual({ restored: 1, unreadable: 0, unreadableIds: [], changedIds: [] })
  })

  it('without Web Locks, keeps changes and never returns them in that browser', async () => {
    uninstallLocks()
    await queueHeldNote()
    expect((await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })).kept).toBe(1)
    await endSessionLocally()
    await ensureFingerprint(fingerprint, getAccountEpoch())
    await ensureEncryptedEnvelope(getAccountEpoch())

    expect(await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() }))
      .toEqual({ restored: 0, unreadable: 0, unreadableIds: [], changedIds: [] })
    expect([(await readKeptChangesSummary())?.count, (await getAll()).length]).toEqual([1, 0])
  })

  it('without Web Locks, a start still deletes another account\'s kept changes and expired ones', async () => {
    const other = { accountEpoch: getAccountEpoch(), accountFingerprint: 'another account' }
    await putKeptEntries([{ ...taskDelete('o'), accountFingerprint: other.accountFingerprint }], other)
    await keepChanges({ account, accountFingerprint: other.accountFingerprint, current: () => true })
    await queueHeldNote()
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true, now: Date.now() - KEPT_CHANGES_MS - 1 })
    await queueHeldNote('note-2')
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    expect(await readStoredKeptChanges()).toHaveLength(3)
    uninstallLocks()
    await endSessionLocally()
    await ensureFingerprint(fingerprint, getAccountEpoch())
    await ensureEncryptedEnvelope(getAccountEpoch())

    expect(await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() }))
      .toEqual({ restored: 0, unreadable: 0, unreadableIds: [], changedIds: [] })
    // Only this account's, still within 30 days, stays.
    expect(await readStoredKeptChanges()).toEqual([expect.objectContaining({ accountFingerprint: fingerprint })])
  })

  it('a returned record names its kept change, and a replay that deletes that copy first leaves none to return again', async () => {
    await queueHeldNote()
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    await endSessionLocally()
    await ensureFingerprint(fingerprint, getAccountEpoch())
    await ensureEncryptedEnvelope(getAccountEpoch())
    const stored = await readStoredKeptChanges()
    const input = { account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() }
    expect((await restoreKeptChanges(input)).restored).toBe(1)
    const [record] = await getAll()
    expect(record).toMatchObject({ keptId: (stored[0] as { id: string }).id })
    // The tab closed after queueing the record and before deleting its copy: the next return deletes it.
    await putStoredKeptChanges(stored)
    expect(await restoreKeptChanges(input)).toEqual({ restored: 0, unreadable: 0, unreadableIds: [], changedIds: [] })
    expect([await readKeptChangesSummary(), await getAll()]).toEqual([null, [record]])

    // Again, and this time a replay comes first: it deletes the copy before it sends the record,
    // then the record leaves the queue.
    await putStoredKeptChanges(stored)
    expect((await readKeptChangesSummary())?.count).toBe(1)
    await dropReturnedKeptChange(record!.keptId!)
    await remove(record!.id)

    expect(await readKeptChangesSummary()).toBeNull()
    expect(await restoreKeptChanges(input)).toEqual({ restored: 0, unreadable: 0, unreadableIds: [], changedIds: [] })
    expect(await getAll()).toEqual([])
  })

  it('a keep whose storage step does not end fails at once and holds the lock until that step ends, then keeps nothing', async () => {
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }
    await putKeptEntries([taskDelete('a')], guard)
    let finish!: () => void
    const stalled = new Promise<void>((resolve) => { finish = resolve })
    let removing = false
    hooks.beforeRemove = () => {
      removing = true
      return stalled
    }

    await expect(within(keepChanges({ account, accountFingerprint: fingerprint, current: () => true, storageStepMs: 500 })))
      .rejects.toBeInstanceOf(StorageStepTimeoutError)
    // The step past its time is the one taking the records out of the queue.
    expect(removing).toBe(true)
    // The slow step may still take records out of the queue: no replay sends one meanwhile.
    expect(await lockIsFree()).toBe(false)

    hooks.beforeRemove = null
    finish()
    await vi.waitFor(async () => expect(await lockIsFree()).toBe(true))
    expect([await readKeptChangesSummary(), (await getAll()).map((record) => record.id)]).toEqual([null, ['a']])
  })

  it('a keep under the hold of a session end, whose storage step does not end, holds the queue past the release of that hold until the step ends', async () => {
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }
    await putKeptEntries([taskDelete('a')], guard)
    let finish!: () => void
    const stalled = new Promise<void>((resolve) => { finish = resolve })
    let removing = false
    hooks.beforeRemove = () => {
      removing = true
      return stalled
    }
    const hold = await holdQueueForSessionEnd(fingerprint, 1000)
    expect(hold).not.toBeNull()

    await expect(within(keepChanges({ account, accountFingerprint: fingerprint, current: () => true, storageStepMs: 500, hold: hold! })))
      .rejects.toBeInstanceOf(StorageStepTimeoutError)
    expect(removing).toBe(true)
    // The session end lets go at once; the slow step may still take records out of the queue.
    hold!.release()
    expect(await lockIsFree()).toBe(false)

    hooks.beforeRemove = null
    finish()
    await vi.waitFor(async () => expect(await lockIsFree()).toBe(true))
  })

  it('a return whose storage step does not end fails at once and leaves the change kept for the next start', async () => {
    await queueHeldNote()
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    await endSessionLocally()
    await ensureFingerprint(fingerprint, getAccountEpoch())
    await ensureEncryptedEnvelope(getAccountEpoch())
    const input = { account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() }
    let finish!: () => void
    const stalled = new Promise<void>((resolve) => { finish = resolve })
    let putting = false
    hooks.beforePut = () => {
      putting = true
      return stalled
    }

    await expect(within(restoreKeptChanges({ ...input, storageStepMs: 500 }))).rejects.toBeInstanceOf(StorageStepTimeoutError)
    // The step past its time is the one putting the record back in the queue.
    expect(putting).toBe(true)
    expect(await lockIsFree()).toBe(false)

    hooks.beforePut = null
    finish()
    await vi.waitFor(async () => expect(await lockIsFree()).toBe(true))
    expect([(await readKeptChangesSummary())?.count, (await getAll()).length]).toEqual([1, 0])
    expect((await restoreKeptChanges(input)).restored).toBe(1)
  })

  it('a start whose read of kept changes does not answer fails at once, and so does deleting another account\'s', async () => {
    await queueHeldNote()
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    await endSessionLocally()
    await ensureFingerprint(fingerprint, getAccountEpoch())
    await ensureEncryptedEnvelope(getAccountEpoch())
    const input = { account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() }
    const release = await holdStore('silentsuite-kept-changes', 'changes')
    try {
      await expect(within(restoreKeptChanges({ ...input, storageStepMs: 500 }))).rejects.toBeInstanceOf(StorageStepTimeoutError)
      await expect(within(deleteOtherKeptChanges(fingerprint, getAccountEpoch(), Date.now(), 500))).rejects.toBeInstanceOf(StorageStepTimeoutError)
    } finally {
      await release()
    }
    expect((await restoreKeptChanges(input)).restored).toBe(1)
  })

  it('a keep whose read of a payload key does not answer fails at once and keeps nothing', async () => {
    await queueHeldNote()
    const release = await holdStore('silentsuite-data-cache', 'crypto')
    try {
      await expect(within(keepChanges({ account, accountFingerprint: fingerprint, current: () => true, storageStepMs: 500 })))
        .rejects.toBeInstanceOf(StorageStepTimeoutError)
    } finally {
      await release()
    }
    await vi.waitFor(async () => expect(await lockIsFree()).toBe(true))
    expect([await readKeptChangesSummary(), (await getAll()).length]).toEqual([null, 1])
  })

  it('a replay waits a bounded time for a keep or return in another tab, then stops without sending', async () => {
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }
    await putKeptEntries([taskDelete('a')], guard)
    // A keep or return in another tab that never ends holds the lock exclusively.
    const release = await holdReplayLock('exclusive')
    try {
      const sent: string[] = []
      const replaying = replay(async (entry) => {
        sent.push(entry.id)
        return { remoteMutationConfirmed: true } satisfies ConfirmedRemoteMutation
      }, guard, 30)
      const waited = new Promise((resolve) => setTimeout(() => resolve('still waiting for the lock'), 1000))
      expect(await Promise.race([replaying, waited])).toEqual([])
      expect(sent).toEqual([])
    } finally {
      release?.()
    }
    expect(await getAll()).toMatchObject([{ id: 'a', retryCount: 0, status: 'pending' }])
  })

  it('a replay that cannot read whether a record is still queued sends nothing and spends no retry', async () => {
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }
    await putKeptEntries([taskDelete('a')], guard)
    const get = IDBObjectStore.prototype.get
    let failures = 0
    const spy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['get']>) {
      if (this.transaction.db.name === 'silentsuite-offline-queue' && args[0] === 'a' && failures === 0) {
        failures += 1
        throw new DOMException('synthetic failure', 'UnknownError')
      }
      return get.apply(this, args)
    })
    const sent: string[] = []
    let results
    // Online, as in a browser: Node has no navigator.onLine, so replay would take any error as offline.
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true })
    try {
      results = await replay(async (entry) => {
        sent.push(entry.id)
        return { remoteMutationConfirmed: true } satisfies ConfirmedRemoteMutation
      }, guard)
    } finally {
      spy.mockRestore()
      delete (navigator as { onLine?: unknown }).onLine
    }

    expect(failures).toBe(1)
    expect(sent).toEqual([])
    expect(results).toEqual([expect.objectContaining({ success: false })])
    expect(await getAll()).toMatchObject([{ id: 'a', retryCount: 0, status: 'pending' }])
  })

  it('takes no lock at a start with nothing kept', async () => {
    // A request that never ends holds the replay lock.
    const release = await holdReplayLock('shared')
    try {
      expect(await readKeptChangesSummary()).toBeNull()
      const input = { account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() }
      const waited = new Promise((resolve) => setTimeout(() => resolve('waited for the lock'), 1000))
      expect(await Promise.race([restoreKeptChanges(input), waited])).toEqual({ restored: 0, unreadable: 0, unreadableIds: [], changedIds: [] })
    } finally {
      release?.()
    }
  })
})

describe('Delete now (#1267)', () => {
  it('waits for a return holding the replay lock, then counts only what it deleted', async () => {
    await queueHeldNote()
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    const ids = await readKeptChangeIds(fingerprint)
    // A sign-in in another tab is returning them: it holds the exclusive lock.
    const release = await holdReplayLock('exclusive', 1000)
    const deleting = deleteKeptChangesNow(ids, 2000)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    await deleteKeptChanges()
    release!()

    // That return took them: none was deleted here, and none is left.
    expect(await deleting).toBe(0)
    expect(await readKeptChangesSummary()).toBeNull()
  })

  it('deletes the kept changes the notice counted and counts them', async () => {
    await queueHeldNote()
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    expect(await deleteKeptChangesNow(await readKeptChangeIds(fingerprint))).toBe(1)
    expect(await readKeptChangesSummary()).toBeNull()
  })

  it('leaves a change kept after the notice counted, which the confirmation never showed', async () => {
    await queueHeldNote()
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    const counted = await readKeptChangeIds(fingerprint)
    // A session end in another tab keeps one more while this one asks.
    await queueHeldNote('note-2')
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })

    expect(await deleteKeptChangesNow(counted)).toBe(1)
    const left = await readKeptChangeIds(fingerprint)
    expect(left).toHaveLength(1)
    expect(counted).not.toContain(left[0])
  })

  it('deletes nothing when the replay lock is not granted in time', async () => {
    await queueHeldNote()
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    const release = await holdReplayLock('exclusive', 1000)
    try {
      await expect(deleteKeptChangesNow(await readKeptChangeIds(fingerprint), 30)).rejects.toBeInstanceOf(ReplayLockNotGrantedError)
    } finally {
      release!()
    }
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
  })
})

describe('kept changes to items that changed on the server since (#1267)', () => {
  const record = (id: string, type: QueueEntry['type'], extra: Partial<QueueEntry> = {}): QueueEntry => ({
    id, type, collectionType: 'tasks', collectionUid: 'list-1', itemUid: `task-${id}`, createdAt: 1, retryCount: 0, status: 'pending', accountFingerprint: fingerprint, ...extra,
  })
  const edit = (id: string) => record(id, 'update')
  const drop = (id: string) => record(id, 'delete')
  const move = (id: string) => record(id, 'move', { targetCollectionUid: 'list-2' })
  const create = (id: string) => record(id, 'create', { itemUid: undefined, tempId: `temp-${id}` })
  const guard = () => ({ accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
  const input = () => ({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() })

  /** A session end, then a start of the same account whose cache and envelope key are ready. */
  async function startAgain() {
    await endSessionLocally()
    await ensureFingerprint(fingerprint, getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
  }

  beforeEach(() => {
    useKeptChangesStore.setState({ unreadable: null, changed: null })
  })

  it('returns a kept edit, delete or move while the server still holds the revision it was kept with', async () => {
    await putKeptEntries([edit('a'), drop('b'), move('c')], guard())
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true, etagOf: (itemUid) => `rev-${itemUid}` })
    await startAgain()
    const asked: string[] = []
    const result = await restoreKeptChanges({ ...input(), itemRevision: async (kept) => {
      asked.push(kept.itemUid!)
      return `rev-${kept.itemUid}`
    } })

    expect(result).toEqual({ restored: 3, unreadable: 0, unreadableIds: [], changedIds: [] })
    expect(asked.sort()).toEqual(['task-a', 'task-b', 'task-c'])
    expect((await getAll()).map((queued) => queued.id).sort()).toEqual(['a', 'b', 'c'])
  })

  it('returns no change of an item while another change of that item stays kept', async () => {
    await putKeptEntries([edit('a'), record('b', 'delete', { itemUid: 'task-a', createdAt: 2 }), edit('c')], guard())
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true, etagOf: (itemUid) => `rev-${itemUid}` })
    await startAgain()
    // The edit's read fails and the delete's, of the same item, would pass: neither is sent, so the
    // delete never goes before the edit made first.
    const first = await restoreKeptChanges({ ...input(), itemRevision: async (kept) => {
      if (kept.id === 'a') throw new Error('Synthetic read failure')
      return `rev-${kept.itemUid}`
    } })

    expect([first.restored, first.changedIds]).toEqual([1, []])
    expect((await getAll()).map((queued) => queued.id)).toEqual(['c'])
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(2)
    // A start whose reads all pass returns both.
    expect((await restoreKeptChanges({ ...input(), itemRevision: async (kept) => `rev-${kept.itemUid}` })).restored).toBe(2)
    expect((await getAll()).map((queued) => queued.id).sort()).toEqual(['a', 'b', 'c'])
  })

  it('keeps a kept edit of an item that has a newer queued record, never sent, and leaves that record and its item copy', async () => {
    await putItem({ itemUid: 'task-a', collectionType: 'tasks', collectionUid: 'list-1', content: 'SUMMARY:older', lastModified: 7 }, getAccountEpoch())
    await putKeptEntries([edit('a')], guard())
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true, etagOf: (itemUid) => `rev-${itemUid}` })
    await startAgain()
    // The edit stayed kept at a start, and the item was edited again since: a new record, and the
    // newer copy that record replays from.
    const newer = record('n', 'update', { itemUid: 'task-a', createdAt: Date.now() + 1 })
    await putKeptEntries([newer], guard())
    await putItem({ itemUid: 'task-a', collectionType: 'tasks', collectionUid: 'list-1', content: 'SUMMARY:newer', lastModified: 8 }, getAccountEpoch())

    // The server still holds the revision it was kept with: only the queued record shows the item changed
    // since, here. That record replaces the kept edit, which waits, never sent, until it is sent.
    expect(await restoreKeptChanges({ ...input(), itemRevision: async (kept) => `rev-${kept.itemUid}` }))
      .toEqual({ restored: 0, unreadable: 0, unreadableIds: [], changedIds: [] })
    expect(await getAll()).toEqual([newer])
    expect(await getItemsByType('tasks')).toEqual([{ itemUid: 'task-a', collectionType: 'tasks', collectionUid: 'list-1', content: 'SUMMARY:newer', lastModified: 8 }])
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)

    await remove('n', guard())
    expect((await restoreKeptChanges({ ...input(), itemRevision: async (kept) => `rev-${kept.itemUid}` })).restored).toBe(0)
    expect(await getAll()).toEqual([])
    expect(await readKeptChangesSummary(fingerprint)).toBeNull()
  })

  it('keeps a kept edit, never sent, while the newer queued record of its item failed, and deletes it once that record was sent', async () => {
    await putKeptEntries([edit('a')], guard())
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true, etagOf: (itemUid) => `rev-${itemUid}` })
    await startAgain()
    const newer = record('n', 'update', { itemUid: 'task-a', createdAt: Date.now() + 1, status: 'failed', retryCount: 3 })
    await putKeptEntries([newer], guard())
    const readable = async () => (await readKeptChangesSummary(fingerprint))?.count

    // Discarding the failed record later must not lose both: the edit stays kept, and nothing returns.
    expect(await restoreKeptChanges({ ...input(), itemRevision: async (kept) => `rev-${kept.itemUid}` }))
      .toEqual({ restored: 0, unreadable: 0, unreadableIds: [], changedIds: [] })
    expect(await getAll()).toEqual([newer])
    expect(await readable()).toBe(1)
    // The mark is sealed: nothing new is readable without the key.
    expect(Object.keys((await readStoredKeptChanges())[0]).sort()).toEqual(['accountFingerprint', 'id', 'keptAt', 'sealed', 'size'])
    // Still failed at the next start: it still waits.
    expect((await restoreKeptChanges({ ...input(), itemRevision: async (kept) => `rev-${kept.itemUid}` })).restored).toBe(0)
    expect(await readable()).toBe(1)

    // Retried and sent: the newer record replaced it, so the kept edit is deleted, never sent.
    await remove('n')
    expect(await restoreKeptChanges({ ...input(), itemRevision: async (kept) => `rev-${kept.itemUid}` }))
      .toEqual({ restored: 0, unreadable: 0, unreadableIds: [], changedIds: [] })
    expect(await getAll()).toEqual([])
    expect(await readKeptChangesSummary(fingerprint)).toBeNull()
  })

  it('keeps a kept delete while the newer queued record of its item is held, and deletes it once that record is discarded', async () => {
    await putKeptEntries([drop('b')], guard())
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true, etagOf: (itemUid) => `rev-${itemUid}` })
    await startAgain()
    const newer = record('n', 'update', { itemUid: 'task-b', createdAt: Date.now() + 1, held: 'base-changed' })
    await putKeptEntries([newer], guard())

    expect((await restoreKeptChanges({ ...input(), itemRevision: async (kept) => `rev-${kept.itemUid}` })).restored).toBe(0)
    expect(await getAll()).toEqual([newer])
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)

    // Discarded on purpose: the kept delete goes too, never sent.
    await remove('n')
    expect((await restoreKeptChanges({ ...input(), itemRevision: async (kept) => `rev-${kept.itemUid}` })).restored).toBe(0)
    expect(await getAll()).toEqual([])
    expect(await readKeptChangesSummary(fingerprint)).toBeNull()
  })

  it('keeps a waiting kept edit while the newer queued record of its item is pending again, and deletes it once that record was sent', async () => {
    await putKeptEntries([edit('a')], guard())
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true, etagOf: (itemUid) => `rev-${itemUid}` })
    await startAgain()
    const newer = record('n', 'update', { itemUid: 'task-a', createdAt: Date.now() + 1, status: 'failed', retryCount: 3 })
    await putKeptEntries([newer], guard())
    expect((await restoreKeptChanges({ ...input(), itemRevision: async (kept) => `rev-${kept.itemUid}` })).restored).toBe(0)
    const retried = { ...newer, status: 'pending' as const, retryCount: 0 }
    await putKeptEntries([retried], guard())

    // Retried, it may fail again: the kept edit waits until it leaves the queue.
    expect((await restoreKeptChanges({ ...input(), itemRevision: async (kept) => `rev-${kept.itemUid}` })).restored).toBe(0)
    expect(await getAll()).toEqual([retried])
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    await remove('n', guard())
    expect((await restoreKeptChanges({ ...input(), itemRevision: async (kept) => `rev-${kept.itemUid}` })).restored).toBe(0)
    expect(await readKeptChangesSummary(fingerprint)).toBeNull()
  })

  it('returns a kept edit beside an older record of its item that an interrupted keep left queued', async () => {
    await putKeptEntries([edit('a')], guard())
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true, etagOf: (itemUid) => `rev-${itemUid}` })
    await startAgain()
    // Queued before the edit was kept: not made on the item since, so it replaces nothing.
    const older = record('o', 'delete', { itemUid: 'task-a', createdAt: 0 })
    await putKeptEntries([older], guard())

    expect((await restoreKeptChanges({ ...input(), itemRevision: async (kept) => `rev-${kept.itemUid}` })).restored).toBe(1)
    expect((await getAll()).map((queued) => queued.id)).toEqual(['o', 'a'])
    expect(await readKeptChangesSummary(fingerprint)).toBeNull()
  })

  it('keeps a kept delete of an item that has a newer queued edit until that edit leaves the queue', async () => {
    await putKeptEntries([drop('b')], guard())
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true, etagOf: (itemUid) => `rev-${itemUid}` })
    await startAgain()
    const newer = record('n', 'update', { itemUid: 'task-b', createdAt: Date.now() + 1 })
    await putKeptEntries([newer], guard())

    expect(await restoreKeptChanges({ ...input(), itemRevision: async (kept) => `rev-${kept.itemUid}` }))
      .toEqual({ restored: 0, unreadable: 0, unreadableIds: [], changedIds: [] })
    expect(await getAll()).toEqual([newer])
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    await remove('n', guard())
    expect((await restoreKeptChanges({ ...input(), itemRevision: async (kept) => `rev-${kept.itemUid}` })).restored).toBe(0)
    expect(await readKeptChangesSummary(fingerprint)).toBeNull()
  })

  it('deletes a change kept without its item\'s revision when the item has a newer queued record, so it never returns', async () => {
    await putKeptEntries([drop('c')], guard())
    // The page never read the item: the change carries no revision.
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    await startAgain()
    await putKeptEntries([record('n', 'update', { itemUid: 'task-c', createdAt: Date.now() + 1 })], guard())

    expect(await restoreKeptChanges(input())).toEqual({ restored: 0, unreadable: 0, unreadableIds: [], changedIds: [] })
    // Sent meanwhile, the newer record leaves the queue: the change never returns over it.
    await remove('n', guard())
    expect((await restoreKeptChanges(input())).restored).toBe(0)
    expect(await getAll()).toEqual([])
  })

  it('keeps a kept move of an item that has a newer queued edit made where the server holds it until that edit leaves the queue', async () => {
    await putKeptEntries([move('m')], guard())
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true, etagOf: (itemUid) => `rev-${itemUid}` })
    await startAgain()
    // The page shows the item where the server holds it, and it was edited there.
    const newer = record('n', 'update', { itemUid: 'task-m', collectionUid: 'list-1', createdAt: Date.now() + 1 })
    await putKeptEntries([newer], guard())

    expect(await restoreKeptChanges({ ...input(), itemRevision: async (kept) => `rev-${kept.itemUid}` }))
      .toEqual({ restored: 0, unreadable: 0, unreadableIds: [], changedIds: [] })
    expect(await getAll()).toEqual([newer])
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    await remove('n', guard())
    expect((await restoreKeptChanges({ ...input(), itemRevision: async (kept) => `rev-${kept.itemUid}` })).restored).toBe(0)
    expect(await readKeptChangesSummary(fingerprint)).toBeNull()
  })

  it('returns a kept create of an item that has a newer queued edit with that edit in it, and leaves the newer item copy', async () => {
    // The cache is ready, so the create is kept with its item copy.
    await ensureFingerprint(fingerprint, getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    await putItem({ itemUid: 'temp-a', collectionType: 'tasks', collectionUid: 'list-1', content: 'SUMMARY:older', lastModified: 7 }, getAccountEpoch())
    const created = create('a')
    await putKeptEntries([created], guard())
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    await startAgain()
    // The item was edited again since, before it reached the server: a new record, and a newer copy.
    const newer = record('n', 'update', { itemUid: undefined, tempId: 'temp-a', createdAt: Date.now() + 1 })
    await putKeptEntries([newer], guard())
    await putItem({ itemUid: 'temp-a', collectionType: 'tasks', collectionUid: 'list-1', content: 'SUMMARY:newer', lastModified: 8 }, getAccountEpoch())

    expect(await restoreKeptChanges(input())).toEqual({ restored: 1, unreadable: 0, unreadableIds: [], changedIds: [] })
    // The create returns with the edit in it, and the newer copy stays.
    expect((await getAll()).map((queued) => queued.id)).toEqual(['a'])
    expect(await getItemsByType('tasks')).toEqual([{ itemUid: 'temp-a', collectionType: 'tasks', collectionUid: 'list-1', content: 'SUMMARY:newer', lastModified: 8 }])
    expect(await readKeptChangesSummary(fingerprint)).toBeNull()
  })

  it('returns a kept create with the content of the edit of its item queued since, and takes that edit out of the queue', async () => {
    _setEncryptedQueuePersistenceAvailableForTests(true)
    try {
      const created = record('a', 'create', { itemUid: undefined, tempId: 'temp-a', content: 'SUMMARY:first' })
      await putKeptEntries([created], guard())
      await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
      await startAgain()
      // Edited since, before it reached the server: queued with no item on the server to name.
      const newer = record('n', 'update', { itemUid: undefined, tempId: 'temp-a', collectionUid: 'list-2', content: 'SUMMARY:edited', createdAt: Date.now() + 1 })
      await putKeptEntries([newer], guard())

      expect((await restoreKeptChanges(input())).restored).toBe(1)
      const [back, ...rest] = await getAll()
      expect(rest).toEqual([])
      expect(back).toEqual({ ...created, collectionUid: 'list-2', content: 'SUMMARY:edited', keptId: expect.any(String) })
      expect(await readKeptChangesSummary(fingerprint)).toBeNull()
    } finally {
      _setEncryptedQueuePersistenceAvailableForTests(false)
    }
  })

  it('deletes a kept create whose item was deleted since, with that delete, so neither is sent', async () => {
    await putKeptEntries([create('a')], guard())
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    await startAgain()
    await putKeptEntries([
      record('n', 'update', { itemUid: undefined, tempId: 'temp-a', createdAt: Date.now() + 1 }),
      record('d', 'delete', { itemUid: undefined, tempId: 'temp-a', createdAt: Date.now() + 2 }),
    ], guard())

    expect((await restoreKeptChanges(input())).restored).toBe(0)
    expect(await getAll()).toEqual([])
    expect(await readKeptChangesSummary(fingerprint)).toBeNull()
  })

  it('returns a kept change beside another account\'s queued record of the same item', async () => {
    await putKeptEntries([drop('d')], guard())
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true, etagOf: (itemUid) => `rev-${itemUid}` })
    await startAgain()
    // Queued after the change was kept: of this account, it would hold the change.
    const other = record('o', 'update', { itemUid: 'task-d', createdAt: Date.now() + 60_000, accountFingerprint: 'another account' })
    await putKeptEntries([other], { accountEpoch: getAccountEpoch(), accountFingerprint: 'another account' })

    expect(await restoreKeptChanges({ ...input(), itemRevision: async (kept) => `rev-${kept.itemUid}` }))
      .toEqual({ restored: 1, unreadable: 0, unreadableIds: [], changedIds: [] })
  })

  it('keeps none of an item\'s changes when one of them cannot be kept', async () => {
    await ensureFingerprint(fingerprint, getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    await putItem({ itemUid: 'task-e', collectionType: 'tasks', collectionUid: 'list-1', content: 'SUMMARY:e', lastModified: 7 }, getAccountEpoch())
    await putKeptEntries([edit('e'), record('e2', 'delete', { itemUid: 'task-e', createdAt: 2 }), drop('f')], guard())
    // Only the stored key, which cannot be read twice: the edit's display copy is not read.
    await resetDataCache()
    const failures = failKeyReads(2)
    try {
      await expect(keepChanges({ account, accountFingerprint: fingerprint, current: () => true })).rejects.toMatchObject({ name: 'KeptChangeKeyUnreadError' })
    } finally {
      failures.restore()
    }
    // The delete of that item stays queued with the edit, so it never returns beside an older record.
    expect((await getAll()).map((queued) => queued.id).sort()).toEqual(['e', 'e2'])
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
  })

  it('keeps none of an item\'s changes when one of them cannot be kept and the queue cannot be read afterward', async () => {
    await ensureFingerprint(fingerprint, getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    await putItem({ itemUid: 'task-e', collectionType: 'tasks', collectionUid: 'list-1', content: 'SUMMARY:e', lastModified: 7 }, getAccountEpoch())
    await putKeptEntries([edit('e'), record('e2', 'delete', { itemUid: 'task-e', createdAt: 2 }), drop('f')], guard())
    await resetDataCache()
    let failedReads = 0
    // The next read of the queue is the one that keeps items whole: it fails, so only the round's own
    // check keeps the item's delete queued with its edit.
    hooks.beforeRemove = async () => {
      hooks.beforeRemove = null
      hooks.beforeGetAll = async () => { hooks.beforeGetAll = null; failedReads += 1; throw new Error('synthetic queue read failure') }
    }
    const failures = failKeyReads(2)
    try {
      await expect(keepChanges({ account, accountFingerprint: fingerprint, current: () => true })).rejects.toMatchObject({ name: 'KeptChangeKeyUnreadError' })
    } finally {
      failures.restore()
    }
    expect(failedReads).toBe(1)
    expect((await getAll()).map((queued) => queued.id).sort()).toEqual(['e', 'e2'])
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
  })

  it('returns no change of an item whose payload waits for an envelope key', async () => {
    const now = Date.now()
    const noteDelete = record('x', 'delete', { collectionType: 'notes', collectionUid: 'notebook-1', itemUid: 'note-1', createdAt: 200 })
    await putKeptEntries([noteDelete, edit('c')], guard())
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true, now: now - 2_000 })
    await queueHeldNote('note-1')
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true, now: now - 1_000 })
    // No envelope key yet. The delete, kept first, comes before the note's edit: returned alone, it
    // would be sent while that edit stays kept.
    await endSessionLocally()
    await ensureFingerprint(fingerprint, getAccountEpoch())
    const first = await restoreKeptChanges(input())

    expect(first.restored).toBe(1)
    expect((await getAll()).map((queued) => queued.id)).toEqual(['c'])
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(2)
    // With the key, both return.
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    expect((await restoreKeptChanges(input())).restored).toBe(2)
    expect((await getAll()).map((queued) => queued.id).sort()).toEqual(['c', 'record-note-1', 'x'])
  })

  it('leaves every change of an item kept when their copies cannot be deleted', async () => {
    await putKeptEntries([edit('a'), record('b', 'delete', { itemUid: 'task-a', createdAt: 2 })], guard())
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    await startAgain()
    // Deleting a copy fails once both records were put back: returned one at a time, the first would
    // stay queued while the second stays kept.
    let queuePuts = 0
    const put = IDBObjectStore.prototype.put
    const openCursor = IDBObjectStore.prototype.openCursor
    const puts = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
      if (this.name === 'mutations') queuePuts += 1
      return put.apply(this, args)
    })
    const cursors = vi.spyOn(IDBObjectStore.prototype, 'openCursor').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['openCursor']>) {
      if (queuePuts >= 2 && this.name === 'changes' && this.transaction.mode === 'readwrite') throw new DOMException('synthetic failure', 'UnknownError')
      return openCursor.apply(this, args)
    })
    try {
      await expect(restoreKeptChanges(input())).rejects.toBeDefined()
    } finally {
      puts.mockRestore()
      cursors.mockRestore()
    }

    expect(queuePuts).toBe(2)
    expect(await getAll()).toEqual([])
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(2)
    expect((await restoreKeptChanges(input())).restored).toBe(2)
    expect((await getAll()).map((queued) => queued.id).sort()).toEqual(['a', 'b'])
  })

  it('keeps, lists and never sends one whose item changed or went on the server since, until it is discarded', async () => {
    await putKeptEntries([edit('a'), drop('b'), move('c'), edit('d')], guard())
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true, etagOf: (itemUid) => `rev-${itemUid}` })
    await startAgain()
    const now: Record<string, string | null> = { 'task-a': 'rev-later', 'task-b': null, 'task-c': 'rev-later', 'task-d': 'rev-task-d' }
    const result = await restoreKeptChanges({ ...input(), itemRevision: async (kept) => now[kept.itemUid!]! })

    expect([result.restored, result.changedIds.length]).toEqual([1, 3])
    expect((await getAll()).map((queued) => queued.id)).toEqual(['d'])
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(3)
    // A later start finds the same: the server never goes back to the revision they were kept with.
    expect((await restoreKeptChanges({ ...input(), itemRevision: async (kept) => now[kept.itemUid!]! })).changedIds.sort()).toEqual([...result.changedIds].sort())

    await reportUnreadableKeptChanges(fingerprint, [], result.changedIds)
    expect(useKeptChangesStore.getState()).toMatchObject({ unreadable: null, changed: { accountFingerprint: fingerprint, summary: { count: 3 } } })
    // Discarding the unreadable ones leaves these.
    await discardUnreadableKeptChanges(fingerprint)
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(3)
    // Another account's banner discards nothing.
    await discardChangedKeptChanges('another account')
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(3)
    await discardChangedKeptChanges(fingerprint)
    expect(useKeptChangesStore.getState().changed).toBeNull()
    expect(await readKeptChangesSummary(fingerprint)).toBeNull()
  })

  it('leaves one whose item revision cannot be read kept and unlisted, for a later start that reads it', async () => {
    await putKeptEntries([edit('a')], guard())
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true, etagOf: () => 'rev-1' })
    await startAgain()

    expect(await restoreKeptChanges({ ...input(), itemRevision: async () => { throw new Error('synthetic network failure') } }))
      .toEqual({ restored: 0, unreadable: 0, unreadableIds: [], changedIds: [] })
    // Without a way to read it, the same.
    expect(await restoreKeptChanges(input())).toEqual({ restored: 0, unreadable: 0, unreadableIds: [], changedIds: [] })
    expect([(await readKeptChangesSummary(fingerprint))?.count, (await getAll()).length]).toEqual([1, 0])
    expect(await restoreKeptChanges({ ...input(), itemRevision: async () => 'rev-1' })).toEqual({ restored: 1, unreadable: 0, unreadableIds: [], changedIds: [] })
  })

  it('reads item revisions within one time limit, and leaves the rest kept without waiting for a read that never answers', async () => {
    await putKeptEntries([edit('a'), edit('b')], guard())
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true, etagOf: () => 'rev-1' })
    await startAgain()
    let asked = 0
    const restoring = restoreKeptChanges({ ...input(), itemCheckMs: 50, itemRevision: () => {
      asked += 1
      return new Promise<string>(() => {})
    } })

    expect(await within(restoring)).toEqual({ restored: 0, unreadable: 0, unreadableIds: [], changedIds: [] })
    // Past the limit no other request starts, and no replay waits on the one still pending.
    expect(asked).toBe(1)
    expect(await lockIsFree()).toBe(true)
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(2)
  })

  it('keeps no revision for a create, a sealed record or an item this page had not read, and returns those unchecked', async () => {
    await queueHeldNote()
    await putKeptEntries([create('a'), edit('b')], guard())
    const etagOf = vi.fn((itemUid: string) => (itemUid === 'task-b' ? undefined : 'rev-1'))
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true, etagOf })
    await startAgain()
    const itemRevision = vi.fn(async () => 'rev-other')

    expect(await restoreKeptChanges({ ...input(), itemRevision })).toEqual({ restored: 3, unreadable: 0, unreadableIds: [], changedIds: [] })
    expect(etagOf.mock.calls).toEqual([['task-b']])
    expect(itemRevision).not.toHaveBeenCalled()
  })
})

describe('kept changes and a second real account (#1267)', () => {
  // A second account signed up through the real SDK against an in-memory server, so it has keys
  // of its own. Only its sign-up goes to that server; nothing in these tests reaches the network.
  let second: KeepingAccount
  let secondFingerprint: string

  beforeAll(async () => {
    const codec = createRequire(new URL('../../../../../packages/core/package.json', import.meta.url))('etebase/dist/lib-cjs/Helpers.js') as {
      msgpackEncode: (value: unknown) => Uint8Array
      msgpackDecode: (value: ArrayLike<number>) => { user: { username: string; email: string }; pubkey: Uint8Array; encryptedContent: Uint8Array }
    }
    class SignupServer {
      responseType = ''
      status = 0
      statusText = ''
      response: ArrayBuffer | null = null
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      ontimeout: (() => void) | null = null
      onabort: (() => void) | null = null
      private path = ''
      open(_method: string, url: string) { this.path = new URL(url).pathname }
      setRequestHeader() {}
      send(body?: Uint8Array) {
        if (this.path === '/api/v1/authentication/signup/' && body) {
          const signup = codec.msgpackDecode(body)
          this.status = 201
          this.response = codec.msgpackEncode({
            token: 'synthetic-second-token',
            user: { username: signup.user.username, email: signup.user.email, pubkey: signup.pubkey, encryptedContent: signup.encryptedContent },
          }).slice().buffer
        } else {
          this.status = 404
          this.response = codec.msgpackEncode({ detail: 'not found' }).slice().buffer
        }
        queueMicrotask(() => this.onload?.())
      }
    }
    const core = await import('@silentsuite/core')
    const recording = (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest
    ;(globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = SignupServer
    try {
      second = await core.signUp('https://second-account.test.invalid/', 'second@example.invalid', 'synthetic second password') as unknown as KeepingAccount
    } finally {
      ;(globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = recording
    }
    secondFingerprint = core.getAccountFingerprint(second as never)
  }, 60_000)

  /** Changes the account each stored kept change is labeled with, as a script on this device could. */
  async function relabelKeptChanges(accountFingerprint: string) {
    const db = await new Promise<IDBDatabase>((resolve) => {
      const req = indexedDB.open('silentsuite-kept-changes')
      req.onsuccess = () => resolve(req.result)
    })
    await new Promise<void>((resolve) => {
      const tx = db.transaction('changes', 'readwrite')
      const store = tx.objectStore('changes')
      const req = store.getAll()
      req.onsuccess = () => {
        for (const change of req.result as { accountFingerprint: string }[]) store.put({ ...change, accountFingerprint })
      }
      tx.oncomplete = () => resolve()
    })
    db.close()
  }

  it('cannot open a change another account kept, even under that account\'s fingerprint', async () => {
    expect(secondFingerprint).not.toBe(fingerprint)
    await queueHeldNote()
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    await endSessionLocally()
    await ensureFingerprint(fingerprint, getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)

    expect(await restoreKeptChanges({ account: second, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() }))
      .toEqual({ restored: 0, unreadable: 1, unreadableIds: [expect.any(String)], changedIds: [] })
    expect(await getAll()).toEqual([])
    // The account that kept it still opens it.
    expect((await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() })).restored).toBe(1)
    expect(requests).toEqual([])
  })

  it('cannot open a change another account kept when its stored label names this account', async () => {
    await queueHeldNote()
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    await relabelKeptChanges(secondFingerprint)
    expect((await readKeptChangesSummary(secondFingerprint))?.count).toBe(1)
    await endSessionLocally()
    await ensureFingerprint(secondFingerprint, getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)

    expect(await restoreKeptChanges({ account: second, accountFingerprint: secondFingerprint, accountEpoch: getAccountEpoch() }))
      .toEqual({ restored: 0, unreadable: 1, unreadableIds: [expect.any(String)], changedIds: [] })
    expect(await getAll()).toEqual([])
    expect(requests).toEqual([])
  })
})
