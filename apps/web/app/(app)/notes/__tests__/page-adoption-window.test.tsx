import { act, fireEvent, screen } from '@testing-library/react'
import { EditorView } from '@codemirror/view'
import type { ReactNode } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import NotesPage from '../page'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import type { Notebook } from '@/app/stores/use-notebook-store'
import type { StoredNote } from '@/app/stores/use-note-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { clearNotePreviewVerdict } from '@/app/lib/note-preview-verdict'
import { OkWorker } from './probe-test-workers'

/**
 * The page with the real editor and a real zustand note store, so a sync refresh reaches the
 * page as it does in the browser: through useSyncExternalStore, outside act(), with React's own
 * scheduler deciding when each render runs. Each case types a key at the first moment the
 * editor's save base has moved to the synced revision, before React's next task.
 */
const holder = vi.hoisted(() => ({
  noteStore: null as null | { setState: (partial: Record<string, unknown>) => void; getState: () => { notes: StoredNote[] } },
  updateNote: null as null | ReturnType<typeof vi.fn>,
  // The editor's registration, read for the revision its next save is based on.
  editor: null as null | { base: () => { revision: string | null } },
}))
const storeMock = vi.hoisted(() => ({
  etebaseState: {
    accountFingerprint: 'notes-test-account',
    account: null as object | null,
    isInitialized: false,
    restoreBlocked: false,
    domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded', preferences: 'loaded' },
  },
  notebookState: { lists: [] as Notebook[], activeListId: 'all' },
  syncState: { isOnline: true },
  authState: { canWrite: () => true },
}))

vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: (selector: (state: typeof storeMock.etebaseState) => unknown) => selector(storeMock.etebaseState),
}))

vi.mock('@/app/stores/use-note-store', async () => {
  const { create } = await import('zustand')
  holder.updateNote = vi.fn()
  const useNoteStore = create(() => ({
    notes: [] as unknown[],
    isLoading: false,
    createNote: vi.fn(),
    updateNote: (...args: unknown[]) => holder.updateNote!(...args),
    deleteNote: vi.fn(),
    moveNote: vi.fn(),
    saveNoteCopy: vi.fn(),
    canWriteNote: () => true,
  }))
  holder.noteStore = useNoteStore as unknown as NonNullable<typeof holder.noteStore>
  return {
    useNoteStore,
    // No obligations, custody or held text here; the #744 editor lifecycle has its own rendered test.
    getNoteObligation: () => undefined,
    observeNoteCustody: async () => {},
    proveNoteBase: async () => false,
    registerNoteEditor: (_id: string, editor: NonNullable<typeof holder.editor>) => {
      holder.editor = editor
      return () => {}
    },
    noteEditorStateChanged: () => {},
    releaseNoteObligation: () => {},
    getHeldNoteDraft: () => undefined,
    holdNoteDraft: () => {},
    releaseHeldNoteDraft: () => {},
    beginClosingNoteSave: () => {},
    endClosingNoteSave: () => {},
    getNoteCopyInFlight: () => undefined,
    readNewerNoteVersion: async () => ({ kind: 'unknown' }),
  }
})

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
vi.mock('@/app/components/MobileCollectionSheet', () => ({ MobileCollectionSheet: () => null }))
vi.mock('react-markdown', () => ({ default: ({ children }: { children: string }) => <div>{children}</div> }))

const NOTEBOOK: Notebook = { id: 'notes-1', name: 'Personal Notes', color: '#f59e0b', visible: true, accessLevel: 1 }
const OTHER_BODY = 'milk from the other device'
const OTHER_TITLE = 'Groceries for the week'

type SaveCall = [string, { title: string; content: string }, { base: { revision: string | null } }]

function note(overrides: Partial<StoredNote>): StoredNote {
  const date = new Date('2026-01-01T00:00:00Z')
  return { id: 'note-1', uid: 'note-1', title: 'Groceries', content: 'rice and eggs', notebookId: 'notes-1', created_at: date, updated_at: date, revision: 'r1', ...overrides }
}

beforeAll(() => {
  // CodeMirror measures text; jsdom has no layout.
  const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) } as DOMRect
  Range.prototype.getClientRects = () => Object.assign([] as DOMRect[], { item: () => null }) as unknown as DOMRectList
  Range.prototype.getBoundingClientRect = () => rect
})

async function openEditor(): Promise<EditorView> {
  renderWithIntl(<NotesPage />)
  fireEvent.click(screen.getByRole('button', { name: /Groceries/ }))
  await act(async () => {
    await import('../MarkdownEditor')
  })
  const view = EditorView.findFromDOM(document.querySelector('.cm-editor') as HTMLElement)
  if (!view) throw new Error('editor did not mount')
  return view
}

const titleField = () => screen.getByRole('textbox', { name: 'Note title' }) as HTMLInputElement
const baseRevision = () => holder.editor!.base().revision

const flushMicrotasks = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}
/** Lets React's scheduler tasks run. */
const nextTasks = () => new Promise((resolve) => setTimeout(resolve, 20))

/**
 * Runs the event loop one task at a time until the editor's save base is on `revision`, so the
 * caller acts at the first moment it is, as a key handled in the next browser task would.
 */
async function untilBase(revision: string) {
  await flushMicrotasks()
  for (let i = 0; i < 500 && baseRevision() !== revision; i++) await new Promise((resolve) => setImmediate(resolve))
  expect(baseRevision()).toBe(revision)
}

/**
 * Another device's version reaches the store, as the automatic sync check delivers it: outside
 * act(), then only the microtasks run, so React's sync render of the store change has committed
 * and any render it scheduled for a later task has not run yet.
 */
async function refreshFromOtherDevice(overrides: Partial<StoredNote>) {
  holder.noteStore!.setState({ notes: [note({ revision: 'r3', ...overrides })] })
  await flushMicrotasks()
}

/** Dispatches an input event in which `edit` runs, as the editor's own handling of a key does. */
function inInputEvent(view: EditorView, edit: () => void) {
  view.contentDOM.addEventListener('input', edit, { once: true })
  view.contentDOM.dispatchEvent(new Event('input', { bubbles: true }))
}

function typeInEditor(view: EditorView, text: string) {
  inInputEvent(view, () => view.dispatch({ changes: { from: view.state.doc.length, insert: text }, userEvent: 'input.type' }))
}

function deleteLastInEditor(view: EditorView) {
  inInputEvent(view, () => view.dispatch({ changes: { from: view.state.doc.length - 1, to: view.state.doc.length }, userEvent: 'delete.backward' }))
}

function setTitleValue(value: string) {
  const input = titleField()
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

/** The page saves at once when the tab is hidden. */
function hideTab() {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
  try {
    document.dispatchEvent(new Event('visibilitychange'))
  } finally {
    delete (document as { visibilityState?: unknown }).visibilityState
  }
}

const saves = () => holder.updateNote!.mock.calls as SaveCall[]

/** Saves now and waits for that save to settle. */
async function saveNow() {
  const before = saves().length
  hideTab()
  for (let i = 0; i < 20 && saves().length === before; i++) await nextTasks()
  await nextTasks()
}

describe('NotesPage adoption of a synced version, with a key typed as soon as the save base moves', () => {
  beforeEach(() => {
    vi.stubGlobal('Worker', OkWorker)
    clearNotePreviewVerdict()
    localStorage.clear()
    useExperimentalStore.setState({ hydrated: true, notesAccounts: ['notes-test-account'] })
    storeMock.notebookState.lists = [NOTEBOOK]
    holder.editor = null
    holder.updateNote!.mockReset().mockImplementation(
      async (_id: string, _draft: unknown, capture?: { onSaved?: (revision: string) => void }) => {
        capture?.onSaved?.('r4')
        return true
      },
    )
    holder.noteStore!.setState({ notes: [note({})] })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('applies a body key to the newer body that the automatic sync brought', async () => {
    const view = await openEditor()
    expect(view.state.doc.toString()).toBe('rice and eggs')

    await refreshFromOtherDevice({ content: OTHER_BODY })
    // The base and the text change together: no key can meet the older text on the newer base.
    expect(baseRevision()).toBe('r3')
    expect(view.state.doc.toString()).toBe(OTHER_BODY)
    typeInEditor(view, '!')
    await nextTasks()
    await saveNow()

    // One save, on the newer revision, with the other device's text kept.
    expect(saves()).toHaveLength(1)
    const [, draft, { base }] = saves()[0]
    expect(base.revision).toBe('r3')
    expect(draft).toEqual({ title: 'Groceries', content: `${OTHER_BODY}!` })
    expect(view.state.doc.toString()).toBe(`${OTHER_BODY}!`)
  })

  it('applies a title key to the newer title that the automatic sync brought', async () => {
    const view = await openEditor()
    expect(titleField().value).toBe('Groceries')

    await refreshFromOtherDevice({ title: OTHER_TITLE })
    expect(baseRevision()).toBe('r3')
    expect(titleField().value).toBe(OTHER_TITLE)
    setTitleValue(`${OTHER_TITLE}!`)
    await nextTasks()
    await saveNow()

    expect(saves()).toHaveLength(1)
    const [, draft, { base }] = saves()[0]
    expect(base.revision).toBe('r3')
    expect(draft).toEqual({ title: `${OTHER_TITLE}!`, content: 'rice and eggs' })
    expect(view.state.doc.toString()).toBe('rice and eggs')
  })

  it('applies a key to the newer text adopted once the draft is typed back to the saved text', async () => {
    const view = await openEditor()
    setTitleValue('Groceries!')
    await nextTasks()
    // The unsaved title holds the newer body back.
    await refreshFromOtherDevice({ content: OTHER_BODY })
    await nextTasks()
    expect(baseRevision()).toBe('r1')
    expect(view.state.doc.toString()).toBe('rice and eggs')

    // Typing the title back to the saved text lets the page take in the newer body.
    setTitleValue('Groceries')
    await untilBase('r3')
    expect(view.state.doc.toString()).toBe(OTHER_BODY)
    typeInEditor(view, '?')
    await nextTasks()
    await saveNow()

    expect(saves()).toHaveLength(1)
    const [, draft, { base }] = saves()[0]
    expect(base.revision).toBe('r3')
    expect(draft).toEqual({ title: 'Groceries', content: `${OTHER_BODY}?` })
  })

  it('applies a key to the newer text adopted once a refused save ends with the draft typed back', async () => {
    const view = await openEditor()
    let endSave: (accepted: boolean) => void = () => {}
    holder.updateNote!.mockImplementationOnce(
      (_id: string, _draft: unknown, capture?: { onRefused?: (reason?: string) => void }) => new Promise<boolean>((resolve) => {
        endSave = (accepted) => {
          if (!accepted) capture?.onRefused?.('changed')
          resolve(accepted)
        }
      }),
    )
    typeInEditor(view, '!')
    await nextTasks()
    hideTab()
    for (let i = 0; i < 20 && saves().length === 0; i++) await nextTasks()
    expect(saves()).toHaveLength(1)
    // While that save runs, the newer body arrives and the draft is typed back: nothing is adopted yet.
    await refreshFromOtherDevice({ content: OTHER_BODY })
    await nextTasks()
    deleteLastInEditor(view)
    await nextTasks()
    expect(baseRevision()).toBe('r1')
    expect(view.state.doc.toString()).toBe('rice and eggs')

    // The save is refused; its end checks the note again and takes in the newer body.
    endSave(false)
    await untilBase('r3')
    expect(view.state.doc.toString()).toBe(OTHER_BODY)
    typeInEditor(view, '?')
    await nextTasks()
    await saveNow()

    expect(saves()).toHaveLength(2)
    const [, draft, { base }] = saves()[1]
    expect(base.revision).toBe('r3')
    expect(draft).toEqual({ title: 'Groceries', content: `${OTHER_BODY}?` })
  })

  it('keeps a key typed before the refresh on the revision it was typed on', async () => {
    const view = await openEditor()
    typeInEditor(view, '!')
    await nextTasks()

    await refreshFromOtherDevice({ title: OTHER_TITLE, content: OTHER_BODY })
    await nextTasks()
    // The refresh reached the page (the list shows the newer title), but the unsaved draft holds
    // it back: the base and the editor keep the typed text.
    expect(screen.getByRole('button', { name: new RegExp(OTHER_TITLE) })).toBeInTheDocument()
    expect(baseRevision()).toBe('r1')
    expect(titleField().value).toBe('Groceries')
    expect(view.state.doc.toString()).toBe('rice and eggs!')
    await saveNow()

    // The save names the revision the text was typed on; the real store refuses it once the
    // server has moved on (covered in web744-note-editor.test.tsx).
    expect(saves()).toHaveLength(1)
    const [, draft, { base }] = saves()[0]
    expect(base.revision).toBe('r1')
    expect(draft).toEqual({ title: 'Groceries', content: 'rice and eggs!' })
  })
})
