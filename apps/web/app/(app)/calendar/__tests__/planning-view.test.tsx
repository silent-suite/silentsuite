import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { Task } from '@silentsuite/core'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import CalendarPage from '../calendar-workspace'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useCalendarListStore } from '@/app/stores/use-calendar-list-store'
import { useCalendarStore } from '@/app/stores/use-calendar-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { usePreferencesSyncStore } from '@/app/stores/use-preferences-sync-store'
import { useToastStore } from '@/app/stores/use-toast-store'
import { bumpAccountEpoch } from '@/app/lib/account-epoch'
import { useTaskListStore } from '@/app/stores/use-task-list-store'
import { useTaskStore } from '@/app/stores/use-task-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import type { SlotClickEvent } from '../components/CalendarGrid'
import { RightSidebarSlot } from '@/app/components/right-sidebar'
import { formatLocale } from '@/app/lib/date'
import { formatPlacedSlot } from '../lib/plan-task'
import { PlaceTaskForm } from '../components/PlaceTaskForm'
import de from '@/messages/de.json'

const grid = vi.hoisted(() => ({ props: undefined as undefined | {
  onSlotClick?: (slot: SlotClickEvent) => void
  externalDragType?: string
  onExternalDrop?: (start: Date, dataTransfer: DataTransfer) => void
} }))
const plan = vi.hoisted(() => ({ planTask: vi.fn() }))

vi.mock('../components/CalendarGrid', () => ({
  CalendarGrid: (props: typeof grid.props & { displayView?: string }) => {
    if (!props?.displayView) grid.props = props
    return <div data-testid={props?.displayView ? 'mobile-grid' : 'desktop-grid'} />
  },
}))
vi.mock('../lib/plan-task', async (original) => ({ ...(await original<object>()), planTask: plan.planTask }))
vi.mock('../components/CalendarViewSwitcher', () => ({ CalendarViewSwitcher: () => null }))
vi.mock('../components/AgendaView', () => ({ AgendaView: () => null }))
vi.mock('../components/EventDialog', () => ({ EventDialog: ({ mode }: { mode: string }) => <div data-testid={`event-dialog-${mode}`} /> }))
vi.mock('../components/FloatingAddButton', () => ({ FloatingAddButton: () => null }))
vi.mock('@/app/components/PullToRefresh', () => ({ PullToRefresh: () => null }))
vi.mock('@/app/components/MobileCollectionSheet', () => ({ MobileCollectionSheet: () => null }))
vi.mock('@/app/lib/sync-timing', () => ({ logCalendarPaintTiming: vi.fn() }))
vi.mock('@/app/stores/use-auth-store', () => {
  const state = { canWrite: () => true, user: { email: 'a@example.test' } }
  const useAuthStore = (selector: (s: typeof state) => unknown) => selector(state)
  useAuthStore.getState = () => state
  return { useAuthStore }
})

const SLOT = { start: new Date('2026-11-16T09:30:00Z'), end: new Date('2026-11-16T10:00:00Z'), timeFormat: '24h', timeZone: 'UTC', calendar: 'Personal' }
/** The slot as the note shows it, in the test browser's own date format. */
const AT = formatPlacedSlot(SLOT.start, SLOT.end, '24h', 'UTC', formatLocale('en'))

function added(title: string, disposition: 'label' | 'complete' = 'label', calendar = 'Personal') {
  return { kind: 'done', code: 'added', title, slot: { ...SLOT, calendar }, disposition, due: null, taskChangeQueued: false }
}

function task(overrides: Partial<Task>): Task {
  return {
    id: 'task', uid: 'task', title: 'Task', description: '', due_date: null, priority: 'medium', completed: false,
    status: 'needs-action', categories: [], listId: 'list-a', created_at: new Date(), updated_at: new Date(), ...overrides,
  }
}

beforeEach(() => {
  grid.props = undefined
  plan.planTask.mockReset().mockResolvedValue(added('Open task', 'complete'))
  localStorage.clear()
  useToastStore.setState({ toasts: [] })
  usePreferencesSyncStore.setState({ status: 'ready' })
  useEtebaseStore.setState({ accountFingerprint: 'account-a', domainLoadState: { ...useEtebaseStore.getState().domainLoadState, calendar: 'loaded' } })
  useExperimentalStore.setState({ hydrated: true, planningAccounts: [], planningDispositions: {}, planningDurations: {} })
  useCalendarStore.setState({ events: [], currentView: 'week', currentDate: new Date('2026-11-16T12:00:00Z'), searchQuery: '' })
  useCalendarListStore.setState({ calendars: [{ id: 'cal-a', name: 'Personal', color: '#10b981', visible: true, accessLevel: 2 }], defaultCalendarId: 'cal-a' })
  useTaskListStore.setState({ lists: [
    { id: 'list-a', name: 'Mine', color: '#000', visible: true, accessLevel: 2 },
    { id: 'list-hidden', name: 'Hidden', color: '#000', visible: false, accessLevel: 2 },
    { id: 'list-shared', name: 'Shared', color: '#000', visible: true, accessLevel: 0 },
  ] })
  useTaskStore.setState({ tasks: [
    task({ id: 'open', title: 'Open task' }),
    task({ id: 'done', title: 'Done task', completed: true, status: 'completed' }),
    task({ id: 'scheduled', title: 'Scheduled task', categories: ['Scheduled'] }),
    task({ id: 'hidden', title: 'Hidden-list task', listId: 'list-hidden' }),
    task({ id: 'shared', title: 'Shared task', listId: 'list-shared' }),
    task({ id: 'repeat', title: 'Repeating task', unknownProperties: ['RRULE:FREQ=DAILY'] }),
  ] })
})

describe('Planning view', () => {
  it('has no Plan button and accepts no drops while the experiment is off', () => {
    renderWithIntl(<CalendarPage />)
    expect(screen.queryByRole('button', { name: 'Show tasks sidebar' })).not.toBeInTheDocument()
    expect(grid.props?.onExternalDrop).toBeUndefined()
  })

  it('lists plannable open tasks beside the week grid and places dropped or armed tasks', async () => {
    useExperimentalStore.setState({ planningAccounts: ['account-a'], planningDispositions: { 'account-a': 'complete' }, planningDurations: { 'account-a': 60 } })
    renderWithIntl(<CalendarPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Show tasks sidebar' }))
    const panel = screen.getByRole('complementary', { name: 'Tasks to plan' })
    expect(within(panel).getByText('Open task')).toBeInTheDocument()
    for (const hidden of ['Done task', 'Scheduled task', 'Hidden-list task']) expect(within(panel).queryByText(hidden)).not.toBeInTheDocument()
    expect(within(panel).getByText('This task list is read-only.')).toBeInTheDocument()
    expect(within(panel).getByRole('button', { name: 'Place Repeating task' })).toBeDisabled()
    fireEvent.click(within(panel).getByRole('checkbox', { name: /Show tasks labelled/ }))
    expect(within(panel).getByText('Scheduled task')).toBeInTheDocument()

    const start = new Date('2026-11-16T09:30:00Z')
    act(() => grid.props!.onExternalDrop!(start, { getData: () => 'open' } as unknown as DataTransfer))
    await waitFor(() => expect(plan.planTask).toHaveBeenCalledWith('open', start, 'cal-a', 'complete', 60))

    fireEvent.click(within(panel).getByRole('button', { name: 'Place Open task' }))
    const slot = { startDate: new Date('2026-11-17T14:00:00Z'), endDate: new Date('2026-11-17T15:00:00Z'), allDay: false, position: { x: 0, y: 0 } }
    act(() => grid.props!.onSlotClick!(slot))
    await waitFor(() => expect(plan.planTask).toHaveBeenLastCalledWith('open', slot.startDate, 'cal-a', 'complete', 60))
    // An armed placement replaces the new-event dialog; the next click opens it again.
    expect(screen.queryByTestId('event-dialog-create')).not.toBeInTheDocument()
    act(() => grid.props!.onSlotClick!(slot))
    expect(screen.getByTestId('event-dialog-create')).toBeInTheDocument()
    expect(plan.planTask).toHaveBeenCalledTimes(2)
  })

  it('shows the result, but drops it after a sign-out or account switch', async () => {
    useExperimentalStore.setState({ planningAccounts: ['account-a'] })
    renderWithIntl(<CalendarPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Show tasks sidebar' }))
    const drop = (id: string) => act(() => grid.props!.onExternalDrop!(new Date('2026-11-16T09:30:00Z'), { getData: () => id } as unknown as DataTransfer))

    const status = within(screen.getByRole('complementary', { name: 'Tasks to plan' })).getByRole('status')
    drop('open')
    await waitFor(() => expect(status).toHaveTextContent(`Added ${AT} to Personal. Task marked completed.`))

    let finish!: (value: unknown) => void
    plan.planTask.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    drop('open')
    await waitFor(() => expect(plan.planTask).toHaveBeenCalledTimes(2))
    expect(status).toBeEmptyDOMElement()
    bumpAccountEpoch()
    await act(async () => { finish({ kind: 'done', code: 'addedOffline', title: 'Open task', slot: SLOT }) })
    expect(status).toBeEmptyDOMElement()
    expect(useToastStore.getState().toasts).toEqual([])
  })

  it('keeps the outcome in the sidebar and offers to show a task the filter now hides', async () => {
    useExperimentalStore.setState({ planningAccounts: ['account-a'] })
    plan.planTask.mockResolvedValue(added('Scheduled task'))
    renderWithIntl(<CalendarPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Show tasks sidebar' }))
    const panel = screen.getByRole('complementary', { name: 'Tasks to plan' })
    act(() => grid.props!.onExternalDrop!(new Date('2026-11-16T09:30:00Z'), { getData: () => 'scheduled' } as unknown as DataTransfer))

    const show = await within(panel).findByRole('button', { name: 'Show scheduled tasks' })
    expect(within(panel).getByRole('status')).toHaveTextContent(`Added ${AT} to Personal. Task still open.`)
    expect(show).toHaveFocus()
    expect(useToastStore.getState().toasts).toEqual([])

    fireEvent.click(show)
    expect(within(panel).getByRole('checkbox', { name: /Show tasks labelled/ })).toBeChecked()
    expect(within(panel).getByRole('button', { name: 'Place Scheduled task' })).toHaveFocus()
    expect(within(panel).queryByText(/Task still open/)).not.toBeInTheDocument()
  })

  it('clears the note on the next action, and offers no Show when nothing is hidden', async () => {
    useExperimentalStore.setState({ planningAccounts: ['account-a'] })
    plan.planTask.mockResolvedValue(added('Open task', 'complete'))
    renderWithIntl(<CalendarPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Show tasks sidebar' }))
    const panel = screen.getByRole('complementary', { name: 'Tasks to plan' })
    act(() => grid.props!.onExternalDrop!(new Date('2026-11-16T09:30:00Z'), { getData: () => 'open' } as unknown as DataTransfer))

    expect(await within(panel).findByText(/Task marked completed/)).toBeInTheDocument()
    expect(within(panel).queryByRole('button', { name: 'Show scheduled tasks' })).not.toBeInTheDocument()
    fireEvent.click(within(panel).getByRole('button', { name: 'Place Open task' }))
    expect(within(panel).queryByText(/Task marked completed/)).not.toBeInTheDocument()
  })

  it('falls back to a toast when the sidebar was closed while the event saved', async () => {
    useExperimentalStore.setState({ planningAccounts: ['account-a'] })
    let finish!: (value: unknown) => void
    plan.planTask.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    renderWithIntl(<CalendarPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Show tasks sidebar' }))
    act(() => grid.props!.onExternalDrop!(new Date('2026-11-16T09:30:00Z'), { getData: () => 'open' } as unknown as DataTransfer))
    await waitFor(() => expect(plan.planTask).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: 'Hide tasks sidebar' }))
    await act(async () => { finish(added('Open task')) })
    expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({ message: `Open task: Added ${AT} to Personal. Task still open.`, variant: 'success' })])
  })

  it('falls back to a toast when Calendar was left while the event saved', async () => {
    useExperimentalStore.setState({ planningAccounts: ['account-a'] })
    let finish!: (value: unknown) => void
    plan.planTask.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    const view = renderWithIntl(<CalendarPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Show tasks sidebar' }))
    act(() => grid.props!.onExternalDrop!(new Date('2026-11-16T09:30:00Z'), { getData: () => 'open' } as unknown as DataTransfer))
    await waitFor(() => expect(plan.planTask).toHaveBeenCalled())
    view.unmount()
    await act(async () => { finish(added('Open task', 'complete')) })
    expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({ message: `Open task: Added ${AT} to Personal. Task marked completed.`, variant: 'success' })])
  })

  it('keeps the newest placement in the note; an older one that finishes later becomes a toast', async () => {
    useExperimentalStore.setState({ planningAccounts: ['account-a'] })
    const finish: Record<string, (value: unknown) => void> = {}
    plan.planTask.mockImplementation((id: string) => new Promise((resolve) => { finish[id] = resolve }))
    useTaskStore.setState({ tasks: [task({ id: 'open', title: 'Open task' }), task({ id: 'other', title: 'Other task' }), task({ id: 'third', title: 'Third task' }), task({ id: 'fourth', title: 'Fourth task' })] })
    const label = (id: string) => useTaskStore.setState((s) => ({ tasks: s.tasks.map((t) => (t.id === id ? { ...t, categories: ['Scheduled'] } : t)) }))
    renderWithIntl(<CalendarPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Show tasks sidebar' }))
    const panel = screen.getByRole('complementary', { name: 'Tasks to plan' })
    const drop = (id: string) => act(() => grid.props!.onExternalDrop!(new Date('2026-11-16T09:30:00Z'), { getData: () => id } as unknown as DataTransfer))
    drop('open')
    drop('other')
    await waitFor(() => expect(plan.planTask).toHaveBeenCalledTimes(2))
    await act(async () => { label('other'); finish.other!(added('Other task', 'label', 'B')) })
    const show = within(panel).getByRole('button', { name: 'Show scheduled tasks' })
    expect(show).toHaveFocus()
    await act(async () => { label('open'); finish.open!(added('Open task', 'label', 'A')) })
    expect(within(panel).getByRole('status')).toHaveTextContent(`Added ${AT} to B.`)
    expect(show).toHaveFocus()
    expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({ message: `Open task: Added ${AT} to A. Task still open.` })])

    // Arming another task while a save is pending also sends that result to a toast.
    useToastStore.setState({ toasts: [] })
    drop('third')
    await waitFor(() => expect(plan.planTask).toHaveBeenCalledTimes(3))
    fireEvent.click(within(panel).getByRole('button', { name: 'Place Fourth task' }))
    await act(async () => { finish.third!(added('Third task', 'complete', 'C')) })
    // The first status region is the note; the second is the armed hint.
    expect(within(panel).getAllByRole('status')[0]).toBeEmptyDOMElement()
    expect(within(panel).getByRole('button', { name: 'Cancel placing Fourth task' })).toBeInTheDocument()
    expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({ message: `Third task: Added ${AT} to C. Task marked completed.` })])
  })

  it('focuses the revealed row in Month view, where it cannot be placed', async () => {
    useExperimentalStore.setState({ planningAccounts: ['account-a'] })
    plan.planTask.mockResolvedValue(added('Scheduled task'))
    renderWithIntl(<CalendarPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Show tasks sidebar' }))
    const panel = screen.getByRole('complementary', { name: 'Tasks to plan' })
    act(() => grid.props!.onExternalDrop!(new Date('2026-11-16T09:30:00Z'), { getData: () => 'scheduled' } as unknown as DataTransfer))
    const show = await within(panel).findByRole('button', { name: 'Show scheduled tasks' })
    act(() => useCalendarStore.setState({ currentView: 'month' }))
    fireEvent.click(show)
    expect(within(panel).getByText('Scheduled task').closest('li')).toHaveFocus()
  })

  it('stops offering Show once the task can no longer be revealed', async () => {
    useExperimentalStore.setState({ planningAccounts: ['account-a'] })
    plan.planTask.mockResolvedValue(added('Scheduled task'))
    renderWithIntl(<CalendarPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Show tasks sidebar' }))
    const panel = screen.getByRole('complementary', { name: 'Tasks to plan' })
    act(() => grid.props!.onExternalDrop!(new Date('2026-11-16T09:30:00Z'), { getData: () => 'scheduled' } as unknown as DataTransfer))
    await within(panel).findByRole('button', { name: 'Show scheduled tasks' })
    const update = (patch: Partial<Task>) => act(() => useTaskStore.setState((s) => ({ tasks: s.tasks.map((t) => (t.id === 'scheduled' ? { ...t, ...patch } : t)) })))

    // The label was removed elsewhere: the task is listed again and Show has nothing to reveal.
    update({ categories: [] })
    expect(within(panel).getByText('Scheduled task')).toBeInTheDocument()
    expect(within(panel).queryByRole('button', { name: 'Show scheduled tasks' })).not.toBeInTheDocument()
    expect(within(panel).getByRole('status')).toHaveTextContent('Task still open.')

    update({ categories: ['Scheduled'] })
    expect(within(panel).getByRole('button', { name: 'Show scheduled tasks' })).toBeInTheDocument()
    update({ completed: true, status: 'completed' })
    expect(within(panel).queryByRole('button', { name: 'Show scheduled tasks' })).not.toBeInTheDocument()
    expect(within(panel).getByRole('status')).toHaveTextContent('Task still open.')
  })

  it('shows each task\'s deadline in its row', async () => {
    useExperimentalStore.setState({ planningAccounts: ['account-a'] })
    useTaskStore.setState({ tasks: [task({ id: 'open', title: 'Open task', due_date: new Date(2026, 10, 16) })] })
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 10, 16, 8))
    try {
      renderWithIntl(<CalendarPage />)
      fireEvent.click(await screen.findByRole('button', { name: 'Show tasks sidebar' }))
      expect(within(screen.getByRole('complementary', { name: 'Tasks to plan' })).getByText('· Due today')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('remembers whether the sidebar is open, and lists but does not place tasks in month view', async () => {
    useExperimentalStore.setState({ planningAccounts: ['account-a'] })
    const first = renderWithIntl(<CalendarPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Show tasks sidebar' }))
    expect(localStorage.getItem('silentsuite-planning-sidebar-open-v1')).toBe('1')
    first.unmount()

    useCalendarStore.setState({ currentView: 'month' })
    renderWithIntl(<CalendarPage />)
    const panel = await screen.findByRole('complementary', { name: 'Tasks to plan' })
    expect(within(panel).getByText('Switch to the week view to place tasks in a time slot.')).toBeInTheDocument()
    expect(within(panel).getByRole('button', { name: 'Place Open task' })).toBeDisabled()
    expect(grid.props?.onExternalDrop).toBeUndefined()

    fireEvent.click(within(panel).getByRole('button', { name: 'Hide tasks sidebar' }))
    expect(screen.queryByRole('complementary', { name: 'Tasks to plan' })).not.toBeInTheDocument()
    expect(localStorage.getItem('silentsuite-planning-sidebar-open-v1')).toBe('0')
  })

  it('renders into the shell\'s full-height right column when it exists', async () => {
    useExperimentalStore.setState({ planningAccounts: ['account-a'] })
    renderWithIntl(<><CalendarPage /><RightSidebarSlot /></>)
    const show = await screen.findByRole('button', { name: 'Show tasks sidebar' })
    expect(show.closest('#app-right-sidebar')).not.toBeNull()
    fireEvent.click(show)
    expect(screen.getByRole('complementary', { name: 'Tasks to plan' }).parentElement?.id).toBe('app-right-sidebar')
  })
})

describe('Placing a task from the keyboard', () => {
  beforeEach(() => {
    useExperimentalStore.setState({ planningAccounts: ['account-a'], planningDurations: { 'account-a': 60 } })
    usePreferencesStore.setState({ defaultTimezone: 'UTC', firstDayOfWeek: 'monday' })
    useCalendarListStore.setState({ calendars: [
      { id: 'cal-a', name: 'Personal', color: '#10b981', visible: true, accessLevel: 2 },
      { id: 'cal-b', name: 'Work', color: '#3b82f6', visible: true, accessLevel: 2 },
    ], defaultCalendarId: 'cal-a' })
    useTaskStore.setState({ tasks: [task({ id: 'open', title: 'Open task' }), task({ id: 'next', title: 'Next task' })] })
  })

  async function openForm(title = 'Open task') {
    renderWithIntl(<CalendarPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Show tasks sidebar' }))
    const panel = screen.getByRole('complementary', { name: 'Tasks to plan' })
    fireEvent.click(within(panel).getByRole('button', { name: `Place ${title}` }))
    return panel
  }

  it('opens a form prefilled from the week on screen and the sidebar defaults, and adds one block with its own calendar and length', async () => {
    const panel = await openForm()
    const date = within(panel).getByLabelText('Date')
    expect(date).toHaveFocus()
    // The week on screen (from Mon Nov 16) does not contain today: 09:00 on its first day.
    expect(date).toHaveValue('2026-11-16')
    expect(within(panel).getByLabelText('Start')).toHaveValue('09:00')
    expect(within(panel).getByLabelText('Duration')).toHaveValue(60)
    expect(within(panel).getByLabelText('Calendar')).toHaveValue('cal-a')

    fireEvent.change(date, { target: { value: '2026-11-18' } })
    fireEvent.change(within(panel).getByLabelText('Start'), { target: { value: '13:30' } })
    fireEvent.change(within(panel).getByLabelText('Duration'), { target: { value: '45' } })
    fireEvent.change(within(panel).getByLabelText('Calendar'), { target: { value: 'cal-b' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Add' }))

    await waitFor(() => expect(plan.planTask).toHaveBeenCalledExactlyOnceWith('open', new Date('2026-11-18T13:30:00Z'), 'cal-b', 'label', 45))
    // The task stays listed here (the mock changes nothing), so focus returns to its Place button.
    await waitFor(() => expect(within(panel).getByRole('button', { name: 'Place Open task' })).toHaveFocus())
    // The sidebar defaults are unchanged for the next block.
    expect(within(panel).getByRole('combobox', { name: 'Add events to' })).toHaveValue('cal-a')
  })

  it('uses the form calendar and length for a slot click while the form is open, but the defaults for a drag', async () => {
    const panel = await openForm()
    fireEvent.change(within(panel).getByLabelText('Duration'), { target: { value: '90' } })
    fireEvent.change(within(panel).getByLabelText('Calendar'), { target: { value: 'cal-b' } })
    // The grid's drop preview shows the default length, so a drag saves exactly that.
    const dropStart = new Date('2026-11-16T10:00:00Z')
    act(() => grid.props!.onExternalDrop!(dropStart, { getData: () => 'open' } as unknown as DataTransfer))
    await waitFor(() => expect(plan.planTask).toHaveBeenCalledExactlyOnceWith('open', dropStart, 'cal-a', 'label', 60))

    fireEvent.click(within(panel).getByRole('button', { name: 'Place Open task' }))
    fireEvent.change(within(panel).getByLabelText('Duration'), { target: { value: '90' } })
    fireEvent.change(within(panel).getByLabelText('Calendar'), { target: { value: 'cal-b' } })
    const slot = { startDate: new Date('2026-11-17T14:00:00Z'), endDate: new Date('2026-11-17T15:00:00Z'), allDay: false, position: { x: 0, y: 0 } }
    act(() => grid.props!.onSlotClick!(slot))
    await waitFor(() => expect(plan.planTask).toHaveBeenLastCalledWith('open', slot.startDate, 'cal-b', 'label', 90))
  })

  it('refuses an invalid length, from Add and from a slot click', async () => {
    const panel = await openForm()
    const duration = within(panel).getByLabelText('Duration')
    fireEvent.change(duration, { target: { value: '2' } })
    const add = within(panel).getByRole('button', { name: 'Add' })
    add.focus()
    fireEvent.click(add)
    expect(within(panel).getByText('Enter a whole number of minutes from 5 to 1440.')).toBeInTheDocument()
    expect(duration).toHaveAttribute('aria-invalid', 'true')
    expect(duration).toHaveFocus()
    expect(duration).toHaveAccessibleDescription('Enter a whole number of minutes from 5 to 1440.')
    act(() => grid.props!.onSlotClick!({ startDate: new Date('2026-11-17T14:00:00Z'), endDate: new Date('2026-11-17T15:00:00Z'), allDay: false, position: { x: 0, y: 0 } }))
    expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({ message: 'Enter a whole number of minutes from 5 to 1440.', variant: 'error' })])
    expect(plan.planTask).not.toHaveBeenCalled()

    fireEvent.change(within(panel).getByLabelText('Start'), { target: { value: '' } })
    fireEvent.change(duration, { target: { value: '30' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Add' }))
    expect(within(panel).getByText('Choose a date and start time.')).toBeInTheDocument()
    expect(within(panel).getByLabelText('Start')).toHaveFocus()
    expect(within(panel).getByLabelText('Start')).toHaveAccessibleDescription('Choose a date and start time.')
    expect(plan.planTask).not.toHaveBeenCalled()
  })

  it('moves focus to the next task when the placed one leaves the list, and to Hide when none is left', async () => {
    plan.planTask.mockImplementation(async (taskId: string) => {
      useTaskStore.setState({ tasks: useTaskStore.getState().tasks.filter((t) => t.id !== taskId) })
      return { ...added('Open task'), disposition: 'delete' }
    })
    const panel = await openForm()
    fireEvent.click(within(panel).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(within(panel).getByRole('button', { name: 'Place Next task' })).toHaveFocus())
    expect(within(panel).getByRole('status')).toHaveTextContent(`Added ${AT} to Personal. Task deleted.`)

    fireEvent.click(within(panel).getByRole('button', { name: 'Place Next task' }))
    fireEvent.click(within(panel).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(within(panel).getByRole('button', { name: 'Hide tasks sidebar' })).toHaveFocus())
  })

  it('moves focus to Show when the Scheduled label now hides the placed task', async () => {
    plan.planTask.mockImplementation(async (taskId: string) => {
      useTaskStore.setState({ tasks: useTaskStore.getState().tasks.map((t) => (t.id === taskId ? { ...t, categories: ['Scheduled'] } : t)) })
      return added('Open task')
    })
    const panel = await openForm()
    fireEvent.click(within(panel).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(within(panel).getByRole('button', { name: 'Show scheduled tasks' })).toHaveFocus())
  })

  it('returns focus to Place after an error or Escape', async () => {
    plan.planTask.mockResolvedValue({ kind: 'error', code: 'notAdded' })
    const panel = await openForm()
    fireEvent.click(within(panel).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(within(panel).getByRole('button', { name: 'Place Open task' })).toHaveFocus())
    expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({ variant: 'error' })])

    fireEvent.click(within(panel).getByRole('button', { name: 'Place Open task' }))
    expect(within(panel).getByLabelText('Date')).toHaveFocus()
    fireEvent.keyDown(within(panel).getByLabelText('Date'), { key: 'Escape' })
    expect(within(panel).queryByLabelText('Date')).not.toBeInTheDocument()
    expect(within(panel).getByRole('button', { name: 'Place Open task' })).toHaveFocus()
  })

  it('shows the form and its errors in the app language', () => {
    render(
      <NextIntlClientProvider locale="de" messages={de}>
        <PlaceTaskForm calendars={[{ id: 'cal-a', name: 'Personal' }]} defaultCalendarId="cal-a" defaultDuration={30} weekStart={new Date(2026, 10, 16)} timeZone="UTC" onOptionsChange={() => {}} onAdd={() => {}} />
      </NextIntlClientProvider>,
    )
    for (const label of ['Datum', 'Beginn', 'Dauer', 'Kalender']) expect(screen.getByLabelText(label)).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Dauer'), { target: { value: '4' } })
    fireEvent.click(screen.getByRole('button', { name: 'Hinzufügen' }))
    expect(screen.getByLabelText('Dauer')).toHaveAccessibleDescription('Gib eine ganze Zahl von Minuten zwischen 5 und 1440 ein.')
  })
})
