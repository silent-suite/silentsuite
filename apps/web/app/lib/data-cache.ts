/**
 * Encrypted local storage for offline edits — IndexedDB-backed values.
 *
 * Holds the browser-local AES-GCM envelope key, the account fingerprint meta
 * record, the sealed offline-queue payload helpers, and the encrypted replay
 * payloads of content-free queued updates (the `items` store). Item content is
 * decrypted at the public call boundary but encrypted before it reaches
 * IndexedDB; PIM content is never stored as raw iCal/vCard/vTodo text.
 *
 * SCOPE: This module follows the same raw-IDB pattern as `secure-storage.ts`
 * and `offline-queue.ts` — no `idb` / Dexie dependency.
 *
 * AT-REST ENCRYPTION: item content writes are skipped until the encrypted
 * envelope is ready.
 *
 * The `collections` store holds collection key pins (see
 * `collectionKeyPinStore`): one fingerprint of each collection's key, keyed by
 * collection UID and tagged with the account. It is read on every collection
 * listing and fetch, so it must not be removed as unused. Unlike the rest of
 * this database, pins survive logout; another account's pins, and rows that
 * older builds left there, are removed when `ensureFingerprint` runs.
 */
import { logger } from '@/app/lib/logger'
import { AccountBoundaryChangedError, assertCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { updateWebSyncRows, type Observed, type WebSyncRow } from './web-sync-context'
import { withAccountStorageGuard } from '@/app/lib/account-storage-guard'
import { updateActivityRecord, type ActivityCode, type ActivityLog } from './activity-log'
import { DISPLAY_VERSION, MS_PER_HOUR } from './constants'
import type { CollectionKeyPinStore } from '@silentsuite/core'

export type CollectionTypeKey = 'calendar' | 'tasks' | 'contacts' | 'notes' | 'preferences'

export interface CachedItem {
  itemUid: string
  collectionType: CollectionTypeKey
  collectionUid: string
  /** Already-decrypted iCal / vCard / vTodo string */
  content: string
  /** Last time we wrote this record to the cache (ms epoch) */
  lastModified: number
}

interface StoredItem {
  itemUid: string
  collectionType: CollectionTypeKey
  collectionUid: string
  /** AES-GCM IV bytes */
  iv: number[]
  /** AES-GCM ciphertext bytes */
  ct: number[]
  lastModified: number
}

export interface CacheMeta {
  /** Hash or username of the Etebase account this cache belongs to */
  accountFingerprint: string | null
  /** Schema version of the cache; bumped when shapes change to force re-sync */
  cacheSchemaVersion: number
  /** Last time the cache was wholesale invalidated (logout, schema bump) */
  lastInvalidatedAt: number | null
}

interface StoredCollectionKeyPin {
  collectionUid: string
  /** The `CacheMeta.accountFingerprint` of the account that pinned it. */
  account: string
  fingerprint: string
}

/** Bumped on shape changes to the cached records. */
export const CACHE_SCHEMA_VERSION = 5

const DB_NAME = 'silentsuite-data-cache'
const DB_VERSION = 5
const STORE_ITEMS = 'items'
const STORE_COLLECTIONS = 'collections'
const STORE_META = 'meta'
const STORE_CRYPTO = 'crypto'

const META_KEY = 'singleton'
const ENVELOPE_KEY = 'envelope-key'

let dbPromise: Promise<IDBDatabase> | null = null
let encryptedCacheAvailableForTests: boolean | null = null
let envelopeKey: CryptoKey | null = null
let envelopeReady = false

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function hasWebCrypto(): boolean {
  return Boolean(globalThis.crypto?.subtle && globalThis.crypto?.getRandomValues)
}

function hasEncryptedCacheEnvelope(): boolean {
  if (encryptedCacheAvailableForTests !== null) {
    return encryptedCacheAvailableForTests && envelopeKey !== null
  }
  return hasWebCrypto() && envelopeReady && envelopeKey !== null
}

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not available'))
      return
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = (event) => {
      const db = request.result
      // v5 stores item content as ciphertext and reintroduces the crypto key
      // store after the v4 rollback. Wipe earlier local-cache schemas rather
      // than trying to reinterpret plaintext/v3 crypto records.
      if (event.oldVersion > 0 && event.oldVersion < 5) {
        for (const storeName of [STORE_ITEMS, STORE_COLLECTIONS, STORE_META, STORE_CRYPTO]) {
          if (db.objectStoreNames.contains(storeName)) db.deleteObjectStore(storeName)
        }
      }
      if (!db.objectStoreNames.contains(STORE_ITEMS)) {
        const items = db.createObjectStore(STORE_ITEMS, { keyPath: 'itemUid' })
        items.createIndex('byCollectionType', 'collectionType', { unique: false })
        items.createIndex('byCollectionUid', 'collectionUid', { unique: false })
      }
      if (!db.objectStoreNames.contains(STORE_COLLECTIONS)) {
        db.createObjectStore(STORE_COLLECTIONS, { keyPath: 'collectionUid' })
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META)
      }
      if (!db.objectStoreNames.contains(STORE_CRYPTO)) {
        db.createObjectStore(STORE_CRYPTO)
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => {
      dbPromise = null
      reject(request.error)
    }
  })
  return dbPromise
}

function withStore<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDB().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(storeName, mode)
        const store = tx.objectStore(storeName)
        const req = fn(store)
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      }),
  )
}

async function getStoredEnvelopeKey(): Promise<CryptoKey | null> {
  try {
    const key = await withStore<CryptoKey | undefined>(STORE_CRYPTO, 'readonly', (store) => store.get(ENVELOPE_KEY))
    return key ?? null
  } catch (err) {
    logger.warn('[data-cache] encrypted envelope key read failed', err)
    throw err
  }
}

async function putStoredEnvelopeKey(key: CryptoKey, accountEpoch?: number): Promise<CryptoKey> {
  if (accountEpoch === undefined) {
    const db = await openDB()
    return new Promise<CryptoKey>((resolve, reject) => {
      const tx = db.transaction(STORE_CRYPTO, 'readwrite')
      const store = tx.objectStore(STORE_CRYPTO)
      const getReq = store.get(ENVELOPE_KEY)
      let adopted = key
      let settled = false
      const fail = (error: unknown) => {
        if (settled) return
        settled = true
        reject(error)
      }
      getReq.onsuccess = () => {
        const existing = getReq.result as CryptoKey | undefined
        if (existing) adopted = existing
        else store.put(key, ENVELOPE_KEY)
      }
      getReq.onerror = () => fail(getReq.error)
      tx.oncomplete = () => {
        if (settled) return
        settled = true
        resolve(adopted)
      }
      tx.onerror = () => fail(tx.error)
      tx.onabort = () => fail(tx.error ?? new DOMException('Transaction aborted', 'AbortError'))
    })
  }
  const expectedFingerprint = (await getMeta())?.accountFingerprint
  assertCurrentAccountEpoch(accountEpoch)
  if (!expectedFingerprint) throw new AccountBoundaryChangedError()
  const db = await openDB()
  assertCurrentAccountEpoch(accountEpoch)
  return new Promise<CryptoKey>((resolve, reject) => {
    const tx = db.transaction([STORE_CRYPTO, STORE_META], 'readwrite')
    const cryptoStore = tx.objectStore(STORE_CRYPTO)
    const metaStore = tx.objectStore(STORE_META)
    const metaReq = metaStore.get(META_KEY)
    let settled = false
    let adopted = key
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      reject(error)
    }
    const abortForBoundary = () => {
      fail(new AccountBoundaryChangedError())
      try { tx.abort() } catch { /* transaction already finished */ }
    }
    metaReq.onsuccess = () => {
      if ((metaReq.result as CacheMeta | undefined)?.accountFingerprint !== expectedFingerprint) {
        abortForBoundary()
        return
      }
      const existingReq = cryptoStore.get(ENVELOPE_KEY)
      existingReq.onsuccess = () => {
        const existing = existingReq.result as CryptoKey | undefined
        if (existing) adopted = existing
        else cryptoStore.put(key, ENVELOPE_KEY)
        const commitGuard = metaStore.get(META_KEY)
        commitGuard.onsuccess = () => {
          try { assertCurrentAccountEpoch(accountEpoch) } catch { abortForBoundary() }
        }
        commitGuard.onerror = () => fail(commitGuard.error)
      }
      existingReq.onerror = () => fail(existingReq.error)
    }
    metaReq.onerror = () => fail(metaReq.error)
    tx.oncomplete = () => {
      if (settled) return
      settled = true
      resolve(adopted)
    }
    tx.onerror = () => fail(tx.error)
    tx.onabort = () => fail(tx.error ?? new DOMException('Transaction aborted', 'AbortError'))
  })
}

/**
 * Ensure the encrypted cache envelope is ready for this browser session.
 * Returns false instead of throwing so cache enablement always fails closed.
 */
export async function ensureEncryptedEnvelope(accountEpoch?: number): Promise<boolean> {
  if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
  if (!hasWebCrypto()) {
    envelopeKey = null
    envelopeReady = false
    return false
  }

  if (envelopeKey && envelopeReady) return true

  try {
    const existing = await getStoredEnvelopeKey()
    if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
    if (existing) {
      envelopeKey = existing
      envelopeReady = true
      return true
    }

    const generated = await globalThis.crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    )
    if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
    const adopted = await putStoredEnvelopeKey(generated, accountEpoch)
    if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
    envelopeKey = adopted
    envelopeReady = true
    return true
  } catch (err) {
    if (err instanceof AccountBoundaryChangedError) throw err
    logger.warn('[data-cache] encrypted envelope unavailable', err)
    envelopeKey = null
    envelopeReady = false
    return false
  }
}

async function encryptContent(content: string): Promise<{ iv: number[]; ct: number[] }> {
  if (!envelopeKey) throw new Error('Encrypted cache envelope is unavailable')
  const iv = new Uint8Array(12)
  globalThis.crypto.getRandomValues(iv)
  const encrypted = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    envelopeKey,
    encoder.encode(content),
  )
  return {
    iv: Array.from(iv),
    ct: Array.from(new Uint8Array(encrypted)),
  }
}

/**
 * Seal offline-queue custody (#744 K4) under the freshly re-read stored
 * envelope key, with the record identity as AES-GCM associated data. Returns
 * null when no stored key exists; a key-read error throws to the caller.
 */
export async function sealQueuePayload(
  plaintext: string,
  associatedData: string,
  accountEpoch?: number,
): Promise<{ iv: number[]; ct: number[] } | null> {
  if (!hasWebCrypto()) return null
  const key = await getStoredEnvelopeKey()
  if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
  if (!key) return null
  const iv = new Uint8Array(12)
  globalThis.crypto.getRandomValues(iv)
  const encrypted = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(associatedData) },
    key,
    encoder.encode(plaintext),
  )
  if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
  return { iv: Array.from(iv), ct: Array.from(new Uint8Array(encrypted)) }
}

export type OpenedQueuePayload =
  | { kind: 'opened'; plaintext: string; resealed: { iv: number[]; ct: number[] } | null }
  | { kind: 'not-ready' }
  | { kind: 'unreadable' }

async function tryOpen(key: CryptoKey, iv: number[], ct: number[], associatedData: string): Promise<string | null> {
  try {
    const plain = await globalThis.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: Uint8Array.from(iv), additionalData: encoder.encode(associatedData) },
      key,
      Uint8Array.from(ct),
    )
    return decoder.decode(plain)
  } catch {
    return null
  }
}

/**
 * Open offline-queue custody (#744 K3) with a freshly re-read stored key and
 * the in-memory key. When only an old in-memory key opens it, the identical
 * plaintext is re-sealed under the stored key for the caller to CAS back.
 * No usable key is `not-ready` (keep pending); keys that all fail are
 * `unreadable` (hold the ciphertext, never drop it).
 */
export async function openQueuePayload(
  sealed: { iv: unknown; ct: unknown } | undefined,
  associatedData: string,
  accountEpoch?: number,
): Promise<OpenedQueuePayload> {
  if (!hasWebCrypto()) return { kind: 'not-ready' }
  if (!sealed || !Array.isArray(sealed.iv) || !Array.isArray(sealed.ct)) return { kind: 'unreadable' }
  const iv = sealed.iv as number[]
  const ct = sealed.ct as number[]
  const inMemory = envelopeKey
  let stored: CryptoKey | null
  try {
    stored = await getStoredEnvelopeKey()
  } catch {
    return { kind: 'not-ready' }
  }
  if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
  if (!inMemory && !stored) return { kind: 'not-ready' }
  if (stored) {
    const plaintext = await tryOpen(stored, iv, ct, associatedData)
    if (plaintext !== null) return { kind: 'opened', plaintext, resealed: null }
  }
  if (inMemory) {
    const plaintext = await tryOpen(inMemory, iv, ct, associatedData)
    if (plaintext !== null) {
      if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
      const resealed = stored ? await sealQueuePayload(plaintext, associatedData, accountEpoch) : null
      return { kind: 'opened', plaintext, resealed }
    }
  }
  return { kind: 'unreadable' }
}

/** Lowercase-hex SHA-256 of a JSON canonical form. Only ever stored inside sealed payloads. */
export async function sealedPayloadDigest(parts: readonly unknown[]): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(parts)))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function decryptStoredItem(item: StoredItem): Promise<CachedItem> {
  if (!envelopeKey) throw new Error('Encrypted cache envelope is unavailable')
  if (!Array.isArray(item.iv) || !Array.isArray(item.ct)) {
    throw new Error('Encrypted cache record is malformed')
  }
  const decrypted = await globalThis.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: Uint8Array.from(item.iv) },
    envelopeKey,
    Uint8Array.from(item.ct),
  )
  return {
    itemUid: item.itemUid,
    collectionType: item.collectionType,
    collectionUid: item.collectionUid,
    content: decoder.decode(decrypted),
    lastModified: item.lastModified,
  }
}

async function toStoredItem(item: CachedItem): Promise<StoredItem> {
  const encrypted = await encryptContent(item.content)
  return {
    itemUid: item.itemUid,
    collectionType: item.collectionType,
    collectionUid: item.collectionUid,
    iv: encrypted.iv,
    ct: encrypted.ct,
    lastModified: item.lastModified,
  }
}

// ── Items ──

/**
 * Read all cached items for a collection type.
 * Returns an empty array if the cache is empty, unavailable, or undecryptable.
 */
export async function getItemsByType(type: CollectionTypeKey): Promise<CachedItem[]> {
  if (!hasEncryptedCacheEnvelope()) return []
  try {
    const db = await openDB()
    const records = await new Promise<StoredItem[]>((resolve, reject) => {
      const tx = db.transaction(STORE_ITEMS, 'readonly')
      const idx = tx.objectStore(STORE_ITEMS).index('byCollectionType')
      const req = idx.getAll(type)
      req.onsuccess = () => resolve((req.result as StoredItem[]) ?? [])
      req.onerror = () => reject(req.error)
    })

    const items: CachedItem[] = []
    for (const record of records) {
      try {
        items.push(await decryptStoredItem(record))
      } catch (err) {
        logger.warn('[data-cache] cached item decrypt failed', { name: err instanceof Error ? err.name : 'Error' })
      }
    }
    return items
  } catch (err) {
    logger.warn('[data-cache] getItemsByType failed', err)
    return []
  }
}

async function commitItemPut(item: StoredItem, accountEpoch: number | undefined, rethrow = false): Promise<void> {
  try {
    if (accountEpoch === undefined) {
      const db = await openDB()
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_ITEMS, 'readwrite')
        tx.objectStore(STORE_ITEMS).put(item)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
      })
      return
    }

    const expectedFingerprint = (await getMeta())?.accountFingerprint
    assertCurrentAccountEpoch(accountEpoch)
    if (!expectedFingerprint) throw new AccountBoundaryChangedError()
    const db = await openDB()
    assertCurrentAccountEpoch(accountEpoch)
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_ITEMS, STORE_META], 'readwrite')
      const itemStore = tx.objectStore(STORE_ITEMS)
      const metaReq = tx.objectStore(STORE_META).get(META_KEY)
      let settled = false
      const fail = (error: unknown) => {
        if (settled) return
        settled = true
        reject(error)
      }
      const abortForBoundary = () => {
        fail(new AccountBoundaryChangedError())
        try { tx.abort() } catch { /* transaction already finished */ }
      }
      metaReq.onsuccess = () => {
        const currentFingerprint = (metaReq.result as CacheMeta | undefined)?.accountFingerprint
        if (currentFingerprint !== expectedFingerprint) {
          abortForBoundary()
          return
        }
        itemStore.put(item)
        const commitGuard = itemStore.get('__account-epoch-commit-guard__')
        commitGuard.onsuccess = () => {
          try {
            assertCurrentAccountEpoch(accountEpoch)
          } catch {
            abortForBoundary()
          }
        }
        commitGuard.onerror = () => fail(commitGuard.error)
      }
      metaReq.onerror = () => fail(metaReq.error)
      tx.oncomplete = () => {
        if (settled) return
        settled = true
        resolve()
      }
      tx.onerror = () => fail(tx.error)
      tx.onabort = () => fail(tx.error ?? new DOMException('Transaction aborted', 'AbortError'))
    })
  } catch (err) {
    if (err instanceof AccountBoundaryChangedError || rethrow) throw err
    logger.warn('[data-cache] putItem failed', err)
  }
}

/**
 * The display copies of `itemUids`, opened with the stored envelope key (or the
 * in-memory one when none is stored), for keeping at a session end (#1267).
 * Never generates a key; a copy that does not open is left out, and so is every
 * copy while the cache belongs to another account. Null when the cache's
 * account could not be read, or the stored key could not be read, even a
 * second time, and none is in memory.
 */
export async function readItemsForKeeping(itemUids: ReadonlySet<string>, accountFingerprint: string): Promise<CachedItem[] | null> {
  if (itemUids.size === 0 || !hasWebCrypto()) return []
  // A copy cached for another account, even of an item both can open, is never kept for this one.
  const readOwner = () => withStore(STORE_META, 'readonly', (store) => store.get(META_KEY)).then((meta) => ({ meta: meta as CacheMeta | undefined }), () => null)
  const owner = await readOwner()
  if (!owner) return null
  if (owner.meta?.accountFingerprint !== accountFingerprint) return []
  const readStoredKey = () => getStoredEnvelopeKey().then((stored) => ({ stored }), () => null)
  const read = await readStoredKey() ?? await readStoredKey()
  const key = read?.stored ?? envelopeKey
  if (!key) return read ? [] : null
  const records = await withStore<StoredItem[]>(STORE_ITEMS, 'readonly', (store) => store.getAll())
  const items: CachedItem[] = []
  for (const record of records ?? []) {
    if (!itemUids.has(record.itemUid) || !Array.isArray(record.iv) || !Array.isArray(record.ct)) continue
    try {
      const plain = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv: Uint8Array.from(record.iv) }, key, Uint8Array.from(record.ct))
      items.push({
        itemUid: record.itemUid,
        collectionType: record.collectionType,
        collectionUid: record.collectionUid,
        content: decoder.decode(plain),
        lastModified: record.lastModified,
      })
    } catch {
      // Not readable with this key: nothing of it can be kept.
    }
  }
  return items
}

/**
 * Stores display copies returned from changes kept at a session end (#1267)
 * under this account's envelope. Unlike putItem, it throws when a copy could
 * not be stored, so the caller keeps the change it came from, and while the
 * cache belongs to another account, whose copies readItemsForKeeping leaves out.
 */
export async function putKeptItems(items: readonly CachedItem[], accountEpoch: number, accountFingerprint: string): Promise<void> {
  if (items.length === 0) return
  const meta = await withStore<CacheMeta | undefined>(STORE_META, 'readonly', (store) => store.get(META_KEY))
  assertCurrentAccountEpoch(accountEpoch)
  if (meta?.accountFingerprint !== accountFingerprint) throw new Error('The local cache belongs to another account')
  if (!await ensureEncryptedEnvelope(accountEpoch)) throw new Error('Encrypted cache envelope is unavailable')
  for (const item of items) {
    const stored = await toStoredItem(item)
    assertCurrentAccountEpoch(accountEpoch)
    await commitItemPut(stored, accountEpoch, true)
  }
}

/**
 * Insert/update a single item. Skipped while the encrypted envelope is not
 * ready; other failures are logged and swallowed.
 */
export async function putItem(item: CachedItem, accountEpoch?: number): Promise<void> {
  if (!hasEncryptedCacheEnvelope()) return
  try {
    const stored = await toStoredItem(item)
    if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
    await commitItemPut(stored, accountEpoch)
  } catch (err) {
    if (err instanceof AccountBoundaryChangedError) throw err
    logger.warn('[data-cache] putItem failed', err)
  }
}

// ── Meta ──

/** The meta, or null when there is none; throws when it cannot be read, which getMeta reads as none. */
export async function readMeta(): Promise<CacheMeta | null> {
  const value = await withStore(STORE_META, 'readonly', (store) => store.get(META_KEY))
  return (value as CacheMeta | undefined) ?? null
}

export async function getMeta(): Promise<CacheMeta | null> {
  try {
    return await readMeta()
  } catch (err) {
    logger.warn('[data-cache] getMeta failed', err)
    return null
  }
}

export async function putMeta(meta: CacheMeta): Promise<void> {
  try {
    await withStore(STORE_META, 'readwrite', (store) => store.put(meta, META_KEY))
  } catch (err) {
    logger.warn('[data-cache] putMeta failed', err)
  }
}

export interface ActivityOwner {
  fingerprint: string
  generation: string | null
  isCurrent: () => boolean
}

interface ReportActivity {
  log: ActivityLog
  history: WebSyncRow[]
  clearedAt: number
  asOfHour: number
}

export async function accessActivityLog(owner: ActivityOwner, action?: ActivityCode | 'clear'): Promise<ActivityLog> {
  return (await accessReportActivity(owner, action)).log
}

/** Owner checks, both rings and the clear watermark share one transaction. */
export async function accessReportActivity(owner: ActivityOwner, action?: ActivityCode | 'clear' | Observed): Promise<ReportActivity> {
  const startedAt = typeof action === 'object' ? action.startedAt : Date.now()
  const db = await openDB()
  const activityKey = 'activity-log-v1'
  const contextKey = 'sync-context-v1'
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_META, 'readwrite')
    const store = tx.objectStore(STORE_META)
    const meta = store.get(META_KEY)
    const legacy = store.get(activityKey)
    const context = store.get(contextKey)
    let activity: ReportActivity = { log: { version: 1, entries: [] }, history: [], clearedAt: 0, asOfHour: Math.floor(Date.now() / MS_PER_HOUR) }
    context.onsuccess = () => {
      if (!owner.isCurrent() || meta.result?.accountFingerprint !== owner.fingerprint) {
        tx.abort()
        return
      }
      try {
        withAccountStorageGuard(store, owner.isCurrent, () => {
          const rawContext = context.result
          const sameOwner = rawContext?.version === 1 && rawContext.generation === owner.generation
          const clearedAt = sameOwner && Number.isSafeInteger(rawContext.clearedAt) ? rawContext.clearedAt : 0
          if (action === 'clear') {
            activity.clearedAt = Math.max(clearedAt, Date.now())
            store.delete(activityKey)
            store.put({ version: 1, generation: owner.generation, entries: [], clearedAt: activity.clearedAt }, contextKey)
            return
          }
          const now = Date.now()
          const currentAction = startedAt > clearedAt ? action : undefined
          const updated = updateActivityRecord(legacy.result, owner.generation, now, DISPLAY_VERSION,
            typeof currentAction === 'string' ? currentAction : undefined)
          const detailed = updateWebSyncRows(sameOwner ? rawContext.entries : undefined, now,
            typeof currentAction === 'object' ? currentAction : undefined)
          activity = { log: updated.log, history: detailed.history, clearedAt, asOfHour: Math.floor(now / MS_PER_HOUR) }
          if (updated.log.entries.length) {
            if (typeof currentAction === 'string' || updated.log.entries.length !== legacy.result?.entries?.length) {
              store.put(updated.record, activityKey)
            }
          } else if (legacy.result !== undefined) store.delete(activityKey)
          if (detailed.entries.length || clearedAt) {
            if (!sameOwner || detailed.changed) {
              store.put({ version: 1, generation: owner.generation, entries: detailed.entries, clearedAt }, contextKey)
            }
          } else if (rawContext !== undefined) store.delete(contextKey)
        })
      } catch {
        tx.abort()
      }
    }
    tx.oncomplete = () => owner.isCurrent() ? resolve(activity) : reject(new AccountBoundaryChangedError())
    tx.onabort = () => reject(tx.error ?? new AccountBoundaryChangedError())
    tx.onerror = () => reject(tx.error)
  })
}

// ── Whole-cache operations ──

/**
 * Wipe items, meta, and the crypto envelope. Called on logout, password
 * change, account fingerprint mismatch, or schema bump.
 *
 * Collection key pins are deliberately kept: they hold no collection content,
 * and wiping them on every logout would make the next login trust whatever
 * keys the server presents. `ensureFingerprint` removes them when a different
 * account takes over this cache.
 */
export async function clearAll(current?: () => boolean): Promise<void> {
  if (current && !current()) throw new AccountBoundaryChangedError()
  envelopeKey = null
  envelopeReady = false
  try {
    const db = await openDB()
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_ITEMS, STORE_META, STORE_CRYPTO], 'readwrite')
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error ?? new DOMException('Transaction aborted', 'AbortError'))
      withAccountStorageGuard(tx.objectStore(STORE_META), current, () => {
        tx.objectStore(STORE_ITEMS).clear()
        tx.objectStore(STORE_META).clear()
        tx.objectStore(STORE_CRYPTO).clear()
      })
    })
  } catch (err) {
    if (current) throw err
    logger.warn('[data-cache] clearAll failed', err)
  }
}

/**
 * Verify the cache belongs to the expected account and is on the current
 * schema version. If not, wipe and reseed the meta record. Returns true if
 * the cache survived the check (callers can use it), false if it was wiped.
 */
export async function ensureFingerprint(accountFingerprint: string, accountEpoch?: number, pendingSignOutCurrent?: () => boolean): Promise<boolean> {
  const assertCurrent = () => {
    if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
    if (pendingSignOutCurrent && !pendingSignOutCurrent()) throw new AccountBoundaryChangedError()
  }
  assertCurrent()
  const db = await openDB()
  assertCurrent()

  const result = await new Promise<{ survived: boolean; invalidated: boolean; eraseEnvelope: boolean }>((resolve, reject) => {
    const tx = db.transaction([STORE_ITEMS, STORE_COLLECTIONS, STORE_META, STORE_CRYPTO], 'readwrite')
    const metaStore = tx.objectStore(STORE_META)
    const metaReq = metaStore.get(META_KEY)
    let settled = false
    let survived = true
    let invalidated = false
    let eraseEnvelope = false
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      reject(error)
    }
    const abortForBoundary = () => {
      fail(new AccountBoundaryChangedError())
      try { tx.abort() } catch { /* transaction already finished */ }
    }

    metaReq.onsuccess = () => {
      try {
        assertCurrent()
      } catch {
        abortForBoundary()
        return
      }
      const meta = metaReq.result as CacheMeta | undefined
      const fingerprintMismatch = Boolean(meta?.accountFingerprint && meta.accountFingerprint !== accountFingerprint)
      const schemaMismatch = Boolean(meta && meta.cacheSchemaVersion !== CACHE_SCHEMA_VERSION)
      // Pending logout cannot retain an envelope whose account is unknown.
      eraseEnvelope = fingerprintMismatch || Boolean(pendingSignOutCurrent && !meta?.accountFingerprint)
      invalidated = eraseEnvelope || schemaMismatch
      survived = !invalidated
      const current: CacheMeta = {
        accountFingerprint,
        cacheSchemaVersion: CACHE_SCHEMA_VERSION,
        lastInvalidatedAt: invalidated ? Date.now() : (meta?.lastInvalidatedAt ?? null),
      }

      if (invalidated) {
        tx.objectStore(STORE_ITEMS).clear()
        metaStore.clear()
        if (eraseEnvelope) tx.objectStore(STORE_CRYPTO).clear()
      }
      if (!meta || invalidated || meta.accountFingerprint === null) metaStore.put(current, META_KEY)

      // Collection key pins outlive logout and schema changes (see clearAll).
      // Only another account's pins, and rows older builds left, go here.
      const pinStore = tx.objectStore(STORE_COLLECTIONS)
      const pinsReq = pinStore.getAll()
      pinsReq.onsuccess = () => {
        for (const row of pinsReq.result as Partial<StoredCollectionKeyPin>[]) {
          if (row.account !== accountFingerprint && row.collectionUid !== undefined) pinStore.delete(row.collectionUid)
        }
        const commitGuard = metaStore.get(META_KEY)
        commitGuard.onsuccess = () => {
          try {
            assertCurrent()
          } catch {
            abortForBoundary()
          }
        }
        commitGuard.onerror = () => fail(commitGuard.error)
      }
      pinsReq.onerror = () => fail(pinsReq.error)
    }
    metaReq.onerror = () => fail(metaReq.error)
    tx.oncomplete = () => {
      if (settled) return
      settled = true
      resolve({ survived, invalidated, eraseEnvelope })
    }
    tx.onerror = () => fail(tx.error)
    tx.onabort = () => fail(tx.error ?? new DOMException('Transaction aborted', 'AbortError'))
  })

  if (result.eraseEnvelope && (!pendingSignOutCurrent || pendingSignOutCurrent())) {
    envelopeKey = null
    envelopeReady = false
  }
  if (result.invalidated) {
    logger.warn('[data-cache] fingerprint or schema mismatch, clearing cache')
  }
  return result.survived
}

// ── Collection key pins ──

type PinAdmit = Parameters<CollectionKeyPinStore['update']>[1]

/**
 * Pins in IndexedDB. Reads and writes happen in one transaction, so two
 * listings racing (in this tab or another) cannot both pin the same key under
 * different collections. A pin is written only while the cache meta belongs
 * to the account that produced it, and is never replaced.
 */
async function updateStoredPins(accountFingerprint: string, admit: PinAdmit): Promise<void> {
  const db = await openDB()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_COLLECTIONS, STORE_META], 'readwrite')
    let failure: unknown
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(failure ?? tx.error)
    tx.onabort = () => reject(failure ?? tx.error ?? new DOMException('Transaction aborted', 'AbortError'))
    const pinStore = tx.objectStore(STORE_COLLECTIONS)
    const metaReq = tx.objectStore(STORE_META).get(META_KEY)
    const pinsReq = pinStore.getAll()
    pinsReq.onsuccess = () => {
      try {
        if ((metaReq.result as CacheMeta | undefined)?.accountFingerprint !== accountFingerprint) {
          throw new Error('Local cache does not belong to this account')
        }
        const pins = new Map<string, string>()
        for (const row of pinsReq.result as Partial<StoredCollectionKeyPin>[]) {
          if (row.account === accountFingerprint && typeof row.fingerprint === 'string' && row.collectionUid !== undefined) {
            pins.set(row.collectionUid, row.fingerprint)
          }
        }
        for (const [collectionUid, fingerprint] of admit(pins)) {
          if (pins.has(collectionUid)) continue
          const pin: StoredCollectionKeyPin = { collectionUid, account: accountFingerprint, fingerprint }
          pinStore.put(pin)
        }
      } catch (error) {
        failure = error
        tx.abort()
      }
    }
  })
}

/** This page's copy of every pin it has seen, per account. Pins are only ever added. */
let pagePins = new Map<string, Map<string, string>>()
let pagePinsOnly = false

function remember(accountFingerprint: string, pins: ReadonlyMap<string, string>): Map<string, string> {
  const own = pagePins.get(accountFingerprint) ?? new Map<string, string>()
  for (const [collectionUid, fingerprint] of pins) if (!own.has(collectionUid)) own.set(collectionUid, fingerprint)
  pagePins.set(accountFingerprint, own)
  return own
}

/**
 * Core's collection key pin store.
 *
 * Pins persist in IndexedDB when it works. If IndexedDB cannot be used (no
 * IndexedDB, a failed open or transaction, or a cache the fingerprint check
 * did not claim for this account), pins are kept in memory for the rest of the
 * page instead, so collections still load as they did before pins existed.
 * That still refuses two collections sharing a key and a key changing within
 * this page; only the memory of keys seen on earlier visits is lost. A refusal
 * from `admit` itself always propagates and never switches to memory.
 */
export const collectionKeyPinStore: CollectionKeyPinStore = {
  async update(accountFingerprint, admit) {
    let refused = false
    if (!pagePinsOnly) {
      try {
        await updateStoredPins(accountFingerprint, (pins) => {
          let added: ReadonlyMap<string, string>
          try {
            added = admit(pins)
          } catch (error) {
            refused = true
            throw error
          }
          // Mirrored before commit: a later failure falls back to a superset of what was stored.
          remember(accountFingerprint, pins)
          remember(accountFingerprint, added)
          return added
        })
        return
      } catch (error) {
        if (refused) throw error
        pagePinsOnly = true
        logger.warn('[data-cache] Collection key pins cannot be stored on this device; keeping them for this page only')
      }
    }
    const own = remember(accountFingerprint, new Map())
    remember(accountFingerprint, admit(new Map(own)))
  },
}

// ── Test helpers ──

/** Reset the module-level DB promise — for tests only. */
export async function _resetForTests(): Promise<void> {
  if (dbPromise) {
    try {
      const db = await dbPromise
      db.close()
    } catch {
      // ignore
    }
  }
  dbPromise = null
  encryptedCacheAvailableForTests = null
  envelopeKey = null
  envelopeReady = false
  pagePins = new Map()
  pagePinsOnly = false
}

/** Test-only hook that simulates encrypted cache availability. */
export function _setEncryptedCacheAvailableForTests(value: boolean | null): void {
  encryptedCacheAvailableForTests = value
}

/** Test-only hook that injects a real WebCrypto key without relying on IDB CryptoKey cloning. */
export function _setEnvelopeKeyForTests(key: CryptoKey | null): void {
  envelopeKey = key
  envelopeReady = key !== null
}
