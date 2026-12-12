import { byteLength, PublicationError, SOURCE_FORMAT, validHref } from './kinds'
import type { AssertCurrent, SourceItem } from './native'
import { noteHref, projectNote, readNote } from './notes'
import { projectCalendar, resourceUID } from './resource'
import type { BusyInterval, FullSnapshot, GrantState, Intent, Rejection, Snapshot } from './control'
import type { NativeItem, NativeItemManager } from './wire'

export interface BookingInterval { start: string; end: string }
interface Bounds extends BookingInterval { zone: string }
export type SourceRows = readonly { uid: string; ics: string }[]
export interface Projection {
  projectBusy: (sources: readonly SourceRows[], options: Bounds & { previous: readonly BusyInterval[] }) =>
    { available: true; busy: BusyInterval[] } | { available: false }
}

export class IntentError extends Error {
  constructor(readonly reason: Rejection) { super('External calendar change could not be prepared') }
}

function requireIntent(condition: unknown, reason: Rejection = 'conflict'): asserts condition {
  if (!condition) throw new IntentError(reason)
}

export function coverageBounds(now: number): BookingInterval {
  const day = 86_400_000
  const midnight = Math.floor(now / day) * day
  // Calendar day -1 to +365: the 366-day projection window. The server serves past time and time beyond coverage as busy.
  return { start: new Date(midnight - day).toISOString(), end: new Date(midnight + 365 * day).toISOString() }
}

/** The rows follow grant.sources order and were read at each source's native token. */
export function makeSnapshot(state: GrantState, sourceRows: SourceItem[][], projection: Projection, now: number): Snapshot {
  const { grant } = state
  if (sourceRows.length !== grant.sources.length) throw new PublicationError('source_unavailable')
  if (grant.mode === 'scheduler') {
    const { start, end } = coverageBounds(now)
    const sources = sourceRows.map((rows) => rows.map(({ uid, content }) => ({ uid, ics: content! })))
    const busy = projection.projectBusy(sources, { start, end, zone: grant.zone, previous: state.busy })
    if (!busy.available) throw new PublicationError('invalid_item')
    return { coverageStart: start, coverageEnd: end, busy: busy.busy.map(({ id, start, end }) => ({ id, start, end })) }
  }

  const full: FullSnapshot['full'] = []
  const skipped: NonNullable<FullSnapshot['skipped']> = []
  for (const [index, { uid: sourceUid, kind }] of grant.sources.entries()) {
    const bindings = state.full.filter((binding) => binding.sourceUid === sourceUid)
    const previous = new Map(bindings.map(({ nativeUid, href }) => [nativeUid, href]))
    const hrefs = new Set(bindings.map(({ href }) => href))
    if (previous.size !== bindings.length || hrefs.size !== bindings.length) throw new PublicationError('invalid_item')
    const uids = new Set<string>()
    for (const row of sourceRows[index]!) {
      const binding = { sourceUid, nativeUid: row.uid, nativeEtag: row.etag }
      if (row.content === null) {
        skipped.push(binding)
        continue
      }
      const note = kind === 'notes' ? projectNote(row.item.getMeta<Record<string, unknown> | null>(), row.content) : null
      const content = kind === 'events' || kind === 'tasks' ? projectCalendar(kind, row.content) : note?.content ?? row.content
      if (byteLength(content) > SOURCE_FORMAT[kind].maxBytes) throw new PublicationError('item_too_large')
      let href = previous.get(row.uid)
      if (!href) {
        for (let attempt = 0; attempt < 8; attempt++) {
          const candidate = note ? noteHref(note.title) : `${crypto.randomUUID()}${SOURCE_FORMAT[kind].extension}`
          if (hrefs.has(candidate)) continue
          href = candidate
          hrefs.add(href)
          break
        }
      }
      if (!href) throw new PublicationError('source_unavailable')
      const uid = resourceUID(kind, href, content)
      if (!uid || uids.has(uid)) throw new PublicationError('invalid_item')
      uids.add(uid)
      full.push({ ...binding, href, content })
    }
  }
  return skipped.length ? { full, skipped } : { full }
}

const MARKER = 'silentsuiteOutboundCalDAVBooking'

type BookingMarker = {
  v: 1; grantId: string; sourceUid: string; href: string; icalUid: string;
  previousEtag: string | null; contentDigest: string; mtime: number;
}

async function contentDigest(ics: string) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ics)))
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function checkBooking(state: GrantState, intent: Intent, existing: SourceItem, uid: string, assertCurrent: AssertCurrent) {
  // SDK item authentication binds metadata and chunk IDs to the native item UID.
  // The host's binding still has to match the current saved revision exactly.
  const meta = existing.item.getMeta<Record<string, unknown>>()
  const marker = meta[MARKER] as Partial<BookingMarker> | undefined
  requireIntent(marker?.v === 1 && marker.grantId === state.grant.id && marker.sourceUid === intent.sourceUid
    && marker.href === intent.href && marker.icalUid === uid && marker.mtime === meta.mtime
    && typeof marker.mtime === 'number' && (marker.previousEtag === null || typeof marker.previousEtag === 'string'))
  const digest = await contentDigest(existing.content!)
  assertCurrent()
  requireIntent(marker.contentDigest === digest)
}

/**
 * The stored metadata a replacement merges into. As in core item saves, metadata that is not a plain map
 * (a string, a list, an object with a foreign prototype) refuses the write instead of being spread into
 * index keys or losing inherited fields. Absent metadata holds no fields.
 */
function existingMeta(item: NativeItem | undefined): Record<string, unknown> {
  const current: unknown = item?.getMeta()
  if (current == null) return {}
  const prototype = typeof current === 'object' ? Object.getPrototypeOf(current) : undefined
  requireIntent(prototype === Object.prototype || prototype === null, 'unsupported')
  return current as Record<string, unknown>
}

/** Prepare one conditional revision in the destination source, preserving existing metadata. */
export async function prepareIntent(
  state: GrantState, intent: Intent, rows: SourceItem[], manager: NativeItemManager, assertCurrent: AssertCurrent,
): Promise<NativeItem> {
  assertCurrent()
  const { grant } = state
  const { sourceUid, sourceKind, href } = intent
  const scheduler = grant.mode === 'scheduler'
  requireIntent(grant.accessLevel === 'read_write' && grant.sources.some((source) => source.uid === sourceUid && source.kind === sourceKind)
    && (!scheduler || sourceUid === grant.sourceUid) && validHref(href, sourceKind))
  const bindings = state.full.filter((binding) => binding.sourceUid === sourceUid && binding.sourceKind === sourceKind)
  const existing = rows.find((row) => row.uid === intent.nativeUid)
  let originalUID: string | null = null
  if (intent.kind === 'create') {
    requireIntent(intent.nativeUid === null && intent.nativeEtag === null && !bindings.some((row) => row.href === href))
  } else {
    requireIntent(existing && existing.uid !== sourceUid && existing.etag === intent.nativeEtag
      && existing.item.collectionUid === sourceUid && !existing.item.isDeleted)
    requireIntent(existing.content !== null, 'unsupported')
    const raw = sourceKind === 'tasks' ? projectCalendar(sourceKind, existing.content) : existing.content
    originalUID = resourceUID(sourceKind, href, raw)
    requireIntent(originalUID, 'unsupported')
    if (scheduler) await checkBooking(state, intent, existing, originalUID, assertCurrent)
    else requireIntent(bindings.some((binding) => binding.href === href
      && binding.nativeUid === existing.uid && binding.nativeEtag === existing.etag))
  }
  assertCurrent()
  if (intent.kind === 'delete') {
    requireIntent(existing && intent.content === null)
    const item = existing.item._clone()
    item.delete()
    return item
  }

  const content = intent.content
  requireIntent(content !== null, 'unsupported')
  const uid = resourceUID(sourceKind, href, content)
  requireIntent(uid, 'unsupported')
  requireIntent(!originalUID || uid === originalUID)
  if (sourceKind !== 'notes') {
    for (const row of rows) {
      if (row.uid === intent.nativeUid) continue
      requireIntent(row.content !== null, 'unavailable')
      const raw = sourceKind === 'tasks' ? projectCalendar(sourceKind, row.content) : row.content
      const otherUID = resourceUID(sourceKind, href, raw)
      requireIntent(otherUID, 'unavailable')
      requireIntent(otherUID !== uid)
    }
  }

  const mtime = Date.now()
  const meta: Record<string, unknown> & { mtime: number } = { ...existingMeta(existing?.item), mtime }
  let body = content
  if (sourceKind === 'notes') {
    const note = readNote(content)
    requireIntent(note, 'unsupported')
    if (note.title !== undefined) meta.name = note.title
    else if (!existing) meta.name = href.slice(0, -SOURCE_FORMAT.notes.extension.length)
    body = note.body
    // Publication prepends frontmatter with the stored title and mtime. Reject a note that would then exceed
    // the per-note cap, so committing it cannot make the whole share unavailable.
    requireIntent(byteLength(projectNote(meta, body).content) <= SOURCE_FORMAT.notes.maxBytes, 'unsupported')
  }
  if (scheduler) {
    requireIntent(!uid.toLowerCase().startsWith('busy-') && !href.toLowerCase().startsWith('busy-'), 'unsupported')
    const digest = await contentDigest(content)
    assertCurrent()
    const marker: BookingMarker = {
      v: 1, grantId: grant.id, sourceUid, href, icalUid: uid,
      previousEtag: intent.nativeEtag, contentDigest: digest, mtime,
    }
    meta[MARKER] = marker
  }
  assertCurrent()
  if (!existing) {
    const item = await manager.create(meta, body)
    assertCurrent()
    return item
  }
  const item = existing.item._clone()
  await item.setContent(body)
  assertCurrent()
  item.setMeta(meta)
  return item
}
