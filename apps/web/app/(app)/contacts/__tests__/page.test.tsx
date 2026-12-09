import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ContactsPage from '../page'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import messages from '@/messages/en.json'
import type { Contact } from '@silentsuite/core'
import type { ContactList } from '@/app/stores/use-contact-list-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useContactStore } from '@/app/stores/use-contact-store'
import { useDomainSnapshotStore } from '@/app/stores/use-domain-snapshot-store'
import { getAccountEpoch } from '@/app/lib/account-epoch'

// Mobile reachability smoke test for the Contacts page (epic #295). jsdom does
// not evaluate CSS media queries, so these assert that the primary create
// action, search, and the collection switcher render with their accessible
// labels and carry the expected responsive / touch-target classes,
// complementing manual width QA. Accessible names that are backed by next-intl
// messages are resolved from the message catalog so the tests do not couple to
// English copy.

const manageAddressBooks = messages.Collections.manageAddressBooks
const build = vi.hoisted(() => ({ android: false }))
vi.mock('@/app/lib/android-bundle', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/android-bundle')>(),
  get isAndroidBundle() { return build.android },
}))

const storeMock = vi.hoisted(() => ({
  contactState: {
    contacts: [] as Contact[],
    searchQuery: '',
    setSearchQuery: vi.fn(),
    createContact: vi.fn(),
    updateContact: vi.fn(),
    deleteContact: vi.fn(),
    setContactFavorite: vi.fn(),
    canWriteContact: vi.fn(() => true),
    // No unsettled drafts here; the #744 save states have their own rendered test.
    contactSaveStates: {} as Record<string, string>,
  },
  contactListState: {
    lists: [] as ContactList[],
    activeListId: null as string | null,
  },
  syncState: {
    isOnline: true,
  },
  authState: {
    canWrite: vi.fn(() => true),
  },
}))

vi.mock('@/app/stores/use-contact-store', async (importOriginal) => ({
  useContactStore: (selector: (state: typeof storeMock.contactState) => unknown) => selector(storeMock.contactState),
  getFilteredContacts: (await importOriginal<typeof import('@/app/stores/use-contact-store')>()).getFilteredContacts,
  // Detail ownership is exercised by the #744 rendered contact test.
  registerContactOwner: () => ({}),
  releaseContactOwnerWhenSettled: () => {},
  beginContactPhoto: () => false,
  endContactPhoto: () => {},
  setContactFieldDraft: () => {},
}))

vi.mock('@/app/stores/use-contact-list-store', () => ({
  // getState: the contact detail rechecks the address book when a save is dispatched.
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

vi.mock('@/app/components/MobileCollectionSheet', () => ({
  MobileCollectionSheet: ({ open }: { open: boolean }) => (open ? <div data-testid="collection-sheet" /> : null),
}))

describe('ContactsPage mobile reachability', () => {
  beforeEach(() => {
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useDomainSnapshotStore.setState({ appliedEpoch: {} })
    storeMock.contactState.searchQuery = ''
    storeMock.contactState.contacts = []
    storeMock.contactListState.lists = []
    storeMock.authState.canWrite.mockReturnValue(true)
  })

  describe('contact avatars', () => {
    function renderContact(photoUrl: string) {
      storeMock.contactListState.lists = [{ id: 'book', name: 'Book', color: '#fff', visible: true, accessLevel: 2 }]
      storeMock.contactState.contacts = [{
        id: 'ada', uid: 'ada', displayName: 'Ada Lovelace',
        name: { prefix: '', given: 'Ada', family: 'Lovelace', suffix: '' },
        phones: [], emails: [], addresses: [], organization: '', title: '', notes: '',
        birthday: null, photoUrl, listId: 'book', created_at: new Date(), updated_at: new Date(),
      }]
      renderWithIntl(<ContactsPage />)
    }

    it.each([
      'https://tracker.example.invalid/p.png',
      'http://tracker.example.invalid/p.png',
      '//tracker.example.invalid/p.png',
      'HTTPS://tracker.example.invalid/p.png',
      'javascript:alert(1)',
      'data:text/plain;base64,aGVsbG8=',
      'photo.png',
      '/photo.png',
    ])('shows initials without an image for %s in the list and both detail views', (photoUrl) => {
      renderContact(photoUrl)

      expect(document.querySelector('img')).toBeNull()
      expect(screen.getByText('AL')).toBeInTheDocument()

      fireEvent.click(screen.getByText('Ada Lovelace'))
      expect(document.querySelector('img')).toBeNull()
      expect(within(screen.getByRole('button', { name: 'Change photo' })).getByText('AL')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Edit contact' }))
      expect(document.querySelector('img')).toBeNull()
      expect(within(screen.getByRole('button', { name: 'Change photo' })).getByText('AL')).toBeInTheDocument()
      expect(storeMock.contactState.contacts[0]!.photoUrl).toBe(photoUrl)
    })

    it.each([
      'data:image/png;base64,iVBORw0KGgo=',
      'DATA:IMAGE/PNG;base64,iVBORw0KGgo=',
      'blob:https://app.example.invalid/contact-photo',
      'BLOB:https://app.example.invalid/contact-photo',
    ])('shows an embedded photo with no referrer for %s in the list and both detail views', (photoUrl) => {
      renderContact(photoUrl)

      const expectPhoto = (image: HTMLElement) => {
        expect(image).toHaveAttribute('src', photoUrl)
        expect(image).toHaveAttribute('referrerpolicy', 'no-referrer')
      }
      expectPhoto(screen.getByRole('img', { name: 'Ada Lovelace' }))

      fireEvent.click(screen.getByText('Ada Lovelace'))
      expectPhoto(within(screen.getByRole('button', { name: 'Change photo' })).getByRole('img'))

      fireEvent.click(screen.getByRole('button', { name: 'Edit contact' }))
      expectPhoto(within(screen.getByRole('button', { name: 'Change photo' })).getByRole('img'))
    })
  })

  it('derives its skeleton from the contacts domain and skips it for cached contacts (#747)', () => {
    const hasSkeleton = () => document.querySelector('.skeleton-shimmer') !== null
    const view = renderWithIntl(<ContactsPage />)
    expect(hasSkeleton()).toBe(true)
    // No total while contacts are still unknown, so a loading account never reads "0 contacts".
    expect(screen.queryByTestId('contact-total')).not.toBeInTheDocument()

    storeMock.contactListState.lists = [{ id: 'book', name: 'Book', color: '#fff', visible: true, accessLevel: 2 }]
    storeMock.contactState.contacts = [{ id: 'c', uid: 'c', displayName: 'Cached', name: { prefix: '', given: 'Cached', family: '', suffix: '' }, phones: [], emails: [], addresses: [], organization: '', title: '', notes: '', birthday: null, photoUrl: null, listId: 'book', created_at: new Date(), updated_at: new Date() }]
    view.rerender(<ContactsPage />)
    expect(hasSkeleton()).toBe(false)
    expect(screen.getByText('Cached')).toBeInTheDocument()

    storeMock.contactState.contacts = []
    act(() => useEtebaseStore.setState({ restoreBlocked: true }))
    view.rerender(<ContactsPage />)
    expect(hasSkeleton()).toBe(false)
  })

  it('uses separate valid row and star controls and filters favorites', () => {
    storeMock.contactState.contacts = [
      { id: '1', uid: '1', displayName: 'Ada', name: { prefix: '', given: 'Ada', family: '', suffix: '' }, phones: [], emails: [], addresses: [], organization: '', title: '', notes: '', birthday: null, photoUrl: null, favorite: true, listId: 'book', created_at: new Date(), updated_at: new Date() },
      { id: '2', uid: '2', displayName: 'Bob', name: { prefix: '', given: 'Bob', family: '', suffix: '' }, phones: [], emails: [], addresses: [], organization: '', title: '', notes: '', birthday: null, photoUrl: null, favorite: false, listId: 'book', created_at: new Date(), updated_at: new Date() },
    ]
    storeMock.contactListState.lists = [{ id: 'book', name: 'Book', color: '#fff', visible: true, accessLevel: 2 }]
    renderWithIntl(<ContactsPage />)

    expect(screen.getByRole('button', { name: 'Remove Ada from favorites' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add Bob to favorites' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Favorites' }))
    expect(screen.getByText('Ada')).toBeInTheDocument()
    expect(screen.queryByText('Bob')).not.toBeInTheDocument()
  })

  it('preserves family, given and display name order and stable ties after a broad search', () => {
    const contact = (id: string, displayName: string, given: string, family: string, prefix = ''): Contact => ({ id, uid: id, displayName, name: { prefix, given, family, suffix: '' }, phones: [], emails: [], addresses: [], organization: '', title: '', notes: '', birthday: null, photoUrl: null, listId: 'book', created_at: new Date(), updated_at: new Date() })
    storeMock.contactListState.lists = [{ id: 'book', name: 'Book', color: '#fff', visible: true, accessLevel: 2 }]
    storeMock.contactState.contacts = [
      contact('1', 'Dr. Ada Lovelace', 'Ada', 'Lovelace', 'Dr.'),
      contact('2', 'Charles Babbage', 'Charles', 'Babbage'),
      contact('3', 'Zoe Lovelace', 'Zoe', 'Lovelace'),
      contact('4', 'Acme Corp', '', ''),
      contact('5', 'Grace', 'Grace', ''),
      contact('6', 'Ada Lovelace (work)', 'Ada', 'Lovelace'),
      contact('7', 'Zoë Lovelace', ' Zoë ', ' Lovelace '),
      contact('8', 'ZOE LOVELACE', 'ZOE', 'LOVELACE'),
      contact('9', 'Other Person', 'Other', 'Person'),
    ]
    for (const contact of storeMock.contactState.contacts.slice(0, -1)) contact.organization = 'Directory'
    const view = renderWithIntl(<ContactsPage />)
    const renderedNames = () => screen.getAllByRole('button', { name: /to favorites$/ })
      .map((button) => button.getAttribute('aria-label')!.replace(/^Add (.*) to favorites$/, '$1'))
    const expected = ['Acme Corp', 'Charles Babbage', 'Grace', 'Ada Lovelace (work)', 'Dr. Ada Lovelace', 'Zoe Lovelace', 'Zoë Lovelace', 'ZOE LOVELACE']
    expect(renderedNames()).toEqual([...expected, 'Other Person'])

    storeMock.contactState.searchQuery = 'directory'
    view.rerender(<ContactsPage />)
    expect(renderedNames()).toEqual(expected)
  })

  it('shows the account total, including contacts in hidden address books', () => {
    const contact = (id: string, listId: string): Contact => ({ id, uid: id, displayName: `Person ${id}`, name: { prefix: '', given: id, family: '', suffix: '' }, phones: [], emails: [], addresses: [], organization: '', title: '', notes: '', birthday: null, photoUrl: null, listId, created_at: new Date(), updated_at: new Date() })
    storeMock.contactListState.lists = [
      { id: 'work', name: 'Work', color: '#fff', visible: true, accessLevel: 2 },
      { id: 'home', name: 'Home', color: '#000', visible: false, accessLevel: 2 },
    ]
    storeMock.contactState.contacts = [contact('1', 'work'), contact('2', 'work'), contact('3', 'home')]
    useDomainSnapshotStore.setState({ appliedEpoch: { contacts: getAccountEpoch() } })
    const view = renderWithIntl(<ContactsPage />)
    expect(screen.getByTestId('contact-total')).toHaveTextContent('3 contacts')

    storeMock.contactState.contacts = [contact('1', 'work')]
    view.rerender(<ContactsPage />)
    expect(screen.getByTestId('contact-total')).toHaveTextContent('1 contact')
  })

  it('shows no total after a failed load, even though the empty list is final', () => {
    useEtebaseStore.setState({ isInitialized: true, domainLoadState: { ...useEtebaseStore.getState().domainLoadState, contacts: 'failed' } })
    renderWithIntl(<ContactsPage />)
    expect(document.querySelector('.skeleton-shimmer')).toBeNull()
    expect(screen.queryByTestId('contact-total')).not.toBeInTheDocument()
  })

  it('preserves imported custom and multiple types when editing a value', () => {
    storeMock.contactListState.lists = [{ id: 'book', name: 'Book', color: '#fff', visible: true, accessLevel: 2 }]
    storeMock.contactState.contacts = [{ id: 'custom', uid: 'custom', displayName: 'Synthetic', name: { given: 'Synthetic', family: '', prefix: '', suffix: '' }, phones: [{ type: 'Desk: west', value: '111' }, { type: 'home,voice', value: '222' }], emails: [{ type: 'x-emergency', value: 'a@example.invalid' }, { type: 'constructor', value: 'b@example.invalid' }], addresses: [], organization: '', title: '', notes: '', birthday: null, photoUrl: null, created_at: new Date(), updated_at: new Date() }]
    storeMock.contactState.contacts[0]!.listId = 'book'
    storeMock.contactState.contacts[0]!.addresses = [{ type: 'Postal desk', street: 'Street', city: '', state: '', postalCode: '', country: '' }]
    renderWithIntl(<ContactsPage />)
    fireEvent.click(screen.getByText('Synthetic'))
    fireEvent.click(screen.getByRole('button', { name: 'Edit contact' }))
    expect(screen.getByDisplayValue('Desk: west')).toHaveValue('Desk: west')
    expect(screen.getByDisplayValue('Home,voice')).toHaveValue('home,voice')
    expect(screen.getByDisplayValue('X-emergency')).toHaveValue('x-emergency')
    expect(screen.getByDisplayValue('Constructor')).toHaveValue('constructor')
    expect(screen.getByDisplayValue('Postal desk')).toHaveValue('Postal desk')
    fireEvent.change(screen.getByDisplayValue('111'), { target: { value: '333' } })
    fireEvent.blur(screen.getByDisplayValue('333'))
    expect(storeMock.contactState.updateContact).toHaveBeenCalledWith('custom', expect.objectContaining({ phones: [{ type: 'Desk: west', value: '333' }, { type: 'home,voice', value: '222' }] }))
    fireEvent.change(screen.getByDisplayValue('Desk: west'), { target: { value: 'work' } })
    expect(storeMock.contactState.updateContact).toHaveBeenLastCalledWith('custom', expect.objectContaining({ phones: [{ type: 'work', value: '111' }, { type: 'home,voice', value: '222' }] }))
  })

  it('shows retained custom properties as read-only Other fields rows (#865)', () => {
    const raw = ['X-TESTA:testA', 'X-TestB:testB', 'X-testC:testC', 'X-testd:testD']
    storeMock.contactListState.lists = [{ id: 'book', name: 'Book', color: '#fff', visible: true, accessLevel: 2 }]
    storeMock.contactState.contacts = [{ id: 'jd', uid: 'jd', displayName: 'John Doe', name: { prefix: '', given: 'John', family: 'Doe', suffix: '' }, phones: [{ type: 'cell', value: '+1 234 567890' }], emails: [], addresses: [], organization: '', title: '', notes: '', birthday: null, photoUrl: null, unknownProperties: [...raw], listId: 'book', created_at: new Date(), updated_at: new Date() }]
    renderWithIntl(<ContactsPage />)
    fireEvent.click(screen.getByText('John Doe'))

    const section = screen.getByText('Other fields').parentElement!
    for (const line of raw) {
      const [label, value] = line.split(':') as [string, string]
      expect(within(section).getByText(label)).toBeInTheDocument()
      expect(within(section).getByText(value)).toBeInTheDocument()
    }
    // Display only: the stored raw lines are never rewritten.
    expect(storeMock.contactState.contacts[0]!.unknownProperties).toEqual(raw)
  })

  it('shows Other fields as plain text conservatively and hides an empty section (#865)', () => {
    const raw = [
      'item1.X-Custom;TYPE="a:b";LANG=en:Line one\\nline two\\, ok\\; yes\\\\',
      'X-HTML:<b>bold</b> <script>x</script> https://example.invalid',
      'X-QP;ENCODING=QUOTED-PRINTABLE:Caf=C3=A9\\, x',
      'X-URI;VALUE=uri:https://example.invalid/a\\,b',
    ]
    const base = { name: { prefix: '', given: '', family: '', suffix: '' }, phones: [], emails: [], addresses: [], organization: '', title: '', notes: '', birthday: null, photoUrl: null, listId: 'book', created_at: new Date(), updated_at: new Date() }
    storeMock.authState.canWrite.mockReturnValue(false)
    storeMock.contactListState.lists = [{ id: 'book', name: 'Book', color: '#fff', visible: true, accessLevel: 0 }]
    storeMock.contactState.contacts = [
      { ...base, id: 'plain', uid: 'plain', displayName: 'Plain', unknownProperties: [] },
      { ...base, id: 'edge', uid: 'edge', displayName: 'Edge', unknownProperties: [...raw] },
    ]
    renderWithIntl(<ContactsPage />)
    fireEvent.click(screen.getByText('Plain'))
    expect(screen.queryByText('Other fields')).not.toBeInTheDocument()

    fireEvent.click(screen.getByText('Edge'))
    const section = screen.getByText('Other fields').parentElement!
    const exact = (text: string) => within(section).getByText((_, el) => el?.tagName === 'SPAN' && el.textContent === text)
    expect(exact('X-Custom')).toBeInTheDocument()
    expect(exact('Line one\nline two, ok; yes\\')).toBeInTheDocument()
    expect(exact('<b>bold</b> <script>x</script> https://example.invalid')).toBeInTheDocument()
    // Encoded or non-text values stay visibly raw rather than being decoded as text.
    expect(exact('Caf=C3=A9\\, x')).toBeInTheDocument()
    expect(exact('https://example.invalid/a\\,b')).toBeInTheDocument()
    expect(section.querySelector('a, b, script, button, input, textarea')).toBeNull()
    expect(storeMock.contactState.contacts[1]!.unknownProperties).toEqual(raw)
  })

  it('reads Other fields parameters only outside quoted values (#865)', () => {
    const raw = [
      'X-NOTE;X-META="a;ENCODING=b":one\\ntwo',
      'X-NOTE;X-META="a;VALUE=text;";VALUE=uri:one\\ntwo',
    ]
    storeMock.contactListState.lists = [{ id: 'book', name: 'Book', color: '#fff', visible: true, accessLevel: 2 }]
    storeMock.contactState.contacts = [{ id: 'q', uid: 'q', displayName: 'Quoted', name: { prefix: '', given: 'Quoted', family: '', suffix: '' }, phones: [], emails: [], addresses: [], organization: '', title: '', notes: '', birthday: null, photoUrl: null, unknownProperties: [...raw], listId: 'book', created_at: new Date(), updated_at: new Date() }]
    renderWithIntl(<ContactsPage />)
    fireEvent.click(screen.getByText('Quoted'))

    const section = screen.getByText('Other fields').parentElement!
    const values = [...section.querySelectorAll('span.whitespace-pre-wrap')].map((el) => el.textContent)
    // A quoted ENCODING is not a parameter, so this TEXT value is unescaped; a real VALUE=uri stays raw.
    expect(values).toEqual(['one\ntwo', 'one\\ntwo'])
    expect(storeMock.contactState.contacts[0]!.unknownProperties).toEqual(raw)
  })

  it('exposes the primary create action on all widths', () => {
    renderWithIntl(<ContactsPage />)
    const createButton = screen.getByRole('button', { name: 'New Contact' })
    expect(createButton).toBeInTheDocument()
    // Not hidden behind a desktop-only breakpoint.
    expect(createButton.className).not.toMatch(/(^|\s)hidden(\s|$)/)
    expect(createButton.className).not.toContain('md:flex')
  })

  it('exposes search on mobile', () => {
    renderWithIntl(<ContactsPage />)
    expect(screen.getByLabelText('Search contacts')).toBeInTheDocument()
  })

  it('exposes a mobile collection switcher with a 44px touch target', () => {
    renderWithIntl(<ContactsPage />)
    const folderButton = screen.getByRole('button', { name: manageAddressBooks })
    expect(folderButton).toBeInTheDocument()
    // Mobile-only control that meets the minimum touch target.
    expect(folderButton.className).toContain('md:hidden')
    expect(folderButton.className).toContain('touch-target')
  })

  it('uses mobile-only 44px classes on contact actions', () => {
    const expectHeight = (element: HTMLElement) => {
      expect(element.className).toContain('max-md:min-h-[44px]')
      expect(element.className).not.toMatch(/(^|\s)min-h-\[44px\](\s|$)/)
    }
    const expectSquare = (element: HTMLElement) => {
      expectHeight(element)
      expect(element.className).toContain('max-md:min-w-[44px]')
    }
    const expectAllSquare = (root: HTMLElement, name: string) => {
      const buttons = within(root).getAllByRole('button', { name })
      expect(buttons.length).toBeGreaterThan(0)
      buttons.forEach(expectSquare)
    }
    storeMock.contactListState.lists = [{ id: 'book', name: 'Book', color: '#fff', visible: true, accessLevel: 2 }]
    storeMock.contactState.contacts = [{
      id: 'ada',
      uid: 'ada',
      displayName: 'Ada',
      name: { prefix: '', given: 'Ada', family: '', suffix: '' },
      phones: [{ type: 'cell', value: '111' }],
      emails: [{ type: 'home', value: 'ada@example.invalid' }],
      addresses: [{ type: 'home', street: '1 Road', city: '', state: '', postalCode: '', country: '' }],
      organization: '',
      title: '',
      notes: '',
      birthday: null,
      photoUrl: null,
      listId: 'book',
      created_at: new Date(),
      updated_at: new Date(),
    }]
    renderWithIntl(<ContactsPage />)

    expectHeight(screen.getByRole('button', { name: 'New Contact' }))
    fireEvent.click(screen.getByRole('button', { name: 'New Contact' }))
    const form = screen.getByRole('dialog', { name: 'New Contact' })
    expectSquare(within(form).getByRole('button', { name: 'Close' }))
    fireEvent.click(within(form).getByRole('button', { name: '+ Add phone' }))
    fireEvent.click(within(form).getByRole('button', { name: '+ Add email' }))
    fireEvent.click(within(form).getByRole('button', { name: '+ Add address' }))
    expectAllSquare(form, 'Remove phone')
    expectAllSquare(form, 'Remove email')
    expectAllSquare(form, 'Remove address')

    fireEvent.click(within(form).getByRole('button', { name: 'Close' }))
    fireEvent.click(screen.getByText('Ada'))
    expectSquare(screen.getByRole('button', { name: 'Edit contact' }))
    expectSquare(screen.getByRole('button', { name: 'Delete contact' }))
    fireEvent.click(screen.getByRole('button', { name: 'Edit contact' }))
    expectAllSquare(document.body, 'Delete contact')
    expectAllSquare(document.body, 'Remove phone')
    expectAllSquare(document.body, 'Remove email')
    expectAllSquare(document.body, 'Remove address')
  })
})

// #295: the mobile bottom nav sits outside the page's `main`, which is its own stacking context. An
// overlay rendered inside the page paints under the nav, and the nav stays tappable while it is open.
// These check where each contact overlay is mounted; they do not measure painted geometry.

/** The outermost `fixed` element between the role=dialog card and <body>: the overlay's own wrapper. */
function outerOverlay(dialog: HTMLElement): HTMLElement | null {
  let outer: HTMLElement | null = null
  for (let node: HTMLElement | null = dialog; node && node !== document.body; node = node.parentElement) {
    if (node.classList.contains('fixed')) outer = node
  }
  return outer
}

function expectPortaledOverlay(dialog: HTMLElement, pageContainer: HTMLElement) {
  expect(pageContainer.contains(dialog), 'dialog is rendered inside the page container').toBe(false)
  const outer = outerOverlay(dialog)
  expect(outer, 'fixed overlay wrapper').not.toBeNull()
  expect(outer!.parentElement, 'overlay wrapper is a direct child of <body>').toBe(document.body)
}

describe('ContactsPage overlays mount above the bottom nav', () => {
  const ada: Contact = {
    id: 'ada',
    uid: 'ada',
    displayName: 'Ada',
    name: { prefix: '', given: 'Ada', family: '', suffix: '' },
    phones: [{ type: 'cell', value: '111' }],
    emails: [],
    addresses: [],
    organization: '',
    title: '',
    notes: '',
    birthday: null,
    photoUrl: null,
    listId: 'book',
    created_at: new Date(),
    updated_at: new Date(),
  }
  // The detail's confirmed delete reads the store once the delete settles; the shared selector mock has
  // no getState, so this block supplies one for its own tests only and removes it afterwards.
  const storeWithState = useContactStore as unknown as { getState?: () => typeof storeMock.contactState }

  beforeEach(() => {
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useDomainSnapshotStore.setState({ appliedEpoch: {} })
    storeMock.contactState.searchQuery = ''
    storeMock.contactState.contacts = [ada]
    storeMock.contactListState.lists = [{ id: 'book', name: 'Book', color: '#fff', visible: true, accessLevel: 2 }]
    storeMock.authState.canWrite.mockReturnValue(true)
    storeMock.contactState.createContact.mockReset()
    storeMock.contactState.deleteContact.mockReset()
    storeMock.contactState.deleteContact.mockResolvedValue(true)
    storeWithState.getState = () => storeMock.contactState
  })

  afterEach(() => {
    delete storeWithState.getState
    build.android = false
  })

  it('portals the New Contact form to <body>, and Close or Cancel dismiss it without creating a contact', () => {
    const { container } = renderWithIntl(<ContactsPage />)

    fireEvent.click(screen.getByRole('button', { name: 'New Contact' }))
    const form = screen.getByRole('dialog', { name: 'New Contact' })
    expect(within(form).getByRole('textbox', { name: 'Given name' })).toBeInTheDocument()
    expect(within(form).getByRole('textbox', { name: 'Family name' })).toBeInTheDocument()
    expect(within(form).getByRole('button', { name: 'Save Contact' })).toBeInTheDocument()

    expectPortaledOverlay(form, container)

    fireEvent.click(within(form).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog', { name: 'New Contact' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'New Contact' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'New Contact' })).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog', { name: 'New Contact' })).not.toBeInTheDocument()
    expect(storeMock.contactState.createContact).not.toHaveBeenCalled()
  })

  it('keeps the name error line in the layout, so showing it on blur does not move "+ Add phone"', () => {
    renderWithIntl(<ContactsPage />)
    fireEvent.click(screen.getByRole('button', { name: 'New Contact' }))
    const form = screen.getByRole('dialog', { name: 'New Contact' })
    const given = within(form).getByRole('textbox', { name: 'Given name' })

    // jsdom has no layout, so check the reserved slot: it exists, empty, before the error.
    const slot = form.querySelector('#name-error') as HTMLElement
    expect(slot).not.toBeNull()
    expect(slot.textContent).toBe('')
    expect(slot.className).toContain('min-h-4')
    expect(given).not.toHaveAttribute('aria-invalid')

    fireEvent.blur(given)
    expect(form.querySelector('#name-error')).toBe(slot)
    expect(slot).toHaveTextContent('Enter a given name, family name, or organization.')
    expect(given).toHaveAttribute('aria-invalid', 'true')
    expect(given).toHaveAttribute('aria-describedby', 'name-error')

    fireEvent.click(within(form).getByRole('button', { name: '+ Add phone' }))
    expect(within(form).getAllByPlaceholderText('Phone number')).toHaveLength(2)

    fireEvent.change(given, { target: { value: 'Ada' } })
    expect(slot.textContent).toBe('')
  })

  it('refuses submission when the given name, family name, and organization are blank', () => {
    renderWithIntl(<ContactsPage />)
    fireEvent.click(screen.getByRole('button', { name: 'New Contact' }))
    const form = within(screen.getByRole('dialog', { name: 'New Contact' }))
    const given = form.getByPlaceholderText('Given name')
    const save = form.getByRole<HTMLButtonElement>('button', { name: 'Save Contact' })

    expect(save).toBeDisabled()
    fireEvent.change(given, { target: { value: '  ' } })
    fireEvent.change(form.getByPlaceholderText('Family name'), { target: { value: '  ' } })
    fireEvent.change(form.getByPlaceholderText('Organization'), { target: { value: '  ' } })
    expect(save).toBeDisabled()
    fireEvent.submit(save.form!)
    expect(storeMock.contactState.createContact).not.toHaveBeenCalled()
  })

  it('portals the contact delete confirmation at its call site; cancel keeps the contact and confirm deletes once', async () => {
    const { container } = renderWithIntl(<ContactsPage />)
    fireEvent.click(screen.getByText('Ada'))

    fireEvent.click(screen.getByRole('button', { name: 'Delete contact' }))
    const confirm = screen.getByRole('dialog', { name: 'Delete contact?' })
    expect(within(confirm).getByRole('button', { name: 'Delete contact' })).toBeInTheDocument()
    expectPortaledOverlay(confirm, container)

    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog', { name: 'Delete contact?' })).not.toBeInTheDocument()
    expect(storeMock.contactState.deleteContact).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Delete contact' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete contact?' })).getByRole('button', { name: 'Delete contact' }))
    expect(screen.queryByRole('dialog', { name: 'Delete contact?' })).not.toBeInTheDocument()
    await waitFor(() => expect(storeMock.contactState.deleteContact).toHaveBeenCalledTimes(1))
    expect(storeMock.contactState.deleteContact).toHaveBeenCalledWith('ada')
  })

  it('keeps Android photo display without upload and closes a nested confirmation before the detail', async () => {
    build.android = true
    window.history.pushState({ page: 'contacts' }, '', '/contacts/')
    const photoUrl = 'data:image/png;base64,AA=='
    storeMock.contactState.contacts = [{ ...ada, photoUrl }]
    renderWithIntl(<ContactsPage />)

    fireEvent.click(screen.getByRole('button', { name: 'New Contact' }))
    expect(screen.getByRole('dialog', { name: 'New Contact' }).querySelector('input[type=file]')).toBeNull()
    await waitFor(() => expect(window.history.state.silentsuiteAndroidOverlays).toHaveLength(1))
    window.history.back()
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New Contact' })).toBeNull())

    fireEvent.click(screen.getByText('Ada'))
    expect(document.querySelector(`img[src="${photoUrl}"]`)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Change photo' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Edit contact' }))
    expect(document.querySelector('input[type=file]')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Change photo' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Delete contact' }))
    await waitFor(() => expect(window.history.state.silentsuiteAndroidOverlays).toHaveLength(3))

    window.history.back()
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Delete contact?' })).toBeNull())
    expect(screen.getByRole('button', { name: 'Done' })).toBeVisible()
    window.history.back()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit contact' })).toBeVisible())
    window.history.back()
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Edit contact' })).toBeNull())
    expect(window.location.pathname).toBe('/contacts/')
    expect(storeMock.contactState.deleteContact).not.toHaveBeenCalled()
  })
})

describe('ContactsPage address books shared read-only', () => {
  const contactIn = (id: string, displayName: string, listId: string): Contact => ({
    id,
    uid: id,
    displayName,
    name: { prefix: '', given: displayName, family: '', suffix: '' },
    phones: [{ type: 'cell', value: '111' }],
    emails: [],
    addresses: [],
    organization: '',
    title: '',
    notes: '',
    birthday: null,
    photoUrl: null,
    listId,
    created_at: new Date(),
    updated_at: new Date(),
  })
  const shared: ContactList = { id: 'shared', name: 'Shared', color: '#ef4444', visible: true, accessLevel: 0 }
  const book: ContactList = { id: 'book', name: 'Book', color: '#fff', visible: true, accessLevel: 2 }

  beforeEach(() => {
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useDomainSnapshotStore.setState({ appliedEpoch: {} })
    storeMock.contactState.searchQuery = ''
    storeMock.contactState.contacts = [contactIn('ro', 'Remote', 'shared'), contactIn('rw', 'Local', 'book')]
    storeMock.contactListState.lists = [shared, book]
    storeMock.contactListState.activeListId = 'all'
    storeMock.authState.canWrite.mockReturnValue(true)
    storeMock.contactState.createContact.mockReset()
    storeMock.contactState.updateContact.mockReset()
    storeMock.contactState.deleteContact.mockReset()
  })

  it('offers no edit or delete for a contact in the read-only address book, and keeps them for a writable one', () => {
    renderWithIntl(<ContactsPage />)

    fireEvent.click(screen.getByText('Remote'))
    expect(screen.queryByRole('button', { name: 'Edit contact' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Delete contact' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Add photo' }))
    expect(storeMock.contactState.updateContact).not.toHaveBeenCalled()

    fireEvent.click(screen.getByText('Local'))
    expect(screen.getByRole('button', { name: 'Edit contact' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete contact' })).toBeInTheDocument()
  })

  it('adds and removes optional fields in the create form and saves a typed website', async () => {
    storeMock.contactState.createContact.mockResolvedValue({ kind: 'saved', contact: contactIn('new', 'Grace', 'book') })
    renderWithIntl(<ContactsPage />)
    fireEvent.click(screen.getByRole('button', { name: 'New Contact' }))
    const form = within(screen.getByRole('dialog'))
    const add = (field: string) => {
      fireEvent.click(form.getByRole('button', { name: 'More fields' }))
      fireEvent.change(form.getByRole('combobox', { name: 'Add field' }), { target: { value: field } })
    }
    const fill = (name: string, value: string) => {
      const field = form.getByRole('textbox', { name })
      fireEvent.change(field, { target: { value } })
      fireEvent.blur(field)
    }
    expect(form.queryByRole('textbox', { name: 'Website' })).toBeNull()
    fill('Given name', 'Grace')
    add('role')
    fill('Role', 'Engineer')
    fireEvent.click(form.getByRole('button', { name: 'Remove Role' }))
    add('website')
    fireEvent.change(form.getByRole('combobox', { name: 'Label' }), { target: { value: 'work' } })
    fill('Website', 'https://example.org/')
    fireEvent.click(form.getByRole('button', { name: 'Save Contact' }))
    await waitFor(() => expect(storeMock.contactState.createContact).toHaveBeenCalledWith(
      expect.objectContaining({ unknownProperties: ['URL;TYPE=work:https://example.org/'] })))
  })

  it('shows populated fields immediately, links safe profiles and keeps unknown lines when removing a URL', () => {
    const raw = ['X-VENDOR:keep', 'URL:javascript:void(0)', 'X-SOCIALPROFILE:https://example.org/u']
    storeMock.contactState.contacts = [{ ...contactIn('one', 'Grace', 'book'), unknownProperties: raw }]
    renderWithIntl(<ContactsPage />)
    fireEvent.click(screen.getByText('Grace'))
    expect(screen.getByRole('link', { name: 'https://example.org/u' })).toHaveAttribute('href', 'https://example.org/u')
    expect(screen.getByText('javascript:void(0)').closest('a')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Edit contact' }))
    expect(screen.getByRole('textbox', { name: 'Website' })).toHaveValue('javascript:void(0)')
    fireEvent.click(screen.getByRole('button', { name: 'Remove Website' }))
    expect(storeMock.contactState.updateContact).toHaveBeenCalledWith('one', { unknownProperties: [raw[0], raw[2]] })
  })

  it('creates a new contact only in a writable address book, even when the default one is read-only', async () => {
    storeMock.contactListState.activeListId = 'shared'
    storeMock.contactState.createContact.mockResolvedValue({ kind: 'saved', contact: contactIn('new', 'Grace', 'book') })
    renderWithIntl(<ContactsPage />)

    fireEvent.click(screen.getByRole('button', { name: 'New Contact' }))
    const form = screen.getByRole('dialog', { name: 'New Contact' })
    expect(within(form).queryByRole('button', { name: 'Shared' })).toBeNull()
    expect(within(form).getByRole('button', { name: 'Book' })).toBeInTheDocument()
    fireEvent.change(within(form).getByRole('textbox', { name: 'Given name' }), { target: { value: 'Grace' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save Contact' }))
    await waitFor(() => expect(storeMock.contactState.createContact).toHaveBeenCalledTimes(1))
    expect(storeMock.contactState.createContact).toHaveBeenCalledWith(expect.objectContaining({ displayName: 'Grace', listId: 'book' }))
  })

  it('disables New Contact when every address book is read-only', () => {
    storeMock.contactListState.lists = [shared]
    storeMock.contactState.contacts = []
    renderWithIntl(<ContactsPage />)

    const create = screen.getByRole('button', { name: 'New Contact' })
    expect(create).toBeDisabled()
    expect(create).toHaveAttribute('title', 'This address book is read-only')
    expect(screen.queryByRole('button', { name: 'Add Contact' })).toBeNull()
  })

  it('stops an open editor and a pending delete confirmation once the address book turns read-only', () => {
    const view = renderWithIntl(<ContactsPage />)
    fireEvent.click(screen.getByText('Local'))
    fireEvent.click(screen.getByRole('button', { name: 'Edit contact' }))
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Delete contact' }))
    expect(screen.getByRole('dialog', { name: 'Delete contact?' })).toBeInTheDocument()

    storeMock.contactListState.lists = [shared, { ...book, accessLevel: 0 }]
    view.rerender(<ContactsPage />)

    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull()
    expect(screen.queryByDisplayValue('111')).toBeNull()
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete contact?' })).getByRole('button', { name: 'Delete contact' }))
    expect(storeMock.contactState.deleteContact).not.toHaveBeenCalled()
    expect(storeMock.contactState.updateContact).not.toHaveBeenCalled()
  })
})

describe('ContactsPage birthdays without a year', () => {
  const book: ContactList = { id: 'book', name: 'Book', color: '#fff', visible: true, accessLevel: 2 }
  const lin: Contact = {
    id: 'lin', uid: 'lin', displayName: 'Lin', name: { prefix: '', given: 'Lin', family: '', suffix: '' },
    phones: [], emails: [], addresses: [], organization: '', title: '', notes: '', birthday: '--05-14',
    photoUrl: null, listId: 'book', created_at: new Date(), updated_at: new Date(),
  }

  beforeEach(() => {
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useDomainSnapshotStore.setState({ appliedEpoch: {} })
    storeMock.contactState.searchQuery = ''
    storeMock.contactState.contacts = [lin]
    storeMock.contactListState.lists = [book]
    storeMock.contactListState.activeListId = null
    storeMock.authState.canWrite.mockReturnValue(true)
    storeMock.contactState.createContact.mockReset()
    storeMock.contactState.createContact.mockResolvedValue({ kind: 'saved', contact: { ...lin, id: 'new' } })
    storeMock.contactState.updateContact.mockReset()
  })

  function createWithBirthday(date: string, noYear: boolean) {
    fireEvent.click(screen.getByRole('button', { name: 'New Contact' }))
    const form = screen.getByRole('dialog', { name: 'New Contact' })
    fireEvent.change(within(form).getByRole('textbox', { name: 'Given name' }), { target: { value: 'Grace' } })
    if (noYear) fireEvent.click(within(form).getByRole('checkbox', { name: 'No year' }))
    fireEvent.change(within(form).getByLabelText('Birthday'), { target: { value: date } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save Contact' }))
  }

  it('saves a new birthday without a year as --MM-DD', async () => {
    renderWithIntl(<ContactsPage />)
    createWithBirthday('1990-05-14', true)
    await waitFor(() => expect(storeMock.contactState.createContact).toHaveBeenCalledTimes(1))
    expect(storeMock.contactState.createContact).toHaveBeenCalledWith(expect.objectContaining({ birthday: '--05-14' }))
  })

  it('still saves a full birthday date by default', async () => {
    renderWithIntl(<ContactsPage />)
    createWithBirthday('1990-05-14', false)
    await waitFor(() => expect(storeMock.contactState.createContact).toHaveBeenCalledTimes(1))
    expect(storeMock.contactState.createContact).toHaveBeenCalledWith(expect.objectContaining({ birthday: '1990-05-14' }))
  })

  it('saves no birthday when "No year" is turned off again in a new contact', async () => {
    renderWithIntl(<ContactsPage />)
    fireEvent.click(screen.getByRole('button', { name: 'New Contact' }))
    const form = screen.getByRole('dialog', { name: 'New Contact' })
    fireEvent.change(within(form).getByRole('textbox', { name: 'Given name' }), { target: { value: 'Grace' } })
    const noYear = within(form).getByRole('checkbox', { name: 'No year' })
    fireEvent.click(noYear)
    fireEvent.change(within(form).getByLabelText('Birthday'), { target: { value: '2000-05-14' } })
    fireEvent.click(noYear)
    expect(within(form).getByLabelText('Birthday')).toHaveValue('')
    fireEvent.click(within(form).getByRole('button', { name: 'Save Contact' }))
    await waitFor(() => expect(storeMock.contactState.createContact).toHaveBeenCalledTimes(1))
    expect(storeMock.contactState.createContact).toHaveBeenCalledWith(expect.objectContaining({ birthday: null }))
  })

  it('shows an existing birthday without a year in the editor and keeps it yearless', () => {
    renderWithIntl(<ContactsPage />)
    fireEvent.click(screen.getByText('Lin'))
    fireEvent.click(screen.getByRole('button', { name: 'Edit contact' }))
    const noYear = screen.getByRole('checkbox', { name: 'No year' })
    const date = screen.getByLabelText('Birthday')
    expect(noYear).toBeChecked()
    expect(date).toHaveValue('2000-05-14')

    // Leaving the field unchanged saves nothing.
    fireEvent.blur(date)
    expect(storeMock.contactState.updateContact).not.toHaveBeenCalled()

    fireEvent.change(date, { target: { value: '2000-06-01' } })
    fireEvent.blur(date)
    expect(storeMock.contactState.updateContact).toHaveBeenLastCalledWith('lin', { birthday: '--06-01' })
  })

  it('never invents a year when "No year" is turned off', () => {
    renderWithIntl(<ContactsPage />)
    fireEvent.click(screen.getByText('Lin'))
    fireEvent.click(screen.getByRole('button', { name: 'Edit contact' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'No year' }))
    const date = screen.getByLabelText('Birthday')
    expect(date).toHaveValue('')
    fireEvent.blur(date)
    expect(storeMock.contactState.updateContact).not.toHaveBeenCalled()

    fireEvent.change(date, { target: { value: '1985-06-01' } })
    fireEvent.blur(date)
    expect(storeMock.contactState.updateContact).toHaveBeenLastCalledWith('lin', { birthday: '1985-06-01' })
  })
})
