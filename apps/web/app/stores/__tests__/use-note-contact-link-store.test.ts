import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NoteContactPair } from '@silentsuite/core'
import { bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { noteContactLinkMoveCommitted, requestNoteContactLinkRefresh, resetNoteContactLinks } from '@/app/lib/note-contact-links/trigger'
import { useAuthStore } from '../use-auth-store'
import { useContactStore } from '../use-contact-store'
import { useEtebaseStore } from '../use-etebase-store'
import { useExperimentalStore } from '../use-experimental-store'
import { useNoteStore } from '../use-note-store'
import { useSyncStore } from '../use-sync-store'
import {
  startNoteContactLinkSession,
  useCanLinkNoteContact,
  useCanRemoveUnavailableNoteContactLink,
  useLinkedContacts,
  useLinkedNotes,
  useLinkableContacts,
  useNoteContactLinkStore,
} from '../use-note-contact-link-store'

const transport = vi.hoisted(() => ({
  create: vi.fn(),
  read: vi.fn(),
  setLinked: vi.fn(),
  remapNote: vi.fn(),
}))

vi.mock('@silentsuite/core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@silentsuite/core')>(),
  createNoteContactLinkTransport: transport.create,
}))

const pair: NoteContactPair = {
  note: { collectionUid: 'notebook', itemUid: 'note' },
  contact: { collectionUid: 'address-book', itemUid: 'contact' },
}
const otherPair: NoteContactPair = {
  note: { collectionUid: 'notebook', itemUid: 'another-note' },
  contact: { collectionUid: 'address-book', itemUid: 'contact' },
}
const book = { uid: pair.contact.collectionUid, accessLevel: 0, stoken: 'book-token' }
const notebook = { uid: pair.note.collectionUid, accessLevel: 0, stoken: 'note-token' }
const note = { id: pair.note.itemUid, notebookId: notebook.uid, title: 'Same title' }
const contact = { id: pair.contact.itemUid, listId: book.uid, displayName: 'Same name' }
const fetchItem = vi.fn()
const fetchCollection = vi.fn()
let stop: (() => void) | undefined

type Guards = { assertCurrent: () => void; assertWritable: () => void }

function account() {
  return { getCollectionManager: () => ({ fetch: fetchCollection, getItemManager: () => ({ fetch: fetchItem }) }) }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => { resolve = settle })
  return { promise, resolve }
}

function install(fingerprint = 'account-a') {
  useEtebaseStore.setState({
    isInitialized: true,
    account: account(),
    accountFingerprint: fingerprint,
    collections: { calendar: [], tasks: [], contacts: [book], notes: [notebook], preferences: [] },
    domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded', preferences: 'unknown' },
    itemCache: new Map([[note.id, { uid: note.id }], [contact.id, { uid: contact.id }]]),
    itemTypeMap: new Map([[note.id, 'notes'], [contact.id, 'contacts']]),
    itemCollectionMap: new Map([[note.id, notebook.uid], [contact.id, book.uid]]),
  })
  useNoteStore.setState({ notes: [note] as never[] })
  useContactStore.setState({ contacts: [contact] as never[] })
}

function removeNote() {
  const state = useEtebaseStore.getState()
  const cache = new Map(state.itemCache)
  const types = new Map(state.itemTypeMap)
  const scopes = new Map(state.itemCollectionMap)
  cache.delete(note.id)
  types.delete(note.id)
  scopes.delete(note.id)
  useEtebaseStore.setState({ itemCache: cache, itemTypeMap: types, itemCollectionMap: scopes })
  useNoteStore.setState({ notes: [] })
}

function start() {
  stop = startNoteContactLinkSession()
  return useNoteContactLinkStore.getState().refresh()
}

beforeEach(() => {
  vi.resetAllMocks()
  bumpAccountEpoch()
  useAuthStore.setState({ canWrite: () => true })
  useSyncStore.setState({ isOnline: true })
  useExperimentalStore.setState({ hydrated: true, notesAccounts: ['account-a'] })
  install()
  fetchCollection.mockImplementation(async (uid) => uid === notebook.uid ? notebook : book)
  fetchItem.mockResolvedValue({ uid: note.id, isDeleted: true, verify: () => true })
  transport.read.mockResolvedValue([])
  transport.create.mockImplementation((_account, guards: Guards) => ({
    read: async () => {
      guards.assertCurrent()
      const pairs = await transport.read()
      guards.assertCurrent()
      return pairs
    },
    setLinked: async (target: NoteContactPair, linked: boolean, beforeWrite: () => Promise<void>) => {
      await beforeWrite()
      guards.assertWritable()
      return transport.setLinked(target, linked)
    },
    remapNote: async (source: NoteContactPair['note'], destination: NoteContactPair['note']) => {
      guards.assertWritable()
      return transport.remapNote(source, destination)
    },
  }))
})

afterEach(() => {
  stop?.()
  stop = undefined
  useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
  useNoteStore.setState({ notes: [] })
  useContactStore.setState({ contacts: [] })
})

describe('private Notes and Contacts link session', () => {
  it('starts on per-account opt-in and discovers new pairs on an otherwise idle sync tick', async () => {
    useExperimentalStore.setState({ notesAccounts: [] })
    await start()
    requestNoteContactLinkRefresh(getAccountEpoch())
    expect(transport.create).not.toHaveBeenCalled()
    expect(useNoteContactLinkStore.getState().status).toBe('idle')

    useExperimentalStore.setState({ notesAccounts: ['account-a'] })
    await useNoteContactLinkStore.getState().refresh()
    expect(useNoteContactLinkStore.getState().links).toEqual([])
    transport.read.mockResolvedValue([pair])
    requestNoteContactLinkRefresh(getAccountEpoch())
    await useNoteContactLinkStore.getState().refresh()
    expect(useNoteContactLinkStore.getState().links).toEqual([{ noteId: note.id, contactId: contact.id }])
  })

  it('links both ways when endpoints are shared read-only and refuses without online account write access', async () => {
    await start()
    useContactStore.setState({ contacts: [contact, { id: 'temporary', listId: book.uid }] as never[] })
    const { result } = renderHook(() => ({
      contacts: useLinkedContacts(note.id),
      notes: useLinkedNotes(contact.id),
      candidates: useLinkableContacts(),
      canLink: useCanLinkNoteContact(note.id, contact.id),
    }))
    expect(result.current.canLink).toBe(true)
    expect(result.current.candidates).toEqual([contact])
    const actions = useNoteContactLinkStore.getState()
    transport.setLinked.mockResolvedValue([pair])
    await act(async () => { expect(await actions.setLinked(note.id, contact.id, true)).toBe('saved') })
    expect(result.current.contacts).toEqual([{ id: contact.id, collectionId: book.uid, item: contact }])
    expect(result.current.notes).toEqual([{ id: note.id, collectionId: notebook.uid, item: note }])

    act(() => useAuthStore.setState({ canWrite: () => false }))
    expect(result.current.canLink).toBe(false)
    expect(await actions.setLinked(note.id, contact.id, false)).toBe('unavailable')
    act(() => {
      useAuthStore.setState({ canWrite: () => true })
      useSyncStore.setState({ isOnline: false })
    })
    expect(result.current.canLink).toBe(false)
    expect(await actions.setLinked(note.id, contact.id, false)).toBe('unavailable')
    expect(transport.setLinked).toHaveBeenCalledTimes(1)
  })

  it('never publishes an old read after opt-out or a new account restores', async () => {
    const old = deferred<NoteContactPair[]>()
    transport.read.mockReturnValueOnce(old.promise)
    const pending = start()
    await waitFor(() => expect(transport.read).toHaveBeenCalledTimes(1))
    useExperimentalStore.setState({ notesAccounts: [] })
    expect(useNoteContactLinkStore.getState().status).toBe('idle')
    useExperimentalStore.setState({ notesAccounts: ['account-b'] })
    bumpAccountEpoch()
    resetNoteContactLinks()
    // Old account writes to its display map before the replacement is published.
    useEtebaseStore.setState({ itemCache: new Map() })
    expect(transport.read).toHaveBeenCalledTimes(1)
    install('account-b')
    await useNoteContactLinkStore.getState().refresh()
    old.resolve([pair])
    await pending
    expect(useNoteContactLinkStore.getState().links).toEqual([])
    expect(useNoteContactLinkStore.getState().status).toBe('ready')
  })

  it('ignores a queued pair write when the exact endpoint scope changes', async () => {
    await start()
    const hold = deferred<NoteContactPair[]>()
    transport.read.mockReturnValueOnce(hold.promise)
    const outstanding = useNoteContactLinkStore.getState().refresh()
    const link = useNoteContactLinkStore.getState().setLinked(note.id, contact.id, true)
    useEtebaseStore.setState({ itemCollectionMap: new Map([[note.id, notebook.uid], [contact.id, 'other-book']]) })
    hold.resolve([])
    await outstanding
    expect(await link).toBe('unavailable')
    expect(transport.setLinked).not.toHaveBeenCalled()
  })

  it('offers exact removal after scoped absence and tombstones only that pair', async () => {
    transport.read.mockResolvedValue([pair, otherPair])
    removeNote()
    await start()
    const { result } = renderHook(() => useLinkedNotes(contact.id))
    const unavailable = result.current[0]
    expect(unavailable).toMatchObject({ id: note.id, collectionId: notebook.uid, item: null })
    if (!unavailable || unavailable.item !== null) throw new Error('Expected unavailable note row')
    const { result: canRemove } = renderHook(() => useCanRemoveUnavailableNoteContactLink(unavailable.linkKey))
    expect(canRemove.current).toBe(true)
    transport.setLinked.mockResolvedValue([otherPair])
    await act(async () => {
      expect(await useNoteContactLinkStore.getState().removeUnavailable(unavailable.linkKey)).toBe('saved')
    })
    expect(transport.setLinked).toHaveBeenCalledExactlyOnceWith(pair, false)
    expect(result.current).toEqual([])
    expect(canRemove.current).toBe(false)
  })

  it('withholds stale proof on a failed domain and refuses a collection-revocation 404', async () => {
    transport.read.mockResolvedValue([pair])
    removeNote()
    const etebase = useEtebaseStore.getState()
    useEtebaseStore.setState({ domainLoadState: { ...etebase.domainLoadState, notes: 'failed' } })
    await start()
    const { result } = renderHook(() => useLinkedNotes(contact.id))
    expect(result.current).toEqual([])
    expect(fetchItem).not.toHaveBeenCalled()
    const notFound = Object.assign(new Error(), { name: 'NotFoundError' })
    fetchItem.mockRejectedValue(notFound)
    fetchCollection.mockResolvedValueOnce(notebook).mockRejectedValueOnce(notFound)
    await act(async () => {
      useEtebaseStore.setState({ domainLoadState: etebase.domainLoadState })
      await useNoteContactLinkStore.getState().refresh()
    })
    expect(result.current).toEqual([])
    expect(useNoteContactLinkStore.getState().missing.size).toBe(0)
    expect(transport.setLinked).not.toHaveBeenCalled()
  })

  it('drops unavailable rows when the current private inventory cannot be read', async () => {
    transport.read.mockResolvedValue([pair])
    removeNote()
    await start()
    const { result } = renderHook(() => useLinkedNotes(contact.id))
    expect(result.current).toHaveLength(1)
    transport.read.mockRejectedValue(new Error('inventory unavailable'))
    await act(async () => { await useNoteContactLinkStore.getState().refresh() })
    expect(useNoteContactLinkStore.getState().status).toBe('error')
    expect(result.current).toEqual([])
  })

  it('drops the unavailable action if the exact endpoint becomes live before dispatch', async () => {
    transport.read.mockResolvedValue([pair])
    removeNote()
    await start()
    const key = [...useNoteContactLinkStore.getState().missing.keys()][0]!
    fetchItem.mockResolvedValue({ uid: note.id, isDeleted: false })
    expect(await useNoteContactLinkStore.getState().removeUnavailable(key)).toBe('unavailable')
    expect(useNoteContactLinkStore.getState().missing.size).toBe(0)
    expect(transport.setLinked).not.toHaveBeenCalled()
  })

  it('retries a confirmed move on the next sync trigger using exact source and destination scopes', async () => {
    await start()
    const epoch = getAccountEpoch()
    const destination = { collectionUid: 'destination', itemUid: 'moved-note' }
    transport.remapNote.mockRejectedValueOnce(new Error('uncertain')).mockResolvedValue([{ ...pair, note: destination }])
    noteContactLinkMoveCommitted({ epoch, source: pair.note, destination })
    await useNoteContactLinkStore.getState().refresh()
    expect(useNoteContactLinkStore.getState().status).toBe('error')
    requestNoteContactLinkRefresh(epoch)
    await useNoteContactLinkStore.getState().refresh()
    expect(transport.remapNote.mock.calls).toEqual([[pair.note, destination], [pair.note, destination]])
    expect(useNoteContactLinkStore.getState().pairs).toEqual([{ ...pair, note: destination }])
  })
})
