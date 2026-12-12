import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import TasksPage from '../page'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import messages from '@/messages/en.json'
import type { Task } from '@silentsuite/core'
import type { TaskList } from '@/app/stores/use-task-list-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { formatDate } from '@/app/lib/date'

// Mobile reachability smoke test for the Tasks page (epic #295). jsdom does not
// evaluate CSS media queries, so these assert that the primary create action and
// the collection switcher render with their accessible labels and carry the
// expected responsive / touch-target classes, complementing manual width QA.
// Accessible names that are backed by next-intl messages are resolved from the
// message catalog so the tests do not couple to English copy.

const manageTaskLists = messages.Collections.manageTaskLists
const build = vi.hoisted(() => ({ android: false }))
vi.mock('@/app/lib/android-bundle', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/android-bundle')>(),
  get isAndroidBundle() { return build.android },
}))

const storeMock = vi.hoisted(() => ({
  taskState: {
    tasks: [] as Task[],
    createTask: vi.fn(),
    updateTask: vi.fn(),
    deleteTask: vi.fn(),
    toggleComplete: vi.fn(),
  },
  taskListState: {
    lists: [] as TaskList[],
    activeListId: null as string | null,
  },
  syncState: {
    isOnline: true,
  },
  authState: {
    canWrite: vi.fn(() => true),
  },
}))

vi.mock('@/app/stores/use-task-store', () => ({
  useTaskStore: (selector: (state: typeof storeMock.taskState) => unknown) => selector(storeMock.taskState),
}))

vi.mock('@/app/stores/use-task-list-store', () => ({
  useTaskListStore: (selector: (state: typeof storeMock.taskListState) => unknown) => selector(storeMock.taskListState),
}))

vi.mock('@/app/stores/use-sync-store', () => ({
  useSyncStore: (selector: (state: typeof storeMock.syncState) => unknown) => selector(storeMock.syncState),
}))

vi.mock('@/app/stores/use-auth-store', () => ({
  useAuthStore: (selector: (state: typeof storeMock.authState) => unknown) => selector(storeMock.authState),
}))

const preferencesSync = vi.hoisted(() => ({ pushNow: vi.fn(async () => true) }))
vi.mock('@/app/stores/use-preferences-sync-store', () => ({
  usePreferencesSyncStore: { getState: () => preferencesSync },
}))

vi.mock('@/app/components/PullToRefresh', () => ({
  PullToRefresh: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))

vi.mock('@/app/components/MobileCollectionSheet', () => ({
  MobileCollectionSheet: ({ open }: { open: boolean }) => (open ? <div data-testid="collection-sheet" /> : null),
}))

// A new task needs a list the account may write to; a missing access level means read-only.
function writableList() {
  storeMock.taskListState.lists = [{ id: 'work', name: 'Work', color: '#3b82f6', visible: true, accessLevel: 2 }]
  storeMock.taskListState.activeListId = 'all'
}

describe('TasksPage mobile reachability', () => {
  beforeEach(() => {
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    storeMock.taskState.tasks = []
    writableList()
    storeMock.authState.canWrite.mockReturnValue(true)
  })

  it('derives its skeleton from the tasks domain and skips it for cached tasks (#747)', () => {
    const hasSkeleton = () => document.querySelector('.skeleton-shimmer') !== null
    const view = renderWithIntl(<TasksPage />)
    expect(hasSkeleton()).toBe(true)

    storeMock.taskState.tasks = [{ id: 'cached', uid: 'cached', title: 'Cached task', listId: 'default' } as Task]
    view.rerender(<TasksPage />)
    expect(hasSkeleton()).toBe(false)

    storeMock.taskState.tasks = []
    act(() => useEtebaseStore.setState((state) => ({ domainLoadState: { ...state.domainLoadState, tasks: 'loaded' } })))
    view.rerender(<TasksPage />)
    expect(hasSkeleton()).toBe(false)
  })

  // WEB-01: zero tasks after a failed or unfinished load is not the first-run empty state.
  it('shows a load-failed state, not "No tasks yet", when the tasks domain did not load', () => {
    act(() => useEtebaseStore.setState((state) => ({ isInitialized: true, domainLoadState: { ...state.domainLoadState, tasks: 'failed' } })))
    const view = renderWithIntl(<TasksPage />)
    expect(screen.getByText(messages.Collections.tasksLoadFailedTitle)).toBeInTheDocument()
    expect(screen.getByText(messages.Collections.tasksLoadFailedDescription)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: messages.Collections.tasksLoadFailedRetry })).toBeInTheDocument()
    expect(screen.queryByText('No tasks yet')).not.toBeInTheDocument()

    // Offline: say why, and offer no retry that cannot work.
    storeMock.syncState.isOnline = false
    onTestFinished(() => { storeMock.syncState.isOnline = true })
    view.rerender(<TasksPage />)
    expect(screen.getByText(messages.Collections.tasksLoadFailedOffline)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: messages.Collections.tasksLoadFailedRetry })).not.toBeInTheDocument()
    expect(screen.queryByText('No tasks yet')).not.toBeInTheDocument()

    // A failed init that left the domain unknown is not "loaded" either.
    act(() => useEtebaseStore.setState((state) => ({ domainLoadState: { ...state.domainLoadState, tasks: 'unknown' } })))
    view.rerender(<TasksPage />)
    expect(screen.getByText(messages.Collections.tasksLoadFailedTitle)).toBeInTheDocument()

    // Cached tasks still show even when the load failed.
    storeMock.taskState.tasks = [{ id: 'cached', uid: 'cached', title: 'Cached task', listId: 'work' } as Task]
    view.rerender(<TasksPage />)
    expect(screen.getByText('Cached task')).toBeInTheDocument()
    expect(screen.queryByText(messages.Collections.tasksLoadFailedTitle)).not.toBeInTheDocument()
  })

  it('keeps "No tasks yet" for a loaded, truly empty tasks domain', () => {
    act(() => useEtebaseStore.setState((state) => ({ isInitialized: true, domainLoadState: { ...state.domainLoadState, tasks: 'loaded' } })))
    renderWithIntl(<TasksPage />)
    expect(screen.getByText('No tasks yet')).toBeInTheDocument()
    expect(screen.queryByText(messages.Collections.tasksLoadFailedTitle)).not.toBeInTheDocument()
  })

  it('exposes the primary create action on all widths', () => {
    renderWithIntl(<TasksPage />)
    const createButton = screen.getByRole('button', { name: 'New task' })
    expect(createButton).toBeInTheDocument()
    // Not hidden behind a desktop-only breakpoint.
    expect(createButton.className).not.toMatch(/(^|\s)hidden(\s|$)/)
    expect(createButton.className).not.toContain('md:flex')
  })

  it('exposes an inline quick-add on mobile', () => {
    renderWithIntl(<TasksPage />)
    expect(screen.getByPlaceholderText('Add a task...')).toBeInTheDocument()
  })

  // WEB-14: on reload only the local "My Tasks" placeholder (no access level) is known, which
  // fails closed. Until the real lists load the quick add says "Loading…", not "Read-only mode".
  it('shows a neutral loading placeholder, not "Read-only mode", until the task lists load', () => {
    storeMock.taskListState.lists = [{ id: 'default', name: 'My Tasks', color: '#3b82f6', visible: true }]
    const view = renderWithIntl(<TasksPage />)
    const input = screen.getByRole('textbox', { name: 'Add a task' })
    expect(input).toHaveAttribute('placeholder', 'Loading…')
    expect(input).toBeDisabled()
    expect(input).not.toHaveAttribute('title')
    expect(screen.getByRole('button', { name: 'New task' })).not.toHaveAttribute('title')
    expect(screen.queryByPlaceholderText('Read-only mode')).not.toBeInTheDocument()

    // Real writable lists arrive: normal quick add.
    writableList()
    view.rerender(<TasksPage />)
    expect(input).toHaveAttribute('placeholder', 'Add a task...')
    expect(input).toBeEnabled()

    // A real read-only list still says so.
    storeMock.taskListState.lists = [{ id: 'shared', name: 'Shared', color: '#3b82f6', visible: true, accessLevel: 0 }]
    view.rerender(<TasksPage />)
    expect(input).toHaveAttribute('placeholder', 'Read-only mode')
    expect(input).toHaveAttribute('title', 'This task list is read-only')

    // Initialization ended without real lists: the placeholder still fails closed as read-only.
    storeMock.taskListState.lists = [{ id: 'default', name: 'My Tasks', color: '#3b82f6', visible: true }]
    act(() => useEtebaseStore.setState({ isInitialized: true }))
    view.rerender(<TasksPage />)
    expect(input).toHaveAttribute('placeholder', 'Read-only mode')
    expect(input).toBeDisabled()
  })

  it('exposes a mobile collection switcher with a 44px touch target', () => {
    renderWithIntl(<TasksPage />)
    const folderButton = screen.getByRole('button', { name: manageTaskLists })
    expect(folderButton).toBeInTheDocument()
    // Mobile-only control that meets the minimum touch target.
    expect(folderButton.className).toContain('md:hidden')
    expect(folderButton.className).toContain('touch-target')
  })
})

// C3b-R12/R13 (PLAN U6, U7, U8). The store boundary is the existing mock; each create is a
// controlled deferred promise. The store contract itself (TaskSaveError.unconfirmed) is proven
// in use-task-store.test.ts and the node SDK integration test.
describe('C3b task drafts survive an unsaved or unconfirmed create', () => {
  let TaskSaveError: typeof import('@/app/stores/use-task-store').TaskSaveError
  const unconfirmedMessage = /(couldn't|could not) confirm/i
  const definiteMessage = /Task not saved/i

  beforeAll(async () => {
    ;({ TaskSaveError } = await vi.importActual<typeof import('@/app/stores/use-task-store')>('@/app/stores/use-task-store'))
  })

  beforeEach(() => {
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    storeMock.taskState.tasks = []
    writableList()
    storeMock.authState.canWrite.mockReturnValue(true)
    storeMock.taskState.createTask.mockReset()
  })

  /**
   * The next createTask stays pending until the test settles it. Teardown resolves it, never
   * rejects it, so a handler that does not await it can never surface an unhandled rejection.
   */
  function deferCreate() {
    let resolve!: (task: Task) => void
    let reject!: (reason: unknown) => void
    const pending = new Promise<Task>((resolvePending, rejectPending) => { resolve = resolvePending; reject = rejectPending })
    storeMock.taskState.createTask.mockImplementationOnce(() => pending)
    onTestFinished(() => resolve({ id: 'settled-at-test-end', title: 'settled' } as Task))
    return { resolve, reject }
  }

  const dialog = () => screen.queryByRole('dialog', { name: 'New Task' })
  const backdrop = () => document.querySelector('div[aria-hidden="true"][class*="bg-black/40"]')

  async function openDraft() {
    renderWithIntl(<TasksPage />)
    fireEvent.click(screen.getByRole('button', { name: 'New task' }))
    fireEvent.change(screen.getByPlaceholderText('Task title'), { target: { value: 'Draft title' } })
    fireEvent.change(screen.getByPlaceholderText('Add notes...'), { target: { value: 'Draft notes' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(storeMock.taskState.createTask).toHaveBeenCalledTimes(1))
    expect(storeMock.taskState.createTask).toHaveBeenCalledWith(expect.objectContaining({ title: 'Draft title', description: 'Draft notes' }))
  }

  it.each([
    ['unconfirmed', true, unconfirmedMessage, definiteMessage],
    ['known unsaved', false, definiteMessage, unconfirmedMessage],
  ] as const)('C3b-R12 dialog: a pending create keeps the draft open and guarded, and an %s outcome keeps every field', async (_label, unconfirmed, shown, notShown) => {
    const create = deferCreate()
    await openDraft()

    // Pending: the draft stays mounted, Create cannot dispatch again, and nothing can discard it.
    expect(dialog()).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(backdrop()!)
    expect(dialog()).not.toBeNull()
    expect(storeMock.taskState.createTask).toHaveBeenCalledTimes(1)

    await act(async () => { create.reject(new TaskSaveError(unconfirmed)) })

    const message = await screen.findByText(shown)
    if (unconfirmed) expect(message.textContent).toMatch(/(appears|already)/i)
    expect(screen.queryByText(notShown)).toBeNull()
    expect(dialog()).not.toBeNull()
    expect(screen.getByPlaceholderText('Task title')).toHaveValue('Draft title')
    expect(screen.getByPlaceholderText('Add notes...')).toHaveValue('Draft notes')
    expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled()
  })

  it('C3b-R12 dialog control: an acknowledged create closes the dialog without an outcome message', async () => {
    const create = deferCreate()
    await openDraft()

    await act(async () => { create.resolve({ id: 'remote-task-1', title: 'Draft title' } as Task) })

    await waitFor(() => expect(dialog()).toBeNull())
    expect(screen.queryByText(unconfirmedMessage)).toBeNull()
    expect(screen.queryByText(definiteMessage)).toBeNull()
  })

  /** Every native control in the open dialog: its header actions and all draft fields, nested editors included. */
  const draftControls = () => Array.from(dialog()!.querySelectorAll<HTMLElement>('input, textarea, select, button'))
  const describeControl = (control: HTMLElement) =>
    `${control.tagName.toLowerCase()} ${control.getAttribute('aria-label') ?? control.getAttribute('placeholder') ?? control.textContent?.trim() ?? ''}`

  it('C3b-R12 dialog: while a create is pending no draft control accepts input, so the acknowledged create closes on exactly the submitted draft', async () => {
    const create = deferCreate()
    await openDraft()

    // Pending: native disabled semantics refuse every edit, so no newer input can exist to be discarded.
    const controls = draftControls()
    expect(controls.length).toBeGreaterThan(4)
    for (const control of controls) expect(control, describeControl(control)).toBeDisabled()
    expect(screen.getByPlaceholderText('Task title')).toHaveValue('Draft title')
    expect(screen.getByPlaceholderText('Add notes...')).toHaveValue('Draft notes')

    await act(async () => { create.resolve({ id: 'remote-task-1', title: 'Draft title' } as Task) })

    await waitFor(() => expect(dialog()).toBeNull())
    expect(storeMock.taskState.createTask).toHaveBeenCalledTimes(1)
  })

  it('C3b-R12 dialog: a rejected create makes the submitted draft editable again', async () => {
    const create = deferCreate()
    renderWithIntl(<TasksPage />)
    fireEvent.click(screen.getByRole('button', { name: 'New task' }))
    fireEvent.change(screen.getByPlaceholderText('Task title'), { target: { value: 'Draft title' } })
    fireEvent.change(screen.getByPlaceholderText('Add notes...'), { target: { value: 'Draft notes' } })
    // Which controls accept input before submitting; the same ones must accept it again after a rejection.
    const editableBefore = draftControls().map((control) => !control.matches(':disabled'))
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(storeMock.taskState.createTask).toHaveBeenCalledTimes(1))

    for (const control of draftControls()) expect(control, describeControl(control)).toBeDisabled()

    await act(async () => { create.reject(new TaskSaveError(true)) })
    await screen.findByText(unconfirmedMessage)

    const controls = draftControls()
    expect(controls).toHaveLength(editableBefore.length)
    controls.forEach((control, index) => {
      if (editableBefore[index]) expect(control, describeControl(control)).toBeEnabled()
      else expect(control, describeControl(control)).toBeDisabled()
    })
    expect(screen.getByPlaceholderText('Task title')).toHaveValue('Draft title')
    expect(screen.getByPlaceholderText('Add notes...')).toHaveValue('Draft notes')
    fireEvent.change(screen.getByPlaceholderText('Task title'), { target: { value: 'Draft title, revised' } })
    expect(screen.getByPlaceholderText('Task title')).toHaveValue('Draft title, revised')
  })

  /** Disabled by its own attribute or by a disabled fieldset around it, as a browser treats it. */
  const isDisabledControl = (element: Element) => element.matches(':disabled') || element.closest('fieldset[disabled]') !== null

  /** A real cancelable keydown delivered to the focused element, as a browser starts a Tab move. */
  function pressTab(shiftKey: boolean) {
    const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true })
    ;(document.activeElement ?? document.body).dispatchEvent(event)
    return event
  }

  /** Opens a draft, lets the dialog's own autofocus settle, then presses a focused Create. */
  async function pendingCreateFromFocusedCreate() {
    const create = deferCreate()
    renderWithIntl(<TasksPage />)
    fireEvent.click(screen.getByRole('button', { name: 'New task' }))
    fireEvent.change(screen.getByPlaceholderText('Task title'), { target: { value: 'Draft title' } })
    fireEvent.change(screen.getByPlaceholderText('Add notes...'), { target: { value: 'Draft notes' } })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)) })
    const createButton = screen.getByRole('button', { name: 'Create' })
    createButton.focus()
    expect(createButton).toHaveFocus()
    fireEvent.click(createButton)
    await waitFor(() => expect(storeMock.taskState.createTask).toHaveBeenCalledTimes(1))
    return create
  }

  it('C3b-R12 dialog focus: a pending create keeps focus on a focusable element inside the dialog, and Tab and Shift+Tab cannot leave it', async () => {
    const create = await pendingCreateFromFocusedCreate()

    const focused = document.activeElement!
    expect(dialog()!.contains(focused), `focus is on ${focused.tagName}`).toBe(true)
    expect(isDisabledControl(focused), `focus is on a disabled ${focused.tagName}`).toBe(false)
    for (const shiftKey of [false, true]) {
      // Every draft control is disabled, so only the dialog can stop native traversal leaving it.
      const event = pressTab(shiftKey)
      expect(event.defaultPrevented, shiftKey ? 'Shift+Tab' : 'Tab').toBe(true)
      expect(document.activeElement).toBe(focused)
    }

    await act(async () => { create.resolve({ id: 'remote-task-1', title: 'Draft title' } as Task) })
    await waitFor(() => expect(dialog()).toBeNull())
  })

  it('C3b-R12 dialog focus: after a rejected create, focus is on an editable draft field inside the dialog', async () => {
    const create = await pendingCreateFromFocusedCreate()

    await act(async () => { create.reject(new TaskSaveError(true)) })
    await screen.findByText(unconfirmedMessage)

    const focused = document.activeElement!
    expect(dialog()!.contains(focused), `focus is on ${focused.tagName}`).toBe(true)
    expect(isDisabledControl(focused), `focus is on a disabled ${focused.tagName}`).toBe(false)
    expect(['INPUT', 'TEXTAREA'], `focus is on ${focused.tagName}`).toContain(focused.tagName)
  })

  async function submitQuickAdd(title: string) {
    renderWithIntl(<TasksPage />)
    const input = screen.getByPlaceholderText('Add a task...')
    fireEvent.change(input, { target: { value: title } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(storeMock.taskState.createTask).toHaveBeenCalledTimes(1))
    return input
  }

  it.each([
    ['unconfirmed', true, unconfirmedMessage, definiteMessage],
    ['known unsaved', false, definiteMessage, unconfirmedMessage],
  ] as const)('C3b-R13 quick add: a pending create keeps the submitted title read-only, and an %s outcome leaves it editable', async (_label, unconfirmed, shown, notShown) => {
    const create = deferCreate()
    const input = await submitQuickAdd('First')

    // Pending: the submitted title stays, the field cannot be edited, and Add (with it Enter) cannot submit again.
    expect(input).toHaveValue('First')
    expect(input).toHaveAttribute('readonly')
    const add = screen.getByRole('button', { name: 'Add' })
    expect(add).toBeDisabled()
    fireEvent.click(add)
    expect(storeMock.taskState.createTask).toHaveBeenCalledTimes(1)

    await act(async () => { create.reject(new TaskSaveError(unconfirmed)) })

    const message = await screen.findByText(shown)
    if (unconfirmed) expect(message.textContent).toMatch(/(appears|already)/i)
    expect(screen.queryByText(notShown)).toBeNull()
    expect(input).toHaveValue('First')
    expect(input).not.toHaveAttribute('readonly')
    expect(screen.getByRole('button', { name: 'Add' })).toBeEnabled()
  })

  it('C3b-R13 quick add: an acknowledged create clears the title only once it resolves', async () => {
    const create = deferCreate()
    const input = await submitQuickAdd('First')

    expect(input).toHaveValue('First')

    await act(async () => { create.resolve({ id: 'remote-task-1', title: 'First' } as Task) })

    await waitFor(() => expect(input).toHaveValue(''))
    expect(input).not.toHaveAttribute('readonly')
    expect(screen.queryByText(unconfirmedMessage)).toBeNull()
    expect(screen.queryByText(definiteMessage)).toBeNull()
  })

  it('C3b-R13 quick add control: an acknowledged create sends the title and leaves the field empty', async () => {
    storeMock.taskState.createTask.mockResolvedValueOnce({ id: 'remote-task-1', title: 'Quick' } as Task)
    const input = await submitQuickAdd('Quick')

    expect(storeMock.taskState.createTask).toHaveBeenCalledWith(expect.objectContaining({ title: 'Quick' }))
    await waitFor(() => expect(input).toHaveValue(''))
    expect(screen.queryByText(unconfirmedMessage)).toBeNull()
    expect(screen.queryByText(definiteMessage)).toBeNull()
  })
})

// Quick add takes an optional due date from a Due menu (Today, Tomorrow, Choose date) in the
// same submission as the title. Enter with no date still saves the title alone.
describe('TasksPage quick add due date', () => {
  let TaskSaveError: typeof import('@/app/stores/use-task-store').TaskSaveError

  beforeAll(async () => {
    ;({ TaskSaveError } = await vi.importActual<typeof import('@/app/stores/use-task-store')>('@/app/stores/use-task-store'))
  })

  beforeEach(() => {
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    usePreferencesStore.setState({ dateFormat: 'YYYY-MM-DD' })
    storeMock.taskState.tasks = []
    writableList()
    storeMock.authState.canWrite.mockReturnValue(true)
    storeMock.taskState.createTask.mockReset()
    // Late evening: Today and Tomorrow must be local calendar days, not UTC ones.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 11, 5, 23, 30))
    onTestFinished(() => { vi.useRealTimers() })
  })

  const titleInput = () => screen.getByRole('textbox', { name: 'Add a task' })
  const dueButton = (name: string | RegExp = 'Due') => screen.getByRole('button', { name })
  const dueLabel = (date: Date) => `Due ${formatDate(date, 'system', { weekday: 'short', month: 'short', day: 'numeric' })}`

  function pickDue(item: 'Today' | 'Tomorrow' | 'Choose date…') {
    fireEvent.click(dueButton())
    fireEvent.click(within(screen.getByRole('menu', { name: 'Due date' })).getByRole('menuitem', { name: item }))
  }

  it('saves a title alone with Enter and sends no due date', async () => {
    storeMock.taskState.createTask.mockResolvedValueOnce({ id: 't1', title: 'Renew passport' } as Task)
    renderWithIntl(<TasksPage />)
    fireEvent.change(titleInput(), { target: { value: 'Renew passport' } })
    fireEvent.submit(titleInput())
    await waitFor(() => expect(storeMock.taskState.createTask).toHaveBeenCalledTimes(1))
    expect(storeMock.taskState.createTask.mock.calls[0]![0]).not.toHaveProperty('due_date')
  })

  it.each([
    ['Today', new Date(2026, 11, 5)],
    ['Tomorrow', new Date(2026, 11, 6)],
  ] as const)('%s shows the local day on the button and saves it with the title, then clears both', async (item, expected) => {
    storeMock.taskState.createTask.mockResolvedValueOnce({ id: 't1', title: 'Renew passport' } as Task)
    renderWithIntl(<TasksPage />)
    fireEvent.change(titleInput(), { target: { value: 'Renew passport' } })
    pickDue(item)

    expect(screen.queryByRole('menu')).toBeNull()
    expect(dueButton(dueLabel(expected))).toBeInTheDocument()

    fireEvent.submit(titleInput())
    await waitFor(() => expect(storeMock.taskState.createTask).toHaveBeenCalledTimes(1))
    expect(storeMock.taskState.createTask).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Renew passport',
      due_date: expected,
      due_ical: { kind: 'date', value: item === 'Today' ? '20261205' : '20261206' },
    }))
    await waitFor(() => expect(titleInput()).toHaveValue(''))
    expect(dueButton()).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove due date' })).toBeNull()
  })

  it('keeps the title and the chosen date when the save fails', async () => {
    storeMock.taskState.createTask.mockRejectedValueOnce(new TaskSaveError(false))
    renderWithIntl(<TasksPage />)
    fireEvent.change(titleInput(), { target: { value: 'Renew passport' } })
    pickDue('Tomorrow')
    fireEvent.submit(titleInput())

    await screen.findByText(/Task not saved/i)
    expect(titleInput()).toHaveValue('Renew passport')
    expect(dueButton(dueLabel(new Date(2026, 11, 6)))).toBeEnabled()
  })

  it('Choose date shows the typed date field; Enter there saves the title with that date', async () => {
    storeMock.taskState.createTask.mockResolvedValueOnce({ id: 't1', title: 'Renew passport' } as Task)
    renderWithIntl(<TasksPage />)
    fireEvent.change(titleInput(), { target: { value: 'Renew passport' } })
    pickDue('Choose date…')

    const field = screen.getByRole('textbox', { name: 'Due date' })
    fireEvent.change(field, { target: { value: '2026-12-24' } })
    fireEvent.submit(field)

    await waitFor(() => expect(storeMock.taskState.createTask).toHaveBeenCalledTimes(1))
    expect(storeMock.taskState.createTask).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Renew passport',
      due_date: new Date(2026, 11, 24),
      due_ical: { kind: 'date', value: '20261224' },
    }))
    await waitFor(() => expect(titleInput()).toHaveValue(''))
    expect(screen.queryByRole('textbox', { name: 'Due date' })).toBeNull()
    expect(dueButton()).toBeInTheDocument()
  })

  it('an invalid typed date blocks the save until it is fixed or removed', async () => {
    storeMock.taskState.createTask.mockResolvedValueOnce({ id: 't1', title: 'Renew passport' } as Task)
    renderWithIntl(<TasksPage />)
    fireEvent.change(titleInput(), { target: { value: 'Renew passport' } })
    pickDue('Choose date…')
    fireEvent.change(screen.getByRole('textbox', { name: 'Due date' }), { target: { value: '24 Dec' } })

    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled()
    fireEvent.submit(titleInput())
    expect(storeMock.taskState.createTask).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Remove due date' }))
    expect(screen.queryByRole('textbox', { name: 'Due date' })).toBeNull()
    fireEvent.submit(titleInput())
    await waitFor(() => expect(storeMock.taskState.createTask).toHaveBeenCalledTimes(1))
    expect(storeMock.taskState.createTask.mock.calls[0]![0]).not.toHaveProperty('due_date')
  })

  it('Remove due date clears a picked day before saving', () => {
    renderWithIntl(<TasksPage />)
    pickDue('Today')
    fireEvent.click(screen.getByRole('button', { name: 'Remove due date' }))
    expect(dueButton()).toBeInTheDocument()
  })

  it('the Due menu closes on Escape and returns focus to the Due button', () => {
    renderWithIntl(<TasksPage />)
    fireEvent.click(dueButton())
    const menu = screen.getByRole('menu', { name: 'Due date' })
    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(dueButton())
  })

  it('the Due menu closes when focus tabs out of it, and stays open while focus moves within it', () => {
    renderWithIntl(<TasksPage />)
    fireEvent.click(dueButton())
    const menu = screen.getByRole('menu', { name: 'Due date' })
    const [today, tomorrow] = within(menu).getAllByRole('menuitem')
    fireEvent.blur(today!, { relatedTarget: tomorrow })
    expect(screen.getByRole('menu')).toBeInTheDocument()
    fireEvent.blur(tomorrow!, { relatedTarget: screen.getByRole('button', { name: 'Add' }) })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('Shift+Tab back through the Due button to the title closes the menu', () => {
    renderWithIntl(<TasksPage />)
    fireEvent.click(dueButton())
    const [today] = within(screen.getByRole('menu', { name: 'Due date' })).getAllByRole('menuitem')
    fireEvent.blur(today!, { relatedTarget: dueButton() })
    expect(screen.getByRole('menu')).toBeInTheDocument()
    fireEvent.blur(dueButton(), { relatedTarget: titleInput() })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('a blur with no new focus target (a click in Safari) leaves the menu open so the click lands', () => {
    storeMock.taskState.createTask.mockResolvedValueOnce({ id: 't1', title: 'Renew passport' } as Task)
    renderWithIntl(<TasksPage />)
    fireEvent.click(dueButton())
    const [today, tomorrow] = within(screen.getByRole('menu', { name: 'Due date' })).getAllByRole('menuitem')
    fireEvent.blur(today!, { relatedTarget: null })
    fireEvent.click(tomorrow!)
    expect(dueButton(dueLabel(new Date(2026, 11, 6)))).toBeInTheDocument()
  })

  it('the Due button is disabled when quick add is read-only', () => {
    storeMock.authState.canWrite.mockReturnValue(false)
    renderWithIntl(<TasksPage />)
    expect(dueButton()).toBeDisabled()
  })
})

// Class checks record the intended mobile hit area. Measured geometry is the later browser fixture.

function taskFixture(overrides: Partial<Task> & { id: string; title: string }): Task {
  return {
    uid: overrides.id,
    description: '',
    start_date: null,
    due_date: null,
    priority: 'medium',
    completed: false,
    status: 'needs-action',
    percent_complete: 0,
    location: '',
    url: '',
    categories: [],
    listId: 'work',
    created_at: new Date(2026, 5, 1),
    updated_at: new Date(2026, 5, 1),
    ...overrides,
  } as Task
}

function visibleLists() {
  storeMock.taskListState.lists = [
    { id: 'work', name: 'Work', color: '#3b82f6', visible: true, accessLevel: 2 },
    { id: 'secret', name: 'Secret', color: '#ef4444', visible: false, accessLevel: 2 },
  ]
  storeMock.taskListState.activeListId = 'work'
}

function expectMobileHeight(element: HTMLElement) {
  expect(element.className).toContain('max-md:min-h-[44px]')
  expect(element.className).not.toMatch(/(^|\s)min-h-\[44px\](\s|$)/)
}

function expectMobileSquare(element: HTMLElement) {
  expectMobileHeight(element)
  expect(element.className).toContain('max-md:min-w-[44px]')
}

describe('TasksPage search and mobile editor', () => {
  beforeEach(() => {
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    storeMock.taskState.tasks = []
    storeMock.taskListState.lists = []
    storeMock.taskListState.activeListId = null
    storeMock.authState.canWrite.mockReturnValue(true)
    storeMock.taskState.createTask.mockReset()
    storeMock.taskState.updateTask.mockReset()
    storeMock.taskState.toggleComplete.mockReset()
  })

  it('searches visible tasks by title, description, location, and label, and hides a non-match', () => {
    visibleLists()
    storeMock.taskState.tasks = [
      taskFixture({ id: 'title', title: 'Alpha task' }),
      taskFixture({ id: 'notes', title: 'Bring paper', description: 'meeting notes' }),
      taskFixture({ id: 'place', title: 'Errand', location: 'Office lobby' }),
      taskFixture({ id: 'label', title: 'Review', categories: ['Standup'] }),
      taskFixture({ id: 'hidden', title: 'Secret standup', listId: 'secret' }),
    ]
    renderWithIntl(<TasksPage />)

    const search = screen.getByLabelText('Search tasks')
    expect(search.className).not.toMatch(/(^|\s)hidden(\s|$)/)
    expect(search.className).not.toContain('md:hidden')
    expect(screen.getByLabelText('Add a task').compareDocumentPosition(search) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    fireEvent.change(search, { target: { value: 'ALPHA' } })
    expect(screen.getByText('Alpha task')).toBeInTheDocument()
    expect(screen.queryByText('Bring paper')).not.toBeInTheDocument()

    fireEvent.change(search, { target: { value: 'notes' } })
    expect(screen.getByText('Bring paper')).toBeInTheDocument()
    expect(screen.queryByText('Alpha task')).not.toBeInTheDocument()

    fireEvent.change(search, { target: { value: 'office' } })
    expect(screen.getByText('Errand')).toBeInTheDocument()

    fireEvent.change(search, { target: { value: 'standup' } })
    expect(screen.getByText('Review')).toBeInTheDocument()
    expect(screen.queryByText('Secret standup')).not.toBeInTheDocument()

    fireEvent.change(search, { target: { value: 'zzzz' } })
    expect(screen.getByText('No tasks match your search')).toBeInTheDocument()
    expect(screen.queryByText('Review')).not.toBeInTheDocument()

    fireEvent.change(search, { target: { value: '' } })
    expect(screen.queryByText('No tasks match your search')).not.toBeInTheDocument()
    expect(screen.getByText('Alpha task')).toBeInTheDocument()
    expect(screen.queryByText('Secret standup')).not.toBeInTheDocument()
  })

  it('hides search while tasks are loading or the store is empty', () => {
    renderWithIntl(<TasksPage />)
    expect(screen.queryByLabelText('Search tasks')).not.toBeInTheDocument()

    act(() => useEtebaseStore.setState((state) => ({ domainLoadState: { ...state.domainLoadState, tasks: 'loaded' } })))
    expect(screen.queryByLabelText('Search tasks')).not.toBeInTheDocument()
  })

  it('keeps search available when writing is disabled, and does not offer the mobile editor', () => {
    visibleLists()
    storeMock.authState.canWrite.mockReturnValue(false)
    storeMock.taskState.tasks = [taskFixture({ id: 'alpha', title: 'Alpha task', description: 'Visible note' })]
    renderWithIntl(<TasksPage />)

    fireEvent.change(screen.getByLabelText('Search tasks'), { target: { value: 'alpha' } })
    expect(screen.getByText('Alpha task')).toBeInTheDocument()
    const mobileEdit = screen.queryAllByRole('button', { name: 'Edit task' }).find((button) => button.className.includes('md:hidden'))
    expect(mobileEdit).toBeUndefined()

    fireEvent.click(screen.getByText('Alpha task'))
    expect(screen.getByPlaceholderText('Add a description...')).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: 'Edit Task' })).not.toBeInTheDocument()
  })

  it('opens the full editor from the Edit task button without a list selector or listId', () => {
    visibleLists()
    storeMock.taskState.tasks = [taskFixture({
      id: 'alpha',
      title: 'Alpha task',
      description: 'Visible note',
      start_date: new Date(2026, 5, 2),
      due_date: new Date(2026, 5, 3),
      status: 'needs-action',
      location: 'Office',
      url: 'https://example.invalid/task',
    })]
    renderWithIntl(<TasksPage />)

    // One Edit task button, shown at every width.
    const edit = screen.getByRole('button', { name: 'Edit task' })
    expect(edit.className.split(/\s+/)).not.toContain('hidden')
    expect(edit.className).not.toContain('md:hidden')

    fireEvent.click(edit)
    const dialog = screen.getByRole('dialog', { name: 'Edit Task' })
    expect(within(dialog).getByPlaceholderText('Task title')).toHaveValue('Alpha task')
    expect(within(dialog).getByLabelText('Start date')).toHaveValue('2026-06-02')
    expect(within(dialog).getByLabelText('Due date')).toHaveValue('2026-06-03')
    expect(within(dialog).getByLabelText('Task status')).toHaveValue('needs-action')
    expect(within(dialog).getByLabelText('Location')).toHaveValue('Office')
    expect(within(dialog).getByLabelText('URL')).toHaveValue('https://example.invalid/task')
    expect(within(dialog).queryByRole('button', { name: 'Work' })).not.toBeInTheDocument()

    fireEvent.change(within(dialog).getByPlaceholderText('Task title'), { target: { value: 'Alpha revised' } })
    fireEvent.change(within(dialog).getByLabelText('Task status'), { target: { value: 'in-process' } })
    fireEvent.change(within(dialog).getByLabelText('Location'), { target: { value: 'Home' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    expect(storeMock.taskState.updateTask).toHaveBeenCalledTimes(1)
    const patch = storeMock.taskState.updateTask.mock.calls[0]?.[1] as Record<string, unknown>
    expect(patch).not.toHaveProperty('listId')
    expect(patch).toEqual(expect.objectContaining({ title: 'Alpha revised', status: 'in-process', location: 'Home' }))
  })

  it('still sends listId from the create dialog', async () => {
    visibleLists()
    storeMock.taskState.createTask.mockResolvedValue({ id: 'created', title: 'Created' } as Task)
    renderWithIntl(<TasksPage />)

    fireEvent.click(screen.getByRole('button', { name: 'New task' }))
    const dialog = screen.getByRole('dialog', { name: 'New Task' })
    expect(within(dialog).getByRole('button', { name: 'Work' })).toBeInTheDocument()
    fireEvent.change(within(dialog).getByPlaceholderText('Task title'), { target: { value: 'Created' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(storeMock.taskState.createTask).toHaveBeenCalledTimes(1))
    expect(storeMock.taskState.createTask).toHaveBeenCalledWith(expect.objectContaining({ title: 'Created', listId: 'work' }))
  })

  it('opens the full editor from Edit task on desktop too, with the title reachable from the keyboard, and a row click still expands inline', () => {
    visibleLists()
    storeMock.taskState.tasks = [taskFixture({ id: 'alpha', title: 'Alpha task' })]
    renderWithIntl(<TasksPage />)

    // A row click keeps the inline panel.
    fireEvent.click(screen.getByText('Alpha task'))
    expect(screen.getByPlaceholderText('Add a description...')).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: 'Edit Task' })).not.toBeInTheDocument()

    const edits = screen.getAllByRole('button', { name: 'Edit task' })
    expect(edits).toHaveLength(1)
    // Revealed on keyboard focus, not only on hover.
    expect(edits[0]!.className).toContain('focus:opacity-100')
    fireEvent.click(edits[0]!)
    const dialog = screen.getByRole('dialog', { name: 'Edit Task' })
    fireEvent.change(within(dialog).getByPlaceholderText('Task title'), { target: { value: 'Alpha renamed' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(storeMock.taskState.updateTask).toHaveBeenCalledWith('alpha', expect.objectContaining({ title: 'Alpha renamed' }))
  })

  it('uses mobile-only 44px classes on the complete toggle and primary task actions', () => {
    visibleLists()
    storeMock.taskState.tasks = [taskFixture({ id: 'alpha', title: 'Alpha task' })]
    renderWithIntl(<TasksPage />)

    const toggle = screen.getByRole('button', { name: 'Mark complete' })
    expectMobileSquare(toggle)
    fireEvent.click(toggle)
    expect(storeMock.taskState.toggleComplete).toHaveBeenCalledTimes(1)
    expect(storeMock.taskState.toggleComplete).toHaveBeenCalledWith('alpha')

    expectMobileHeight(screen.getByRole('button', { name: 'New task' }))
    expectMobileHeight(screen.getByRole('button', { name: 'Add' }))

    fireEvent.click(screen.getByRole('button', { name: 'New task' }))
    const dialog = screen.getByRole('dialog', { name: 'New Task' })
    expectMobileHeight(within(dialog).getByRole('button', { name: 'Cancel' }))
    expectMobileHeight(within(dialog).getByRole('button', { name: 'Create' }))
  })
})

// #295: the mobile bottom nav sits outside `main`, which is its own stacking context, so a dialog
// rendered inside the page paints under the nav and the nav stays tappable while it is open.
// These check where each overlay is mounted; they do not measure painted geometry.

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

describe('TasksPage overlays mount above the bottom nav', () => {
  beforeEach(() => {
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    storeMock.taskState.tasks = []
    storeMock.taskListState.lists = []
    storeMock.taskListState.activeListId = null
    storeMock.authState.canWrite.mockReturnValue(true)
    storeMock.taskState.deleteTask.mockReset()
    storeMock.taskState.updateTask.mockReset()
  })

  it('portals the New Task dialog and its backdrop to <body>', () => {
    visibleLists()
    const { container } = renderWithIntl(<TasksPage />)

    fireEvent.click(screen.getByRole('button', { name: 'New task' }))
    const dialog = screen.getByRole('dialog', { name: 'New Task' })
    expect(within(dialog).getByPlaceholderText('Task title')).toBeInTheDocument()

    expectPortaledOverlay(dialog, container)
    const backdrop = document.querySelector<HTMLElement>('div[aria-hidden="true"][class*="bg-black/40"]')
    expect(backdrop, 'TaskDialog backdrop').not.toBeNull()
    expect(backdrop!.parentElement, 'backdrop is a direct child of <body>').toBe(document.body)
  })

  it('portals the full editor opened from the Edit task button', () => {
    visibleLists()
    storeMock.taskState.tasks = [taskFixture({ id: 'alpha', title: 'Alpha task' })]
    const { container } = renderWithIntl(<TasksPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Edit task' }))
    const dialog = screen.getByRole('dialog', { name: 'Edit Task' })
    expect(within(dialog).getByPlaceholderText('Task title')).toHaveValue('Alpha task')

    expectPortaledOverlay(dialog, container)
  })

  it('keeps a refused Android edit open and handles Back during and after the save', async () => {
    build.android = true
    onTestFinished(() => { build.android = false })
    window.history.pushState({ page: 'tasks' }, '', '/tasks/')
    visibleLists()
    storeMock.taskState.tasks = [taskFixture({ id: 'alpha', title: 'Alpha task' })]
    let refuse!: (result: false) => void
    storeMock.taskState.updateTask.mockReturnValue(new Promise<false>((resolve) => { refuse = resolve }))
    renderWithIntl(<TasksPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Edit task' }))
    const dialog = screen.getByRole('dialog', { name: 'Edit Task' })
    await waitFor(() => expect(window.history.state.silentsuiteAndroidOverlays).toHaveLength(1))
    fireEvent.change(within(dialog).getByPlaceholderText('Task title'), { target: { value: 'New title' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(storeMock.taskState.updateTask).toHaveBeenCalledWith('alpha', { title: 'New title' })

    const overlayState = window.history.state
    const go = vi.spyOn(window.history, 'go')
    const push = vi.spyOn(window.history, 'pushState')
    onTestFinished(() => { go.mockRestore(); push.mockRestore() })
    for (const press of [1, 2]) {
      window.history.back()
      await waitFor(() => {
        expect(go).toHaveBeenCalledTimes(press)
        expect(go).toHaveBeenLastCalledWith(1)
        expect(window.history.state).toEqual(overlayState)
      })
      expect(push).not.toHaveBeenCalled()
      expect(dialog).toBeVisible()
      expect(within(dialog).getByPlaceholderText('Task title')).toHaveValue('New title')
      expect(window.location.pathname).toBe('/tasks/')
    }

    await act(async () => { refuse(false) })
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Failed to save task. Please try again.')
    expect(within(dialog).getByPlaceholderText('Task title')).toHaveValue('New title')
    window.history.back()
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit Task' })).toBeNull())
    expect(window.location.pathname).toBe('/tasks/')
  })

  it('portals the task delete confirmation at its call site; cancel keeps the task and confirm still deletes', () => {
    visibleLists()
    storeMock.taskState.tasks = [taskFixture({ id: 'alpha', title: 'Alpha task' })]
    const { container } = renderWithIntl(<TasksPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Delete task' }))
    const confirm = screen.getByRole('dialog', { name: 'Delete task?' })
    expectPortaledOverlay(confirm, container)

    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog', { name: 'Delete task?' })).not.toBeInTheDocument()
    expect(storeMock.taskState.deleteTask).not.toHaveBeenCalled()
    expect(screen.getByText('Alpha task')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Delete task' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete task?' })).getByRole('button', { name: 'Delete task' }))
    expect(storeMock.taskState.deleteTask).toHaveBeenCalledTimes(1)
    expect(storeMock.taskState.deleteTask).toHaveBeenCalledWith('alpha')
    expect(screen.queryByRole('dialog', { name: 'Delete task?' })).not.toBeInTheDocument()
  })

  it('leaves the shared ConfirmDialog itself unportaled (only call sites move)', async () => {
    const { ConfirmDialog } = await import('@/app/components/confirm-dialog')
    const { container } = renderWithIntl(
      <ConfirmDialog title="Shared confirm" message="Stays where it is rendered." onConfirm={() => {}} onCancel={() => {}} />,
    )
    expect(container.contains(screen.getByRole('dialog', { name: 'Shared confirm' }))).toBe(true)
  })
})

// #295: on narrow phones the quick-add input kept its intrinsic minimum width and pushed Add past the
// page edge, and the 44px row actions left too little room for the task row.

describe('TasksPage mobile row and quick-add containment', () => {
  beforeEach(() => {
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    storeMock.taskState.tasks = []
    storeMock.authState.canWrite.mockReturnValue(true)
  })

  it('lets the quick-add input shrink below md without changing desktop', () => {
    renderWithIntl(<TasksPage />)
    const input = screen.getByLabelText('Add a task')
    expect(input.className).toContain('flex-1')
    expect(input.className).toContain('max-md:min-w-0')
    expect(input.className).not.toMatch(/(^|\s)min-w-0(\s|$)/)
  })

  it('tightens the task row and badge group below md and keeps the desktop spacing', () => {
    visibleLists()
    storeMock.taskState.tasks = [taskFixture({ id: 'alpha', title: 'Alpha task', due_date: new Date(2026, 5, 3), priority: 'urgent' })]
    renderWithIntl(<TasksPage />)

    const row = screen.getByRole('button', { name: 'Mark complete' }).parentElement!
    expect(row.className).toContain('gap-3')
    expect(row.className).toContain('max-md:gap-1.5')

    const badgeGroup = screen.getByRole('button', { name: 'Delete task' }).parentElement!
    expect(within(badgeGroup).getByText('Urgent')).toBeInTheDocument()
    expect(badgeGroup.className).toContain('gap-2')
    expect(badgeGroup.className).toContain('shrink-0')
    expect(badgeGroup.className).toContain('max-md:gap-1.5')
    expect(badgeGroup.className).toContain('max-md:min-w-0')
  })
})

// WEB-08: a completed task with a past due date showed a red "26d overdue". A completed task is never
// overdue, so its due date shows as a plain date in neutral text; an open task keeps the warning.

describe('TasksPage due date on completed tasks', () => {
  beforeEach(() => {
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    storeMock.taskState.tasks = []
    storeMock.authState.canWrite.mockReturnValue(true)
  })

  function daysAgo(days: number): Date {
    const now = new Date()
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() - days)
  }

  function dueBadges(title: string): HTMLElement[] {
    const titleColumn = screen.getByText(title).parentElement!
    const row = titleColumn.parentElement!
    const mobile = titleColumn.querySelector<HTMLElement>('.md\\:hidden > span')!
    const desktop = within(row).getByRole('button', { name: 'Delete task' }).parentElement!.querySelector<HTMLElement>(':scope > span')!
    return [mobile, desktop]
  }

  it('shows a completed task\'s past due date as a neutral date, not overdue, on mobile and desktop', () => {
    visibleLists()
    const due = daysAgo(26)
    storeMock.taskState.tasks = [
      taskFixture({ id: 'done', title: 'Done task', due_date: due, completed: true, status: 'completed', percent_complete: 100 }),
      taskFixture({ id: 'open', title: 'Open task', due_date: due }),
    ]
    usePreferencesStore.setState({ tasksCompletedExpanded: true })
    onTestFinished(() => usePreferencesStore.setState({ tasksCompletedExpanded: false }))
    renderWithIntl(<TasksPage />)

    const doneBadges = dueBadges('Done task')
    expect(doneBadges).toHaveLength(2)
    for (const badge of doneBadges) {
      expect(badge).toHaveTextContent(formatDate(due, 'system', { month: 'short', day: 'numeric' }))
      expect(badge.textContent).not.toMatch(/overdue/)
      expect(badge.className).toContain('text-[rgb(var(--muted))]')
      expect(badge.className).not.toContain('text-red-400')
    }

    const openBadges = dueBadges('Open task')
    expect(openBadges).toHaveLength(2)
    for (const badge of openBadges) {
      expect(badge).toHaveTextContent('26d overdue')
      expect(badge.className).toContain('text-red-400')
    }
  })
})

// #295: on narrow phones a long task title still had no room beside the due date, priority and row
// actions, so those move to a line under the title below md. In the task dialog, a scrolling <fieldset>
// did not bring its lower fields into view, and a long list name widened the dialog past the screen.

describe('TasksPage mobile metadata line and dialog reachability', () => {
  const longListName = 'A'.repeat(40)

  beforeEach(() => {
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    storeMock.taskState.tasks = []
    storeMock.taskListState.lists = []
    storeMock.taskListState.activeListId = null
    storeMock.authState.canWrite.mockReturnValue(true)
    storeMock.taskState.createTask.mockReset()
  })

  it('shows due date and priority on a mobile-only line under the title and keeps the desktop badges desktop-only', () => {
    visibleLists()
    storeMock.taskState.tasks = [taskFixture({ id: 'alpha', title: 'Alpha task', due_date: new Date(2026, 5, 3), priority: 'urgent' })]
    renderWithIntl(<TasksPage />)

    // Desktop badges: still the two spans in the action group, now hidden below md.
    const badgeGroup = screen.getByRole('button', { name: 'Delete task' }).parentElement!
    const desktopBadges = Array.from(badgeGroup.querySelectorAll<HTMLElement>(':scope > span'))
    expect(desktopBadges).toHaveLength(2)
    const [desktopDue, desktopPriority] = desktopBadges as [HTMLElement, HTMLElement]
    expect(desktopPriority).toHaveTextContent('Urgent')
    for (const badge of desktopBadges) expect(badge.className, badge.textContent ?? '').toContain('max-md:hidden')

    // Mobile line: inside the title column, after the title, md:hidden, with the same due text and priority.
    const title = screen.getByText('Alpha task')
    const titleColumn = title.parentElement!
    const mobilePriority = within(titleColumn).getByText('Urgent')
    const mobileLine = mobilePriority.closest<HTMLElement>('.md\\:hidden')
    expect(mobileLine, 'mobile metadata line').not.toBeNull()
    expect(titleColumn.contains(mobileLine)).toBe(true)
    expect(title.compareDocumentPosition(mobileLine!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(within(mobileLine!).getByText(desktopDue.textContent!)).toBeInTheDocument()

    // Every row action keeps its label and 44px mobile target.
    expectMobileSquare(screen.getByRole('button', { name: 'Mark complete' }))
    expectMobileSquare(screen.getByRole('button', { name: 'Edit task' }))
    expect(screen.getByRole('button', { name: 'Delete task' }).className).toContain('min-h-[44px]')
    expect(screen.getByRole('button', { name: 'Delete task' }).className).toContain('min-w-[44px]')

    // Expanding the row hides the collapsed metadata on both widths, as the desktop badges already do.
    fireEvent.click(title)
    expect(screen.getByPlaceholderText('Add a description...')).toBeInTheDocument()
    expect(within(titleColumn).queryByText('Urgent')).not.toBeInTheDocument()
  })

  it('scrolls the TaskDialog body with an ordinary constrained div around the pending-safe fieldset', () => {
    visibleLists()
    storeMock.taskState.tasks = [taskFixture({ id: 'alpha', title: 'Alpha task' })]
    renderWithIntl(<TasksPage />)

    const assertScrollOwner = (dialog: HTMLElement) => {
      const fieldset = dialog.querySelector('fieldset')
      expect(fieldset, 'draft fieldset').not.toBeNull()
      const scroller = fieldset!.parentElement!
      expect(scroller.tagName).toBe('DIV')
      expect(dialog.contains(scroller) && scroller !== dialog, 'scroller sits inside the dialog card').toBe(true)
      for (const name of ['min-h-0', 'flex-1', 'overflow-y-auto']) expect(scroller.className, name).toContain(name)
      // One scroll owner: the fieldset keeps its disabled-while-pending role but no longer scrolls.
      expect(fieldset!.className).not.toContain('overflow-y-auto')
      expect(within(fieldset!).getByPlaceholderText('Task title')).toBeInTheDocument()
      expect(within(fieldset!).getByPlaceholderText('Add notes...')).toBeInTheDocument()
    }

    fireEvent.click(screen.getByRole('button', { name: 'New task' }))
    assertScrollOwner(screen.getByRole('dialog', { name: 'New Task' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'New Task' })).getByRole('button', { name: 'Cancel' }))

    fireEvent.click(screen.getByRole('button', { name: 'Edit task' }))
    assertScrollOwner(screen.getByRole('dialog', { name: 'Edit Task' }))
  })

  it('keeps a long list pill inside the create dialog below md, with its full name and selection intact', async () => {
    storeMock.taskListState.lists = [
      { id: 'work', name: 'Work', color: '#3b82f6', visible: true, accessLevel: 2 },
      { id: 'long', name: longListName, color: '#2bb673', visible: true, accessLevel: 2 },
    ]
    storeMock.taskListState.activeListId = 'work'
    storeMock.taskState.createTask.mockResolvedValue({ id: 'created', title: 'Created' } as Task)
    renderWithIntl(<TasksPage />)

    fireEvent.click(screen.getByRole('button', { name: 'New task' }))
    const dialog = screen.getByRole('dialog', { name: 'New Task' })
    const pill = within(dialog).getByRole('button', { name: longListName })
    expect(pill.className).toContain('max-md:max-w-full')
    expect(pill.parentElement!.className).toContain('max-md:min-w-0')
    const label = within(pill).getByText(longListName)
    expect(label).not.toBe(pill)
    expect(label.className).toContain('max-md:truncate')

    fireEvent.click(pill)
    fireEvent.change(within(dialog).getByPlaceholderText('Task title'), { target: { value: 'Created' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(storeMock.taskState.createTask).toHaveBeenCalledTimes(1))
    expect(storeMock.taskState.createTask).toHaveBeenCalledWith(expect.objectContaining({ title: 'Created', listId: 'long' }))
  })
})

describe('TasksPage tasks in a list shared read-only', () => {
  beforeEach(() => {
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    storeMock.taskListState.lists = [
      { id: 'work', name: 'Work', color: '#3b82f6', visible: true, accessLevel: 2 },
      { id: 'shared', name: 'Shared', color: '#ef4444', visible: true, accessLevel: 0 },
    ]
    storeMock.taskListState.activeListId = 'all'
    storeMock.authState.canWrite.mockReturnValue(true)
    storeMock.taskState.toggleComplete.mockReset()
    storeMock.taskState.updateTask.mockReset()
    storeMock.taskState.deleteTask.mockReset()
  })

  it('blocks toggling, editing and deleting a task in the read-only list', () => {
    storeMock.taskState.tasks = [taskFixture({ id: 'ro', title: 'Shared task', description: 'Shared note', listId: 'shared' })]
    renderWithIntl(<TasksPage />)

    const toggle = screen.getByRole('button', { name: 'Mark complete' })
    expect(toggle).toBeDisabled()
    expect(toggle).toHaveAttribute('title', 'This task list is read-only')
    fireEvent.click(toggle)
    expect(storeMock.taskState.toggleComplete).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Delete task' })).toBeNull()
    expect(screen.queryAllByRole('button', { name: 'Edit task' }).find((button) => button.className.includes('md:hidden'))).toBeUndefined()

    fireEvent.doubleClick(screen.getByText('Shared task'))
    expect(screen.queryByDisplayValue('Shared task')).toBeNull()

    fireEvent.click(screen.getByText('Shared task'))
    expect(screen.getByPlaceholderText('Add a description...')).toHaveAttribute('readonly')
    expect(screen.getByLabelText('Task due date')).toHaveAttribute('readonly')
    expect(storeMock.taskState.updateTask).not.toHaveBeenCalled()
  })

  it('keeps a task in a writable list editable', () => {
    storeMock.taskState.tasks = [taskFixture({ id: 'rw', title: 'Own task', listId: 'work' })]
    renderWithIntl(<TasksPage />)

    const toggle = screen.getByRole('button', { name: 'Mark complete' })
    expect(toggle).toBeEnabled()
    fireEvent.click(toggle)
    expect(storeMock.taskState.toggleComplete).toHaveBeenCalledWith('rw')
    expect(screen.getByRole('button', { name: 'Delete task' })).toBeInTheDocument()
  })

  it('creates new tasks only in a writable list, even when the default list is read-only', async () => {
    storeMock.taskListState.lists = [
      { id: 'shared', name: 'Shared', color: '#ef4444', visible: true, accessLevel: 0 },
      { id: 'work', name: 'Work', color: '#3b82f6', visible: true, accessLevel: 2 },
    ]
    storeMock.taskListState.activeListId = 'shared'
    storeMock.taskState.tasks = []
    storeMock.taskState.createTask.mockReset()
    storeMock.taskState.createTask.mockResolvedValue({ id: 'created', title: 'Created' } as Task)
    renderWithIntl(<TasksPage />)

    fireEvent.change(screen.getByPlaceholderText('Add a task...'), { target: { value: 'Quick' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(storeMock.taskState.createTask).toHaveBeenCalledWith({ title: 'Quick', listId: 'work' }))

    fireEvent.click(screen.getByRole('button', { name: 'New task' }))
    const dialog = screen.getByRole('dialog', { name: 'New Task' })
    expect(within(dialog).queryByRole('button', { name: 'Shared' })).toBeNull()
    expect(within(dialog).getByRole('button', { name: 'Work' })).toBeInTheDocument()
    fireEvent.change(within(dialog).getByPlaceholderText('Task title'), { target: { value: 'Full' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(storeMock.taskState.createTask).toHaveBeenCalledTimes(2))
    expect(storeMock.taskState.createTask).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Full', listId: 'work' }))
  })

  it('disables quick add and New task when every list is read-only', () => {
    storeMock.taskListState.lists = [{ id: 'shared', name: 'Shared', color: '#ef4444', visible: true, accessLevel: 0 }]
    storeMock.taskState.tasks = []
    storeMock.taskState.createTask.mockReset()
    renderWithIntl(<TasksPage />)

    const input = screen.getByRole('textbox', { name: 'Add a task' })
    expect(input).toBeDisabled()
    expect(input).toHaveAttribute('title', 'This task list is read-only')
    const add = screen.getByRole('button', { name: 'Add' })
    expect(add).toBeDisabled()
    expect(add).toHaveAttribute('title', 'This task list is read-only')
    const create = screen.getByRole('button', { name: 'New task' })
    expect(create).toBeDisabled()
    expect(create).toHaveAttribute('title', 'This task list is read-only')
    fireEvent.submit(input.closest('form')!)
    expect(storeMock.taskState.createTask).not.toHaveBeenCalled()
  })

  it('saves nothing from an editor left open once its list turns read-only', () => {
    storeMock.taskState.tasks = [taskFixture({ id: 'rw', title: 'Own task', description: 'Own note', listId: 'work' })]
    const view = renderWithIntl(<TasksPage />)
    const downgrade = () => {
      storeMock.taskListState.lists = storeMock.taskListState.lists.map((list) => (list.id === 'work' ? { ...list, accessLevel: 0 } : list))
      view.rerender(<TasksPage />)
    }

    // Inline title, description and delete confirmation opened while writable.
    fireEvent.click(screen.getByText('Own task'))
    const description = screen.getByPlaceholderText('Add a description...')
    fireEvent.change(description, { target: { value: 'Changed note' } })
    fireEvent.click(screen.getByRole('button', { name: 'Delete task' }))
    fireEvent.doubleClick(screen.getByText('Own task'))
    fireEvent.change(screen.getByDisplayValue('Own task'), { target: { value: 'Renamed' } })
    downgrade()
    fireEvent.blur(screen.getByDisplayValue('Renamed'))
    fireEvent.blur(description)
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete task?' })).getByRole('button', { name: 'Delete task' }))
    expect(storeMock.taskState.updateTask).not.toHaveBeenCalled()
    expect(storeMock.taskState.deleteTask).not.toHaveBeenCalled()
  })

  it('disables Save in the full editor once its list turns read-only', () => {
    storeMock.taskState.tasks = [taskFixture({ id: 'rw', title: 'Own task', listId: 'work' })]
    const view = renderWithIntl(<TasksPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit task' }))
    const dialog = screen.getByRole('dialog', { name: 'Edit Task' })
    fireEvent.change(within(dialog).getByPlaceholderText('Task title'), { target: { value: 'Renamed' } })

    storeMock.taskListState.lists = storeMock.taskListState.lists.map((list) => (list.id === 'work' ? { ...list, accessLevel: 0 } : list))
    view.rerender(<TasksPage />)

    const save = within(screen.getByRole('dialog', { name: 'Edit Task' })).getByRole('button', { name: 'Save' })
    expect(save).toBeDisabled()
    expect(save).toHaveAttribute('title', 'This task list is read-only')
    fireEvent.keyDown(within(screen.getByRole('dialog', { name: 'Edit Task' })).getByPlaceholderText('Task title'), { key: 'Enter' })
    expect(storeMock.taskState.updateTask).not.toHaveBeenCalled()
  })
})

// Open tasks sit under Overdue, Today, Next 7 days (today plus the next six local dates),
// Later and No date, by the browser's local day; completed and cancelled tasks sit under their
// own collapsible headings at the end. The fake clock pins "today" to Sat 5 Dec 2026, 10:00 local time.
describe('TasksPage due-date headings', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(new Date(2026, 11, 5, 10, 0))
    onTestFinished(() => { vi.useRealTimers() })
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    storeMock.authState.canWrite.mockReturnValue(true)
    visibleLists()
    usePreferencesStore.setState(usePreferencesStore.getInitialState(), true)
  })

  function headings(): string[] {
    return screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent ?? '')
  }

  // Headings and rows are siblings, so a heading's tasks are the rows up to the next heading.
  function titlesIn(label: string): string[] {
    const heading = screen.getAllByRole('heading', { level: 3 }).find((h) => h.textContent?.startsWith(`${label} · `))!
    const titles: string[] = []
    for (let row = heading.nextElementSibling; row && row.tagName !== 'H3'; row = row.nextElementSibling) {
      titles.push(row.querySelector('span.truncate')?.textContent ?? '')
    }
    return titles
  }

  function dueLabel(title: string): string {
    const titleColumn = screen.getByText(title).parentElement!
    return titleColumn.querySelector<HTMLElement>('.md\\:hidden > span')!.textContent ?? ''
  }

  it('groups open tasks by local due day and keeps closed tasks out of the date headings', () => {
    storeMock.taskState.tasks = [
      taskFixture({ id: 'none', title: 'Someday' }),
      taskFixture({ id: 'later', title: 'Day seven', due_date: new Date(2026, 11, 12) }),
      taskFixture({ id: 'six', title: 'Day six', due_date: new Date(2026, 11, 11) }),
      taskFixture({ id: 'tomorrow', title: 'Day one', due_date: new Date(2026, 11, 6) }),
      taskFixture({ id: 'late-today', title: 'Tonight', due_date: new Date(2026, 11, 5, 23, 30) }),
      taskFixture({ id: 'today', title: 'Date-only today', due_date: new Date(2026, 11, 5), status: 'in-process' }),
      taskFixture({ id: 'last-night', title: 'Last night', due_date: new Date(2026, 11, 4, 23, 59) }),
      taskFixture({ id: 'old', title: 'Old', due_date: new Date(2026, 10, 20) }),
      taskFixture({ id: 'done', title: 'Done', due_date: new Date(2026, 10, 20), completed: true, status: 'completed', percent_complete: 100 }),
      taskFixture({ id: 'cancelled', title: 'Dropped', due_date: new Date(2026, 10, 20), status: 'cancelled' }),
      taskFixture({ id: 'hidden', title: 'Hidden list', due_date: new Date(2026, 11, 5), listId: 'secret' }),
    ]
    usePreferencesStore.setState({ tasksCompletedExpanded: true, tasksCancelledExpanded: true })
    renderWithIntl(<TasksPage />)

    expect(headings()).toEqual([
      'Overdue · 2', 'Today · 2', 'Next 7 days · 2', 'Later · 1', 'No date · 1', 'Completed · 1', 'Cancelled · 1',
    ])
    expect(titlesIn('Overdue')).toEqual(['Old', 'Last night'])
    expect(titlesIn('Today')).toEqual(['Date-only today', 'Tonight'])
    expect(titlesIn('Next 7 days')).toEqual(['Day one', 'Day six'])
    expect(titlesIn('Later')).toEqual(['Day seven'])
    expect(titlesIn('No date')).toEqual(['Someday'])
    expect(titlesIn('Completed')).toEqual(['Done'])
    expect(titlesIn('Cancelled')).toEqual(['Dropped'])
    expect(screen.queryByText('Hidden list')).not.toBeInTheDocument()

    // Labels agree with the headings: "In Nd" ends at day six, day seven is a plain date.
    expect(dueLabel('Day one')).toBe('Tomorrow')
    expect(dueLabel('Day six')).toBe('In 6d')
    expect(dueLabel('Day seven')).toBe(formatDate(new Date(2026, 11, 12), 'system', { month: 'short', day: 'numeric' }))
    expect(dueLabel('Last night')).toBe('Yesterday')
    expect(dueLabel('Old')).toBe('15d overdue')
    // A cancelled task is never overdue.
    expect(dueLabel('Dropped')).toBe(formatDate(new Date(2026, 10, 20), 'system', { month: 'short', day: 'numeric' }))
    expect(screen.getByText('Dropped').parentElement!.querySelector('.md\\:hidden > span')!.className).not.toContain('text-red-400')
  })

  it('moves tasks to the new day just after local midnight while the page stays open', () => {
    storeMock.taskState.tasks = [
      taskFixture({ id: 'today', title: 'Due Saturday', due_date: new Date(2026, 11, 5) }),
      taskFixture({ id: 'tomorrow', title: 'Due Sunday', due_date: new Date(2026, 11, 6) }),
      taskFixture({ id: 'twelfth', title: 'Due next Saturday', due_date: new Date(2026, 11, 12) }),
    ]
    renderWithIntl(<TasksPage />)
    expect(headings()).toEqual(['Today · 1', 'Next 7 days · 1', 'Later · 1'])

    // 10:00 to 23:59:59 the same day.
    act(() => { vi.advanceTimersByTime((14 * 3600 - 1) * 1000) })
    expect(new Date().getHours()).toBe(23)
    expect(headings()).toEqual(['Today · 1', 'Next 7 days · 1', 'Later · 1'])

    act(() => { vi.advanceTimersByTime(2_000) })
    expect(headings()).toEqual(['Overdue · 1', 'Today · 1', 'Next 7 days · 1'])
    expect(titlesIn('Overdue')).toEqual(['Due Saturday'])
    expect(dueLabel('Due Saturday')).toBe('Yesterday')
    expect(titlesIn('Next 7 days')).toEqual(['Due next Saturday'])
    expect(dueLabel('Due next Saturday')).toBe('In 6d')
  })

  it('keeps an open row and its unsaved draft when midnight moves it to another heading', () => {
    storeMock.taskState.updateTask.mockReset()
    storeMock.taskState.tasks = [
      taskFixture({ id: 'today', title: 'Write report', description: 'Original description', due_date: new Date(2026, 11, 5) }),
    ]
    renderWithIntl(<TasksPage />)
    fireEvent.click(screen.getByText('Write report'))
    fireEvent.change(screen.getByPlaceholderText('Add a description...'), { target: { value: 'My unfinished draft' } })

    act(() => { vi.advanceTimersByTime(14 * 3600 * 1000 + 1_000) })
    expect(headings()).toEqual(['Overdue · 1'])
    const draft = screen.getByPlaceholderText('Add a description...')
    expect(draft).toHaveValue('My unfinished draft')
    fireEvent.blur(draft)
    expect(storeMock.taskState.updateTask).toHaveBeenCalledWith('today', { description: 'My unfinished draft' })
  })

  it('applies search across headings and hides headings left empty', () => {
    storeMock.taskState.tasks = [
      taskFixture({ id: 'a', title: 'Call plumber', due_date: new Date(2026, 11, 3) }),
      taskFixture({ id: 'b', title: 'Call bank', due_date: new Date(2026, 11, 8) }),
      taskFixture({ id: 'c', title: 'Water plants' }),
    ]
    renderWithIntl(<TasksPage />)
    fireEvent.change(screen.getByLabelText('Search tasks'), { target: { value: 'call' } })
    expect(headings()).toEqual(['Overdue · 1', 'Next 7 days · 1'])
    expect(screen.queryByText('Water plants')).not.toBeInTheDocument()
  })
})

// #1558: completed and cancelled tasks sit under their own headings after the open work,
// collapsed until opened. Which ones are open is a synced preference.
describe('TasksPage Completed and Cancelled sections', () => {
  beforeEach(() => {
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    usePreferencesStore.setState(usePreferencesStore.getInitialState(), true)
    preferencesSync.pushNow.mockClear()
    storeMock.authState.canWrite.mockReturnValue(true)
    visibleLists()
    storeMock.taskState.tasks = [
      taskFixture({ id: 'open', title: 'Call the plumber' }),
      taskFixture({ id: 'doing', title: 'Renew passport', status: 'in-process', percent_complete: 40 }),
      taskFixture({ id: 'done', title: 'Pay the invoice', completed: true, status: 'completed', percent_complete: 100 }),
      taskFixture({ id: 'dropped', title: 'Book the venue', status: 'cancelled' }),
    ]
  })

  it('shows open work and collapsed Completed and Cancelled headings on the first visit', () => {
    renderWithIntl(<TasksPage />)

    expect(screen.getByText('Call the plumber')).toBeInTheDocument()
    expect(screen.getByText('Renew passport')).toBeInTheDocument()
    expect(screen.queryByText('Pay the invoice')).not.toBeInTheDocument()
    expect(screen.queryByText('Book the venue')).not.toBeInTheDocument()
    const completed = screen.getByRole('button', { name: 'Completed · 1' })
    expect(completed).toHaveAttribute('aria-expanded', 'false')
    expect(completed.closest('h3')).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Cancelled · 1' })).toHaveAttribute('aria-expanded', 'false')
  })

  it('opens each section on its own, remembers it and saves it for other devices once', () => {
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })
    renderWithIntl(<TasksPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Completed · 1' }))
    expect(screen.getByRole('button', { name: 'Completed · 1' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('Pay the invoice')).toBeInTheDocument()
    expect(screen.queryByText('Book the venue')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Cancelled · 1' }))
    expect(screen.getByText('Book the venue')).toBeInTheDocument()
    expect(usePreferencesStore.getState()).toMatchObject({ tasksCompletedExpanded: true, tasksCancelledExpanded: true })

    // Quick toggles go out as one save, a second after the last one.
    expect(preferencesSync.pushNow).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(1000) })
    expect(preferencesSync.pushNow).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Completed · 1' }))
    expect(screen.queryByText('Pay the invoice')).not.toBeInTheDocument()
    expect(usePreferencesStore.getState().tasksCompletedExpanded).toBe(false)
  })

  it('opens a section that another device opened', () => {
    usePreferencesStore.setState({ tasksCancelledExpanded: true })
    renderWithIntl(<TasksPage />)

    expect(screen.getByText('Book the venue')).toBeInTheDocument()
    expect(screen.queryByText('Pay the invoice')).not.toBeInTheDocument()
  })

  it('moves a task between open work and Completed when its status changes', () => {
    const view = renderWithIntl(<TasksPage />)
    storeMock.taskState.tasks = storeMock.taskState.tasks.map((task) =>
      task.id === 'open' ? { ...task, completed: true, status: 'completed', percent_complete: 100 } : task,
    )
    view.rerender(<TasksPage />)
    expect(screen.queryByText('Call the plumber')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Completed · 2' })).toBeInTheDocument()

    storeMock.taskState.tasks = storeMock.taskState.tasks.map((task) =>
      task.id === 'done' ? { ...task, completed: false, status: 'needs-action', percent_complete: 0 } : task,
    )
    view.rerender(<TasksPage />)
    expect(screen.getByText('Pay the invoice')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Completed · 1' })).toBeInTheDocument()
  })

  it('counts search matches per section, keeps the search text and leaves out an empty section', () => {
    renderWithIntl(<TasksPage />)
    const search = screen.getByRole('searchbox', { name: 'Search tasks' })

    fireEvent.change(search, { target: { value: 'invoice' } })
    expect(search).toHaveValue('invoice')
    expect(screen.queryByText('Call the plumber')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Completed · 1' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Cancelled/ })).not.toBeInTheDocument()
    expect(screen.queryByText('No tasks match your search')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Completed · 1' }))
    expect(screen.getByText('Pay the invoice')).toBeInTheDocument()
    expect(search).toHaveValue('invoice')
  })
})
