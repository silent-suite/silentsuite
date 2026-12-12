import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import NotesPage from '../page'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import deMessages from '../../../../messages/de.json'
import itMessages from '../../../../messages/it.json'
import enMessages from '../../../../messages/en.json'
import type { Note } from '@silentsuite/core'
import type { Notebook } from '@/app/stores/use-notebook-store'
import type { StoredNote } from '@/app/stores/use-note-store'
import { useSidebarStore } from '@/app/stores/use-sidebar-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { clearNotePreviewVerdict } from '@/app/lib/note-preview-verdict'
import { OkWorker } from './probe-test-workers'

// The harness is page.test.tsx's: the stores are mocked, so a save fails or is refused only
// where a test says so. The seven-day warning has to appear in a WebKit tab and nowhere else.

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
  /** Text an earlier editor of the open note could not save, as the store holds it; none unless a test sets it. */
  held: undefined as undefined | { draft: { title: string; content: string }; base: { title: string; content: string; revision: string | null }; failed?: 'error'; copy?: 'unconfirmed' },
}))

vi.mock('@/app/stores/use-note-store', () => ({
  useNoteStore: (selector: (state: typeof storeMock.noteState) => unknown) => selector(storeMock.noteState),
  getNoteObligation: () => undefined,
  observeNoteCustody: async () => {},
  proveNoteBase: async () => false,
  registerNoteEditor: () => () => {},
  noteEditorStateChanged: () => {},
  releaseNoteObligation: () => {},
  // The store's own rule: only a refusal waits for an edit or a copy; an error is retried.
  isNoteRefusal: (failed?: string) => failed === 'changed' || failed === 'unproved' || failed === 'notebook-deleted',
  getHeldNoteDraft: () => storeMock.held,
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

vi.mock('react-markdown', () => ({
  default: ({ children }: { children: string }) => <div data-testid="markdown-preview">{children}</div>,
}))

vi.mock('../MarkdownEditor', () => ({
  MarkdownEditor: ({ value, onChange, ariaLabel, readOnly }: {
    value: string
    onChange: (value: string) => void
    ariaLabel: string
    readOnly?: boolean
  }) => (
    <textarea aria-label={ariaLabel} readOnly={readOnly} value={value} onChange={(event) => onChange(event.target.value)} />
  ),
}))

const NOTEBOOK: Notebook = { id: 'notes-1', name: 'Personal Notes', color: '#f59e0b', visible: true, accessLevel: 1 }

const WARNING = enMessages.Notes.storageWarningNotSaved
const OFFLINE_SENTENCE = enMessages.Notes.storageWarningOffline

function note(id: string, overrides: Partial<StoredNote> = {}): StoredNote {
  const date = new Date('2026-01-01T00:00:00Z')
  return { id, uid: id, title: id, content: '', notebookId: 'notes-1', created_at: date, updated_at: date, revision: null, ...overrides }
}

function loaded(notes: Note[], lists: Notebook[] = [NOTEBOOK]) {
  storeMock.noteState.isLoading = false
  storeMock.etebaseState.domainLoadState = { calendar: 'unknown', tasks: 'unknown', contacts: 'unknown', notes: 'loaded', preferences: 'unknown' }
  storeMock.noteState.notes = notes
  storeMock.notebookState.lists = lists
}

/** A WebKit browser tab: the engine has GestureEvent, and a tab has standalone false. */
function inWebKitTab() {
  vi.stubGlobal('GestureEvent', class {})
  Object.defineProperty(navigator, 'standalone', { value: false, configurable: true })
}

/** A web app launched from the Home Screen. */
function inHomeScreenApp() {
  inWebKitTab()
  Object.defineProperty(navigator, 'standalone', { value: true, configurable: true })
}

const saveState = () => screen.getByTestId('note-save-state')
const notice = () => screen.getByTestId('note-notice')

/** A save the store refuses, with its reason. */
function refuseSaves(reason: 'changed' | 'unproved') {
  storeMock.noteState.updateNote.mockImplementation(async (_id: string, _patch: unknown, capture?: { onRefused?: (reason?: 'changed') => void }) => {
    capture?.onRefused?.(reason === 'changed' ? 'changed' : undefined)
    return false
  })
}

/** Opens note-1, types, and lets the autosave run: the editor then shows the save's result. */
async function openAndTypeThenSave(options: { locale?: 'en' | 'de' | 'it' } = {}) {
  const locale = options.locale ?? 'en'
  const messages = { en: enMessages, de: deMessages, it: itMessages }[locale]
  const bodyLabel = messages.Notes.bodyLabel
  render(
    <NextIntlClientProvider locale={locale} messages={messages}>
      <NotesPage />
    </NextIntlClientProvider>,
  )
  fireEvent.click(screen.getByRole('button', { name: /Original/ }))
  await act(async () => {
    await import('../MarkdownEditor')
  })
  fireEvent.change(screen.getByRole('textbox', { name: bodyLabel }), { target: { value: 'draft' } })
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1500)
  })
}

describe('the seven-day storage warning in a WebKit tab', () => {
  beforeEach(() => {
    vi.stubGlobal('Worker', OkWorker)
    clearNotePreviewVerdict()
    localStorage.clear()
    useExperimentalStore.setState({ hydrated: true, notesAccounts: ['notes-test-account'] })
    storeMock.etebaseState.accountFingerprint = 'notes-test-account'
    storeMock.noteState.createNote.mockReset()
    storeMock.noteState.updateNote.mockReset().mockResolvedValue(false)
    storeMock.noteState.deleteNote.mockReset()
    storeMock.noteState.moveNote.mockReset()
    storeMock.noteState.saveNoteCopy.mockReset()
    storeMock.notebookState.activeListId = 'all'
    storeMock.syncState.isOnline = true
    storeMock.authState.canWrite.mockReturnValue(true)
    storeMock.held = undefined
    useSidebarStore.setState({ isExpanded: true })
    loaded([note('note-1', { title: 'Original', content: 'server body' })])
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    delete (navigator as { standalone?: boolean }).standalone
  })

  describe('a refused save', () => {
    it.each([
      ['changed', /^This note changed somewhere else/],
      ['unproved', /^This browser could not confirm that the note is unchanged/],
    ] as const)('adds the warning after the reason when the refusal is %s, and keeps both buttons', async (reason, reasonText) => {
      inWebKitTab()
      refuseSaves(reason)
      await openAndTypeThenSave()

      expect(saveState()).toHaveTextContent('Not saved')
      const paragraphs = within(notice()).getAllByText(/./, { selector: 'p' })
      expect(paragraphs).toHaveLength(2)
      expect(paragraphs[0].textContent).toMatch(reasonText)
      expect(paragraphs[1]).toHaveTextContent(WARNING)
      expect(within(notice()).getByRole('button', { name: 'Save as a copy' })).toBeInTheDocument()
      expect(within(notice()).getByRole('button', { name: 'Show newer version' })).toBeInTheDocument()
    })

    it('adds the warning after a refusal because the notebook was deleted, with the notebook picker and no Show newer version', async () => {
      inWebKitTab()
      const WORK: Notebook = { id: 'notes-2', name: 'Work', color: '#3b82f6', visible: true, accessLevel: 2 }
      loaded([note('note-1', { title: 'Original', content: 'server body' })], [NOTEBOOK, WORK])
      storeMock.noteState.updateNote.mockImplementation(async (_id: string, _patch: unknown, capture?: { onRefused?: (reason?: 'notebook-deleted') => void }) => {
        capture?.onRefused?.('notebook-deleted')
        return false
      })
      await openAndTypeThenSave()

      expect(saveState()).toHaveTextContent('Not saved')
      const paragraphs = within(notice()).getAllByText(/./, { selector: 'p' })
      expect(paragraphs).toHaveLength(2)
      expect(paragraphs[0].textContent).toMatch(/notebook/i)
      expect(paragraphs[1]).toHaveTextContent(WARNING)
      expect(within(notice()).getByRole('combobox', { name: enMessages.Notes.copyTargetLabel })).toBeInTheDocument()
      expect(within(notice()).getByRole('button', { name: 'Save as a copy' })).toBeInTheDocument()
      expect(within(notice()).queryByRole('button', { name: 'Show newer version' })).not.toBeInTheDocument()
    })

    it('keeps today\'s notice, with no warning, outside a WebKit tab', async () => {
      refuseSaves('changed')
      await openAndTypeThenSave()

      expect(saveState()).toHaveTextContent('Not saved')
      expect(within(notice()).getByText(/^This note changed somewhere else/)).toBeInTheDocument()
      expect(screen.queryByText(WARNING)).not.toBeInTheDocument()
      expect(within(notice()).getByRole('button', { name: 'Save as a copy' })).toBeInTheDocument()
      expect(within(notice()).getByRole('button', { name: 'Show newer version' })).toBeInTheDocument()
    })
  })

  describe('a failed save that no one refused', () => {
    it('shows the warning and Save as a copy, without Show newer version, and keeps the label and the report link', async () => {
      inWebKitTab()
      await openAndTypeThenSave()

      expect(saveState()).toHaveTextContent('Not saved')
      expect(screen.getByRole('link', { name: /report/i })).toBeInTheDocument()
      // The warning is inside the polite live region, so it is read out with the notice.
      expect(notice()).toHaveAttribute('aria-live', 'polite')
      expect(within(notice()).getByText(WARNING)).toBeInTheDocument()
      expect(within(notice()).getByRole('button', { name: 'Save as a copy' })).toBeEnabled()
      expect(within(notice()).queryByRole('button', { name: 'Show newer version' })).not.toBeInTheDocument()
    })

    it('copies the typed text with its base and the error reason when Save as a copy is pressed', async () => {
      inWebKitTab()
      storeMock.noteState.saveNoteCopy.mockResolvedValue({ kind: 'failed', reason: 'offline' })
      await openAndTypeThenSave()

      await act(async () => {
        fireEvent.click(within(notice()).getByRole('button', { name: 'Save as a copy' }))
      })

      expect(storeMock.noteState.saveNoteCopy).toHaveBeenCalledTimes(1)
      expect(storeMock.noteState.saveNoteCopy).toHaveBeenCalledWith(
        'note-1',
        {
          draft: { title: 'Original', content: 'draft' },
          base: { title: 'Original', content: 'server body', revision: null },
          failed: 'error',
        },
        undefined,
      )
      // The copy needs a connection: its own message follows, and the warning stays with the unsaved text.
      expect(within(notice()).getByText(enMessages.Notes.copyFailedOffline)).toBeInTheDocument()
      expect(within(notice()).getByText(WARNING)).toBeInTheDocument()
      // No one changed the note elsewhere, so a failed copy does not add Show newer version either.
      expect(within(notice()).queryByRole('button', { name: 'Show newer version' })).not.toBeInTheDocument()
      expect(within(notice()).getByRole('button', { name: 'Save as a copy' })).toBeEnabled()
    })

    it.each([
      ['outside a WebKit tab', () => {}],
      ['in a Home Screen web app', inHomeScreenApp],
    ])('shows no notice at all %s', async (_label, setUp) => {
      setUp()
      await openAndTypeThenSave()

      expect(saveState()).toHaveTextContent('Not saved')
      expect(notice()).toBeEmptyDOMElement()
      expect(screen.queryByRole('button', { name: 'Save as a copy' })).not.toBeInTheDocument()
    })
  })

  describe('a copy that failed on text held after an error, reopened with its notebook listed', () => {
    // The held record is {failed: 'error', copy: 'unconfirmed'}: no refusal, a copy failure. Before the
    // warning existed this notice already showed Show newer version, and it keeps showing it.
    async function reopenHeld() {
      storeMock.held = {
        draft: { title: 'Original', content: 'typed text' },
        base: { title: 'Original', content: 'server body', revision: null },
        failed: 'error',
        copy: 'unconfirmed',
      }
      render(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <NotesPage />
        </NextIntlClientProvider>,
      )
      fireEvent.click(screen.getByRole('button', { name: /Original/ }))
      await act(async () => {
        await import('../MarkdownEditor')
      })
      expect(saveState()).toHaveTextContent('Not saved')
      expect(within(notice()).getByText(enMessages.Notes.copyFailedUnconfirmed)).toBeInTheDocument()
    }

    it.each([
      ['in a WebKit tab', inWebKitTab, true],
      ['outside a WebKit tab', () => {}, false],
    ])('keeps Show newer version %s, and adds the warning only in a WebKit tab', async (_label, setUp, warned) => {
      setUp()
      await reopenHeld()

      expect(within(notice()).getByRole('button', { name: 'Show newer version' })).toBeInTheDocument()
      expect(within(notice()).getByRole('button', { name: 'Save as a copy' })).toBeInTheDocument()
      expect(within(notice()).queryByText(WARNING) !== null).toBe(warned)
    })
  })

  describe('only while the editor shows Not saved', () => {
    it('shows no warning with Unsaved changes or Saving', async () => {
      inWebKitTab()
      let resolveSave: (saved: boolean) => void = () => {}
      storeMock.noteState.updateNote.mockImplementation(() => new Promise<boolean>((resolve) => { resolveSave = resolve }))
      render(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <NotesPage />
        </NextIntlClientProvider>,
      )
      fireEvent.click(screen.getByRole('button', { name: /Original/ }))
      await act(async () => {
        await import('../MarkdownEditor')
      })
      expect(saveState()).toHaveTextContent('')
      expect(notice()).toBeEmptyDOMElement()

      fireEvent.change(screen.getByRole('textbox', { name: 'Note body' }), { target: { value: 'draft' } })
      expect(saveState()).toHaveTextContent('Unsaved changes')
      expect(screen.queryByText(WARNING)).not.toBeInTheDocument()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500)
      })
      expect(saveState()).toHaveTextContent('Saving')
      expect(screen.queryByText(WARNING)).not.toBeInTheDocument()

      await act(async () => {
        resolveSave(true)
      })
      expect(saveState()).toHaveTextContent('Saved')
      expect(screen.queryByText(WARNING)).not.toBeInTheDocument()
      expect(notice()).toBeEmptyDOMElement()
    })

    it('drops the warning once the copy is saved and shows none with Saved as a copy', async () => {
      inWebKitTab()
      storeMock.noteState.saveNoteCopy.mockImplementation(async () => {
        storeMock.noteState.notes = [...storeMock.noteState.notes, note('copy-1', { title: 'Original (conflicted copy)', content: 'draft' })]
        return { kind: 'copied', id: 'copy-1' }
      })
      await openAndTypeThenSave()
      expect(within(notice()).getByText(WARNING)).toBeInTheDocument()

      await act(async () => {
        fireEvent.click(within(notice()).getByRole('button', { name: 'Save as a copy' }))
      })

      expect(saveState()).toHaveTextContent('Saved as a copy')
      expect(screen.queryByText(WARNING)).not.toBeInTheDocument()
      expect(notice()).toBeEmptyDOMElement()
    })
  })

  describe('the offline banner', () => {
    const offlineRegion = () => screen.getByTestId('offline-live-region')

    it('adds its sentence in a WebKit tab, in the banner and nowhere else', () => {
      inWebKitTab()
      storeMock.syncState.isOnline = false
      renderWithIntl(<NotesPage />)
      expect(offlineRegion()).toHaveTextContent(enMessages.Notes.offlineMessage)
      expect(offlineRegion()).toHaveTextContent(OFFLINE_SENTENCE)
      expect(screen.getAllByText(OFFLINE_SENTENCE, { exact: false })).toHaveLength(1)
      expect(screen.queryByText(WARNING)).not.toBeInTheDocument()
    })

    it('keeps the banner as it was outside a WebKit tab', () => {
      storeMock.syncState.isOnline = false
      renderWithIntl(<NotesPage />)
      expect(offlineRegion()).toHaveTextContent(enMessages.Notes.offlineMessage)
      expect(screen.queryByText(OFFLINE_SENTENCE, { exact: false })).not.toBeInTheDocument()
    })

    it('keeps the banner as it was in a Home Screen web app', () => {
      inHomeScreenApp()
      storeMock.syncState.isOnline = false
      renderWithIntl(<NotesPage />)
      expect(offlineRegion()).toHaveTextContent(enMessages.Notes.offlineMessage)
      expect(screen.queryByText(OFFLINE_SENTENCE, { exact: false })).not.toBeInTheDocument()
    })

    it('shows no banner, so no sentence, while online', () => {
      inWebKitTab()
      renderWithIntl(<NotesPage />)
      expect(offlineRegion()).toBeEmptyDOMElement()
      expect(screen.queryByText(OFFLINE_SENTENCE, { exact: false })).not.toBeInTheDocument()
    })
  })

  describe('translations', () => {
    it.each([
      ['de', deMessages],
      ['it', itMessages],
    ] as const)('renders the notice warning in %s', async (locale, messages) => {
      inWebKitTab()
      await openAndTypeThenSave({ locale })
      expect(within(notice()).getByText(messages.Notes.storageWarningNotSaved)).toBeInTheDocument()
      expect(messages.Notes.storageWarningNotSaved).not.toBe(WARNING)
      expect(within(notice()).getByRole('button', { name: messages.Notes.saveAsCopy })).toBeInTheDocument()
      expect(within(notice()).queryByRole('button', { name: messages.Notes.showNewerVersion })).not.toBeInTheDocument()
    })

    it.each([
      ['de', deMessages],
      ['it', itMessages],
    ] as const)('renders the banner sentence in %s', (locale, messages) => {
      inWebKitTab()
      storeMock.syncState.isOnline = false
      render(
        <NextIntlClientProvider locale={locale} messages={messages}>
          <NotesPage />
        </NextIntlClientProvider>,
      )
      expect(screen.getByTestId('offline-live-region')).toHaveTextContent(messages.Notes.storageWarningOffline)
      expect(messages.Notes.storageWarningOffline).not.toBe(OFFLINE_SENTENCE)
    })
  })
})
