import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ContactsPage from '../page'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import type { Contact } from '@silentsuite/core'
import type { ContactList } from '@/app/stores/use-contact-list-store'
import type { CreateContactResult } from '@/app/stores/use-contact-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore, type ContactsMapMode } from '@/app/stores/use-experimental-store'
import { useDomainSnapshotStore } from '@/app/stores/use-domain-snapshot-store'

// Experimental contacts map (#50) on the real Contacts page, with the real contact filter.

const storeMock = vi.hoisted(() => ({
  contactState: {
    contacts: [] as Contact[],
    searchQuery: '',
    setSearchQuery: vi.fn(),
    createContact: vi.fn<() => Promise<CreateContactResult>>(),
    updateContact: vi.fn(),
    deleteContact: vi.fn(),
    setContactFavorite: vi.fn(),
    canWriteContact: vi.fn(() => true),
    contactSaveStates: {} as Record<string, string>,
  },
  contactListState: { lists: [] as ContactList[], activeListId: null as string | null },
  syncState: { isOnline: true },
  authState: { canWrite: vi.fn(() => true) },
  owner: { register: vi.fn(() => ({})), release: vi.fn(), draft: vi.fn() },
}))

vi.mock('@/app/stores/use-contact-store', async (importActual) => {
  const actual = await importActual<typeof import('@/app/stores/use-contact-store')>()
  return {
    useContactStore: (selector: (state: typeof storeMock.contactState) => unknown) => selector(storeMock.contactState),
    getFilteredContacts: actual.getFilteredContacts,
    registerContactOwner: storeMock.owner.register,
    releaseContactOwnerWhenSettled: storeMock.owner.release,
    setContactFieldDraft: storeMock.owner.draft,
    beginContactPhoto: () => false,
    endContactPhoto: () => {},
  }
})
vi.mock('@/app/stores/use-contact-list-store', () => ({
  useContactListStore: Object.assign(
    (selector: (state: typeof storeMock.contactListState) => unknown) => selector(storeMock.contactListState),
    { getState: () => storeMock.contactListState },
  ),
}))
vi.mock('@/app/stores/use-sync-store', () => ({
  useSyncStore: (selector: (state: typeof storeMock.syncState) => unknown) => selector(storeMock.syncState),
}))
vi.mock('@/app/stores/use-auth-store', () => ({
  useAuthStore: Object.assign(
    (selector: (state: typeof storeMock.authState) => unknown) => selector(storeMock.authState),
    { getState: () => storeMock.authState },
  ),
}))
vi.mock('@/app/components/MobileCollectionSheet', () => ({ MobileCollectionSheet: () => null }))

type Address = Contact['addresses'][number]
const address = (country: string, city: string, marker = ''): Address => ({
  type: 'home', street: `MARKER-STREET-${marker}`, city, state: `MARKER-STATE-${marker}`,
  postalCode: `MARKER-POSTAL-${marker}`, country,
})
function person(id: string, given: string, addresses: Address[], extra: Partial<Contact> = {}): Contact {
  return {
    id, uid: id, displayName: given, name: { prefix: '', given, family: '', suffix: '' },
    phones: [], emails: [], addresses, organization: '', title: '', notes: '', birthday: null, photoUrl: null,
    listId: 'book', favorite: false, created_at: new Date(), updated_at: new Date(), ...extra,
  }
}

const contacts = [
  person('ada', 'Ada', [address('Deutschland', 'München', 'A'), address('MARKER-COUNTRY-UNKNOWN', 'MARKER-CITY-UNKNOWN', 'A2')], { favorite: true }),
  person('bob', 'Bob', [address('Italia', 'Milano', 'B')]),
  person('cleo', 'Cleo', [address('France', 'Paris', 'C')], { listId: 'hidden', favorite: true }),
  person('dan', 'Dan', [address('ES', 'Madrid', 'D')], { favorite: true }),
  person('eve', 'Eve', [address('MARKER-COUNTRY-ONLY', '', 'E')]),
]

function setMode(account: string, mode: ContactsMapMode) {
  const modes = { ...useExperimentalStore.getState().contactsMapModes }
  if (mode === 'off') delete modes[account]
  else modes[account] = mode
  act(() => { useExperimentalStore.setState({ hydrated: true, contactsMapModes: modes }) })
}
const mapButton = () => screen.getByRole('button', { name: 'Map' })
const listButton = () => screen.getByRole('button', { name: 'List' })
const countryTable = () => screen.getByRole('table', { name: 'Contacts by country' })
const rowsOf = (table: HTMLElement) => within(table).getAllByRole('row').slice(1).map((row) => row.textContent)

const RESOURCE_ATTRIBUTES = new Set(['src', 'href', 'xlink:href', 'srcset', 'poster', 'data', 'action', 'formaction', 'background'])
type Seen = { tag: string; name: string; value: string }

/**
 * Records every element and attribute value that appears in the document while it runs: added and removed
 * subtrees (as they were when the change happened) and attribute values before and after each change, so
 * something added and removed again in one turn still shows up.
 */
function watchDom() {
  const values: Seen[] = []
  const styles: string[] = []
  const elementsOf = (node: Node) => (node instanceof Element ? [node, ...node.querySelectorAll('*')] : [])
  const scan = (node: Node) => {
    for (const el of elementsOf(node)) {
      if (el.tagName.toLowerCase() === 'style') styles.push(el.outerHTML)
      for (const attr of el.attributes) values.push({ tag: el.tagName.toLowerCase(), name: attr.name, value: attr.value })
    }
  }
  const handle = (mutations: MutationRecord[]) => {
    for (const mutation of mutations) {
      mutation.addedNodes.forEach(scan)
      mutation.removedNodes.forEach(scan)
      if (mutation.type === 'attributes' && mutation.target instanceof Element) {
        const tag = mutation.target.tagName.toLowerCase()
        const name = mutation.attributeName!
        if (mutation.oldValue !== null) values.push({ tag, name, value: mutation.oldValue })
        values.push({ tag, name, value: mutation.target.getAttribute(name) ?? '' })
      }
    }
  }
  const observer = new MutationObserver(handle)
  observer.observe(document, { subtree: true, childList: true, attributes: true, attributeOldValue: true })
  return {
    async stop() {
      await new Promise((resolve) => setTimeout(resolve, 0))
      handle(observer.takeRecords())
      observer.disconnect()
      return {
        styles,
        resources: values.filter(({ name }) => RESOURCE_ATTRIBUTES.has(name)),
        // Inline icons carry the SVG namespace; it is an identifier, not a request.
        suspicious: values.filter(({ name, value }) => !(name === 'xmlns' && value === 'http://www.w3.org/2000/svg')
          && /https?:|\/\/|url\(|MARKER/i.test(value)),
      }
    },
  }
}

async function openMap() {
  fireEvent.click(mapButton())
  await screen.findByRole('table', { name: 'Contacts by country' })
}

beforeEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
  useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
  useEtebaseStore.setState({ accountFingerprint: 'account-a' })
  useDomainSnapshotStore.setState({ appliedEpoch: {} })
  useExperimentalStore.setState({ hydrated: true, contactsMapModes: {} })
  storeMock.contactState.contacts = contacts
  storeMock.contactState.searchQuery = ''
  storeMock.contactListState.lists = [
    { id: 'book', name: 'Book', color: '#fff', visible: true, accessLevel: 2 },
    { id: 'hidden', name: 'Hidden', color: '#fff', visible: false, accessLevel: 2 },
  ]
  storeMock.contactState.createContact.mockReset()
  storeMock.owner.register.mockClear()
  storeMock.owner.release.mockClear()
  storeMock.owner.draft.mockClear()
})

afterEach(() => vi.unstubAllGlobals())

describe('contacts map on the Contacts page', () => {
  it('offers no map while the experiment is off', () => {
    renderWithIntl(<ContactsPage />)
    expect(screen.queryByRole('group', { name: 'Contact display' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Map' })).toBeNull()
  })

  it('maps exactly the contacts the list shows: visible books, All or Favorites, and search', async () => {
    setMode('account-a', 'countries')
    renderWithIntl(<ContactsPage />)
    await openMap()
    expect(rowsOf(countryTable())).toEqual(['Germany1', 'Italy1', 'Spain1'])
    expect(screen.getByTestId('contacts-map-unplaced')).toHaveTextContent('1 contact is not on the map')

    fireEvent.click(screen.getByRole('button', { name: 'Favorites' }))
    await waitFor(() => expect(rowsOf(countryTable())).toEqual(['Germany1', 'Spain1']))
  })

  it('applies a search to the map', async () => {
    setMode('account-a', 'countries')
    storeMock.contactState.searchQuery = 'bob'
    renderWithIntl(<ContactsPage />)
    await openMap()
    expect(rowsOf(countryTable())).toEqual(['Italy1'])
    expect(screen.queryByTestId('contacts-map-unplaced')).toBeNull()
  })

  it('shows canonical names only, cities only after the second opt-in, and never other address text', async () => {
    setMode('account-a', 'countries')
    renderWithIntl(<ContactsPage />)
    await openMap()
    expect(screen.queryByRole('table', { name: 'Contacts by city' })).toBeNull()

    setMode('account-a', 'cities')
    const cityTable = await screen.findByRole('table', { name: 'Contacts by city' })
    expect(rowsOf(cityTable)).toEqual(['MadridSpain1', 'MilanItaly1', 'MunichGermany1'])
    const text = document.body.textContent ?? ''
    for (const raw of ['MARKER', 'Deutschland', 'München', 'Milano', 'Italia']) expect(text).not.toContain(raw)
    expect(screen.getByRole('img', { name: 'Map of your contacts: 3 contacts in 3 countries.' })).toBeInTheDocument()
  })

  it('makes no request and adds no resource while opening the map and turning cities on', async () => {
    const calls: string[] = []
    const record = (name: string) => vi.fn((...args: unknown[]) => { calls.push(`${name} ${String(args[0])}`) })
    vi.stubGlobal('fetch', record('fetch'))
    vi.stubGlobal('WebSocket', record('WebSocket'))
    vi.stubGlobal('EventSource', record('EventSource'))
    vi.spyOn(XMLHttpRequest.prototype, 'open').mockImplementation(record('xhr'))
    Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: record('beacon') })
    const dom = watchDom()

    setMode('account-a', 'countries')
    renderWithIntl(<ContactsPage />)
    await openMap()
    setMode('account-a', 'cities')
    await screen.findByRole('table', { name: 'Contacts by city' })
    const seen = await dom.stop()

    expect(calls).toEqual([])
    expect(seen.styles).toEqual([])
    expect(seen.resources).toEqual([])
    expect(seen.suspicious).toEqual([])
    expect(document.querySelectorAll('img, script[src], link[href], image, use').length).toBe(0)
  })

  it('has a DOM watcher that also sees transient resources, removed subtrees and old attribute values', async () => {
    const dom = watchDom()
    const wrapper = document.createElement('div')
    wrapper.innerHTML = '<span><img src="/unexpected.png"></span>'
    document.body.appendChild(wrapper)
    wrapper.querySelector('img')!.remove()
    document.body.setAttribute('title', 'MARKER-TRANSIENT')
    document.body.removeAttribute('title')
    const style = document.createElement('style')
    document.head.appendChild(style)
    style.remove()
    wrapper.remove()
    const seen = await dom.stop()
    expect(seen.resources).toContainEqual({ tag: 'img', name: 'src', value: '/unexpected.png' })
    expect(seen.suspicious).toContainEqual({ tag: 'body', name: 'title', value: 'MARKER-TRANSIENT' })
    expect(seen.styles).toEqual(['<style></style>', '<style></style>'])
  })

  it('opens each account on the list and never carries an open map across accounts', async () => {
    setMode('account-a', 'cities')
    setMode('account-b', 'countries')
    renderWithIntl(<ContactsPage />)
    await openMap()
    await screen.findByRole('table', { name: 'Contacts by city' })

    act(() => { useEtebaseStore.setState({ accountFingerprint: 'account-b' }) })
    expect(screen.queryByTestId('contacts-map')).toBeNull()
    expect(listButton()).toHaveAttribute('aria-pressed', 'true')
    await openMap()
    expect(screen.queryByRole('table', { name: 'Contacts by city' })).toBeNull()

    fireEvent.click(listButton())
    act(() => { useEtebaseStore.setState({ accountFingerprint: 'account-a' }) })
    act(() => { useEtebaseStore.setState({ accountFingerprint: 'account-b' }) })
    act(() => { useEtebaseStore.setState({ accountFingerprint: 'account-a' }) })
    expect(screen.queryByTestId('contacts-map')).toBeNull()
  })

  it('returns to A on the list after visiting B without a click', async () => {
    setMode('account-a', 'countries')
    setMode('account-b', 'countries')
    renderWithIntl(<ContactsPage />)
    await openMap()
    act(() => { useEtebaseStore.setState({ accountFingerprint: 'account-b' }) })
    act(() => { useEtebaseStore.setState({ accountFingerprint: 'account-a' }) })
    expect(screen.queryByTestId('contacts-map')).toBeNull()
    expect(listButton()).toHaveAttribute('aria-pressed', 'true')
  })

  it('closes the map when the experiment is turned off and stays on the list when it is turned on again', async () => {
    setMode('account-a', 'countries')
    renderWithIntl(<ContactsPage />)
    await openMap()
    setMode('account-a', 'off')
    expect(screen.queryByTestId('contacts-map')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Map' })).toBeNull()
    setMode('account-a', 'countries')
    expect(screen.queryByTestId('contacts-map')).toBeNull()
    expect(listButton()).toHaveAttribute('aria-pressed', 'true')
  })

  it('keeps an open contact detail mounted while switching between list and map', async () => {
    setMode('account-a', 'countries')
    renderWithIntl(<ContactsPage />)
    fireEvent.click(screen.getByText('Bob'))
    expect(storeMock.owner.register).toHaveBeenCalledTimes(1)
    const edit = screen.getByRole('button', { name: 'Edit contact' })
    await openMap()
    fireEvent.click(listButton())
    await openMap()
    expect(screen.getByRole('button', { name: 'Edit contact' })).toBe(edit)
    expect(storeMock.owner.register).toHaveBeenCalledTimes(1)
    expect(storeMock.owner.release).not.toHaveBeenCalled()
  })

  it('opens a contact saved from the map view, as from the list', async () => {
    setMode('account-a', 'countries')
    const grace = { ...person('grace', 'Grace', [address('DE', '', 'G')]), revision: null }
    storeMock.contactState.createContact.mockImplementation(async () => {
      storeMock.contactState.contacts = [...contacts, grace]
      return { kind: 'saved', contact: grace }
    })
    renderWithIntl(<ContactsPage />)
    await openMap()
    fireEvent.click(screen.getByRole('button', { name: 'New Contact' }))
    const form = screen.getByRole('dialog', { name: 'New Contact' })
    fireEvent.change(within(form).getByRole('textbox', { name: 'Given name' }), { target: { value: 'Grace' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save Contact' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New Contact' })).toBeNull())
    expect(screen.getByRole('button', { name: 'Edit contact' })).toBeInTheDocument()
    expect(screen.getByTestId('contacts-map')).toBeInTheDocument()
    expect(rowsOf(countryTable())).toEqual(['Germany2', 'Italy1', 'Spain1'])
  })
})
