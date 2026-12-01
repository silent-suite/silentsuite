import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { create } from 'zustand'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { bumpAccountEpoch } from '@/app/lib/account-epoch'
import { discardLinkedItem } from '@/app/hooks/use-linked-item-selection'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useContactListStore } from '@/app/stores/use-contact-list-store'
import { useContactStore, type StoredContact } from '@/app/stores/use-contact-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { useNotebookStore } from '@/app/stores/use-notebook-store'
import { useNoteStore, type StoredNote } from '@/app/stores/use-note-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import NotesPage from '../page'
import ContactsPage from '../../contacts/page'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  setLinked: vi.fn<(noteId: string, contactId: string, linked: boolean) => Promise<'saved' | 'unavailable' | 'failed'>>(),
  removeUnavailable: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push }) }))
vi.mock('../MarkdownEditor', () => ({ MarkdownEditor: () => <div /> }))

type Unavailable = { id: string; collectionId: string; item: null; linkKey: string }
type LinkRow<T> = Unavailable | { id: string; collectionId: string; item: T }

const useLinkFixture = create<{
  canLink: boolean
  contacts: LinkRow<StoredContact>[]
  notes: LinkRow<StoredNote>[]
}>(() => ({ canLink: true, contacts: [], notes: [] }))

vi.mock('@/app/stores/use-note-contact-link-store', () => ({
  useLinkedContacts: () => useLinkFixture((state) => state.contacts),
  useLinkedNotes: () => useLinkFixture((state) => state.notes),
  useLinkableContacts: () => useContactStore((state) => state.contacts),
  useCanLinkNoteContact: () => useLinkFixture((state) => state.canLink),
  useCanRemoveUnavailableNoteContactLink: () => useLinkFixture((state) => state.canLink),
  useNoteContactLinkStore: (select: (state: object) => unknown) => select({
    status: 'ready',
    setLinked: mocks.setLinked,
    removeUnavailable: mocks.removeUnavailable,
    refresh: async () => {},
  }),
}))

const date = new Date('2026-01-01T00:00:00Z')
const notebook = { id: 'notes', name: 'Notebook', color: '#123456', visible: true, accessLevel: 0 }
const addressBook = { id: 'contacts', name: 'Address book', color: '#123456', visible: true, accessLevel: 0 }

function makeNote(id: string, content: string): StoredNote {
  return { id, uid: id, title: 'Meeting', content, notebookId: notebook.id, created_at: date, updated_at: date, revision: null }
}

function makeContact(id: string, displayName: string, notes: string, listId = addressBook.id): StoredContact {
  return {
    id, uid: id, displayName, listId, name: { prefix: '', given: displayName, family: '', suffix: '' },
    emails: [{ type: 'work', value: `${id}@example.invalid` }], phones: [], addresses: [], organization: '',
    title: '', notes, birthday: null, photoUrl: '', created_at: date, updated_at: date, revision: null,
  }
}

const linkedNote = makeNote('linked-note', 'Notes from this meeting')
const otherNote = makeNote('other-note', 'Notes from a different meeting')
const linkedContact = makeContact('linked-contact', 'Alex', 'Personal notes for the right contact')
const otherContact = makeContact('other-contact', 'Alex', 'Personal notes for a different contact')
const secondContact = makeContact('second-contact', 'Mara', '')
const hiddenContact = makeContact('hidden-contact', 'Hidden Contact', '', 'hidden-address-book')
const allContacts = [otherContact, linkedContact, secondContact, hiddenContact]

function openNote() {
  fireEvent.click(screen.getByRole('button', { name: /Notes from this meeting/ }))
}

function openContact() {
  fireEvent.click(screen.getByRole('button', { name: /\blinked-contact@example\.invalid$/ }))
}

beforeEach(() => {
  bumpAccountEpoch()
  discardLinkedItem('contacts')
  discardLinkedItem('notes')
  vi.clearAllMocks()
  mocks.setLinked.mockResolvedValue('saved')
  mocks.removeUnavailable.mockResolvedValue('saved')
  useLinkFixture.setState(useLinkFixture.getInitialState(), true)
  useEtebaseStore.setState({
    ...useEtebaseStore.getInitialState(),
    accountFingerprint: 'account-a',
    domainLoadState: { ...useEtebaseStore.getInitialState().domainLoadState, notes: 'loaded', contacts: 'loaded' },
  })
  useExperimentalStore.setState({ hydrated: true, notesAccounts: ['account-a'] })
  useAuthStore.setState({ canWrite: () => true })
  useNotebookStore.setState({ lists: [notebook] })
  useContactListStore.setState({
    lists: [addressBook, { ...addressBook, id: 'hidden-address-book', visible: false }],
  })
  useNoteStore.setState({ notes: [otherNote, linkedNote], updateNote: vi.fn() })
  useContactStore.setState({ contacts: allContacts, searchQuery: '', updateContact: vi.fn() })
})

afterEach(() => {
  useAuthStore.setState(useAuthStore.getInitialState(), true)
  useContactListStore.setState(useContactListStore.getInitialState(), true)
  useContactStore.setState(useContactStore.getInitialState(), true)
  useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
  useExperimentalStore.setState(useExperimentalStore.getInitialState(), true)
  useNotebookStore.setState(useNotebookStore.getInitialState(), true)
  useNoteStore.setState(useNoteStore.getInitialState(), true)
  usePreferencesStore.setState(usePreferencesStore.getInitialState(), true)
})

describe('private Notes and Contacts links', () => {
  it('picks multiple contacts on a readable note and opens either exact linked item', async () => {
    mocks.setLinked.mockImplementation(async (noteId, contactId, linked) => {
      const contact = allContacts.find((entry) => entry.id === contactId)!
      useLinkFixture.setState((state) => ({
        contacts: linked
          ? [...state.contacts, { id: contact.id, collectionId: addressBook.id, item: contact }]
          : state.contacts.filter((entry) => entry.id !== contactId),
        notes: contactId === linkedContact.id
          ? (linked ? [{ id: noteId, collectionId: notebook.id, item: linkedNote }] : [])
          : state.notes,
      }))
      return 'saved'
    })
    const view = renderWithIntl(<NotesPage />)
    openNote()
    const opener = screen.getByRole('button', { name: 'Link contacts' })
    opener.focus()
    fireEvent.click(opener)
    const dialog = within(screen.getByRole('dialog', { name: 'Link contacts' }))
    const search = dialog.getByRole('searchbox', { name: 'Search contacts' })
    await waitFor(() => expect(search).toHaveFocus())
    expect(dialog.queryByText('Hidden Contact')).not.toBeInTheDocument()
    expect(dialog.getByRole('checkbox', { name: 'Alex other-contact@example.invalid' })).toBeVisible()
    fireEvent.change(search, { target: { value: 'linked-contact@example.invalid' } })
    expect(dialog.queryByRole('checkbox', { name: 'Alex other-contact@example.invalid' })).not.toBeInTheDocument()
    fireEvent.click(dialog.getByRole('checkbox', { name: 'Alex linked-contact@example.invalid' }))
    fireEvent.change(search, { target: { value: 'Mara' } })
    fireEvent.click(dialog.getByRole('checkbox', { name: 'Mara second-contact@example.invalid' }))
    fireEvent.click(dialog.getByRole('button', { name: 'Link 2 contacts' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(opener).toHaveFocus()
    expect(mocks.setLinked.mock.calls).toEqual([
      [linkedNote.id, linkedContact.id, true],
      [linkedNote.id, secondContact.id, true],
    ])
    expect(useNoteStore.getState().updateNote).not.toHaveBeenCalled()

    const linkedContacts = within(screen.getByRole('list', { name: 'Linked contacts' }))
    expect(linkedContacts.getByRole('button', { name: 'Mara' })).toBeVisible()
    fireEvent.click(linkedContacts.getByRole('button', { name: 'Remove link to Mara' }))
    await waitFor(() => expect(linkedContacts.queryByRole('button', { name: 'Mara' })).not.toBeInTheDocument())
    expect(mocks.setLinked).toHaveBeenLastCalledWith(linkedNote.id, secondContact.id, false)
    fireEvent.click(linkedContacts.getByRole('button', { name: 'Alex' }))
    expect(mocks.push.mock.calls).toEqual([['/contacts']])
    view.rerender(<ContactsPage />)
    expect(await screen.findByText(linkedContact.notes)).toBeVisible()
    expect(screen.queryByText(otherContact.notes)).not.toBeInTheDocument()

    const linkedNotes = within(screen.getByRole('list', { name: 'Linked notes' }))
    fireEvent.click(linkedNotes.getByRole('button', { name: 'Meeting' }))
    expect(mocks.push.mock.calls).toEqual([['/contacts'], ['/notes']])
    view.rerender(<NotesPage />)
    expect(screen.getByRole('button', { name: /Notes from this meeting/ })).toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('button', { name: /Notes from a different meeting/ })).not.toHaveAttribute('aria-current')
  })

  it('shows a proved unavailable note on the contact and removes only its private link', async () => {
    const unavailable = { id: linkedNote.id, collectionId: notebook.id, item: null, linkKey: 'absent-note-exact-link' } as const
    renderWithIntl(<ContactsPage />)
    openContact()
    expect(screen.queryByText('Unavailable note')).not.toBeInTheDocument()
    act(() => useLinkFixture.setState({ notes: [unavailable] }))
    const row = within(screen.getByRole('list', { name: 'Linked notes' }))
    expect(row.getByText('Unavailable note')).toBeVisible()
    expect(row.queryByRole('button', { name: 'Meeting' })).not.toBeInTheDocument()
    fireEvent.click(row.getByRole('button', { name: 'Remove link to Unavailable note' }))
    await waitFor(() => expect(mocks.removeUnavailable).toHaveBeenCalledWith(unavailable.linkKey))
    expect(mocks.setLinked).not.toHaveBeenCalled()
    expect(useContactStore.getState().updateContact).not.toHaveBeenCalled()
    expect(screen.getByText(linkedContact.notes)).toBeVisible()

    act(() => useNotebookStore.setState({ lists: [{ ...notebook, visible: false }] }))
    expect(screen.queryByText('Unavailable note')).not.toBeInTheDocument()
    act(() => useNotebookStore.setState({ lists: [notebook] }))
    act(() => useExperimentalStore.setState({ notesAccounts: [] }))
    expect(screen.queryByRole('list', { name: 'Linked notes' })).not.toBeInTheDocument()
  })

  it('removes a proved unavailable contact from the note without opening it', async () => {
    const unavailable = { id: linkedContact.id, collectionId: addressBook.id, item: null, linkKey: 'absent-contact-exact-link' } as const
    useLinkFixture.setState({ contacts: [unavailable] })
    renderWithIntl(<NotesPage />)
    openNote()
    const row = within(screen.getByRole('list', { name: 'Linked contacts' }))
    expect(row.getByText('Unavailable contact')).toBeVisible()
    expect(row.queryByRole('button', { name: 'Alex' })).not.toBeInTheDocument()
    fireEvent.click(row.getByRole('button', { name: 'Remove link to Unavailable contact' }))
    await waitFor(() => expect(mocks.removeUnavailable).toHaveBeenCalledWith(unavailable.linkKey))
    expect(mocks.push).not.toHaveBeenCalled()
    expect(mocks.setLinked).not.toHaveBeenCalled()
    expect(useNoteStore.getState().updateNote).not.toHaveBeenCalled()
  })

  it('shows dated linked notes newest first, ahead of unavailable links', () => {
    const latest = new Date(2026, 1, 14, 12)
    const oldest = new Date(2026, 0, 3, 12)
    const snapshots = [
      { id: 'old', title: 'Older note', updated_at: oldest },
      { id: 'b-new', title: 'Second latest note', updated_at: latest },
      { id: 'a-new', title: 'First latest note', updated_at: latest },
      { id: 'undated', title: 'Undated note', updated_at: new Date(NaN) },
    ]
    usePreferencesStore.setState({ dateFormat: 'YYYY-MM-DD' })
    useLinkFixture.setState({ notes: [
      { id: 'removed', collectionId: notebook.id, item: null, linkKey: 'absent-note-exact-link' },
      ...snapshots.map((item) => ({ id: item.id, collectionId: notebook.id, item: { ...linkedNote, ...item } })),
    ] })
    renderWithIntl(<ContactsPage />)
    openContact()
    const rows = within(screen.getByRole('list', { name: 'Linked notes' })).getAllByRole('listitem')
    expect(rows.map((row) => row.textContent)).toEqual([
      'First latest noteEdited 2026-02-14',
      'Second latest noteEdited 2026-02-14',
      'Older noteEdited 2026-01-03',
      'Undated note',
      'Unavailable note',
    ])
    expect(within(rows[0]!).getByRole('button', { name: 'First latest note' })).toHaveAccessibleDescription('Edited 2026-02-14')
  })

  it('unlinks a resolved note from Contacts without editing the contact', async () => {
    useLinkFixture.setState({ notes: [{ id: linkedNote.id, collectionId: notebook.id, item: linkedNote }] })
    renderWithIntl(<ContactsPage />)
    openContact()
    fireEvent.click(screen.getByRole('button', { name: 'Remove link to Meeting' }))
    await waitFor(() => expect(mocks.setLinked).toHaveBeenCalledWith(linkedNote.id, linkedContact.id, false))
    expect(useContactStore.getState().updateContact).not.toHaveBeenCalled()
  })

  it('keeps failed selections for retry and hides writes when account mutation is unavailable', async () => {
    mocks.setLinked.mockResolvedValueOnce('failed')
    renderWithIntl(<NotesPage />)
    openNote()
    const opener = screen.getByRole('button', { name: 'Link contacts' })
    fireEvent.click(opener)
    const dialog = within(screen.getByRole('dialog', { name: 'Link contacts' }))
    const choice = dialog.getByRole('checkbox', { name: 'Alex linked-contact@example.invalid' })
    fireEvent.click(choice)
    fireEvent.click(dialog.getByRole('button', { name: 'Link 1 contact' }))
    expect(await dialog.findByRole('alert')).toHaveTextContent('Some contacts could not be linked.')
    expect(choice).toBeChecked()
    act(() => useLinkFixture.setState({ canLink: false }))
    expect(dialog.getByRole('button', { name: 'Link 1 contact' })).toBeDisabled()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(opener).toBeDisabled()
  })

  it('discards an old account navigation even if the new account has the same item ID', () => {
    useLinkFixture.setState({ notes: [{ id: linkedNote.id, collectionId: notebook.id, item: linkedNote }] })
    const view = renderWithIntl(<ContactsPage />)
    openContact()
    fireEvent.click(within(screen.getByRole('list', { name: 'Linked notes' })).getByRole('button', { name: 'Meeting' }))
    act(() => {
      bumpAccountEpoch()
      useExperimentalStore.setState({ notesAccounts: ['account-a', 'account-b'] })
      useEtebaseStore.setState({ accountFingerprint: 'account-b' })
      useLinkFixture.setState({ notes: [] })
    })
    expect(screen.queryByText(linkedContact.notes)).not.toBeInTheDocument()
    view.rerender(<NotesPage />)
    expect(screen.getByRole('button', { name: /Notes from this meeting/ })).not.toHaveAttribute('aria-current')
  })
})
