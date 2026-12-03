import 'fake-indexeddb/auto'
import { webcrypto } from 'node:crypto'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { EventDialog } from '@/app/(app)/calendar/components/EventDialog'
import CalendarWorkspace from '@/app/(app)/calendar/calendar-workspace'
import { usePreferencesSyncStore } from '../use-preferences-sync-store'
import { useCalendarListStore } from '../use-calendar-list-store'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { EXTERNAL_CALDAV_TYPE, readReplicaRecord, type ReplicaEvent } from '@silentsuite/core'
import { encodeReplicaFrame } from '../../../../../packages/core/src/etebase/external-caldav-client'
import { bumpAccountEpoch } from '@/app/lib/account-epoch'
import { ensureEncryptedEnvelope, openQueuePayload } from '@/app/lib/data-cache'
import { clearAll, getAll, enqueue } from '@/app/lib/offline-queue'
import { useEtebaseStore } from '../use-etebase-store'
import { useAuthStore } from '../use-auth-store'
import { useCalendarStore } from '../use-calendar-store'
import { useSyncStore } from '../use-sync-store'
import { useConnectedCalendars, resetConnectedCalendars, refreshConnectedCalendars, resolveConnectedConflict } from '../connected-calendars'
import { EtebaseRequest, ReferenceServer, makeSavedNote, respond, queueGuard, FINGERPRINT } from './web744-sdk-fixture'

// Schedule-X needs browser layout. The workspace, search, dialog and stores run normally.
vi.mock('@/app/(app)/calendar/components/CalendarGrid', () => ({ CalendarGrid: () => null }))
vi.mock('@/app/components/MobileCollectionSheet', () => ({ MobileCollectionSheet: () => null }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/calendar/' }))

const fixtures = resolve(__dirname, '../../../../../tests/fixtures/external-caldav')
const vectors = JSON.parse(readFileSync(resolve(fixtures, 'wire-v1.json'), 'utf8'))
const controlVector = vectors.records.find((r: { name: string }) => r.name === 'control')
const eventMeta: ReplicaEvent['meta'] = vectors.records.find((r: { name: string }) => r.name === 'event').meta
const read = () => useConnectedCalendars.getState()
const native = () => useCalendarStore.getState()
const request = EtebaseRequest.default
const previousOnline = Object.getOwnPropertyDescriptor(navigator, 'onLine')
const setOnline = (value: boolean) => Object.defineProperty(navigator, 'onLine', { configurable: true, value })
let server: ReferenceServer
let invited: boolean

beforeEach(async () => {
  // Match the Node SDK's byte-array realm inside jsdom (libsodium checks instanceof).
  vi.stubGlobal('Uint8Array', Object.getPrototypeOf(Buffer))
  vi.stubGlobal('crypto', webcrypto)
  bumpAccountEpoch()
  resetConnectedCalendars()
  await clearAll()
  setOnline(false)
  expect(await ensureEncryptedEnvelope()).toBe(true)
  invited = false
  server = new ReferenceServer(1)
  EtebaseRequest.default = async (url: string, options: unknown) => {
    const path = new URL(url).pathname.replace(/\/$/, '')
    if (path.endsWith('/member')) return respond(200, { data: [{ username: 'web744', accessLevel: 1 }], done: true })
    if (path.endsWith('/invitation/outgoing')) return respond(200, { data: invited ? [{ collection: read().calendars[0]?.id.slice(7) }] : [], done: true })
    return server.handle(url, options)
  }
  useAuthStore.setState({ canWrite: () => true })
})
afterEach(() => {
  vi.unstubAllGlobals()
  EtebaseRequest.default = request
  if (previousOnline) Object.defineProperty(navigator, 'onLine', previousOnline)
  else Reflect.deleteProperty(navigator, 'onLine')
})

async function discover(file = 'editable-event.ics') {
  const { account } = await makeSavedNote('Synthetic', '')
  const cm = account.getCollectionManager()
  const collection = await cm.create(EXTERNAL_CALDAV_TYPE, { name: 'Work fixture' }, '')
  const im = cm.getItemManager(collection)
  const control = await im.create({}, encodeReplicaFrame(controlVector.meta, Buffer.from(controlVector.body.text)))
  const header = { ...vectors.collection.decoded, controlUid: control.uid }
  await collection.setContent(JSON.stringify(header))
  const raw = readFileSync(resolve(fixtures, file))
  const event = await im.create({}, encodeReplicaFrame(eventMeta, raw))
  server.seed(collection, [control, event])
  useEtebaseStore.setState({ account, accountFingerprint: FINGERPRINT, syncEngine: null })
  await refreshConnectedCalendars()
  expect(read().calendars.map(c => c.name)).toEqual(['Work fixture'])
  expect(read().events).toHaveLength(1)
  return { account, cm, im, collection, header, control, event, raw, opened: read().events[0]! }
}

it('discovers only live events, queues an encrypted title edit and retries the same SDK operation after a lost acknowledgement', async () => {
  const { opened, header, im, raw, event, cm } = await discover()
  expect((await cm.list('etebase.vevent')).data).toEqual([])
  server.offline = true
  await native().updateEvent(opened.id, { title: 'Review private draft' }, opened)
  expect(read().events[0]?.title).toBe('Review private draft')
  expect(read().proposals[0]?.local).toBe(true)
  const [entry] = await getAll(queueGuard())
  expect(entry?.sealed?.ct.length).toBeGreaterThan(0)
  expect(JSON.stringify(entry)).not.toContain('private draft')
  expect(entry).not.toHaveProperty('content')
  const aad = (fingerprint: string) => JSON.stringify(['https://etebase.invalid/', fingerprint, 'external-caldav-v1', entry!.collectionUid, entry!.itemUid])
  const sealed = await openQueuePayload(entry!.sealed, aad(FINGERPRINT))
  expect(sealed.kind).toBe('opened')
  expect((await openQueuePayload(entry!.sealed, aad('another-owner'))).kind).toBe('unreadable')
  if (sealed.kind !== 'opened') throw new Error('Missing fixture draft')
  const sdkBytes = Uint8Array.from(JSON.parse(sealed.plaintext).op)
  expect(Buffer.from(sdkBytes).includes(Buffer.from('Review private draft'))).toBe(false)
  const prepared = im.cacheLoad(sdkBytes)
  expect(prepared.uid).toBe(entry!.tempId)
  expect((await readReplicaRecord(header, prepared))?.body).toMatchObject({ changes: [{ after: 'Review private draft' }] })

  server.offline = false
  resetConnectedCalendars() // Restart with only the IndexedDB record and encrypted server objects.
  await refreshConnectedCalendars()
  expect(read().events[0]?.title).toBe('Review private draft')
  await useEtebaseStore.getState().replayQueuedMutation(entry!, queueGuard())
  // Simulate interruption between remote commit and removal of the local queue row.
  expect(await useSyncStore.getState().replayOfflineQueue()).toBe(1)
  expect(await getAll(queueGuard())).toEqual([])
  expect(server.transactions).toHaveLength(1)
  expect(server.transactions[0]?.items.map(item => item.uid)).toEqual([entry?.tempId])
  const chunks = server.transactions[0]!.items[0].content.chunks.map(([, ciphertext]: [unknown, Uint8Array]) => Buffer.from(ciphertext))
  expect(chunks.length).toBeGreaterThan(0)
  expect(Buffer.concat(chunks).includes(Buffer.from('Review private draft'))).toBe(false)
  const stored = await readReplicaRecord(header, await im.fetch(entry!.tempId))
  expect(stored?.body).toMatchObject({ action: 'update', state: 'queued', baseProviderVersion: opened.revision,
    changes: [{ field: 'SUMMARY', before: opened.title, after: 'Review private draft' }] })
  expect(Buffer.from((await readReplicaRecord(header, await im.fetch(event.uid)) as ReplicaEvent).body)).toEqual(raw)
  await refreshConnectedCalendars()
  expect(read().proposals[0]?.local).toBe(false)
})

it('creates an atomic pending event and intent, then submits a whole-event delete without deleting the confirmed event', async () => {
  const { opened, collection, im, header, event } = await discover()
  const created = await native().createEvent({ title: 'Created offline', calendarId: 'caldav:' + collection.uid,
    startDate: opened.startDate, endDate: opened.endDate })
  expect(read().events.find(e => e.id === created.id)?.title).toBe('Created offline')
  await native().deleteEvent(opened.id, opened)
  expect(await useSyncStore.getState().replayOfflineQueue()).toBe(2)
  const records = await Promise.all((await im.list()).data.map((item: any) => readReplicaRecord(header, item)))
  expect(records.filter(r => r?.kind === 'operation').map(r => r!.body)).toEqual(expect.arrayContaining([
    expect.objectContaining({ action: 'create', state: 'queued' }), expect.objectContaining({ action: 'delete', state: 'queued' }),
  ]))
  expect(server.transactions.map(t => t.items.length).sort()).toEqual([1, 2])
  expect(records.find(r => r?.uid === event.uid)?.meta).toMatchObject({ visibility: 'live' })
  expect(records.find(r => r?.uid === created.id.split(':').at(-1))?.meta).toMatchObject({ visibility: 'pending' })
})

it('preserves both edits on a changed provider version and only reapplies the reviewed edit to that version', async () => {
  const { opened, im, event, raw, header } = await discover()
  await native().updateEvent(opened.id, { title: 'Mine' }, opened)
  const newer = { ...eventMeta, providerVersion: crypto.randomUUID() }
  const peer = await im.fetch(event.uid)
  await peer.setContent(encodeReplicaFrame(newer, Buffer.from(raw.toString().replace(opened.title, 'Provider'))))
  await im.transaction([peer])
  expect(await useSyncStore.getState().replayOfflineQueue()).toBe(1)
  await refreshConnectedCalendars()
  const conflict = read().proposals[0]!
  expect(conflict.body.state).toBe('conflict')
  expect(read().events[0]?.title).toBe('Provider')
  expect(conflict.reviewed?.changes[0]).toMatchObject({ before: 'Provider', after: 'Mine' })
  await resolveConnectedConflict(conflict, true)
  expect((await readReplicaRecord(header, await im.fetch(conflict.uid)))?.body).toMatchObject({ state: 'discarded' })
  expect(read().proposals[0]?.body).toMatchObject({ baseProviderVersion: newer.providerVersion, state: 'queued' })
})

it('keeps meeting participants and status visible and refuses writes, moves and copies', async () => {
  const { opened } = await discover('scheduling-event.ics')
  expect(opened.linked).toMatchObject({ scheduled: true, update: false, delete: false })
  expect(opened.linked.participants.join(' ')).toContain('NEEDS-ACTION')
  const view = renderWithIntl(<EventDialog mode="edit" event={opened} onClose={() => undefined} />)
  expect(screen.getByRole('textbox', { name: 'Event title' })).toHaveAttribute('readonly')
  expect(screen.getByRole('button', { name: 'Done' })).toBeDisabled()
  expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull()
  expect(screen.getByText(/Robin Guest.*NEEDS-ACTION/)).toBeInTheDocument()
  view.unmount()
  await expect(native().updateEvent(opened.id, { title: 'Change' }, opened)).rejects.toThrow()
  await expect(native().deleteEvent(opened.id, opened)).rejects.toThrow()
  await expect(native().createEvent({ ...opened, calendarId: 'personal' })).rejects.toThrow()
  await expect(native().importEvents([{ ...opened, calendarId: 'personal' }])).rejects.toThrow()
  await expect(enqueue({ collectionType: 'calendar', type: 'move', itemUid: opened.id }, queueGuard())).rejects.toThrow()
  expect(await getAll(queueGuard())).toEqual([])
  expect(server.transactions).toEqual([])
})

it('sends an occurrence title edit using its original TZID recurrence identifier', async () => {
  const { opened } = await discover('recurring-event.ics')
  expect(opened.overrides).toHaveLength(1)
  const slot = new Date('2026-03-29T07:00:00Z')
  await expect(native().updateRecurringEvent(opened.id, { title: 'X' }, 'this_and_future', slot, opened)).rejects.toThrow()
  await native().updateRecurringEvent(opened.id, { title: 'Changed occurrence' }, 'this', slot, opened)
  expect(read().events[0]?.overrides?.[0]).toContain('SUMMARY:Changed occurrence')
  expect(await useSyncStore.getState().replayOfflineQueue()).toBe(1)
  await refreshConnectedCalendars()
  expect(read().proposals[0]?.body).toMatchObject({ componentKey: { recurrenceId: { form: 'tzid', tzid: 'Europe/Vienna', value: '20260329T090000' } },
    changes: [{ field: 'SUMMARY', before: 'Weekly workshop moved', after: 'Changed occurrence' }] })
})

it('rechecks resource permission at replay, and revokes discovery when a private replica has an outgoing invitation', async () => {
  const { opened, raw, im, event } = await discover()
  await native().deleteEvent(opened.id, opened)
  const restricted = await im.fetch(event.uid)
  await restricted.setContent(encodeReplicaFrame({ ...eventMeta, capabilities: { ...eventMeta.capabilities, delete: false } }, raw))
  await im.transaction([restricted])
  expect(await useSyncStore.getState().replayOfflineQueue()).toBe(1)
  await refreshConnectedCalendars()
  expect(read().proposals[0]?.body.state).toBe('denied')
  await resolveConnectedConflict(read().proposals[0]!, false)
  expect(read().proposals).toEqual([])
  invited = true
  await refreshConnectedCalendars()
  expect(read().events).toEqual([])
  expect(read().unavailable).toBe(true)
})

it('cancels a replay during an account switch and refuses the previous account’s draft and editor', async () => {
  const { opened, account } = await discover()
  await native().updateEvent(opened.id, { title: 'Account A' }, opened)
  const [entry] = await getAll(queueGuard())
  const hold = server.holdNext()
  const replay = useEtebaseStore.getState().replayQueuedMutation(entry!, queueGuard())
  await hold.arrived
  useEtebaseStore.getState().destroy()
  useEtebaseStore.setState({ account, accountFingerprint: 'another-owner' })
  hold.release(false)
  await expect(replay).rejects.toThrow()
  const other = { ...queueGuard(), accountFingerprint: 'another-owner' }
  await expect(useEtebaseStore.getState().replayQueuedMutation(entry!, other)).rejects.toThrow()
  expect(await getAll(other)).toEqual([])
  expect(read().events).toEqual([])
  await expect(native().deleteEvent(opened.id, opened)).rejects.toThrow()
  expect(server.transactions).toEqual([])
})

it('edits a connected event through calendar search and keeps its chosen calendar through encrypted replay', async () => {
  const { im, header, event, opened } = await discover()
  usePreferencesSyncStore.setState({ status: 'ready' })
  useCalendarListStore.setState({ calendars: [{ id: 'personal', accessLevel: 1, color: '#334455', name: 'Personal', visible: true }], defaultCalendarId: 'personal' })
  useCalendarStore.setState({ events: [], selectedEventId: null, searchQuery: '' })
  const rendered = renderWithIntl(<CalendarWorkspace />)
  fireEvent.change(screen.getAllByRole('textbox', { name: 'Search events' })[0]!, { target: { value: 'workshop' } })
  fireEvent.click(screen.getAllByRole('button', { name: /Review the workshop agenda/ })[0]!)
  const dialog = within(screen.getByRole('dialog', { name: 'Edit event' }))
  expect(dialog.queryByRole('button', { name: 'Personal' })).toBeNull()
  fireEvent.change(dialog.getByRole('textbox', { name: 'Event title' }), { target: { value: 'Edited in the calendar' } })
  fireEvent.click(dialog.getByRole('button', { name: 'Done' }))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit event' })).toBeNull())
  expect(screen.getByText(/Saved on this device/)).toBeInTheDocument()
  await act(async () => {
    expect(await useSyncStore.getState().replayOfflineQueue()).toBe(1)
    await refreshConnectedCalendars()
  })
  expect(screen.getByText(/Waiting for provider/)).toBeInTheDocument()
  const proposal = read().proposals[0]!
  expect((await readReplicaRecord(header, await im.fetch(proposal.uid)))?.body).toMatchObject({
    eventUid: event.uid, changes: [{ field: 'SUMMARY', before: opened.title, after: 'Edited in the calendar' }],
  })
  fireEvent.click(screen.getAllByRole('button', { name: 'New event' })[0]!)
  const create = within(screen.getByRole('dialog', { name: 'New event' }))
  fireEvent.click(create.getByRole('button', { name: 'Work fixture' }))
  fireEvent.change(create.getByRole('textbox', { name: 'Event title' }), { target: { value: 'New work event' } })
  fireEvent.click(create.getByRole('button', { name: 'Done' }))
  await waitFor(() => expect(read().events.some(e => e.title === 'New work event')).toBe(true))
  expect(native().events).toEqual([])
  rendered.unmount()
})

it('retains a stale editor’s original base and reopens the conflict if the provider changes during review', async () => {
  const { opened, im, event, raw } = await discover()
  const providerEdit = async (title: string) => {
    const current = await im.fetch(event.uid)
    await current.setContent(encodeReplicaFrame({ ...eventMeta, providerVersion: crypto.randomUUID() },
      Buffer.from(raw.toString().replace(opened.title, title))))
    await im.transaction([current])
  }
  await providerEdit('Peer changed this before save')
  await refreshConnectedCalendars()
  await native().updateEvent(opened.id, { title: 'My draft' }, opened)
  expect(await useSyncStore.getState().replayOfflineQueue()).toBe(1)
  await refreshConnectedCalendars()
  const proposal = read().proposals[0]!
  expect(proposal.body).toMatchObject({ state: 'conflict', baseProviderVersion: opened.revision })
  await providerEdit('Another peer change')
  const writes = server.transactions.length
  await expect(resolveConnectedConflict(proposal, true)).rejects.toThrow('Review the new provider version')
  expect(server.transactions).toHaveLength(writes)
  await refreshConnectedCalendars()
  expect(read().events[0]?.title).toBe('Another peer change')
  expect(read().proposals[0]?.body.state).toBe('conflict')
})

it('keeps an unavailable connected destination selected without silently saving to a native calendar', async () => {
  await discover()
  useCalendarListStore.setState({ calendars: [{ id: 'personal', accessLevel: 1, color: '#334455', name: 'Personal', visible: true }], defaultCalendarId: 'personal' })
  renderWithIntl(<EventDialog mode="create" onClose={() => undefined} />)
  const dialog = within(screen.getByRole('dialog', { name: 'New event' }))
  fireEvent.click(dialog.getByRole('button', { name: 'Work fixture' }))
  fireEvent.change(dialog.getByRole('textbox', { name: 'Event title' }), { target: { value: 'Keep my destination' } })
  expect(dialog.getByRole('button', { name: 'Done' })).toBeEnabled()
  invited = true
  await act(refreshConnectedCalendars)
  expect(dialog.getByRole('button', { name: 'Done' })).toBeDisabled()
  expect(dialog.getByRole('textbox', { name: 'Event title' })).toHaveValue('Keep my destination')
  expect(await getAll(queueGuard())).toEqual([])
})

it('retains the encrypted draft when the collection changes after replay has checked access', async () => {
  const { opened, collection, im, header } = await discover()
  await native().updateEvent(opened.id, { title: 'Prepared change' }, opened)
  const [entry] = await getAll(queueGuard())
  const hold = server.holdNext((_, path) => path.endsWith('item/transaction'))
  const replay = useSyncStore.getState().replayOfflineQueue()
  await hold.arrived
  // Advance the server's collection revision without touching the event or control dependencies.
  server.replaceCollection(collection)
  hold.release(false)
  expect(await replay).toBe(0)
  expect((await getAll(queueGuard()))[0]?.tempId).toBe(entry!.tempId)
  expect(await useSyncStore.getState().replayOfflineQueue()).toBe(1)
  expect((await readReplicaRecord(header, await im.fetch(entry!.tempId)))?.body).toMatchObject({ state: 'queued' })
})
