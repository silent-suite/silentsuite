import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { bumpAccountEpoch } from '@/app/lib/account-epoch'
import { ExternalSharingPublisher } from '@/app/lib/outbound-caldav/mount'
import { ExternalSharingSetting } from '@/app/lib/outbound-caldav/settings-entry'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import ExternalSharingPage from './page'

const fixture = vi.hoisted(() => ({
  source: vi.fn(), canWrite: vi.fn(() => true), getContents: vi.fn(), reconcile: vi.fn(),
  approve: vi.fn(async () => undefined), unapprove: vi.fn(async () => undefined),
  account: { serverUrl: 'https://native.fixture.invalid/', authToken: 'synthetic-owner-auth', getCollectionManager: vi.fn() },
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
vi.mock('@silentsuite/core', async () => {
  const constants = await import('../../../../../../packages/core/src/etebase/constants')
  const { parseBirthdayMarker } = await import('../../../../../../packages/core/src/birthdays/birthday-calendar')
  return { ...constants, parseBirthdayMarker }
})
vi.mock('@/app/lib/outbound-caldav/publisher', async (importOriginal) => ({
  ...await importOriginal<object>(), reconcileCopies: fixture.reconcile,
}))
vi.mock('@/app/lib/outbound-caldav/approval', async (importOriginal) => ({
  ...await importOriginal<object>(), writeGrantApproval: fixture.approve, deleteGrantApproval: fixture.unapprove,
}))
vi.mock('@/app/lib/outbound-caldav/projection', () => ({
  projectBusy: () => ({ available: true, busy: [] }), parseBookingInterval: () => null,
}))

const grant = {
  id: 'share-1', label: 'Synthetic recipient', sourceUid: 'owned', sourceToken: 'source-token', mode: 'full', zone: 'UTC',
  generation: 1, phase: 'fresh', lastPublishedAt: '2026-12-01T10:00:00Z', coverageStart: null, coverageEnd: null,
}
const toggleName = 'External calendar sharing'
const preference = 'silentsuite-external-calendar-sharing-v1:fingerprint-a'

function renderSettings() {
  return render(<><ExternalSharingPublisher /><ExternalSharingSetting /><ExternalSharingPage /></>)
}

beforeEach(() => {
  localStorage.clear()
  fixture.reconcile.mockReset()
  fixture.approve.mockClear()
  fixture.unapprove.mockClear()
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
    getCollectionType: () => uid === 'replica' ? 'silentsuite.replica' : 'etebase.vevent',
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
    'Share a calendar with a CalDAV app or booking service. Shared calendars are not end-to-end encrypted.',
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
  expect(fixture.unapprove).toHaveBeenCalledWith('share-1', expect.objectContaining({ account: fixture.account }))
})

it('uses only verified owned calendars, requires consent, then discards credentials that arrive after toggle-off', async () => {
  let finishCreate!: (result: Response) => void
  const pending = new Promise<Response>((resolve) => { finishCreate = resolve })
  const send = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    if (init?.method === 'POST') return pending
    if (new URL(String(url)).pathname.endsWith('/capability')) return Response.json({ enabled: true })
    if (new URL(String(url)).pathname.endsWith('/sources')) return Response.json({ sourceUids: ['owned', 'birthdays', 'replica'] })
    return Response.json({ grants: [] })
  })
  vi.stubGlobal('fetch', send)
  renderSettings()
  const toggle = screen.getByRole('switch', { name: toggleName })
  fireEvent.click(toggle)
  expect(localStorage.getItem(preference)).toBe('on')
  const personal = await screen.findByRole('option', { name: 'Personal calendar' })
  expect(screen.queryByRole('option', { name: 'shared' })).not.toBeInTheDocument()
  expect(screen.queryByRole('option', { name: 'birthdays' })).not.toBeInTheDocument()
  expect(screen.queryByRole('option', { name: 'replica' })).not.toBeInTheDocument()
  expect(send.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0)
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
  fireEvent.change(screen.getByLabelText('Calendar', { exact: true }), { target: { value: personal.getAttribute('value') } })
  fireEvent.change(screen.getByLabelText('Recipient label'), { target: { value: 'Synthetic recipient' } })
  fireEvent.change(screen.getByLabelText('Timezone for events without a timezone'), { target: { value: 'UTC' } })
  const submit = screen.getByRole('button', { name: 'Create share' })
  expect(submit).toBeDisabled()
  fireEvent.click(screen.getByRole('checkbox', { name: 'I confirm this calendar, recipient, access and timezone.' }))
  fireEvent.click(submit)
  await waitFor(() => expect(send.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1))
  const write = send.mock.calls.find(([, init]) => init?.method === 'POST')![1]!
  expect(JSON.parse(write.body as string)).toEqual({ sourceUid: 'owned', mode: 'full', zone: 'UTC', label: 'Synthetic recipient' })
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
  await screen.findByRole('option', { name: 'cal-a' })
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
  expect(fixture.approve).toHaveBeenCalledWith(expect.objectContaining({
    id: 'share-1', mode: 'scheduler', sources: [{ uid: 'cal-b', token: 'token-b', kind: 'events' }, { uid: 'cal-a', token: 'token-a', kind: 'events' }],
  }), expect.objectContaining({ account: fixture.account }))
})

it('ticks nothing when more than 8 calendars are eligible and allows at most 8', async () => {
  const uids = Array.from({ length: 9 }, (_, index) => `cal-${index + 1}`)
  useCalendars(uids)
  renderSettings()
  fireEvent.click(screen.getByRole('switch', { name: toggleName }))
  await screen.findByRole('option', { name: 'cal-1' })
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
  expect(screen.getByText('Personal, Work')).toBeInTheDocument()
  expect(screen.getByText('Scheduling access · Out of date')).toBeInTheDocument()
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
