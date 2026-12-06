import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { bumpAccountEpoch } from '@/app/lib/account-epoch'
import { ExternalSharingPublisher } from '@/app/lib/outbound-caldav/mount'
import { ExternalSharingSetting } from '@/app/lib/outbound-caldav/settings-entry'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import ExternalSharingPage from './page'

const fixture = vi.hoisted(() => ({
  source: vi.fn(), canWrite: vi.fn(() => true), getContents: vi.fn(),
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
  const { COLLECTION_TYPE_CALENDAR } = await import('../../../../../../packages/core/src/etebase/constants')
  const { parseBirthdayMarker } = await import('../../../../../../packages/core/src/birthdays/birthday-calendar')
  return { COLLECTION_TYPE_CALENDAR, parseBirthdayMarker }
})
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

it('makes no passive request while disabled, then lists and revokes an existing grant explicitly', async () => {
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
    ['/grants', 'GET'], ['/grants/share-1', 'DELETE'],
  ])
})

it('uses only verified owned calendars, requires consent, then discards credentials that arrive after toggle-off', async () => {
  let finishCreate!: (result: Response) => void
  const pending = new Promise<Response>((resolve) => { finishCreate = resolve })
  const send = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    if (init?.method === 'POST') return pending
    if (String(url).endsWith('/capability')) return Response.json({ enabled: true })
    if (String(url).endsWith('/sources')) return Response.json({ sourceUids: ['owned', 'birthdays', 'replica'] })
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
    'Your busy times will no longer be end-to-end encrypted. SilentSuite keeps your busy times and the bookings people make in readable form on its servers. Busy times can reveal your schedule.',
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
  expect(send.mock.calls.map(([url]) => String(url).split('/outbound-caldav')[1])).toEqual(['/capability'])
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
