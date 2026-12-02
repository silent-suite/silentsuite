import { byteLength, calendarUID, MAX_SNAPSHOT_BYTES, type AssertCurrent, type SourceItem } from './calendar'
import type { BusyInterval, GrantState, Intent, Rejection, Snapshot } from './control'
import type { NativeItem, NativeItemManager } from './wire'

export interface BookingInterval { start: string; end: string }
interface Bounds extends BookingInterval { zone: string }
export interface Projection {
  projectBusy: (source: readonly { uid: string; ics: string }[], options: Bounds & { previous: readonly BusyInterval[] }) =>
    { available: true; busy: BusyInterval[] } | { available: false }
  parseBookingInterval: (ics: string, zone: string) => BookingInterval | null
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
  return { start: new Date(midnight - 30 * day).toISOString(), end: new Date(midnight + 180 * day).toISOString() }
}

export function makeSnapshot(state: GrantState, rows: SourceItem[], projection: Projection, now: number): Snapshot | null {
  const { grant } = state
  if (grant.mode === 'scheduler') {
    const { start, end } = coverageBounds(now)
    const source = rows.map(({ uid, ics }) => ({ uid, ics }))
    const busy = projection.projectBusy(source, { start, end, zone: grant.zone, previous: state.busy })
    if (!busy.available) return null
    return { coverageStart: start, coverageEnd: end, busy: busy.busy.map(({ id, start, end }) => ({ id, start, end })) }
  }
  const previous = new Map(state.full.map((value) => [value.nativeUid, value.href]))
  const hrefs = new Set(state.full.map((value) => value.href))
  if (previous.size !== state.full.length || hrefs.size !== state.full.length) return null
  const uids = new Set<string>()
  const full = []
  for (const { uid, etag, ics } of rows) {
    const icalUid = calendarUID(ics)
    if (!icalUid || uids.has(icalUid)) return null
    uids.add(icalUid)
    let href = previous.get(uid)
    if (!href) {
      href = `${crypto.randomUUID()}.ics`
      if (hrefs.has(href)) return null
      hrefs.add(href)
    }
    full.push({ nativeUid: uid, nativeEtag: etag, href, ics })
  }
  const snapshot = { full }
  const payload = { ...snapshot, generation: grant.generation, sourceToken: grant.sourceToken }
  return byteLength(JSON.stringify(payload)) <= MAX_SNAPSHOT_BYTES ? snapshot : null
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
  requireIntent(marker?.v === 1 && marker.grantId === state.grant.id && marker.sourceUid === state.grant.sourceUid
    && marker.href === intent.href && marker.icalUid === uid && marker.mtime === meta.mtime
    && typeof marker.mtime === 'number' && (marker.previousEtag === null || typeof marker.previousEtag === 'string'))
  const digest = await contentDigest(existing.ics)
  assertCurrent()
  requireIntent(marker.contentDigest === digest)
}

function checkedTimes(interval: BookingInterval): [number, number] {
  const start = Date.parse(interval.start)
  const end = Date.parse(interval.end)
  requireIntent(Number.isFinite(start) && Number.isFinite(end) && start < end, 'unsupported')
  return [start, end]
}

function checkBookingAvailability(state: GrantState, intent: Intent, rows: SourceItem[], ics: string, projection: Projection) {
  const { grant } = state
  const booking = projection.parseBookingInterval(ics, grant.zone)
  requireIntent(booking, 'unsupported')
  const [start, end] = checkedTimes(booking)
  requireIntent((grant.phase === 'fresh' || grant.phase === 'conflict') && grant.coverageStart && grant.coverageEnd, 'unavailable')
  const [coveredFrom, coveredTo] = checkedTimes({ start: grant.coverageStart, end: grant.coverageEnd })
  requireIntent(start >= coveredFrom && end <= coveredTo, 'unavailable')
  // Only a replacement with an authenticated, unchanged binding reaches this branch
  // with a native UID. Rebuild the union so other events within the old slot still count.
  const source = rows.filter((item) => item.uid !== intent.nativeUid).map(({ uid, ics }) => ({ uid, ics }))
  // Limit this calculation to the requested slot. There are no IDs to retain for this local check.
  const busy = projection.projectBusy(source, { start: booking.start, end: booking.end, zone: grant.zone, previous: [] })
  requireIntent(busy.available, 'unavailable')
  requireIntent(busy.busy.length === 0)
}

/** Prepare exactly one conditional SDK revision, with preserving metadata on existing objects. */
export async function prepareIntent(
  state: GrantState, intent: Intent, rows: SourceItem[], manager: NativeItemManager,
  projection: Projection, assertCurrent: AssertCurrent,
): Promise<NativeItem> {
  assertCurrent()
  const { grant } = state
  const scheduler = grant.mode === 'scheduler'
  const existing = rows.find((row) => row.uid === intent.nativeUid)
  let originalUID: string | null = null
  if (intent.kind === 'create') {
    requireIntent(intent.nativeUid === null && intent.nativeEtag === null && !state.full.some((row) => row.href === intent.href))
  } else {
    requireIntent(existing && existing.uid !== grant.sourceUid && existing.etag === intent.nativeEtag
      && existing.item.collectionUid === grant.sourceUid && !existing.item.isDeleted)
    originalUID = calendarUID(existing.ics)
    requireIntent(originalUID, 'unsupported')
    if (scheduler) await checkBooking(state, intent, existing, originalUID, assertCurrent)
    else requireIntent(state.full.some((binding) => binding.href === intent.href
      && binding.nativeUid === existing.uid && binding.nativeEtag === existing.etag))
  }
  assertCurrent()
  if (intent.kind === 'delete') {
    requireIntent(existing && intent.ics === null)
    const item = existing.item._clone()
    item.delete()
    return item
  }

  const ics = intent.ics
  const uid = ics && calendarUID(ics)
  requireIntent(ics && uid, 'unsupported')
  requireIntent(!originalUID || uid === originalUID)
  for (const row of rows) {
    if (row.uid === intent.nativeUid) continue
    const otherUID = calendarUID(row.ics)
    requireIntent(otherUID, 'unavailable')
    requireIntent(otherUID !== uid)
  }
  if (scheduler) {
    requireIntent(!uid.toLowerCase().startsWith('busy-') && !intent.href.toLowerCase().startsWith('busy-'), 'unsupported')
    checkBookingAvailability(state, intent, rows, ics, projection)
  }

  const mtime = Date.now()
  const meta: Record<string, unknown> & { mtime: number } = { ...existing?.item.getMeta<Record<string, unknown>>(), mtime }
  if (scheduler) {
    const digest = await contentDigest(ics)
    assertCurrent()
    const marker: BookingMarker = {
      v: 1, grantId: grant.id, sourceUid: grant.sourceUid, href: intent.href, icalUid: uid,
      previousEtag: intent.nativeEtag, contentDigest: digest, mtime,
    }
    meta[MARKER] = marker
  }
  assertCurrent()
  if (!existing) {
    const item = await manager.create(meta, ics)
    assertCurrent()
    return item
  }
  const item = existing.item._clone()
  await item.setContent(ics)
  assertCurrent()
  item.setMeta(meta)
  return item
}
