import { androidDomainVisible } from '@/app/lib/android-presentation'
import { create } from 'zustand'
import type { CalendarEvent, ReplicaEvent, ReplicaOperation, ReplicaSnapshot } from '@silentsuite/core'
import type { CalendarList } from './use-calendar-list-store'
import { useEtebaseStore } from './use-etebase-store'
import { useAuthStore } from './use-auth-store'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { captureOfflineQueueAccountGuard, assertOfflineQueueAccountGuard } from '@/app/lib/offline-queue-account'
import { casStub, getAll, insertIfNoOutstanding, ReplayNotConfirmedError, type OfflineQueueAccountGuard, type QueueEntry } from '@/app/lib/offline-queue'
import { sealQueuePayload, openQueuePayload } from '@/app/lib/data-cache'
import { isConnectedId } from '@/app/lib/connected-calendar-id'

type Core = typeof import('@silentsuite/core')
export type Proposal = { uid: string; calendarId: string; body: ReplicaOperation; local: boolean; held?: boolean; reviewed?: ReturnType<Core['reviewReplicaOperation']> }
type LinkedEvent = CalendarEvent & { revision?: string; linked: { update: boolean; delete: boolean; scheduled: boolean; participants: string[] } }
type Calendar = CalendarList & { control: ReplicaSnapshot['control'] }
type State = { calendars: Calendar[]; events: LinkedEvent[]; proposals: Proposal[]; unavailable: boolean }
const empty: State = { calendars: [], events: [], proposals: [], unavailable: false }
export const useConnectedCalendars = create<State>(() => empty)

let opened = new WeakMap<CalendarEvent, { epoch: number; snapshot: ReplicaSnapshot; record: ReplicaEvent }>()
let snapshots = new Map<string, ReplicaSnapshot>()
let generation = 0
let snapshotOwner: ReturnType<typeof boundary> | undefined

export function resetConnectedCalendars() {
  generation++
  opened = new WeakMap()
  snapshotOwner = undefined
  snapshots = new Map()
  useConnectedCalendars.setState(empty)
}

function boundary() {
  const state = useEtebaseStore.getState()
  const guard = captureOfflineQueueAccountGuard(state)
  if (!guard || !androidDomainVisible('calendar')) throw new Error('Unlock your calendar before editing.')
  const check = () => {
    assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
    if (!androidDomainVisible('calendar') || useEtebaseStore.getState().account !== state.account) throw new Error('Account changed.')
  }
  return { account: state.account, guard, check }
}

function associatedData(server: string, guard: OfflineQueueAccountGuard, entry: Pick<QueueEntry, 'collectionUid' | 'itemUid'>) {
  return JSON.stringify([server, guard.accountFingerprint, 'external-caldav-v1', entry.collectionUid, entry.itemUid])
}

async function unpack(entry: QueueEntry, snapshot: ReplicaSnapshot, guard: OfflineQueueAccountGuard, server: string, core: Core) {
  const opened = await openQueuePayload(entry.sealed, associatedData(server, guard, entry), guard.accountEpoch)
  if (opened.kind !== 'opened') throw new ReplayNotConfirmedError('Unlock the encrypted calendar draft.')
  let rev = entry.rev
  if (opened.resealed) {
    if (rev === undefined || !await casStub(entry.id, rev, { sealed: opened.resealed }, guard)) {
      throw new ReplayNotConfirmedError('The encrypted draft changed. Sync again.')
    }
    rev++
  }
  const payload = JSON.parse(opened.plaintext) as { op: number[]; placeholder?: number[]; ownerHostId: string }
  const op = snapshot.manager.cacheLoad(Uint8Array.from(payload.op))
  const record = await core.readReplicaRecord(snapshot.header, op)
  if (record?.kind !== 'operation' || record.body.state !== 'queued' || record.uid !== entry.tempId ||
      entry.itemUid !== eventId(snapshot, record.body.eventUid)) throw new Error('Invalid calendar draft.')
  const placeholder = payload.placeholder && snapshot.manager.cacheLoad(Uint8Array.from(payload.placeholder))
  if (record.body.action === 'create') {
    const pending = placeholder && await core.readReplicaRecord(snapshot.header, placeholder)
    if (pending?.kind !== 'event' || pending.uid !== record.body.eventUid || pending.meta.epoch !== record.body.epoch ||
        pending.meta.visibility !== 'pending') throw new Error('Invalid pending event.')
  } else if (placeholder) throw new Error('Unexpected pending event.')
  return { op, body: record.body, placeholder, rev, ownerHostId: payload.ownerHostId }
}

function eventId(snapshot: ReplicaSnapshot, uid: string) {
  return 'caldav:' + snapshot.collection.uid + ':' + uid
}

export function toggleConnectedVisibility(calendarId: string) {
  useConnectedCalendars.setState(s => ({ calendars: s.calendars.map(c => c.id === calendarId ? { ...c, visible: !c.visible } : c) }))
}

function publish(core: Core, local: Proposal[], unavailable: boolean) {
  const events: LinkedEvent[] = []
  const calendars: Calendar[] = []
  const proposals: Proposal[] = []
  for (const [calendarId, snapshot] of snapshots) {
    const { control, collection } = snapshot
    const meta = collection.getMeta()
    calendars.push({ id: calendarId, name: String(meta.name || 'Connected calendar'), color: String(meta.color || '#10b981'),
      accessLevel: control.state === 'active' && control.capabilities.create ? 2 : 0, visible: useConnectedCalendars.getState().calendars.find(c => c.id === calendarId)?.visible ?? true, control })
    const pending = new Map<string, Proposal>()
    for (const proposal of local.filter(p => p.calendarId === calendarId)) pending.set(proposal.uid, proposal)
    for (const { record } of snapshot.items.values()) {
      if (record.kind !== 'operation') continue
      pending.delete(record.uid)
      if (!['applied', 'discarded'].includes(record.body.state)) {
        const target = snapshot.items.get(record.body.eventUid)?.record
        let reviewed: Proposal['reviewed']
        if (record.body.state === 'conflict' && record.body.epoch === control.epoch && target?.kind === 'event' &&
            target.meta.epoch === control.epoch && target.meta.capabilities[record.body.action] && control.capabilities[record.body.action]) {
          try { reviewed = core.reviewReplicaOperation(target, record.body) } catch { /* Keep both versions. */ }
        }
        pending.set(record.uid, { calendarId, uid: record.uid, body: record.body, local: false, reviewed })
      }
    }
    proposals.push(...pending.values())
    const byEvent = new Map<string, Proposal[]>()
    for (const proposal of pending.values()) {
      const { body, held } = proposal
      const siblings = byEvent.get(body.eventUid)
      if (siblings) siblings.push(proposal)
      else byEvent.set(body.eventUid, [proposal])
      if (held || body.action !== 'create' || body.epoch !== control.epoch || body.state !== 'queued') continue
      const existing = snapshot.items.get(body.eventUid)?.record
      if (existing && (existing.kind !== 'event' || existing.meta.visibility !== 'pending')) continue
      try {
        const bytes = Uint8Array.from(atob(body.createVevent), ch => ch.charCodeAt(0))
        const event = core.fromVEvent(core.decodeUnfoldedCalendar(bytes))
        events.push({ ...event, id: eventId(snapshot, body.eventUid), calendarId,
          linked: { update: false, delete: false, scheduled: false, participants: [] } })
      } catch { /* Invalid drafts stay in the status list. */ }
    }
    for (const { record } of snapshot.items.values()) {
      if (record.kind !== 'event' || record.meta.epoch !== control.epoch || record.meta.visibility !== 'live' || !record.meta.capabilities.read) continue
      try {
        const { event, scheduled, participants } = core.projectReplicaEvent(record)
        const work = byEvent.get(record.uid) ?? []
        const editable = control.state === 'active' && !scheduled && work.length === 0
        const projected = work.length === 1 && !work[0]!.held ? core.projectPendingUpdate(record, work[0]!.body) : event
        const view = { ...projected, id: eventId(snapshot, record.uid), calendarId, revision: record.meta.providerVersion!,
          linked: { scheduled, participants, update: editable && control.capabilities.update && record.meta.capabilities.update,
            delete: editable && control.capabilities.delete && record.meta.capabilities.delete } }
        opened.set(view, { epoch: getAccountEpoch(), snapshot, record })
        events.push(view)
      } catch { /* An unsupported component never enters native parsers or mutation paths. */ }
    }
  }
  useConnectedCalendars.setState({ calendars, events, proposals, unavailable })
}

/** Independent of native provisioning and domain caches, including the default calendar. */
export async function refreshConnectedCalendars() {
  if (!androidDomainVisible('calendar')) return
  const ticket = ++generation
  const owner = boundary()
  const { account, guard, check } = owner
  const core = await import('@silentsuite/core')
  const next = new Map<string, ReplicaSnapshot>()
  const local: Proposal[] = []
  let unavailable = false
  try {
    check()
    const collections = await core.listCollections(account, core.EXTERNAL_CALDAV_TYPE)
    check()
    for (const collection of collections) {
      // The server also returns legacy null-type memberships when filtering by type.
      if (collection.getCollectionType() !== core.EXTERNAL_CALDAV_TYPE) continue
      const snapshot = await core.readReplicaCalendar(account, collection, check)
      check()
      if (snapshot) next.set('caldav:' + collection.uid, snapshot)
      else unavailable = true
    }
    const queued = await getAll(guard)
    for (const entry of queued.filter(e => e.type === 'replica-intent')) {
      const snapshot = next.get(entry.collectionUid!)
      if (!snapshot) { unavailable = true; continue }
      try {
        const { op, body, ownerHostId } = await unpack(entry, snapshot, guard, account.serverUrl, core)
        local.push({ calendarId: entry.collectionUid!, uid: op.uid, body, local: true, held: !!entry.held || ownerHostId !== snapshot.control.ownerHostId })
      } catch {
        check()
        unavailable = true
      }
    }
  } catch (error) {
    check()
    if (ticket === generation) {
      // Keep the last view while disconnected, but a failed online audience check revokes admission.
      if (!(error instanceof Error && error.name === 'NetworkError') || snapshotOwner?.account !== account || snapshotOwner?.guard.accountEpoch !== guard.accountEpoch) {
        snapshots.clear()
        useConnectedCalendars.setState(empty)
      }
      useConnectedCalendars.setState({ unavailable: true })
    }
    return
  }
  check()
  if (ticket !== generation) return
  const engine = useEtebaseStore.getState().syncEngine
  for (const id of next.keys()) if (!snapshots.has(id)) engine?.trackCollection(core.EXTERNAL_CALDAV_TYPE, id.slice(7))
  for (const id of snapshots.keys()) if (!next.has(id)) engine?.untrackCollection(id.slice(7))
  snapshotOwner = owner
  snapshots = next
  publish(core, local, unavailable)
}

export async function saveConnectedEvent(action: 'create' | 'update' | 'delete', event: CalendarEvent, patch: Partial<CalendarEvent> = {}, slot?: Date) {
  const { account, guard, check } = boundary()
  const core = await import('@silentsuite/core')
  check()
  const calendarId = event.calendarId!
  if (!snapshotOwner) throw new Error('Reopen the calendar before editing.')
  snapshotOwner.check()
  const snapshot = snapshots.get(calendarId)
  const base = opened.get(event)
  if (!snapshot || !useAuthStore.getState().canWrite() || (action !== 'create' && (!base || base.epoch !== guard.accountEpoch ||
      base.snapshot.collection.uid !== snapshot.collection.uid || base.snapshot.header.connectionId !== snapshot.header.connectionId || base.snapshot.control.epoch !== snapshot.control.epoch ||
      base.snapshot.control.ownerHostId !== snapshot.control.ownerHostId))) throw new Error('Reopen the event before editing.')
  const current = useConnectedCalendars.getState().events.find(e => e.id === event.id)
  if (action !== 'create' && !current?.linked[action]) {
    throw new Error('The event changed. Your input is still here. Reopen it to review the provider version.')
  }
  const { op, placeholder, body } = await core.prepareReplicaIntent(snapshot, event, base?.record, action, patch, slot)
  check()
  const entry = { type: 'replica-intent' as const, collectionType: 'calendar' as const, collectionUid: calendarId,
    itemUid: eventId(snapshot, body.eventUid), tempId: op.uid, rev: 1 }
  const payload = { ownerHostId: snapshot.control.ownerHostId, op: Array.from(snapshot.manager.cacheSave(op, { saveContent: true })),
    placeholder: placeholder ? Array.from(snapshot.manager.cacheSave(placeholder, { saveContent: true })) : undefined }
  const sealed = await sealQueuePayload(JSON.stringify(payload), associatedData(account.serverUrl, guard, entry), guard.accountEpoch)
  check()
  if (!sealed || !await insertIfNoOutstanding({ ...entry, sealed }, guard, () => {
    check()
    return snapshots.get(calendarId) === snapshot && useAuthStore.getState().canWrite()
  })) throw new Error('Could not save an encrypted draft. Check pending changes and retry.')
  check()
  generation++
  const local = useConnectedCalendars.getState().proposals.filter(p => p.local)
  publish(core, [...local, { uid: op.uid, body, calendarId, local: true }], false)
  if (navigator.onLine) {
    const { useSyncStore } = await import('./use-sync-store')
    check()
    try {
      await useSyncStore.getState().replayOfflineQueue()
      check()
      await refreshConnectedCalendars()
    } catch {
      check() // The prepared intent is already durably queued.
    }
  }
  return { ...event, id: entry.itemUid }
}

/** Reuse the prepared SDK UID after an uncertain ACK. Never update the confirmed event. */
export async function replayConnectedIntent(entry: QueueEntry, guard: OfflineQueueAccountGuard) {
  const { account, check } = boundary()
  assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
  const core = await import('@silentsuite/core')
  check()
  if (entry.accountFingerprint !== guard.accountFingerprint || entry.collectionType !== 'calendar' || !isConnectedId(entry.collectionUid) || !useAuthStore.getState().canWrite()) throw new ReplayNotConfirmedError('Calendar draft paused.')
  const collection = await account.getCollectionManager().fetch(entry.collectionUid!.slice(7))
  check()
  const snapshot = await core.readReplicaCalendar(account, collection, check)
  if (!snapshot) throw new ReplayNotConfirmedError('Calendar access could not be confirmed.')
  const { op, placeholder, body, rev, ownerHostId } = await unpack(entry, snapshot, guard, account.serverUrl, core)
  check()
  const previous = snapshot.items.get(op.uid)?.record
  if (previous) {
    if (previous.kind !== 'operation' || !sameProposal(previous.body, body)) throw new ReplayNotConfirmedError('Calendar draft identity changed.')
  } else {
    if (ownerHostId !== snapshot.control.ownerHostId || body.epoch !== snapshot.control.epoch || snapshot.control.state !== 'active') throw new ReplayNotConfirmedError('Calendar draft paused.')
    const target = snapshot.items.get(body.eventUid)
    const record = target?.record
    if (body.action === 'create' && target) throw new ReplayNotConfirmedError('Pending event identity changed.')
    let disposition: 'denied' | 'conflict' | undefined
    if (!snapshot.control.capabilities[body.action]) disposition = 'denied'
    if (body.action !== 'create') {
      if (record?.kind !== 'event' || record.meta.epoch !== body.epoch || record.meta.visibility !== 'live' ||
          record.meta.providerVersion !== body.baseProviderVersion) disposition = 'conflict'
      else if (!record.meta.capabilities.read || !record.meta.capabilities[body.action] || core.projectReplicaEvent(record).scheduled) disposition = 'denied'
    }
    if (disposition) await op.setContent(core.operationFrame({ ...body, state: disposition }))
    check()
    if (!useAuthStore.getState().canWrite()) throw new ReplayNotConfirmedError('Calendar draft paused.')
    const deps = [snapshot.collection.item, snapshot.controlItem]
    if (target) deps.push(target.item)
    // The collection stoken also covers membership changes since the audience check.
    const stoken = snapshot.collection.stoken
    if (!stoken) throw new ReplayNotConfirmedError('Refresh the connected calendar.')
    try {
      await snapshot.manager.transaction(placeholder ? [placeholder, op] : [op], deps, { stoken })
    } catch (error) {
      if (error instanceof Error && error.name === 'ConflictError') throw new ReplayNotConfirmedError('Calendar changed during replay.')
      throw error
    }
  }
  check()
  return { remoteMutationConfirmed: true as const, acknowledgeRev: rev }
}

/** Resolve only the revision shown in the chooser. A new host acknowledgement wins a race. */
export async function resolveConnectedConflict(proposal: Proposal, apply: boolean) {
  const { account, check } = boundary()
  snapshotOwner?.check()
  const shown = snapshots.get(proposal.calendarId)
  if (!shown || !useConnectedCalendars.getState().proposals.includes(proposal) || proposal.local ||
      !['conflict', 'denied', 'unsupported'].includes(proposal.body.state)) throw new Error('Refresh the calendar.')
  const core = await import('@silentsuite/core')
  check()
  const collection = await account.getCollectionManager().fetch(shown.collection.uid)
  check()
  const current = await core.readReplicaCalendar(account, collection, check)
  check()
  const entry = current?.items.get(proposal.uid)
  if (!current || !entry || entry.record.kind !== 'operation' || entry.item.etag !== shown.items.get(proposal.uid)?.item.etag ||
      current.header.connectionId !== shown.header.connectionId || current.control.epoch !== proposal.body.epoch ||
      current.control.ownerHostId !== shown.control.ownerHostId || current.control.state !== 'active') throw new Error('Refresh the calendar.')
  const writes = [entry.item]
  const deps = [current.collection.item, current.controlItem]
  if (apply) {
    const target = current.items.get(proposal.body.eventUid)
    const reviewed = proposal.reviewed
    if (!reviewed || target?.record.kind !== 'event' || target.record.meta.epoch !== current.control.epoch ||
        !target.record.meta.capabilities[reviewed.action] || !current.control.capabilities[reviewed.action] ||
        target.item.etag !== shown.items.get(proposal.body.eventUid)?.item.etag) throw new Error('Review the new provider version.')
    const next = core.reviewReplicaOperation(target.record, entry.record.body)
    if (!next || !sameProposal(reviewed, next)) throw new Error('Review the new provider version.')
    if (next.action === 'delete' || next.changes.length) {
      const replacement = await current.manager.create({}, core.operationFrame(next))
      if (!(await core.readReplicaRecord(current.header, replacement))) throw new Error('Unsupported change.')
      writes.push(replacement)
    }
    deps.push(target.item)
  }
  await entry.item.setContent(core.operationFrame({ ...proposal.body, state: 'discarded' }))
  check()
  if (!useAuthStore.getState().canWrite()) throw new Error('Calendar is read-only.')
  const stoken = current.collection.stoken
  if (!stoken) throw new Error('Refresh the connected calendar.')
  await current.manager.transaction(writes, deps, { stoken })
  check()
  await refreshConnectedCalendars()
}

function sameProposal(a: ReplicaOperation, b: ReplicaOperation) {
  // Field order may change when the host re-encodes an acknowledgement.
  function canonical(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonical)
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)]))
    return value
  }
  const proposal = (op: ReplicaOperation) => JSON.stringify(canonical({ ...op, state: undefined, appliedAt: undefined, resultProviderVersion: undefined }))
  return proposal(a) === proposal(b)
}
