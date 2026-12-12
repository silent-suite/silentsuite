import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { useBirthdayMarkerStore } from '@/app/lib/birthday-calendar/markers'
// Real core and the SDK it bundles; only the SDK account boundary below is faked.
import * as Etebase from '../../../../../../../packages/core/node_modules/etebase'
import {
  COLLECTION_TYPE_CALENDAR,
  COLLECTION_TYPE_CONTACTS,
  COLLECTION_TYPE_NOTES,
  COLLECTION_TYPE_TASKS,
  getPublicKeyFingerprint,
} from '@silentsuite/core'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { useEtebaseStore, type PendingCollectionInvite } from '@/app/stores/use-etebase-store'
import SharingSettingsPage from '../page'
import { distinctLabels } from '../sharing-model'

const toastStoreMock = vi.hoisted(() => ({ showErrorToast: vi.fn() }))

vi.mock('@/app/stores/use-toast-store', () => toastStoreMock)
vi.mock('@/app/lib/offline-queue', () => ({
  enqueue: vi.fn(async () => {}),
  getAll: vi.fn(async () => []),
  remove: vi.fn(async () => {}),
  removeItemMutations: vi.fn(async () => 0),
  isOfflineError: vi.fn(() => false),
}))
vi.mock('@/app/lib/secure-storage', () => ({
  secureGet: vi.fn(async () => null),
  secureSet: vi.fn(async () => {}),
  secureRemove: vi.fn(async () => {}),
  secureClear: vi.fn(async () => {}),
  migrateFromLocalStorage: vi.fn(async () => {}),
}))
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn(async () => {}) }) },
}))

type SharingType = 'calendar' | 'tasks' | 'contacts' | 'notes'

function sharingKey(seed: number) {
  return new Uint8Array(32).map((_, index) => (seed + index) & 0xff)
}

function bytes(value: unknown) {
  return Array.from(value as Uint8Array)
}

/** Real fingerprint text as Testing Library normalizes it. */
function displayedFingerprint(key: Uint8Array) {
  return getPublicKeyFingerprint(key).replace(/\s+/g, ' ').trim()
}

function page<T>(data: T[]) {
  return { data, done: true, iterator: null }
}

function incomingInvitation(overrides: Record<string, unknown> = {}) {
  return {
    uid: 'invite-1',
    version: 1,
    username: 'me@example.com',
    collection: 'remote-col',
    accessLevel: 2,
    signedEncryptionKey: new Uint8Array([5, 6, 7, 8]),
    fromUsername: 'friend@example.com',
    fromPubkey: sharingKey(70),
    ...overrides,
  }
}

/** Fake Etebase SDK account: every method the real core sharing wrappers call is a spy. */
function createSdkAccount(id: string, incoming: unknown[] = [], outgoing: unknown[] = []) {
  const invitationManager = {
    fetchUserProfile: vi.fn(),
    invite: vi.fn(async (..._args: unknown[]) => undefined),
    listIncoming: vi.fn(async () => page(incoming)),
    listOutgoing: vi.fn(async () => page(outgoing)),
    accept: vi.fn(async () => undefined),
    reject: vi.fn(async () => undefined),
    disinvite: vi.fn(async () => undefined),
  }
  const memberManager = {
    // A real member list of a collection you administer always includes you.
    list: vi.fn(async (_options?: unknown, _collection?: any) => page([{ username: 'me', accessLevel: 1 }] as unknown[])),
    remove: vi.fn(async (..._args: unknown[]) => undefined),
    leave: vi.fn(async () => undefined),
    modifyAccessLevel: vi.fn(async (..._args: unknown[]) => undefined),
  }
  const account = {
    id,
    user: { username: 'me', email: 'me@example.com' },
    getInvitationManager: () => invitationManager,
    getCollectionManager: () => ({
      // The collection is passed to list so a test can answer per collection.
      getMemberManager: (collection: any) => ({ ...memberManager, list: (options?: unknown) => memberManager.list(options, collection) }),
    }),
  }
  return { account, invitationManager, memberManager }
}

function adminCollection(type: SharingType, uid = `${type}-1`, name = `Team ${type}`, accessLevel = 1) {
  const collectionType = {
    calendar: COLLECTION_TYPE_CALENDAR,
    tasks: COLLECTION_TYPE_TASKS,
    contacts: COLLECTION_TYPE_CONTACTS,
    notes: COLLECTION_TYPE_NOTES,
  }[type]
  return {
    uid,
    accessLevel,
    getMeta: () => ({ name }),
    getCollectionType: () => collectionType,
  }
}

function emptyCollections() {
  return { calendar: [], tasks: [], contacts: [], notes: [], preferences: [] } as Record<string, unknown[]>
}

type CollectionsByType = Partial<Record<SharingType, unknown[]>>

// Real store actions, captured once so each test can wrap them afresh.
const realPrepare = useEtebaseStore.getState().prepareCollectionInvite
const realDiscard = useEtebaseStore.getState().discardCollectionInvite
const realConfirm = useEtebaseStore.getState().confirmCollectionInvite

/** Records every token the page prepares and every token it discards, around the real store actions. */
function trackInviteTokens() {
  const prepared: PendingCollectionInvite[] = []
  const discarded = vi.fn((pending: PendingCollectionInvite) => realDiscard(pending))
  useEtebaseStore.setState({
    prepareCollectionInvite: async (...args: Parameters<typeof realPrepare>) => {
      const pending = await realPrepare(...args)
      if (pending) prepared.push(pending)
      return pending
    },
    discardCollectionInvite: discarded,
  })
  return { prepared, discarded }
}

function setupCollections(
  byType: CollectionsByType,
  options: {
    incoming?: unknown[]
    outgoing?: unknown[]
    members?: Record<string, unknown[]>
    /** Runs before the first render, to defer or fail the page's first reads. */
    before?: (sdk: ReturnType<typeof createSdkAccount>) => void
  } = {},
) {
  const sdk = createSdkAccount('account-1', options.incoming, options.outgoing)
  if (options.members) {
    const members = options.members
    sdk.memberManager.list.mockImplementation(async (_options, collection) => page(members[collection?.uid] ?? []))
  }
  const collections = emptyCollections()
  Object.assign(collections, byType)
  useEtebaseStore.setState({
    account: sdk.account as any,
    collections: collections as any,
    accountFingerprint: 'account-1-fp',
    reconcileCollections: vi.fn(async () => {}),
  })
  const tokens = trackInviteTokens()
  options.before?.(sdk)
  // A loaded session: this account's Birthdays markers have been read (none marked).
  useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: 'account-1-fp', activeIds: [], retiredIds: [] } })
  const view = renderWithIntl(<SharingSettingsPage />)
  return { ...sdk, ...tokens, view }
}

function setupPage(type: SharingType = 'calendar', incoming: unknown[] = []) {
  const collection = adminCollection(type)
  return { ...setupCollections({ [type]: [collection] }, { incoming }), collection }
}

function switchAccount() {
  const next = createSdkAccount('account-2')
  act(() => {
    bumpAccountEpoch()
    useEtebaseStore.setState({ account: next.account as any, accountFingerprint: 'account-2-fp' })
  })
  return next
}

/** Opens a collection's dialog from its row, expanding "Not shared" when the row is there. */
async function openCollection(name = 'Team calendar') {
  const rowName = new RegExp(`^${name}`)
  // Rows appear once who has access is known, either under Shared or under the collapsed Not shared.
  const found = await waitFor(() => {
    const target = screen.queryByRole('button', { name: rowName }) ?? screen.queryByRole('button', { name: /^Not shared/ })
    if (!target) throw new Error(`No row for ${name} yet`)
    return target
  })
  if (found.getAttribute('aria-expanded') === 'false') fireEvent.click(found)
  fireEvent.click(await screen.findByRole('button', { name: rowName }))
  return screen.findByRole('dialog', { name: new RegExp(`^${name} · `) })
}

function startInvite(username = 'friend@example.com', access = 'readWrite') {
  fireEvent.change(screen.getByLabelText('Username or email'), { target: { value: username } })
  fireEvent.change(screen.getByLabelText('Access'), { target: { value: access } })
  const inviteButton = screen.getByRole('button', { name: 'Invite' })
  inviteButton.focus()
  fireEvent.click(inviteButton)
  return inviteButton
}

const FINGERPRINT_DIALOG = { name: 'Verify security fingerprint' }

function inviteDialog() {
  return screen.findByRole('dialog', FINGERPRINT_DIALOG)
}

function queryInviteDialog() {
  return screen.queryByRole('dialog', FINGERPRINT_DIALOG)
}

beforeAll(async () => {
  await Etebase.ready
})

beforeEach(() => {
  toastStoreMock.showErrorToast.mockReset()
  useBirthdayMarkerStore.setState({ snapshot: null })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('SharingSettingsPage invite fingerprint confirmation', () => {
  it.each(['calendar', 'tasks', 'contacts', 'notes'] as const)('shows the fetched %s recipient fingerprint and sends only after confirmation', async (type) => {
    const key = sharingKey(11)
    const { account, invitationManager, collection } = setupPage(type)
    invitationManager.fetchUserProfile.mockResolvedValueOnce({ pubkey: key })

    await openCollection(`Team ${type}`)
    startInvite()
    const dialog = await inviteDialog()

    expect(within(dialog).getByText(displayedFingerprint(key))).toBeInTheDocument()
    expect(within(dialog).getByText(`Sharing Team ${type} with friend@example.com as Read/write.`)).toBeInTheDocument()
    expect(within(dialog).getByText(/Settings → Security → Account fingerprint/)).toBeInTheDocument()
    expect(within(dialog).getByText(/username is supplied by the server and is not verified/i)).toBeInTheDocument()
    expect(invitationManager.fetchUserProfile).toHaveBeenCalledWith('friend@example.com')
    expect(invitationManager.invite).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }))

    fireEvent.click(within(dialog).getByRole('button', { name: 'Fingerprint matches, send invitation' }))

    await screen.findByText(`Shared Team ${type} with friend@example.com.`)
    expect(invitationManager.fetchUserProfile).toHaveBeenCalledTimes(1)
    expect(invitationManager.invite).toHaveBeenCalledTimes(1)
    const [calledCollection, calledUsername, calledKey, calledAccess] = invitationManager.invite.mock.calls[0] as unknown[]
    expect(useEtebaseStore.getState().account).toBe(account)
    expect(calledCollection).toBe(collection)
    expect(calledUsername).toBe('friend@example.com')
    expect(calledKey).not.toBe(key)
    expect(bytes(calledKey)).toEqual(bytes(key))
    expect(displayedFingerprint(calledKey as Uint8Array)).toBe(within(dialog).getByText(displayedFingerprint(key)).textContent?.replace(/\s+/g, ' ').trim())
    expect(calledAccess).toBe(Etebase.CollectionAccessLevel.ReadWrite)
    expect(queryInviteDialog()).toBeNull()
  })

  it('focuses Cancel in the same commit that shows the dialog, even when React yields before passive effects', async () => {
    const { invitationManager } = setupPage()
    invitationManager.fetchUserProfile.mockResolvedValueOnce({ pubkey: sharingKey(17) })
    await openCollection()
    let focusedWhenShown: Element | null | undefined
    const observer = new MutationObserver(() => {
      if (focusedWhenShown === undefined && queryInviteDialog()) focusedWhenShown = document.activeElement
    })
    observer.observe(document.body, { childList: true, subtree: true })
    // Every clock read overruns React's 5ms scheduler slice, as on a loaded runner, so work after the commit is deferred to a later task.
    let clock = performance.now()
    const now = vi.spyOn(performance, 'now').mockImplementation(() => (clock += 10))

    try {
      startInvite()
      const dialog = await inviteDialog()

      expect(focusedWhenShown).toBe(within(dialog).getByRole('button', { name: 'Cancel' }))
      expect(invitationManager.invite).not.toHaveBeenCalled()
    } finally {
      now.mockRestore()
      observer.disconnect()
    }
  })

  it.each([
    ['Cancel', (dialog: HTMLElement) => fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))],
    ['Escape', (dialog: HTMLElement) => fireEvent.keyDown(dialog, { key: 'Escape' })],
    ['backdrop', () => fireEvent.mouseDown(screen.getByTestId('sharing-dialog-backdrop'))],
  ])('sends nothing when the dialog is dismissed with %s and restores focus', async (_label, dismiss) => {
    const { invitationManager, prepared } = setupPage()
    invitationManager.fetchUserProfile.mockResolvedValueOnce({ pubkey: sharingKey(12) })
    await openCollection()
    const inviteButton = startInvite()
    const dialog = await inviteDialog()

    dismiss(dialog)

    await waitFor(() => expect(queryInviteDialog()).toBeNull())
    expect(document.activeElement).toBe(inviteButton)
    // Escape closes only the fingerprint dialog, not the collection dialog under it.
    expect(screen.getByRole('dialog', { name: /^Team calendar · / })).toBeInTheDocument()
    expect(await realConfirm(prepared[0])).toBe(false)
    expect(invitationManager.invite).not.toHaveBeenCalled()
    expect(screen.queryByText(/^Shared /)).toBeNull()
  })

  it('sends one invitation when confirm is double-clicked', async () => {
    let release!: () => void
    const { invitationManager } = setupPage()
    invitationManager.fetchUserProfile.mockResolvedValueOnce({ pubkey: sharingKey(13) })
    invitationManager.invite.mockImplementationOnce(() => new Promise<undefined>((resolve) => { release = () => resolve(undefined) }))
    await openCollection()
    startInvite()
    const dialog = await inviteDialog()
    const confirm = within(dialog).getByRole('button', { name: 'Fingerprint matches, send invitation' })

    fireEvent.click(confirm)
    fireEvent.click(confirm)
    await waitFor(() => expect(invitationManager.invite).toHaveBeenCalledTimes(1))
    // While the send is pending both buttons are disabled; focus stays on the dialog itself.
    expect(confirm).toBeDisabled()
    expect(document.activeElement).toBe(dialog)
    await act(async () => { release() })

    await screen.findByText('Shared Team calendar with friend@example.com.')
    expect(invitationManager.invite).toHaveBeenCalledTimes(1)
    expect(bytes(invitationManager.invite.mock.calls[0][2])).toEqual(bytes(sharingKey(13)))
  })

  it('closes the pending invite without sending when the username, access, collection, or account changes', async () => {
    const { invitationManager } = setupPage()
    invitationManager.fetchUserProfile.mockResolvedValue({ pubkey: sharingKey(14) })

    await openCollection()
    startInvite()
    await inviteDialog()
    fireEvent.change(screen.getByLabelText('Username or email'), { target: { value: 'other@example.com' } })
    await waitFor(() => expect(queryInviteDialog()).toBeNull())

    startInvite()
    await inviteDialog()
    fireEvent.change(screen.getByLabelText('Access'), { target: { value: 'admin' } })
    await waitFor(() => expect(queryInviteDialog()).toBeNull())

    startInvite()
    await inviteDialog()
    act(() => {
      useEtebaseStore.setState({ collections: emptyCollections() as any })
    })
    await waitFor(() => expect(queryInviteDialog()).toBeNull())

    const replacement = adminCollection('calendar')
    act(() => {
      useEtebaseStore.setState({ collections: { ...emptyCollections(), calendar: [replacement] } as any })
    })
    await openCollection()
    startInvite()
    await inviteDialog()
    const next = switchAccount()
    await waitFor(() => expect(queryInviteDialog()).toBeNull())

    expect(invitationManager.fetchUserProfile).toHaveBeenCalledTimes(4)
    expect(invitationManager.invite).not.toHaveBeenCalled()
    expect(next.invitationManager.invite).not.toHaveBeenCalled()
    expect(screen.queryByText(/^Shared /)).toBeNull()
  })

  it('refuses to share with your own account before fetching any key', async () => {
    const { invitationManager } = setupPage()
    await openCollection()

    startInvite('ME@example.com')

    expect(await screen.findByText('You can’t share with your own account.')).toBeInTheDocument()
    expect(invitationManager.fetchUserProfile).not.toHaveBeenCalled()
    expect(queryInviteDialog()).toBeNull()
  })

  describe('#738 a managed Birthdays calendar cannot be shared', () => {
    const markManaged = (uids: string[]) => act(() => {
      useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: 'account-1-fp', activeIds: uids, retiredIds: [] } })
    })
    afterEach(() => useBirthdayMarkerStore.setState({ snapshot: null }))

    it('lists an active Birthdays calendar under Not shared as not shareable, and keeps it out of the share checklist', async () => {
      const sdk = createSdkAccount('account-1')
      const collections = emptyCollections()
      collections.calendar = [adminCollection('calendar'), { uid: 'bday-1', accessLevel: 1, getMeta: () => ({ name: 'Birthdays' }) }]
      useEtebaseStore.setState({ account: sdk.account as any, collections: collections as any, accountFingerprint: 'account-1-fp', reconcileCollections: vi.fn(async () => {}) })
      useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: 'account-1-fp', activeIds: ['bday-1'], retiredIds: [] } })
      renderWithIntl(<SharingSettingsPage />)

      fireEvent.click(await screen.findByRole('button', { name: 'Not shared (2)' }))
      expect(screen.getByRole('button', { name: /^Team calendar/ })).toHaveTextContent('Only you')
      expect(screen.getByRole('button', { name: /^Birthdays/ })).toHaveTextContent('Generated from your contacts · can’t be shared')
      // Only the ordinary calendar's members are read.
      expect(sdk.memberManager.list).toHaveBeenCalledTimes(1)

      const dialog = await openCollection('Birthdays')
      expect(within(dialog).getByText(/birthdays calendar is generated from your contacts and can’t be shared/i)).toBeInTheDocument()
      expect(within(dialog).queryByLabelText('Username or email')).toBeNull()
      expect(within(dialog).queryByRole('button', { name: 'Invite' })).toBeNull()
      fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))

      fireEvent.click(screen.getByRole('button', { name: 'Share' }))
      const share = await screen.findByRole('dialog', { name: 'Share' })
      expect(within(share).getByRole('checkbox', { name: 'Team calendar' })).toBeInTheDocument()
      expect(within(share).queryByText('Birthdays')).toBeNull()
    })

    it('lists no row for a retired Birthdays calendar; an ordinary calendar named "Birthdays" stays shareable', async () => {
      const sdk = createSdkAccount('account-1')
      const collections = emptyCollections()
      collections.calendar = [
        { uid: 'cal-named', accessLevel: 1, getMeta: () => ({ name: 'Birthdays' }) },
        { uid: 'bday-old', accessLevel: 1, getMeta: () => ({ name: 'Old Birthdays' }) },
      ]
      useEtebaseStore.setState({ account: sdk.account as any, collections: collections as any, accountFingerprint: 'account-1-fp', reconcileCollections: vi.fn(async () => {}) })
      useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: 'account-1-fp', activeIds: [], retiredIds: ['bday-old'] } })
      renderWithIntl(<SharingSettingsPage />)

      fireEvent.click(await screen.findByRole('button', { name: 'Not shared (1)' }))
      expect(screen.queryByText('Old Birthdays')).toBeNull()
      expect(screen.getByText('Birthdays')).toBeInTheDocument()
    })

    it('on a fresh login never shows a retired calendar; an ordinary calendar appears once markers are read', async () => {
      const sdk = createSdkAccount('account-1')
      const collections = emptyCollections()
      collections.calendar = [
        { uid: 'bday-old', accessLevel: 1, getMeta: () => ({ name: 'Old Birthdays' }) },
        { uid: 'cal-named', accessLevel: 1, getMeta: () => ({ name: 'Birthdays' }) },
      ]
      // Discovery is published before the marker read; the saved list knows neither calendar.
      useEtebaseStore.setState({ account: sdk.account as any, collections: collections as any, accountFingerprint: 'account-1-fp', reconcileCollections: vi.fn(async () => {}) })
      renderWithIntl(<SharingSettingsPage />)
      expect(screen.queryByText('Old Birthdays')).toBeNull()
      expect(screen.queryByText('Birthdays')).toBeNull()
      expect(screen.queryByRole('button', { name: /^Not shared/ })).toBeNull()

      act(() => {
        useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: 'account-1-fp', activeIds: [], retiredIds: ['bday-old'] } })
      })
      fireEvent.click(await screen.findByRole('button', { name: 'Not shared (1)' }))
      expect(screen.queryByText('Old Birthdays')).toBeNull()
      expect(screen.getByText('Birthdays')).toBeInTheDocument()
    })

    it('sends nothing when the selected calendar becomes managed while its recipient key is fetched', async () => {
      let release!: (value: unknown) => void
      const { invitationManager, prepared } = setupPage()
      invitationManager.fetchUserProfile.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
      await openCollection()
      startInvite()
      await waitFor(() => expect(invitationManager.fetchUserProfile).toHaveBeenCalledTimes(1))

      markManaged(['calendar-1'])
      await act(async () => { release({ pubkey: sharingKey(21) }) })

      expect(queryInviteDialog()).toBeNull()
      expect(prepared).toHaveLength(1)
      expect(await realConfirm(prepared[0])).toBe(false)
      expect(invitationManager.invite).not.toHaveBeenCalled()
    })

    it('sends nothing when the calendar becomes managed after the fingerprint dialog is shown', async () => {
      const { invitationManager } = setupPage()
      invitationManager.fetchUserProfile.mockResolvedValueOnce({ pubkey: sharingKey(22) })
      await openCollection()
      startInvite()
      const dialog = await inviteDialog()

      markManaged(['calendar-1'])
      const confirm = within(dialog).queryByRole('button', { name: 'Fingerprint matches, send invitation' })
      if (confirm) fireEvent.click(confirm)
      await act(async () => {})

      expect(invitationManager.invite).not.toHaveBeenCalled()
      expect(screen.queryByText(/^Shared /)).toBeNull()
    })
  })

  it('ends the invite and shows no error when its collection disappears during the lookup', async () => {
    let reject!: (error: Error) => void
    const { invitationManager } = setupPage()
    invitationManager.fetchUserProfile.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail }))
    await openCollection()
    startInvite()
    await waitFor(() => expect(invitationManager.fetchUserProfile).toHaveBeenCalledTimes(1))

    act(() => {
      useEtebaseStore.setState({ collections: emptyCollections() as any })
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    // A new collection can be invited to straight away: the old attempt no longer blocks it.
    act(() => {
      useEtebaseStore.setState({ collections: { ...emptyCollections(), calendar: [adminCollection('calendar', 'calendar-2', 'Other')] } as any })
    })
    await act(async () => { reject(new Error('lookup failed')) })

    expect(toastStoreMock.showErrorToast).not.toHaveBeenCalled()
    expect(screen.queryByText(/Could not get the security key|Nothing was sent/)).toBeNull()
    invitationManager.fetchUserProfile.mockResolvedValueOnce({ pubkey: sharingKey(19) })
    await openCollection('Other')
    startInvite()
    expect(await inviteDialog()).toBeInTheDocument()
    expect(invitationManager.invite).not.toHaveBeenCalled()
  })

  it('shows no dialog when the account switches before the profile fetch resolves', async () => {
    let release!: (value: unknown) => void
    const { invitationManager } = setupPage()
    invitationManager.fetchUserProfile.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
    await openCollection()
    startInvite()
    await waitFor(() => expect(invitationManager.fetchUserProfile).toHaveBeenCalledTimes(1))

    const next = switchAccount()
    await act(async () => { release({ pubkey: sharingKey(15) }) })

    expect(queryInviteDialog()).toBeNull()
    expect(invitationManager.invite).not.toHaveBeenCalled()
    expect(next.invitationManager.invite).not.toHaveBeenCalled()
    expect(toastStoreMock.showErrorToast).not.toHaveBeenCalled()
  })

  it('re-fetches the key on retry after a failed lookup', async () => {
    const { invitationManager } = setupPage()
    invitationManager.fetchUserProfile
      .mockRejectedValueOnce(new Error('lookup failed'))
      .mockResolvedValueOnce({ pubkey: sharingKey(16) })

    await openCollection()
    startInvite()
    // The page reports the failure itself; the store's global toast stays quiet.
    await screen.findByText('Nothing was sent. Could not get the security key for friend@example.com to share Team calendar. Check the username and try again.')
    expect(toastStoreMock.showErrorToast).not.toHaveBeenCalled()
    expect(queryInviteDialog()).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Invite' }))
    const dialog = await inviteDialog()
    expect(within(dialog).getByText(displayedFingerprint(sharingKey(16)))).toBeInTheDocument()
    expect(invitationManager.fetchUserProfile).toHaveBeenCalledTimes(2)
    expect(invitationManager.invite).not.toHaveBeenCalled()
  })
})

/**
 * Starts an invite and changes a form field in the microtask right after the dialog commit,
 * before React's deferred effects task. Returns the field value read straight after the change.
 */
async function changeFieldAsDialogCommits(field: () => HTMLInputElement | HTMLSelectElement, value: string) {
  // Every scheduler slice looks overrun, so the dialog commit yields before its passive effects run.
  let clock = performance.now()
  const now = vi.spyOn(performance, 'now').mockImplementation(() => (clock += 10))
  let observer: MutationObserver | undefined
  try {
    const changed = new Promise<string>((resolve) => {
      observer = new MutationObserver(() => {
        if (!queryInviteDialog()) return
        observer?.disconnect()
        const target = field()
        fireEvent.change(target, { target: { value } })
        resolve(target.value)
      })
      observer.observe(document.body, { childList: true, subtree: true })
    })
    startInvite()
    return await changed
  } finally {
    observer?.disconnect()
    now.mockRestore()
  }
}

describe('SharingSettingsPage invite field', () => {
  it('labels the recipient field and keeps Invite disabled until it has a value', async () => {
    const { invitationManager } = setupPage()
    await openCollection()

    const field = screen.getByLabelText('Username or email')
    expect(field).toHaveValue('')
    expect(field).toHaveAttribute('placeholder', 'e.g. friend@example.com')
    expect(screen.getByLabelText('Access')).toHaveValue('readOnly')
    expect(screen.getByText('You’ll compare security fingerprints before the invite is sent.')).toBeInTheDocument()
    const inviteButton = screen.getByRole('button', { name: 'Invite' })
    expect(inviteButton).toBeDisabled()

    fireEvent.change(field, { target: { value: '   ' } })
    expect(inviteButton).toBeDisabled()
    fireEvent.click(inviteButton)
    expect(invitationManager.fetchUserProfile).not.toHaveBeenCalled()

    fireEvent.change(field, { target: { value: 'friend@example.com' } })
    expect(inviteButton).toBeEnabled()

    fireEvent.change(field, { target: { value: '' } })
    expect(inviteButton).toBeDisabled()
  })
})

describe('SharingSettingsPage focus', () => {
  it('keeps focus in the collection dialog when the control that opened the fingerprint dialog is disabled', async () => {
    const { invitationManager } = setupPage()
    invitationManager.fetchUserProfile.mockResolvedValueOnce({ pubkey: sharingKey(18) })
    const sheet = await openCollection()
    const inviteButton = startInvite()
    const dialog = await inviteDialog()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Fingerprint matches, send invitation' }))
    await screen.findByText('Shared Team calendar with friend@example.com.')

    expect(inviteButton).toBeDisabled()
    await waitFor(() => expect(document.activeElement).toBe(sheet))
    // Tab from the dialog itself moves to its first control, still inside it.
    fireEvent.keyDown(sheet, { key: 'Tab' })
    expect(document.activeElement).toBe(within(sheet).getByRole('button', { name: 'Close' }))
  })
})

describe('SharingSettingsPage invite form input as the dialog commits', () => {
  it.each([
    ['access selection', () => screen.getByLabelText('Access') as HTMLSelectElement, 'admin'],
    ['username', () => screen.getByLabelText('Username or email') as HTMLInputElement, 'other@example.com'],
  ] as const)('keeps the %s chosen as the dialog commits and closes the pending invite', async (_label, field, value) => {
    const { invitationManager } = setupPage()
    invitationManager.fetchUserProfile.mockResolvedValueOnce({ pubkey: sharingKey(17) })
    await openCollection()

    expect(await changeFieldAsDialogCommits(field, value)).toBe(value)

    expect(field()).toHaveValue(value)
    await waitFor(() => expect(queryInviteDialog()).toBeNull())
    expect(field()).toHaveValue(value)
    expect(invitationManager.fetchUserProfile).toHaveBeenCalledTimes(1)
    expect(invitationManager.invite).not.toHaveBeenCalled()
    expect(screen.queryByText(/^Shared /)).toBeNull()
  })
})

describe('SharingSettingsPage overview', () => {
  it('groups shared collections by type, counts pending invites and shared-with-you, and keeps Not shared collapsed', async () => {
    setupCollections({
      calendar: [adminCollection('calendar', 'cal-a', 'Work'), adminCollection('calendar', 'cal-b', 'Team')],
      contacts: [adminCollection('contacts', 'con-a', 'Family', 2)],
      tasks: [adminCollection('tasks', 'task-a', 'Chores')],
      notes: [adminCollection('notes', 'note-a', 'Journal')],
    }, {
      members: {
        'cal-a': [{ username: 'me', accessLevel: 1 }, { username: 'anna', accessLevel: 2 }],
        'cal-b': [{ username: 'me', accessLevel: 1 }],
        'task-a': [{ username: 'me', accessLevel: 1 }],
        'note-a': [
          { username: 'me', accessLevel: 1 },
          { username: 'anna', accessLevel: 0 },
          { username: 'ben', accessLevel: 0 },
          { username: 'carl', accessLevel: 2 },
        ],
      },
      outgoing: [
        { uid: 'out-1', collection: 'cal-b', username: 'ben', accessLevel: 0 },
        { uid: 'out-2', collection: 'note-a', username: 'dave', accessLevel: 0 },
      ],
    })

    expect(await screen.findByText('anna, ben +1 more · 1 invite pending')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Work/ })).toHaveTextContent('Workanna')
    expect(screen.getByRole('button', { name: /^Team/ })).toHaveTextContent('ben (invite pending)')
    expect(screen.getByRole('button', { name: /^Family/ })).toHaveTextContent('Shared with you · Read/write')
    for (const label of ['Calendars', 'Address books', 'Notebooks']) expect(screen.getByText(label)).toBeInTheDocument()
    expect(screen.queryByText('Task lists')).toBeNull()

    const notShared = screen.getByRole('button', { name: 'Not shared (1)' })
    expect(notShared).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Chores')).toBeNull()
    fireEvent.click(notShared)
    expect(notShared).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('button', { name: /^Chores/ })).toHaveTextContent('Only you')
    expect(screen.getByText('Task lists')).toBeInTheDocument()
  })

  it('shows a collection whose members could not be read under Shared, never as "Only you", and retries from its dialog', async () => {
    const { memberManager } = setupCollections({ calendar: [adminCollection('calendar', 'cal-a', 'Work')] })
    // The store answers a failed member load with an empty list.
    memberManager.list.mockResolvedValueOnce(page([]))

    const row = await screen.findByRole('button', { name: /^Work/ })
    expect(row).toHaveTextContent('Couldn’t check who has access')
    expect(screen.queryByRole('button', { name: /^Not shared/ })).toBeNull()
    expect(screen.queryByText('Only you')).toBeNull()
    expect(screen.queryByText('Nothing shared yet.')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Share' }))
    const share = await screen.findByRole('dialog', { name: 'Share' })
    fireEvent.change(within(share).getByLabelText('Share with'), { target: { value: 'anna' } })
    expect(within(share).getByRole('checkbox', { name: 'Work' })).toBeEnabled()
    expect(within(share).queryByText('already shared')).toBeNull()
    fireEvent.click(within(share).getByRole('button', { name: 'Cancel' }))

    const dialog = await openCollection('Work')
    expect(within(dialog).getByText('Couldn’t check who else has access.')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Retry' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    expect(await screen.findByRole('button', { name: 'Not shared (1)' })).toBeInTheDocument()
    expect(screen.queryByText('Couldn’t check who has access')).toBeNull()
  })

  it('claims "Only you" only once sent invitations are read, even when members load first', async () => {
    let releaseOutgoing!: (value: unknown) => void
    const sdk = setupCollections({ calendar: [adminCollection('calendar', 'cal-a', 'Work')] }, {
      before: (account) => account.invitationManager.listOutgoing.mockImplementationOnce(() => new Promise((resolve) => { releaseOutgoing = resolve })),
    })
    await waitFor(() => expect(sdk.memberManager.list).toHaveBeenCalledTimes(1))
    await act(async () => {})

    expect(screen.getByText('Checking who has access…')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Not shared/ })).toBeNull()
    expect(screen.queryByText('Nothing shared yet.')).toBeNull()

    await act(async () => { releaseOutgoing(page([{ uid: 'out-1', collection: 'cal-a', username: 'ben', accessLevel: 0 }])) })
    expect(await screen.findByRole('button', { name: /^Work/ })).toHaveTextContent('ben (invite pending)')
    expect(screen.queryByRole('button', { name: /^Not shared/ })).toBeNull()
  })

  it('treats a failed read of sent invitations as unknown until a refresh succeeds', async () => {
    setupCollections({ calendar: [adminCollection('calendar', 'cal-a', 'Work')] }, {
      before: (account) => account.invitationManager.listOutgoing.mockRejectedValueOnce(new Error('offline')),
    })

    expect(await screen.findByRole('button', { name: /^Work/ })).toHaveTextContent('Couldn’t check who has access')
    expect(screen.queryByRole('button', { name: /^Not shared/ })).toBeNull()
    expect(screen.queryByText('Nothing shared yet.')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByRole('button', { name: 'Not shared (1)' })).toBeInTheDocument()
  })

  it('keeps your own pending invites cancellable on a collection where you are no longer admin', async () => {
    const { invitationManager } = setupCollections({ contacts: [adminCollection('contacts', 'con-a', 'Family', 0)] }, {
      outgoing: [{ uid: 'out-1', collection: 'con-a', username: 'ben', accessLevel: 0 }],
    })
    const dialog = await openCollection('Family')

    expect(await within(dialog).findByText('Invites you sent')).toBeInTheDocument()
    expect(within(dialog).getByText('ben').parentElement).toHaveTextContent('ben · Invited · Read-only')
    expect(within(dialog).queryByLabelText(/^Access for/)).toBeNull()
    expect(within(dialog).queryByRole('button', { name: /^Remove/ })).toBeNull()
    expect(within(dialog).queryByLabelText('Username or email')).toBeNull()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel invite for ben' }))
    await screen.findByText('Cancelled the invite for ben to Family.')
    expect(invitationManager.disinvite).toHaveBeenCalledTimes(1)
  })

  it('keeps Refresh busy for the new account while an old account read finishes', async () => {
    let releaseOld!: (value: unknown) => void
    setupCollections({ calendar: [adminCollection('calendar', 'cal-a', 'Work')] }, {
      before: (account) => account.invitationManager.listIncoming.mockImplementationOnce(() => new Promise((resolve) => { releaseOld = resolve })),
    })
    const refresh = () => screen.getByRole('button', { name: 'Refresh' })
    expect(refresh()).toBeDisabled()
    await waitFor(() => expect(releaseOld).toBeTypeOf('function'))

    let releaseNew!: (value: unknown) => void
    const next = createSdkAccount('account-2')
    next.invitationManager.listIncoming.mockImplementationOnce(() => new Promise((resolve) => { releaseNew = resolve }))
    act(() => {
      bumpAccountEpoch()
      useEtebaseStore.setState({ account: next.account as any, accountFingerprint: 'account-2-fp' })
    })
    expect(refresh()).toBeDisabled()
    await waitFor(() => expect(releaseNew).toBeTypeOf('function'))

    await act(async () => { releaseOld(page([])) })
    expect(refresh()).toBeDisabled()

    await act(async () => { releaseNew(page([])) })
    await waitFor(() => expect(refresh()).toBeEnabled())
  })

  it('shows the empty state with a Share button when nothing is shared', async () => {
    setupPage()
    expect(await screen.findByText('Nothing shared yet.')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Share' })).toHaveLength(1)
  })

  it('opens a shared-with-you collection with Leave and no member controls', async () => {
    const { memberManager } = setupCollections({ contacts: [adminCollection('contacts', 'con-a', 'Family', 0)] })
    const dialog = await openCollection('Family')
    expect(within(dialog).getByText('Shared with you · Read-only. Only its admins can change who has access.')).toBeInTheDocument()
    expect(within(dialog).queryByLabelText('Username or email')).toBeNull()
    expect(memberManager.list).not.toHaveBeenCalled()

    vi.spyOn(window, 'confirm').mockReturnValueOnce(true)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Leave' }))
    await screen.findByText('Left Family.')
    expect(memberManager.leave).toHaveBeenCalledTimes(1)
  })
})

describe('SharingSettingsPage people with access', () => {
  function setupMember() {
    return setupCollections({ calendar: [adminCollection('calendar', 'cal-a', 'Work')] }, {
      members: { 'cal-a': [{ username: 'me', accessLevel: 1 }, { username: 'anna', accessLevel: 0 }] },
      outgoing: [{ uid: 'out-1', collection: 'cal-a', username: 'ben', accessLevel: 2 }],
    })
  }

  it('lists you, members and pending invites', async () => {
    setupMember()
    const dialog = await openCollection('Work')
    await within(dialog).findByText('anna')
    expect(within(dialog).getByText('You')).toBeInTheDocument()
    expect(within(dialog).getByLabelText('Access for anna')).toHaveValue('readOnly')
    expect(within(dialog).queryByLabelText('Access for me')).toBeNull()
    expect(within(dialog).getByText('ben').parentElement).toHaveTextContent('ben · Invited · Read/write')
    expect(within(dialog).getByRole('button', { name: 'Cancel invite for ben' })).toBeInTheDocument()
  })

  it('applies an access change on select, and asks before making someone an admin', async () => {
    const { memberManager } = setupMember()
    const dialog = await openCollection('Work')
    const select = await within(dialog).findByLabelText('Access for anna')

    fireEvent.change(select, { target: { value: 'readWrite' } })
    await screen.findByText('anna can now edit Work.')
    expect(memberManager.modifyAccessLevel).toHaveBeenCalledTimes(1)
    expect(memberManager.modifyAccessLevel).toHaveBeenLastCalledWith('anna', Etebase.CollectionAccessLevel.ReadWrite)
    await waitFor(() => expect(within(dialog).getByLabelText('Access for anna')).toBeEnabled())

    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false)
    fireEvent.change(within(dialog).getByLabelText('Access for anna'), { target: { value: 'admin' } })
    expect(confirm).toHaveBeenCalledWith('Make anna an admin of Work? Admins can invite and remove people, including you.')
    expect(memberManager.modifyAccessLevel).toHaveBeenCalledTimes(1)
    expect(within(dialog).getByLabelText('Access for anna')).toHaveValue('readOnly')

    confirm.mockReturnValueOnce(true)
    fireEvent.change(within(dialog).getByLabelText('Access for anna'), { target: { value: 'admin' } })
    await screen.findByText('anna is now an admin of Work.')
    expect(memberManager.modifyAccessLevel).toHaveBeenCalledTimes(2)
    expect(memberManager.modifyAccessLevel).toHaveBeenLastCalledWith('anna', Etebase.CollectionAccessLevel.Admin)
  })

  it('never lets an older member read overwrite a newer one', async () => {
    const members: Record<string, unknown[]> = { 'cal-a': [{ username: 'me', accessLevel: 1 }, { username: 'anna', accessLevel: 0 }] }
    const sdk = setupCollections({ calendar: [adminCollection('calendar', 'cal-a', 'Work')] }, { members })
    const dialog = await openCollection('Work')
    await within(dialog).findByLabelText('Access for anna')

    // A Refresh read starts first and finishes last, with the old access.
    let releaseOld!: () => void
    const stale = page([{ username: 'me', accessLevel: 1 }, { username: 'anna', accessLevel: 0 }])
    sdk.memberManager.list.mockImplementationOnce(() => new Promise((resolve) => { releaseOld = () => resolve(stale) }))
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(sdk.memberManager.list).toHaveBeenCalledTimes(2))

    members['cal-a'] = [{ username: 'me', accessLevel: 1 }, { username: 'anna', accessLevel: 2 }]
    fireEvent.change(within(dialog).getByLabelText('Access for anna'), { target: { value: 'readWrite' } })
    await screen.findByText('anna can now edit Work.')
    await waitFor(() => expect(within(dialog).getByLabelText('Access for anna')).toBeEnabled())
    expect(within(dialog).getByLabelText('Access for anna')).toHaveValue('readWrite')

    await act(async () => { releaseOld() })
    expect(within(dialog).getByLabelText('Access for anna')).toHaveValue('readWrite')
  })

  it('warns that removing does not revoke a key already received', async () => {
    const { memberManager } = setupMember()
    const dialog = await openCollection('Work')
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(true)

    fireEvent.click(await within(dialog).findByRole('button', { name: 'Remove anna' }))

    expect(confirm).toHaveBeenCalledWith('Remove anna from Work? Removing someone does not revoke a key they already received.')
    await screen.findByText('Removed anna from Work.')
    expect(memberManager.remove).toHaveBeenCalledWith('anna')
  })
})

describe('SharingSettingsPage share several collections', () => {
  const work = () => adminCollection('calendar', 'cal-a', 'Work')
  const family = () => adminCollection('contacts', 'con-a', 'Family')
  const chores = () => adminCollection('tasks', 'task-a', 'Chores')

  function setupThree() {
    const collections = { calendar: [work()], contacts: [family()], tasks: [chores()] }
    return { ...setupCollections(collections), collections }
  }

  async function chooseThree(username = 'anna') {
    fireEvent.click(await screen.findByRole('button', { name: 'Share' }))
    const share = await screen.findByRole('dialog', { name: 'Share' })
    const cont = within(share).getByRole('button', { name: 'Continue' })
    expect(cont).toBeDisabled()
    fireEvent.change(within(share).getByLabelText('Share with'), { target: { value: username } })
    expect(within(share).getByLabelText('Access')).toHaveValue('readOnly')
    expect(cont).toBeDisabled()
    fireEvent.click(within(share).getByRole('checkbox', { name: 'Select all calendars' }))
    fireEvent.click(within(share).getByRole('checkbox', { name: 'Family' }))
    fireEvent.click(within(share).getByRole('checkbox', { name: 'Chores' }))
    expect(cont).toBeEnabled()
    return { share, cont }
  }

  async function openThreeDialog(sdk: ReturnType<typeof setupThree>) {
    sdk.invitationManager.fetchUserProfile.mockResolvedValue({ pubkey: sharingKey(31) })
    const { cont } = await chooseThree()
    fireEvent.click(cont)
    return inviteDialog()
  }

  it('prepares each collection, shows one fingerprint once, and sends one invite per collection', async () => {
    const sdk = setupThree()
    const dialog = await openThreeDialog(sdk)

    expect(sdk.invitationManager.fetchUserProfile).toHaveBeenCalledTimes(3)
    expect(sdk.prepared).toHaveLength(3)
    expect(dialog.querySelectorAll('code')).toHaveLength(1)
    expect(within(dialog).getByText(displayedFingerprint(sharingKey(31)))).toBeInTheDocument()
    expect(within(dialog).getByText('Sharing 3 collections with anna as Read-only.')).toBeInTheDocument()
    expect(within(dialog).getByText('Work, Family and Chores')).toBeInTheDocument()
    expect(sdk.invitationManager.invite).not.toHaveBeenCalled()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Fingerprint matches, send invitations' }))

    await screen.findByText('Shared Work, Family and Chores with anna.')
    expect(sdk.invitationManager.invite).toHaveBeenCalledTimes(3)
    const invited = sdk.invitationManager.invite.mock.calls.map(([collection]) => (collection as any).uid)
    expect(invited).toEqual(['cal-a', 'con-a', 'task-a'])
    for (const [, username, key, access] of sdk.invitationManager.invite.mock.calls) {
      expect(username).toBe('anna')
      expect(bytes(key)).toEqual(bytes(sharingKey(31)))
      expect(access).toBe(Etebase.CollectionAccessLevel.ReadOnly)
    }
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('marks collections the recipient already has as shared and leaves them out', async () => {
    setupCollections({ calendar: [work()], contacts: [family()] }, {
      members: {
        'cal-a': [{ username: 'me', accessLevel: 1 }, { username: 'anna', accessLevel: 0 }],
        'con-a': [{ username: 'me', accessLevel: 1 }],
      },
      outgoing: [{ uid: 'out-1', collection: 'con-a', username: 'Anna', accessLevel: 0 }],
    })
    await screen.findByText('Anna (invite pending)')
    fireEvent.click(screen.getByRole('button', { name: 'Share' }))
    const share = await screen.findByRole('dialog', { name: 'Share' })
    fireEvent.change(within(share).getByLabelText('Share with'), { target: { value: 'anna' } })

    const workBox = within(share).getByRole('checkbox', { name: /^Work/ })
    expect(workBox).toBeChecked()
    expect(workBox).toBeDisabled()
    expect(within(share).getByRole('checkbox', { name: /^Family/ })).toBeDisabled()
    expect(within(share).getAllByText('already shared')).toHaveLength(2)
    expect(within(share).getByRole('button', { name: 'Continue' })).toBeDisabled()
  })

  it('discards every token and sends nothing when the recipient key differs between collections', async () => {
    const sdk = setupThree()
    sdk.invitationManager.fetchUserProfile
      .mockResolvedValueOnce({ pubkey: sharingKey(41) })
      .mockResolvedValueOnce({ pubkey: sharingKey(42) })
      .mockResolvedValueOnce({ pubkey: sharingKey(41) })
    const { cont } = await chooseThree()
    fireEvent.click(cont)

    await screen.findByText('The security key for anna changed while preparing. Nothing was sent. Try again.')
    expect(queryInviteDialog()).toBeNull()
    expect(sdk.prepared).toHaveLength(3)
    for (const token of sdk.prepared) {
      expect(sdk.discarded).toHaveBeenCalledWith(token)
      expect(await realConfirm(token)).toBe(false)
    }
    expect(sdk.invitationManager.invite).not.toHaveBeenCalled()
  })

  it('discards every token and sends nothing when one collection cannot be prepared', async () => {
    const sdk = setupThree()
    sdk.invitationManager.fetchUserProfile
      .mockResolvedValueOnce({ pubkey: sharingKey(43) })
      .mockRejectedValueOnce(new Error('lookup failed'))
    const { cont } = await chooseThree()
    fireEvent.click(cont)

    await screen.findByText('Nothing was sent. Could not get the security key for anna to share Family. Check the username and try again.')
    expect(queryInviteDialog()).toBeNull()
    expect(sdk.invitationManager.fetchUserProfile).toHaveBeenCalledTimes(2)
    expect(sdk.prepared).toHaveLength(1)
    expect(sdk.discarded).toHaveBeenCalledWith(sdk.prepared[0])
    expect(await realConfirm(sdk.prepared[0])).toBe(false)
    expect(sdk.invitationManager.invite).not.toHaveBeenCalled()
  })

  it.each([
    ['Cancel', () => fireEvent.click(within(screen.getByRole('dialog', FINGERPRINT_DIALOG)).getByRole('button', { name: 'Cancel' }))],
    ['a recipient change', () => fireEvent.change(screen.getByLabelText('Share with'), { target: { value: 'ben' } })],
    ['a selection change', () => fireEvent.click(screen.getByRole('checkbox', { name: 'Chores' }))],
    ['an account change', () => { switchAccount() }],
  ])('discards every token and sends nothing on %s', async (_label, dismiss) => {
    const sdk = setupThree()
    await openThreeDialog(sdk)

    dismiss()

    await waitFor(() => expect(queryInviteDialog()).toBeNull())
    expect(sdk.prepared).toHaveLength(3)
    for (const token of sdk.prepared) {
      expect(sdk.discarded).toHaveBeenCalledWith(token)
      expect(await realConfirm(token)).toBe(false)
    }
    expect(sdk.invitationManager.invite).not.toHaveBeenCalled()
  })

  it('discards every token when the page unmounts', async () => {
    const sdk = setupThree()
    await openThreeDialog(sdk)

    sdk.view.unmount()

    expect(sdk.prepared).toHaveLength(3)
    for (const token of sdk.prepared) expect(await realConfirm(token)).toBe(false)
    expect(sdk.invitationManager.invite).not.toHaveBeenCalled()
  })

  it('never surfaces a preparation cancelled mid-lookup, even after reopening with the same values', async () => {
    const sdk = setupThree()
    let release!: (value: unknown) => void
    sdk.invitationManager.fetchUserProfile
      .mockResolvedValueOnce({ pubkey: sharingKey(51) })
      .mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
    const { share, cont } = await chooseThree()
    fireEvent.click(cont)
    await waitFor(() => expect(sdk.invitationManager.fetchUserProfile).toHaveBeenCalledTimes(2))

    fireEvent.click(within(share).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Share' })).toBeNull())
    expect(sdk.prepared).toHaveLength(1)
    expect(sdk.discarded).toHaveBeenCalledWith(sdk.prepared[0])

    await chooseThree()
    await act(async () => { release({ pubkey: sharingKey(51) }) })

    expect(queryInviteDialog()).toBeNull()
    expect(sdk.invitationManager.fetchUserProfile).toHaveBeenCalledTimes(2)
    expect(sdk.prepared).toHaveLength(2)
    for (const token of sdk.prepared) {
      expect(sdk.discarded).toHaveBeenCalledWith(token)
      expect(await realConfirm(token)).toBe(false)
    }
    expect(screen.queryByText(/Nothing was sent|changed while preparing/)).toBeNull()
    expect(sdk.invitationManager.invite).not.toHaveBeenCalled()
  })

  it('shows no error from a lookup that fails after its share was cancelled', async () => {
    const sdk = setupThree()
    let reject!: (error: Error) => void
    sdk.invitationManager.fetchUserProfile
      .mockResolvedValueOnce({ pubkey: sharingKey(52) })
      .mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail }))
    const { share, cont } = await chooseThree()
    fireEvent.click(cont)
    await waitFor(() => expect(sdk.invitationManager.fetchUserProfile).toHaveBeenCalledTimes(2))
    fireEvent.click(within(share).getByRole('button', { name: 'Cancel' }))
    await chooseThree('ben')

    await act(async () => { reject(new Error('lookup failed')) })

    expect(toastStoreMock.showErrorToast).not.toHaveBeenCalled()
    expect(screen.queryByText(/Could not get the security key|Nothing was sent/)).toBeNull()
    expect(queryInviteDialog()).toBeNull()
    expect(await realConfirm(sdk.prepared[0])).toBe(false)
    expect(sdk.invitationManager.invite).not.toHaveBeenCalled()
  })

  it('bounds the fingerprint dialog and sheets so the fingerprint and actions stay reachable', async () => {
    const sdk = setupThree()
    const dialog = await openThreeDialog(sdk)

    expect(dialog.className).toContain('max-h-full')
    const body = screen.getByTestId('fingerprint-dialog-body')
    expect(body.className).toContain('overflow-y-auto')
    expect(body.contains(dialog.querySelector('code'))).toBe(false)
    expect(body.contains(within(dialog).getByRole('button', { name: 'Fingerprint matches, send invitations' }))).toBe(false)
    expect(within(body).getByText('Work, Family and Chores').className).toContain('overflow-y-auto')

    const share = screen.getByRole('dialog', { name: 'Share' })
    expect(share.className).toContain('md:max-h-[90vh]')
    expect(share.querySelector('.overflow-y-auto')).not.toBeNull()
  })

  it('tells collections with the same name apart in the result', async () => {
    const sdk = setupCollections({
      calendar: [adminCollection('calendar', 'cal-a', 'Work')],
      tasks: [adminCollection('tasks', 'task-a', 'Work')],
    })
    sdk.invitationManager.fetchUserProfile.mockResolvedValue({ pubkey: sharingKey(34) })
    sdk.invitationManager.invite.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('server error'))
    fireEvent.click(await screen.findByRole('button', { name: 'Share' }))
    fireEvent.change(screen.getByLabelText('Share with'), { target: { value: 'anna' } })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all calendars' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all task lists' }))
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    const dialog = await inviteDialog()
    expect(within(dialog).getByText('Work (calendar) and Work (task list)')).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Fingerprint matches, send invitations' }))

    expect(await screen.findByText('Shared Work (calendar) with anna. Not sent: Work (task list) — invite again.')).toBeInTheDocument()
  })

  it('reports exactly which collections were not sent when one invite fails', async () => {
    const sdk = setupThree()
    sdk.invitationManager.invite
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('server error'))
      .mockResolvedValueOnce(undefined)
    const dialog = await openThreeDialog(sdk)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Fingerprint matches, send invitations' }))

    expect(await screen.findByText('Shared Work and Chores with anna. Not sent: Family — invite again.')).toBeInTheDocument()
    expect(sdk.invitationManager.invite).toHaveBeenCalledTimes(3)
  })

  it('drops and reports a calendar that became a managed Birthdays calendar right before confirming', async () => {
    const sdk = setupCollections({ calendar: [work(), adminCollection('calendar', 'cal-b', 'Team')] })
    sdk.invitationManager.fetchUserProfile.mockResolvedValue({ pubkey: sharingKey(33) })
    fireEvent.click(await screen.findByRole('button', { name: 'Share' }))
    fireEvent.change(screen.getByLabelText('Share with'), { target: { value: 'anna' } })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all calendars' }))
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    const dialog = await inviteDialog()

    // The marker lands in the same task as the click, before React re-renders.
    await act(async () => {
      useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: 'account-1-fp', activeIds: ['cal-b'], retiredIds: [] } })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Fingerprint matches, send invitations' }))
    })

    expect(await screen.findByText(/^Shared Work with anna\. Not sent: Team — a Birthdays calendar is generated from your contacts/)).toBeInTheDocument()
    expect(sdk.invitationManager.invite).toHaveBeenCalledTimes(1)
    expect((sdk.invitationManager.invite.mock.calls[0][0] as any).uid).toBe('cal-a')
    expect(await realConfirm(sdk.prepared[1])).toBe(false)
  })

  it('refuses to share with your own account before fetching any key', async () => {
    const sdk = setupThree()
    const { cont } = await chooseThree('me')
    fireEvent.click(cont)

    expect(await screen.findByText('You can’t share with your own account.')).toBeInTheDocument()
    expect(sdk.invitationManager.fetchUserProfile).not.toHaveBeenCalled()
  })
})

describe('SharingSettingsPage incoming invitation confirmation', () => {
  it('never shows the recipient username as the sender', async () => {
    setupPage('calendar', [incomingInvitation({ fromUsername: undefined })])

    expect(await screen.findByText('Unknown sender · Read/write')).toBeInTheDocument()
    expect(screen.getByText('Invitation for you')).toBeInTheDocument()
    expect(screen.queryByText(/me@example\.com/)).toBeNull()
  })

  it('shows no invitations block when there are none', async () => {
    setupPage()
    await screen.findByText('Nothing shared yet.')
    expect(screen.queryByText(/Invitations? for you/)).toBeNull()
  })

  it('requires confirmation and accepts the snapshot that was displayed even after a refresh', async () => {
    const original = incomingInvitation()
    const { invitationManager } = setupPage('calendar', [original])
    expect(await screen.findByText('friend@example.com · Read/write')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Review' }))
    const dialog = await screen.findByRole('dialog', { name: 'Verify sender fingerprint' })
    expect(within(dialog).getByText(displayedFingerprint(sharingKey(70)))).toBeInTheDocument()
    expect(within(dialog).getByText(/name is supplied by the server and is not verified/i)).toBeInTheDocument()
    expect(invitationManager.accept).not.toHaveBeenCalled()

    // Mutating the listed object and refreshing to a different key must not change what is accepted.
    original.fromPubkey.fill(0)
    original.signedEncryptionKey.fill(0)
    invitationManager.listIncoming.mockResolvedValue(page([
      incomingInvitation({ fromUsername: 'other@example.com', fromPubkey: sharingKey(200), signedEncryptionKey: new Uint8Array([1]) }),
    ]))
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(invitationManager.listIncoming).toHaveBeenCalledTimes(2))
    await screen.findByText('other@example.com · Read/write')

    const stillOpen = screen.getByRole('dialog', { name: 'Verify sender fingerprint' })
    expect(within(stillOpen).getByText(displayedFingerprint(sharingKey(70)))).toBeInTheDocument()
    const confirm = within(stillOpen).getByRole('button', { name: 'Fingerprint matches, accept' })
    fireEvent.click(confirm)
    fireEvent.click(confirm)

    await screen.findByText('Invitation accepted. Shared collections are refreshing now.')
    expect(invitationManager.accept).toHaveBeenCalledTimes(1)
    const [snapshot] = invitationManager.accept.mock.calls[0] as any[]
    expect(snapshot).not.toBe(original)
    expect(snapshot.uid).toBe('invite-1')
    expect(bytes(snapshot.fromPubkey)).toEqual(bytes(sharingKey(70)))
    expect(bytes(snapshot.signedEncryptionKey)).toEqual([5, 6, 7, 8])
  })

  it('keeps focus on the accept dialog while the accept is pending', async () => {
    let release!: () => void
    const { invitationManager } = setupPage('calendar', [incomingInvitation()])
    invitationManager.accept.mockImplementationOnce(() => new Promise<undefined>((resolve) => { release = () => resolve(undefined) }))
    fireEvent.click(await screen.findByRole('button', { name: 'Review' }))
    const dialog = await screen.findByRole('dialog', { name: 'Verify sender fingerprint' })
    const confirm = within(dialog).getByRole('button', { name: 'Fingerprint matches, accept' })
    confirm.focus()

    fireEvent.click(confirm)
    await waitFor(() => expect(invitationManager.accept).toHaveBeenCalledTimes(1))

    expect(confirm).toBeDisabled()
    expect(document.activeElement).toBe(dialog)
    fireEvent.keyDown(dialog, { key: 'Tab' })
    expect(document.activeElement).toBe(dialog)
    await act(async () => { release() })
    await screen.findByText('Invitation accepted. Shared collections are refreshing now.')
  })

  it('cancelling the accept dialog accepts nothing', async () => {
    const { invitationManager } = setupPage('calendar', [incomingInvitation()])
    fireEvent.click(await screen.findByRole('button', { name: 'Review' }))
    const dialog = await screen.findByRole('dialog', { name: 'Verify sender fingerprint' })
    fireEvent.keyDown(dialog, { key: 'Escape' })

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(invitationManager.accept).not.toHaveBeenCalled()
  })

  it('closes the accept dialog without accepting when the account switches', async () => {
    const { invitationManager } = setupPage('calendar', [incomingInvitation()])
    fireEvent.click(await screen.findByRole('button', { name: 'Review' }))
    await screen.findByRole('dialog', { name: 'Verify sender fingerprint' })

    const next = switchAccount()

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(invitationManager.accept).not.toHaveBeenCalled()
    expect(next.invitationManager.accept).not.toHaveBeenCalled()
  })

  it('disables Review for a malformed sender key but still allows Decline', async () => {
    const { invitationManager } = setupPage('calendar', [incomingInvitation({ fromPubkey: new Uint8Array(3) })])

    expect(await screen.findByText('Sender key unavailable')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Review' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }))
    await screen.findByText('Declined the invitation from friend@example.com.')
    expect(invitationManager.reject).toHaveBeenCalledTimes(1)
    expect(invitationManager.accept).not.toHaveBeenCalled()
  })
})

describe('SharingSettingsPage copy', () => {
  it('states the encryption claim once and points to the existing Security fingerprint', async () => {
    setupPage()

    expect(await screen.findByText(/^Share calendars, address books, task lists and notebooks with other SilentSuite accounts\. Everything stays\s+end-to-end encrypted\.$/)).toBeInTheDocument()
    expect(screen.queryByText('End-to-end encrypted sharing')).toBeNull()
    expect(screen.queryByText('Zero-knowledge sharing')).toBeNull()
    expect(screen.getByRole('link', { name: 'Settings → Security' })).toHaveAttribute('href', '/settings/security')
  })
})

describe('SharingSettingsPage phone touch targets', () => {
  it('gives invitation, row, dialog and member controls the 44px mobile minimum', async () => {
    const { memberManager } = setupPage('calendar', [incomingInvitation()])
    memberManager.list.mockResolvedValue(page([{ username: 'anna', accessLevel: 2 }]))

    await screen.findByText('friend@example.com · Read/write')
    const row = await screen.findByRole('button', { name: /^Team calendar/ })
    const pageControls = [
      ...['Refresh', 'Decline', 'Review', 'Share'].map((name) => screen.getByRole('button', { name })),
      row,
    ]
    for (const control of pageControls) expect(control.className).toContain('max-md:min-h-[44px]')

    const dialog = await openCollection()
    const dialogControls = [
      ...['Close', 'Invite', 'Remove anna'].map((name) => within(dialog).getByRole('button', { name })),
      within(dialog).getByLabelText('Username or email'),
      ...within(dialog).getAllByRole('combobox'),
    ]
    for (const control of dialogControls) expect(control.className).toContain('max-md:min-h-[44px]')
  })

  it('renders the sheet outside the page so the mobile bottom nav cannot cover its actions', async () => {
    setupPage('calendar')
    const dialog = await openCollection()
    // The app's <main> is its own stacking context; a dialog rendered inside it would sit under the nav.
    expect(dialog.parentElement?.parentElement).toBe(document.body)
    expect(dialog.parentElement?.className).toContain('z-[60]')
  })
})

describe('distinctLabels', () => {
  it('adds the type when names collide across types and a number within one type', () => {
    const cards = [
      { type: 'calendar' as const, uid: 'a', name: 'Work' },
      { type: 'calendar' as const, uid: 'b', name: 'Work' },
      { type: 'tasks' as const, uid: 'c', name: 'Work' },
      { type: 'notes' as const, uid: 'd', name: 'Journal' },
    ]
    const labels = distinctLabels(cards)
    expect(cards.map((card) => labels.get(card.uid))).toEqual(['Work (calendar 1)', 'Work (calendar 2)', 'Work (task list)', 'Journal'])
    // The confirmation dialog lists labels in map order, which must match the picker order.
    expect([...labels.values()]).toEqual(['Work (calendar 1)', 'Work (calendar 2)', 'Work (task list)', 'Journal'])
  })

  it('never reuses a label that another collection literally has as its name', () => {
    const cards = [
      { type: 'calendar' as const, uid: 'a', name: 'Work' },
      { type: 'calendar' as const, uid: 'b', name: 'Work (calendar)' },
      { type: 'tasks' as const, uid: 'c', name: 'Work' },
    ]
    const labels = distinctLabels(cards)
    expect(cards.map((card) => labels.get(card.uid))).toEqual(['Work (calendar 2)', 'Work (calendar)', 'Work (task list)'])
    expect(new Set(labels.values()).size).toBe(cards.length)
  })
})
