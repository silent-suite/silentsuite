import { act, fireEvent, screen, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import NotesPage from '../page'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import type { Note } from '@silentsuite/core'
import type { Notebook } from '@/app/stores/use-notebook-store'
import type { StoredNote } from '@/app/stores/use-note-store'
import { useSidebarStore } from '@/app/stores/use-sidebar-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { clearNotePreviewVerdict } from '@/app/lib/note-preview-verdict'
import { OkWorker } from './probe-test-workers'
import { requestLinkedItem } from '@/app/hooks/use-linked-item-selection'

// Keyboard, focus and announcement behavior of the Notes page. The store mocks match
// page.test.tsx; the editor stand-in also carries the description the page gives it.

vi.mock('@/app/stores/use-etebase-store', () => ({
  // getState and subscribe let a test open a note through a link (requestLinkedItem).
  useEtebaseStore: Object.assign(
    (selector: (state: typeof storeMock.etebaseState) => unknown) => selector(storeMock.etebaseState),
    { getState: () => storeMock.etebaseState, subscribe: () => () => {} },
  ),
}))

const storeMock = vi.hoisted(() => ({
  etebaseState: {
    accountFingerprint: 'notes-test-account',
    account: null as object | null,
    isInitialized: false,
    restoreBlocked: false,
    domainLoadState: {} as Record<string, 'unknown' | 'loaded' | 'failed'>,
  },
  noteState: {
    notes: [] as Note[],
    isLoading: false,
    createNote: vi.fn(),
    updateNote: vi.fn(),
    deleteNote: vi.fn(),
    moveNote: vi.fn(),
    saveNoteCopy: vi.fn(),
    canWriteNote: (note: Note) => {
      const notebook = storeMock.notebookState.lists.find((list) => list.id === note.notebookId)
      return notebook?.accessLevel === 1 || notebook?.accessLevel === 2
    },
  },
  notebookState: {
    lists: [] as Notebook[],
    activeListId: 'all',
  },
  syncState: { isOnline: true },
  authState: { canWrite: vi.fn(() => true) },
}))

vi.mock('@/app/stores/use-note-store', () => ({
  useNoteStore: (selector: (state: typeof storeMock.noteState) => unknown) => selector(storeMock.noteState),
  getNoteObligation: () => undefined,
  observeNoteCustody: async () => {},
  proveNoteBase: async () => false,
  registerNoteEditor: () => () => {},
  noteEditorStateChanged: () => {},
  releaseNoteObligation: () => {},
  getHeldNoteDraft: () => undefined,
  holdNoteDraft: () => {},
  releaseHeldNoteDraft: () => {},
  beginClosingNoteSave: () => {},
  endClosingNoteSave: () => {},
  getNoteCopyInFlight: () => undefined,
  readNewerNoteVersion: async () => ({ kind: 'unknown' }),
}))

vi.mock('@/app/stores/use-notebook-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/app/stores/use-notebook-store')>()),
  useNotebookStore: (selector: (state: typeof storeMock.notebookState) => unknown) => selector(storeMock.notebookState),
}))

vi.mock('@/app/stores/use-sync-store', () => ({
  useSyncStore: (selector: (state: typeof storeMock.syncState) => unknown) => selector(storeMock.syncState),
}))

vi.mock('@/app/stores/use-auth-store', () => ({
  useAuthStore: (selector: (state: typeof storeMock.authState) => unknown) => selector(storeMock.authState),
}))

vi.mock('@/app/stores/use-preferences-store', () => ({
  usePreferencesStore: (selector: (state: { dateFormat: string; timeFormat: string }) => unknown) => (
    selector({ dateFormat: 'system', timeFormat: '12h' })
  ),
}))

vi.mock('@/app/components/PullToRefresh', () => ({
  PullToRefresh: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))

vi.mock('@/app/components/MobileCollectionSheet', () => ({
  MobileCollectionSheet: () => null,
}))

vi.mock('react-markdown', () => ({
  default: ({ children }: { children: string }) => <div data-testid="markdown-preview">{children}</div>,
}))

vi.mock('../MarkdownEditor', () => ({
  MarkdownEditor: ({ value, onChange, ariaLabel, readOnly, className, ariaDescribedBy }: {
    value: string
    onChange: (value: string) => void
    ariaLabel: string
    readOnly?: boolean
    className?: string
    ariaDescribedBy?: string
  }) => (
    <textarea
      aria-label={ariaLabel}
      aria-describedby={ariaDescribedBy}
      readOnly={readOnly}
      className={className}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}))

const PERSONAL: Notebook = { id: 'notes-1', name: 'Personal Notes', color: '#f59e0b', visible: true, accessLevel: 1 }
const WORK: Notebook = { id: 'notes-2', name: 'Work', color: '#3b82f6', visible: true, accessLevel: 2 }

function note(id: string, overrides: Partial<StoredNote> = {}): StoredNote {
  const date = new Date('2026-01-01T00:00:00Z')
  return { id, uid: id, title: id, content: '', notebookId: 'notes-1', created_at: date, updated_at: date, revision: null, ...overrides }
}

function loaded(notes: Note[], lists: Notebook[] = [PERSONAL]) {
  storeMock.etebaseState.domainLoadState = { notes: 'loaded' }
  storeMock.noteState.notes = notes
  storeMock.notebookState.lists = lists
}

const row = (name: RegExp) => screen.getByRole('button', { name })
const title = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Note title' })
const picker = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Notebook' })
const announcement = () => screen.getByTestId('note-save-announcement')

async function noteBody() {
  await act(async () => {
    await import('../MarkdownEditor')
  })
  return screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Note body' })
}

beforeEach(() => {
  vi.stubGlobal('Worker', OkWorker)
  clearNotePreviewVerdict()
  localStorage.clear()
  useExperimentalStore.setState({ hydrated: true, notesAccounts: ['notes-test-account'] })
  storeMock.etebaseState.account = null
  storeMock.etebaseState.isInitialized = false
  storeMock.etebaseState.restoreBlocked = false
  storeMock.noteState.notes = []
  storeMock.notebookState.lists = []
  storeMock.notebookState.activeListId = 'all'
  storeMock.noteState.createNote.mockReset()
  storeMock.noteState.updateNote.mockReset().mockResolvedValue(true)
  storeMock.noteState.deleteNote.mockReset().mockResolvedValue(true)
  storeMock.noteState.moveNote.mockReset().mockResolvedValue(null)
  storeMock.syncState.isOnline = true
  storeMock.authState.canWrite.mockReturnValue(true)
  useSidebarStore.setState({ isExpanded: true })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Notes focus indicators', () => {
  it('leaves the global focus outline on the title and draws a row outline inside the row', () => {
    loaded([note('n1', { title: 'Alpha' })])
    renderWithIntl(<NotesPage />)
    fireEvent.click(row(/Alpha/), { detail: 1 })
    expect(title().className).not.toMatch(/(^|\s)focus:outline-none(\s|$)/)
    expect(row(/Alpha/).className).toContain('focus-visible:-outline-offset-2')
  })

  it('fills a selected notebook chip with the strong primary token instead of the notebook color', () => {
    loaded([note('n1', { title: 'Alpha' })], [PERSONAL, WORK])
    renderWithIntl(<NotesPage />)
    const chips = screen.getByRole('group', { name: 'Show notes from' })
    fireEvent.click(within(chips).getByRole('button', { name: 'Work' }))
    const selected = within(chips).getByRole('button', { name: 'Work' })
    expect(selected).toHaveAttribute('aria-pressed', 'true')
    expect(selected.className).toContain('bg-[rgb(var(--primary-strong))]')
    expect(selected.style.backgroundColor).toBe('')
    const all = within(chips).getByRole('button', { name: 'All' })
    fireEvent.click(all)
    expect(all.className).toContain('bg-[rgb(var(--primary-strong))]')
    expect(all.style.backgroundColor).toBe('')
  })
})

describe('Notes notebook picker moves only on Move', () => {
  const openMover = () => {
    loaded([note('n1', { title: 'Mover', content: 'body', notebookId: 'notes-1' })], [PERSONAL, WORK])
    renderWithIntl(<NotesPage />)
    fireEvent.click(row(/Mover/), { detail: 1 })
  }

  it('moves nothing when a notebook is chosen, and keeps the note editable', () => {
    openMover()
    expect(screen.queryByRole('button', { name: 'Move' })).not.toBeInTheDocument()
    fireEvent.change(picker(), { target: { value: 'notes-2' } })
    expect(storeMock.noteState.moveNote).not.toHaveBeenCalled()
    expect(picker()).toHaveValue('notes-2')
    expect(title().readOnly).toBe(false)
    expect(screen.getByRole('button', { name: 'Move' })).toBeEnabled()
  })

  it('moves once to the chosen notebook when Move is pressed', async () => {
    openMover()
    fireEvent.change(picker(), { target: { value: 'notes-2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Move' }))
    await vi.waitFor(() => expect(storeMock.noteState.moveNote).toHaveBeenCalledTimes(1))
    expect(storeMock.noteState.moveNote).toHaveBeenCalledWith('n1', 'notes-2')
  })

  it('restores the note\'s notebook and hides Move on Escape', () => {
    openMover()
    fireEvent.change(picker(), { target: { value: 'notes-2' } })
    expect(screen.getByRole('button', { name: 'Move' })).toBeInTheDocument()
    fireEvent.keyDown(picker(), { key: 'Escape' })
    expect(picker()).toHaveValue('notes-1')
    expect(screen.queryByRole('button', { name: 'Move' })).not.toBeInTheDocument()
  })

  it('keeps the choice while focus goes from the picker to Move, and drops it when focus leaves both', () => {
    openMover()
    fireEvent.change(picker(), { target: { value: 'notes-2' } })
    const move = screen.getByRole('button', { name: 'Move' })
    fireEvent.blur(picker(), { relatedTarget: move })
    expect(screen.getByRole('button', { name: 'Move' })).toBeInTheDocument()
    // A blur with no new focus (Safari does not focus a clicked button) keeps it too.
    fireEvent.blur(move, { relatedTarget: null })
    expect(screen.getByRole('button', { name: 'Move' })).toBeInTheDocument()
    fireEvent.blur(move, { relatedTarget: title() })
    expect(screen.queryByRole('button', { name: 'Move' })).not.toBeInTheDocument()
    expect(picker()).toHaveValue('notes-1')
    expect(storeMock.noteState.moveNote).not.toHaveBeenCalled()
  })

  it('focuses the moved note\'s picker after a move', async () => {
    storeMock.noteState.moveNote.mockImplementation(async (id: string, notebookId: string) => {
      storeMock.noteState.notes = storeMock.noteState.notes.map((n) => (n.id === id ? { ...n, id: 'n1-moved', uid: 'n1-moved', notebookId } : n))
      return 'n1-moved'
    })
    openMover()
    fireEvent.change(picker(), { target: { value: 'notes-2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Move' }))
    await vi.waitFor(() => expect(picker()).toHaveValue('notes-2'))
    expect(picker()).toHaveFocus()
  })

  it('leaves focus where the user put it while a move ran', async () => {
    let finish: () => void = () => {}
    storeMock.noteState.moveNote.mockImplementation((id: string, notebookId: string) => new Promise<string | null>((done) => {
      finish = () => {
        storeMock.noteState.notes = storeMock.noteState.notes.map((n) => (n.id === id ? { ...n, id: 'n1-moved', uid: 'n1-moved', notebookId } : n))
        done('n1-moved')
      }
    }))
    openMover()
    fireEvent.change(picker(), { target: { value: 'notes-2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Move' }))
    await vi.waitFor(() => expect(storeMock.noteState.moveNote).toHaveBeenCalledWith('n1', 'notes-2'))
    const search = screen.getByRole('searchbox', { name: 'Search notes' })
    search.focus()
    // Its own precondition: the user is in search while the move runs.
    expect(search).toHaveFocus()
    await act(async () => { finish() })
    expect(picker()).toHaveValue('notes-2')
    expect(picker()).toBeEnabled()
    expect(search).toHaveFocus()
  })

  // A browser drops focus from the picker while the move disables it; jsdom keeps it, so the
  // tests drop it by hand.
  async function moveThatFails() {
    let resolve: (id: string | null) => void = () => {}
    storeMock.noteState.moveNote.mockImplementation(() => new Promise<string | null>((done) => { resolve = done }))
    openMover()
    fireEvent.change(picker(), { target: { value: 'notes-2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Move' }))
    expect(picker()).toBeDisabled()
    // jsdom ignores blur() on a disabled control: move focus to a stray button and remove it.
    const stray = document.createElement('button')
    document.body.append(stray)
    stray.focus()
    stray.remove()
    // Its own precondition: focus is on nothing while the move runs.
    expect(document.activeElement).toBe(document.body)
    return async () => { await act(async () => { resolve(null) }) }
  }

  it('returns focus to the picker when a move does not happen', async () => {
    const fail = await moveThatFails()
    await fail()
    expect(screen.getByTestId('note-save-state')).toHaveTextContent('Could not move note')
    expect(picker()).toBeEnabled()
    expect(picker()).toHaveFocus()
  })

  it('puts focus on the title when a failed move leaves the picker disabled offline', async () => {
    const fail = await moveThatFails()
    storeMock.syncState.isOnline = false
    await fail()
    expect(picker()).toBeDisabled()
    expect(title()).toHaveFocus()
  })

  it('does not focus the moved note\'s picker on a later open when another note was opened meanwhile', async () => {
    let resolve: (id: string | null) => void = () => {}
    storeMock.noteState.moveNote.mockImplementation(() => new Promise<string | null>((done) => { resolve = done }))
    const notes = [note('n1', { title: 'Alpha' }), note('n2', { title: 'Beta' })]
    loaded(notes, [PERSONAL, WORK])
    const view = renderWithIntl(<NotesPage />)
    fireEvent.click(row(/Alpha/), { detail: 1 })
    fireEvent.change(picker(), { target: { value: 'notes-2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Move' }))
    await vi.waitFor(() => expect(storeMock.noteState.moveNote).toHaveBeenCalledWith('n1', 'notes-2'))
    fireEvent.click(row(/Beta/), { detail: 1 })
    // Its own precondition: Beta is open while the move of Alpha runs.
    expect(title()).toHaveValue('Beta')
    storeMock.noteState.notes = [note('n1-moved', { title: 'Alpha', notebookId: 'notes-2' }), notes[1]!]
    await act(async () => { resolve('n1-moved') })
    expect(title()).toHaveValue('Beta')
    title().focus()

    // A link opens the moved note later, without a row click.
    expect(requestLinkedItem('notes', 'n1-moved', 'notes-test-account')).toBe(true)
    storeMock.noteState.notes = [...storeMock.noteState.notes]
    view.rerender(<NotesPage />)
    expect(title()).toHaveValue('Alpha')
    expect(picker()).toBeEnabled()
    expect(picker()).not.toHaveFocus()
  })
})

describe('Notes editor keyboard hint', () => {
  it('describes the editor with how to leave it', async () => {
    loaded([note('n1', { title: 'Alpha' })])
    renderWithIntl(<NotesPage />)
    fireEvent.click(row(/Alpha/), { detail: 1 })
    const body = await noteBody()
    const hintId = body.getAttribute('aria-describedby')
    expect(hintId).toBeTruthy()
    const hint = document.getElementById(hintId!)!
    const visible = 'Tab indents. To leave the editor, press Escape and then Tab within two seconds, or press Ctrl+M (Shift+Alt+M on macOS) so that Tab moves focus.'
    const nvda = 'With NVDA, press Escape twice before Tab, or use Ctrl+M: NVDA takes the first Escape.'
    // Shown only while the editor has focus.
    expect(hint.className).toContain('group-focus-within:block')
    // The NVDA advice is for screen reader users only: in the description, not on screen.
    const shown = hint.cloneNode(true) as HTMLElement
    shown.querySelectorAll('.sr-only').forEach((element) => element.remove())
    expect(shown.textContent!.trim()).toBe(visible)
    expect(within(hint).getByText(nvda)).toHaveClass('sr-only')
    expect(body).toHaveAccessibleDescription(`${visible} ${nvda}`)
  })

  it('offers no hint for a read-only note, where Tab does not indent', async () => {
    loaded([note('n1', { title: 'Shared', notebookId: 'shared' })], [{ id: 'shared', name: 'Shared', color: '#111', visible: true, accessLevel: 0 }])
    renderWithIntl(<NotesPage />)
    fireEvent.click(row(/Shared/), { detail: 1 })
    const body = await noteBody()
    expect(body.readOnly).toBe(true)
    expect(body).not.toHaveAttribute('aria-describedby')
  })
})

describe('Notes announcements', () => {
  it('announces only a failed save and the save that ends it', async () => {
    vi.useFakeTimers()
    let resolveSave: (saved: boolean) => void = () => {}
    storeMock.noteState.updateNote.mockImplementation(() => new Promise<boolean>((resolve) => { resolveSave = resolve }))
    loaded([note('n1', { title: 'Original', content: 'server body' })])
    renderWithIntl(<NotesPage />)
    fireEvent.click(row(/Original/), { detail: 1 })
    const state = screen.getByTestId('note-save-state')
    // The visible state is no live region of its own.
    expect(state).not.toHaveAttribute('aria-live')
    expect(state).not.toHaveAttribute('role')
    expect(announcement()).toHaveAttribute('aria-live', 'polite')

    fireEvent.change(await noteBody(), { target: { value: 'draft one' } })
    expect(state).toHaveTextContent('Unsaved changes')
    expect(announcement()).toHaveTextContent('')
    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    expect(state).toHaveTextContent('Saving')
    expect(announcement()).toHaveTextContent('')
    await act(async () => { resolveSave(true) })
    expect(state).toHaveTextContent('Saved')
    expect(announcement()).toHaveTextContent('')

    fireEvent.change(screen.getByRole('textbox', { name: 'Note body' }), { target: { value: 'draft two' } })
    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    await act(async () => { resolveSave(false) })
    expect(state).toHaveTextContent('Not saved')
    expect(state.className).toContain('text-[rgb(var(--danger-text))]')
    expect(announcement()).toHaveTextContent('Not saved')

    fireEvent.change(screen.getByRole('textbox', { name: 'Note body' }), { target: { value: 'draft three' } })
    expect(announcement()).toHaveTextContent('')
    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    await act(async () => { resolveSave(true) })
    expect(state).toHaveTextContent('Saved')
    expect(announcement()).toHaveTextContent('Saved')

    // The next ordinary save is shown, not announced again.
    fireEvent.change(screen.getByRole('textbox', { name: 'Note body' }), { target: { value: 'draft four' } })
    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    await act(async () => { resolveSave(true) })
    expect(state).toHaveTextContent('Saved')
    expect(announcement()).toHaveTextContent('')
  })

  it('announces a move that did not happen', async () => {
    loaded([note('n1', { title: 'Stay', notebookId: 'notes-1' })], [PERSONAL, WORK])
    renderWithIntl(<NotesPage />)
    fireEvent.click(row(/Stay/), { detail: 1 })
    expect(announcement()).toHaveTextContent('')
    fireEvent.change(picker(), { target: { value: 'notes-2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Move' }))
    await vi.waitFor(() => expect(announcement()).toHaveTextContent('Could not move note'))
  })

  it('announces going offline through a live region that was there before', () => {
    loaded([note('n1', { title: 'Alpha' })])
    const view = renderWithIntl(<NotesPage />)
    const region = screen.getByTestId('offline-live-region')
    expect(region).toHaveAttribute('aria-live', 'polite')
    expect(region).toBeEmptyDOMElement()

    storeMock.syncState.isOnline = false
    view.rerender(<NotesPage />)
    expect(screen.getByTestId('offline-live-region')).toBe(region)
    expect(region).toHaveTextContent(/You are offline/)
  })

  it('names the preview as a region', () => {
    loaded([note('n1', { title: 'Alpha', content: '# Heading' })])
    renderWithIntl(<NotesPage />)
    fireEvent.click(row(/Alpha/), { detail: 1 })
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(screen.getByRole('region', { name: 'Preview' })).toBe(screen.getByTestId('note-preview'))
  })
})

describe('Notes focus after Back, open and delete', () => {
  it('returns focus to the note\'s row on Back', () => {
    loaded([note('a', { title: 'Alpha' }), note('b', { title: 'Beta' })])
    renderWithIntl(<NotesPage />)
    fireEvent.click(row(/Beta/), { detail: 1 })
    const back = screen.getByRole('button', { name: 'Back to notes' })
    back.focus()
    fireEvent.click(back)
    expect(screen.queryByRole('textbox', { name: 'Note title' })).not.toBeInTheDocument()
    expect(row(/Beta/)).toHaveFocus()
  })

  it('moves focus to the title on a keyboard open while the list is hidden, and not on a pointer open', () => {
    loaded([note('a', { title: 'Alpha' }), note('b', { title: 'Beta' })])
    renderWithIntl(<NotesPage />)
    // Its own precondition: jsdom lays nothing out, so every row reads as hidden.
    expect(row(/Alpha/).getClientRects()).toHaveLength(0)

    row(/Alpha/).focus()
    fireEvent.click(row(/Alpha/), { detail: 1 })
    expect(title()).toHaveValue('Alpha')
    expect(title()).not.toHaveFocus()

    row(/Beta/).focus()
    fireEvent.click(row(/Beta/), { detail: 0 })
    expect(title()).toHaveValue('Beta')
    expect(title()).toHaveFocus()
  })

  it('leaves focus on the row on a keyboard open while the list stays shown', () => {
    vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([new DOMRect(0, 0, 10, 10)] as unknown as DOMRectList)
    loaded([note('a', { title: 'Alpha' })])
    renderWithIntl(<NotesPage />)
    row(/Alpha/).focus()
    fireEvent.click(row(/Alpha/), { detail: 0 })
    expect(title()).toHaveValue('Alpha')
    expect(row(/Alpha/)).toHaveFocus()
  })

  // The real store drops a deleted note before deleteNote resolves; the mock does the same.
  function deleteDropsNote(notes: StoredNote[]) {
    let resolve: (deleted: boolean) => void = () => {}
    storeMock.noteState.deleteNote.mockImplementation((id: string) => new Promise<boolean>((done) => {
      resolve = (deleted) => {
        if (deleted) storeMock.noteState.notes = notes.filter((n) => n.id !== id)
        done(deleted)
      }
    }))
    return async (deleted = true) => { await act(async () => { resolve(deleted) }) }
  }

  async function confirmDelete(id: string) {
    const deleteButton = screen.getByRole('button', { name: 'Delete note' })
    deleteButton.focus()
    fireEvent.click(deleteButton)
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete note?' })).getByRole('button', { name: 'Delete note' }))
    await vi.waitFor(() => expect(storeMock.noteState.deleteNote).toHaveBeenCalledWith(id))
    return deleteButton
  }

  it('focuses the next row once a deleted note has left the list', async () => {
    const notes = [note('a', { title: 'Alpha' }), note('b', { title: 'Beta' }), note('c', { title: 'Gamma' })]
    loaded(notes)
    const finish = deleteDropsNote(notes)
    renderWithIntl(<NotesPage />)
    fireEvent.click(row(/Beta/), { detail: 1 })
    const deleteButton = await confirmDelete('b')
    // Its own precondition: until the delete lands, focus stays where the dialog put it.
    expect(deleteButton).toHaveFocus()

    await finish()
    expect(row(/Gamma/)).toHaveFocus()
  })

  it('focuses New note once the only note is deleted', async () => {
    const notes = [note('a', { title: 'Alone' })]
    loaded(notes)
    const finish = deleteDropsNote(notes)
    renderWithIntl(<NotesPage />)
    fireEvent.click(row(/Alone/), { detail: 1 })
    await confirmDelete('a')

    await finish()
    expect(screen.getAllByRole('button', { name: 'New note' })[0]).toHaveFocus()
  })

  it('leaves focus alone when the delete fails, even once the note goes later', async () => {
    const notes = [note('a', { title: 'Alpha' }), note('b', { title: 'Beta' })]
    loaded(notes)
    const finish = deleteDropsNote(notes)
    const view = renderWithIntl(<NotesPage />)
    fireEvent.click(row(/Alpha/), { detail: 1 })
    const deleteButton = await confirmDelete('a')
    await finish(false)
    expect(deleteButton).toHaveFocus()

    // Removed later for another reason (deleted elsewhere): no stale request moves focus.
    storeMock.noteState.notes = [notes[1]!]
    view.rerender(<NotesPage />)
    expect(row(/Beta/)).not.toHaveFocus()
  })

  it('leaves focus alone when the delete keeps a note typed in meanwhile, even once it goes later', async () => {
    const notes = [note('a', { title: 'Alpha' }), note('b', { title: 'Beta' })]
    loaded(notes)
    // Resolves true but keeps the note, as the store does when the note was typed in meanwhile.
    let resolve: (deleted: boolean) => void = () => {}
    storeMock.noteState.deleteNote.mockImplementation(() => new Promise<boolean>((done) => { resolve = done }))
    const view = renderWithIntl(<NotesPage />)
    fireEvent.click(row(/Alpha/), { detail: 1 })
    const deleteButton = await confirmDelete('a')
    await act(async () => { resolve(true) })
    expect(title()).toHaveValue('Alpha')
    expect(deleteButton).toHaveFocus()

    storeMock.noteState.notes = [notes[1]!]
    view.rerender(<NotesPage />)
    expect(row(/Beta/)).not.toHaveFocus()
  })

  it('waits for the delete when a search has hidden the open note\'s row', async () => {
    const notes = [note('a', { title: 'Alpha' }), note('b', { title: 'Beta' })]
    loaded(notes)
    const finish = deleteDropsNote(notes)
    renderWithIntl(<NotesPage />)
    fireEvent.click(row(/Alpha/), { detail: 1 })
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search notes' }), { target: { value: 'Beta' } })
    // Its own precondition: the open note is no longer listed, but its editor is still shown.
    expect(screen.queryByRole('button', { name: /Alpha/ })).not.toBeInTheDocument()
    expect(title()).toHaveValue('Alpha')
    const deleteButton = await confirmDelete('a')
    expect(deleteButton).toHaveFocus()

    await finish()
    expect(row(/Beta/)).toHaveFocus()
  })

  it('leaves focus where the user put it while the delete ran', async () => {
    const notes = [note('a', { title: 'Alpha' }), note('b', { title: 'Beta' })]
    loaded(notes)
    const finish = deleteDropsNote(notes)
    renderWithIntl(<NotesPage />)
    fireEvent.click(row(/Alpha/), { detail: 1 })
    await confirmDelete('a')
    const search = screen.getByRole('searchbox', { name: 'Search notes' })
    search.focus()

    await finish()
    expect(search).toHaveFocus()
  })
})

describe('Notes list semantics', () => {
  const threeNotes = () => [
    note('a', { title: 'Alpha one' }),
    note('b', { title: 'Beta two' }),
    note('c', { title: 'Gamma one' }),
  ]
  const tabStops = () => within(screen.getByRole('list')).getAllByRole('button').filter((button) => button.tabIndex === 0)

  it('is a list with one item per note and one Tab stop, the open note when listed', () => {
    loaded(threeNotes())
    renderWithIntl(<NotesPage />)
    const list = screen.getByRole('list')
    expect(within(list).getAllByRole('listitem')).toHaveLength(3)
    expect(tabStops()).toEqual([row(/Alpha/)])

    fireEvent.click(row(/Gamma/), { detail: 1 })
    expect(tabStops()).toEqual([row(/Gamma/)])
  })

  it('moves focus with Up, Down, Home and End without opening a note', () => {
    loaded(threeNotes())
    renderWithIntl(<NotesPage />)
    row(/Alpha/).focus()

    fireEvent.keyDown(row(/Alpha/), { key: 'ArrowDown' })
    expect(row(/Beta/)).toHaveFocus()
    fireEvent.keyDown(row(/Beta/), { key: 'End' })
    expect(row(/Gamma/)).toHaveFocus()
    fireEvent.keyDown(row(/Gamma/), { key: 'ArrowDown' })
    expect(row(/Gamma/)).toHaveFocus()
    fireEvent.keyDown(row(/Gamma/), { key: 'ArrowUp' })
    expect(row(/Beta/)).toHaveFocus()
    fireEvent.keyDown(row(/Beta/), { key: 'Home' })
    expect(row(/Alpha/)).toHaveFocus()

    expect(screen.queryByRole('textbox', { name: 'Note title' })).not.toBeInTheDocument()
    expect(tabStops()).toEqual([row(/Alpha/)])
  })

  it('leaves modified Home, End and arrow keys to the browser', () => {
    loaded(threeNotes())
    renderWithIntl(<NotesPage />)
    row(/Beta/).focus()
    for (const init of [{ key: 'Home', altKey: true }, { key: 'End', ctrlKey: true }, { key: 'ArrowDown', shiftKey: true }, { key: 'ArrowUp', metaKey: true }]) {
      // fireEvent returns false only when the handler prevented the default.
      expect(fireEvent.keyDown(row(/Beta/), init)).toBe(true)
      expect(row(/Beta/)).toHaveFocus()
    }
  })

  it('gives the Tab stop to the first row when a search hides the row that had it', () => {
    loaded(threeNotes())
    renderWithIntl(<NotesPage />)
    row(/Alpha/).focus()
    fireEvent.keyDown(row(/Alpha/), { key: 'ArrowDown' })
    expect(tabStops()).toEqual([row(/Beta/)])

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search notes' }), { target: { value: 'one' } })
    expect(screen.queryByRole('button', { name: /Beta/ })).not.toBeInTheDocument()
    expect(tabStops()).toEqual([row(/Alpha/)])
  })
})
