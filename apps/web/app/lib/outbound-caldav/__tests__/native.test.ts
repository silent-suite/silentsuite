// @vitest-environment node
import { createRequire } from 'node:module'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { COLLECTION_TYPE_CALENDAR } from '@silentsuite/core'
import { calendarUID, readSource, type SourceItem } from '../calendar'
import { createOwnerControl, type GrantState, type Intent } from '../control'
import { startPolling } from '../poll'
import { processWork, reconcileCopies, refreshSnapshot, type PublisherContext } from '../publisher'
import { makeSnapshot, prepareIntent, type Projection } from '../transactions'
import { serializeNativeItem, type NativeAccount, type NativeItem } from '../wire'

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
  return { kind, id: 'synthetic-intent', href: 'recipient-booking.ics', ics, nativeUid: existing?.uid ?? null,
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
  const collection = await collections.create(COLLECTION_TYPE_CALENDAR, { name: 'Synthetic calendar' }, '')
  Object.assign(collection.encryptedCollection, { stoken: sourceToken, accessLevel: 1 })
  collection.item.encryptedItem.__markSaved()
  const items = collections.getItemManager(collection)
  const other = await collections.create(COLLECTION_TYPE_CALENDAR, { name: 'Synthetic busy calendar' }, '')
  Object.assign(other.encryptedCollection, { stoken: 'synthetic-other-token', accessLevel: 1 })
  other.item.encryptedItem.__markSaved()
  const otherItems = collections.getItemManager(other)
  vi.spyOn(account, 'getCollectionManager').mockReturnValue(collections)
  vi.spyOn(collections, 'fetch').mockImplementation(async (uid: string) => uid === other.uid ? other : collection)
  vi.spyOn(collections, 'getItemManager').mockImplementation((c: { uid: string }) => c.uid === other.uid ? otherItems : items)
  return { account, collection, items, other, otherItems }
}

function saved(item: NativeItem) {
  item.encryptedItem.__markSaved()
  return item
}

function row(item: NativeItem, ics: string): SourceItem {
  return { item, uid: item.uid, etag: item.etag, ics }
}

function view(sourceUid: string, mode: 'full' | 'scheduler', work: Intent[] = []): GrantState {
  return {
    grant: { id: 'owner-grant', sourceUid, sourceToken, label: 'Synthetic recipient', zone: 'UTC', generation: 1,
      mode, phase: 'fresh', lastPublishedAt: '2026-12-01T09:59:59Z', coverageStart: '2026-11-01T00:00:00Z', coverageEnd: '2027-05-30T00:00:00Z',
      sources: [{ uid: sourceUid, token: sourceToken }], pendingCopies: 0 },
    full: [], busy: [], work,
  }
}

const projection: Projection = { projectBusy: () => ({ available: true, busy: [] }) }

let native: Awaited<ReturnType<typeof syntheticSDK>>
beforeEach(async () => { native = await syntheticSDK() })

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
    state.full = [{ nativeUid: fresh.uid, nativeEtag: fresh.etag, href: create.href }]
    const source = [row(fresh, oldICS)]
    const replace = offered('replace', newICS, fresh)
    const updated = await prepareIntent(state, replace, source, items, release)
    expect(updated.getMeta()).toMatchObject({ preserved: 'metadata canary' })
    expect(serializeNativeItem(updated).etag).toBe(fresh.etag)
    expect(await fresh.getContent(1)).toBe(oldICS)
    await expect(prepareIntent(state, { ...replace, ics: event('different-uid', 'Mismatch') }, source, items, release)).rejects.toMatchObject({ reason: 'conflict' })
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
  expect(await readSource(items, collection, release)).toMatchObject([{ uid: item.uid, ics }])
  expect(list.mock.calls[1]![0]).toMatchObject({ stoken: 'item-page-token', withCollection: true })
  list.mockResolvedValue({ data: [item], done: true, stoken: 'last-item-page-token' })
  await expect(readSource(items, collection, release)).rejects.toThrow('did not finish')
  expect(calendarUID(ics.replace('END:VCALENDAR', 'BEGIN:VTODO\r\nEND:VTODO\r\nEND:VCALENDAR'))).toBeNull()
  const state = view(collection.uid, 'full')
  state.full = [{ href: 'stable.ics', nativeUid: item.uid, nativeEtag: 'old-revision' }]
  expect(makeSnapshot(state, [[row(item, ics)]], projection, now())).toEqual({ full: [{ href: 'stable.ics', nativeUid: item.uid, nativeEtag: item.etag, ics }] })
})

it('sends one same-origin encrypted commit and cancels dispatch when the owner boundary closes during preparation', async () => {
  const { account, collection, items } = native
  const state = view(collection.uid, 'full', [offered('create', oldICS)])
  const list = vi.spyOn(items, 'list').mockResolvedValue({ data: [collection.item], done: true, stoken: 'independent-cursor' })
  const controller = new AbortController()
  const assertCurrent = () => controller.signal.throwIfAborted()
  const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ committed: true }))
  const context: PublisherContext = { account, assertCurrent, projection, now, assertSourcesIdle: async () => undefined,
    control: createOwnerControl({ account, signal: controller.signal, assertCurrent }, send) }
  await expect(processWork(context, state)).resolves.toBe(true)
  expect(send).toHaveBeenCalledTimes(1)
  const [url, init] = send.mock.calls[0]!
  expect(url).toBe(`${origin}api/v1/outbound-caldav/grants/owner-grant/work/synthetic-intent/commit`)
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
  const list = vi.spyOn(items, 'list').mockResolvedValue({ data: [collection.item, item], done: true, stoken: 'independent-cursor' })
  const send = vi.fn<typeof fetch>().mockImplementation(async (url) => Response.json(String(url).endsWith('/state') ? state : { grant: state.grant }))
  const context: PublisherContext = { account, assertCurrent: release, projection, now, assertSourcesIdle: async () => undefined,
    control: createOwnerControl({ account, signal: new AbortController().signal, assertCurrent: release }, send) }
  await refreshSnapshot(context, state)
  const published = send.mock.calls.find(([url]) => String(url).endsWith('/publish'))?.[1]?.body as string
  expect(JSON.parse(published)).toEqual({ generation: 1, sourceToken, coverageStart: '2026-11-30T00:00:00.000Z', coverageEnd: '2027-12-01T00:00:00.000Z', busy: [] })
  expect(published).not.toMatch(/private-uid|private metadata canary|independent-cursor/)
  send.mockClear()
  list.mockResolvedValue({ data: [item], done: false, stoken: 'repeated-cursor' })
  await refreshSnapshot(context, state)
  expect(send.mock.calls.map(([url]) => String(url).split('/').at(-1))).toEqual(['state', 'unavailable'])
  expect(JSON.parse(send.mock.calls[1]![1]?.body as string)).toEqual({ generation: 1, sourceToken })
})

it('leaves a late-arriving write for the interactive worker and does not commit after expiry', async () => {
  const { collection, items, account } = native
  const pending = offered('create', oldICS)
  const state = view(collection.uid, 'full')
  vi.spyOn(items, 'list').mockResolvedValue({ data: [collection.item], done: true, stoken: 'item-cursor' })
  const send = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ ...state, work: [pending] }))
  let time = now()
  let advanceOnNextCheck = false
  const context: PublisherContext = { account, projection, assertCurrent: release, now: () => time,
    assertSourcesIdle: async () => { if (advanceOnNextCheck) time = Date.parse(expiresAt) },
    control: createOwnerControl({ account, signal: new AbortController().signal, assertCurrent: release }, send) }
  await refreshSnapshot(context, state)
  expect(send.mock.calls.map(([url]) => String(url).split('/').at(-1))).toEqual(['state'])
  advanceOnNextCheck = true
  await expect(processWork(context, { ...state, work: [pending] })).resolves.toBe(true)
  expect(send).toHaveBeenCalledTimes(1)
})

function twoCalendars(state: GrantState, otherUid: string, otherToken: string | null = 'synthetic-other-token') {
  state.grant = { ...state.grant, sourceToken: 'synthetic-composite-token',
    sources: [{ uid: state.grant.sourceUid, token: sourceToken }, { uid: otherUid, token: otherToken }] }
  return state
}

it('projects every ticked calendar separately and invalidates the share when one calendar moved on', async () => {
  const { collection, items, other, otherItems, account } = native
  const mine = saved(await items.create({ mtime: 1 }, event('same-uid', 'Destination')))
  const theirs = saved(await otherItems.create({ mtime: 1 }, event('same-uid', 'Busy only')))
  vi.spyOn(items, 'list').mockResolvedValue({ data: [collection.item, mine], done: true, stoken: 'cursor-a' })
  vi.spyOn(otherItems, 'list').mockResolvedValue({ data: [other.item, theirs], done: true, stoken: 'cursor-b' })
  const state = twoCalendars(view(collection.uid, 'scheduler'), other.uid)
  const projectBusy = vi.fn<Projection['projectBusy']>().mockReturnValue({ available: true, busy: [] })
  const idle = vi.fn(async () => undefined)
  const send = vi.fn<typeof fetch>().mockImplementation(async (url) => Response.json(String(url).endsWith('/state') ? state : { grant: state.grant }))
  const context: PublisherContext = { account, assertCurrent: release, projection: { projectBusy }, now, assertSourcesIdle: idle,
    control: createOwnerControl({ account, signal: new AbortController().signal, assertCurrent: release }, send) }
  await refreshSnapshot(context, state)
  expect(projectBusy.mock.calls[0]![0].map((rows) => rows.map(({ uid }) => uid))).toEqual([[mine.uid], [theirs.uid]])
  expect(idle).toHaveBeenCalledWith([collection.uid, other.uid])
  expect(JSON.parse(send.mock.calls.find(([url]) => String(url).endsWith('/publish'))![1]!.body as string))
    .toMatchObject({ sourceToken: 'synthetic-composite-token', busy: [] })
  send.mockClear()
  Object.assign(other.encryptedCollection, { stoken: 'written-since-publication' })
  await refreshSnapshot(context, state)
  expect(send.mock.calls.map(([url]) => String(url).split('/').at(-1))).toEqual(['state', 'unavailable'])
})

it('copies durable scheduler work, retries transient reads without rejecting, and reports what stays pending', async () => {
  const { collection, items, other, account } = native
  vi.spyOn(items, 'list').mockResolvedValue({ data: [collection.item], done: true, stoken: 'cursor' })
  const work = copy('create', oldICS)
  const state = { ...twoCalendars(view(collection.uid, 'scheduler'), other.uid), work: [work] }
  state.grant.pendingCopies = 1
  const send = vi.fn<typeof fetch>().mockImplementation(async (url) => String(url).endsWith('/state')
    ? Response.json(state) : Response.json({ committed: true }))
  const context = { account, assertCurrent: release, now: () => Date.parse('2027-06-01T00:00:00Z'), assertSourcesIdle: async () => undefined,
    control: createOwnerControl({ account, signal: new AbortController().signal, assertCurrent: release }, send) }
  await expect(processWork(context, state)).resolves.toBe(true)
  const [url, init] = send.mock.calls[0]!
  expect(String(url)).toMatch(/\/work\/copy-1\/commit$/)
  expect(JSON.parse(init!.body as string)).toMatchObject({ generation: 1, sourceToken: 'synthetic-composite-token', item: { etag: null } })
  expect(init!.body).not.toContain('Synthetic original')
  send.mockClear()
  // The destination moved on since the state read: no rejection, which would detach the booking.
  Object.assign(collection.encryptedCollection, { stoken: 'concurrent-write' })
  await expect(processWork(context, state)).resolves.toBe(true)
  expect(send).not.toHaveBeenCalled()
  // The same pending item is attempted once per reconcile run.
  await expect(reconcileCopies(context, state.grant.id)).resolves.toBe(1)
  expect(send.mock.calls.map(([u]) => String(u).split('/').at(-1))).toEqual(['state', 'state'])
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
    const full = view('other-source', 'full').grant
    const send = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const path = String(url).split('/outbound-caldav')[1]!
      if (path === '/grants') return Response.json({ grants: [state.grant, { ...full, id: 'full-grant' }] })
      if (path.endsWith('/state')) return Response.json(state)
      state.grant = { ...state.grant, phase: 'fresh' }
      return Response.json({ grant: state.grant })
    })
    const signal = new AbortController().signal
    const context: PublisherContext = { account, assertCurrent: release, projection, assertSourcesIdle: async () => undefined,
      control: createOwnerControl({ account, signal, assertCurrent: release }, send) }
    const poller = startPolling(context, signal, () => undefined, true)
    await vi.advanceTimersByTimeAsync(5_000)
    const paths = () => send.mock.calls.map(([url]) => String(url).split('/outbound-caldav')[1])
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
