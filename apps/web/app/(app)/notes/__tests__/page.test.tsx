import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import NotesPage from '../page'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import itMessages from '../../../../messages/it.json'
import type { Note } from '@silentsuite/core'
import type { Notebook } from '@/app/stores/use-notebook-store'
import type { StoredNote } from '@/app/stores/use-note-store'
import { useSidebarStore } from '@/app/stores/use-sidebar-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { bumpAccountEpoch } from '@/app/lib/account-epoch'
import { NoteNotCreatedError } from '@/app/lib/note-not-created'
import { useToastStore } from '@/app/stores/use-toast-store'
import { clearNotePreviewVerdict } from '@/app/lib/note-preview-verdict'
import { OkWorker } from './probe-test-workers'

vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: (selector: (state: typeof storeMock.etebaseState) => unknown) => selector(storeMock.etebaseState),
}))

type DomainStatus = 'unknown' | 'loaded' | 'failed'

const storeMock = vi.hoisted(() => ({
  etebaseState: {
    accountFingerprint: 'notes-test-account',
    account: null as object | null,
    isInitialized: false,
    restoreBlocked: false,
    domainLoadState: {} as Record<'calendar' | 'tasks' | 'contacts' | 'notes' | 'preferences', DomainStatus>,
  },
  noteState: {
    notes: [] as Note[],
    isLoading: true,
    createNote: vi.fn(),
    updateNote: vi.fn(),
    deleteNote: vi.fn(),
    moveNote: vi.fn(),
    saveNoteCopy: vi.fn(),
    editingPaused: false,
    closingNoteIds: [] as string[],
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
  // No obligations or custody here; the #744 editor lifecycle has its own rendered test.
  getNoteObligation: () => undefined,
  observeNoteCustody: async () => {},
  proveNoteBase: async () => false,
  registerNoteEditor: () => () => {},
  noteEditorStateChanged: () => {},
  releaseNoteObligation: () => {},
  // Held text and closing saves are covered by the rendered #744 editor test.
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
  MobileCollectionSheet: ({ open }: { open: boolean }) => (open ? <div data-testid="collection-sheet" /> : null),
}))

// The real renderer and editor are covered by their own test files.
vi.mock('react-markdown', () => ({
  default: ({ children }: { children: string }) => <div data-testid="markdown-preview">{children}</div>,
}))

vi.mock('../MarkdownEditor', () => ({
  MarkdownEditor: ({ value, onChange, ariaLabel, readOnly, placeholder, className, onRefusedInput }: {
    value: string
    onChange: (value: string) => void
    ariaLabel: string
    readOnly?: boolean
    placeholder?: string
    className?: string
    onRefusedInput?: (refused: 'file' | 'noText') => void
  }) => (
    <textarea
      aria-label={ariaLabel}
      placeholder={placeholder}
      readOnly={readOnly}
      className={className}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      // Stands in for the editor's own guard (MarkdownEditor.test.tsx): a paste with no plain text is refused.
      onPaste={(event) => {
        if (event.clipboardData.getData('text/plain')) return
        event.preventDefault()
        onRefusedInput?.(event.clipboardData.files.length > 0 ? 'file' : 'noText')
      }}
    />
  ),
}))

const NOTEBOOK: Notebook = { id: 'notes-1', name: 'Personal Notes', color: '#f59e0b', visible: true, accessLevel: 1 }
const WORK: Notebook = { id: 'notes-2', name: 'Work', color: '#3b82f6', visible: true, accessLevel: 2 }

function note(id: string, overrides: Partial<StoredNote> = {}): StoredNote {
  const date = new Date('2026-01-01T00:00:00Z')
  return { id, uid: id, title: id, content: '', notebookId: 'notes-1', created_at: date, updated_at: date, revision: null, ...overrides }
}

/** The capture an editor save carries: the text it was typed on, at an unknown revision here. */
function typedOn(title: string, content: string) {
  return expect.objectContaining({ base: { title, content, revision: null } })
}

/** A cold restore: no session yet, every domain unknown, initialization still running. */
function coldRestore() {
  storeMock.etebaseState.account = null
  storeMock.etebaseState.isInitialized = false
  storeMock.etebaseState.restoreBlocked = false
  storeMock.etebaseState.domainLoadState = { calendar: 'unknown', tasks: 'unknown', contacts: 'unknown', notes: 'unknown', preferences: 'unknown' }
}

function loaded(notes: Note[], lists: Notebook[] = [NOTEBOOK]) {
  storeMock.noteState.isLoading = false
  storeMock.etebaseState.domainLoadState = { ...storeMock.etebaseState.domainLoadState, notes: 'loaded' }
  storeMock.noteState.notes = notes
  storeMock.notebookState.lists = lists
}

const hasSkeleton = () => document.querySelector('.skeleton-shimmer') !== null

/** The open note's visible save state; only failures and recoveries are announced. */
const saveState = () => screen.getByTestId('note-save-state')

/** Chooses a notebook in the open note's picker and presses Move: choosing alone moves nothing. */
function moveTo(notebookId: string) {
  fireEvent.change(screen.getByRole('combobox', { name: 'Notebook' }), { target: { value: notebookId } })
  fireEvent.click(screen.getByRole('button', { name: 'Move' }))
}

/** The body field of the open note. The page loads its editor with next/dynamic, so wait for that import. */
async function noteBody() {
  await act(async () => {
    await import('../MarkdownEditor')
  })
  return screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Note body' })
}

describe('NotesPage loading skeleton (#747)', () => {
  beforeEach(() => {
    useExperimentalStore.setState({ hydrated: true, notesAccounts: ['notes-test-account'] })
    coldRestore()
    storeMock.noteState.notes = []
    storeMock.notebookState.lists = [NOTEBOOK]
    storeMock.authState.canWrite.mockReturnValue(true)
  })

  it('renders the disabled branch on direct entry with the Notes flag off', () => {
    useExperimentalStore.setState({ notesAccounts: [] })
    renderWithIntl(<NotesPage />)
    expect(screen.getByRole('heading', { name: 'Notes is experimental' })).toBeVisible()
    expect(screen.getByRole('link', { name: 'Open Experimental settings' }))
      .toHaveAttribute('href', '/settings/experimental')
    expect(screen.queryByRole('button', { name: 'New note' })).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Note body' })).not.toBeInTheDocument()
  })

  // The legacy note-store flag is set opposite to the expected outcome each
  // time, so only the domain initialization state can produce the result.
  it('shows the skeleton during a cold session restore before any account is restored', () => {
    storeMock.noteState.isLoading = false
    renderWithIntl(<NotesPage />)
    expect(hasSkeleton()).toBe(true)
    expect(screen.queryByText('No notes yet')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'New note' })).toBeDisabled()
  })

  it.each([
    ['the notes domain loaded', () => { storeMock.etebaseState.domainLoadState.notes = 'loaded' }],
    ['the notes domain failed', () => { storeMock.etebaseState.domainLoadState.notes = 'failed' }],
    ['initialization ended with every domain still unknown', () => { storeMock.etebaseState.isInitialized = true }],
    ['the session restore is blocked', () => { storeMock.etebaseState.restoreBlocked = true }],
  ])('hides the skeleton once %s', (_label, settle) => {
    storeMock.noteState.isLoading = true
    settle()
    renderWithIntl(<NotesPage />)
    expect(hasSkeleton()).toBe(false)
    expect(screen.getByText('No notes yet')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'New note' })[0]).toBeEnabled()
  })

  it('keeps cached notes painted while the notes domain is still unknown', () => {
    storeMock.noteState.isLoading = true
    storeMock.noteState.notes = [note('cached', { title: 'Cached note' })]
    renderWithIntl(<NotesPage />)
    expect(hasSkeleton()).toBe(false)
    expect(screen.getByRole('button', { name: /Cached note/ })).toBeInTheDocument()
    // Painted cached notes enable creation in a writable notebook, as the old
    // cache paint did by clearing the store flag.
    expect(screen.getByRole('button', { name: 'New note' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'New note' })).toHaveAccessibleDescription('in Personal Notes')
  })

  it('drops the skeleton when initialization ends after the first render', () => {
    storeMock.noteState.isLoading = false
    const view = renderWithIntl(<NotesPage />)
    expect(hasSkeleton()).toBe(true)
    storeMock.etebaseState.isInitialized = true
    view.rerender(<NotesPage />)
    expect(hasSkeleton()).toBe(false)
    expect(screen.getByText('No notes yet')).toBeInTheDocument()
  })
})

describe('NotesPage', () => {
  beforeEach(() => {
    // jsdom has no Worker: the preview's time-budget worker answers ok at once.
    vi.stubGlobal('Worker', OkWorker)
    clearNotePreviewVerdict()
    localStorage.clear()
    useExperimentalStore.setState({ hydrated: true, notesAccounts: ['notes-test-account'] })
    storeMock.noteState.isLoading = true
    coldRestore()
    storeMock.noteState.notes = []
    storeMock.noteState.closingNoteIds = []
    storeMock.notebookState.lists = []
    storeMock.noteState.createNote.mockReset().mockResolvedValue(note('new-note', { title: 'Untitled' }))
    storeMock.noteState.updateNote.mockReset().mockResolvedValue(true)
    storeMock.noteState.deleteNote.mockReset().mockResolvedValue(true)
    storeMock.noteState.moveNote.mockReset().mockResolvedValue(null)
    storeMock.notebookState.activeListId = 'all'
    storeMock.authState.canWrite.mockReturnValue(true)
    useSidebarStore.setState({ isExpanded: true })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('shows a loading skeleton and disables creation until notebooks are loaded', () => {
    renderWithIntl(<NotesPage />)
    expect(screen.getByRole('button', { name: 'New note' })).toBeDisabled()
    expect(screen.queryByText('No notes yet')).not.toBeInTheDocument()
  })

  it('blocks direct URLs until opted in without mounting the editor or mutating notes', () => {
    useExperimentalStore.setState({ notesAccounts: [] })
    loaded([note('existing')])
    renderWithIntl(<NotesPage />)
    expect(screen.getByRole('heading', { name: 'Notes is experimental' })).toBeInTheDocument()
    expect(screen.getByText(/Enable Notes in Settings to use encrypted Markdown notes/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open Experimental settings' })).toHaveAttribute('href', '/settings/experimental')
    expect(screen.queryByRole('button', { name: 'New note' })).not.toBeInTheDocument()
    expect(storeMock.noteState.createNote).not.toHaveBeenCalled()
    expect(storeMock.noteState.updateNote).not.toHaveBeenCalled()
    expect(storeMock.noteState.deleteNote).not.toHaveBeenCalled()
    act(() => useExperimentalStore.getState().setNotesEnabled('notes-test-account', true))
    expect(screen.getByRole('button', { name: /existing/ })).toBeInTheDocument()
  })

  it('shows the not-enabled panel in Italian when that catalog is chosen', () => {
    useExperimentalStore.setState({ notesAccounts: [] })
    loaded([note('existing')])
    render(
      <NextIntlClientProvider locale="it" messages={itMessages}>
        <NotesPage />
      </NextIntlClientProvider>,
    )
    expect(screen.getByRole('heading', { name: 'Le note sono una funzione sperimentale' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Apri le impostazioni sperimentali' })).toHaveAttribute('href', '/settings/experimental')
    expect(screen.queryByText('Open Experimental settings')).not.toBeInTheDocument()
  })

  it('explains a refused save and offers the copy and the newer version in Italian', async () => {
    vi.useFakeTimers()
    storeMock.noteState.updateNote.mockImplementation(async (_id: string, _patch: unknown, capture?: { onRefused?: (reason?: 'changed') => void }) => {
      capture?.onRefused?.('changed')
      return false
    })
    loaded([note('note-1', { title: 'Originale', content: 'testo' })])
    render(
      <NextIntlClientProvider locale="it" messages={itMessages}>
        <NotesPage />
      </NextIntlClientProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: /Originale/ }))
    await act(async () => {
      await import('../MarkdownEditor')
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'Corpo della nota' }), { target: { value: 'bozza' } })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })

    expect(screen.getByText(/^Questa nota è stata modificata altrove/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Salva come copia' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Mostra la versione più recente' })).toBeInTheDocument()
    expect(screen.queryByText('Save as a copy')).not.toBeInTheDocument()
  })

  describe('text size in fields on phones and touch screens', () => {
    // iOS Safari zooms the page in when a focused field's text is under 16px. jsdom applies no
    // stylesheet, so this reads the classes: a field is fine when it has a size of text-base or
    // larger at every width, or both touch classes that make it text-base below md and on a
    // coarse pointer. The editor's own size is tested in MarkdownEditor.test.tsx; the textarea here
    // is its stand-in, and a stand-in has no size of its own.
    const AT_LEAST_BASE = ['text-base', 'text-lg', 'text-xl', 'text-2xl', 'text-3xl']
    const TOUCH_CLASSES = ['max-md:text-base', '[@media(pointer:coarse)]:text-base']

    function smallFields(): string[] {
      const fields = [...document.querySelectorAll('select, textarea, input')].filter((field) => {
        if (field.matches('textarea[aria-label="Note body"]')) return false
        const type = field.getAttribute('type')
        return !(field instanceof HTMLInputElement && ['checkbox', 'radio', 'color', 'hidden'].includes(type ?? ''))
      })
      return fields
        .filter((field) => {
          const classes = field.className.split(/\s+/)
          return !AT_LEAST_BASE.some((name) => classes.includes(name)) && !TOUCH_CLASSES.every((name) => classes.includes(name))
        })
        .map((field) => field.getAttribute('aria-label') ?? (field as HTMLSelectElement).labels?.[0]?.textContent?.trim() ?? field.tagName)
    }

    it('gives every field of an open note 16px on a phone, the notebook pickers and search included', async () => {
      loaded([note('note-1', { title: 'Packing list', content: 'tent' })], [NOTEBOOK, WORK])
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /Packing list/ }))
      await noteBody()

      expect(screen.getByRole('combobox', { name: 'Notebook' })).toBeInTheDocument()
      expect(screen.getByRole('searchbox', { name: 'Search notes' })).toBeInTheDocument()
      expect(smallFields()).toEqual([])
    })

    it('also covers the notebook picker for the copy while a save is refused', async () => {
      vi.useFakeTimers()
      storeMock.noteState.updateNote.mockImplementation(async (_id: string, _patch: unknown, capture?: { onRefused?: (reason?: 'notebook-deleted') => void }) => {
        capture?.onRefused?.('notebook-deleted')
        return false
      })
      loaded([note('note-1', { title: 'Packing list', content: 'tent' })], [NOTEBOOK, WORK])
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /Packing list/ }))
      fireEvent.change(await noteBody(), { target: { value: 'tent and stove' } })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500)
      })

      expect(screen.getByRole('combobox', { name: 'Notebook for the copy' })).toBeInTheDocument()
      expect(smallFields()).toEqual([])
    })

    it('notices a small field: one without the touch classes is listed', async () => {
      loaded([note('note-1', { title: 'Packing list', content: 'tent' })], [NOTEBOOK, WORK])
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /Packing list/ }))
      await noteBody()
      const picker = screen.getByRole('combobox', { name: 'Notebook' })
      picker.classList.remove('max-md:text-base')
      expect(smallFields()).toEqual([expect.stringMatching(/^Notebook/)])
    })

    it('shows the same body size in the preview and in the closing view on a phone', async () => {
      loaded([note('note-1', { title: 'Packing list', content: 'tent' })], [NOTEBOOK, WORK])
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /Packing list/ }))
      await noteBody()
      fireEvent.click(screen.getByRole('button', { name: 'Preview' }))

      const bodyClasses = (element: HTMLElement) => element.className.split(/\s+/)
      const preview = await screen.findByTestId('note-preview')
      expect(bodyClasses(preview)).toEqual(expect.arrayContaining(['text-[0.9375rem]', 'max-md:text-[1rem]', '[@media(pointer:coarse)]:text-[1rem]']))

      // The closing view takes the editor's place while a closing save runs.
      storeMock.noteState.closingNoteIds = ['note-1']
      cleanup()
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /Packing list/ }))
      const closingBody = screen.getByText('tent', { selector: 'div.whitespace-pre-wrap' })
      expect(bodyClasses(closingBody)).toEqual(expect.arrayContaining(['text-[0.9375rem]', 'max-md:text-[1rem]', '[@media(pointer:coarse)]:text-[1rem]']))
    })
  })

  it('shows the translated Cancel button in the note deletion dialog', () => {
    loaded([note('note-1', { title: 'Doomed' })])
    render(
      <NextIntlClientProvider locale="it" messages={itMessages}>
        <NotesPage />
      </NextIntlClientProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: /Doomed/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Elimina nota' }))

    const dialog = screen.getByRole('dialog', { name: 'Eliminare la nota?' })
    expect(within(dialog).getByRole('button', { name: 'Annulla' })).toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
  })

  it('flushes pending edits when hidden and preserves existing notes for re-enabling', async () => {
    loaded([note('existing')])
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /existing/ }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Note title' }), { target: { value: 'Pending title' } })
    await act(async () => useExperimentalStore.getState().setNotesEnabled('notes-test-account', false))
    expect(storeMock.noteState.updateNote).toHaveBeenCalledWith('existing', expect.objectContaining({ title: 'Pending title' }), typedOn('existing', ''))
    expect(storeMock.noteState.deleteNote).not.toHaveBeenCalled()
    expect(storeMock.noteState.notes).toHaveLength(1)
    act(() => useExperimentalStore.getState().setNotesEnabled('notes-test-account', true))
    expect(screen.getByRole('button', { name: /existing/ })).toBeInTheDocument()
  })

  it('creates a note and opens it in the editor', async () => {
    loaded([])
    renderWithIntl(<NotesPage />)
    expect(screen.getByText('No notes yet')).toBeInTheDocument()

    // Header action and empty-state action both create.
    fireEvent.click(screen.getAllByRole('button', { name: 'New note' })[0]!)
    await vi.waitFor(() => expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1))

    storeMock.noteState.notes = [note('new-note', { title: 'Untitled' })]
    await act(async () => {})
    const title = screen.getByRole<HTMLInputElement>('textbox', { name: 'Note title' })
    expect(title).toHaveValue('Untitled')
    expect(title).toHaveFocus()
    // The default title is selected so typing replaces it.
    expect(title.selectionStart).toBe(0)
    expect(title.selectionEnd).toBe('Untitled'.length)
  })

  describe('while a new note is being created', () => {
    function pendingCreate() {
      let finish: (created: StoredNote) => void = () => {}
      storeMock.noteState.createNote.mockImplementation(() => new Promise<StoredNote>((resolve) => { finish = resolve }))
      return (created: StoredNote) => finish(created)
    }

    it('creates one note for rapid clicks, and turns New note off, in the header and the empty list, until it ends', async () => {
      const finish = pendingCreate()
      loaded([])
      renderWithIntl(<NotesPage />)
      // Its own precondition: the empty list shows the header button and the empty-state action, both on.
      const buttons = () => screen.getAllByRole('button', { name: 'New note' })
      expect(buttons()).toHaveLength(2)
      expect(buttons().map((button) => (button as HTMLButtonElement).disabled)).toEqual([false, false])

      fireEvent.click(buttons()[1]!)
      fireEvent.click(buttons()[0]!)
      fireEvent.click(buttons()[0]!)

      expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1)
      // The empty-state action is gone while it runs; the header button is off.
      expect(buttons()).toHaveLength(1)
      expect(buttons()[0]).toBeDisabled()

      storeMock.noteState.notes = [note('new-note', { title: 'Untitled' })]
      await act(async () => { finish(note('new-note', { title: 'Untitled' })) })
      expect(screen.getByRole('textbox', { name: 'Note title' })).toHaveValue('Untitled')
      expect(screen.getByRole('button', { name: 'New note' })).toBeEnabled()
      expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1)
    })

    it('creates one note for two clicks in the same tick, before anything has rendered', async () => {
      const finish = pendingCreate()
      loaded([note('existing', { title: 'Existing' })])
      renderWithIntl(<NotesPage />)
      const button = screen.getByRole<HTMLButtonElement>('button', { name: 'New note' })
      expect(button.disabled).toBe(false)

      act(() => {
        button.click()
        button.click()
      })

      expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1)
      await act(async () => { finish(note('new-note', { title: 'Untitled' })) })
    })

    it('lets the next create run after one was refused', async () => {
      storeMock.noteState.createNote
        .mockRejectedValueOnce(new NoteNotCreatedError('failed'))
        .mockResolvedValueOnce(note('new-note', { title: 'Untitled' }))
      loaded([note('existing', { title: 'Existing' })])
      renderWithIntl(<NotesPage />)

      fireEvent.click(screen.getByRole('button', { name: 'New note' }))
      await vi.waitFor(() => expect(screen.getByRole('button', { name: 'New note' })).toBeEnabled())
      expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1)

      fireEvent.click(screen.getByRole('button', { name: 'New note' }))
      await vi.waitFor(() => expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(2))
    })
  })

  describe('when no note was created', () => {
    const toastMessages = () => useToastStore.getState().toasts.map((toast) => toast.message)

    beforeEach(() => {
      useToastStore.setState({ toasts: [] })
    })

    async function clickNewNote() {
      loaded([note('existing', { title: 'Existing' })])
      renderWithIntl(<NotesPage />)
      // Its own precondition: online, the button on, nothing shown yet.
      expect(screen.getByRole('button', { name: 'New note' })).toBeEnabled()
      expect(toastMessages()).toEqual([])
      fireEvent.click(screen.getByRole('button', { name: 'New note' }))
      await vi.waitFor(() => expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1))
    }

    it.each([
      ['queue-refused', 'error', 'No note was created. The server could not be reached, and a new note needs a connection.'],
      ['failed', 'error', 'No note was created because saving it to your account failed.'],
      ['unavailable', 'error', 'No note was created. Your account or this notebook is not loaded on this page. Reloading the page loads them again.'],
      ['no-session', 'error', 'No note was created. Your account is not unlocked on this page yet. If an Unlock now button is shown at the top, use it. Otherwise reload the page.'],
      ['queued', 'warning', 'The note is not in your list yet. It is saved on this device and is added to your account when you reconnect, without a name.'],
    ] as const)('says why for %s, once, with no "try again"', async (reason, variant, message) => {
      storeMock.noteState.createNote.mockRejectedValue(new NoteNotCreatedError(reason))
      await clickNewNote()

      await vi.waitFor(() => expect(toastMessages()).toEqual([message]))
      expect(useToastStore.getState().toasts[0]!.variant).toBe(variant)
      expect(toastMessages()[0]).not.toMatch(/try again/i)
      // Nothing was added to the list, so no editor opened.
      expect(screen.queryByRole('textbox', { name: 'Note title' })).not.toBeInTheDocument()
    })

    it('says it in Italian when that catalog is chosen', async () => {
      storeMock.noteState.createNote.mockRejectedValue(new NoteNotCreatedError('queue-refused'))
      loaded([note('existing', { title: 'Existing' })])
      render(
        <NextIntlClientProvider locale="it" messages={itMessages}>
          <NotesPage />
        </NextIntlClientProvider>,
      )
      fireEvent.click(screen.getByRole('button', { name: 'Nuova nota' }))

      await vi.waitFor(() => expect(toastMessages()).toEqual(['Nessuna nota è stata creata. Il server non è raggiungibile e una nuova nota richiede una connessione.']))
    })

    it('shows nothing for a rejection the store did not name, as before', async () => {
      storeMock.noteState.createNote.mockRejectedValue(new Error('Your subscription has ended. Upgrade to make changes.'))
      await clickNewNote()
      await act(async () => {})

      expect(toastMessages()).toEqual([])
    })
  })

  it('does not flush an old account draft into the next account on gate unmount', async () => {
    loaded([note('existing')])
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /existing/ }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Note title' }), { target: { value: 'Old account draft' } })
    await act(async () => {
      bumpAccountEpoch()
      useExperimentalStore.setState({ notesAccounts: [] })
    })
    expect(storeMock.noteState.updateNote).not.toHaveBeenCalled()
  })

  it('focuses the title only for a note created here, not for one opened from the list', async () => {
    loaded([note('existing', { title: 'Existing' })])
    renderWithIntl(<NotesPage />)

    // Pointer opens (detail 1): a keyboard open on a hidden list moves focus to the title instead.
    fireEvent.click(screen.getByRole('button', { name: /Existing/ }), { detail: 1 })
    expect(screen.getByRole('textbox', { name: 'Note title' })).not.toHaveFocus()

    fireEvent.click(screen.getByRole('button', { name: 'New note' }))
    await vi.waitFor(() => expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1))
    storeMock.noteState.notes = [note('new-note', { title: 'Untitled' }), note('existing', { title: 'Existing' })]
    await act(async () => {})
    expect(screen.getByRole('textbox', { name: 'Note title' })).toHaveValue('Untitled')
    expect(screen.getByRole('textbox', { name: 'Note title' })).toHaveFocus()

    // Reopening the same note from the list later does not grab focus again.
    fireEvent.click(screen.getByRole('button', { name: /Existing/ }), { detail: 1 })
    fireEvent.click(screen.getByRole('button', { name: /Untitled/ }), { detail: 1 })
    expect(screen.getByRole('textbox', { name: 'Note title' })).toHaveValue('Untitled')
    expect(screen.getByRole('textbox', { name: 'Note title' })).not.toHaveFocus()
  })

  it('labels each note with the time when edited today, otherwise the date', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 2, 5, 12, 0, 0))
    loaded([
      note('today', { title: 'Today', updated_at: new Date(2026, 2, 5, 9, 30) }),
      note('this-year', { title: 'This year', updated_at: new Date(2026, 0, 20, 8, 0) }),
      note('last-year', { title: 'Last year', updated_at: new Date(2025, 11, 31, 8, 0) }),
    ])
    renderWithIntl(<NotesPage />)

    expect(screen.getByRole('button', { name: /Today/ })).toHaveTextContent(/9:30\sAM/)
    expect(screen.getByRole('button', { name: /This year/ })).toHaveTextContent('Jan 20')
    expect(screen.getByRole('button', { name: /Last year/ })).toHaveTextContent('Dec 31, 2025')
    expect(screen.getByRole('button', { name: /Last year/ }).querySelector('time'))
      .toHaveAttribute('datetime', new Date(2025, 11, 31, 8, 0).toISOString())
  })

  it('still lists notes when one carries an unusable date', () => {
    loaded([
      note('broken', { title: 'Broken date', updated_at: new Date(Number.NaN) }),
      note('fine', { title: 'Fine', updated_at: new Date('2026-01-02T00:00:00Z') }),
    ])
    renderWithIntl(<NotesPage />)

    expect(screen.getByRole('button', { name: /Broken date/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Fine/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Broken date/ }).querySelector('time'))
      .not.toHaveAttribute('datetime')
    expect(screen.getByRole('button', { name: /Broken date/ })).not.toHaveTextContent('Invalid Date')
  })

  it('lists visible notes newest first, hides notes from hidden notebooks, and previews Markdown', async () => {
    loaded(
      [
        note('older', { title: 'Older', updated_at: new Date('2026-01-01T00:00:00Z') }),
        note('newer', { title: 'Newer', content: '# Hello', updated_at: new Date('2026-02-01T00:00:00Z') }),
        note('hidden-note', { title: 'Hidden note', notebookId: 'notes-2' }),
      ],
      [NOTEBOOK, { id: 'notes-2', name: 'Hidden', color: '#111', visible: false, accessLevel: 1 }],
    )

    renderWithIntl(<NotesPage />)

    const titles = screen.getAllByRole('button').map((b) => b.textContent ?? '').filter((text) => /Newer|Older|Hidden note/.test(text))
    expect(titles[0]).toContain('Newer')
    expect(titles[1]).toContain('Older')
    expect(screen.queryByText('Hidden note')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Newer/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(await screen.findByTestId('markdown-preview')).toHaveTextContent('# Hello')
    // The editor stays mounted (hidden) during preview so its undo history survives.
    expect(await noteBody()).toHaveClass('hidden')
    // The toggle keeps its label; only the pressed state changes.
    expect(screen.getByRole('button', { name: 'Preview' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(screen.getByRole('button', { name: 'Preview' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('textbox', { name: 'Note body' })).not.toHaveClass('hidden')
    expect(screen.getByRole('textbox', { name: 'Note body' })).toHaveValue('# Hello')
  })

  it('keeps note text out of browser page translation: the list row and the preview', async () => {
    loaded([note('secret', { title: 'Secret title', content: 'Secret body' })])

    renderWithIntl(<NotesPage />)

    // A translating browser sends the text it finds on the page to its service.
    expect(screen.getByRole('button', { name: /Secret title/ })).toHaveAttribute('translate', 'no')

    fireEvent.click(screen.getByRole('button', { name: /Secret title/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(await screen.findByTestId('note-preview')).toHaveAttribute('translate', 'no')
  })

  it('autosaves the latest draft after a pause and keeps it when the same note refreshes from the server', async () => {
    vi.useFakeTimers()
    loaded([note('note-1', { title: 'Original', content: 'server body' })])

    const view = renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Original/ }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Note title' }), { target: { value: 'Renamed' } })
    fireEvent.change(await noteBody(), { target: { value: 'local draft' } })

    storeMock.noteState.notes = [note('note-1', { title: 'Original', content: 'stale server body', updated_at: new Date('2026-03-01T00:00:00Z') })]
    view.rerender(<NotesPage />)
    expect(screen.getByRole('textbox', { name: 'Note body' })).toHaveValue('local draft')
    expect(storeMock.noteState.updateNote).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    expect(storeMock.noteState.updateNote).toHaveBeenCalledTimes(1)
    expect(storeMock.noteState.updateNote).toHaveBeenCalledWith('note-1', { title: 'Renamed', content: 'local draft' }, typedOn('Original', 'server body'))
  })

  it('says under the editor that a paste with no text changed nothing, again on a repeat, until the next edit', async () => {
    // The stand-in editor refuses the paste itself; MarkdownEditor's own tests show the note and the selection stay.
    vi.useFakeTimers()
    loaded([note('note-1', { title: 'Plan', content: 'Weekend plan' })])
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Plan/ }))
    const body = await noteBody()
    const notice = screen.getByTestId('note-input-notice')
    // Rendered empty before any refusal, so a screen reader announces the text when it appears.
    expect(notice).toHaveAttribute('aria-live', 'polite')
    expect(notice).toBeEmptyDOMElement()

    const image = { getData: () => '', files: [new File(['x'], 'photo.png', { type: 'image/png' })] }
    fireEvent.paste(body, { clipboardData: image })
    expect(notice).toHaveTextContent('Images and other files cannot be added to notes yet. Your note was not changed.')
    const first = notice.firstElementChild
    fireEvent.paste(body, { clipboardData: image })
    // A new line, so the same words are read out again.
    expect(notice.firstElementChild).not.toBe(first)
    expect(notice).toHaveTextContent('Images and other files cannot be added to notes yet. Your note was not changed.')

    fireEvent.paste(body, { clipboardData: { getData: () => '', files: [] } })
    expect(notice).toHaveTextContent('There was no plain text to add. Your note was not changed.')

    fireEvent.change(body, { target: { value: 'Weekend plan, Saturday' } })
    expect(notice).toBeEmptyDOMElement()
  })

  it('adopts a server refresh once the draft is saved', async () => {
    vi.useFakeTimers()
    loaded([note('note-1', { title: 'Original', content: 'server body' })])

    const view = renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Original/ }))
    fireEvent.change(await noteBody(), { target: { value: 'saved draft' } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })

    storeMock.noteState.notes = [note('note-1', { title: 'Original', content: 'edited elsewhere' })]
    view.rerender(<NotesPage />)
    expect(screen.getByRole('textbox', { name: 'Note body' })).toHaveValue('edited elsewhere')
  })

  it('flushes an unsaved draft when switching notes', async () => {
    loaded([
      note('a', { title: 'Note A', updated_at: new Date('2026-02-01T00:00:00Z') }),
      note('b', { title: 'Note B', updated_at: new Date('2026-01-01T00:00:00Z') }),
    ])
    renderWithIntl(<NotesPage />)

    fireEvent.click(screen.getByRole('button', { name: /Note A/ }))
    fireEvent.change(await noteBody(), { target: { value: 'typed in A' } })
    fireEvent.click(screen.getByRole('button', { name: /Note B/ }))

    await vi.waitFor(() => expect(storeMock.noteState.updateNote).toHaveBeenCalledWith('a', { title: 'Note A', content: 'typed in A' }, typedOn('Note A', '')))
    expect(screen.getByRole('textbox', { name: 'Note body' })).toHaveValue('')
  })

  it('deletes the selected note after confirmation', async () => {
    loaded([note('note-1', { title: 'Doomed' })])
    renderWithIntl(<NotesPage />)

    fireEvent.click(screen.getByRole('button', { name: /Doomed/ }))
    // Preview and Delete sit in the editor toolbar with full-size touch targets.
    expect(screen.getByRole('button', { name: 'Preview' }).className).toContain('touch-target')
    expect(screen.getByRole('button', { name: 'Delete note' }).className).toContain('touch-target')
    fireEvent.click(screen.getByRole('button', { name: 'Delete note' }))
    // The confirm dialog is exposed to assistive technology: query it by role.
    const dialog = screen.getByRole('dialog', { name: 'Delete note?' })
    // The dialog promises no erasure: the server keeps the note and its earlier versions, encrypted.
    expect(within(dialog).getByText('"Doomed" will be deleted. This cannot be undone. The server keeps the note and its earlier versions, encrypted.')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete note' }))

    await vi.waitFor(() => expect(storeMock.noteState.deleteNote).toHaveBeenCalledWith('note-1'))
  })

  it('explains when every notebook is hidden and blocks creation', () => {
    loaded([note('note-1', { title: 'Hidden note' })], [{ ...NOTEBOOK, visible: false }])

    renderWithIntl(<NotesPage />)

    expect(screen.getByText('No visible notes')).toBeInTheDocument()
    expect(screen.getByText('Show a notebook to see its notes here.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'New note' })).toBeDisabled()
  })

  it('disables editing, deletion, and creation for a read-only shared notebook', async () => {
    loaded([note('note-1', { title: 'Shared note', content: 'Read only', notebookId: 'shared' })], [
      { id: 'shared', name: 'Shared', color: '#111', visible: true, accessLevel: 0 },
    ])

    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Shared note/ }))

    expect(screen.getByRole('textbox', { name: 'Note title' })).toHaveAttribute('readonly')
    expect(await noteBody()).toHaveAttribute('readonly')
    expect(screen.queryByRole('button', { name: 'Delete note' })).not.toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Notebook' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'New note' })).toBeDisabled()
  })

  it('exposes the mobile notebook switcher and back button with touch targets', () => {
    loaded([note('note-1', { title: 'Mobile' })])
    renderWithIntl(<NotesPage />)

    const folderButton = screen.getByRole('button', { name: 'Manage notebooks' })
    expect(folderButton.className).toContain('md:hidden')
    expect(folderButton.className).toContain('touch-target')
    fireEvent.click(folderButton)
    expect(screen.getByTestId('collection-sheet')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Mobile/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Back to notes' }))
    expect(screen.queryByRole('textbox', { name: 'Note title' })).not.toBeInTheDocument()
  })

  it('searches titles and bodies locally without disturbing the open note', () => {
    loaded([
      note('a', { title: 'Alpha', content: 'plain body', updated_at: new Date('2026-03-01T00:00:00Z') }),
      note('b', { title: 'Beta', content: 'contains the needle here', updated_at: new Date('2026-02-01T00:00:00Z') }),
      note('c', { title: 'Needle in title', content: '', updated_at: new Date('2026-01-01T00:00:00Z') }),
    ])
    renderWithIntl(<NotesPage />)
    // One notebook: no filter chips to choose from.
    expect(screen.queryByRole('group', { name: 'Show notes from' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Alpha/ }))
    expect(screen.getByRole('textbox', { name: 'Note title' })).toHaveValue('Alpha')

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search notes' }), { target: { value: 'NEEDLE' } })

    expect(screen.queryByRole('button', { name: /Alpha/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Beta/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Needle in title/ })).toBeInTheDocument()
    // The open note stays open even though it is filtered out of the list.
    expect(screen.getByRole('textbox', { name: 'Note title' })).toHaveValue('Alpha')

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search notes' }), { target: { value: 'zzz' } })
    expect(screen.getByText('No matching notes')).toBeInTheDocument()

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search notes' }), { target: { value: '' } })
    expect(screen.getByRole('button', { name: /Alpha/ })).toBeInTheDocument()
  })

  it('finds notes whatever accents or Unicode form the note and the query use', () => {
    const cityComposed = 'citt' + String.fromCharCode(0xe0)
    const cityDecomposed = 'citta' + String.fromCharCode(0x300)
    loaded([
      note('a', { title: 'Trip', content: `Coffee in the ${cityComposed} center`, updated_at: new Date('2026-03-01T00:00:00Z') }),
      note('b', { title: 'Plain', content: 'nothing to see', updated_at: new Date('2026-02-01T00:00:00Z') }),
      note('c', { title: `Map of the ${cityDecomposed}`, content: '', updated_at: new Date('2026-01-01T00:00:00Z') }),
    ])
    renderWithIntl(<NotesPage />)
    const search = screen.getByRole('searchbox', { name: 'Search notes' })

    fireEvent.change(search, { target: { value: 'CITTA' } })
    expect(screen.getByRole('button', { name: /Trip/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Map of the/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Plain/ })).not.toBeInTheDocument()

    // A composed query finds the note typed with a decomposed accent, and the other way round.
    fireEvent.change(search, { target: { value: cityComposed } })
    expect(screen.getByRole('button', { name: /Trip/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Map of the/ })).toBeInTheDocument()
    fireEvent.change(search, { target: { value: cityDecomposed } })
    expect(screen.getByRole('button', { name: /Trip/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Map of the/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Plain/ })).not.toBeInTheDocument()
  })

  it('shows autosave progress: unsaved, saving, saved, and not saved', async () => {
    vi.useFakeTimers()
    let resolveSave: (saved: boolean) => void = () => {}
    storeMock.noteState.updateNote.mockImplementation(() => new Promise<boolean>((resolve) => { resolveSave = resolve }))
    loaded([note('note-1', { title: 'Original', content: 'server body' })])
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Original/ }))
    expect(saveState()).toHaveTextContent('')

    fireEvent.change(await noteBody(), { target: { value: 'draft one' } })
    expect(saveState()).toHaveTextContent('Unsaved changes')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    expect(saveState()).toHaveTextContent('Saving')

    await act(async () => {
      resolveSave(true)
    })
    expect(saveState()).toHaveTextContent('Saved')

    fireEvent.change(screen.getByRole('textbox', { name: 'Note body' }), { target: { value: 'draft two' } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    await act(async () => {
      resolveSave(false)
    })
    expect(saveState()).toHaveTextContent('Not saved')
  })

  it('filters by notebook, names each note\'s notebook in the combined view, and has a per-notebook empty state', () => {
    const EMPTY: Notebook = { id: 'notes-3', name: 'Empty', color: '#10b981', visible: true, accessLevel: 2 }
    loaded([
      note('a', { title: 'Alpha', notebookId: 'notes-1', updated_at: new Date('2026-02-01T00:00:00Z') }),
      note('b', { title: 'Beta', notebookId: 'notes-2', content: 'work body' }),
    ], [NOTEBOOK, WORK, EMPTY])
    renderWithIntl(<NotesPage />)

    const chips = screen.getByRole('group', { name: 'Show notes from' })
    expect(within(chips).getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: /Alpha/ })).toHaveTextContent('Personal Notes')
    expect(screen.getByRole('button', { name: /Beta/ })).toHaveTextContent('Work')

    fireEvent.click(within(chips).getByRole('button', { name: 'Work' }))
    expect(within(chips).getByRole('button', { name: 'Work' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByRole('button', { name: /Alpha/ })).not.toBeInTheDocument()
    // Inside one notebook the rows no longer repeat its name.
    expect(screen.getByRole('button', { name: /Beta/ })).not.toHaveTextContent('Work')

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search notes' }), { target: { value: 'alpha' } })
    expect(screen.getByText('No matching notes')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search notes' }), { target: { value: '' } })

    fireEvent.click(within(chips).getByRole('button', { name: 'Empty' }))
    expect(screen.getByText('No notes in Empty')).toBeInTheDocument()
  })

  it('creates the note where the reader expects and says so next to New note', async () => {
    const ZULU: Notebook = { id: 'z', name: 'Zulu', color: '#111', visible: true, accessLevel: 2 }
    const ALPHA: Notebook = { id: 'a', name: 'Alpha', color: '#222', visible: true, accessLevel: 2 }
    loaded([note('n', { title: 'In Zulu', notebookId: 'z' })], [ZULU, ALPHA])
    const view = renderWithIntl(<NotesPage />)
    const newNote = () => screen.getByRole('button', { name: 'New note' })
    const target = () => screen.getByTestId('new-note-target')

    // Nothing starred and nothing open: the first notebook by name, not server order.
    expect(target()).toHaveTextContent('in Alpha')
    expect(newNote()).toHaveAccessibleDescription('in Alpha')
    // The words are not also a tooltip on the button.
    expect(newNote()).not.toHaveAttribute('title')

    // The open note's notebook beats the alphabetical fallback.
    fireEvent.click(screen.getByRole('button', { name: /In Zulu/ }))
    expect(target()).toHaveTextContent('in Zulu')

    // A starred default beats the open note.
    storeMock.notebookState.activeListId = 'a'
    view.rerender(<NotesPage />)
    expect(target()).toHaveTextContent('in Alpha')

    // The notebook the list is filtered to beats everything.
    fireEvent.click(within(screen.getByRole('group', { name: 'Show notes from' })).getByRole('button', { name: 'Zulu' }))
    expect(target()).toHaveTextContent('in Zulu')
    expect(newNote()).toHaveAccessibleDescription('in Zulu')
    fireEvent.click(newNote())
    await vi.waitFor(() => expect(storeMock.noteState.createNote).toHaveBeenCalledWith({ notebookId: 'z' }))
  })

  it('names a notebook created just now once it is the starred default', () => {
    const OLD: Notebook = { id: 'a', name: 'Archive Team', color: '#222', visible: true, accessLevel: 2 }
    const FRESH: Notebook = { id: 'f', name: 'Ideas', color: '#333', visible: true, accessLevel: 1 }
    loaded([], [OLD])
    const view = renderWithIntl(<NotesPage />)
    expect(screen.getByTestId('new-note-target')).toHaveTextContent('in Archive Team')

    // What the notebook panel leaves behind after a create: the list has it and it is starred.
    storeMock.notebookState.lists = [OLD, FRESH]
    storeMock.notebookState.activeListId = 'f'
    view.rerender(<NotesPage />)
    expect(screen.getByTestId('new-note-target')).toHaveTextContent('in Ideas')
  })

  it('keeps the whole notebook name for a screen reader and a tooltip when the visible text is cut short', () => {
    const LONG = 'Quarterly planning for the regional offices, shared with the finance and legal teams'
    loaded([], [{ id: 'l', name: LONG, color: '#222', visible: true, accessLevel: 2 }])
    renderWithIntl(<NotesPage />)
    const target = screen.getByTestId('new-note-target')
    expect(target).toHaveClass('truncate')
    expect(target).toHaveAttribute('title', `in ${LONG}`)
    expect(screen.getAllByRole('button', { name: 'New note' })[0]).toHaveAccessibleDescription(`in ${LONG}`)
  })

  it('shows no target while no notebook can take a note, or while a subscription is needed', () => {
    loaded([], [{ id: 'r', name: 'Read only', color: '#222', visible: true, accessLevel: 0 }])
    const view = renderWithIntl(<NotesPage />)
    expect(screen.queryByTestId('new-note-target')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'New note' })).toHaveAttribute('title', 'No writable notebook is shown')

    // Its own precondition: a writable notebook with a subscription does show the target.
    loaded([])
    view.rerender(<NotesPage />)
    expect(screen.getByTestId('new-note-target')).toHaveTextContent('in Personal Notes')
    storeMock.authState.canWrite.mockReturnValue(false)
    view.rerender(<NotesPage />)
    expect(screen.queryByTestId('new-note-target')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'New note' })).toHaveAttribute('title', 'Subscription required')
  })

  it('writes the target in Italian', () => {
    loaded([])
    render(
      <NextIntlClientProvider locale="it" messages={itMessages}>
        <NotesPage />
      </NextIntlClientProvider>,
    )
    expect(screen.getByTestId('new-note-target')).toHaveTextContent('in Personal Notes')
    expect(screen.getAllByRole('button', { name: 'Nuova nota' })[0]).toHaveAccessibleDescription('in Personal Notes')
  })

  it('moves the open note to another notebook after saving its draft, and keeps it open under its new id', async () => {
    loaded([note('n1', { title: 'Mover', content: 'body', notebookId: 'notes-1' })], [NOTEBOOK, WORK])
    storeMock.noteState.moveNote.mockImplementation(async (id: string, notebookId: string) => {
      storeMock.noteState.notes = storeMock.noteState.notes.map((n) => (n.id === id ? { ...n, id: 'n1-moved', uid: 'n1-moved', notebookId } : n))
      return 'n1-moved'
    })
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Mover/ }))
    fireEvent.change(await noteBody(), { target: { value: 'draft' } })

    const picker = screen.getByRole('combobox', { name: 'Notebook' })
    expect(picker).toHaveValue('notes-1')
    moveTo('notes-2')

    await vi.waitFor(() => expect(storeMock.noteState.moveNote).toHaveBeenCalledWith('n1', 'notes-2'))
    // The draft was saved under the old item before the move.
    expect(storeMock.noteState.updateNote).toHaveBeenCalledWith('n1', { title: 'Mover', content: 'draft' }, typedOn('Mover', 'body'))
    expect(storeMock.noteState.updateNote.mock.invocationCallOrder[0]!).toBeLessThan(storeMock.noteState.moveNote.mock.invocationCallOrder[0]!)
    await vi.waitFor(() => expect(screen.getByRole('combobox', { name: 'Notebook' })).toHaveValue('notes-2'))
    expect(screen.getByRole('textbox', { name: 'Note title' })).toHaveValue('Mover')
  })

  it('reports a move that did not happen and leaves the note where it was', async () => {
    loaded([note('n1', { title: 'Stay', notebookId: 'notes-1' })], [NOTEBOOK, WORK])
    storeMock.noteState.moveNote.mockResolvedValue(null)
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Stay/ }))
    moveTo('notes-2')

    await vi.waitFor(() => expect(saveState()).toHaveTextContent('Could not move note'))
    expect(screen.getByRole('combobox', { name: 'Notebook' })).toHaveValue('notes-1')
    expect(screen.getByRole('combobox', { name: 'Notebook' })).toBeEnabled()
  })

  it('keeps the title and body read-only while the note moves, and editable again when the move fails (#849)', async () => {
    loaded([note('n1', { title: 'Mover', content: 'body', notebookId: 'notes-1' })], [NOTEBOOK, WORK])
    let finishMove: (movedId: string | null) => void = () => {}
    storeMock.noteState.moveNote.mockImplementation(() => new Promise<string | null>((resolve) => { finishMove = resolve }))
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Mover/ }))
    const title = screen.getByRole<HTMLInputElement>('textbox', { name: 'Note title' })
    const body = await noteBody()
    const picker = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Notebook' })
    expect([title.readOnly, body.readOnly]).toEqual([false, false])

    moveTo('notes-2')
    await vi.waitFor(() => expect(storeMock.noteState.moveNote).toHaveBeenCalledWith('n1', 'notes-2'))
    expect([title.readOnly, body.readOnly, picker.disabled]).toEqual([true, true, true])

    await act(async () => { finishMove(null) })
    await vi.waitFor(() => expect(saveState()).toHaveTextContent('Could not move note'))
    expect([title.readOnly, body.readOnly]).toEqual([false, false])
  })

  it('keeps the open note read-only while a session end keeps this account\'s changes, and editable after (#1267)', async () => {
    loaded([note('n1', { title: 'Kept', content: 'body', notebookId: 'notes-1' })], [NOTEBOOK, WORK])
    const view = renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Kept/ }))
    const title = screen.getByRole<HTMLInputElement>('textbox', { name: 'Note title' })
    const body = await noteBody()
    expect([title.readOnly, body.readOnly]).toEqual([false, false])
    expect(screen.getByRole('button', { name: 'Delete note' })).toBeInTheDocument()
    try {
      storeMock.noteState.editingPaused = true
      view.rerender(<NotesPage />)
      expect([title.readOnly, body.readOnly]).toEqual([true, true])
      expect(screen.queryByRole('button', { name: 'Delete note' })).toBeNull()
    } finally {
      storeMock.noteState.editingPaused = false
    }
    view.rerender(<NotesPage />)
    expect([title.readOnly, body.readOnly]).toEqual([false, false])
  })

  it('keeps a note opened again during its own move read-only until the move ends (#849)', async () => {
    loaded([
      note('n1', { title: 'Mover', content: 'body', notebookId: 'notes-1' }),
      note('n2', { title: 'Other', notebookId: 'notes-1' }),
    ], [NOTEBOOK, WORK])
    let finishMove: (movedId: string | null) => void = () => {}
    storeMock.noteState.moveNote.mockImplementation(() => new Promise<string | null>((resolve) => { finishMove = resolve }))
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Mover/ }))
    moveTo('notes-2')
    await vi.waitFor(() => expect(storeMock.noteState.moveNote).toHaveBeenCalledWith('n1', 'notes-2'))

    // Another note, then this one again: a new editor while the move still runs.
    fireEvent.click(screen.getByRole('button', { name: /Other/ }))
    fireEvent.click(screen.getByRole('button', { name: /Mover/ }))
    const title = screen.getByRole<HTMLInputElement>('textbox', { name: 'Note title' })
    const body = await noteBody()
    const picker = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Notebook' })
    expect(title).toHaveValue('Mover')
    expect([title.readOnly, body.readOnly, picker.disabled]).toEqual([true, true, true])

    await act(async () => { finishMove(null) })
    expect([title.readOnly, body.readOnly, picker.disabled]).toEqual([false, false, false])
  })

  it('stays on a note opened while another note moves, with its draft (#849)', async () => {
    loaded([
      note('n1', { title: 'Mover', content: 'body', notebookId: 'notes-1' }),
      note('n2', { title: 'Other', notebookId: 'notes-1' }),
    ], [NOTEBOOK, WORK])
    let finishMove: (movedId: string | null) => void = () => {}
    storeMock.noteState.moveNote.mockImplementation(() => new Promise<string | null>((resolve) => { finishMove = resolve }))
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Mover/ }))
    moveTo('notes-2')
    await vi.waitFor(() => expect(storeMock.noteState.moveNote).toHaveBeenCalledWith('n1', 'notes-2'))

    fireEvent.click(screen.getByRole('button', { name: /Other/ }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Note title' }), { target: { value: 'Draft while moving' } })
    // The store swaps in the copy, then the move resolves with the copy's id.
    await act(async () => {
      storeMock.noteState.notes = storeMock.noteState.notes.map((n) => (n.id === 'n1' ? { ...n, id: 'n1-moved', uid: 'n1-moved', notebookId: 'notes-2' } : n))
      finishMove('n1-moved')
    })
    expect([
      screen.getByRole<HTMLInputElement>('textbox', { name: 'Note title' }).value,
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Notebook' }).value,
    ]).toEqual(['Draft while moving', 'notes-1'])
  })

  it('offers notebook management on desktop while the sidebar is collapsed', () => {
    loaded([note('n1', { title: 'Any' })])
    useSidebarStore.setState({ isExpanded: false })
    renderWithIntl(<NotesPage />)

    const desktopButton = screen.getAllByRole('button', { name: 'Manage notebooks' }).find((button) => button.className.includes('max-md:hidden'))
    expect(desktopButton).toBeDefined()
    // A responsive variant, not a plain `hidden`: touch-target sets display too and would win.
    expect(desktopButton!.className).not.toMatch(/(^|\s)hidden(\s|$)/)
    fireEvent.click(desktopButton!)
    expect(useSidebarStore.getState().isExpanded).toBe(true)
    expect(screen.getAllByRole('button', { name: 'Manage notebooks' })).toHaveLength(1)
  })

  it('keeps a single pane on tablet widths while the sidebar is open, so the editor is not squeezed', () => {
    loaded([note('n1', { title: 'Wide' })])
    useSidebarStore.setState({ isExpanded: true })
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Wide/ }))
    const listColumn = () => screen.getByRole('searchbox', { name: 'Search notes' }).closest('.flex-col')!

    expect(screen.getByRole('button', { name: 'Back to notes' }).className).toContain('lg:hidden')
    expect(listColumn().className).toContain('hidden lg:flex')

    act(() => {
      useSidebarStore.setState({ isExpanded: false })
    })
    expect(screen.getByRole('button', { name: 'Back to notes' }).className).toContain('md:hidden')
    expect(listColumn().className).toContain('hidden md:flex')
  })

  it('shows the offline notice', () => {
    storeMock.syncState.isOnline = false
    loaded([])
    renderWithIntl(<NotesPage />)
    expect(screen.getByText(/You are offline/)).toBeInTheDocument()
    storeMock.syncState.isOnline = true
  })

  describe('while offline, a new note needs a connection', () => {
    const NOTICE = /You are offline\. Edits to an open note are saved encrypted on this device and sync when you reconnect, unless the note changed elsewhere or the editor shows Not saved\. New notes and moves need a connection, so New note and the notebook picker are turned off\./

    const OFFLINE_EMPTY = 'New notes need a connection, so New note is turned off while you are offline.'

    beforeEach(() => {
      storeMock.syncState.isOnline = false
    })
    afterEach(() => {
      storeMock.syncState.isOnline = true
    })

    it('turns the header button off and explains why in its title and its description', () => {
      loaded([note('n1', { title: 'Existing' })])
      renderWithIntl(<NotesPage />)
      // Its own precondition: the notice is up and the notes loaded.
      const notice = screen.getByText(NOTICE)
      expect(screen.getByRole('button', { name: /Existing/ })).toBeInTheDocument()

      const button = screen.getByRole('button', { name: 'New note' })
      expect(button).toBeDisabled()
      expect(button).toHaveAttribute('title', 'New note is turned off while you are offline. A new note needs a connection.')
      // The target is read first, then the reason the button is off.
      expect(button).toHaveAccessibleDescription(`in Personal Notes ${notice.textContent!}`)

      fireEvent.click(button)
      expect(storeMock.noteState.createNote).not.toHaveBeenCalled()
    })

    it('offers no New note action in the empty list', () => {
      loaded([])
      renderWithIntl(<NotesPage />)
      expect(screen.getByText('No notes yet')).toBeInTheDocument()
      // Only the disabled header button remains; the empty state adds none.
      expect(screen.getAllByRole('button', { name: 'New note' })).toHaveLength(1)
      expect(screen.getByRole('button', { name: 'New note' })).toBeDisabled()
      // The empty state does not invite a note it cannot create.
      expect(screen.getByText(OFFLINE_EMPTY)).toBeInTheDocument()
      expect(screen.queryByText(/Add a note to get started/)).not.toBeInTheDocument()
    })

    it('keeps the usual empty text online, and for a read-only account offline', () => {
      storeMock.syncState.isOnline = true
      loaded([])
      const view = renderWithIntl(<NotesPage />)
      expect(screen.getByText('Write privately in Markdown. Add a note to get started.')).toBeInTheDocument()
      expect(screen.queryByText(OFFLINE_EMPTY)).not.toBeInTheDocument()

      // Offline but without write access, New note was never available: nothing about connections.
      storeMock.syncState.isOnline = false
      storeMock.authState.canWrite.mockReturnValue(false)
      view.rerender(<NotesPage />)
      expect(screen.getByText(NOTICE)).toBeInTheDocument()
      expect(screen.getByText('Write privately in Markdown. Add a note to get started.')).toBeInTheDocument()
      expect(screen.queryByText(OFFLINE_EMPTY)).not.toBeInTheDocument()
    })

    it('says the same in Italian', () => {
      loaded([])
      render(
        <NextIntlClientProvider locale="it" messages={itMessages}>
          <NotesPage />
        </NextIntlClientProvider>,
      )
      expect(screen.getByText('Le nuove note richiedono una connessione, quindi il pulsante Nuova nota è disattivato mentre sei offline.')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Nuova nota' })).toBeDisabled()
    })

    it('offers no New note action in an empty notebook either', () => {
      const EMPTY: Notebook = { id: 'notes-3', name: 'Empty', color: '#10b981', visible: true, accessLevel: 1 }
      loaded([note('a', { title: 'Alpha', notebookId: 'notes-1' })], [NOTEBOOK, EMPTY])
      renderWithIntl(<NotesPage />)
      fireEvent.click(within(screen.getByRole('group', { name: 'Show notes from' })).getByRole('button', { name: 'Empty' }))
      expect(screen.getByText('No notes in Empty')).toBeInTheDocument()
      expect(screen.getAllByRole('button', { name: 'New note' })).toHaveLength(1)
      expect(screen.getByRole('button', { name: 'New note' })).toBeDisabled()
      expect(screen.getByText(OFFLINE_EMPTY)).toBeInTheDocument()
      expect(screen.queryByText('New notes go here while this notebook is selected.')).not.toBeInTheDocument()
    })

    it('turns New note back on, with its usual title, once the connection returns', async () => {
      loaded([])
      const view = renderWithIntl(<NotesPage />)
      expect(screen.getByRole('button', { name: 'New note' })).toBeDisabled()

      storeMock.syncState.isOnline = true
      view.rerender(<NotesPage />)

      expect(screen.queryByText(/You are offline/)).not.toBeInTheDocument()
      const button = screen.getAllByRole('button', { name: 'New note' })[0]!
      expect(button).toBeEnabled()
      expect(button).not.toHaveAttribute('title')
      expect(button).toHaveAccessibleDescription('in Personal Notes')
      fireEvent.click(button)
      await vi.waitFor(() => expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1))
    })

    describe('notebook picker', () => {
      const MOVE_TITLE = 'Moving a note is turned off while you are offline. A move needs a connection.'
      const openMover = (lists: Notebook[] = [NOTEBOOK, WORK], overrides: Partial<StoredNote> = {}) => {
        loaded([note('n1', { title: 'Mover', content: 'body', notebookId: 'notes-1', ...overrides })], lists)
        const view = renderWithIntl(<NotesPage />)
        fireEvent.click(screen.getByRole('button', { name: /Mover/ }))
        return view
      }
      const picker = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Notebook' })

      it('is turned off with its reason, while the title and body stay editable', async () => {
        openMover()
        // Its own precondition: offline, with the banner up and a note open on two notebooks.
        const notice = screen.getByText(NOTICE)
        expect(screen.getByRole('textbox', { name: 'Note title' })).toBeInTheDocument()

        expect(picker()).toBeDisabled()
        expect(picker()).toHaveAttribute('title', MOVE_TITLE)
        expect(picker()).toHaveAccessibleDescription(notice.textContent!)
        // Edits queue offline, so only the move is turned off.
        expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Note title' }).readOnly).toBe(false)
        expect((await noteBody()).readOnly).toBe(false)
      })

      it('is unchanged online, and turns back on when the connection returns', () => {
        storeMock.syncState.isOnline = true
        const view = openMover()
        expect(screen.queryByText(/You are offline/)).not.toBeInTheDocument()
        expect(picker()).toBeEnabled()
        expect(picker()).not.toHaveAttribute('title')
        expect(picker()).not.toHaveAttribute('aria-describedby')

        storeMock.syncState.isOnline = false
        view.rerender(<NotesPage />)
        expect(picker()).toBeDisabled()

        storeMock.syncState.isOnline = true
        view.rerender(<NotesPage />)
        expect(picker()).toBeEnabled()
        expect(picker()).not.toHaveAttribute('title')
        expect(picker()).not.toHaveAttribute('aria-describedby')
      })

      it('keeps the read-only state without an offline reason for a shared notebook', () => {
        const SHARED: Notebook = { id: 'shared', name: 'Shared', color: '#111', visible: true, accessLevel: 0 }
        openMover([SHARED, WORK], { notebookId: 'shared' })
        expect(screen.getByText(NOTICE)).toBeInTheDocument()
        expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Note title' }).readOnly).toBe(true)
        expect(picker()).toBeDisabled()
        expect(picker()).not.toHaveAttribute('title')
        expect(picker()).not.toHaveAttribute('aria-describedby')
      })

      it('keeps the one-notebook state without an offline reason', () => {
        openMover([NOTEBOOK])
        expect(screen.getByText(NOTICE)).toBeInTheDocument()
        expect(picker()).toBeDisabled()
        expect(picker()).not.toHaveAttribute('title')
        expect(picker()).not.toHaveAttribute('aria-describedby')
      })

      it('lets a running move keep its own state, then gives the offline reason when it ends', async () => {
        storeMock.syncState.isOnline = true
        let finishMove: (movedId: string | null) => void = () => {}
        storeMock.noteState.moveNote.mockImplementation(() => new Promise<string | null>((resolve) => { finishMove = resolve }))
        const view = openMover()
        moveTo('notes-2')
        await vi.waitFor(() => expect(storeMock.noteState.moveNote).toHaveBeenCalledWith('n1', 'notes-2'))
        // Its own precondition: the move is running.
        expect(picker().disabled).toBe(true)

        storeMock.syncState.isOnline = false
        view.rerender(<NotesPage />)
        expect(screen.getByText(NOTICE)).toBeInTheDocument()
        expect(picker()).toBeDisabled()
        expect(picker()).not.toHaveAttribute('title')

        await act(async () => { finishMove(null) })
        expect(picker()).toBeDisabled()
        expect(picker()).toHaveAttribute('title', MOVE_TITLE)
      })
    })

    it('keeps the subscription reason first when both apply', () => {
      storeMock.authState.canWrite.mockReturnValue(false)
      loaded([note('n1', { title: 'Existing' })])
      renderWithIntl(<NotesPage />)
      expect(screen.getByText(NOTICE)).toBeInTheDocument()
      const button = screen.getByRole('button', { name: 'New note' })
      expect(button).toBeDisabled()
      expect(button).toHaveAttribute('title', 'Subscription required')
      expect(button).not.toHaveAttribute('aria-describedby')
    })
  })

  it('shows the compact Experimental label next to the heading on every layout', () => {
    loaded([note('note-1', { title: 'Any' })])
    renderWithIntl(<NotesPage />)

    // One label, attached to the Notes heading, with no responsive hiding:
    // the same DOM serves desktop and mobile (only the panes below switch).
    // Notes also runs in the Android app, so the label no longer says "Web app only".
    const label = screen.getByTestId('notes-experimental-label')
    expect(screen.getAllByTestId('notes-experimental-label')).toHaveLength(1)
    expect(label).toHaveTextContent(/^Experimental$/)
    expect(label.className).not.toMatch(/(^|\s)(hidden|md:hidden|lg:hidden|max-md:hidden)(\s|$)/)
    // Inside the heading, so screen readers announce it as part of the name.
    const heading = screen.getByRole('heading', { level: 2, name: 'Notes Experimental' })
    expect(label.parentElement).toBe(heading)

    // Still present with a note open (mobile single-pane view).
    fireEvent.click(screen.getByRole('button', { name: /Any/ }))
    expect(screen.getByTestId('notes-experimental-label')).toHaveTextContent(/^Experimental$/)
  })

  // #295: the mobile bottom nav sits outside the page's `main`, which is its own stacking context, so a
  // confirmation rendered inside the page paints under the nav and the nav stays tappable while it is open.
  it('portals the note delete confirmation to <body> at its call site; cancel keeps the note and confirm deletes once', async () => {
    loaded([note('note-1', { title: 'Doomed' })])
    const { container } = renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Doomed/ }))

    fireEvent.click(screen.getByRole('button', { name: 'Delete note' }))
    const dialog = screen.getByRole('dialog', { name: 'Delete note?' })
    expect(within(dialog).getByRole('button', { name: 'Delete note' })).toBeInTheDocument()
    // The message names the note, so a translating browser would send its title away.
    expect(within(dialog).getByText(/Doomed/)).toHaveAttribute('translate', 'no')

    expect(container.contains(dialog), 'confirmation is rendered inside the page container').toBe(false)
    let outer: HTMLElement | null = null
    for (let node: HTMLElement | null = dialog; node && node !== document.body; node = node.parentElement) {
      if (node.classList.contains('fixed')) outer = node
    }
    expect(outer, 'fixed overlay wrapper').not.toBeNull()
    expect(outer!.parentElement, 'overlay wrapper is a direct child of <body>').toBe(document.body)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog', { name: 'Delete note?' })).not.toBeInTheDocument()
    expect(storeMock.noteState.deleteNote).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox', { name: 'Note title' })).toHaveValue('Doomed')

    fireEvent.click(screen.getByRole('button', { name: 'Delete note' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete note?' })).getByRole('button', { name: 'Delete note' }))
    expect(screen.queryByRole('dialog', { name: 'Delete note?' })).not.toBeInTheDocument()
    await vi.waitFor(() => expect(storeMock.noteState.deleteNote).toHaveBeenCalledTimes(1))
    expect(storeMock.noteState.deleteNote).toHaveBeenCalledWith('note-1')
  })
})
