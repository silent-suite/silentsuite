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

// MapLibre needs WebGL, which jsdom lacks; its part is checked in a browser. This stands in for the map view.
const engine = vi.hoisted(() => ({
  noWebGL: false,
  views: [] as Array<{ pins: Array<{ contactId: string; name: string; place: string }>; destroyed: boolean; onOpen: (id: string) => void; onFail: () => void }>,
}))
vi.mock('@/app/components/contacts-map-engine', () => ({
  createContactsMap: (_container: HTMLElement, options: { onOpen: (id: string) => void; onFail: () => void }) => {
    if (engine.noWebGL) throw new Error('Failed to initialize WebGL')
    const view = { pins: [] as Array<{ contactId: string; name: string; place: string }>, destroyed: false, onOpen: options.onOpen, onFail: options.onFail }
    engine.views.push(view)
    return {
      setPins: (pins: typeof view.pins) => { view.pins = pins },
      setDark: () => {},
      destroy: () => { view.destroyed = true },
    }
  },
}))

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
// The city data is a large lazily loaded chunk; parsing it can take over the default 1 s wait when other test files
// run alongside. Kept under the 5 s test timeout so a slow load fails here, with the waitFor message.
const CITIES_LOAD = { timeout: 4_000 }
const mapList = () => screen.getByRole('list', { name: /^Contacts on the map/ })
const mapped = () => within(mapList()).getAllByRole('button').map((button) => button.textContent)
/** What the map view was last given, as "name, place". */
const pinned = () => engine.views.at(-1)!.pins.map((pin) => `${pin.name}, ${pin.place}`)
/** The list display is shown: no map, and the one button offers the map. */
function expectList() {
  expect(screen.queryByTestId('contacts-map')).toBeNull()
  expect(mapButton()).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'List' })).toBeNull()
}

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
  await screen.findByRole('list', { name: /^Contacts on the map/ })
  await waitFor(() => expect(engine.views.at(-1)?.destroyed).toBe(false))
}

beforeEach(() => {
  vi.restoreAllMocks()
  engine.views.length = 0
  engine.noWebGL = false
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
    expect(screen.queryByRole('button', { name: 'Map' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'List' })).toBeNull()
  })

  it('switches with one button between list and map', async () => {
    setMode('account-a', 'countries')
    renderWithIntl(<ContactsPage />)
    expectList()
    await openMap()
    expect(screen.queryByRole('button', { name: 'Map' })).toBeNull()
    fireEvent.click(listButton())
    expectList()
    expect(engine.views.at(-1)!.destroyed).toBe(true)
  })

  it('maps exactly the contacts the list shows: visible books, All or Favorites, and search', async () => {
    setMode('account-a', 'countries')
    renderWithIntl(<ContactsPage />)
    await openMap()
    expect(mapped()).toEqual(['Ada, Germany', 'Bob, Italy', 'Dan, Spain'])
    expect(pinned()).toEqual(mapped())

    fireEvent.click(screen.getByRole('button', { name: 'Favorites' }))
    await waitFor(() => {
      expect(mapped()).toEqual(['Ada, Germany', 'Dan, Spain'])
      expect(pinned()).toEqual(mapped())
    })
  })

  it('says so when the browser cannot draw the map, and keeps the page working', async () => {
    engine.noWebGL = true
    setMode('account-a', 'countries')
    renderWithIntl(<ContactsPage />)
    fireEvent.click(mapButton())
    expect(await screen.findByRole('alert')).toHaveTextContent("This browser can't show the map.")
    fireEvent.click(listButton())
    expect(screen.getByText('Bob')).toBeInTheDocument()
  })

  it('says so and closes the map when it fails before it first draws', async () => {
    setMode('account-a', 'countries')
    renderWithIntl(<ContactsPage />)
    await openMap()
    const view = engine.views.at(-1)!
    act(() => view.onFail())
    expect(await screen.findByRole('alert')).toHaveTextContent("This browser can't show the map.")
    expect(view.destroyed).toBe(true)
    expect(screen.queryByTestId('contacts-map')).not.toBeInTheDocument()
  })

  it('applies a search to the map', async () => {
    setMode('account-a', 'countries')
    storeMock.contactState.searchQuery = 'bob'
    renderWithIntl(<ContactsPage />)
    await openMap()
    expect(mapped()).toEqual(['Bob, Italy'])
  })

  it('shows canonical names only, cities only after the second opt-in, and never other address text', async () => {
    setMode('account-a', 'countries')
    renderWithIntl(<ContactsPage />)
    await openMap()
    expect(mapped()).toEqual(['Ada, Germany', 'Bob, Italy', 'Dan, Spain'])

    setMode('account-a', 'cities')
    // The list renders first; the map gets the same pins from an effect right after.
    await waitFor(() => {
      expect(mapped()).toEqual(['Ada, Munich, Germany', 'Bob, Milan, Italy', 'Dan, Madrid, Spain'])
      expect(pinned()).toEqual(mapped())
    }, CITIES_LOAD)
    const text = document.body.textContent ?? ''
    for (const raw of ['MARKER', 'Deutschland', 'München', 'Milano', 'Italia']) expect(text).not.toContain(raw)
    for (const pin of engine.views.at(-1)!.pins) expect(JSON.stringify(pin)).not.toMatch(/MARKER|Deutschland|München|Milano|Italia/)
  })

  it('opens a contact from the map, from a marker and from the list of mapped contacts', async () => {
    setMode('account-a', 'countries')
    renderWithIntl(<ContactsPage />)
    await openMap()
    act(() => engine.views.at(-1)!.onOpen('bob'))
    expect(screen.getByRole('button', { name: 'Edit contact' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Bob' })).toBeInTheDocument()
    fireEvent.click(within(mapList()).getByRole('button', { name: 'Dan, Spain' }))
    expect(screen.getByRole('heading', { name: 'Dan' })).toBeInTheDocument()
    expect(screen.getByTestId('contacts-map')).toBeInTheDocument()
  })

  it('shows the list of mapped contacts over the map while a button in it has keyboard focus', async () => {
    setMode('account-a', 'countries')
    renderWithIntl(<ContactsPage />)
    await openMap()
    // jsdom applies no CSS, so check the classes that undo sr-only on focus and give the button a visible ring.
    expect(mapList().className).toMatch(/(^| )sr-only( |$)/)
    expect(mapList().className).toContain('focus-within:not-sr-only')
    expect(within(mapList()).getByRole('button', { name: 'Dan, Spain' }).className).toContain('focus-visible:ring-2')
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
    await waitFor(() => expect(mapped()).toContain('Ada, Munich, Germany'), CITIES_LOAD)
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
    await waitFor(() => expect(mapped()).toContain('Ada, Munich, Germany'), CITIES_LOAD)

    act(() => { useEtebaseStore.setState({ accountFingerprint: 'account-b' }) })
    expectList()
    await openMap()
    expect(mapped()).toEqual(['Ada, Germany', 'Bob, Italy', 'Dan, Spain'])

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
    expectList()
  })

  it('closes the map when the experiment is turned off and stays on the list when it is turned on again', async () => {
    setMode('account-a', 'countries')
    renderWithIntl(<ContactsPage />)
    await openMap()
    setMode('account-a', 'off')
    expect(screen.queryByTestId('contacts-map')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Map' })).toBeNull()
    expect(engine.views.at(-1)!.destroyed).toBe(true)
    setMode('account-a', 'countries')
    expectList()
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
    await waitFor(() => expect(mapped()).toEqual(['Ada, Germany', 'Bob, Italy', 'Dan, Spain', 'Grace, Germany']))
  })
})
