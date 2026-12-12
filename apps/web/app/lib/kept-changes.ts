/**
 * Changes kept on this device when a session ends without Log out (#1267).
 *
 * When Billing rejects the session or the sync server answers 401, the account's
 * offline queue records (pending, failed and held; note text still only in the
 * page is written to held records first) are resealed with the account's own
 * Etebase key before anything is cleared. Each record becomes one collection
 * object made with `CollectionManager.create` and stored with `cacheSave`. Both
 * calls are local in etebase 0.43.1, and the object is never uploaded, so the
 * server sees nothing new. The envelope key the queue used is deleted with the
 * rest of the local account material, so no key that opens a kept change stays
 * in the browser: only a sign-in as the same account brings the account key back.
 *
 * Readable without the account key: the account fingerprint, how many changes,
 * each one's size (and each chunk's above 16 KiB), when it was kept, and the
 * encrypted collection type, which is the same for all of an account's changes.
 *
 * A sign-in as the same account returns each change to the queue as the record
 * it came from, then deletes it. A change that does not open stays, counts as
 * unreadable and is reported. Another account deletes them, as do Log out and
 * Delete now. Every kept change is deleted 30 days after it was kept, unreadable
 * ones included.
 *
 * Nothing here logs record content, note text, keys or the account's server.
 */
import { create } from 'zustand'
import { logger } from '@/app/lib/logger'
import { getSafeErrorDetails } from '@/app/lib/privacy-safe-errors'
import { AccountBoundaryChangedError, assertCurrentAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { withAccountStorageGuard } from '@/app/lib/account-storage-guard'
import {
  getAll as getQueuedMutations,
  hasReplayLock,
  holdReplayLock,
  REPLAY_LOCK_WAIT_MS,
  putKeptEntries,
  removeKeptEntries,
  type OfflineQueueAccountGuard,
  type QueueEntry,
  type SessionEndHold,
} from '@/app/lib/offline-queue'
import {
  openQueuePayload,
  putKeptItems,
  readItemsForKeeping,
  sealQueuePayload,
  type CachedItem,
} from '@/app/lib/data-cache'

/** How long a kept change stays on the device; the same length as the server's renewal grace. */
export const KEPT_CHANGES_DAYS = 30
export const KEPT_CHANGES_MS = KEPT_CHANGES_DAYS * 24 * 60 * 60 * 1000

const DB_NAME = 'silentsuite-kept-changes'
const DB_VERSION = 1
const STORE_NAME = 'changes'
/** The type of the local collection object that seals one kept change. */
const KEPT_CHANGE_TYPE = 'silentsuite.kept-change.v1'

/** The SDK calls this module uses; in etebase 0.43.1 none of them makes a request. */
export interface KeptChangeCollection {
  verify(): boolean
  getCollectionType(): string
  getContent(): Promise<Uint8Array>
}

export interface KeptChangeCollectionManager {
  create(type: string, meta: Record<string, unknown>, content: Uint8Array): Promise<KeptChangeCollection>
  cacheSave(collection: KeptChangeCollection): Uint8Array
  cacheLoad(cache: Uint8Array): KeptChangeCollection
}

/** An Etebase account, as far as keeping changes needs it. */
export interface KeepingAccount {
  serverUrl: string
  getCollectionManager(): KeptChangeCollectionManager
}

/**
 * One kept change as stored. Without the account key, the fingerprint, size and time are readable, and in
 * `sealed` the size of each chunk above 16 KiB and the encrypted collection type, the same for all of an
 * account's kept changes.
 */
interface StoredKeptChange {
  id: string
  accountFingerprint: string
  keptAt: number
  size: number
  sealed: Uint8Array
}

/** What one kept change seals. */
interface KeptChange {
  v: 1
  /** When it was kept. The stored copy of this time, readable without the key, can be changed on the device. */
  keptAt: number
  /** The queue record as it was. Without `sealed` when its payload opened (then in `payload`). */
  record: QueueEntry
  /** The record's opened payload, sealed again under the envelope key when it returns. */
  payload?: string
  /**
   * With a payload: the server URL the account was signed in to when it was kept. The payload returns
   * bound to it, so a connected-calendar intent still opens only for the server it was made for.
   */
  serverUrl?: string
  /** Display copies a content-free record replays from. */
  items?: CachedItem[]
  /**
   * The revision of the record's item this page last read before it was kept: the change returns only
   * while the server still holds that revision, so it never replaces an edit made since.
   */
  etag?: string
  /**
   * An edit, delete or move that a newer record of its item, queued since and failed or held, replaces: it
   * stays kept, never sent, and is deleted once no failed or held newer record of its item is queued.
   */
  waiting?: true
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** How long one storage step of keeping or returning changes may take before that keep or return fails. */
export const STORAGE_STEP_MS = 15_000

/** A storage step of keeping or returning changes did not finish within STORAGE_STEP_MS. */
export class StorageStepTimeoutError extends Error {
  constructor() {
    super('A storage step of keeping or returning changes did not finish in time')
    this.name = 'StorageStepTimeoutError'
  }
}

/** The replay lock was not granted in time: a replay in this browser is still sending a record. */
export class ReplayLockNotGrantedError extends Error {
  constructor() {
    super('The replay lock was not granted in time')
    this.name = 'ReplayLockNotGrantedError'
  }
}

interface StepClock {
  /** Set once a step ran past its time: the work stops at its next check. */
  readonly expired: boolean
  /** Rejects once a step runs past its time, so the caller fails at once. */
  readonly timedOut: Promise<never>
  /** Times one storage step, and resolves only when the step itself settles. */
  step<T>(work: Promise<T>): Promise<T>
}

/**
 * Times the storage steps of one keep or return. A storage call cannot be
 * canceled, so a step past its time still runs to its end, and the work goes
 * on to its next check, which stops it: no step is cut short and no cleanup runs
 * before the step it cleans up after has settled.
 */
function stepClock(limitMs: number): StepClock {
  let expired = false
  let fail!: (err: Error) => void
  const timedOut = new Promise<never>((_resolve, reject) => { fail = reject })
  timedOut.catch(() => {})
  return {
    get expired() { return expired },
    timedOut,
    async step<T>(work: Promise<T>): Promise<T> {
      const timer = setTimeout(() => {
        expired = true
        fail(new StorageStepTimeoutError())
      }, limitMs)
      try {
        return await work
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

/**
 * Runs `work` under the exclusive replay lock, which it holds until `work` settles, even when the
 * caller stopped waiting for it because a step ran past its time.
 */
async function underExclusiveLock<T>(clock: StepClock, lockWaitMs: number, work: () => Promise<T>): Promise<T> {
  const release = await holdReplayLock('exclusive', lockWaitMs)
  // Without the lock a replay may still be sending one of these records: never keep or return it then.
  if (!release) throw new ReplayLockNotGrantedError()
  const running = work()
  void running.then(release, release)
  return Promise.race([running, clock.timedOut])
}

let dbPromise: Promise<IDBDatabase> | null = null

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not available'))
      return
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME, { keyPath: 'id' })
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => {
      dbPromise = null
      reject(request.error)
    }
  })
  return dbPromise
}

function isStoredKeptChange(value: unknown): value is StoredKeptChange {
  const record = value as Partial<StoredKeptChange> | null
  // The type tag, unlike instanceof, survives structured clones across realms.
  return typeof record === 'object' && record !== null
    && typeof record.id === 'string' && typeof record.accountFingerprint === 'string'
    && typeof record.keptAt === 'number' && Number.isFinite(record.keptAt)
    && typeof record.size === 'number' && Object.prototype.toString.call(record.sealed) === '[object Uint8Array]'
}

async function readAll(): Promise<StoredKeptChange[]> {
  // Nothing can have been kept where there is no IndexedDB.
  if (typeof indexedDB === 'undefined') return []
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly')
    const request = tx.objectStore(STORE_NAME).getAll()
    request.onsuccess = () => resolve((request.result as unknown[]).filter(isStoredKeptChange)
      .sort((a, b) => a.keptAt - b.keptAt || a.id.localeCompare(b.id)))
    request.onerror = () => reject(request.error)
  })
}

/**
 * Deletes copies this keep wrote and must not leave, trying once more when the
 * first attempt fails: a copy that stays would send its record again.
 */
async function deleteOwnCopies(ids: readonly string[]): Promise<void> {
  // Deleting copies only this call wrote needs no boundary check.
  const drop = () => deleteWhere((change) => change !== null && ids.includes(change.id))
  await drop().catch(drop)
}

/** Deletes the kept changes `which` selects, in one transaction. */
async function deleteWhere(which: (change: { id: string; accountFingerprint: string; keptAt: number } | null) => boolean, current?: () => boolean): Promise<void> {
  const db = await openDB()
  if (current && !current()) throw new AccountBoundaryChangedError()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error ?? new AccountBoundaryChangedError())
    withAccountStorageGuard(store, current, () => {
      const request = store.openCursor()
      request.onsuccess = () => {
        const cursor = request.result
        if (!cursor) return
        const value = cursor.value as unknown
        if (which(isStoredKeptChange(value) ? value : null)) cursor.delete()
        cursor.continue()
      }
    })
  })
  void refreshKeptChanges()
}

function randomId(): string {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * The binding a record's sealed payload was made with, as its producers make it:
 * note and contact records (use-etebase-store) and connected-calendar intents
 * (connected-calendars). Null for a record kind with no known binding.
 */
export function payloadBinding(record: QueueEntry, accountFingerprint: string, serverUrl: string): string | null {
  if (record.type === 'sealed-update') return `${accountFingerprint}|${record.collectionType}|${record.itemUid}`
  if (record.type === 'replica-intent') {
    return JSON.stringify([serverUrl, accountFingerprint, 'external-caldav-v1', record.collectionUid, record.itemUid])
  }
  return null
}

function withoutSealed(record: QueueEntry): QueueEntry {
  const copy = { ...record }
  delete copy.sealed
  return copy
}

export interface KeepResult {
  /** How many changes were kept. */
  kept: number
  /** The queue records they came from, as kept. */
  records: QueueEntry[]
}

/** Rounds of renewing copies of records that change while they are kept (an edit in another tab). */
export const MAX_KEEP_ROUNDS = 3

/** Writes `changes` and deletes the kept copies `replacing` names, in one transaction. */
async function storeKeptChanges(changes: readonly StoredKeptChange[], replacing: readonly string[], current: () => boolean): Promise<void> {
  const db = await openDB()
  if (!current()) throw new AccountBoundaryChangedError()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error ?? new AccountBoundaryChangedError())
    withAccountStorageGuard(store, current, () => {
      for (const id of replacing) store.delete(id)
      for (const change of changes) store.put(change)
    })
  })
}

/** A content-free update replays from the display copy of its item; other records need none. */
function replaysFromItem(record: QueueEntry): boolean {
  return record.type === 'update' && !record.sealed && typeof record.content !== 'string' && Boolean(record.itemUid)
}

/** The item a record changes; a record that names none is its own. */
function itemKey(record: QueueEntry): string {
  return `${record.collectionType}|${record.itemUid ?? record.tempId ?? `record:${record.id}`}`
}

/**
 * An edit, delete or move of an item already on the server: kept with that item's revision. A sealed
 * edit ('sealed-update') carries its own editing base, which its replay checks.
 */
function checksItem(record: QueueEntry): record is QueueEntry & { itemUid: string; collectionUid: string } {
  return (record.type === 'update' || record.type === 'delete' || record.type === 'move')
    && typeof record.itemUid === 'string' && record.itemUid.length > 0
    && typeof record.collectionUid === 'string' && record.collectionUid.length > 0
}

/**
 * Seals each record, with its opened payload and display copies, as one local
 * collection object. Null for a record whose payload or display copy key could
 * not be read.
 */
async function sealRecords(
  records: readonly QueueEntry[],
  account: KeepingAccount,
  accountFingerprint: string,
  keptAt: number,
  check: () => void,
  clock: StepClock,
  etagOf?: (itemUid: string) => string | undefined,
): Promise<(StoredKeptChange | null)[]> {
  // Content-free records replay from the display copy of their item.
  const uids = new Set<string>()
  for (const record of records) {
    if (record.sealed) continue
    if (record.itemUid) uids.add(record.itemUid)
    if (record.tempId) uids.add(record.tempId)
  }
  const items = await clock.step(readItemsForKeeping(uids, accountFingerprint))
  check()

  const manager = account.getCollectionManager()
  const changes: (StoredKeptChange | null)[] = []
  for (const record of records) {
    // Its display copy could be there but not read: kept without it, the record could not replay.
    if (items === null && replaysFromItem(record)) {
      changes.push(null)
      continue
    }
    const change: KeptChange = { v: 1, keptAt, record }
    const binding = record.sealed ? payloadBinding(record, accountFingerprint, account.serverUrl) : null
    if (record.sealed && binding !== null) {
      let opened = await clock.step(openQueuePayload(record.sealed, binding))
      check()
      // Its key could not be read (a failed storage read): read once more. Kept as ciphertext it
      // could never be opened once the session end deletes that key, so it is not kept at all.
      if (opened.kind === 'not-ready') {
        opened = await clock.step(openQueuePayload(record.sealed, binding))
        check()
        if (opened.kind === 'not-ready') {
          changes.push(null)
          continue
        }
      }
      // A payload that no key opens keeps its ciphertext, and returns held as unreadable.
      if (opened.kind === 'opened') {
        change.record = withoutSealed(record)
        change.payload = opened.plaintext
        change.serverUrl = account.serverUrl
      }
    }
    const own = (items ?? []).filter((item) => item.itemUid === record.itemUid || item.itemUid === record.tempId)
    if (own.length > 0) change.items = own
    if (checksItem(record)) {
      const etag = etagOf?.(record.itemUid)
      if (typeof etag === 'string' && etag.length > 0) change.etag = etag
    }
    const collection = await manager.create(KEPT_CHANGE_TYPE, {}, encoder.encode(JSON.stringify(change)))
    check()
    const sealed = manager.cacheSave(collection)
    changes.push({ id: randomId(), accountFingerprint, keptAt, size: sealed.byteLength, sealed })
  }
  return changes
}

/**
 * Seals this account's queue records with the account key and stores them
 * (#1267). Reads the records and their payloads with the envelope key, which
 * the caller deletes afterwards. Runs under the exclusive replay lock, so no
 * replay in this browser is sending a record meanwhile, and a replay skips a
 * record that has left the queue: a session end passes its `hold`, which holds
 * that lock until it clears the queue (holdQueueForSessionEnd). Without a hold
 * it takes the lock itself, and without it in time (a request still pending
 * after REPLAY_LOCK_WAIT_MS) it keeps nothing and throws
 * ReplayLockNotGrantedError: kept then, a record being sent could be sent again
 * when it returns.
 *
 * Each storage step has STORAGE_STEP_MS: past that, this throws
 * StorageStepTimeoutError at once, and the keep stops at its next check, still
 * holding the lock until the slow step settles.
 *
 * Each record kept leaves the queue only while it is still the record that was
 * read. A record that finished meanwhile loses its kept copy, so it is never
 * sent twice; one that changed is kept again as it is now, for at most
 * MAX_KEEP_ROUNDS rounds. Past that, or when a later round or a removal fails,
 * the copies that could be stale are deleted and this throws: those records are
 * then cleared as before. A record whose payload or display copy key cannot be
 * read, even a second time, is not kept: it stays in the queue, and once the
 * rest are kept this throws, so the caller knows some were not. Throws
 * AccountBoundaryChangedError when `current` turns false.
 */
export async function keepChanges(input: {
  account: KeepingAccount
  accountFingerprint: string
  current: () => boolean
  now?: number
  lockWaitMs?: number
  storageStepMs?: number
  /** A session end's hold on the queue: the keep runs under its lock, which stays held until the keep settles. */
  hold?: SessionEndHold
  /** The revision this page last read of an item, kept with each edit, delete or move of it. */
  etagOf?: (itemUid: string) => string | undefined
}): Promise<KeepResult> {
  const clock = stepClock(input.storageStepMs ?? STORAGE_STEP_MS)
  const current = () => input.current() && !clock.expired
  const work = () => keepChangesLocked({ ...input, current }, clock, input.current)
  if (!input.hold) return underExclusiveLock(clock, input.lockWaitMs ?? REPLAY_LOCK_WAIT_MS, work)
  const running = work()
  input.hold.track(running)
  return Promise.race([running, clock.timedOut])
}

async function keepChangesLocked(input: Parameters<typeof keepChanges>[0], clock: StepClock, boundary: () => boolean): Promise<KeepResult> {
  const { account, accountFingerprint, current } = input
  const check = () => {
    if (!current()) throw new AccountBoundaryChangedError()
  }
  const dropOwnCopies = (ids: readonly string[]) => clock.step(deleteOwnCopies(ids))
  const accountEpoch = getAccountEpoch()
  let pending = (await clock.step(getQueuedMutations())).filter((record) => record.accountFingerprint === accountFingerprint)
  check()
  const keptAt = input.now ?? Date.now()
  /** The kept copy of each record id, and the record as kept. */
  const copies = new Map<string, { id: string; record: QueueEntry }>()
  /** Records whose payload key could not be read: they stay in the queue. */
  let unread = 0
  let stored = false
  /**
   * An item with records still queued keeps none, across rounds too: its records kept in an earlier
   * round go back to the queue as they were read, its copies go, and its records still queued stay as
   * they are now. So its changes are never split between the queue and the kept store. Left kept when
   * that fails.
   */
  const keepItemsWhole = async () => {
    if (copies.size === 0) return
    const queued = (await clock.step(getQueuedMutations())).filter((record) => record.accountFingerprint === accountFingerprint)
    const queuedIds = new Set(queued.map((record) => record.id))
    const queuedItems = new Set(queued.map(itemKey))
    const back = Array.from(copies.values()).filter((copy) => queuedItems.has(itemKey(copy.record)))
    if (back.length === 0) return
    const returning = back.filter((copy) => !queuedIds.has(copy.record.id)).map((copy) => ({ ...copy.record, keptId: copy.id }))
    // Each with the id of its copy: a replay deletes that copy first, should deleting it below fail.
    // Only while this session end still holds, never after a Log out cleared the queue. Another account
    // signing in from another tab is not seen here; its start deletes this account's kept changes anyway.
    await clock.step(putKeptEntries(returning, { accountEpoch, accountFingerprint }, boundary))
    for (const copy of back) copies.delete(copy.record.id)
    await dropOwnCopies(back.map((copy) => copy.id))
  }
  try {
    for (let round = 0; pending.length > 0; round += 1) {
      // Copies from an earlier round of the records that changed since: they no longer match them.
      const stale = pending.map((record) => copies.get(record.id)?.id).filter((id): id is string => id !== undefined)
      if (round === MAX_KEEP_ROUNDS) {
        await dropOwnCopies(stale)
        throw new Error('Queue records kept changing while they were kept')
      }
      let sealed: (StoredKeptChange | null)[]
      let changes: StoredKeptChange[]
      try {
        sealed = await sealRecords(pending, account, accountFingerprint, keptAt, check, clock, input.etagOf)
        // An item one of whose records is not kept keeps none: they all stay queued, so a kept change never
        // returns beside an older record of its item.
        const notKept = new Set(pending.filter((_, index) => !sealed[index]).map(itemKey))
        sealed = sealed.map((change, index) => (change && !notKept.has(itemKey(pending[index])) ? change : null))
        changes = sealed.filter((change): change is StoredKeptChange => change !== null)
        await clock.step(storeKeptChanges(changes, stale, current))
      } catch (err) {
        // A later round that fails leaves the stale copies: returned, they would replace the newer records.
        if (stale.length > 0) await dropOwnCopies(stale).catch(() => {})
        throw err
      }
      stored = true
      // A record not kept this round loses its earlier copy (replaced above) and stays queued.
      const keeping = pending.filter((record, index) => {
        if (sealed[index]) return true
        unread += 1
        copies.delete(record.id)
        return false
      })
      keeping.forEach((record, index) => copies.set(record.id, { id: changes[index].id, record }))
      let removal
      try {
        removal = await clock.step(removeKeptEntries(keeping, current))
      } catch (err) {
        // Unknown which records left the queue: drop this round's copies rather than send one twice.
        const unsure = changes.map((change) => change.id)
        await dropOwnCopies(unsure).catch(() => {})
        for (const record of keeping) copies.delete(record.id)
        throw err
      }
      // Finished or discarded after it was read: its kept copy would send it again.
      if (removal.missing.length > 0) {
        const finished = removal.missing.map((recordId) => copies.get(recordId)?.id).filter((id): id is string => id !== undefined)
        await dropOwnCopies(finished)
        for (const recordId of removal.missing) copies.delete(recordId)
      }
      pending = removal.changed.filter((record) => record.accountFingerprint === accountFingerprint)
    }
  } catch (err) {
    await keepItemsWhole().catch(() => {})
    if (stored) void refreshKeptChanges()
    throw err
  }
  if (unread > 0) await keepItemsWhole().catch(() => {})
  if (stored) void refreshKeptChanges()
  if (unread > 0) throw Object.assign(new Error('Queue records whose key could not be read were not kept'), { name: 'KeptChangeKeyUnreadError' })
  const records = Array.from(copies.values(), (copy) => copy.record)
  return { kept: records.length, records }
}

/** The record a kept change holds, or null when it is not one this module wrote. */
function parseKeptChange(text: string, accountFingerprint: string): KeptChange | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  const change = value as Partial<KeptChange> | null
  if (typeof change !== 'object' || change === null || change.v !== 1) return null
  if (typeof change.keptAt !== 'number' || !Number.isFinite(change.keptAt)) return null
  const record = change.record as Partial<QueueEntry> | undefined
  if (typeof record !== 'object' || record === null || typeof record.id !== 'string' || !record.id) return null
  if (record.accountFingerprint !== accountFingerprint || typeof record.type !== 'string' || typeof record.collectionType !== 'string') return null
  if (change.payload !== undefined && typeof change.payload !== 'string') return null
  if (change.payload !== undefined && (typeof change.serverUrl !== 'string' || !change.serverUrl)) return null
  if (change.etag !== undefined && (typeof change.etag !== 'string' || change.etag.length === 0)) return null
  if (change.waiting !== undefined && change.waiting !== true) return null
  if (change.items !== undefined && (!Array.isArray(change.items) || !change.items.every((item) => (
    typeof item === 'object' && item !== null && typeof item.itemUid === 'string' && typeof item.content === 'string'
    && typeof item.collectionType === 'string' && typeof item.collectionUid === 'string'
  )))) return null
  return change as KeptChange
}

/** Seals a kept change again, marked as waiting for a newer record of its item, in place of its copy. */
async function markWaiting(manager: KeptChangeCollectionManager, stored: StoredKeptChange, change: KeptChange, current: () => boolean): Promise<void> {
  const collection = await manager.create(KEPT_CHANGE_TYPE, {}, encoder.encode(JSON.stringify({ ...change, waiting: true })))
  const sealed = manager.cacheSave(collection)
  await storeKeptChanges([{ ...stored, size: sealed.byteLength, sealed }], [], current)
}

async function openKeptChange(manager: KeptChangeCollectionManager, stored: StoredKeptChange, accountFingerprint: string): Promise<KeptChange | null> {
  try {
    const collection = manager.cacheLoad(new Uint8Array(stored.sealed))
    if (!collection.verify() || collection.getCollectionType() !== KEPT_CHANGE_TYPE) return null
    return parseKeptChange(decoder.decode(await collection.getContent()), accountFingerprint)
  } catch {
    return null
  }
}

export interface RestoreResult {
  restored: number
  /** Kept changes of this account that did not open; they stay until they expire or are deleted. */
  unreadable: number
  /** Their ids, for the banner that lists them. */
  unreadableIds: string[]
  /** Kept changes of this account whose item changed or went on the server since: they stay, and are never sent. */
  changedIds: string[]
}

/** How long the reads of item revisions at one start may take together (#1267). */
export const ITEM_CHECK_MS = 10_000

/**
 * Reads the server's revision of the item each kept change names, within one time limit for all of
 * them. Undefined when it was not read: no reader, a failed read, or past the limit. A read past the
 * limit is not waited for, so a request that never answers holds the lock no longer.
 */
function itemRevisionReader(read: ((record: QueueEntry) => Promise<string | null>) | undefined, limitMs: number) {
  let limit: Promise<undefined> | null = null
  let expired = false
  return {
    async revision(record: QueueEntry): Promise<string | null | undefined> {
      // Past the limit no further request starts: the rest stay kept for the next start.
      if (!read || expired) return undefined
      limit ??= new Promise((resolve) => {
        setTimeout(() => {
          expired = true
          resolve(undefined)
        }, limitMs)
      })
      try {
        return await Promise.race([read(record), limit])
      } catch (err) {
        logger.warn('[kept-changes] The server revision of the item of a kept change could not be read', getSafeErrorDetails(err))
        return undefined
      }
    },
  }
}

/**
 * Deletes another account's kept changes, and those past 30 days by their stored time, as a
 * return does first (#1267). Needs no cache, so it also runs when a return cannot.
 */
export async function deleteOtherKeptChanges(accountFingerprint: string, accountEpoch: number, now = Date.now(), storageStepMs = STORAGE_STEP_MS): Promise<void> {
  const clock = stepClock(storageStepMs)
  const work = (async () => {
    const all = await clock.step(readAll())
    assertCurrentAccountEpoch(accountEpoch)
    await deleteNotReturnable(all, accountFingerprint, () => isCurrent(accountEpoch) && !clock.expired, now, clock)
    assertCurrentAccountEpoch(accountEpoch)
  })()
  return Promise.race([work, clock.timedOut])
}

async function deleteNotReturnable(
  all: readonly StoredKeptChange[],
  accountFingerprint: string,
  current: () => boolean,
  now: number,
  clock: StepClock,
): Promise<void> {
  const returnable = (change: { accountFingerprint: string; keptAt: number }) => change.accountFingerprint === accountFingerprint && change.keptAt + KEPT_CHANGES_MS > now
  if (all.every(returnable)) return
  await clock.step(deleteWhere((change) => !change || !returnable(change), current))
}

function isCurrent(accountEpoch: number): boolean {
  try {
    assertCurrentAccountEpoch(accountEpoch)
    return true
  } catch {
    return false
  }
}

/**
 * Same-account sign-in (#1267): returns this account's kept changes to the
 * queue as the records they came from, then deletes each. Kept changes of
 * another account and expired ones are deleted. A change that does not open
 * stays and counts as unreadable. One whose record is still queued is deleted,
 * and the queued record stays, unless it holds open the payload of that same
 * record. Stops early, keeping the rest, when the
 * envelope key is not ready; throws on an account boundary change.
 *
 * Runs under the exclusive replay lock, so two tabs never return the same
 * change and no replay sends one meanwhile. When the lock is not granted in
 * time, it returns none and throws ReplayLockNotGrantedError: they stay kept and
 * return at the next start, again before that session syncs. Where Web Locks
 * are missing it returns none: without the lock a replay in another tab could
 * send one of them twice. It still deletes another account's and expired ones. With nothing kept it takes no lock, so a start never
 * waits behind another tab's request.
 *
 * Each returned record names the kept change it came from (keptId), so a return
 * cut short (a tab closed after queueing a record and before deleting its copy)
 * never sends it twice: a replay deletes that copy before it sends the record,
 * and the next return deletes a copy whose record is still queued, as that
 * record now differs from it by keptId.
 *
 * Each storage step has STORAGE_STEP_MS: past that, this throws
 * StorageStepTimeoutError at once, and the return stops at its next check, still
 * holding the lock until the slow step settles.
 *
 * A kept edit, delete or move kept with the revision of its item returns only
 * while `itemRevision` says the server still holds that revision, so it never
 * replaces a change made since on another device. One whose item changed or
 * went stays kept, listed in changedIds and never sent; one whose revision
 * could not be read stays kept for the next start. These reads share
 * ITEM_CHECK_MS, and a read past it is not waited for.
 */
export async function restoreKeptChanges(input: {
  account: KeepingAccount
  accountFingerprint: string
  accountEpoch: number
  now?: number
  lockWaitMs?: number
  storageStepMs?: number
  /**
   * The revision the server holds now of the item a kept change edits, deletes or moves, or null when
   * that item or its collection is gone; throws when it cannot be read.
   */
  itemRevision?: (record: QueueEntry) => Promise<string | null>
  itemCheckMs?: number
}): Promise<RestoreResult> {
  const clock = stepClock(input.storageStepMs ?? STORAGE_STEP_MS)
  const any = await Promise.race([clock.step(readAll()), clock.timedOut])
  if (any.length === 0) return { restored: 0, unreadable: 0, unreadableIds: [], changedIds: [] }
  // Deleting another account's kept changes, and expired ones, sends nothing and needs no lock: they go
  // at this start even when it cannot take the lock, or in a browser without Web Locks.
  await deleteOtherKeptChanges(input.accountFingerprint, input.accountEpoch, input.now, input.storageStepMs)
  if (!hasReplayLock()) {
    logger.warn('[kept-changes] Kept changes are not returned in a browser without Web Locks')
    return { restored: 0, unreadable: 0, unreadableIds: [], changedIds: [] }
  }
  return underExclusiveLock(clock, input.lockWaitMs ?? REPLAY_LOCK_WAIT_MS, () => restoreKeptChangesLocked(input, clock))
}

async function restoreKeptChangesLocked(input: Parameters<typeof restoreKeptChanges>[0], clock: StepClock): Promise<RestoreResult> {
  const { account, accountFingerprint, accountEpoch } = input
  const now = input.now ?? Date.now()
  const current = () => isCurrent(accountEpoch) && !clock.expired
  const check = () => {
    if (!current()) throw new AccountBoundaryChangedError()
  }
  const all = await clock.step(readAll())
  check()
  await deleteNotReturnable(all, accountFingerprint, current, now, clock)
  check()
  const mine = all.filter((change) => change.accountFingerprint === accountFingerprint && change.keptAt + KEPT_CHANGES_MS > now)
  if (mine.length === 0) return { restored: 0, unreadable: 0, unreadableIds: [], changedIds: [] }
  // Records still queued, such as those a keep that failed left there while the session stayed: each is as
  // new as its copy or newer.
  const queuedRecords = await clock.step(getQueuedMutations())
  check()
  const queued = new Map(queuedRecords.map((record) => [record.id, record]))
  // This account's queued records of each item. One created after a change was kept was queued since,
  // made on the item as this browser had it; one created before it was left by a keep that failed
  // after an earlier round removed others of its item.
  const queuedOfItem = new Map<string, QueueEntry[]>()
  for (const record of queuedRecords) {
    if (record.accountFingerprint !== accountFingerprint) continue
    const key = itemKey(record)
    queuedOfItem.set(key, [...(queuedOfItem.get(key) ?? []), record])
  }
  const guard: OfflineQueueAccountGuard = { accountEpoch, accountFingerprint }
  const manager = account.getCollectionManager()
  let restored = 0
  const unreadableIds: string[] = []
  const changedIds: string[] = []
  const revisions = itemRevisionReader(input.itemRevision, input.itemCheckMs ?? ITEM_CHECK_MS)
  // The changes of one item return together: while one of them stays kept, so do the others, so none
  // is sent out of order, such as a delete before the edit made first.
  const heldItems = new Set<string>()
  const returning: Array<{ stored: StoredKeptChange; change: KeptChange; itemQueued: boolean }> = []
  for (const stored of mine) {
    const change = await openKeptChange(manager, stored, accountFingerprint)
    check()
    if (!change) {
      unreadableIds.push(stored.id)
      continue
    }
    // Past 30 days by its sealed time it is deleted, never sent: the stored time, read above, can be
    // changed on the device; the sealed one cannot.
    if (change.keptAt + KEPT_CHANGES_MS <= now) {
      await clock.step(deleteWhere((candidate) => candidate?.id === stored.id, current))
      check()
      continue
    }
    const inQueue = queued.get(change.record.id)
    // The queued record stays, and the copy goes, unless the copy holds open the payload of the
    // same form of it: then the copy replaces it, as when the envelope key that sealed it is gone.
    // A content-free record is never replaced: an edit since changed only its item copy.
    if (inQueue && (change.payload === undefined || JSON.stringify(withoutSealed(inQueue)) !== JSON.stringify(change.record))) {
      await clock.step(deleteWhere((candidate) => candidate?.id === stored.id, current))
      check()
      continue
    }
    // Its item was changed here since, by a record queued after this change was kept, made on the item
    // as this browser has it. A kept edit, delete or move is replaced by that record, as the queue
    // merges a newer edit into a pending one or reverts a pending move that an edit in the source
    // follows: it is never sent. It waits, kept, while that record is queued, sent or not, failed or
    // held, and is deleted at the first start with none queued: that record was sent or discarded. A
    // create, or a sealed note or contact edit whose content the newer one may not hold, returns and
    // replays first. A record of its item left by an interrupted keep is older: the change returns beside
    // it, in its place by creation time. Either way without its item copy, which would replace the
    // newer one the queued records replay from.
    const ofItem = inQueue ? [] : queuedOfItem.get(itemKey(change.record)) ?? []
    const newer = ofItem.filter((record) => record.createdAt > change.keptAt)
    if ((newer.length > 0 || change.waiting) && ['update', 'delete', 'move'].includes(change.record.type)) {
      if (newer.length > 0) {
        if (!change.waiting) await clock.step(markWaiting(manager, stored, change, current))
        check()
        heldItems.add(itemKey(change.record))
        continue
      }
      await clock.step(deleteWhere((candidate) => candidate?.id === stored.id, current))
      check()
      continue
    }
    if (change.etag !== undefined) {
      const revision = await revisions.revision(change.record)
      check()
      // Not read (no connection, or past the time for these reads): it stays kept for the next start.
      if (revision === undefined) {
        heldItems.add(itemKey(change.record))
        continue
      }
      // Changed or gone on the server since it was kept: sent, it would replace or recreate that.
      if (revision !== change.etag) {
        changedIds.push(stored.id)
        heldItems.add(itemKey(change.record))
        continue
      }
    }
    returning.push({ stored, change, itemQueued: ofItem.length > 0 })
  }
  // Every payload is sealed for the queue before any change returns: one that cannot be sealed yet (no
  // envelope key) stays kept for the next start, with its item's other changes and every later payload.
  const resealed = new Map<string, NonNullable<QueueEntry['sealed']>>()
  let envelopeReady = true
  for (const { stored, change } of returning) {
    if (change.payload === undefined || heldItems.has(itemKey(change.record))) continue
    const binding = envelopeReady ? payloadBinding({ ...change.record, keptId: stored.id }, accountFingerprint, change.serverUrl!) : null
    const sealed = binding === null ? null : await clock.step(sealQueuePayload(change.payload, binding, accountEpoch))
    check()
    if (!sealed) {
      envelopeReady = false
      heldItems.add(itemKey(change.record))
      continue
    }
    resealed.set(stored.id, sealed)
  }
  // The changes of one item go back to the queue together, and their copies are deleted in one
  // transaction, so a failure leaves none of them queued.
  const items = new Map<string, typeof returning>()
  for (const entry of returning) {
    const key = itemKey(entry.change.record)
    if (heldItems.has(key)) continue
    const group = items.get(key)
    if (group) group.push(entry)
    else items.set(key, [entry])
  }
  for (const group of items.values()) {
    let records = group.map(({ stored, change }): QueueEntry => {
      const record: QueueEntry = { ...change.record, keptId: stored.id }
      if (change.payload !== undefined) {
        record.sealed = resealed.get(stored.id)
      } else if (record.sealed) {
        // Its payload did not open when it was kept: listed as unreadable, never sent.
        record.held = 'unreadable'
      }
      return record
    })
    // An item created offline and edited or deleted since, before it reached the server: its edits
    // and delete, queued without an item on the server to name, never sync on their own. They go into
    // its create, as the queue merges them: an edit's content and collection replace the create's, and
    // a delete cancels both.
    const created = records.find((record) => record.type === 'create')
    const since = created
      ? (queuedOfItem.get(itemKey(created)) ?? []).filter((record) => !record.itemUid && record.tempId === created.tempId)
      : []
    if (since.some((record) => record.type === 'delete')) {
      const copies = new Set(group.map(({ stored }) => stored.id))
      await clock.step(deleteWhere((candidate) => candidate !== null && copies.has(candidate.id), current))
      check()
      // Left queued after a failure here, the delete only stays unsent: its item never reached the server.
      await clock.step(removeKeptEntries(since, current)).catch(() => {})
      check()
      continue
    }
    if (created && since.length > 0) {
      const merged = since.reduce<QueueEntry>((record, edit) => (
        { ...record, collectionUid: edit.collectionUid ?? record.collectionUid, content: edit.content ?? record.content }
      ), created)
      records = records.map((record) => (record.id === created.id ? merged : record))
    }
    await clock.step(putKeptItems(group.flatMap(({ change, itemQueued }) => (itemQueued ? [] : change.items ?? [])), accountEpoch, accountFingerprint))
    check()
    await clock.step(putKeptEntries(records, guard))
    const copies = new Set(group.map(({ stored }) => stored.id))
    try {
      await clock.step(deleteWhere((candidate) => candidate !== null && copies.has(candidate.id), current))
    } catch (err) {
      // The copies stay, so the records leave the queue again: sent now, they would be sent again next time.
      await clock.step(removeKeptEntries(records)).catch(() => {})
      throw err
    }
    check()
    // Taken in above: left queued after a failure here, an edit only stays unsent beside its create.
    if (since.length > 0) await clock.step(removeKeptEntries(since, current)).catch(() => {})
    check()
    restored += records.length
  }
  return { restored, unreadable: unreadableIds.length, unreadableIds, changedIds }
}

export interface KeptChangesSummary {
  count: number
  /** When the earliest of them is deleted (ms epoch). */
  keptUntil: number
}

/** How many changes are kept, and until when; readable without any key. */
export async function readKeptChangesSummary(accountFingerprint?: string, now = Date.now()): Promise<KeptChangesSummary | null> {
  const live = (await readAll()).filter((change) => change.keptAt + KEPT_CHANGES_MS > now
    && (accountFingerprint === undefined || change.accountFingerprint === accountFingerprint))
  if (live.length === 0) return null
  return { count: live.length, keptUntil: Math.min(...live.map((change) => change.keptAt)) + KEPT_CHANGES_MS }
}

/** The ids of the kept changes of an account, or of every account when none is named (the Log out count). */
export async function readKeptChangeIds(accountFingerprint?: string, now = Date.now()): Promise<string[]> {
  return (await readAll())
    .filter((change) => (accountFingerprint === undefined || change.accountFingerprint === accountFingerprint) && change.keptAt + KEPT_CHANGES_MS > now)
    .map((change) => change.id)
}

/**
 * Deletes the kept change a queued record was returned from, before a replay sends that record
 * (#1267): a return cut short leaves the copy, which would send it again at the next return.
 */
export async function dropReturnedKeptChange(keptId: string): Promise<void> {
  await deleteWhere((change) => change?.id === keptId)
}

/** Deletes every kept change (Log out, Delete now), or only one account's. */
export async function deleteKeptChanges(current?: () => boolean, accountFingerprint?: string): Promise<void> {
  await deleteWhere((change) => accountFingerprint === undefined || !change || change.accountFingerprint === accountFingerprint, current)
}

/**
 * Delete now: deletes the kept changes `ids` names, those the notice counted, under the exclusive replay
 * lock, so a sign-in returning them in another tab runs wholly before or after it, and changes kept
 * meanwhile stay. Resolves how many it deleted: none when that return took them. Throws
 * ReplayLockNotGrantedError when the lock is not granted in time.
 */
export async function deleteKeptChangesNow(ids: readonly string[], lockWaitMs = REPLAY_LOCK_WAIT_MS): Promise<number> {
  const clock = stepClock(STORAGE_STEP_MS)
  const deleteAll = async () => {
    const count = (await clock.step(readAll())).filter((change) => ids.includes(change.id)).length
    await clock.step(deleteWhere((change) => change !== null && ids.includes(change.id)))
    return count
  }
  // Without Web Locks nothing is returned in this browser, so nothing can race the delete.
  if (!hasReplayLock()) return deleteAll()
  return underExclusiveLock(clock, lockWaitMs, deleteAll)
}

/** Deletes kept changes older than 30 days; run at every start. */
export async function deleteExpiredKeptChanges(now = Date.now()): Promise<void> {
  try {
    await deleteWhere((change) => !change || change.keptAt + KEPT_CHANGES_MS <= now)
  } catch (err) {
    logger.warn('[kept-changes] Expired changes could not be deleted', getSafeErrorDetails(err))
  }
}

interface HeldKeptChanges {
  accountFingerprint: string
  /** The kept changes listed; changes not yet tried are not among them. */
  ids: string[]
  summary: KeptChangesSummary
}

/** The kept changes on this device, for the sign-in page: Delete now deletes these ids only. */
export interface DeviceKeptChanges extends KeptChangesSummary {
  ids: readonly string[]
}

interface KeptChangesState {
  /** All kept changes on this device, for the sign-in page. */
  summary: DeviceKeptChanges | null
  /** The signed-in account's kept changes that did not open, after its restore. */
  unreadable: HeldKeptChanges | null
  /** The signed-in account's kept changes whose item changed on the server since, after its restore. */
  changed: HeldKeptChanges | null
  /** What the last session end did not keep: note text only in its page, or changes it then deleted. */
  notKept: NotKept | null
}

/** Note text storage did not take, or changes the keep failed on, which were deleted with the rest. */
export type NotKept = 'note-text' | 'changes'

export const useKeptChangesStore = create<KeptChangesState>(() => ({ summary: null, unreadable: null, changed: null, notKept: null }))

/** Records, for the sign-in page, what the session end that just ran did not keep; null clears it. */
export function reportNotKept(what: NotKept | null): void {
  // Deleted changes, which may include note text, are the wider loss: note text alone never narrows it.
  useKeptChangesStore.setState((state) => ({ notKept: what === 'note-text' && state.notKept === 'changes' ? 'changes' : what }))
}

/** Those of `ids` still kept for the account, or null when none is. */
async function readHeld(accountFingerprint: string, ids: readonly string[], now = Date.now()): Promise<HeldKeptChanges | null> {
  if (ids.length === 0) return null
  const live = (await readAll()).filter((change) => change.accountFingerprint === accountFingerprint
    && ids.includes(change.id) && change.keptAt + KEPT_CHANGES_MS > now)
  if (live.length === 0) return null
  return {
    accountFingerprint,
    ids: live.map((change) => change.id),
    summary: { count: live.length, keptUntil: Math.min(...live.map((change) => change.keptAt)) + KEPT_CHANGES_MS },
  }
}

/** Reads the kept changes again for the sign-in page and the banner. Never throws. */
export async function refreshKeptChanges(): Promise<void> {
  try {
    const now = Date.now()
    const live = (await readAll()).filter((change) => change.keptAt + KEPT_CHANGES_MS > now)
    const summary: DeviceKeptChanges | null = live.length === 0 ? null : {
      count: live.length,
      keptUntil: Math.min(...live.map((change) => change.keptAt)) + KEPT_CHANGES_MS,
      ids: live.map((change) => change.id),
    }
    const { unreadable, changed } = useKeptChangesStore.getState()
    const stillUnreadable = unreadable ? await readHeld(unreadable.accountFingerprint, unreadable.ids) : null
    const stillChanged = changed ? await readHeld(changed.accountFingerprint, changed.ids) : null
    useKeptChangesStore.setState({ summary, unreadable: stillUnreadable, changed: stillChanged })
  } catch (err) {
    logger.warn('[kept-changes] Kept changes could not be read', getSafeErrorDetails(err))
  }
}

/**
 * Records, for the banner, which of the signed-in account's kept changes did not open and which were
 * not sent because their item changed on the server since; null clears both.
 */
export async function reportUnreadableKeptChanges(accountFingerprint: string | null, ids: readonly string[] = [], changedIds: readonly string[] = []): Promise<void> {
  const unreadable = accountFingerprint ? await readHeld(accountFingerprint, ids) : null
  const changed = accountFingerprint ? await readHeld(accountFingerprint, changedIds) : null
  useKeptChangesStore.setState({ unreadable, changed })
  await refreshKeptChanges()
}

/** Deletes the account's kept changes the banner lists as unreadable, and only those. */
export function discardUnreadableKeptChanges(accountFingerprint: string): Promise<void> {
  return discardHeld(accountFingerprint, 'unreadable')
}

/** Deletes the account's kept changes the banner lists as changed on the server since, and only those. */
export function discardChangedKeptChanges(accountFingerprint: string): Promise<void> {
  return discardHeld(accountFingerprint, 'changed')
}

async function discardHeld(accountFingerprint: string, which: 'unreadable' | 'changed'): Promise<void> {
  const held = useKeptChangesStore.getState()[which]
  if (!held || held.accountFingerprint !== accountFingerprint) return
  const ids = held.ids
  try {
    await deleteWhere((change) => change !== null && change.accountFingerprint === accountFingerprint && ids.includes(change.id))
  } finally {
    await refreshKeptChanges()
  }
}

/** Test-only reset. */
export async function _resetKeptChangesForTests(): Promise<void> {
  if (dbPromise) {
    try {
      (await dbPromise).close()
    } catch {
      // ignore
    }
  }
  dbPromise = null
  useKeptChangesStore.setState({ summary: null, unreadable: null, changed: null, notKept: null })
}
