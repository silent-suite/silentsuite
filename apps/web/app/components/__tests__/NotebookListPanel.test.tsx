import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, fireEvent, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import itMessages from '../../../messages/it.json'
import { useToastStore } from '@/app/stores/use-toast-store'

const updateCollectionMeta = vi.fn()

const mockNotebookState = {
  lists: [
    { id: 'notes-1', name: 'Personal', color: '#f59e0b', visible: true, accessLevel: 1 },
    { id: 'notes-2', name: 'Work', color: '#3b82f6', visible: false, accessLevel: 1 },
    { id: 'notes-3', name: 'Shared', color: '#10b981', visible: true, accessLevel: 2 },
  ],
  activeListId: 'notes-1',
  toggleVisibility: vi.fn(),
  setActiveList: vi.fn(),
  getNextColor: vi.fn(() => '#10b981'),
}

const mockEtebaseState = {
  createCollection: vi.fn(),
  deleteCollection: vi.fn(),
  updateCollectionMeta,
}

// Listeners of the real store's subscribe, so a default chosen while a create runs reaches them.
const defaultListeners = vi.hoisted(() => new Set<(state: { activeListId: string }, previous: { activeListId: string }) => void>())

/** The user stars another notebook: the state changes and every store subscriber hears it. */
function chooseDefault(id: string) {
  const previous = { activeListId: mockNotebookState.activeListId }
  mockNotebookState.activeListId = id
  for (const listener of [...defaultListeners]) listener({ activeListId: id }, previous)
}

vi.mock('@/app/stores/use-notebook-store', () => ({
  useNotebookStore: Object.assign(() => mockNotebookState, {
    subscribe: (listener: (state: { activeListId: string }, previous: { activeListId: string }) => void) => {
      defaultListeners.add(listener)
      return () => { defaultListeners.delete(listener) }
    },
  }),
}))

vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: <T,>(selector: (s: typeof mockEtebaseState) => T) => selector(mockEtebaseState),
}))

const mockNoteState = {
  notes: [
    { id: 'n1', notebookId: 'notes-1' },
    { id: 'n2', notebookId: 'notes-1' },
    { id: 'n3', notebookId: 'notes-2' },
  ],
}

vi.mock('@/app/stores/use-note-store', () => ({
  useNoteStore: <T,>(selector: (s: typeof mockNoteState) => T) => selector(mockNoteState),
}))

import { NotebookListPanel } from '../NotebookListPanel'

describe('NotebookListPanel', () => {
  beforeEach(() => {
    updateCollectionMeta.mockClear()
    mockEtebaseState.createCollection.mockReset()
    mockEtebaseState.deleteCollection.mockReset()
    mockNotebookState.toggleVisibility.mockClear()
    mockNotebookState.setActiveList.mockReset()
    mockNotebookState.activeListId = 'notes-1'
    defaultListeners.clear()
  })

  it('persists notebook color changes through collection metadata', () => {
    renderWithIntl(<NotebookListPanel />)

    fireEvent.click(screen.getByLabelText('Open Personal actions'))
    fireEvent.change(screen.getByLabelText('Change Personal color'), { target: { value: '#ff0000' } })

    expect(updateCollectionMeta).toHaveBeenCalledWith('notes', 'notes-1', { color: '#ff0000' })
  })

  it('renames notebooks through collection metadata', () => {
    renderWithIntl(<NotebookListPanel />)

    fireEvent.click(screen.getByLabelText('Open Personal actions'))
    fireEvent.click(screen.getByText('Rename'))
    const input = screen.getByLabelText('Rename Personal')
    fireEvent.change(input, { target: { value: 'Journal' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(updateCollectionMeta).toHaveBeenCalledWith('notes', 'notes-1', { name: 'Journal' })
  })

  it('sets hidden notebooks as default and makes them visible', () => {
    renderWithIntl(<NotebookListPanel />)

    fireEvent.click(screen.getByLabelText('Open Work actions'))
    fireEvent.click(screen.getByText('Set as default'))

    expect(mockNotebookState.toggleVisibility).toHaveBeenCalledWith('notes-2')
    expect(mockNotebookState.setActiveList).toHaveBeenCalledWith('notes-2')
  })

  it('confirms notebook deletion in the app dialog, naming the notebook and counting its notes', async () => {
    mockEtebaseState.deleteCollection.mockResolvedValue(undefined)
    renderWithIntl(<NotebookListPanel />)

    fireEvent.click(screen.getByLabelText('Open Personal actions'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete notebook' }))

    expect(screen.getByText('Delete notebook?')).toBeInTheDocument()
    // The dialog promises no erasure: the server keeps the notebook and its notes, encrypted.
    expect(screen.getByText('"Personal" and the 2 notes in it will be deleted. This cannot be undone. The server keeps the notebook and its notes, encrypted.')).toBeInTheDocument()
    expect(mockEtebaseState.deleteCollection).not.toHaveBeenCalled()

    const dialog = screen.getByRole('dialog', { name: 'Delete notebook?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete notebook' }))
    await vi.waitFor(() => expect(mockEtebaseState.deleteCollection).toHaveBeenCalledWith('notes', 'notes-1', expect.objectContaining({ onRefused: expect.any(Function) })))
    expect(screen.queryByText('Delete notebook?')).not.toBeInTheDocument()
  })

  it('cancels notebook deletion without touching the server', () => {
    renderWithIntl(<NotebookListPanel />)
    fireEvent.click(screen.getByLabelText('Open Work actions'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete notebook' }))
    expect(screen.getByText('"Work" and the 1 note in it will be deleted. This cannot be undone. The server keeps the notebook and its notes, encrypted.')).toBeInTheDocument()

    fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete notebook?' })).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText('Delete notebook?')).not.toBeInTheDocument()
    expect(mockEtebaseState.deleteCollection).not.toHaveBeenCalled()
  })

  it('says the server keeps an empty notebook, encrypted', () => {
    const notes = mockNoteState.notes
    mockNoteState.notes = []
    try {
      renderWithIntl(<NotebookListPanel />)
      fireEvent.click(screen.getByLabelText('Open Personal actions'))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Delete notebook' }))
      expect(screen.getByText('"Personal" shows no notes and will be deleted. This cannot be undone. The server keeps the notebook, encrypted.')).toBeInTheDocument()
    } finally {
      mockNoteState.notes = notes
    }
  })

  it('says why a notebook delete was refused and that nothing was deleted (#1113 D1)', async () => {
    useToastStore.setState({ toasts: [] })
    mockEtebaseState.deleteCollection.mockImplementation(async (_type: string, _id: string, options?: { onRefused?: (reason: string) => void }) => {
      options?.onRefused?.('unsaved')
      return false
    })
    renderWithIntl(<NotebookListPanel />)
    fireEvent.click(screen.getByLabelText('Open Personal actions'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete notebook' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete notebook?' })).getByRole('button', { name: 'Delete notebook' }))

    await vi.waitFor(() => expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({
      variant: 'error',
      message: 'Notebook not deleted: a note in it has changes that are not on the server yet, such as a note marked Not saved. Nothing was deleted.',
    })]))
  })

  it('says that a notebook holding a note this browser cannot read was not deleted, and why', async () => {
    useToastStore.setState({ toasts: [] })
    mockEtebaseState.deleteCollection.mockImplementation(async (_type: string, _id: string, options?: { onRefused?: (reason: string) => void }) => {
      options?.onRefused?.('unreadable')
      return false
    })
    renderWithIntl(<NotebookListPanel />)
    fireEvent.click(screen.getByLabelText('Open Personal actions'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete notebook' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete notebook?' })).getByRole('button', { name: 'Delete notebook' }))

    await vi.waitFor(() => expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({
      variant: 'error',
      message: 'Notebook not deleted: it holds a note this browser cannot read. A delete cannot be undone, so the web app does not delete a note it cannot show you. Nothing was deleted.',
    })]))
  })

  it('says in Italian that a notebook this browser could not confirm was not deleted (#1113 D1)', async () => {
    useToastStore.setState({ toasts: [] })
    mockEtebaseState.deleteCollection.mockImplementation(async (_type: string, _id: string, options?: { onRefused?: (reason: string) => void }) => {
      options?.onRefused?.('changed')
      return false
    })
    render(
      <NextIntlClientProvider locale="it" messages={itMessages}>
        <NotebookListPanel />
      </NextIntlClientProvider>,
    )
    fireEvent.click(screen.getByLabelText('Apri le azioni per Work'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Elimina blocco appunti' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Eliminare il blocco appunti?' })).getByRole('button', { name: 'Elimina blocco appunti' }))

    await vi.waitFor(() => expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({
      variant: 'error',
      message: 'Blocco appunti non eliminato: questo browser non ha potuto confermare di mostrarne tutto il contenuto. Non è stato eliminato nulla.',
    })]))
  })

  it('shows the notebook deletion dialog in Italian, with the translated Cancel button', () => {
    render(
      <NextIntlClientProvider locale="it" messages={itMessages}>
        <NotebookListPanel />
      </NextIntlClientProvider>,
    )
    fireEvent.click(screen.getByLabelText('Apri le azioni per Work'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Elimina blocco appunti' }))

    const dialog = screen.getByRole('dialog', { name: 'Eliminare il blocco appunti?' })
    expect(within(dialog).getByText('"Work" e la nota contenuta al suo interno verranno eliminati. Questa azione non può essere annullata. Il server conserva il blocco appunti e le sue note, crittografati.')).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Annulla' })).toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
  })

  it('creates a new encrypted notebook collection', async () => {
    mockEtebaseState.createCollection.mockResolvedValue('notes-3')
    renderWithIntl(<NotebookListPanel />)

    fireEvent.click(screen.getByLabelText('Add notebook'))
    const input = screen.getByLabelText('Notebook name')
    fireEvent.change(input, { target: { value: 'Recipes' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(mockEtebaseState.createCollection).toHaveBeenCalledWith('notes', 'Recipes', '#10b981')
    await vi.waitFor(() => expect(screen.queryByLabelText('Notebook name')).not.toBeInTheDocument())
  })

  it('sizes the new notebook name field at 16px below md and on touch screens, so iOS Safari does not zoom in', () => {
    renderWithIntl(<NotebookListPanel />)
    fireEvent.click(screen.getByLabelText('Add notebook'))
    const classes = screen.getByLabelText('Notebook name').className.split(/\s+/)
    expect(classes).toEqual(expect.arrayContaining(['text-xs', 'max-md:text-base', '[@media(pointer:coarse)]:text-base']))
  })

  it('sizes the rename notebook field at 16px below md and on touch screens, so iOS Safari does not zoom in', () => {
    renderWithIntl(<NotebookListPanel />)
    fireEvent.click(screen.getByLabelText('Open Personal actions'))
    fireEvent.click(screen.getByText('Rename'))
    const classes = screen.getByLabelText('Rename Personal').className.split(/\s+/)
    expect(classes).toEqual(expect.arrayContaining(['text-xs', 'max-md:text-base', '[@media(pointer:coarse)]:text-base']))
  })

  it('makes the notebook it just created the default, which is where New note goes', async () => {
    mockEtebaseState.createCollection.mockResolvedValue('notes-3')
    renderWithIntl(<NotebookListPanel />)

    fireEvent.click(screen.getByLabelText('Add notebook'))
    const input = screen.getByLabelText('Notebook name')
    fireEvent.change(input, { target: { value: 'Recipes' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await vi.waitFor(() => expect(mockNotebookState.setActiveList).toHaveBeenCalledWith('notes-3'))
    expect(mockNotebookState.setActiveList).toHaveBeenCalledTimes(1)
  })

  /** Starts a create that stays pending until finish() and checks, before anything else, that it does. */
  function startPendingCreate() {
    let returned = false
    let finish: (uid: string | null) => void = () => {}
    let fail: (error: Error) => void = () => {}
    mockEtebaseState.createCollection.mockReturnValue(
      new Promise<string | null>((resolve, reject) => { finish = resolve; fail = reject })
        .then((uid) => { returned = true; return uid }, (error: Error) => { returned = true; throw error }),
    )
    const view = renderWithIntl(<NotebookListPanel />)
    fireEvent.click(screen.getByLabelText('Add notebook'))
    const input = screen.getByLabelText('Notebook name')
    fireEvent.change(input, { target: { value: 'Recipes' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    // Its own precondition: the create has started, has not returned, and the default is untouched.
    expect(mockEtebaseState.createCollection).toHaveBeenCalledTimes(1)
    expect(returned).toBe(false)
    expect(mockNotebookState.setActiveList).not.toHaveBeenCalled()
    return {
      view,
      finishCreate: (uid: string | null) => act(async () => { finish(uid) }),
      failCreate: () => act(async () => { fail(new Error('create threw')) }),
      hasReturned: () => returned,
    }
  }

  it('leaves a default the user chose while the create was running', async () => {
    const { finishCreate } = startPendingCreate()

    chooseDefault('notes-3')
    await finishCreate('notes-4')

    await vi.waitFor(() => expect(screen.queryByLabelText('Notebook name')).not.toBeInTheDocument())
    expect(mockNotebookState.setActiveList).not.toHaveBeenCalled()
  })

  it('leaves a default chosen after the panel closed while the create was running', async () => {
    const { view, finishCreate, hasReturned } = startPendingCreate()

    // The mobile sheet closes and the panel unmounts; the create is still running.
    view.unmount()
    expect(screen.queryByLabelText('Notebook name')).not.toBeInTheDocument()
    expect(hasReturned()).toBe(false)
    chooseDefault('notes-3')
    await finishCreate('notes-4')

    expect(hasReturned()).toBe(true)
    expect(mockNotebookState.setActiveList).not.toHaveBeenCalled()
    expect(defaultListeners.size).toBe(0)
  })

  it('leaves a default that was changed and then changed back while the create was running', async () => {
    const { finishCreate, hasReturned } = startPendingCreate()

    chooseDefault('notes-3')
    chooseDefault('notes-1')
    // Its own precondition: the default reads as it did when the create started.
    expect(mockNotebookState.activeListId).toBe('notes-1')
    expect(hasReturned()).toBe(false)
    await finishCreate('notes-4')

    expect(hasReturned()).toBe(true)
    expect(mockNotebookState.setActiveList).not.toHaveBeenCalled()
    expect(defaultListeners.size).toBe(0)
  })

  it('stars nothing, stops watching and keeps the name when the create returns nothing', async () => {
    const { finishCreate, hasReturned } = startPendingCreate()
    // Its own precondition: the watcher is on while the create runs.
    expect(defaultListeners.size).toBe(1)

    await finishCreate(null)

    expect(hasReturned()).toBe(true)
    expect(defaultListeners.size).toBe(0)
    expect(mockNotebookState.setActiveList).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Notebook name')).toHaveValue('Recipes')
  })

  it('stars nothing, stops watching and keeps the name when the create throws', async () => {
    useToastStore.setState({ toasts: [] })
    const { failCreate, hasReturned } = startPendingCreate()
    expect(defaultListeners.size).toBe(1)
    expect(useToastStore.getState().toasts).toEqual([])

    await failCreate()
    expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({
      variant: 'error',
      message: 'Failed to create notebook. Please try again.',
    })])

    expect(hasReturned()).toBe(true)
    expect(defaultListeners.size).toBe(0)
    expect(mockNotebookState.setActiveList).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Notebook name')).toHaveValue('Recipes')

    // The next create is not blocked by the one that failed.
    mockEtebaseState.createCollection.mockResolvedValueOnce('notes-5')
    fireEvent.keyDown(screen.getByLabelText('Notebook name'), { key: 'Enter' })
    await vi.waitFor(() => expect(mockNotebookState.setActiveList).toHaveBeenCalledWith('notes-5'))
  })

  /** Queues one more pending create, so two can run at once; the helper above queues the first. */
  function queuePendingCreate() {
    let returned = false
    let finish: (uid: string | null) => void = () => {}
    mockEtebaseState.createCollection.mockReturnValueOnce(
      new Promise<string | null>((resolve) => { finish = resolve }).then((uid) => { returned = true; return uid }),
    )
    return { finish: (uid: string | null) => act(async () => { finish(uid) }), hasReturned: () => returned }
  }

  /** Types a name into the add field of whatever panel is mounted and presses Enter. */
  function submitNotebook(name: string) {
    if (!screen.queryByLabelText('Notebook name')) fireEvent.click(screen.getByLabelText('Add notebook'))
    const input = screen.getByLabelText('Notebook name')
    fireEvent.change(input, { target: { value: name } })
    fireEvent.keyDown(input, { key: 'Enter' })
  }

  /** The create "Recipes" is running in a panel that then closes; a reopened panel starts "Work". */
  function overlapAcrossRemount() {
    mockNotebookState.setActiveList.mockImplementation((id: string) => chooseDefault(id))
    const first = startPendingCreate()
    const second = queuePendingCreate()
    first.view.unmount()
    renderWithIntl(<NotebookListPanel />)
    submitNotebook('Work')
    // Its own precondition: both creates are running and none has returned or starred.
    expect(mockEtebaseState.createCollection).toHaveBeenCalledTimes(2)
    expect(first.hasReturned()).toBe(false)
    expect(second.hasReturned()).toBe(false)
    expect(mockNotebookState.setActiveList).not.toHaveBeenCalled()
    return { first: first.finishCreate, second: second.finish }
  }

  it('ignores a second Enter while the create in the same panel is running', async () => {
    const { finishCreate } = startPendingCreate()

    // A new name typed while the first create runs, then Enter: main ignores it.
    const input = screen.getByLabelText('Notebook name')
    fireEvent.change(input, { target: { value: 'Again' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(mockEtebaseState.createCollection).toHaveBeenCalledTimes(1)
    await finishCreate('notes-4')

    expect(mockEtebaseState.createCollection).toHaveBeenCalledTimes(1)
  })

  it('stars the create that started last when two overlap across a remount and the first returns first', async () => {
    const { first, second } = overlapAcrossRemount()

    await first('notes-4')
    await second('notes-5')

    expect(mockNotebookState.setActiveList.mock.calls).toEqual([['notes-4'], ['notes-5']])
    expect(mockNotebookState.activeListId).toBe('notes-5')
    expect(defaultListeners.size).toBe(0)
  })

  it('stars the create that started last when two overlap across a remount and the second returns first', async () => {
    const { first, second } = overlapAcrossRemount()

    await second('notes-5')
    await first('notes-4')

    expect(mockNotebookState.setActiveList.mock.calls).toEqual([['notes-5']])
    expect(mockNotebookState.activeListId).toBe('notes-5')
    expect(defaultListeners.size).toBe(0)
  })

  it('stars the earlier create when the one that started later fails first', async () => {
    const { first, second } = overlapAcrossRemount()

    await second(null)
    // Its own precondition: the failed create starred nothing.
    expect(mockNotebookState.setActiveList).not.toHaveBeenCalled()
    await first('notes-4')

    expect(mockNotebookState.setActiveList.mock.calls).toEqual([['notes-4']])
    expect(mockNotebookState.activeListId).toBe('notes-4')
    expect(defaultListeners.size).toBe(0)
  })

  it('leaves a pick made between two overlapping creates', async () => {
    const { first, second } = overlapAcrossRemount()

    await first('notes-4')
    chooseDefault('notes-3')
    await second('notes-5')

    expect(mockNotebookState.setActiveList.mock.calls).toEqual([['notes-4']])
    expect(mockNotebookState.activeListId).toBe('notes-3')
  })

  it('does not let a create that never returns block a later one after the panel was reopened', async () => {
    mockNotebookState.setActiveList.mockImplementation((id: string) => chooseDefault(id))
    const first = startPendingCreate()
    first.view.unmount()
    renderWithIntl(<NotebookListPanel />)
    // Its own precondition: the first create is still running and has not starred.
    expect(first.hasReturned()).toBe(false)
    expect(mockNotebookState.setActiveList).not.toHaveBeenCalled()

    mockEtebaseState.createCollection.mockResolvedValueOnce('notes-5')
    submitNotebook('Work')

    await vi.waitFor(() => expect(mockNotebookState.setActiveList.mock.calls).toEqual([['notes-5']]))
    expect(mockEtebaseState.createCollection).toHaveBeenCalledTimes(2)
    expect(first.hasReturned()).toBe(false)
    // The stalled create returns much later and does not take the default back.
    await first.finishCreate('notes-4')
    expect(mockNotebookState.setActiveList.mock.calls).toEqual([['notes-5']])
  })

  it('stops watching the default once the create returns', async () => {
    const { finishCreate } = startPendingCreate()
    expect(defaultListeners.size).toBe(1)

    await finishCreate('notes-4')

    expect(defaultListeners.size).toBe(0)
  })

  it('returns focus to "+" after Enter adds a notebook', async () => {
    mockEtebaseState.createCollection.mockResolvedValue('notes-4')
    renderWithIntl(<NotebookListPanel />)
    const add = screen.getByRole('button', { name: 'Add notebook' })

    fireEvent.click(add)
    const input = screen.getByLabelText('Notebook name')
    // Its own precondition: the field has focus, so a dropped focus would land on the body.
    expect(input).toHaveFocus()
    fireEvent.change(input, { target: { value: 'Recipes' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await vi.waitFor(() => expect(screen.queryByLabelText('Notebook name')).not.toBeInTheDocument())
    expect(add).toHaveFocus()
  })

  it('returns focus to "+" after Escape, without adding a notebook', () => {
    renderWithIntl(<NotebookListPanel />)
    const add = screen.getByRole('button', { name: 'Add notebook' })

    fireEvent.click(add)
    const input = screen.getByLabelText('Notebook name')
    expect(input).toHaveFocus()
    fireEvent.keyDown(input, { key: 'Escape' })

    expect(screen.queryByLabelText('Notebook name')).not.toBeInTheDocument()
    expect(add).toHaveFocus()
    expect(mockEtebaseState.createCollection).not.toHaveBeenCalled()
  })

  it('keeps the field and its focus when adding a notebook fails', async () => {
    mockEtebaseState.createCollection.mockResolvedValue(null)
    renderWithIntl(<NotebookListPanel />)

    fireEvent.click(screen.getByRole('button', { name: 'Add notebook' }))
    const input = screen.getByLabelText('Notebook name')
    fireEvent.change(input, { target: { value: 'Recipes' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await vi.waitFor(() => expect(input).toHaveValue('Recipes'))
    expect(input).toHaveFocus()
    // A notebook that was not made cannot become the default.
    expect(mockNotebookState.setActiveList).not.toHaveBeenCalled()
  })

  it('draws a token-colored ring on the add field in place of no outline', () => {
    renderWithIntl(<NotebookListPanel />)
    fireEvent.click(screen.getByRole('button', { name: 'Add notebook' }))
    const input = screen.getByLabelText('Notebook name')
    expect(input.className).toContain('focus:ring-[rgb(var(--focus-ring))]')
    expect(input.className).not.toMatch(/(^|\s)outline-none(\s|$)/)
  })

  it('gives the add button a mobile-only 44px hit area', () => {
    renderWithIntl(<NotebookListPanel />)
    const add = screen.getByRole('button', { name: 'Add notebook' })
    expect(add.className).toContain('max-md:min-h-[44px]')
    expect(add.className).toContain('max-md:min-w-[44px]')
    expect(add.className).not.toMatch(/(^|\s)min-h-\[44px\](\s|$)/)
  })

  it('offers Delete only on a notebook this user administers', () => {

    renderWithIntl(<NotebookListPanel />)

    fireEvent.click(screen.getByLabelText('Open Personal actions'))
    expect(screen.getByRole('menuitem', { name: 'Delete notebook' })).toBeEnabled()
    fireEvent.click(screen.getByLabelText('Open Personal actions'))

    fireEvent.click(screen.getByLabelText('Open Shared actions'))
    expect(screen.getByRole('menuitem', { name: 'Delete notebook' })).toBeDisabled()
    expect(screen.getByText('Only an admin of this shared notebook can delete it.')).toBeInTheDocument()
  })
})
