import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { ExternalSharingPublisher } from '@/app/lib/outbound-caldav/mount'
import { ExternalSharingLink, ExternalSharingSetting } from '@/app/lib/outbound-caldav/settings-entry'
import { useOutboundStatusStore } from '@/app/lib/outbound-caldav/session'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import ExternalSharingPage from './page'

const fixture = vi.hoisted(() => ({
  source: vi.fn(), canWrite: vi.fn(() => true), getContents: vi.fn(), reconcile: vi.fn(),
  account: { serverUrl: 'https://native.fixture.invalid/', authToken: 'synthetic-owner-auth', getCollectionManager: vi.fn() },
}))

// Approvals are encrypted collection items; the page reads them through this module, and create and
// revoke through the owner control keep them in step.
const approval = vi.hoisted(() => ({
  loaded: new Map(),
  load: vi.fn<(context: object) => Promise<Map<never, never>>>(),
  state: vi.fn<(grant: { id: string }, approvals: unknown) => 'approved' | 'needs_confirmation' | 'mismatch'>(),
  write: vi.fn<(grant: { id: string }, context: object) => Promise<void>>(),
  remove: vi.fn<(grantId: string, context: object) => Promise<void>>(),
  // The publisher's own check; unreadable unless a test says otherwise.
  approved: vi.fn<(context: object, grant: { id: string }) => Promise<boolean>>(),
}))
vi.mock('@/app/lib/outbound-caldav/approval', () => ({
  loadApprovals: approval.load, grantApprovalState: approval.state,
  writeGrantApproval: approval.write, deleteGrantApproval: approval.remove, isGrantApproved: approval.approved,
}))

vi.mock('@/app/stores/use-auth-store', async () => {
  const { create } = await import('zustand')
  return { useAuthStore: create(() => ({ isAuthenticated: true, user: { id: 'auth-user' }, canWrite: fixture.canWrite })) }
})
vi.mock('@/app/stores/use-etebase-store', async () => {
  const { create } = await import('zustand')
  return { useEtebaseStore: create(() => ({
    isInitialized: true, restoreBlocked: false, account: fixture.account, accountFingerprint: 'fingerprint-a',
    collections: { calendar: [{ uid: 'owned' }, { uid: 'shared' }, { uid: 'birthdays' }, { uid: 'replica' }] },
  })) }
})
vi.mock('@/app/stores/use-sync-store', async () => {
  const { create } = await import('zustand')
  return { useSyncStore: create(() => ({ isOnline: true })) }
})
// The fake native account does not start the SDK. Keep using the real source
// eligibility helpers without sending a WASM load through the owner API stub.
// Core's pinned fetch admits plain fake collections like these without pinning them, so its
// stand-in is the account's own fetch.
vi.mock('@silentsuite/core', async () => {
  const constants = await import('../../../../../../packages/core/src/etebase/constants')
  const { parseBirthdayMarker } = await import('../../../../../../packages/core/src/birthdays/birthday-calendar')
  return {
    ...constants, parseBirthdayMarker, CollectionKeyPinError: class extends Error {},
    getCollection: (account: typeof fixture.account, uid: string) => account.getCollectionManager().fetch(uid),
  }
})
vi.mock('@/app/lib/outbound-caldav/publisher', async (importOriginal) => ({
  ...await importOriginal<object>(), reconcileCopies: fixture.reconcile,
}))
vi.mock('@/app/lib/outbound-caldav/projection', () => ({
  projectBusy: () => ({ available: true, busy: [] }), parseBookingInterval: () => null,
}))

const grant = {
  id: 'share-1', label: 'Synthetic recipient', sourceUid: 'owned', sourceToken: 'source-token', mode: 'full', zone: 'UTC',
  generation: 1, phase: 'fresh', lastPublishedAt: '2026-12-01T10:00:00Z', coverageStart: null, coverageEnd: null,
}
const toggleName = 'External sharing'
const COLLECTION_TYPES: Record<string, string> = {
  task: 'etebase.vtodo', book: 'etebase.vcard', note: 'etebase.md.note', replica: 'silentsuite.replica',
}
const preference = 'silentsuite-external-calendar-sharing-v1:fingerprint-a'

function renderSettings() {
  return render(<><ExternalSharingPublisher /><ExternalSharingSetting /><ExternalSharingPage /></>)
}

beforeEach(() => {
  localStorage.clear()
  fixture.reconcile.mockReset()
  approval.state.mockReset().mockReturnValue('approved')
  approval.write.mockReset().mockResolvedValue(undefined)
  approval.remove.mockReset().mockResolvedValue(undefined)
  approval.load.mockReset().mockResolvedValue(approval.loaded)
  approval.approved.mockReset().mockRejectedValue(new Error('approvals unavailable'))
  useExperimentalStore.setState({ hydrated: true, notesAccounts: [] })
  useEtebaseStore.setState({ collections: { calendar: [{ uid: 'owned' }, { uid: 'shared' }, { uid: 'birthdays' }, { uid: 'replica' }] } } as never)
  vi.stubGlobal('isSecureContext', true)
  fixture.canWrite.mockReturnValue(true)
  useEtebaseStore.setState({ account: fixture.account, accountFingerprint: 'fingerprint-a', isInitialized: true })
  fixture.account.getCollectionManager.mockReturnValue({
    fetch: fixture.source,
    getItemManager: () => ({}),
  })
  fixture.source.mockImplementation(async (uid: string) => ({
    uid, accessLevel: 1, isDeleted: false, verify: () => true,
    getCollectionType: () => COLLECTION_TYPES[uid.split('-')[0]!] ?? 'etebase.vevent',
    getMeta: () => ({ name: uid === 'owned' ? 'Personal calendar' : uid }),
    item: { getContent: () => new TextEncoder().encode(uid === 'birthdays'
      ? '{"type":"silentsuite.birthdays","v":1,"state":"active"}' : '') },
  }))
})

afterEach(() => { vi.unstubAllGlobals() })

it('makes no automatic request while disabled in a read-only session, then lists and revokes an existing grant explicitly', async () => {
  // A session that can write keeps scheduling shares current without the opt-in; a read-only one stays quiet.
  fixture.canWrite.mockReturnValue(false)
  const send = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => init?.method === 'DELETE'
    ? new Response(null, { status: 204 }) : Response.json({ grants: [grant] }))
  vi.stubGlobal('fetch', send)
  renderSettings()
  const toggle = screen.getByRole('switch', { name: toggleName })
  expect(toggle).not.toBeChecked()
  expect(toggle).toHaveAccessibleDescription(expect.stringContaining(
    'Share calendars, task lists, address books or notebooks with an app or AI agent. Shared items are not end-to-end encrypted.',
  ))
  expect(screen.queryByRole('heading', { name: 'Create a share' })).not.toBeInTheDocument()
  expect(send).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  await screen.findByText('Synthetic recipient')
  expect(screen.getByText('Status at the last successful check.')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access for Synthetic recipient' }))
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access', exact: true }))
  await screen.findByText('No shares.')
  expect(send.mock.calls.map(([url, init]) => [String(url).split('/outbound-caldav')[1], init?.method])).toEqual([
    ['/grants?kinds=1', 'GET'], ['/grants/share-1?kinds=1', 'DELETE'],
  ])
  expect(approval.remove).toHaveBeenCalledWith('share-1', expect.objectContaining({ account: fixture.account }))
})

it('uses only verified owned calendars, requires consent, then discards credentials that arrive after toggle-off', async () => {
  let finishCreate!: (result: Response) => void
  const pending = new Promise<Response>((resolve) => { finishCreate = resolve })
  const send = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    if (init?.method === 'POST') return pending
    if (new URL(String(url)).pathname.endsWith('/capability')) return Response.json({ enabled: true, kinds: ['events', 'tasks', 'contacts', 'notes'] })
    if (new URL(String(url)).pathname.endsWith('/sources')) return Response.json({ sourceUids: ['owned', 'birthdays', 'replica'] })
    return Response.json({ grants: [] })
  })
  vi.stubGlobal('fetch', send)
  renderSettings()
  const toggle = screen.getByRole('switch', { name: toggleName })
  fireEvent.click(toggle)
  expect(localStorage.getItem(preference)).toBe('on')
  const personal = await screen.findByRole('checkbox', { name: 'Personal calendar' })
  expect(screen.queryByRole('checkbox', { name: 'shared' })).not.toBeInTheDocument()
  expect(screen.queryByRole('checkbox', { name: 'birthdays' })).not.toBeInTheDocument()
  expect(screen.queryByRole('checkbox', { name: 'replica' })).not.toBeInTheDocument()
  expect(send.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0)
  expect(screen.queryByRole('note')).not.toBeInTheDocument()
  fireEvent.click(personal)
  expect(screen.getByRole('note')).toHaveTextContent(
    'This calendar will no longer be end-to-end encrypted. SilentSuite keeps a readable copy on its servers so the other app can reach it. The recipient can see every event detail and can add, change or delete events. Revoking access stops future access, but copies the recipient already downloaded stay with them.',
  )
  const access = screen.getByLabelText('Access', { exact: true })
  fireEvent.change(access, { target: { value: 'scheduler' } })
  const schedulingWarning = screen.getByRole('note')
  expect(schedulingWarning).toHaveTextContent(
    'Your busy times will no longer be end-to-end encrypted. SilentSuite keeps the combined busy times from 1 calendar and the bookings people make in readable form on its servers. Busy times can reveal your schedule.',
  )
  const schedulingHint = screen.getByText('Use Busy to check availability and Bookings as the destination.')
  expect(schedulingWarning.nextElementSibling).toBe(schedulingHint)
  fireEvent.change(access, { target: { value: 'full' } })
  expect(screen.getByRole('checkbox', { name: 'Personal calendar' })).toBeChecked()
  fireEvent.change(screen.getByLabelText('Recipient label'), { target: { value: 'Synthetic recipient' } })
  fireEvent.change(screen.getByLabelText('Timezone for events without a timezone'), { target: { value: 'UTC' } })
  const submit = screen.getByRole('button', { name: 'Create share' })
  expect(submit).toBeDisabled()
  fireEvent.click(screen.getByRole('checkbox', { name: 'I confirm these collections, recipient and access.' }))
  fireEvent.click(submit)
  await waitFor(() => expect(send.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1))
  const write = send.mock.calls.find(([, init]) => init?.method === 'POST')![1]!
  expect(JSON.parse(write.body as string)).toEqual({
    mode: 'full', label: 'Synthetic recipient', zone: 'UTC', accessLevel: 'read_write', sources: [{ uid: 'owned', kind: 'events' }],
  })
  fireEvent.click(toggle)
  expect(write.signal?.aborted).toBe(true)
  await act(async () => finishCreate(Response.json({ grant, username: 'test-user', password: 'synthetic-share-secret', davUrl: 'https://dav.fixture.invalid/caldav/' })))
  expect(screen.queryByDisplayValue('synthetic-share-secret')).not.toBeInTheDocument()
  expect(screen.getByRole('switch', { name: toggleName })).not.toBeChecked()
  expect(screen.getByRole('button', { name: 'List shares' })).toBeVisible()
})

it('fences account switches while capability is in flight', async () => {
  localStorage.setItem(preference, 'on')
  let finish!: (result: Response) => void
  const pending = new Promise<Response>((resolve) => { finish = resolve })
  const send = vi.fn<typeof fetch>().mockReturnValue(pending)
  vi.stubGlobal('fetch', send)
  renderSettings()
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
  act(() => {
    bumpAccountEpoch()
    useEtebaseStore.setState({ accountFingerprint: 'fingerprint-b' })
  })
  expect(send.mock.calls[0]![1]?.signal?.aborted).toBe(true)
  await act(async () => finish(Response.json({ enabled: true })))
  // The new account is not opted in, so only its passive scheduling-share check runs, on a fresh request.
  expect(send.mock.calls.map(([url]) => String(url).split('/outbound-caldav')[1])).toEqual(['/capability?kinds=1', '/grants?kinds=1'])
  expect(send.mock.calls[1]![1]?.signal?.aborted).toBe(false)
  expect(screen.getByRole('switch', { name: toggleName })).not.toBeChecked()
})


it('keeps the publisher and manual controls closed on an insecure web page', () => {
  vi.stubGlobal('isSecureContext', false)
  localStorage.setItem(preference, 'on')
  const send = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', send)
  renderSettings()
  expect(screen.getByRole('switch', { name: toggleName })).toBeDisabled()
  expect(screen.queryByRole('button', { name: 'List shares' })).not.toBeInTheDocument()
  expect(send).not.toHaveBeenCalled()
})

function capableFetch(owned: string[]) {
  const send = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    if (init?.method === 'POST') return Response.json({
      grant: { ...grant, mode: 'scheduler', sourceUid: 'cal-b', sources: [{ uid: 'cal-b', token: 'token-b' }, { uid: 'cal-a', token: 'token-a' }] }, username: 'test-user', password: 'synthetic-share-secret', davUrl: 'https://dav.fixture.invalid/caldav/',
    })
    if (new URL(String(url)).pathname.endsWith('/capability')) return Response.json({ enabled: true })
    if (new URL(String(url)).pathname.endsWith('/sources')) return Response.json({ sourceUids: owned })
    return Response.json({ grants: [] })
  })
  vi.stubGlobal('fetch', send)
  return send
}

function useCalendars(uids: string[]) {
  useEtebaseStore.setState({ collections: { calendar: uids.map((uid) => ({ uid })) } } as never)
  return capableFetch(uids)
}

it('puts access first and builds a scheduling share from the ticked calendars', async () => {
  const send = useCalendars(['cal-a', 'cal-b', 'cal-c'])
  renderSettings()
  fireEvent.click(screen.getByRole('switch', { name: toggleName }))
  const access = await screen.findByLabelText('Access', { exact: true })
  await screen.findByRole('checkbox', { name: 'cal-a' })
  const form = access.closest('form')!
  expect(form.querySelector('select, input')).toBe(access)
  fireEvent.change(access, { target: { value: 'scheduler' } })
  expect(screen.queryByLabelText('Calendar', { exact: true })).not.toBeInTheDocument()
  const busy = screen.getByRole('group', { name: 'Calendars that count as busy' })
  for (const name of ['cal-a', 'cal-b', 'cal-c']) expect(screen.getByRole('checkbox', { name })).toBeChecked()
  expect(busy).toBeInTheDocument()
  const bookings = screen.getByLabelText('Bookings go to') as HTMLSelectElement
  expect(bookings.value).toBe('')
  expect([...bookings.options].map((option) => option.text)).toEqual(['Choose a calendar', 'cal-a', 'cal-b', 'cal-c'])
  expect(screen.getByRole('note')).toHaveTextContent('combined busy times from 3 calendars and the bookings')

  fireEvent.change(bookings, { target: { value: 'cal-c' } })
  fireEvent.change(screen.getByLabelText('Recipient label'), { target: { value: 'Synthetic recipient' } })
  fireEvent.change(screen.getByLabelText('Timezone for events without a timezone'), { target: { value: 'UTC' } })
  const consent = screen.getByRole('checkbox', { name: 'I confirm these calendars, recipient, access and timezone.' })
  fireEvent.click(consent)
  expect(consent).toBeChecked()
  fireEvent.click(screen.getByRole('checkbox', { name: 'cal-c' }))
  expect(consent).not.toBeChecked()
  expect(bookings.value).toBe('')
  expect([...bookings.options].map((option) => option.text)).toEqual(['Choose a calendar', 'cal-a', 'cal-b'])
  expect(screen.getByRole('note')).toHaveTextContent('combined busy times from 2 calendars and the bookings')
  fireEvent.click(screen.getByRole('checkbox', { name: 'cal-a' }))
  expect(screen.getByRole('note')).toHaveTextContent('combined busy times from 1 calendar and the bookings')
  fireEvent.click(screen.getByRole('checkbox', { name: 'cal-a' }))

  fireEvent.change(bookings, { target: { value: 'cal-b' } })
  fireEvent.click(consent)
  fireEvent.click(screen.getByRole('button', { name: 'Create share' }))
  await screen.findByDisplayValue('synthetic-share-secret')
  const write = send.mock.calls.find(([, init]) => init?.method === 'POST')![1]!
  expect(JSON.parse(write.body as string)).toEqual({
    sourceUid: 'cal-b', mode: 'scheduler', zone: 'UTC', label: 'Synthetic recipient', busySourceUids: ['cal-a'],
  })
  // The new share is approved for exactly the calendars the server confirmed.
  expect(approval.write).toHaveBeenCalledWith(expect.objectContaining({
    id: 'share-1', mode: 'scheduler', sources: [{ uid: 'cal-b', token: 'token-b', kind: 'events' }, { uid: 'cal-a', token: 'token-a', kind: 'events' }],
  }), expect.objectContaining({ account: fixture.account }))
})

it('ticks nothing when more than 8 calendars are eligible and allows at most 8', async () => {
  const uids = Array.from({ length: 9 }, (_, index) => `cal-${index + 1}`)
  useCalendars(uids)
  renderSettings()
  fireEvent.click(screen.getByRole('switch', { name: toggleName }))
  await screen.findByRole('checkbox', { name: 'cal-1' })
  fireEvent.change(screen.getByLabelText('Access', { exact: true }), { target: { value: 'scheduler' } })
  const boxes = uids.map((name) => screen.getByRole('checkbox', { name }))
  for (const box of boxes) expect(box).not.toBeChecked()
  expect([...(screen.getByLabelText('Bookings go to') as HTMLSelectElement).options].map((option) => option.text)).toEqual(['Choose a calendar'])
  for (const box of boxes.slice(0, 8)) fireEvent.click(box)
  expect(boxes[8]).toBeDisabled()
  expect(screen.getByRole('note')).toHaveTextContent('combined busy times from 8 calendars')
  fireEvent.click(boxes[0]!)
  expect(boxes[8]).toBeEnabled()
})

it('lists the calendars of a scheduling share and flags a missing one', async () => {
  const named = (uid: string, name: string) => ({ uid, getMeta: () => ({ name }) })
  useEtebaseStore.setState({ collections: { calendar: [named('cal-a', 'Personal'), named('cal-b', 'Work')] } } as never)
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ grants: [{
    ...grant, label: 'Cal.com', mode: 'scheduler', sourceUid: 'cal-a', sourceToken: null, phase: 'stale', pendingCopies: 0,
    sources: [{ uid: 'cal-a', token: 'token-a' }, { uid: 'cal-b', token: 'token-b' }, { uid: 'cal-gone', token: null }],
  }] })))
  renderSettings()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  await screen.findByText('Cal.com')
  expect(rowText('Cal.com')).toBe('Cal.com · Scheduling access · Personal, Work · Out of date')
  expect(screen.getByText('A calendar in this share is no longer available. Revoke this share and create a new one.')).toBeInTheDocument()
})

it('copies bookings before revoking a scheduling share and asks when some could not be added', async () => {
  const send = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => init?.method === 'DELETE'
    ? new Response(null, { status: 204 }) : Response.json({ grants: [{ ...grant, mode: 'scheduler' }] }))
  vi.stubGlobal('fetch', send)
  fixture.reconcile.mockResolvedValueOnce(2).mockResolvedValueOnce(1)
  renderSettings()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  await screen.findByText('Synthetic recipient')
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access for Synthetic recipient' }))
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access', exact: true }))
  await screen.findByText('2 bookings could not be added to your calendar. Revoke anyway?')
  expect(fixture.reconcile).toHaveBeenCalledWith(expect.objectContaining({ control: expect.anything() }), 'share-1')
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access for Synthetic recipient' }))
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access', exact: true }))
  await screen.findByText('1 booking could not be added to your calendar. Revoke anyway?')
  expect(send.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access', exact: true }))
  await screen.findByText('No shares.')
  expect(fixture.reconcile).toHaveBeenCalledTimes(2)
  // The passive publisher may also list shares; only one write is sent.
  expect(send.mock.calls.map(([url, init]) => [String(url).split('/outbound-caldav')[1], init?.method])
    .filter(([, method]) => method !== 'GET')).toEqual([['/grants/share-1?kinds=1', 'DELETE']])
})

function revokeAfterFailedCopy(state: () => Response) {
  const listed = { ...grant, mode: 'scheduler', pendingCopies: 0 }
  const send = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    if (init?.method === 'DELETE') return new Response(null, { status: 204 })
    if (new URL(String(url)).pathname.endsWith('/state')) return state()
    return Response.json({ grants: [listed] })
  })
  vi.stubGlobal('fetch', send)
  fixture.reconcile.mockRejectedValueOnce(new Error('copy failed'))
  return { send, listed }
}

async function startRevoke() {
  renderSettings()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  await screen.findByText('Synthetic recipient')
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access for Synthetic recipient' }))
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access', exact: true }))
}

async function confirmRevoke(send: ReturnType<typeof vi.fn<typeof fetch>>) {
  expect(send.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access', exact: true }))
  await screen.findByText('No shares.')
  expect(send.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(1)
}

it('re-reads the pending count from the server when copying before revoke fails', async () => {
  // The listed grant reports 0; only the fresh state read knows about the 3 uncopied bookings.
  const { send, listed } = revokeAfterFailedCopy(() => Response.json({
    grant: { ...listed, pendingCopies: 3 }, full: [], busy: [], work: [],
  }))
  await startRevoke()
  await screen.findByText('3 bookings could not be added to your calendar. Revoke anyway?')
  await confirmRevoke(send)
})

it('asks before revoking when neither the copy nor the pending count can be confirmed', async () => {
  const { send } = revokeAfterFailedCopy(() => new Response(null, { status: 503 }))
  await startRevoke()
  await screen.findByText('Some bookings may not have been added to your calendar. Revoke anyway?')
  await confirmRevoke(send)
})

function rowText(label: string) {
  return screen.getByText(label, { selector: 'span' }).closest('p')!.textContent
}

const MIXED = { calendar: ['cal-a'], tasks: ['task-a'], contacts: ['book-a'], notes: ['note-a'] }
const named = (uid: string) => ({ uid, getMeta: () => ({ name: uid }) })

function useMixedCollections() {
  useEtebaseStore.setState({ collections: Object.fromEntries(Object.entries(MIXED).map(([key, uids]) => [key, uids.map(named)])) } as never)
}

const mixedGrant = {
  ...grant, label: 'Claude agent', sourceUid: 'cal-a', sourceToken: 'composite-token', accessLevel: 'read_only', publishFailure: null,
  sources: [
    { uid: 'cal-a', token: 'token-a', kind: 'events', davPath: '/outbound-caldav/calendars/share-1/events-1/' },
    { uid: 'task-a', token: 'token-b', kind: 'tasks', davPath: '/outbound-caldav/calendars/share-1/tasks-2/' },
    { uid: 'book-a', token: 'token-c', kind: 'contacts', davPath: '/outbound-caldav/addressbooks/share-1/contacts-3/' },
    { uid: 'note-a', token: 'token-d', kind: 'notes', davPath: '/outbound-caldav/notes/share-1/notes-4/' },
  ],
}

function mixedFetch(listed: object[] = []) {
  const send = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    if (init?.method === 'POST') return Response.json({
      grant: mixedGrant, username: 'test-user', password: 'synthetic-share-secret', davUrl: 'https://dav.fixture.invalid/outbound-caldav/',
    })
    if (new URL(String(url)).pathname.endsWith('/capability')) return Response.json({ enabled: true, kinds: ['events', 'tasks', 'contacts', 'notes'] })
    if (new URL(String(url)).pathname.endsWith('/sources')) return Response.json({ sourceUids: Object.values(MIXED).flat() })
    return Response.json({ grants: listed })
  })
  vi.stubGlobal('fetch', send)
  return send
}

async function openForm() {
  renderSettings()
  fireEvent.click(screen.getByRole('switch', { name: toggleName }))
  await screen.findByRole('checkbox', { name: 'cal-a' })
}

it('offers each kind of collection and shows notebooks only when Notes is on', async () => {
  useMixedCollections()
  mixedFetch()
  await openForm()
  const picker = screen.getByRole('group', { name: 'What to share' })
  for (const [group, name] of [['Calendars', 'cal-a'], ['Task lists', 'task-a'], ['Address books', 'book-a']]) {
    expect(within(screen.getByRole('group', { name: group })).getByRole('checkbox', { name })).not.toBeChecked()
  }
  expect(picker).toContainElement(screen.getByRole('group', { name: 'Address books' }))
  expect(screen.queryByRole('group', { name: 'Notebooks' })).not.toBeInTheDocument()
  expect(screen.queryByRole('checkbox', { name: 'note-a' })).not.toBeInTheDocument()
  act(() => { useExperimentalStore.setState({ notesAccounts: ['fingerprint-a'] }) })
  expect(await screen.findByRole('checkbox', { name: 'note-a' })).toBeInTheDocument()
  expect(screen.getByRole('group', { name: 'Notebooks' })).toBeInTheDocument()
})

it('limits scheduling access to calendars', async () => {
  useMixedCollections()
  mixedFetch()
  await openForm()
  fireEvent.click(screen.getByRole('checkbox', { name: 'book-a' }))
  fireEvent.change(screen.getByLabelText('Access', { exact: true }), { target: { value: 'scheduler' } })
  expect(screen.queryByRole('group', { name: 'What to share' })).not.toBeInTheDocument()
  expect(screen.getByRole('checkbox', { name: 'cal-a' })).toBeInTheDocument()
  for (const name of ['task-a', 'book-a', 'note-a']) expect(screen.queryByRole('checkbox', { name })).not.toBeInTheDocument()
  expect([...(screen.getByLabelText('Bookings go to') as HTMLSelectElement).options].map((option) => option.text)).toEqual(['Choose a calendar', 'cal-a'])
  expect(screen.getAllByRole('note')).toHaveLength(1)
  expect(screen.getByLabelText('Timezone for events without a timezone')).toBeInTheDocument()
})

it('stacks one warning per ticked kind and shows the timezone only for calendars and task lists', async () => {
  useMixedCollections()
  useExperimentalStore.setState({ notesAccounts: ['fingerprint-a'] })
  mixedFetch()
  await openForm()
  await screen.findByRole('checkbox', { name: 'note-a' })
  const zone = () => screen.queryByLabelText('Timezone for events without a timezone')
  expect(zone()).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('checkbox', { name: 'book-a' }))
  fireEvent.click(screen.getByRole('checkbox', { name: 'note-a' }))
  expect(zone()).not.toBeInTheDocument()
  const revoking = 'Revoking access stops future access, but copies the recipient already downloaded stay with them.'
  expect(screen.getAllByRole('note').map((note) => note.textContent)).toEqual([
    "This address book will no longer be end-to-end encrypted. SilentSuite keeps a readable copy on its servers. It holds other people's personal details, such as phone numbers, addresses, birthdays and photos. Share it only with an app or service you trust with their data. The recipient can add, change or delete contacts. " + revoking,
    'This notebook will no longer be end-to-end encrypted. SilentSuite keeps a readable copy on its servers. The recipient can read every note and can add, change or delete notes. Do not share a notebook that holds passwords, keys or recovery codes. ' + revoking,
  ])
  fireEvent.click(screen.getByRole('checkbox', { name: 'task-a' }))
  expect(zone()).toBeInTheDocument()
  fireEvent.click(screen.getByRole('checkbox', { name: 'cal-a' }))
  const notes = screen.getAllByRole('note').map((note) => note.textContent)
  expect(notes).toHaveLength(4)
  expect(notes[0]).toBe('This calendar will no longer be end-to-end encrypted. SilentSuite keeps a readable copy on its servers so the other app can reach it. The recipient can see every event detail and can add, change or delete events. ' + revoking)
  expect(notes[1]).toBe('This task list will no longer be end-to-end encrypted. SilentSuite keeps a readable copy on its servers so the other app can reach it. The recipient can see every task and can add, change, complete or delete tasks. ' + revoking)
  fireEvent.click(screen.getByRole('checkbox', { name: 'cal-a' }))
  fireEvent.click(screen.getByRole('checkbox', { name: 'task-a' }))
  expect(zone()).not.toBeInTheDocument()
  expect(screen.getAllByRole('note')).toHaveLength(2)
})

it('creates a read-only share across kinds after consent and shows one address per kind', async () => {
  useMixedCollections()
  useExperimentalStore.setState({ notesAccounts: ['fingerprint-a'] })
  const send = mixedFetch()
  await openForm()
  await screen.findByRole('checkbox', { name: 'note-a' })
  fireEvent.change(screen.getByLabelText('Access', { exact: true }), { target: { value: 'read_only' } })
  expect(screen.getByText("The recipient can see everything in these collections but can't add, change or delete anything.")).toBeInTheDocument()
  // Ticked out of display order; the share keeps calendars, task lists, address books and notebooks in that order.
  for (const name of ['note-a', 'book-a', 'task-a', 'cal-a']) fireEvent.click(screen.getByRole('checkbox', { name }))
  const notes = screen.getAllByRole('note').map((note) => note.textContent ?? '')
  expect(notes).toHaveLength(4)
  for (const text of notes) expect(text).not.toMatch(/add, change|change, complete/)
  expect(notes[2]).toContain('Share it only with an app or service you trust with their data. Revoking access')
  fireEvent.change(screen.getByLabelText('Recipient label'), { target: { value: 'Claude agent' } })
  fireEvent.change(screen.getByLabelText('Timezone for events without a timezone'), { target: { value: 'UTC' } })
  const submit = screen.getByRole('button', { name: 'Create share' })
  expect(submit).toBeDisabled()
  const consent = screen.getByRole('checkbox', { name: 'I confirm these collections, recipient and access.' })
  fireEvent.click(consent)
  fireEvent.click(screen.getByRole('checkbox', { name: 'book-a' }))
  expect(consent).not.toBeChecked()
  fireEvent.click(screen.getByRole('checkbox', { name: 'book-a' }))
  fireEvent.click(consent)
  fireEvent.click(submit)
  await screen.findByDisplayValue('synthetic-share-secret')
  const write = send.mock.calls.find(([, init]) => init?.method === 'POST')!
  expect(String(write[0]).split('/outbound-caldav')[1]).toBe('/grants?kinds=1')
  expect(JSON.parse(write[1]!.body as string)).toEqual({
    mode: 'full', label: 'Claude agent', zone: 'UTC', accessLevel: 'read_only',
    sources: [{ uid: 'cal-a', kind: 'events' }, { uid: 'task-a', kind: 'tasks' }, { uid: 'book-a', kind: 'contacts' }, { uid: 'note-a', kind: 'notes' }],
  })
  expect(approval.write).toHaveBeenCalledTimes(1)
  expect(approval.write).toHaveBeenCalledWith(expect.objectContaining({ id: 'share-1', accessLevel: 'read_only', sources: mixedGrant.sources }),
    expect.objectContaining({ account: fixture.account }))
  expect(screen.getByText('Copy these credentials now. The password is shown once. You can give them to an app or an AI agent.')).toBeInTheDocument()
  const value = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value
  expect(value('Username')).toBe('test-user')
  expect(value('Password')).toBe('synthetic-share-secret')
  expect(value('CalDAV address for calendars and task lists')).toBe('https://dav.fixture.invalid/outbound-caldav/')
  expect(value('CardDAV address for address books')).toBe('https://dav.fixture.invalid/outbound-caldav/addressbooks/share-1/')
  expect(value('WebDAV address for notebooks')).toBe('https://dav.fixture.invalid/outbound-caldav/notes/share-1/')
})

it('sends UTC for a share without calendars or task lists and shows only the addresses it uses', async () => {
  useMixedCollections()
  const send = mixedFetch()
  const contactsOnly = { ...mixedGrant, sourceUid: 'book-a', sourceToken: 'token-c', accessLevel: 'read_write',
    sources: [{ uid: 'book-a', token: 'token-c', kind: 'contacts', davPath: '/outbound-caldav/addressbooks/share-1/contacts-1/' }] }
  send.mockImplementation(async (url, init) => {
    if (init?.method === 'POST') return Response.json({ grant: contactsOnly, username: 'test-user', password: 'synthetic-share-secret', davUrl: 'https://dav.fixture.invalid/outbound-caldav/' })
    if (new URL(String(url)).pathname.endsWith('/sources')) return Response.json({ sourceUids: Object.values(MIXED).flat() })
    if (new URL(String(url)).pathname.endsWith('/capability')) return Response.json({ enabled: true, kinds: ['events', 'tasks', 'contacts', 'notes'] })
    return Response.json({ grants: [] })
  })
  await openForm()
  fireEvent.click(screen.getByRole('checkbox', { name: 'book-a' }))
  fireEvent.change(screen.getByLabelText('Recipient label'), { target: { value: 'Agent' } })
  fireEvent.click(screen.getByRole('checkbox', { name: 'I confirm these collections, recipient and access.' }))
  fireEvent.click(screen.getByRole('button', { name: 'Create share' }))
  await screen.findByDisplayValue('synthetic-share-secret')
  const write = send.mock.calls.find(([, init]) => init?.method === 'POST')![1]!
  expect(JSON.parse(write.body as string)).toMatchObject({ zone: 'UTC', accessLevel: 'read_write', sources: [{ uid: 'book-a', kind: 'contacts' }] })
  expect(screen.getByLabelText('CardDAV address for address books')).toBeInTheDocument()
  expect(screen.queryByLabelText('CalDAV address for calendars and task lists')).not.toBeInTheDocument()
  expect(screen.queryByLabelText('WebDAV address for notebooks')).not.toBeInTheDocument()
})

it('summarises a share row with its access, first two names and status', async () => {
  useMixedCollections()
  mixedFetch([mixedGrant, { ...mixedGrant, id: 'share-2', label: 'Calendar app', accessLevel: 'read_write', phase: 'unpublished',
    sourceToken: 'token-a', sources: [{ ...mixedGrant.sources[0], davPath: '/outbound-caldav/calendars/share-2/full/' }] }])
  renderSettings()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  await screen.findByText('Claude agent')
  expect(rowText('Claude agent')).toBe('Claude agent · Read only · cal-a, task-a, +2 more · Published')
  expect(rowText('Calendar app')).toBe('Calendar app · Full access · cal-a · Waiting for first publication')
  expect(screen.queryByRole('button', { name: 'Confirm share for Claude agent' })).not.toBeInTheDocument()
})

it('asks the owner to confirm a share without an approval, then shows its normal state', async () => {
  useMixedCollections()
  const send = mixedFetch([mixedGrant])
  approval.state.mockReturnValue('needs_confirmation')
  approval.write.mockImplementation(async () => { approval.state.mockReturnValue('approved') })
  renderSettings()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  await screen.findByText('Claude agent')
  await waitFor(() => expect(rowText('Claude agent')).toBe('Claude agent · Read only · cal-a, task-a, +2 more · Needs your confirmation · Still shared, not updated'))
  expect(approval.load).toHaveBeenCalledTimes(1)
  expect(approval.load).toHaveBeenCalledWith(expect.objectContaining({ account: fixture.account }))
  expect(approval.state).toHaveBeenCalledWith(expect.objectContaining({ id: 'share-1' }), approval.loaded)
  fireEvent.click(screen.getByRole('button', { name: 'Confirm share for Claude agent' }))
  const note = screen.getByText('Confirm that this share may include:').parentElement!
  expect((await within(note).findAllByRole('listitem')).map((item) => item.textContent)).toEqual(['cal-a · Calendar', 'task-a · Task list', 'book-a · Address book', 'note-a · Notebook'])
  fireEvent.click(within(note).getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByText('Confirm that this share may include:')).not.toBeInTheDocument()
  expect(approval.write).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Confirm share for Claude agent' }))
  const lists = send.mock.calls.length
  const confirm = within(screen.getByText('Confirm that this share may include:').parentElement!).getByRole('button', { name: 'Confirm', exact: true })
  await waitFor(() => expect(confirm).toBeEnabled())
  fireEvent.click(confirm)
  await waitFor(() => expect(rowText('Claude agent')).toBe('Claude agent · Read only · cal-a, task-a, +2 more · Published'))
  expect(approval.write).toHaveBeenCalledTimes(1)
  expect(approval.write).toHaveBeenCalledWith(expect.objectContaining({ id: 'share-1', sources: mixedGrant.sources }),
    expect.objectContaining({ account: fixture.account }))
  // Approvals are read again after the confirmation.
  expect(approval.load).toHaveBeenCalledTimes(2)
  expect(screen.queryByRole('button', { name: 'Confirm share for Claude agent' })).not.toBeInTheDocument()
  expect(screen.queryByText('Confirm that this share may include:')).not.toBeInTheDocument()
  await waitFor(() => expect(send.mock.calls.length).toBeGreaterThan(lists))
  expect(send.mock.calls.filter(([, init]) => init?.method !== 'GET')).toHaveLength(0)
})

it('tells the owner to recreate a share whose collections no longer match the approval', async () => {
  useMixedCollections()
  mixedFetch([{ ...mixedGrant, phase: 'stale' }])
  approval.state.mockReturnValue('mismatch')
  renderSettings()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  await screen.findByText('Claude agent')
  await waitFor(() => expect(rowText('Claude agent')).toBe(
    'Claude agent · Read only · cal-a, task-a, +2 more · Not published: the shared collections changed. Revoke this share and create it again.',
  ))
  expect(screen.queryByRole('button', { name: 'Confirm share for Claude agent' })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Revoke access for Claude agent' })).toBeEnabled()
})

it('names the new settings copy and the sharing page link', async () => {
  mixedFetch()
  localStorage.setItem(preference, 'on')
  render(<><ExternalSharingPublisher /><ExternalSharingLink /><ExternalSharingPage /></>)
  expect(await screen.findByRole('link', { name: 'Share with an external app or agent' })).toHaveAttribute('href', '/settings/external-sharing')
  expect(screen.getByRole('heading', { name: 'External sharing', level: 2 })).toBeInTheDocument()
  expect(screen.getByText('Keep an enabled, signed-in SilentSuite web tab online, or turn on External sharing in the Bridge, to publish updates and apply changes from apps and AI agents.')).toBeInTheDocument()
})

it('says when approvals could not be read and reads them again on List shares', async () => {
  useMixedCollections()
  mixedFetch([mixedGrant])
  approval.state.mockReturnValue('needs_confirmation')
  approval.load.mockRejectedValueOnce(new Error('approvals unavailable'))
  renderSettings()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  await screen.findByText('Claude agent')
  await waitFor(() => expect(rowText('Claude agent')).toBe('Claude agent · Read only · cal-a, task-a, +2 more · Could not check the approval'))
  expect(screen.queryByRole('button', { name: 'Confirm share for Claude agent' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  await waitFor(() => expect(rowText('Claude agent')).toBe('Claude agent · Read only · cal-a, task-a, +2 more · Needs your confirmation · Still shared, not updated'))
  expect(approval.load).toHaveBeenCalledTimes(2)
})

it('confirms only collections it can identify on this device', async () => {
  useMixedCollections()
  const hidden = { uid: 'book-hidden', token: 'token-e', kind: 'contacts', davPath: '/outbound-caldav/addressbooks/share-2/contacts-2/' }
  const gone = { uid: 'note-gone', token: 'token-f', kind: 'notes', davPath: '/outbound-caldav/notes/share-3/notes-2/' }
  const first = mixedGrant.sources[0]!
  mixedFetch([
    { ...mixedGrant, id: 'share-2', label: 'Known agent', sources: [{ ...first, davPath: '/outbound-caldav/calendars/share-2/events-1/' }, hidden] },
    { ...mixedGrant, id: 'share-3', label: 'Unknown agent', sources: [{ ...first, davPath: '/outbound-caldav/calendars/share-3/events-1/' }, gone] },
  ])
  const fetchCollection = fixture.source.getMockImplementation()!
  fixture.source.mockImplementation(async (uid: string) => uid === 'note-gone' ? Promise.reject(new Error('not found')) : fetchCollection(uid))
  approval.state.mockReturnValue('needs_confirmation')
  renderSettings()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  // A collection missing from this device's lists is named after checking it by its ID.
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm share for Known agent' }))
  const known = screen.getByText('Confirm that this share may include:').parentElement!
  expect((await within(known).findAllByRole('listitem')).map((item) => item.textContent)).toEqual(['cal-a · Calendar', 'book-hidden · Address book'])
  await waitFor(() => expect(within(known).getByRole('button', { name: 'Confirm', exact: true })).toBeEnabled())
  fireEvent.click(within(known).getByRole('button', { name: 'Cancel' }))
  // One collection that cannot be checked withholds the confirmation for the whole share.
  fireEvent.click(screen.getByRole('button', { name: 'Confirm share for Unknown agent' }))
  await screen.findByText("Some collections in this share can't be found. Revoke this share and create it again.")
  expect(screen.queryByText('Confirm that this share may include:')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Confirm', exact: true })).not.toBeInTheDocument()
  expect(screen.queryByText('Unknown collection')).not.toBeInTheDocument()
  expect(approval.write).not.toHaveBeenCalled()
})

it('shows a share the publisher refused as changed, except for a refusal from before the owner confirmed it', async () => {
  useMixedCollections()
  mixedFetch([mixedGrant])
  localStorage.setItem(preference, 'on')
  const report = (refused: Record<string, number>) => act(() => {
    useOutboundStatusStore.setState({ current: {
      session: { account: fixture.account, fingerprint: 'fingerprint-a', epoch: getAccountEpoch(), origin: 'https://native.fixture.invalid', userId: 'auth-user' },
      status: { availability: 'ready', grants: [mixedGrant as never], refused },
    } } as never)
  })
  render(<ExternalSharingPage />)
  // The share list matches the approval, but the publisher refused what the server gave it.
  report({ 'share-1': Date.now() })
  await waitFor(() => expect(rowText('Claude agent')).toBe(
    'Claude agent · Read only · cal-a, task-a, +2 more · Still shared, not updated: the shared collections changed. Revoke this share and create it again.',
  ))
  // A share without an approval asks for confirmation; the publisher's earlier refusal no longer counts once confirmed.
  approval.state.mockReturnValue('needs_confirmation')
  approval.write.mockImplementation(async () => { approval.state.mockReturnValue('approved') })
  report({ 'share-1': Date.now() - 1000 })
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm share for Claude agent' }))
  const confirm = within(screen.getByText('Confirm that this share may include:').parentElement!).getByRole('button', { name: 'Confirm', exact: true })
  await waitFor(() => expect(confirm).toBeEnabled())
  fireEvent.click(confirm)
  await waitFor(() => expect(rowText('Claude agent')).toBe('Claude agent · Read only · cal-a, task-a, +2 more · Published'))
  // A refusal after the confirmation is shown again.
  report({ 'share-1': Date.now() + 1000 })
  await waitFor(() => expect(rowText('Claude agent')).toContain('Still shared, not updated: the shared collections changed.'))
})

it('keeps Cancel available while naming collections but not while the approval is saved', async () => {
  useMixedCollections()
  mixedFetch([mixedGrant])
  approval.state.mockReturnValue('needs_confirmation')
  let finishLookup!: () => void
  const lookup = new Promise<void>((resolve) => { finishLookup = resolve })
  const fetchCollection = fixture.source.getMockImplementation()!
  fixture.source.mockImplementation(async (uid: string) => { if (uid === 'note-a') await lookup; return fetchCollection(uid) })
  let finishWrite!: () => void
  approval.write.mockImplementation(() => new Promise<void>((resolve) => { finishWrite = resolve }))
  renderSettings()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm share for Claude agent' }))
  const note = screen.getByText('Confirm that this share may include:').parentElement!
  const confirm = within(note).getByRole('button', { name: 'Confirm', exact: true })
  expect(confirm).toBeDisabled()
  expect(within(note).getByRole('button', { name: 'Cancel' })).toBeEnabled()
  await act(async () => finishLookup())
  await waitFor(() => expect(confirm).toBeEnabled())
  fireEvent.click(confirm)
  await waitFor(() => expect(approval.write).toHaveBeenCalledTimes(1))
  // Cancelling now could not stop the save, so it is not offered until the save ends.
  expect(within(note).getByRole('button', { name: 'Cancel' })).toBeDisabled()
  await act(async () => finishWrite())
  await waitFor(() => expect(screen.queryByText('Confirm that this share may include:')).not.toBeInTheDocument())
})

// A scheduling share published before approvals existed: the server keeps serving it until told otherwise.
function unapprovedScheduler() {
  let served = {
    ...grant, label: 'Cal.com', mode: 'scheduler', sourceUid: 'cal-a', sourceToken: 'token-a', pendingCopies: 0,
    accessLevel: 'read_write', publishFailure: null, sources: [{ uid: 'cal-a', token: 'token-a', kind: 'events' }],
  }
  let report!: () => void
  const reported = new Promise<void>((resolve) => { report = resolve })
  const send = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    const endpoint = new URL(String(url)).pathname.split('/outbound-caldav')[1]!
    if (endpoint === '/capability') return Response.json({ enabled: true, kinds: ['events', 'tasks', 'contacts', 'notes'] })
    if (endpoint === '/sources') return Response.json({ sourceUids: ['cal-a'] })
    if (endpoint === '/grants') return Response.json({ grants: [served] })
    if (endpoint.endsWith('/state')) return Response.json({ grant: served, full: [], busy: [], work: [] })
    if (endpoint.endsWith('/unavailable') && init?.method === 'POST') {
      await reported
      // The server stops serving a scheduling share by clearing its publication, under a new generation.
      served = { ...served, phase: 'stale', generation: served.generation + 1 }
      return Response.json({ grant: served })
    }
    return new Response(null, { status: 500 })
  })
  vi.stubGlobal('fetch', send)
  useEtebaseStore.setState({ collections: { calendar: [named('cal-a')] } } as never)
  approval.state.mockReturnValue('needs_confirmation')
  approval.approved.mockResolvedValue(false)
  const reports = () => send.mock.calls.filter(([url]) => String(url).includes('/unavailable'))
    .map(([, init]) => JSON.parse(init!.body as string) as { generation: number })
  return { report, reports }
}

it('reports a published scheduling share without an approval unavailable and says it is still shared until the server stops serving it', async () => {
  const { report, reports } = unapprovedScheduler()
  localStorage.setItem(preference, 'on')
  renderSettings()
  await waitFor(() => expect(reports()).toEqual([{ generation: 1, sourceToken: 'token-a' }]))
  await waitFor(() => expect(rowText('Cal.com')).toBe('Cal.com · Scheduling access · cal-a · Needs your confirmation · Still shared, not updated'))
  expect(screen.getByRole('button', { name: 'Confirm share for Cal.com' })).toBeInTheDocument()
  await act(async () => report())
  await waitFor(() => expect(rowText('Cal.com')).toBe('Cal.com · Scheduling access · cal-a · Needs your confirmation · Not published'), { timeout: 4000 })
  // At most one report per generation.
  const generations = reports().map(({ generation }) => generation)
  expect(new Set(generations).size).toBe(generations.length)
})

it('reports an unapproved published scheduling share in a session without the opt-in', async () => {
  const { report, reports } = unapprovedScheduler()
  report()
  render(<ExternalSharingPublisher />)
  await waitFor(() => expect(reports()).toEqual([{ generation: 1, sourceToken: 'token-a' }]))
})

it('creates a single full-access calendar share in the original request shape on a server without kinds', async () => {
  useMixedCollections()
  useEtebaseStore.setState({ collections: { calendar: [named('cal-a'), named('cal-b')], tasks: [named('task-a')], contacts: [named('book-a')] } } as never)
  const legacyGrant = { ...grant, sourceUid: 'cal-a', sourceToken: 'token-a', phase: 'unpublished', lastPublishedAt: null }
  const send = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    const endpoint = new URL(String(url)).pathname
    if (init?.method === 'POST') return Response.json({ grant: legacyGrant, username: 'test-user', password: 'synthetic-share-secret', davUrl: 'https://dav.fixture.invalid/caldav/' })
    if (endpoint.endsWith('/capability')) return Response.json({ enabled: true })
    if (endpoint.endsWith('/sources')) return Response.json({ sourceUids: ['cal-a', 'cal-b', 'task-a', 'book-a'] })
    return Response.json({ grants: [] })
  })
  vi.stubGlobal('fetch', send)
  await openForm()
  // Only calendars, one at a time, and no read-only access, which this server would grant as full access.
  expect(screen.queryByRole('checkbox', { name: 'task-a' })).not.toBeInTheDocument()
  expect(screen.queryByRole('checkbox', { name: 'book-a' })).not.toBeInTheDocument()
  const access = screen.getByLabelText('Access', { exact: true }) as HTMLSelectElement
  expect([...access.options].map((option) => option.value)).toEqual(['full', 'scheduler'])
  expect(screen.getByText('This server can share one calendar with full access, or calendars with scheduling access.')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('checkbox', { name: 'cal-a' }))
  expect(screen.getByRole('checkbox', { name: 'cal-b' })).toBeDisabled()
  fireEvent.change(screen.getByLabelText('Recipient label'), { target: { value: 'Calendar app' } })
  fireEvent.change(screen.getByLabelText('Timezone for events without a timezone'), { target: { value: 'UTC' } })
  fireEvent.click(screen.getByRole('checkbox', { name: 'I confirm these collections, recipient and access.' }))
  fireEvent.click(screen.getByRole('button', { name: 'Create share' }))
  await screen.findByDisplayValue('synthetic-share-secret')
  const write = send.mock.calls.find(([, init]) => init?.method === 'POST')![1]!
  expect(JSON.parse(write.body as string)).toEqual({ sourceUid: 'cal-a', mode: 'full', zone: 'UTC', label: 'Calendar app' })
  expect(approval.write).toHaveBeenCalledWith(expect.objectContaining({
    id: 'share-1', mode: 'full', accessLevel: 'read_write', sources: [{ uid: 'cal-a', token: 'token-a', kind: 'events' }],
  }), expect.objectContaining({ account: fixture.account }))
  expect((screen.getByLabelText('CalDAV address for calendars and task lists') as HTMLInputElement).value).toBe('https://dav.fixture.invalid/caldav/')
})

it('reads approvals again after creating a share the list already showed', async () => {
  useMixedCollections()
  useExperimentalStore.setState({ notesAccounts: ['fingerprint-a'] })
  // The publisher listed the new share before its approval was saved.
  mixedFetch([mixedGrant])
  approval.state.mockReturnValue('needs_confirmation')
  approval.write.mockImplementation(async () => { approval.state.mockReturnValue('approved') })
  await openForm()
  await screen.findByRole('button', { name: 'Confirm share for Claude agent' })
  const loads = approval.load.mock.calls.length
  await screen.findByRole('checkbox', { name: 'note-a' })
  fireEvent.change(screen.getByLabelText('Access', { exact: true }), { target: { value: 'read_only' } })
  for (const name of ['cal-a', 'task-a', 'book-a', 'note-a']) fireEvent.click(screen.getByRole('checkbox', { name }))
  fireEvent.change(screen.getByLabelText('Recipient label'), { target: { value: 'Claude agent' } })
  fireEvent.change(screen.getByLabelText('Timezone for events without a timezone'), { target: { value: 'UTC' } })
  fireEvent.click(screen.getByRole('checkbox', { name: 'I confirm these collections, recipient and access.' }))
  fireEvent.click(screen.getByRole('button', { name: 'Create share' }))
  await screen.findByDisplayValue('synthetic-share-secret')
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Confirm share for Claude agent' })).not.toBeInTheDocument())
  expect(approval.load.mock.calls.length).toBeGreaterThan(loads)
})

it('names the kind of each collection, the warnings and the booking calendar before confirming a share', async () => {
  const work = (uid: string) => ({ uid, token: `token-${uid}`, kind: uid.startsWith('note') ? 'notes' : 'events',
    davPath: `/outbound-caldav/${uid.startsWith('note') ? 'notes' : 'calendars'}/share-x/full/` })
  const calendarShare = { ...mixedGrant, id: 'share-cal', label: 'Calendar agent', sourceUid: 'cal-work', sourceToken: 'token-cal-work', accessLevel: 'read_write',
    sources: [{ ...work('cal-work'), davPath: '/outbound-caldav/calendars/share-cal/full/' }] }
  const notebookShare = { ...mixedGrant, id: 'share-note', label: 'Notes agent', sourceUid: 'note-work', sourceToken: 'token-note-work', accessLevel: 'read_write',
    sources: [{ ...work('note-work'), davPath: '/outbound-caldav/notes/share-note/notes-1/' }] }
  const schedulingShare = { ...grant, id: 'share-busy', label: 'Cal.com', mode: 'scheduler', sourceUid: 'cal-home', sourceToken: 'composite-token',
    sources: [{ uid: 'cal-home', token: 'token-home' }, { uid: 'cal-work', token: 'token-cal-work' }] }
  mixedFetch([calendarShare, notebookShare, schedulingShare])
  const fetchCollection = fixture.source.getMockImplementation()!
  fixture.source.mockImplementation(async (uid: string) => {
    const found = await fetchCollection(uid)
    return { ...found, getMeta: () => ({ name: uid === 'cal-home' ? 'Home' : 'Work' }) }
  })
  approval.state.mockReturnValue('needs_confirmation')
  renderSettings()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  const confirmation = async (label: string) => {
    fireEvent.click(await screen.findByRole('button', { name: `Confirm share for ${label}` }))
    const note = screen.getByText('Confirm that this share may include:').parentElement!
    await waitFor(() => expect(within(note).getByRole('button', { name: 'Confirm', exact: true })).toBeEnabled())
    const shown = { items: within(note).getAllByRole('listitem').map((item) => item.textContent), notes: within(note).getAllByRole('note').map((item) => item.textContent) }
    fireEvent.click(within(note).getByRole('button', { name: 'Cancel' }))
    return { ...shown, text: note.textContent }
  }
  const calendar = await confirmation('Calendar agent')
  expect(calendar.items).toEqual(['Work · Calendar'])
  expect(calendar.notes).toEqual([expect.stringMatching(/^This calendar will no longer be end-to-end encrypted\..*can add, change or delete events\./)])
  const notebook = await confirmation('Notes agent')
  expect(notebook.items).toEqual(['Work · Notebook'])
  expect(notebook.notes).toEqual([expect.stringMatching(/^This notebook will no longer be end-to-end encrypted\..*Do not share a notebook that holds passwords/)])
  const scheduling = await confirmation('Cal.com')
  expect(scheduling.items).toEqual(['Home · Calendar', 'Work · Calendar'])
  expect(scheduling.text).toContain('Bookings go to Home')
  expect(scheduling.notes).toEqual([expect.stringContaining('combined busy times from 2 calendars and the bookings')])
  expect(approval.write).not.toHaveBeenCalled()
})

it('lists and revokes but never confirms a share in a session that cannot write', async () => {
  fixture.canWrite.mockReturnValue(false)
  useMixedCollections()
  const contactsOnly = { ...mixedGrant, id: 'share-2', label: 'Contacts app', sourceUid: 'book-a', sourceToken: 'token-c', accessLevel: 'read_write',
    sources: [{ uid: 'book-a', token: 'token-c', kind: 'contacts', davPath: '/outbound-caldav/addressbooks/share-2/contacts-1/' }] }
  mixedFetch([mixedGrant, contactsOnly])
  approval.state.mockReturnValue('needs_confirmation')
  renderSettings()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  await waitFor(() => expect(rowText('Claude agent')).toContain('Needs your confirmation'))
  expect(screen.queryByRole('button', { name: /^Confirm share for/ })).not.toBeInTheDocument()
  expect(approval.write).not.toHaveBeenCalled()
  // Only a share with calendars mentions the calendar when revoking.
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access for Claude agent' }))
  expect(screen.getByText('Revoke access for Claude agent? Events already added to your calendar stay there.')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access for Contacts app' }))
  expect(screen.getByText('Revoke access for Contacts app?')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Revoke access', exact: true })).toBeEnabled()
})

it('refuses to save an approval when the account loses write access before the upload', async () => {
  useMixedCollections()
  mixedFetch([mixedGrant])
  approval.state.mockReturnValue('needs_confirmation')
  const uploaded: string[] = []
  approval.write.mockImplementation(async (saved, context) => {
    // The subscription ends just before the approval would be uploaded.
    fixture.canWrite.mockReturnValue(false)
    useAuthStore.setState({})
    ;(context as { assertCurrent: () => void }).assertCurrent()
    uploaded.push(saved.id)
  })
  renderSettings()
  fireEvent.click(screen.getByRole('button', { name: 'List shares' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm share for Claude agent' }))
  const confirm = within(screen.getByText('Confirm that this share may include:').parentElement!).getByRole('button', { name: 'Confirm', exact: true })
  await waitFor(() => expect(confirm).toBeEnabled())
  fireEvent.click(confirm)
  await screen.findByText('Could not confirm the change. Check your connection and list shares again.')
  expect(approval.write).toHaveBeenCalledTimes(1)
  expect(uploaded).toEqual([])
  expect(confirm).toBeDisabled()
  expect(screen.queryByRole('button', { name: 'Confirm share for Claude agent' })).not.toBeInTheDocument()
  expect(rowText('Claude agent')).toContain('Needs your confirmation')
})
