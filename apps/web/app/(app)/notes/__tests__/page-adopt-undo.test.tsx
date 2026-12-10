import { act, fireEvent, screen } from '@testing-library/react'
import { EditorView } from '@codemirror/view'
import { undoDepth } from '@codemirror/commands'
import type { ReactNode } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import NotesPage from '../page'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import type { Note } from '@silentsuite/core'
import type { Notebook } from '@/app/stores/use-notebook-store'
import type { StoredNote } from '@/app/stores/use-note-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { clearNotePreviewVerdict } from '@/app/lib/note-preview-verdict'
import { OkWorker } from './probe-test-workers'

// The page with the real CodeMirror editor, so its undo history meets the page's save path.
const storeMock = vi.hoisted(() => ({
  etebaseState: {
    accountFingerprint: 'notes-test-account',
    // As in page.test.tsx: no session object, so no held-text reopening runs; notes are loaded.
    account: null as object | null,
    isInitialized: false,
    restoreBlocked: false,
    domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded', preferences: 'loaded' },
  },
  noteState: {
    notes: [] as Note[],
    isLoading: false,
    createNote: vi.fn(),
    updateNote: vi.fn(),
    deleteNote: vi.fn(),
    moveNote: vi.fn(),
    saveNoteCopy: vi.fn(),
    canWriteNote: () => true,
  },
  notebookState: {
    lists: [] as Notebook[],
    activeListId: 'all',
  },
  syncState: { isOnline: true },
  authState: { canWrite: vi.fn(() => true) },
}))

vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: (selector: (state: typeof storeMock.etebaseState) => unknown) => selector(storeMock.etebaseState),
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
  default: ({ children }: { children: string }) => <div>{children}</div>,
}))

const NOTEBOOK: Notebook = { id: 'notes-1', name: 'Personal Notes', color: '#f59e0b', visible: true, accessLevel: 1 }

function note(overrides: Partial<StoredNote>): StoredNote {
  const date = new Date('2026-01-01T00:00:00Z')
  return { id: 'note-1', uid: 'note-1', title: 'Groceries', content: '', notebookId: 'notes-1', created_at: date, updated_at: date, revision: 'r1', ...overrides }
}

beforeAll(() => {
  // jsdom performs no layout; CodeMirror measures text through these ranges.
  const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) } as DOMRect
  Range.prototype.getClientRects = () => Object.assign([] as DOMRect[], { item: () => null }) as unknown as DOMRectList
  Range.prototype.getBoundingClientRect = () => rect
})

/** The open note's CodeMirror view. The page loads its editor with next/dynamic, so wait for that import. */
async function noteEditor(): Promise<EditorView> {
  await act(async () => {
    await import('../MarkdownEditor')
  })
  const view = EditorView.findFromDOM(document.querySelector('.cm-editor') as HTMLElement)
  if (!view) throw new Error('editor did not mount')
  return view
}

function pressUndo(view: EditorView) {
  act(() => {
    view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', keyCode: 90, ctrlKey: true, bubbles: true, cancelable: true }))
  })
}

async function waitPastSaveDelay() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1500)
  })
}

describe('NotesPage with the real editor', () => {
  beforeEach(() => {
    vi.stubGlobal('Worker', OkWorker)
    clearNotePreviewVerdict()
    localStorage.clear()
    useExperimentalStore.setState({ hydrated: true, notesAccounts: ['notes-test-account'] })
    storeMock.notebookState.lists = [NOTEBOOK]
    storeMock.noteState.updateNote.mockReset().mockImplementation(
      async (_id: string, _draft: unknown, capture?: { onSaved?: (revision: string) => void }) => {
        capture?.onSaved?.('r2')
        return true
      },
    )
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('saves nothing when Ctrl-z follows the adoption of a version saved on another device', async () => {
    vi.useFakeTimers()
    storeMock.noteState.notes = [note({ content: 'rice and eggs' })]
    const view = renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Groceries/ }))
    const editor = await noteEditor()

    // This page deletes text and saves, so its editor holds an undo step of its own. Undoing a
    // deletion inserts text, so a step kept across the adoption would also show here.
    act(() => {
      editor.dispatch({ selection: { anchor: 0, head: 9 } })
      editor.dispatch(editor.state.update(editor.state.replaceSelection(''), { userEvent: 'delete.selection' }))
    })
    await waitPastSaveDelay()
    expect(storeMock.noteState.updateNote).toHaveBeenCalledTimes(1)
    expect(storeMock.noteState.updateNote).toHaveBeenLastCalledWith(
      'note-1',
      { title: 'Groceries', content: 'eggs' },
      expect.objectContaining({ base: { title: 'Groceries', content: 'rice and eggs', revision: 'r1' } }),
    )
    expect(undoDepth(editor.state)).toBeGreaterThan(0)

    // Another device saves a newer version, and the clean editor adopts it.
    storeMock.noteState.notes = [note({ content: 'milk from the other device', revision: 'r3' })]
    view.rerender(<NotesPage />)
    expect(editor.state.doc.toString()).toBe('milk from the other device')

    pressUndo(editor)
    await waitPastSaveDelay()

    // Before the fix the page saved the older text here, on the adopted revision r3 as its base.
    expect(storeMock.noteState.updateNote.mock.calls.slice(1)).toEqual([])
    expect(editor.state.doc.toString()).toBe('milk from the other device')
    expect(screen.queryByText('Unsaved changes')).not.toBeInTheDocument()
  })
})
