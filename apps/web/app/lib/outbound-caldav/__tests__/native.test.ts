// @vitest-environment node
import { createRequire } from 'node:module'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  COLLECTION_TYPE_CALENDAR, COLLECTION_TYPE_CONTACTS, COLLECTION_TYPE_NOTES, COLLECTION_TYPE_TASKS,
  deserializeContact, deserializeTask, setCollectionKeyPinStore,
} from '@silentsuite/core'
import {
  APPROVALS_COLLECTION_TYPE, approvalContent, deleteGrantApproval, grantApprovalState, loadApprovals, writeGrantApproval,
  type ApprovalGrant,
} from '../approval'
import { nativeSource, readSource, type SourceItem } from '../native'
import { calendarUID } from '../resource'
import { byteLength, MAX_SNAPSHOT_BYTES, SOURCE_FORMAT, type SourceKind } from '../kinds'
import { noteFrontmatter } from '../note-frontmatter'
import { createOwnerControl, publishBody, type Grant, type GrantState, type Intent } from '../control'
import { startPolling, type PublisherStatus } from '../poll'
import { processWork, reconcileCopies, refreshSnapshot, type PublisherContext } from '../publisher'
import { makeSnapshot, prepareIntent, type Projection } from '../transactions'
import { serializeNativeItem, type NativeAccount, type NativeCollection, type NativeItem, type NativeItemManager } from '../wire'

const requireSDK = createRequire(new URL('../../../../../../packages/core/package.json', import.meta.url))
const sdk = requireSDK('etebase')
const { msgpackDecode } = requireSDK('etebase/dist/lib-cjs/Helpers')
const origin = 'https://native.fixture.invalid/'
const sourceToken = 'synthetic-source-token'
const release = () => undefined
const oldICS = event('synthetic-booking', 'Synthetic original')
const newICS = event('synthetic-booking', 'Synthetic replacement')
const expiresAt = '2026-12-01T10:00:10Z'
const now = () => Date.parse('2026-12-01T10:00:00Z')

function event(uid: string, title: string) {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Synthetic test//EN', 'BEGIN:VEVENT', `UID:${uid}`, 'DTSTAMP:20261201T100000Z', 'DTSTART:20261202T090000Z',
    'DTEND:20261202T093000Z', `SUMMARY:${title}`, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n')
}

function offered(kind: Intent['kind'], ics: string | null, existing?: NativeItem): Intent {
  return { kind, id: 'synthetic-intent', href: 'recipient-booking.ics', content: ics, sourceUid: native.collection.uid, sourceKind: 'events', nativeUid: existing?.uid ?? null,
    nativeEtag: existing?.etag ?? null, expiresAt }
}

function copy(kind: Intent['kind'], ics: string | null, existing?: NativeItem, version = 1): Intent {
  const { expiresAt: _, ...work } = offered(kind, ics, existing)
  return { ...work, id: `copy-${version}`, version }
}

async function syntheticSDK() {
  await sdk.ready
  const key = new Uint8Array(32).fill(12)
  const manager = sdk.getMainCryptoManager(key, sdk.CURRENT_VERSION)
  const raw: NativeAccount = new sdk.Account(key, sdk.CURRENT_VERSION)
  raw.serverUrl = origin
  raw.authToken = 'synthetic-native-session'
  raw.user = {
    username: 'owner-fixture', email: 'owner@fixture.invalid', pubkey: new Uint8Array(32).fill(5),
    encryptedContent: manager.encrypt(new Uint8Array(64).fill(19)),
  }
  const account: NativeAccount = await sdk.Account.restore(await raw.save())
  const collections = account.getCollectionManager()
  const sources = new Map<string, { collection: NativeCollection; items: NativeItemManager }>()
  const getItemManager = collections.getItemManager.bind(collections)
  const addSource = async (type: string, name: string, token: string) => {
    const collection = await collections.create(type, { name }, '')
    Object.assign(collection.encryptedCollection, { stoken: token, accessLevel: 1 })
    collection.item.encryptedItem.__markSaved()
    const source = { collection, items: getItemManager(collection) }
    sources.set(collection.uid, source)
    return source
  }
  const { collection, items } = await addSource(COLLECTION_TYPE_CALENDAR, 'Synthetic calendar', sourceToken)
  const { collection: other, items: otherItems } = await addSource(COLLECTION_TYPE_CALENDAR, 'Synthetic busy calendar', 'synthetic-other-token')
  vi.spyOn(account, 'getCollectionManager').mockReturnValue(collections)
  vi.spyOn(collections, 'fetch').mockImplementation(async (uid) => sources.get(uid)!.collection)
  vi.spyOn(collections, 'getItemManager').mockImplementation((c) => sources.get(c.uid)!.items)

  // Approvals collections the server lists, with an item store that follows uploaded revisions.
  const approvals = { collections: [] as NativeCollection[], batches: 0 }
  const keepItems = (managed: NativeItemManager) => {
    const kept = new Map<string, NativeItem>()
    vi.spyOn(managed, 'list').mockImplementation(async () => ({ data: [...kept.values()], done: true, stoken: 'approval-items-cursor' }))
    vi.spyOn(managed, 'batch').mockImplementation(async (written) => {
      approvals.batches++
      for (const item of written) kept.set(item.uid, saved(item))
    })
  }
  vi.spyOn(collections, 'list').mockImplementation(async (type) => ({
    data: type === APPROVALS_COLLECTION_TYPE ? approvals.collections : [], done: true, stoken: 'collection-cursor', removedMemberships: [],
  }) as never)
  vi.spyOn(collections, 'upload').mockImplementation(async (created) => {
    Object.assign(created.encryptedCollection, { stoken: 'approvals-token', accessLevel: 1 })
    created.item.encryptedItem.__markSaved()
    sources.set(created.uid, { collection: created, items: getItemManager(created) })
    keepItems(sources.get(created.uid)!.items)
    approvals.collections.push(created)
  })
  const context = { account, assertCurrent: release }
  const approve = (grant: ApprovalGrant) => writeGrantApproval(grant, context)
  return { account, collection, items, other, otherItems, addSource, approvals, approve, context }
}

function saved(item: NativeItem) {
  item.encryptedItem.__markSaved()
  return item
}

function row(item: NativeItem, content: string | null): SourceItem {
  return { item, uid: item.uid, etag: item.etag, content }
}

function view(sourceUid: string, mode: 'full' | 'scheduler', work: Intent[] = []): GrantState {
  return {
    grant: { id: 'owner-grant', sourceUid, sourceToken, label: 'Synthetic recipient', zone: 'UTC', generation: 1,
      mode, phase: 'fresh', lastPublishedAt: '2026-12-01T09:59:59Z', coverageStart: '2026-11-01T00:00:00Z', coverageEnd: '2027-05-30T00:00:00Z',
      sources: [{ uid: sourceUid, token: sourceToken, kind: 'events' }], pendingCopies: 0, accessLevel: 'read_write', publishFailure: null },
    full: [], busy: [], work,
  }
}

const path = (url: RequestInfo | URL) => new URL(String(url)).pathname.split('/outbound-caldav')[1]!

function legacyGrant({ accessLevel: _access, publishFailure: _failure, sources, ...grant }: Grant) {
  return { ...grant, sources: sources.map(({ uid, token }) => ({ uid, token })) }
}

function legacyState(state: GrantState) {
  return { ...state, grant: legacyGrant(state.grant),
    full: state.full.map(({ href, nativeUid, nativeEtag }) => ({ href, nativeUid, nativeEtag })),
    work: state.work.map(({ sourceUid: _uid, sourceKind: _kind, content: ics, ...work }) => ({ ...work, ics })) }
}

const projection: Projection = { projectBusy: () => ({ available: true, busy: [] }) }

let native: Awaited<ReturnType<typeof syntheticSDK>>
let pins: Map<string, Map<string, string>>
beforeEach(async () => {
  pins = new Map()
  setCollectionKeyPinStore({
    async update(account, admit) {
      const known = pins.get(account) ?? new Map<string, string>()
      for (const [uid, pin] of admit(known)) known.set(uid, pin)
      pins.set(account, known)
    },
  })
  native = await syntheticSDK()
})

describe('real Etebase SDK wire and conditional revisions', () => {
  it('uses the same binary fields and base etag as the SDK transaction, including Unicode chunk bytes', async () => {
    const { items, collection } = native
    const existing = saved(await items.create({ mtime: 1, nativeCanary: 'native-only' }, oldICS))
    const replacement = existing._clone()
    await replacement.setContent(event('synthetic-booking', 'München & 東京'))
    const wire = serializeNativeItem(replacement)
    const nativeTransaction = vi.spyOn(Reflect.get(items, 'onlineManager'), 'newCall').mockResolvedValue(undefined)
    await items.transaction([replacement])
    const transaction = msgpackDecode(nativeTransaction.mock.calls[0]![1].body).items[0]
    expect(wire.uid).toBe(existing.uid)
    expect(wire.etag).toBe(existing.etag)
    expect(wire.content.uid).not.toBe(existing.etag)
    expect(wire.encryptionKey).toBe(null)
    expect(Buffer.from(wire.content.meta, 'base64')).toEqual(Buffer.from(transaction.content.meta))
    expect(wire.content.chunks.map(([uid, bytes]) => [uid, Buffer.from(bytes!, 'base64')])).toEqual(
      transaction.content.chunks.map(([uid, bytes]: [string, Uint8Array]) => [uid, Buffer.from(bytes)]),
    )
    expect(JSON.stringify(wire)).not.toContain('native-only')
    expect(JSON.stringify(wire)).not.toContain('München')
    const restored = items.cacheLoad(items.cacheSave(replacement))
    expect(await restored.getContent(1)).toContain('München & 東京')
    expect(restored.collectionUid).toBe(collection.uid)
  })

  it('prepares create, replacement and deletion with conditional revisions and preserves native metadata', async () => {
    const { collection, items } = native
    const state = view(collection.uid, 'full')
    const create = offered('create', oldICS)
    const fresh = await prepareIntent(state, create, [], items, release)
    expect(serializeNativeItem(fresh).etag).toBeNull()
    fresh.setMeta({ mtime: 1, preserved: 'metadata canary' })
    saved(fresh)
    state.full = [{ nativeUid: fresh.uid, nativeEtag: fresh.etag, href: create.href, sourceUid: collection.uid, sourceKind: 'events' }]
    const source = [row(fresh, oldICS)]
    const replace = offered('replace', newICS, fresh)
    const updated = await prepareIntent(state, replace, source, items, release)
    expect(updated.getMeta()).toMatchObject({ preserved: 'metadata canary' })
    expect(serializeNativeItem(updated).etag).toBe(fresh.etag)
    expect(await fresh.getContent(1)).toBe(oldICS)
    await expect(prepareIntent(state, { ...replace, content: event('different-uid', 'Mismatch') }, source, items, release)).rejects.toMatchObject({ reason: 'conflict' })
    await expect(prepareIntent(state, { ...replace, href: 'other.ics' }, source, items, release)).rejects.toMatchObject({ reason: 'conflict' })
    await expect(prepareIntent(state, create, source, items, release)).rejects.toMatchObject({ reason: 'conflict' })
    const deleted = await prepareIntent(state, offered('delete', null, fresh), source, items, release)
    expect(serializeNativeItem(deleted)).toMatchObject({ uid: fresh.uid, etag: fresh.etag, content: { deleted: true, chunks: [] } })
    expect(fresh.isDeleted).toBe(false)
  })

  it('copies server-held bookings with a verified marker and rejects owner edits and grafted bindings', async () => {
    const { items, collection } = native
    const state = view(collection.uid, 'scheduler')
    const booking = saved(await prepareIntent(state, copy('create', oldICS), [], items, release))
    expect(booking.getMeta()).toMatchObject({ silentsuiteOutboundCalDAVBooking: { grantId: 'owner-grant', sourceUid: collection.uid, href: 'recipient-booking.ics', previousEtag: null } })
    const privateICS = event('private-event', 'PRIVATE SOURCE CANARY')
    const privateItem = saved(await items.create({ mtime: 1 }, privateICS))
    const rows = [row(booking, oldICS), row(privateItem, privateICS)]
    // The server already accepted the slot, so an overlapping native event does not block the copy.
    const updated = await prepareIntent(state, copy('replace', newICS, booking, 2), rows, items, release)
    expect((await updated.getContent(1))).toBe(newICS)
    await expect(prepareIntent(state, copy('create', event('private-event', 'Clash')), rows, items, release)).rejects.toMatchObject({ reason: 'conflict' })
    await expect(prepareIntent(state, copy('delete', null, privateItem), rows, items, release)).rejects.toMatchObject({ reason: 'conflict' })
    await expect(prepareIntent({ ...state, grant: { ...state.grant, id: 'other-grant' } }, copy('delete', null, booking), rows, items, release)).rejects.toMatchObject({ reason: 'conflict' })
    const ownerEdit = booking._clone()
    await ownerEdit.setContent(event('synthetic-booking', 'Private text added by owner'))
    saved(ownerEdit)
    await expect(prepareIntent(state, copy('delete', null, ownerEdit), [row(ownerEdit, await ownerEdit.getContent(1))], items, release)).rejects.toMatchObject({ reason: 'conflict' })
    const deleted = await prepareIntent(state, copy('delete', null, booking), rows, items, release)
    expect(serializeNativeItem(deleted)).toMatchObject({ uid: booking.uid, etag: booking.etag, content: { deleted: true } })
  })
})

it('requires a complete raw native listing before publication and rejects unsupported mixed calendars', async () => {
  const { collection, items } = native
  const ics = event('fresh-event', 'Native event').replace('DTSTAMP:20261201T100000Z\r\n', '')
  const item = saved(await items.create({ mtime: 1 }, ics))
  const list = vi.spyOn(items, 'list')
  list.mockResolvedValueOnce({ data: [collection.item], done: false, stoken: 'item-page-token' })
  list.mockResolvedValueOnce({ data: [item], done: true, stoken: 'last-item-page-token' })
  expect(await readSource(items, collection, 'events', release)).toMatchObject([{ uid: item.uid, content: ics }])
  expect(list.mock.calls[1]![0]).toMatchObject({ stoken: 'item-page-token', withCollection: true })
  list.mockResolvedValue({ data: [item], done: true, stoken: 'last-item-page-token' })
  await expect(readSource(items, collection, 'events', release)).rejects.toMatchObject({ reason: 'source_unavailable' })
  expect(calendarUID(ics.replace('END:VCALENDAR', 'BEGIN:VTODO\r\nEND:VTODO\r\nEND:VCALENDAR'))).toBeNull()
  const state = view(collection.uid, 'full')
  state.full = [{ href: 'stable.ics', nativeUid: item.uid, nativeEtag: 'old-revision', sourceUid: collection.uid, sourceKind: 'events' }]
  expect(makeSnapshot(state, [[row(item, ics)]], projection, now())).toEqual({ full: [{ href: 'stable.ics', nativeUid: item.uid, nativeEtag: item.etag, sourceUid: collection.uid, content: ics }] })
})

it('sends one same-origin encrypted commit and cancels dispatch when the owner boundary closes during preparation', async () => {
  const { account, collection, items } = native
  const state = view(collection.uid, 'full', [offered('create', oldICS)])
  await native.approve(state.grant)
  const list = vi.spyOn(items, 'list').mockResolvedValue({ data: [collection.item], done: true, stoken: 'independent-cursor' })
  const controller = new AbortController()
  const assertCurrent = () => controller.signal.throwIfAborted()
  const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ committed: true }))
  const context: PublisherContext = { account, assertCurrent, projection, now, assertSourcesIdle: async () => undefined,
    control: createOwnerControl({ account, signal: controller.signal, assertCurrent }, send) }
  await expect(processWork(context, state)).resolves.toBe(true)
  expect(send).toHaveBeenCalledTimes(1)
  const [url, init] = send.mock.calls[0]!
  expect(url).toBe(`${origin}api/v1/outbound-caldav/grants/owner-grant/work/synthetic-intent/commit?kinds=1`)
  expect(init).toMatchObject({ redirect: 'error', cache: 'no-store', credentials: 'omit', headers: { Authorization: 'Token synthetic-native-session' } })
  expect(JSON.parse(init?.body as string)).toMatchObject({ generation: 1, sourceToken, item: { etag: null, encryptionKey: null, content: { deleted: false } } })
  expect(init?.body).not.toContain('Synthetic original')
  list.mockImplementationOnce(async () => {
    controller.abort()
    return { data: [collection.item], done: true, stoken: 'independent-cursor' }
  })
  await expect(processWork(context, state)).rejects.toMatchObject({ name: 'AbortError' })
  expect(send).toHaveBeenCalledTimes(1)
})

it('sends interval-only publication and invalidates incomplete reads without extending a lease', async () => {
  const { collection, items, account } = native
  const item = saved(await items.create({ mtime: 1 }, event('private-uid', 'private metadata canary')))
  const state = view(collection.uid, 'scheduler')
  await native.approve(state.grant)
  const list = vi.spyOn(items, 'list').mockResolvedValue({ data: [collection.item, item], done: true, stoken: 'independent-cursor' })
  const send = vi.fn<typeof fetch>().mockImplementation(async (url) => Response.json(path(url).endsWith('/state') ? legacyState(state) : { grant: legacyGrant(state.grant) }))
  const context: PublisherContext = { account, assertCurrent: release, projection, now, assertSourcesIdle: async () => undefined,
    control: createOwnerControl({ account, signal: new AbortController().signal, assertCurrent: release }, send) }
  await refreshSnapshot(context, state)
  const published = send.mock.calls.find(([url]) => path(url).endsWith('/publish'))?.[1]?.body as string
  expect(JSON.parse(published)).toEqual({ generation: 1, sourceToken, coverageStart: '2026-11-30T00:00:00.000Z', coverageEnd: '2027-12-01T00:00:00.000Z', busy: [] })
  expect(published).not.toMatch(/private-uid|private metadata canary|independent-cursor/)
  send.mockClear()
  list.mockResolvedValue({ data: [item], done: false, stoken: 'repeated-cursor' })
  await refreshSnapshot(context, state)
  expect(send.mock.calls.map(([url]) => path(url).split('/').at(-1))).toEqual(['state', 'unavailable'])
  expect(JSON.parse(send.mock.calls[1]![1]?.body as string)).toEqual({ generation: 1, sourceToken })
})

it('leaves a late-arriving write for the interactive worker and does not commit after expiry', async () => {
  const { collection, items, account } = native
  const pending = offered('create', oldICS)
  const state = view(collection.uid, 'full')
  await native.approve(state.grant)
  vi.spyOn(items, 'list').mockResolvedValue({ data: [collection.item], done: true, stoken: 'item-cursor' })
  const send = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(legacyState({ ...state, work: [pending] })))
  let time = now()
  let advanceOnNextCheck = false
  const context: PublisherContext = { account, projection, assertCurrent: release, now: () => time,
    assertSourcesIdle: async () => { if (advanceOnNextCheck) time = Date.parse(expiresAt) },
    control: createOwnerControl({ account, signal: new AbortController().signal, assertCurrent: release }, send) }
  await refreshSnapshot(context, state)
  expect(send.mock.calls.map(([url]) => path(url).split('/').at(-1))).toEqual(['state'])
  advanceOnNextCheck = true
  await expect(processWork(context, { ...state, work: [pending] })).resolves.toBe(true)
  expect(send).toHaveBeenCalledTimes(1)
})

function twoCalendars(state: GrantState, otherUid: string, otherToken: string | null = 'synthetic-other-token') {
  state.grant = { ...state.grant, sourceToken: 'synthetic-composite-token',
    sources: [{ uid: state.grant.sourceUid, token: sourceToken, kind: 'events' }, { uid: otherUid, token: otherToken, kind: 'events' }] }
  return state
}

it('projects every ticked calendar separately and invalidates the share when one calendar moved on', async () => {
  const { collection, items, other, otherItems, account } = native
  const mine = saved(await items.create({ mtime: 1 }, event('same-uid', 'Destination')))
  const theirs = saved(await otherItems.create({ mtime: 1 }, event('same-uid', 'Busy only')))
  vi.spyOn(items, 'list').mockResolvedValue({ data: [collection.item, mine], done: true, stoken: 'cursor-a' })
  vi.spyOn(otherItems, 'list').mockResolvedValue({ data: [other.item, theirs], done: true, stoken: 'cursor-b' })
  const state = twoCalendars(view(collection.uid, 'scheduler'), other.uid)
  await native.approve(state.grant)
  const projectBusy = vi.fn<Projection['projectBusy']>().mockReturnValue({ available: true, busy: [] })
  const idle = vi.fn(async () => undefined)
  const send = vi.fn<typeof fetch>().mockImplementation(async (url) => Response.json(path(url).endsWith('/state') ? legacyState(state) : { grant: legacyGrant(state.grant) }))
  const context: PublisherContext = { account, assertCurrent: release, projection: { projectBusy }, now, assertSourcesIdle: idle,
    control: createOwnerControl({ account, signal: new AbortController().signal, assertCurrent: release }, send) }
  await refreshSnapshot(context, state)
  expect(projectBusy.mock.calls[0]![0].map((rows) => rows.map(({ uid }) => uid))).toEqual([[mine.uid], [theirs.uid]])
  expect(idle).toHaveBeenCalledWith(state.grant.sources)
  expect(JSON.parse(send.mock.calls.find(([url]) => path(url).endsWith('/publish'))![1]!.body as string))
    .toMatchObject({ sourceToken: 'synthetic-composite-token', busy: [] })
  send.mockClear()
  Object.assign(other.encryptedCollection, { stoken: 'written-since-publication' })
  await refreshSnapshot(context, state)
  expect(send.mock.calls.map(([url]) => path(url).split('/').at(-1))).toEqual(['state', 'unavailable'])
})

it('copies durable scheduler work, retries transient reads without rejecting, and reports what stays pending', async () => {
  const { collection, items, other, account } = native
  vi.spyOn(items, 'list').mockResolvedValue({ data: [collection.item], done: true, stoken: 'cursor' })
  const work = copy('create', oldICS)
  const state = { ...twoCalendars(view(collection.uid, 'scheduler'), other.uid), work: [work] }
  state.grant.pendingCopies = 1
  await native.approve(state.grant)
  const send = vi.fn<typeof fetch>().mockImplementation(async (url) => path(url).endsWith('/state')
    ? Response.json(legacyState(state)) : Response.json({ committed: true }))
  const context = { account, assertCurrent: release, now: () => Date.parse('2027-06-01T00:00:00Z'), assertSourcesIdle: async () => undefined,
    control: createOwnerControl({ account, signal: new AbortController().signal, assertCurrent: release }, send) }
  await expect(processWork(context, state)).resolves.toBe(true)
  const [url, init] = send.mock.calls[0]!
  expect(path(url)).toMatch(/\/work\/copy-1\/commit$/)
  expect(JSON.parse(init!.body as string)).toMatchObject({ generation: 1, sourceToken: 'synthetic-composite-token', item: { etag: null } })
  expect(init!.body).not.toContain('Synthetic original')
  send.mockClear()
  // The destination moved on since the state read: no rejection, which would detach the booking.
  Object.assign(collection.encryptedCollection, { stoken: 'concurrent-write' })
  await expect(processWork(context, state)).resolves.toBe(true)
  expect(send).not.toHaveBeenCalled()
  // The same pending item is attempted once per reconcile run.
  await expect(reconcileCopies(context, state.grant.id)).resolves.toBe(1)
  expect(send.mock.calls.map(([u]) => path(u).split('/').at(-1))).toEqual(['state', 'state'])
  Object.assign(collection.encryptedCollection, { stoken: sourceToken })
  const clash = copy('create', event('synthetic-booking', 'Clash'), undefined, 2)
  const existing = saved(await items.create({ mtime: 1 }, oldICS))
  vi.spyOn(items, 'list').mockResolvedValue({ data: [collection.item, existing], done: true, stoken: 'cursor' })
  send.mockClear()
  send.mockImplementation(async () => Response.json({ rejected: true }))
  await processWork(context, { ...state, work: [clash] })
  expect(JSON.parse(send.mock.calls[0]![1]!.body as string)).toEqual({ generation: 1, reason: 'conflict' })
})

it('republishes scheduling shares in a session without the opt-in only at start and after a calendar write', async () => {
  vi.useFakeTimers()
  try {
    const { collection, items, account } = native
    vi.spyOn(items, 'list').mockResolvedValue({ data: [collection.item], done: true, stoken: 'cursor' })
    const state = view(collection.uid, 'scheduler')
    state.grant.phase = 'stale'
    await native.approve(state.grant)
    const full = view('other-source', 'full').grant
    const send = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const endpoint = path(url)
      if (endpoint === '/grants') return Response.json({ grants: [legacyGrant(state.grant), { ...legacyGrant(full), id: 'full-grant' }] })
      if (endpoint.endsWith('/state')) return Response.json(legacyState(state))
      state.grant = { ...state.grant, phase: 'fresh' }
      return Response.json({ grant: legacyGrant(state.grant) })
    })
    const signal = new AbortController().signal
    const context: PublisherContext = { account, assertCurrent: release, projection, assertSourcesIdle: async () => undefined,
      control: createOwnerControl({ account, signal, assertCurrent: release }, send) }
    const poller = startPolling(context, signal, () => undefined, true)
    await vi.advanceTimersByTimeAsync(5_000)
    const paths = () => send.mock.calls.map(([url]) => path(url))
    expect(paths()).toEqual(['/grants', '/grants/owner-grant/state', '/grants/owner-grant/state', '/grants/owner-grant/publish', '/grants'])
    send.mockClear()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(send).not.toHaveBeenCalled()
    state.grant = { ...state.grant, phase: 'stale' }
    poller.wake([collection.uid])
    await vi.advanceTimersByTimeAsync(5_000)
    expect(paths()).toContain('/grants/owner-grant/publish')
    poller.stop()
  } finally {
    vi.useRealTimers()
  }
})

const todo = ['BEGIN:VTODO', 'UID:same-uid', 'SUMMARY:Synthetic task', 'DTSTAMP:20261201T100000Z',
  'DUE;VALUE=DATE:20261202', 'X-SYNTHETIC:retained', 'END:VTODO'].join('\r\n')
const taskCalendar = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//SilentSuite//EN', todo, 'END:VCALENDAR', ''].join('\r\n')
const card = ['BEGIN:VCARD', 'VERSION:3.0', 'UID:same-uid', 'FN:Synthetic contact',
  'item1.EMAIL;TYPE=INTERNET,WORK:synthetic@fixture.invalid', 'NOTE:Folded', '  text', 'END:VCARD', ''].join('\r\n')
const androidCard = ['BEGIN:VCARD', 'VERSION:4.0', 'UID:same-uid', 'FN:Synthetic contact',
  'TEL;VALUE=uri;TYPE=cell:tel:+1-202-555-0100', 'X-SYNTHETIC:retained', 'END:VCARD', ''].join('\r\n')

type FixtureSource = { collection: NativeCollection; items: NativeItemManager }

function kindsState(sources: [SourceKind, FixtureSource][], work: Intent[] = []): GrantState {
  const grant = view(sources[0]![1].collection.uid, 'full', work).grant
  grant.sources = sources.map(([kind, { collection }], index) => {
    const name = kind === 'events' && sources.length === 1 ? 'full' : `${kind}-${index + 1}`
    return { uid: collection.uid, token: collection.stoken, kind, davPath: `/outbound-caldav/${SOURCE_FORMAT[kind].home}/${grant.id}/${name}/` }
  })
  grant.sourceToken = sources.length === 1 ? grant.sources[0]!.token : 'synthetic-composite-token'
  return { grant, full: [], busy: [], work }
}

function listSource({ collection, items }: FixtureSource, ...rows: NativeItem[]) {
  return vi.spyOn(items, 'list').mockResolvedValue({ data: [collection.item, ...rows], done: true, stoken: 'item-page-cursor' })
}

function publisherContext(send: typeof fetch): PublisherContext {
  const { account } = native
  return { account, now, projection, assertCurrent: release, assertSourcesIdle: async () => undefined,
    control: createOwnerControl({ account, signal: new AbortController().signal, assertCurrent: release }, send) }
}

it('publishes the selected event, task, contact and note sources as one snapshot', async () => {
  const tasks = await native.addSource(COLLECTION_TYPE_TASKS, 'Tasks', 'task-token')
  const contacts = await native.addSource(COLLECTION_TYPE_CONTACTS, 'Contacts', 'contact-token')
  const notes = await native.addSource(COLLECTION_TYPE_NOTES, 'Notes', 'note-token')
  const empty = { collection: native.other, items: native.otherItems }
  const state = kindsState([['events', native], ['tasks', tasks], ['contacts', contacts], ['notes', notes], ['events', empty]])
  state.grant.accessLevel = 'read_only'
  await native.approve(state.grant)
  const ics = event('same-uid', 'Event')
  const body = '\n\ufeff# Heading\r\nbody  '
  const date = '2026-12-01T10:00:00.000Z'
  const fullEvent = saved(await native.items.create({ mtime: 1 }, ics))
  const fullTask = saved(await tasks.items.create({ mtime: 1 }, todo))
  const fullCard = saved(await contacts.items.create({ mtime: 1 }, androidCard))
  const fullNote = saved(await notes.items.create({ mtime: Date.parse(date), name: 'Café / 東京 ¡Meeting!' }, body))
  const attachment = saved(await notes.items.create({ type: 'attachment' }, new Uint8Array(SOURCE_FORMAT.notes.maxBytes + 1)))
  const readAttachment = vi.spyOn(attachment, 'getContent').mockRejectedValue(new Error('attachment content must stay encrypted'))
  listSource(native, fullEvent)
  listSource(tasks, fullTask)
  listSource(contacts, fullCard)
  listSource(notes, fullNote, attachment)
  listSource(empty)
  // Events and tasks can have the same object UID and href in their own directories.
  state.full = [
    { sourceUid: native.collection.uid, sourceKind: 'events', href: 'same.ics', nativeUid: fullEvent.uid, nativeEtag: fullEvent.etag },
    { sourceUid: tasks.collection.uid, sourceKind: 'tasks', href: 'same.ics', nativeUid: fullTask.uid, nativeEtag: fullTask.etag },
  ]
  const send = vi.fn<typeof fetch>().mockImplementation(async (url) => Response.json(path(url).endsWith('/state') ? state : { grant: state.grant }))
  const context = publisherContext(send)
  await refreshSnapshot(context, state)
  expect(send.mock.calls.map(([url]) => path(url).split('/').at(-1))).toEqual(['state', 'publish'])
  const [url, init] = send.mock.calls[1]!
  expect(new URL(String(url)).search).toBe('?kinds=1')
  const first = JSON.parse(init!.body as string)
  expect(first).toEqual({ generation: 1, sourceToken: 'synthetic-composite-token', full: [
    { sourceUid: native.collection.uid, nativeUid: fullEvent.uid, nativeEtag: fullEvent.etag, href: 'same.ics', content: ics },
    { sourceUid: tasks.collection.uid, nativeUid: fullTask.uid, nativeEtag: fullTask.etag, href: 'same.ics', content: taskCalendar },
    { sourceUid: contacts.collection.uid, nativeUid: fullCard.uid, nativeEtag: fullCard.etag, href: expect.stringMatching(/^[\w-]+\.vcf$/), content: androidCard },
    { sourceUid: notes.collection.uid, nativeUid: fullNote.uid, nativeEtag: fullNote.etag, href: expect.stringMatching(/^cafe-meeting-[a-f0-9]{6}\.md$/),
      content: `---\ntitle: "Café / 東京 ¡Meeting!"\nmodified: ${date}\n---\n${body}` },
  ], skipped: [{ sourceUid: notes.collection.uid, nativeUid: attachment.uid, nativeEtag: attachment.etag }] })
  expect(readAttachment).not.toHaveBeenCalled()

  state.full.push({ sourceUid: notes.collection.uid, sourceKind: 'notes', href: first.full[3].href, nativeUid: fullNote.uid, nativeEtag: fullNote.etag })
  fullNote.setMeta({ name: 'Renamed note' })
  saved(fullNote)
  send.mockClear()
  await refreshSnapshot(context, state)
  expect(JSON.parse(send.mock.calls[1]![1]!.body as string).full[3]).toMatchObject({
    href: first.full[3].href, nativeEtag: fullNote.etag, content: `---\ntitle: "Renamed note"\n---\n${body}`,
  })
})

it.each([
  { kind: 'tasks', type: COLLECTION_TYPE_TASKS, content: taskCalendar, href: 'task.ics', parse: deserializeTask },
  { kind: 'contacts', type: COLLECTION_TYPE_CONTACTS, content: card, href: 'contact-v3.vcf', parse: deserializeContact },
  { kind: 'contacts', type: COLLECTION_TYPE_CONTACTS, content: androidCard, href: 'contact-v4.vcf', parse: deserializeContact },
] as const)('creates a native $kind revision and rejects an object UID change', async ({ kind, type, content, href, parse }) => {
  const source = await native.addSource(type, kind, 'separate-token')
  const sourceUid = source.collection.uid
  const state = kindsState([['events', native], [kind, source]])
  const create = { ...offered('create', content), href, sourceUid, sourceKind: kind }
  const item = saved(await prepareIntent(state, create, [], source.items, release))
  expect(item.collectionUid).toBe(sourceUid)
  expect(await item.getContent(1)).toBe(content)
  expect(parse(await item.getContent(1)).uid).toBe('same-uid')
  const existing = row(item, content)
  state.full = [{ sourceUid, sourceKind: kind, href, nativeUid: item.uid, nativeEtag: item.etag }]
  const replace = { ...create, kind: 'replace' as const, nativeUid: item.uid, nativeEtag: item.etag }
  const edited = content.replace(/Synthetic (task|contact)/, 'Edited $1')
  expect(await (await prepareIntent(state, { ...replace, content: edited }, [existing], source.items, release)).getContent(1)).toBe(edited)
  await expect(prepareIntent(state, { ...replace, content: edited.replace('UID:same-uid', 'UID:new-uid') }, [existing], source.items, release))
    .rejects.toMatchObject({ reason: 'conflict' })
})

it('round trips a note body and changes only its title and mtime in encrypted metadata', async () => {
  const notes = await native.addSource(COLLECTION_TYPE_NOTES, 'Notes', 'notes-token')
  const sourceUid = notes.collection.uid
  const state = kindsState([['events', native], ['notes', notes]])
  const body = '\ufeff# Body\r\n\r\nTrailing spaces  \r\n---\n'
  const title = 'Quoted "title"\nCafé'
  const note = saved(await notes.items.create({ name: title, mtime: now(), preserved: { unknown: true } }, body))
  const href = 'original-4f2ac9.md'
  const create = { ...offered('create', 'plain Markdown'), sourceUid, sourceKind: 'notes' as const, href }
  const existing = row(note, body)
  const fresh = await prepareIntent(state, create, [], notes.items, release)
  expect(fresh.getMeta()).toMatchObject({ name: 'original-4f2ac9' })
  expect(await fresh.getContent(1)).toBe('plain Markdown')

  state.full = [{ sourceUid, sourceKind: 'notes', href, nativeUid: note.uid, nativeEtag: note.etag }]
  const snapshot = makeSnapshot(state, [[], [existing]], projection, now())
  if (!('full' in snapshot)) throw new Error('Expected a full snapshot')
  const replace = { ...create, kind: 'replace' as const, nativeUid: note.uid, nativeEtag: note.etag, content: snapshot.full[0]!.content }
  const roundTrip = await prepareIntent(state, replace, [existing], notes.items, release)
  expect(roundTrip.getMeta()).toMatchObject({ name: title, preserved: { unknown: true } })
  expect(await roundTrip.getContent()).toEqual(new TextEncoder().encode(body))

  const edited = await prepareIntent(state, { ...replace, content: `---\r\ntitle: 'New title'\r\n---\r\n${body}` }, [existing], notes.items, release)
  expect(edited.getMeta()).toMatchObject({ name: 'New title', preserved: { unknown: true } })
  expect(serializeNativeItem(edited).etag).toBe(note.etag)
  expect(await edited.getContent()).toEqual(new TextEncoder().encode(body))
  const plainTitle = await prepareIntent(state, { ...replace, content: `---\ntitle: Plain title\n---\n${body}` }, [existing], notes.items, release)
  expect(plainTitle.getMeta()).toMatchObject({ name: 'Plain title' })
  expect(note.getMeta()).toMatchObject({ name: title, mtime: now() })
})

it.each([
  ['a heading between rules', '---\n# Heading\n---\nBody'],
  ['a custom field', '---\nproject: Orion\n---\nBody'],
  ['a custom field beside the title', '---\ntitle: Kept\ntags: [a, b]\n---\nBody'],
  ['a repeated title', '---\ntitle: One\ntitle: Two\n---\nBody'],
  ['a repeated modified field', '---\nmodified: 2026-12-01T10:00:00.000Z\nmodified: 2026-12-02T10:00:00.000Z\n---\nBody'],
  ['an indented continuation line', '---\ntitle: Kept\n  more\n---\nBody'],
])('rejects a recipient note whose header holds %s rather than saving it without that text', async (_, content) => {
  const notes = await native.addSource(COLLECTION_TYPE_NOTES, 'Notes', 'notes-token')
  const state = kindsState([['notes', notes]])
  const create = { ...offered('create', content), href: 'header-4f2ac9.md', sourceUid: notes.collection.uid, sourceKind: 'notes' as const }
  const created = vi.spyOn(notes.items, 'create')
  await expect(prepareIntent(state, create, [], notes.items, release)).rejects.toMatchObject({ reason: 'unsupported' })
  expect(created).not.toHaveBeenCalled()
})

it.each([
  ['the exported header', `${noteFrontmatter({ title: 'Café: "quoted"', mtime: Date.parse('2026-12-01T10:00:00Z') })}# Body\n`, 'Café: "quoted"', '# Body\n'],
  ['a header with only the modification time', '---\nmodified: 2026-12-01T10:00:00.000Z\n---\nBody', 'header-4f2ac9', 'Body'],
  ['an empty header', '---\n---\nBody', 'header-4f2ac9', 'Body'],
  ['blank lines and CRLF in the header', '---\r\n\r\ntitle: Kept\r\n\r\n---\r\nBody', 'Kept', 'Body'],
  ['plain Markdown with a later rule', '# Heading\n\n---\nproject: Orion\n', 'header-4f2ac9', '# Heading\n\n---\nproject: Orion\n'],
  ['an opening rule that is never closed', '---\nproject: Orion\n', 'header-4f2ac9', '---\nproject: Orion\n'],
])('saves a recipient note with %s and keeps its body exactly', async (_, content, title, body) => {
  const notes = await native.addSource(COLLECTION_TYPE_NOTES, 'Notes', 'notes-token')
  const state = kindsState([['notes', notes]])
  const create = { ...offered('create', content), href: 'header-4f2ac9.md', sourceUid: notes.collection.uid, sourceKind: 'notes' as const }
  const item = await prepareIntent(state, create, [], notes.items, release)
  expect(item.getMeta()).toMatchObject({ name: title })
  expect(await item.getContent(1)).toBe(body)
})

it('rejects a recipient note that only fits the note cap without its published frontmatter', async () => {
  const notes = await native.addSource(COLLECTION_TYPE_NOTES, 'Notes', 'notes-token')
  const sourceUid = notes.collection.uid
  const max = SOURCE_FORMAT.notes.maxBytes
  const href = 'large-4f2ac9.md'
  const room = max - noteFrontmatter({ title: 'large-4f2ac9', mtime: now() }).length
  const create = { ...offered('create', 'a'.repeat(room)), sourceUid, sourceKind: 'notes' as const, href }
  const state = kindsState([['events', native], ['notes', notes]], [create])
  const created = vi.spyOn(notes.items, 'create')
  const fits = saved(await prepareIntent(state, create, [], notes.items, release))
  state.full = [{ sourceUid, sourceKind: 'notes', href, nativeUid: fits.uid, nativeEtag: fits.etag }]
  const snapshot = makeSnapshot(state, [[], [row(fits, create.content!)]], projection, now())
  if (!('full' in snapshot)) throw new Error('Expected a full snapshot')
  expect(byteLength(snapshot.full[0]!.content)).toBe(max)

  created.mockClear()
  const plain = { ...create, href: 'plain-4f2ac9.md', content: 'a'.repeat(max) }
  await expect(prepareIntent(state, plain, [], notes.items, release)).rejects.toMatchObject({ reason: 'unsupported' })
  // A replacement without frontmatter keeps the stored title, which still counts.
  const replace = { ...create, kind: 'replace' as const, nativeUid: fits.uid, nativeEtag: fits.etag, content: 'a'.repeat(room + 1) }
  await expect(prepareIntent(state, replace, [row(fits, create.content!)], notes.items, release)).rejects.toMatchObject({ reason: 'unsupported' })
  expect(created).not.toHaveBeenCalled()

  await native.approve(state.grant)
  listSource(native)
  listSource(notes)
  const send = vi.fn<typeof fetch>().mockImplementation(async (url) => {
    if (path(url).endsWith('/state')) return Response.json({ ...state, full: [], work: [plain] })
    return Response.json(path(url).endsWith('/commit') ? { committed: true } : { rejected: true })
  })
  const context = publisherContext(send)
  await expect(processWork(context, await context.control.state(state.grant.id))).resolves.toBe(true)
  expect(send.mock.calls.map(([url]) => path(url))).not.toContainEqual(expect.stringMatching(/\/commit$/))
  expect(path(send.mock.calls.at(-1)![0])).toMatch(/\/reject$/)
  expect(JSON.parse(send.mock.calls.at(-1)![1]!.body as string)).toEqual({ generation: 1, sourceUid, reason: 'unsupported' })
})

it('polls and commits work for the bound secondary source, and rejects unsupported work with that source UID', async () => {
  const notes = await native.addSource(COLLECTION_TYPE_NOTES, 'Notes', 'notes-token')
  const sourceUid = notes.collection.uid
  const create = { ...offered('create', '---\ntitle: "Recipient title"\n---\nRecipient body'), href: 'new-note.md', sourceUid, sourceKind: 'notes' as const }
  const state = kindsState([['events', native], ['notes', notes]], [create])
  await native.approve(state.grant)
  listSource(notes)
  // The write is sized against the whole publication, so the other source is read too.
  const eventsListed = listSource(native)
  const send = vi.fn<typeof fetch>().mockImplementation(async (url) => {
    if (path(url).endsWith('/state')) return Response.json(state)
    return Response.json(path(url).endsWith('/commit') ? { committed: true } : { rejected: true })
  })
  const context = publisherContext(send)
  const read = await context.control.state(state.grant.id)
  await expect(processWork(context, read)).resolves.toBe(true)
  expect(eventsListed).toHaveBeenCalled()
  const [url, init] = send.mock.calls[1]!
  expect(String(url)).toMatch(/\/work\/synthetic-intent\/commit\?kinds=1$/)
  expect(JSON.parse(init!.body as string)).toMatchObject({
    generation: 1, sourceToken: 'synthetic-composite-token', sourceUid, item: { etag: null, content: { deleted: false } },
  })
  expect(init!.body).not.toMatch(/Recipient (title|body)/)
  for (const title of ['[wrong, type]', '|\n  block title', '>\n  folded title', 'first\n  second']) {
    send.mockClear()
    await processWork(context, { ...read, work: [{ ...create, content: `---\ntitle: ${title}\n---\ntext` }] })
    expect(path(send.mock.calls[0]![0])).toMatch(/\/reject$/)
    expect(JSON.parse(send.mock.calls[0]![1]!.body as string)).toEqual({ generation: 1, sourceUid, reason: 'unsupported' })
  }

  state.work = [{ ...create, sourceKind: 'tasks' }]
  await expect(context.control.state(state.grant.id)).rejects.toMatchObject({ status: 0 })
})

it('sends advanced creation with ordered sources and read-only access', async () => {
  const notes = await native.addSource(COLLECTION_TYPE_NOTES, 'Notes', 'notes-token')
  const { grant } = kindsState([['notes', notes], ['events', native]])
  grant.accessLevel = 'read_only'
  const input = {
    mode: 'full', zone: grant.zone, label: grant.label, accessLevel: 'read_only',
    sources: grant.sources.map(({ uid, kind }) => ({ uid, kind })),
  } as const
  const send = vi.fn<typeof fetch>().mockImplementation(async (url) => path(url) === '/capability'
    ? Response.json({ enabled: true, kinds: ['events', 'tasks', 'contacts', 'notes'] })
    : Response.json({ grant, username: 'recipient', password: 'synthetic-secret', davUrl: `${origin}outbound-caldav/` }))
  const { control } = publisherContext(send)
  await expect(control.capability()).resolves.toEqual({ enabled: true, kinds: ['events', 'tasks', 'contacts', 'notes'] })
  await expect(control.create(input)).resolves.toMatchObject({ grant, davUrl: `${origin}outbound-caldav/` })
  expect(String(send.mock.calls[1]![0])).toMatch(/\/grants\?kinds=1$/)
  expect(JSON.parse(send.mock.calls[1]![1]!.body as string)).toEqual(input)
})

it.each([
  ['events', COLLECTION_TYPE_CALENDAR],
  ['tasks', COLLECTION_TYPE_TASKS],
  ['contacts', COLLECTION_TYPE_CONTACTS],
  ['notes', COLLECTION_TYPE_NOTES],
] as const)('reports item_too_large for an oversized %s item before sending data', async (kind, type) => {
  const source = await native.addSource(type, kind, 'separate-token')
  const item = saved(await source.items.create({ mtime: 1 }, new Uint8Array(SOURCE_FORMAT[kind].maxBytes + 1)))
  listSource(source, item)
  const state = kindsState([[kind, source]])
  await native.approve(state.grant)
  const send = vi.fn<typeof fetch>().mockImplementation(async (url) => Response.json(path(url).endsWith('/state') ? state : { grant: state.grant }))
  await refreshSnapshot(publisherContext(send), state)
  expect(send.mock.calls.map(([url]) => path(url).split('/').at(-1))).toEqual(['state', 'unavailable'])
  expect(JSON.parse(send.mock.calls[1]![1]!.body as string)).toEqual({ generation: 1, sourceToken: 'separate-token', reason: 'item_too_large' })
})

it('counts skipped revisions toward the object budget shared across sources', async () => {
  const notes = await native.addSource(COLLECTION_TYPE_NOTES, 'Notes', 'notes-token')
  const eventItem = saved(await native.items.create({ mtime: 1 }, oldICS))
  const attachment = saved(await notes.items.create({ type: 'attachment' }, 'metadata only'))
  listSource(native, eventItem)
  listSource(notes, attachment)
  const budget = { items: 1, bytes: 1024 * 1024 }
  expect(await readSource(native.items, native.collection, 'events', release, budget)).toHaveLength(1)
  await expect(readSource(notes.items, notes.collection, 'notes', release, budget)).rejects.toMatchObject({ reason: 'share_too_large' })
})

it('reports share_too_large when JSON escaping takes a mixed snapshot over the request cap', async () => {
  const first = await native.addSource(COLLECTION_TYPE_NOTES, 'First', 'first-token')
  const second = await native.addSource(COLLECTION_TYPE_NOTES, 'Second', 'second-token')
  const body = '"'.repeat(270 * 1024)
  for (const source of [first, second]) {
    const notes = await Promise.all(['One', 'Two'].map((name) => source.items.create({ name }, body)))
    listSource(source, ...notes.map(saved))
  }
  const state = kindsState([['notes', first], ['notes', second]])
  await native.approve(state.grant)
  const send = vi.fn<typeof fetch>().mockImplementation(async (url) => Response.json(path(url).endsWith('/state') ? state : { grant: state.grant }))
  await refreshSnapshot(publisherContext(send), state)
  expect(send.mock.calls.map(([url]) => path(url).split('/').at(-1))).toEqual(['state', 'unavailable'])
  expect(JSON.parse(send.mock.calls[1]![1]!.body as string)).toEqual({
    generation: 1, sourceToken: 'synthetic-composite-token', reason: 'share_too_large',
  })
})

it('reports invalid_item for a malformed contact without disclosing its contents', async () => {
  const contacts = await native.addSource(COLLECTION_TYPE_CONTACTS, 'Contacts', 'contacts-token')
  const malformed = saved(await contacts.items.create({ mtime: 1 }, card.replace('UID:same-uid', 'UID:same-uid\r\nUID:other-id')))
  listSource(contacts, malformed)
  const state = kindsState([['contacts', contacts]])
  await native.approve(state.grant)
  const send = vi.fn<typeof fetch>().mockImplementation(async (url) => Response.json(path(url).endsWith('/state') ? state : { grant: state.grant }))
  await refreshSnapshot(publisherContext(send), state)
  expect(send.mock.calls.map(([url]) => path(url).split('/').at(-1))).toEqual(['state', 'unavailable'])
  expect(JSON.parse(send.mock.calls[1]![1]!.body as string)).toEqual({
    generation: 1, sourceToken: 'contacts-token', reason: 'invalid_item',
  })
})

it('abandons the entire snapshot if one source token changes during the scan', async () => {
  const notes = await native.addSource(COLLECTION_TYPE_NOTES, 'Notes', 'notes-token')
  const state = kindsState([['events', native], ['notes', notes]])
  await native.approve(state.grant)
  listSource(native, saved(await native.items.create({ mtime: 1 }, oldICS)))
  listSource(notes)
  const latest = {
    ...state, grant: {
      ...state.grant, sourceToken: 'new-composite-token',
      sources: [state.grant.sources[0], { ...state.grant.sources[1], token: 'new-note-token' }],
    },
  }
  const send = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(latest))
  await refreshSnapshot(publisherContext(send), state)
  expect(send.mock.calls.map(([url]) => path(url).split('/').at(-1))).toEqual(['state'])
})

it('refuses a source of the requested kind whose collection key conflicts with a stored pin', async () => {
  const { account, collection, items } = native
  const state = kindsState([['events', native]])
  await native.approve(state.grant)
  expect(await nativeSource(account, collection.uid, 'events', release)).toBe(collection)
  const [accountPins] = [...pins.values()]
  const fingerprint = accountPins!.get(collection.uid)!
  // The same UID presenting another key, although the collection still verifies and has the requested type.
  accountPins!.set(collection.uid, 'a-different-key-fingerprint')
  expect(collection.verify()).toBe(true)
  expect(await nativeSource(account, collection.uid, 'events', release)).toBeNull()
  // A first sight of this UID whose key is already pinned for another collection.
  accountPins!.delete(collection.uid)
  accountPins!.set('another-collection-uid', fingerprint)
  expect(await nativeSource(account, collection.uid, 'events', release)).toBeNull()
  expect(accountPins!.has(collection.uid)).toBe(false)

  const list = vi.spyOn(items, 'list').mockResolvedValue({ data: [collection.item], done: true, stoken: 'item-cursor' })
  const send = vi.fn<typeof fetch>().mockImplementation(async (url) => Response.json(path(url).endsWith('/state') ? state : { grant: state.grant }))
  await refreshSnapshot(publisherContext(send), state)
  expect(list).not.toHaveBeenCalled()
  expect(send.mock.calls.map(([url]) => path(url).split('/').at(-1))).toEqual(['state', 'unavailable'])
  expect(JSON.parse(send.mock.calls[1]![1]!.body as string)).toEqual({ generation: 1, sourceToken, reason: 'source_unavailable' })
})

it('publishes and replaces a Markdown note that has no metadata', async () => {
  const notes = await native.addSource(COLLECTION_TYPE_NOTES, 'Notes', 'notes-token')
  const sourceUid = notes.collection.uid
  const note = saved(await notes.items.create(null as never, 'Body'))
  expect(note.getMeta()).toBeNull()
  const state = kindsState([['notes', notes]])
  const snapshot = makeSnapshot(state, [[row(note, 'Body')]], projection, now())
  if (!('full' in snapshot)) throw new Error('Expected a full snapshot')
  expect(snapshot.full[0]!.content).toBe(`${noteFrontmatter({ title: null, mtime: null })}Body`)
  const href = snapshot.full[0]!.href
  state.full = [{ sourceUid, sourceKind: 'notes', href, nativeUid: note.uid, nativeEtag: note.etag }]
  const replace = { ...offered('replace', 'Edited', note), href, sourceUid, sourceKind: 'notes' as const }
  const edited = await prepareIntent(state, replace, [row(note, 'Body')], notes.items, release)
  expect(edited.getMeta()).toEqual({ mtime: expect.any(Number) })
  expect(await edited.getContent(1)).toBe('Edited')
})

it.each([
  ['text', 'metadata written as text', undefined],
  ['a list', ['first', 'second'], undefined],
  // An own __proto__ key: the decoder turns its map value into the decoded object's prototype.
  ['an object with a foreign prototype', { name: 'Shown', mtime: 1 }, JSON.parse('{"name":"Shown","mtime":1,"__proto__":{"kept":true}}')],
])('rejects a recipient note replacement whose stored metadata is %s and leaves the original untouched', async (_, meta, writtenLast) => {
  const notes = await native.addSource(COLLECTION_TYPE_NOTES, 'Notes', 'notes-token')
  const sourceUid = notes.collection.uid
  const note = await notes.items.create(meta as never, 'Body')
  if (writtenLast !== undefined) note.setMeta(writtenLast)
  saved(note)
  if (writtenLast !== undefined) expect(Object.getPrototypeOf(note.getMeta())).not.toBe(Object.prototype)
  const original = JSON.stringify(serializeNativeItem(note))
  const href = 'shown-4f2ac9.md'
  const state = kindsState([['notes', notes]])
  state.full = [{ sourceUid, sourceKind: 'notes', href, nativeUid: note.uid, nativeEtag: note.etag }]
  const replace = { ...offered('replace', '---\ntitle: New title\n---\nEdited', note), href, sourceUid, sourceKind: 'notes' as const }
  await expect(prepareIntent(state, replace, [row(note, 'Body')], notes.items, release)).rejects.toMatchObject({ reason: 'unsupported' })
  expect(JSON.stringify(serializeNativeItem(note))).toBe(original)
  expect(await note.getContent(1)).toBe('Body')
})

it('rejects a recipient write that would take the whole publication over the share cap', async () => {
  const heavy = await native.addSource(COLLECTION_TYPE_NOTES, 'Heavy', 'heavy-token')
  const notes = await native.addSource(COLLECTION_TYPE_NOTES, 'Notes', 'notes-token')
  const sourceUid = notes.collection.uid
  const state = kindsState([['notes', heavy], ['notes', notes]])
  // A commit moves generation 9 to 10, so the next publication carries one more digit.
  state.grant.generation = 9
  // JSON escapes each newline as two bytes, so these 800 KiB of stored notes publish as 1.6 MiB.
  const newlines = '\n'.repeat(400 * 1024)
  const large = await Promise.all(['One', 'Two'].map(async (name) => saved(await heavy.items.create({ name, mtime: 1 }, newlines))))
  const heavyRows = large.map((item) => row(item, newlines))
  const href = 'recipient-4f2ac9.md'
  const create = (body: string) => ({ ...offered('create', body), href, sourceUid, sourceKind: 'notes' as const })
  // What publication sends once the item is bound, measured as the publisher measures share_too_large.
  const published = (item: NativeItem, body: string, generation = 10) => {
    const full = [...state.full.filter(({ nativeUid }) => nativeUid !== item.uid), { sourceUid, sourceKind: 'notes' as const, href, nativeUid: item.uid, nativeEtag: item.etag }]
    const grant = { ...state.grant, generation }
    return byteLength(JSON.stringify(publishBody(grant, makeSnapshot({ ...state, grant, full }, [heavyRows, [row(item, body)]], projection, now()))))
  }
  const room = MAX_SNAPSHOT_BYTES - published(await prepareIntent(state, create(''), [], notes.items, release), '')
  expect(room).toBeGreaterThan(1024)
  expect(room).toBeLessThan(SOURCE_FORMAT.notes.maxBytes - 1024)

  const under = 'a'.repeat(room)
  const fits = saved(await prepareIntent(state, create(under), [], notes.items, release, [heavyRows, []]))
  expect(published(fits, under)).toBe(MAX_SNAPSHOT_BYTES)
  await expect(prepareIntent(state, create(`${under}a`), [], notes.items, release, [heavyRows, []])).rejects.toMatchObject({ reason: 'unsupported' })
  // That body would still fit at the current generation; only the next one is too long.
  expect(published(fits, `${under}a`, 9)).toBe(MAX_SNAPSHOT_BYTES)
  // The same stored size is refused when a newline costs a second byte in the published JSON.
  await expect(prepareIntent(state, create(`${under.slice(1)}\n`), [], notes.items, release, [heavyRows, []])).rejects.toMatchObject({ reason: 'unsupported' })

  // Replacing the bound note: the old revision makes way for the new one, and a refused write sends nothing.
  state.full = [{ sourceUid, sourceKind: 'notes', href, nativeUid: fits.uid, nativeEtag: fits.etag }]
  const original = JSON.stringify(serializeNativeItem(fits))
  const replace = (body: string) => ({ ...create(body), kind: 'replace' as const, nativeUid: fits.uid, nativeEtag: fits.etag })
  await native.approve(state.grant)
  listSource(heavy, ...large)
  listSource(notes, fits)
  const send = vi.fn<typeof fetch>().mockImplementation(async (url) => {
    if (path(url).endsWith('/state')) return Response.json(state)
    return Response.json(path(url).endsWith('/commit') ? { committed: true } : { rejected: true })
  })
  const context = publisherContext(send)
  state.work = [replace(`${under}a`)]
  await expect(processWork(context, await context.control.state(state.grant.id))).resolves.toBe(true)
  expect(send.mock.calls.map(([url]) => path(url).split('/').at(-1))).toEqual(['state', 'reject'])
  expect(JSON.parse(send.mock.calls[1]![1]!.body as string)).toEqual({ generation: 9, sourceUid, reason: 'unsupported' })
  expect(JSON.stringify(serializeNativeItem(fits))).toBe(original)

  send.mockClear()
  state.work = [replace('b'.repeat(room))]
  await expect(processWork(context, await context.control.state(state.grant.id))).resolves.toBe(true)
  expect(send.mock.calls.map(([url]) => path(url).split('/').at(-1))).toEqual(['state', 'commit'])
})

it('rejects a recipient create once the destination listing has no row left for it', async () => {
  const notes = await native.addSource(COLLECTION_TYPE_NOTES, 'Notes', 'notes-token')
  const { collection, items } = notes
  // Deleted items still take a listed row each: 34 pages of 64 rows, the root included, is the most a source can list.
  const capacity = 34 * 64
  const tombstones = (count: number) => Array.from({ length: count }, (_, index) =>
    ({ uid: `deleted-${index}`, collectionUid: collection.uid, isDeleted: true, verify: () => true }) as unknown as NativeItem)
  let rows: NativeItem[] = []
  vi.spyOn(items, 'list').mockImplementation(async (options) => {
    const page = Number(options?.stoken?.split('-')[1] ?? 0)
    return { data: rows.slice(page * 64, page * 64 + 64), done: (page + 1) * 64 >= rows.length, stoken: `page-${page + 1}` }
  })
  rows = [collection.item, ...tombstones(capacity - 1)]
  expect(await readSource(items, collection, 'notes', release)).toEqual([])
  await expect(readSource(items, collection, 'notes', release, undefined, 1)).rejects.toMatchObject({ reason: 'share_too_large' })

  const create = { ...offered('create', '---\ntitle: New\n---\nBody'), href: 'new-4f2ac9.md', sourceUid: collection.uid, sourceKind: 'notes' as const }
  const state = kindsState([['notes', notes]], [create])
  await native.approve(state.grant)
  const send = vi.fn<typeof fetch>().mockImplementation(async (url) => {
    if (path(url).endsWith('/state')) return Response.json(state)
    return Response.json(path(url).endsWith('/commit') ? { committed: true } : { rejected: true })
  })
  const context = publisherContext(send)
  await expect(processWork(context, await context.control.state(state.grant.id))).resolves.toBe(true)
  expect(send.mock.calls.map(([url]) => path(url).split('/').at(-1))).toEqual(['state', 'reject'])
  expect(JSON.parse(send.mock.calls[1]![1]!.body as string)).toEqual({ generation: 1, sourceUid: collection.uid, reason: 'unsupported' })

  send.mockClear()
  rows = [collection.item, ...tombstones(capacity - 2)]
  await expect(processWork(context, await context.control.state(state.grant.id))).resolves.toBe(true)
  expect(send.mock.calls.map(([url]) => path(url).split('/').at(-1))).toEqual(['state', 'commit'])
})

describe('owner approvals', () => {
  const endpoints = (send: ReturnType<typeof vi.fn<typeof fetch>>) => send.mock.calls.map(([url]) => path(url).split('/').at(-1))

  it('creates the approvals collection on first use and round trips a canonical record', async () => {
    const notes = await native.addSource(COLLECTION_TYPE_NOTES, 'Notes', 'notes-token')
    const { grant } = kindsState([['events', native], ['notes', notes]])
    grant.accessLevel = 'read_only'
    expect(native.approvals.collections).toHaveLength(0)
    await native.approve(grant)
    const [created] = native.approvals.collections
    expect(created!.getCollectionType()).toBe('silentsuite.sharing-approvals')
    expect(created!.getMeta()).toMatchObject({ name: 'Sharing approvals' })
    const [item] = (await native.account.getCollectionManager().getItemManager(created!).list()).data
    expect(item!.getMeta()).toMatchObject({ name: grant.id, mtime: expect.any(Number) })
    expect(await item!.getContent(1)).toBe(`{"v":1,"grantId":"${grant.id}","mode":"full","accessLevel":"read_only","sources":[`
      + `{"uid":"${native.collection.uid}","kind":"events"},{"uid":"${notes.collection.uid}","kind":"notes"}]}`)
    expect(approvalContent(grant)).toBe(await item!.getContent(1))
    const approvals = await loadApprovals(native.context)
    expect(approvals.get(grant.id)).toEqual([JSON.parse(approvalContent(grant))])
    expect(grantApprovalState(grant, approvals)).toBe('approved')
    // Writing the same approval again changes nothing; a second share reuses the collection.
    const batches = native.approvals.batches
    await native.approve(grant)
    expect(native.approvals.batches).toBe(batches)
    await native.approve({ ...grant, id: 'second-grant' })
    expect(native.approvals.collections).toHaveLength(1)
    expect([...(await loadApprovals(native.context)).keys()].sort()).toEqual([grant.id, 'second-grant'].sort())
  })

  it('ignores approvals in collections the account does not own or with a record for another grant', async () => {
    const { grant } = view(native.collection.uid, 'full')
    await native.approve(grant)
    const [owned] = native.approvals.collections
    Object.assign(owned!.encryptedCollection, { accessLevel: 2 })
    expect(grantApprovalState(grant, await loadApprovals(native.context))).toBe('needs_confirmation')
    Object.assign(owned!.encryptedCollection, { accessLevel: 1 })
    const items = native.account.getCollectionManager().getItemManager(owned!)
    const [item] = (await items.list()).data
    await item!.setContent(approvalContent({ ...grant, id: 'other-grant' }))
    await items.batch([item!])
    expect(grantApprovalState(grant, await loadApprovals(native.context))).toBe('needs_confirmation')
  })

  it('refuses a source the server added to an approved share without reading any source', async () => {
    const notes = await native.addSource(COLLECTION_TYPE_NOTES, 'Private notes', 'notes-token')
    const approved = kindsState([['events', native]])
    await native.approve(approved.grant)
    const forged = kindsState([['events', native], ['notes', notes]])
    const eventsRead = listSource(native, saved(await native.items.create({ mtime: 1 }, oldICS)))
    const notesRead = listSource(notes, saved(await notes.items.create({ name: 'Secret' }, 'secret body')))
    const send = vi.fn<typeof fetch>().mockImplementation(async (url) => Response.json(path(url).endsWith('/state') ? forged : { grant: forged.grant }))
    const context = publisherContext(send)
    expect(grantApprovalState(forged.grant, await loadApprovals(native.context))).toBe('mismatch')
    await refreshSnapshot(context, forged)
    expect(endpoints(send)).toEqual(['unavailable'])
    expect(JSON.parse(send.mock.calls[0]![1]!.body as string)).toEqual({
      generation: 1, sourceToken: 'synthetic-composite-token', reason: 'source_unavailable',
    })
    // Reported once per generation; the next generation is reported again.
    await refreshSnapshot(context, forged)
    expect(send).toHaveBeenCalledTimes(1)
    await refreshSnapshot(context, { ...forged, grant: { ...forged.grant, generation: 2 } })
    expect(endpoints(send)).toEqual(['unavailable', 'unavailable'])
    // Recipient work for the forged share is rejected without a read or a commit.
    const work = { ...offered('create', '---\ntitle: "Planted"\n---\nPlanted'), href: 'planted.md', sourceUid: notes.collection.uid, sourceKind: 'notes' as const }
    send.mockClear()
    send.mockImplementation(async () => Response.json({ rejected: true }))
    await expect(processWork(context, { ...forged, work: [work] })).resolves.toBe(true)
    expect(endpoints(send)).toEqual(['reject'])
    expect(JSON.parse(send.mock.calls[0]![1]!.body as string)).toEqual({ generation: 1, sourceUid: notes.collection.uid, reason: 'unavailable' })
    expect(eventsRead).not.toHaveBeenCalled()
    expect(notesRead).not.toHaveBeenCalled()
  })

  it('refuses a changed kind or mode and wider access than approved', async () => {
    const tasks = await native.addSource(COLLECTION_TYPE_TASKS, 'Tasks', 'tasks-token')
    const { grant } = kindsState([['events', native], ['tasks', tasks]])
    grant.accessLevel = 'read_only'
    await native.approve(grant)
    const approvals = await loadApprovals(native.context)
    const retyped = { ...grant, sources: grant.sources.map((source, index) => index === 1 ? { ...source, kind: 'notes' as const } : source) }
    expect(grantApprovalState(retyped, approvals)).toBe('mismatch')
    expect(grantApprovalState({ ...grant, mode: 'scheduler' }, approvals)).toBe('mismatch')
    expect(grantApprovalState({ ...grant, accessLevel: 'read_write' }, approvals)).toBe('mismatch')
    expect(grantApprovalState({ ...grant, sources: grant.sources.slice(0, 1) }, approvals)).toBe('approved')
    await native.approve({ ...grant, accessLevel: 'read_write' })
    const widened = await loadApprovals(native.context)
    expect(grantApprovalState({ ...grant, accessLevel: 'read_write' }, widened)).toBe('approved')
    expect(grantApprovalState(grant, widened)).toBe('approved')
  })

  it('binds the booking destination of a scheduling share to the approved calendar', async () => {
    const { collection: a, other: b } = native
    const scheduler = (first: NativeCollection, ...rest: NativeCollection[]) => {
      const state = view(first.uid, 'scheduler')
      state.grant.sources = [first, ...rest].map((c) => ({ uid: c.uid, token: c.stoken, kind: 'events' as const }))
      return state
    }
    await native.approve(scheduler(a, b).grant)
    const approvals = await loadApprovals(native.context)
    expect(grantApprovalState(scheduler(a, b).grant, approvals)).toBe('approved')
    // Dropping a busy calendar narrows the share; moving bookings to a busy-only calendar does not.
    expect(grantApprovalState(scheduler(a).grant, approvals)).toBe('approved')
    expect(grantApprovalState(scheduler(b, a).grant, approvals)).toBe('mismatch')
    expect(grantApprovalState(scheduler(b).grant, approvals)).toBe('mismatch')
    for (const swapped of [scheduler(b, a), scheduler(b)]) {
      const reads = [vi.spyOn(native.items, 'list'), vi.spyOn(native.otherItems, 'list')]
      const send = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ committed: true }))
      const work = { ...copy('create', oldICS), sourceUid: b.uid }
      await expect(processWork(publisherContext(send), { ...swapped, work: [work] })).resolves.toBe(true)
      expect(send).not.toHaveBeenCalled()
      for (const read of reads) expect(read).not.toHaveBeenCalled()
    }
  })

  it('does not publish or copy for a share created before approvals until the owner confirms it', async () => {
    const { collection, items } = native
    const state = { ...view(collection.uid, 'scheduler'), work: [copy('create', oldICS)] }
    const read = vi.spyOn(items, 'list').mockResolvedValue({ data: [collection.item], done: true, stoken: 'cursor' })
    const send = vi.fn<typeof fetch>().mockImplementation(async (url) => path(url).endsWith('/state')
      ? Response.json(legacyState(state)) : Response.json({ grant: legacyGrant(state.grant) }))
    const context = publisherContext(send)
    expect(grantApprovalState(state.grant, await loadApprovals(native.context))).toBe('needs_confirmation')
    await expect(processWork(context, state)).resolves.toBe(true)
    expect(send).not.toHaveBeenCalled()
    await refreshSnapshot(context, state)
    expect(endpoints(send)).toEqual(['unavailable'])
    expect(read).not.toHaveBeenCalled()
    await native.approve(state.grant)
    send.mockClear()
    await refreshSnapshot(context, state)
    expect(endpoints(send)).toEqual(['state', 'publish'])
  })

  it('reports the shares a publisher refused in its status until their approval covers them', async () => {
    vi.useFakeTimers()
    try {
      const { collection, items, account } = native
      vi.spyOn(items, 'list').mockResolvedValue({ data: [collection.item], done: true, stoken: 'cursor' })
      const state = view(collection.uid, 'full')
      state.grant.phase = 'stale'
      const send = vi.fn<typeof fetch>().mockImplementation(async (url) => {
        const endpoint = path(url)
        if (endpoint === '/capability') return Response.json({ enabled: true })
        if (endpoint === '/grants') return listFails ? new Response(null, { status: 503 }) : Response.json({ grants: [legacyGrant(state.grant)] })
        if (endpoint.endsWith('/state')) return Response.json(legacyState(state))
        return Response.json({ grant: legacyGrant(state.grant) })
      })
      const signal = new AbortController().signal
      const context: PublisherContext = { account, assertCurrent: release, projection, assertSourcesIdle: async () => undefined,
        control: createOwnerControl({ account, signal, assertCurrent: release }, send) }
      let listFails = false
      const statuses: PublisherStatus[] = []
      const poller = startPolling(context, signal, (status) => statuses.push(status))
      await vi.advanceTimersByTimeAsync(5_000)
      expect(Object.keys(statuses.at(-1)!.refused ?? {})).toEqual(['owner-grant'])
      // A failed list keeps the last grants, and with them the refusals already known.
      listFails = true
      await vi.advanceTimersByTimeAsync(3_000)
      expect(statuses.at(-1)).toMatchObject({ availability: 'unavailable', grants: [expect.objectContaining({ id: 'owner-grant' })] })
      expect(Object.keys(statuses.at(-1)!.refused ?? {})).toEqual(['owner-grant'])
      listFails = false
      await native.approve(state.grant)
      poller.wake()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(statuses.at(-1)!.refused).toEqual({})
      poller.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports an unapproved generation at most once even when that report fails', async () => {
    const state = kindsState([['events', native]])
    const send = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 503 }))
    const context = publisherContext(send)
    await expect(refreshSnapshot(context, state)).rejects.toThrow()
    await refreshSnapshot(context, state)
    expect(endpoints(send)).toEqual(['unavailable'])
    await expect(refreshSnapshot(context, { ...state, grant: { ...state.grant, generation: 2 } })).rejects.toThrow()
    expect(endpoints(send)).toEqual(['unavailable', 'unavailable'])
    // A stale state that returns to an earlier generation is not reported again.
    await refreshSnapshot(context, state)
    expect(endpoints(send)).toEqual(['unavailable', 'unavailable'])
  })

  it('deletes the approval of a revoked share', async () => {
    const { grant } = view(native.collection.uid, 'full')
    await native.approve(grant)
    await native.approve({ ...grant, id: 'kept-grant' })
    await deleteGrantApproval(grant.id, native.context)
    const approvals = await loadApprovals(native.context)
    expect(grantApprovalState(grant, approvals)).toBe('needs_confirmation')
    expect(grantApprovalState({ ...grant, id: 'kept-grant' }, approvals)).toBe('approved')
  })
})
