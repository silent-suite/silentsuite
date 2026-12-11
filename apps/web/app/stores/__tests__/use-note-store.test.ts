import { describe, it, expect, beforeEach, onTestFinished, vi } from 'vitest'
import type { Note } from '@silentsuite/core'
import { useNoteStore } from '../use-note-store'
import { useEtebaseStore } from '../use-etebase-store'
import { useNotebookStore } from '../use-notebook-store'
import { useAuthStore } from '../use-auth-store'
import { AccountBoundaryChangedError, bumpAccountEpoch } from '@/app/lib/account-epoch'

const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn() }))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
// A refused session token ends the session in the auth store (#1267); here only that it was asked to.
const refusal = vi.hoisted(() => ({ endSessionOnSyncRefusal: vi.fn(async (err: unknown) => (err as { name?: string } | null)?.name === 'UnauthorizedError') }))
vi.mock('@/app/lib/sync-session-refusal', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/sync-session-refusal')>(),
  endSessionOnSyncRefusal: refusal.endSessionOnSyncRefusal,
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/**
 * Account boundaries as the auth store crosses them: logout bumps the epoch
 * and clears account state; replacement then loads the next account's notes.
 */
const OTHER_ACCOUNT_NOTE: Note = {
  id: 'b-note',
  uid: 'b-note',
  title: 'B',
  content: 'Account B body',
  notebookId: 'b-notes',
  created_at: new Date(0),
  updated_at: new Date(0),
}
const boundaries = {
  logout: { cross: () => {
    bumpAccountEpoch()
    useNoteStore.setState({ notes: [] })
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
  }, notesAfter: [] as Note[] },
  replacement: { cross: () => {
    bumpAccountEpoch()
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useNoteStore.setState({ notes: [OTHER_ACCOUNT_NOTE] })
  }, notesAfter: [OTHER_ACCOUNT_NOTE] },
}
type Boundary = keyof typeof boundaries
type Completion = 'success' | 'false' | 'throw' | 'boundary'
const staleCases = (Object.keys(boundaries) as Boundary[]).flatMap((boundary) => (
  (['success', 'false', 'throw', 'boundary'] as Completion[]).map((completion) => [boundary, completion] as const)
))

function settle<T>(pending: ReturnType<typeof deferred<T>>, completion: Completion, success: T, failure: T) {
  if (completion === 'success') pending.resolve(success)
  else if (completion === 'false') pending.resolve(failure)
  else if (completion === 'throw') pending.reject(new Error('boom'))
  else pending.reject(new AccountBoundaryChangedError())
}

function note(id: string, overrides: Partial<Note> = {}): Note {
  return {
    id,
    uid: id,
    title: 'Note',
    content: 'Body',
    notebookId: 'notes-1',
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  }
}

const UNREADABLE_TOAST = 'Note not moved: some of its details could not be read. It stays in its notebook, unchanged.'
const CHANGED_TOAST = 'Note not moved: it changed since this page loaded it. It stays in its notebook. Move it again after sync finishes.'
const NOT_A_NOTE_TOAST = 'Note not moved: another app changed it into an item that is not a note. It stays in its notebook, unchanged.'

/** A cached SDK item saved at `revision` whose metadata decodes through `getMeta`. */
function savedItem(revision: string, getMeta: () => unknown = () => ({ name: 'Note', mtime: 1 })) {
  return { etag: revision, encryptedItem: { lastEtag: revision }, getMeta }
}

function etebase(overrides: Record<string, unknown>) {
  useEtebaseStore.setState({ account: {}, itemCache: new Map(), ...overrides } as any)
}

describe('useNoteStore', () => {
  beforeEach(() => {
    toastMock.showErrorToast.mockReset()
    useAuthStore.setState({ subscriptionStatus: 'active' })
    useNoteStore.setState({ notes: [], syncStatus: 'synced' })
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useNotebookStore.setState({
      lists: [{ id: 'notes-1', name: 'Notes', color: '#fff', visible: true, accessLevel: 1 }],
      activeListId: 'all',
    })
  })

  describe('createNote', () => {
    it('creates the Etebase item with the body as content and the title/mtime as item meta', async () => {
      const createItem = vi.fn(async () => 'remote-note')
      etebase({ createItem })

      const created = await useNoteStore.getState().createNote({ title: 'Titled', content: '# Hi' })

      expect(createItem).toHaveBeenCalledWith(
        'notes',
        '# Hi',
        undefined,
        'notes-1',
        { name: 'Titled', mtime: created.updated_at.getTime() },
        // Receives the committed SDK item so the note publishes its paired saved revision (#744).
        expect.any(Function),
        // The page words a failure itself, so the shared "try again" toasts are off for a new note.
        { suppressErrorToast: true, onRefused: expect.any(Function), onQueued: expect.any(Function) },
      )
      expect(created).toMatchObject({ id: 'remote-note', uid: 'remote-note', title: 'Titled', content: '# Hi', notebookId: 'notes-1', revision: null })
      expect(useNoteStore.getState().notes).toEqual([created])
    })

    it('defaults an empty title to Untitled and an empty body', async () => {
      const createItem = vi.fn(async () => 'remote-note')
      etebase({ createItem })

      const created = await useNoteStore.getState().createNote()

      expect(created.title).toBe('Untitled')
      expect(created.content).toBe('')
    })

    it('adds nothing locally and rejects when the item cannot be created', async () => {
      etebase({ createItem: vi.fn(async () => null) })

      // No reason was reported: no session or no collection to create it in.
      await expect(useNoteStore.getState().createNote({ title: 'Lost' })).rejects.toMatchObject({ name: 'NoteNotCreatedError', reason: 'unavailable', message: 'Note could not be saved.' })

      expect(useNoteStore.getState().notes).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it.each(['queue-refused', 'failed'] as const)('rejects with the reason the shared store reports (%s), with no toast of its own', async (reason) => {
      const createItem = vi.fn(async (...args: unknown[]) => {
        const options = args[6] as { onRefused: (reason: string) => void }
        options.onRefused(reason)
        return null
      })
      etebase({ createItem })

      await expect(useNoteStore.getState().createNote({ title: 'Lost' })).rejects.toMatchObject({ name: 'NoteNotCreatedError', reason })

      expect(createItem).toHaveBeenCalledTimes(1)
      expect(useNoteStore.getState().notes).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it('rejects with no session as no-session, without calling the shared store', async () => {
      const createItem = vi.fn(async () => 'remote-note')
      useEtebaseStore.setState({ account: null, createItem } as any)

      await expect(useNoteStore.getState().createNote({ title: 'Lost' })).rejects.toMatchObject({ reason: 'no-session' })

      expect(createItem).not.toHaveBeenCalled()
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it('rejects as queued when the shared store queued the create, and adds no note to the list', async () => {
      const createItem = vi.fn(async (...args: unknown[]) => {
        const options = args[6] as { onQueued: () => void }
        options.onQueued()
        return null
      })
      etebase({ createItem })

      await expect(useNoteStore.getState().createNote({ title: 'Later' })).rejects.toMatchObject({ name: 'NoteNotCreatedError', reason: 'queued' })

      expect(useNoteStore.getState().notes).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it('rejects as failed, with no generic try-again toast, when creation throws', async () => {
      etebase({ createItem: vi.fn(async () => { throw new Error('boom') }) })
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      await expect(useNoteStore.getState().createNote({ title: 'Lost' })).rejects.toMatchObject({ name: 'NoteNotCreatedError', reason: 'failed' })

      expect(useNoteStore.getState().notes).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      errorSpy.mockRestore()
    })

    it('targets the active notebook when it is shown and writable, else the first shown writable notebook', async () => {
      const createItem = vi.fn(async () => 'remote-note')
      etebase({ createItem })
      useNotebookStore.setState({
        lists: [
          { id: 'readonly', name: 'Shared', color: '#fff', visible: true, accessLevel: 0 },
          { id: 'hidden', name: 'Hidden', color: '#fff', visible: false, accessLevel: 2 },
          { id: 'mine', name: 'Mine', color: '#fff', visible: true, accessLevel: 2 },
        ],
        activeListId: 'readonly',
      })

      expect((await useNoteStore.getState().createNote()).notebookId).toBe('mine')

      useNotebookStore.setState({ activeListId: 'hidden' })
      expect((await useNoteStore.getState().createNote()).notebookId).toBe('mine')

      useNotebookStore.getState().toggleVisibility('hidden')
      expect((await useNoteStore.getState().createNote()).notebookId).toBe('hidden')
    })

    it('refuses read-only notebooks and notebooks without a known access level', async () => {
      const createItem = vi.fn(async () => 'remote-note')
      etebase({ createItem })
      useNotebookStore.setState({
        lists: [
          { id: 'readonly', name: 'Shared', color: '#fff', visible: true, accessLevel: 0 },
          { id: 'default', name: 'Personal Notes', color: '#fff', visible: true },
        ],
        activeListId: 'all',
      })

      await expect(useNoteStore.getState().createNote({ notebookId: 'readonly' })).rejects.toThrow('No writable notebook')
      await expect(useNoteStore.getState().createNote()).rejects.toThrow('No writable notebook')
      expect(createItem).not.toHaveBeenCalled()
      expect(useNoteStore.getState().notes).toEqual([])
    })

    it('rejects when the account is read-only', async () => {
      useAuthStore.setState({ subscriptionStatus: 'expired' })
      await expect(useNoteStore.getState().createNote()).rejects.toThrow('subscription')
    })
  })

  describe('updateNote', () => {
    it('sends the body as content and the title/mtime as meta, keeping offline content encrypted locally', async () => {
      const updateItem = vi.fn(async () => 'remote')
      etebase({ updateItem, itemCache: new Map([['note-1', {}]]) })
      useNoteStore.setState({ notes: [note('note-1')] })

      await expect(useNoteStore.getState().updateNote('note-1', { title: 'Updated', content: 'new body' })).resolves.toBe(true)

      const stored = useNoteStore.getState().notes[0]!
      expect(stored).toMatchObject({ title: 'Updated', content: 'new body' })
      expect(updateItem).toHaveBeenCalledWith('notes', 'note-1', 'new body', {
        meta: { name: 'Updated', mtime: stored.updated_at.getTime() },
        persistEncryptedOfflineContent: true,
        collectionUid: 'notes-1',
      })
    })

    it('reports true for a queued offline save and false when the save failed', async () => {
      const updateItem = vi.fn(async () => 'queued' as const)
      etebase({ updateItem, itemCache: new Map([['note-1', {}]]) })
      useNoteStore.setState({ notes: [note('note-1')] })
      await expect(useNoteStore.getState().updateNote('note-1', { content: 'offline' })).resolves.toBe(true)

      updateItem.mockResolvedValueOnce(false as never)
      await expect(useNoteStore.getState().updateNote('note-1', { content: 'failed' })).resolves.toBe(false)
    })

    it('reports false and toasts when the etebase store throws', async () => {
      etebase({ updateItem: vi.fn(async () => { throw new Error('boom') }), itemCache: new Map([['note-1', {}]]) })
      useNoteStore.setState({ notes: [note('note-1')] })
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      await expect(useNoteStore.getState().updateNote('note-1', { content: 'x' })).resolves.toBe(false)

      expect(toastMock.showErrorToast).toHaveBeenCalledWith('Failed to save note. Please try again.')
      errorSpy.mockRestore()
    })

    it('reports false with no try-again toast when the sync server refuses the session (#1267)', async () => {
      const unauthorized = Object.assign(new Error('synthetic refusal'), { name: 'UnauthorizedError' })
      etebase({ updateItem: vi.fn(async () => { throw unauthorized }), itemCache: new Map([['note-1', {}]]) })
      useNoteStore.setState({ notes: [note('note-1')] })
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      toastMock.showErrorToast.mockClear()

      await expect(useNoteStore.getState().updateNote('note-1', { content: 'x' })).resolves.toBe(false)

      // The session ends instead, and the sign-in page says what was kept.
      expect(refusal.endSessionOnSyncRefusal).toHaveBeenCalledWith(unauthorized)
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      errorSpy.mockRestore()
    })

    it('ignores unknown notes and notes in read-only notebooks', async () => {
      const updateItem = vi.fn(async () => 'remote')
      etebase({ updateItem, itemCache: new Map([['shared-1', {}]]) })
      useNotebookStore.setState({
        lists: [
          { id: 'notes-1', name: 'Notes', color: '#fff', visible: true, accessLevel: 1 },
          { id: 'shared', name: 'Shared', color: '#fff', visible: true, accessLevel: 0 },
        ],
      })
      useNoteStore.setState({ notes: [note('shared-1', { notebookId: 'shared' })] })

      await expect(useNoteStore.getState().updateNote('missing', { title: 'x' })).resolves.toBe(false)
      await expect(useNoteStore.getState().updateNote('shared-1', { title: 'x' })).resolves.toBe(false)

      expect(updateItem).not.toHaveBeenCalled()
      expect(useNoteStore.getState().notes[0]!.title).toBe('Note')
    })

    it('still hands an edit to the store when no Etebase item is in memory, as after a reload while offline', async () => {
      const updateItem = vi.fn(async () => 'queued' as const)
      etebase({ updateItem, itemCache: new Map() })
      useNoteStore.setState({ notes: [note('cached-1', { title: 'Cached', content: 'old' })] })

      await expect(useNoteStore.getState().updateNote('cached-1', { content: 'edited after reload' })).resolves.toBe(true)

      const stored = useNoteStore.getState().notes[0]!
      expect(stored.content).toBe('edited after reload')
      expect(updateItem).toHaveBeenCalledWith('notes', 'cached-1', 'edited after reload', {
        meta: { name: 'Cached', mtime: stored.updated_at.getTime() },
        persistEncryptedOfflineContent: true,
        collectionUid: 'notes-1',
      })
    })
  })

  describe('deleteNote', () => {
    // A shown note carries the revision its text was read at; deletes are conditional on it (#744 §9).
    const shown = (base: Note) => ({ ...base, revision: 'rev-1' }) as Note

    it('removes the note locally and remotely', async () => {
      const deleteItem = vi.fn(async () => 'remote' as const)
      etebase({ deleteItem, itemCache: new Map([['note-1', {}]]) })
      useNoteStore.setState({ notes: [shown(note('note-1'))] })

      await expect(useNoteStore.getState().deleteNote('note-1')).resolves.toBe(true)

      expect(deleteItem).toHaveBeenCalledWith('notes', 'note-1', expect.objectContaining({ collectionUid: 'notes-1', conditional: true, expectedRevision: 'rev-1' }))
      expect(useNoteStore.getState().notes).toEqual([])
    })

    it('hands a delete to the store when no Etebase item is in memory and keeps the note removed once queued', async () => {
      const deleteItem = vi.fn(async () => 'queued' as const)
      etebase({ deleteItem, itemCache: new Map() })
      useNoteStore.setState({ notes: [shown(note('cached-1'))] })

      await expect(useNoteStore.getState().deleteNote('cached-1')).resolves.toBe(true)

      expect(deleteItem).toHaveBeenCalledWith('notes', 'cached-1', expect.objectContaining({ collectionUid: 'notes-1', conditional: true, expectedRevision: 'rev-1' }))
      expect(useNoteStore.getState().notes).toEqual([])
    })

    it('restores the note when the remote delete fails', async () => {
      const original = shown(note('note-1'))
      etebase({ deleteItem: vi.fn(async () => false as const), itemCache: new Map([['note-1', {}]]) })
      useNoteStore.setState({ notes: [original] })

      await expect(useNoteStore.getState().deleteNote('note-1')).resolves.toBe(false)

      expect(useNoteStore.getState().notes).toEqual([original])
    })

    it('refuses to delete from a read-only notebook', async () => {
      const deleteItem = vi.fn()
      etebase({ deleteItem, itemCache: new Map([['shared-1', {}]]) })
      useNotebookStore.setState({ lists: [{ id: 'shared', name: 'Shared', color: '#fff', visible: true, accessLevel: 0 }] })
      useNoteStore.setState({ notes: [note('shared-1', { notebookId: 'shared' })] })

      await expect(useNoteStore.getState().deleteNote('shared-1')).resolves.toBe(false)

      expect(deleteItem).not.toHaveBeenCalled()
      expect(useNoteStore.getState().notes).toHaveLength(1)
    })
  })

  describe('moveNote', () => {
    const notebooks = [
      { id: 'notes-1', name: 'Notes', color: '#fff', visible: true, accessLevel: 1 },
      { id: 'notes-2', name: 'Work', color: '#00f', visible: true, accessLevel: 2 },
      { id: 'shared', name: 'Shared', color: '#f00', visible: true, accessLevel: 0 },
    ]

    it('recreates the note in the target notebook with its title and mtime, then follows the new id', async () => {
      const moveItem = vi.fn(async () => 'note-moved')
      etebase({ moveItem, itemCache: new Map([['note-1', savedItem('rev-1')]]) })
      useNotebookStore.setState({ lists: notebooks })
      // A move deletes the source only at the revision the note was shown at (#744 §9).
      const original = note('note-1', { title: 'Keep me', content: 'body', revision: 'rev-1' } as Partial<Note>)
      useNoteStore.setState({ notes: [original] })

      await expect(useNoteStore.getState().moveNote('note-1', 'notes-2')).resolves.toBe('note-moved')

      expect(moveItem).toHaveBeenCalledWith('notes', 'note-1', 'body', 'notes-2', 'notes-1', { name: 'Keep me', mtime: original.updated_at.getTime() }, { sourceRevision: 'rev-1', offlineAllowed: true })
      // The moved note is a new item: its revision is unknown until a paired read (#744).
      expect(useNoteStore.getState().notes).toEqual([{ ...original, id: 'note-moved', uid: 'note-moved', notebookId: 'notes-2', revision: null }])
    })

    it('leaves the note in place when the move does not happen', async () => {
      const moveItem = vi.fn(async () => null)
      etebase({ moveItem, itemCache: new Map([['note-1', savedItem('rev-1')]]) })
      useNotebookStore.setState({ lists: notebooks })
      const original = note('note-1', { revision: 'rev-1' } as Partial<Note>)
      useNoteStore.setState({ notes: [original] })

      await expect(useNoteStore.getState().moveNote('note-1', 'notes-2')).resolves.toBeNull()
      expect(useNoteStore.getState().notes).toEqual([original])

      moveItem.mockRejectedValueOnce(new Error('boom'))
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      await expect(useNoteStore.getState().moveNote('note-1', 'notes-2')).resolves.toBeNull()
      expect(toastMock.showErrorToast).toHaveBeenCalledWith('Failed to move note. Please try again.')
      expect(useNoteStore.getState().notes).toEqual([original])
      errorSpy.mockRestore()
    })

    it('refuses read-only targets and sources and unknown notes, and reports the same id for a no-op', async () => {
      const moveItem = vi.fn(async () => 'note-moved')
      etebase({ moveItem, itemCache: new Map([['note-1', {}], ['shared-1', {}]]) })
      useNotebookStore.setState({ lists: notebooks })
      useNoteStore.setState({ notes: [note('note-1'), note('shared-1', { notebookId: 'shared' })] })

      await expect(useNoteStore.getState().moveNote('note-1', 'shared')).resolves.toBeNull()
      await expect(useNoteStore.getState().moveNote('shared-1', 'notes-2')).resolves.toBeNull()
      await expect(useNoteStore.getState().moveNote('missing', 'notes-2')).resolves.toBeNull()
      await expect(useNoteStore.getState().moveNote('note-1', 'notes-1')).resolves.toBe('note-1')
      expect(moveItem).not.toHaveBeenCalled()
    })

    it('keeps every metadata field other clients wrote on the moved copy, with the shown title and mtime', async () => {
      const moveItem = vi.fn(async () => 'note-moved')
      // Frozen: the cached SDK item's decoded metadata is never changed in place.
      const sourceMeta = Object.freeze({
        name: 'Source name',
        mtime: 1,
        description: 'Peer description',
        color: '#123456',
        'x-other-client': { kept: [1, 2] },
      })
      etebase({ moveItem, itemCache: new Map([['note-1', savedItem('rev-1', () => sourceMeta)]]) })
      useNotebookStore.setState({ lists: notebooks })
      const original = note('note-1', { title: 'Shown title', content: 'body', revision: 'rev-1' } as Partial<Note>)
      useNoteStore.setState({ notes: [original] })

      await expect(useNoteStore.getState().moveNote('note-1', 'notes-2')).resolves.toBe('note-moved')

      expect(moveItem).toHaveBeenCalledWith('notes', 'note-1', 'body', 'notes-2', 'notes-1', {
        name: 'Shown title',
        mtime: original.updated_at.getTime(),
        description: 'Peer description',
        color: '#123456',
        'x-other-client': { kept: [1, 2] },
      }, { sourceRevision: 'rev-1', offlineAllowed: true })
    })

    it('moves a note whose metadata decodes to nothing with only its title and mtime', async () => {
      const moveItem = vi.fn(async () => 'note-moved')
      etebase({ moveItem, itemCache: new Map([['note-1', savedItem('rev-1', () => null)]]) })
      useNotebookStore.setState({ lists: notebooks })
      const original = note('note-1', { title: 'Shown title', content: 'body', revision: 'rev-1' } as Partial<Note>)
      useNoteStore.setState({ notes: [original] })

      await expect(useNoteStore.getState().moveNote('note-1', 'notes-2')).resolves.toBe('note-moved')

      expect(moveItem).toHaveBeenCalledWith('notes', 'note-1', 'body', 'notes-2', 'notes-1', { name: 'Shown title', mtime: original.updated_at.getTime() }, { sourceRevision: 'rev-1', offlineAllowed: true })
    })

    const SECRET = 'PRIVATE NOTE DETAIL 1109'
    it.each([
      ['cannot be decoded', () => { throw new Error(SECRET) }],
      ['decodes to text', () => SECRET],
      ['decodes to a list', () => [SECRET]],
      ['decodes to a number', () => 7],
      ['decodes to bytes', () => new TextEncoder().encode(SECRET)],
    ])('refuses to move a note whose metadata %s and leaves it in place', async (_case, getMeta) => {
      const moveItem = vi.fn(async () => 'note-moved')
      etebase({ moveItem, itemCache: new Map([['note-1', savedItem('rev-1', getMeta)]]) })
      useNotebookStore.setState({ lists: notebooks })
      const original = note('note-1', { title: SECRET, content: SECRET, revision: 'rev-1' } as Partial<Note>)
      useNoteStore.setState({ notes: [original] })
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      onTestFinished(() => errorSpy.mockRestore())

      await expect(useNoteStore.getState().moveNote('note-1', 'notes-2')).resolves.toBeNull()

      expect(moveItem).not.toHaveBeenCalled()
      expect(useNoteStore.getState().notes).toEqual([original])
      // A refusal says why and that nothing moved, never a generic "try again".
      expect(toastMock.showErrorToast).toHaveBeenCalledTimes(1)
      expect(toastMock.showErrorToast).toHaveBeenCalledWith(UNREADABLE_TOAST)
      expect(errorSpy).toHaveBeenCalledWith('[note-store] Failed to move note', { errorName: 'NoteMetaUnreadableError' })
      // Safe details only: no note text, title or metadata value reaches the console.
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(SECRET)
    })

    it('refuses to move a note whose metadata gives it a type other than a note, and leaves it in place', async () => {
      const moveItem = vi.fn(async () => 'note-moved')
      etebase({ moveItem, itemCache: new Map([['note-1', savedItem('rev-1', () => ({ name: 'Note', mtime: 1, type: 'attachment' }))]]) })
      useNotebookStore.setState({ lists: notebooks })
      const original = note('note-1', { revision: 'rev-1' } as Partial<Note>)
      useNoteStore.setState({ notes: [original] })
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      onTestFinished(() => errorSpy.mockRestore())

      await expect(useNoteStore.getState().moveNote('note-1', 'notes-2')).resolves.toBeNull()

      expect(moveItem).not.toHaveBeenCalled()
      expect(useNoteStore.getState().notes).toEqual([original])
      expect(toastMock.showErrorToast).toHaveBeenCalledTimes(1)
      expect(toastMock.showErrorToast).toHaveBeenCalledWith(NOT_A_NOTE_TOAST)
      expect(errorSpy).toHaveBeenCalledWith('[note-store] Failed to move note', { errorName: 'NoteMoveNotANoteError' })
    })

    it.each([
      ['a newer revision', savedItem('rev-2')],
      ['unsaved local changes', { etag: 'rev-2', encryptedItem: { lastEtag: 'rev-1' }, getMeta: () => ({ name: 'Note', mtime: 1 }) }],
    ])('refuses to move a note whose cached item holds %s, since its metadata is not the revision the move removes', async (_case, cached) => {
      const moveItem = vi.fn(async () => 'note-moved')
      etebase({ moveItem, itemCache: new Map([['note-1', cached]]) })
      useNotebookStore.setState({ lists: notebooks })
      const original = note('note-1', { revision: 'rev-1' } as Partial<Note>)
      useNoteStore.setState({ notes: [original] })
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      onTestFinished(() => errorSpy.mockRestore())

      await expect(useNoteStore.getState().moveNote('note-1', 'notes-2')).resolves.toBeNull()

      expect(moveItem).not.toHaveBeenCalled()
      expect(useNoteStore.getState().notes).toEqual([original])
      expect(toastMock.showErrorToast).toHaveBeenCalledTimes(1)
      expect(toastMock.showErrorToast).toHaveBeenCalledWith(CHANGED_TOAST)
      expect(errorSpy).toHaveBeenCalledWith('[note-store] Failed to move note', { errorName: 'NoteMoveSourceChangedError' })
    })
  })

  describe('account boundary while an action is in flight', () => {
    it.each(staleCases)('delete never republishes the note after %s (%s)', async (boundary, completion) => {
      const pending = deferred<'remote' | false>()
      const deleteItem = vi.fn(() => pending.promise)
      etebase({ deleteItem, itemCache: new Map([['note-1', {}]]) })
      useNoteStore.setState({ notes: [note('note-1', { content: 'Account A body', revision: 'rev-1' } as Partial<Note>)] })
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      const result = useNoteStore.getState().deleteNote('note-1')
      await vi.waitFor(() => expect(deleteItem).toHaveBeenCalled())
      boundaries[boundary].cross()
      settle(pending, completion, 'remote', false)

      await expect(result).resolves.toBe(false)
      expect(useNoteStore.getState().notes).toEqual(boundaries[boundary].notesAfter)
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      expect(errorSpy).not.toHaveBeenCalled()
      errorSpy.mockRestore()
    })

    it.each(staleCases)('create rejects quietly without publishing after %s (%s)', async (boundary, completion) => {
      const pending = deferred<string | null>()
      const createItem = vi.fn(() => pending.promise)
      etebase({ createItem })
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      const result = useNoteStore.getState().createNote({ title: 'A', content: 'Account A body' })
      await vi.waitFor(() => expect(createItem).toHaveBeenCalled())
      boundaries[boundary].cross()
      settle(pending, completion, 'a-note', null)

      await expect(result).rejects.toBeInstanceOf(AccountBoundaryChangedError)
      expect(useNoteStore.getState().notes).toEqual(boundaries[boundary].notesAfter)
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      expect(errorSpy).not.toHaveBeenCalled()
      errorSpy.mockRestore()
    })

    it.each(staleCases)('move leaves the current store alone after %s (%s)', async (boundary, completion) => {
      const pending = deferred<string | null>()
      const moveItem = vi.fn(() => pending.promise)
      etebase({ moveItem, itemCache: new Map([['note-1', savedItem('rev-1')]]) })
      useNotebookStore.setState({
        lists: [
          { id: 'notes-1', name: 'Notes', color: '#fff', visible: true, accessLevel: 1 },
          { id: 'notes-2', name: 'Work', color: '#00f', visible: true, accessLevel: 2 },
        ],
      })
      useNoteStore.setState({ notes: [note('note-1', { content: 'Account A body', revision: 'rev-1' } as Partial<Note>)] })
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      const result = useNoteStore.getState().moveNote('note-1', 'notes-2')
      await vi.waitFor(() => expect(moveItem).toHaveBeenCalled())
      boundaries[boundary].cross()
      settle(pending, completion, 'note-moved', null)

      await expect(result).resolves.toBeNull()
      expect(useNoteStore.getState().notes).toEqual(boundaries[boundary].notesAfter)
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      expect(errorSpy).not.toHaveBeenCalled()
      errorSpy.mockRestore()
    })

    it.each(staleCases)('update reports nothing saved and stays quiet after %s (%s)', async (boundary, completion) => {
      const pending = deferred<'remote' | false>()
      const updateItem = vi.fn(() => pending.promise)
      etebase({ updateItem, itemCache: new Map([['note-1', {}]]) })
      useNoteStore.setState({ notes: [note('note-1')] })
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      const result = useNoteStore.getState().updateNote('note-1', { content: 'Account A edit' })
      await vi.waitFor(() => expect(updateItem).toHaveBeenCalled())
      boundaries[boundary].cross()
      settle(pending, completion, 'remote', false)

      await expect(result).resolves.toBe(false)
      expect(useNoteStore.getState().notes).toEqual(boundaries[boundary].notesAfter)
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      expect(errorSpy).not.toHaveBeenCalled()
      errorSpy.mockRestore()
    })

    // The boundary is crossed while the action still awaits the core import;
    // the next account then signs in with the same lower store, so only the
    // action's own guard can keep the old account's input away from it.
    it('create never hands the old account\'s draft to the lower store once the account changed during the import', async () => {
      const createItem = vi.fn(async () => 'b-created')
      etebase({ createItem })

      const result = useNoteStore.getState().createNote({ title: 'A', content: 'Account A body' })
      boundaries.replacement.cross()
      etebase({ createItem })

      await expect(result).rejects.toBeInstanceOf(AccountBoundaryChangedError)
      expect(createItem).not.toHaveBeenCalled()
      expect(useNoteStore.getState().notes).toEqual([OTHER_ACCOUNT_NOTE])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it('update never hands the old account\'s edit to the lower store once the account changed during the import', async () => {
      const updateItem = vi.fn(async () => 'queued' as const)
      etebase({ updateItem, itemCache: new Map() })
      useNoteStore.setState({ notes: [note('note-1', { content: 'Account A body' })] })

      const result = useNoteStore.getState().updateNote('note-1', { content: 'Account A edit' })
      boundaries.replacement.cross()
      etebase({ updateItem, itemCache: new Map() })

      await expect(result).resolves.toBe(false)
      expect(updateItem).not.toHaveBeenCalled()
      expect(useNoteStore.getState().notes).toEqual([OTHER_ACCOUNT_NOTE])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it('move never hands the old account\'s note to the lower store once the account changed during the import', async () => {
      const moveItem = vi.fn(async () => 'note-moved')
      etebase({ moveItem, itemCache: new Map([['note-1', {}]]) })
      useNotebookStore.setState({
        lists: [
          { id: 'notes-1', name: 'Notes', color: '#fff', visible: true, accessLevel: 1 },
          { id: 'notes-2', name: 'Work', color: '#00f', visible: true, accessLevel: 2 },
        ],
      })
      useNoteStore.setState({ notes: [note('note-1', { content: 'Account A body' })] })

      const result = useNoteStore.getState().moveNote('note-1', 'notes-2')
      boundaries.replacement.cross()
      etebase({ moveItem, itemCache: new Map([['note-1', {}]]) })

      await expect(result).resolves.toBeNull()
      expect(moveItem).not.toHaveBeenCalled()
      expect(useNoteStore.getState().notes).toEqual([OTHER_ACCOUNT_NOTE])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it('keeps a note shown and reports the failure when the same account\'s delete throws', async () => {
      const original = note('note-1', { revision: 'rev-1' } as Partial<Note>)
      const pending = deferred<'remote' | false>()
      const deleteItem = vi.fn(() => pending.promise)
      etebase({ deleteItem, itemCache: new Map([['note-1', {}]]) })
      useNoteStore.setState({ notes: [original] })
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      const result = useNoteStore.getState().deleteNote('note-1')
      await vi.waitFor(() => expect(deleteItem).toHaveBeenCalled())
      // Conditional deletes are not optimistic: the note stays until the server accepts (#744 §9).
      expect(useNoteStore.getState().notes).toEqual([original])
      pending.reject(new Error('boom'))

      await expect(result).resolves.toBe(false)
      expect(useNoteStore.getState().notes).toEqual([original])
      expect(toastMock.showErrorToast).toHaveBeenCalledWith('Failed to delete note. Please try again.')
      errorSpy.mockRestore()
    })
  })

  it('creates in the first shown writable notebook by name when nothing is starred, whatever order the server uses', async () => {
    const createItem = vi.fn(async () => 'remote-note')
    etebase({ createItem })
    useNotebookStore.setState({
      lists: [
        { id: 'z', name: 'Zulu', color: '#fff', visible: true, accessLevel: 2 },
        { id: 'a', name: 'Alpha', color: '#fff', visible: true, accessLevel: 2 },
      ],
      activeListId: 'all',
    })

    expect((await useNoteStore.getState().createNote()).notebookId).toBe('a')
  })

  it('syncFromRemote replaces notes', () => {
    useNoteStore.getState().syncFromRemote([note('remote-1')])
    expect(useNoteStore.getState().notes.map((n) => n.id)).toEqual(['remote-1'])
  })
})
