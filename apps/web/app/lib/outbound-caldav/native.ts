import {
  COLLECTION_TYPE_CALENDAR, COLLECTION_TYPE_CONTACTS, COLLECTION_TYPE_NOTES, COLLECTION_TYPE_TASKS,
  CollectionKeyPinError, getCollection, isMarkdownNoteItem, parseBirthdayMarker, savedRevisionOf,
} from '@silentsuite/core'
import { MAX_ITEMS, MAX_SNAPSHOT_BYTES, PublicationError, SOURCE_FORMAT, type SourceKind } from './kinds'
import type { NativeAccount, NativeCollection, NativeItem, NativeItemManager } from './wire'

const COLLECTION_TYPES = {
  events: COLLECTION_TYPE_CALENDAR,
  tasks: COLLECTION_TYPE_TASKS,
  contacts: COLLECTION_TYPE_CONTACTS,
  notes: COLLECTION_TYPE_NOTES,
} as const
const PAGE_SIZE = 64
const MAX_PAGES = 34
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export type AssertCurrent = () => void
export interface SourceItem {
  item: NativeItem
  uid: string
  etag: string
  /** Null represents a verified revision of a notebook item whose type is not Markdown. */
  content: string | null
}

/**
 * The owner's collection `uid` if it is a usable source of `kind`, otherwise null. The fetch goes through
 * the account's collection key pins: a key that changed, or that belongs to another collection, is refused
 * even when the collection otherwise verifies, so nothing is read from or encrypted under it.
 */
export async function nativeSource(
  account: NativeAccount, uid: string, kind: SourceKind, assertCurrent: AssertCurrent,
): Promise<NativeCollection | null> {
  assertCurrent()
  let collection: NativeCollection
  try {
    collection = await getCollection(account, uid)
  } catch (error) {
    assertCurrent()
    if (error instanceof CollectionKeyPinError) return null
    throw error
  }
  assertCurrent()
  if (collection.uid !== uid || collection.isDeleted || collection.accessLevel !== 1
    || !collection.verify() || collection.getCollectionType() !== COLLECTION_TYPES[kind]) return null
  if (kind === 'events') {
    const items = account.getCollectionManager().getItemManager(collection)
    const { content } = await readRawItem(items, collection.item, kind, assertCurrent)
    if (parseBirthdayMarker(content)) return null
  }
  return collection
}

async function readRawItem(manager: NativeItemManager, item: NativeItem, kind: SourceKind, assertCurrent: AssertCurrent) {
  assertCurrent()
  if (item.isMissingContent) {
    // A native read can omit repeated chunk bytes once its prefetch limit is reached.
    await manager.downloadContent(item)
    assertCurrent()
  }
  const bytes = await item.getContent()
  assertCurrent()
  if (bytes.byteLength > SOURCE_FORMAT[kind].maxBytes) throw new PublicationError('item_too_large')
  try {
    return { content: decoder.decode(bytes), size: bytes.byteLength }
  } catch {
    throw new PublicationError('invalid_item')
  }
}

/** Page from scratch. Use the collection token for CAS, separate from the item paging cursor. */
export async function readSource(
  manager: NativeItemManager, collection: NativeCollection, kind: SourceKind, assertCurrent: AssertCurrent,
  budget = { items: MAX_ITEMS, bytes: MAX_SNAPSHOT_BYTES }, added = 0,
): Promise<SourceItem[]> {
  const result: SourceItem[] = []
  const seenItems = new Set<string>()
  const seenTokens = new Set<string>()
  let cursor: string | undefined
  let sawRoot = false
  for (let pageNumber = 0; pageNumber < MAX_PAGES; pageNumber++) {
    assertCurrent()
    const page = await manager.list({ stoken: cursor, limit: PAGE_SIZE, withCollection: true })
    assertCurrent()
    if (!Array.isArray(page.data) || page.data.length > PAGE_SIZE) throw new PublicationError('source_unavailable')
    for (const item of page.data) {
      if (!item.uid || item.collectionUid !== collection.uid || seenItems.has(item.uid) || !item.verify()) {
        throw new PublicationError('source_unavailable')
      }
      seenItems.add(item.uid)
      if (item.uid === collection.uid) {
        if (item.isDeleted || savedRevisionOf(item) !== collection.etag) throw new PublicationError('source_unavailable')
        sawRoot = true
        continue
      }
      if (item.isDeleted) continue
      if (--budget.items < 0) throw new PublicationError('share_too_large')
      const etag = savedRevisionOf(item)
      if (!etag) throw new PublicationError('source_unavailable')
      if (kind === 'notes' && !isMarkdownNoteItem(item.getMeta())) {
        result.push({ item, uid: item.uid, etag, content: null })
        continue
      }
      const { content, size } = await readRawItem(manager, item, kind, assertCurrent)
      budget.bytes -= size
      if (budget.bytes < 0) throw new PublicationError('share_too_large')
      result.push({ item, uid: item.uid, etag, content })
    }
    if (page.done === true && sawRoot) {
      // Every listed row, the root and deleted items included, takes room in the page budget, and so does
      // each row a recipient write is about to add. One that would not fit could never be listed again.
      if (seenItems.size + added > PAGE_SIZE * MAX_PAGES) throw new PublicationError('share_too_large')
      return result
    }
    if (page.done !== false || !page.stoken || seenTokens.has(page.stoken) || page.data.length === 0) break
    seenTokens.add(page.stoken)
    cursor = page.stoken
  }
  throw new PublicationError('source_unavailable')
}
