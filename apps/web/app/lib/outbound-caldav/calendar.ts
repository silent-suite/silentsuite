import { COLLECTION_TYPE_CALENDAR, parseBirthdayMarker, savedRevisionOf } from '@silentsuite/core'
import { readCalendar, single, textValue } from './projection-ical'
import type { NativeCollection, NativeCollectionManager, NativeItem, NativeItemManager } from './wire'

export const MAX_RESOURCE_BYTES = 128 * 1024
export const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024
const MAX_ITEMS = 2000
const PAGE_SIZE = 64
const MAX_PAGES = 34
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
export type AssertCurrent = () => void
export interface SourceItem { item: NativeItem; uid: string; etag: string; ics: string }

export function byteLength(text: string): number {
  return encoder.encode(text).byteLength
}

/** Validate the component envelope and one immutable VEVENT UID without reserializing the original. */
export function calendarUID(ics: string): string | null {
  if (byteLength(ics) > MAX_RESOURCE_BYTES) return null
  try {
    const calendar = readCalendar(ics, false)
    const recurrenceIds = new Set<string | undefined>()
    let uid: string | null = null
    for (const component of calendar.children) {
      if (component.name !== 'VEVENT') continue
      const property = single(component, 'UID')
      if (!property || property.params.size || !property.value.trim() || byteLength(property.value) > 1024) return null
      const current = textValue(property)
      const recurrence = single(component, 'RECURRENCE-ID')?.value
      if ((uid !== null && uid !== current) || recurrenceIds.has(recurrence)) return null
      uid = current
      recurrenceIds.add(recurrence)
    }
    return uid
  } catch {
    return null
  }
}

export async function nativeCalendar(manager: NativeCollectionManager, uid: string, assertCurrent: AssertCurrent): Promise<NativeCollection | null> {
  assertCurrent()
  const collection = await manager.fetch(uid)
  assertCurrent()
  if (collection.uid !== uid || collection.isDeleted || collection.accessLevel !== 1
    || !collection.verify() || collection.getCollectionType() !== COLLECTION_TYPE_CALENDAR) return null
  const root = collection.item
  const contents = await readRawItem(manager.getItemManager(collection), root, assertCurrent)
  assertCurrent()
  return parseBirthdayMarker(contents) ? null : collection
}

async function readRawItem(manager: NativeItemManager, item: NativeItem, assertCurrent: AssertCurrent) {
  assertCurrent()
  if (item.isMissingContent) {
    // A native read can omit repeated chunk bytes once its prefetch limit is reached.
    await manager.downloadContent(item)
    assertCurrent()
  }
  const bytes = await item.getContent()
  assertCurrent()
  if (bytes.byteLength > MAX_RESOURCE_BYTES) throw new Error('Calendar item is too large')
  return decoder.decode(bytes)
}

/** Page from scratch. Use the collection token for CAS, never the item paging cursor. */
export async function readSource(manager: NativeItemManager, collection: NativeCollection, assertCurrent: AssertCurrent): Promise<SourceItem[]> {
  const result: SourceItem[] = []
  const seenItems = new Set<string>()
  const seenTokens = new Set<string>()
  let cursor: string | undefined
  let total = 0
  let sawRoot = false
  for (let pageNumber = 0; pageNumber < MAX_PAGES; pageNumber++) {
    assertCurrent()
    const page = await manager.list({ stoken: cursor, limit: PAGE_SIZE, withCollection: true })
    assertCurrent()
    if (!Array.isArray(page.data) || page.data.length > PAGE_SIZE) throw new Error('Invalid calendar page')
    if (!page.stoken || seenTokens.has(page.stoken) || page.data.length === 0) break
    seenTokens.add(page.stoken)
    for (const item of page.data) {
      if (!item.uid || item.collectionUid !== collection.uid || seenItems.has(item.uid) || seenItems.size > MAX_ITEMS) {
        throw new Error('Incomplete calendar read')
      }
      seenItems.add(item.uid)
      if (item.uid === collection.uid) {
        if (item.isDeleted || savedRevisionOf(item) !== collection.etag || !item.verify()) throw new Error('Calendar changed')
        sawRoot = true
        continue
      }
      if (item.isDeleted) {
        if (!item.verify()) throw new Error('Calendar item could not be verified')
        continue
      }
      const etag = savedRevisionOf(item)
      if (!etag) throw new Error('Calendar item has no saved revision')
      const ics = await readRawItem(manager, item, assertCurrent)
      total += byteLength(ics)
      if (total > MAX_SNAPSHOT_BYTES) throw new Error('Calendar is too large')
      result.push({ item, uid: item.uid, etag, ics })
    }
    if (page.done === true && sawRoot) return result
    if (page.done !== false) break
    cursor = page.stoken
  }
  throw new Error('Calendar listing did not finish')
}
