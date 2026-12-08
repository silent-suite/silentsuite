import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTranslator } from 'next-intl'
import en from '@/messages/en.json'
import de from '@/messages/de.json'
import itMessages from '@/messages/it.json'
import type { CalendarEvent, Task } from '@silentsuite/core'
import { bumpAccountEpoch } from '@/app/lib/account-epoch'
import { CalendarSaveError, useCalendarStore } from '@/app/stores/use-calendar-store'
import { useCalendarListStore } from '@/app/stores/use-calendar-list-store'
import { useTaskListStore } from '@/app/stores/use-task-list-store'
import { useTaskStore } from '@/app/stores/use-task-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { formatPlacedSlot, planDue, planTask, planTaskMessage, resultHidesTask, SCHEDULED_LABEL, type PlacedSlot } from '../plan-task'

const auth = vi.hoisted(() => ({ canWrite: vi.fn(() => true) }))
vi.mock('@/app/stores/use-auth-store', () => ({ useAuthStore: { getState: () => ({ canWrite: auth.canWrite }) } }))

const START = new Date('2026-11-16T09:00:00Z')
const SLOT: PlacedSlot = { start: START, end: new Date('2026-11-16T09:30:00Z'), timeFormat: '24h', timeZone: 'UTC', calendar: 'Personal' }

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1', uid: 'task-uid-1', title: 'Write report', description: 'Draft section 2', due_date: null,
    priority: 'high', completed: false, status: 'needs-action', location: 'Office', url: 'https://example.com/r',
    categories: ['Work'], listId: 'list-a', created_at: new Date('2026-11-01T00:00:00Z'),
    updated_at: new Date('2026-11-02T00:00:00Z'), ...overrides,
  }
}

const createEvent = vi.fn()
const updateTask = vi.fn()
const deleteTask = vi.fn()

function acknowledged(): Promise<CalendarEvent> {
  return Promise.resolve({ id: 'server-item', uid: 'temp-uid' } as CalendarEvent)
}

beforeEach(() => {
  auth.canWrite.mockReturnValue(true)
  createEvent.mockReset().mockImplementation(acknowledged)
  updateTask.mockReset().mockResolvedValue('remote')
  deleteTask.mockReset().mockResolvedValue('remote')
  useTaskStore.setState({ tasks: [task()], updateTask, deleteTask })
  useCalendarStore.setState({ createEvent })
  useTaskListStore.setState({ lists: [{ id: 'list-a', name: 'Work', color: '#000', visible: true, accessLevel: 2 }] })
  useCalendarListStore.setState({
    calendars: [{ id: 'cal-a', name: 'Personal', color: '#10b981', visible: true, accessLevel: 2 }],
    defaultCalendarId: 'cal-a',
  })
  usePreferencesStore.setState({ defaultTimezone: 'UTC', timeFormat: '24h' })
})

describe('planTask', () => {
  it('creates a 30-minute event from the task, then labels it Scheduled keeping its labels', async () => {
    const result = await planTask('task-1', START, 'cal-a', 'label')
    expect(result.kind).toBe('done')
    expect(createEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      title: 'Write report',
      description: 'Draft section 2\n\nhttps://example.com/r',
      location: 'Office',
      categories: ['Work'],
      startDate: START,
      endDate: new Date('2026-11-16T09:30:00Z'),
      calendarId: 'cal-a',
    }))
    expect(updateTask).toHaveBeenCalledExactlyOnceWith('task-1', { categories: ['Work', SCHEDULED_LABEL] })
    expect(deleteTask).not.toHaveBeenCalled()
  })

  it('marks the task completed when that is the chosen disposition', async () => {
    const result = await planTask('task-1', START, 'cal-a', 'complete')
    expect(updateTask).toHaveBeenCalledExactlyOnceWith('task-1', { completed: true, status: 'completed', percent_complete: 100 })
    expect(result).toEqual({ kind: 'done', code: 'added', title: 'Write report', slot: SLOT, disposition: 'complete', due: null, taskChangeQueued: false })
    expect(resultHidesTask(result)).toBe(false)
  })

  it('says where a labelled task went, with its deadline, and that the filter now hides it', async () => {
    const result = await planTask('task-1', START, 'cal-a', 'label')
    expect(result).toEqual({ kind: 'done', code: 'added', title: 'Write report', slot: SLOT, disposition: 'label', due: null, taskChangeQueued: false })
    expect(resultHidesTask(result)).toBe(true)
    const due = new Date(2026, 10, 20)
    useTaskStore.setState({ tasks: [task({ due_date: due })] })
    expect(await planTask('task-1', START, 'cal-a', 'label')).toMatchObject({ code: 'added', due })
  })

  it('deletes the task only after the event is acknowledged', async () => {
    await planTask('task-1', START, 'cal-a', 'delete')
    expect(createEvent.mock.invocationCallOrder[0]).toBeLessThan(deleteTask.mock.invocationCallOrder[0]!)
    expect(deleteTask).toHaveBeenCalledExactlyOnceWith('task-1')
  })

  it.each(['label', 'complete', 'delete'] as const)('leaves the task untouched when the event is only queued offline (%s)', async (disposition) => {
    createEvent.mockResolvedValue({ id: 'temp-uid', uid: 'temp-uid' })
    const result = await planTask('task-1', START, 'cal-a', disposition)
    expect(result).toEqual({ kind: 'done', code: 'addedOffline', title: 'Write report', slot: SLOT })
    expect(updateTask).not.toHaveBeenCalled()
    expect(deleteTask).not.toHaveBeenCalled()
  })

  it.each([new CalendarSaveError(true), new CalendarSaveError(false), new Error('boom')])('leaves the task untouched when the event save fails', async (error) => {
    createEvent.mockRejectedValue(error)
    const result = await planTask('task-1', START, 'cal-a', 'delete')
    expect(result.kind).toBe('error')
    expect(deleteTask).not.toHaveBeenCalled()
  })

  it.each([
    ['repeating', task({ unknownProperties: ['RRULE:FREQ=WEEKLY'] })],
    ['an occurrence', task({ unknownProperties: ['RECURRENCE-ID;VALUE=DATE:20261116'] })],
    ['completed', task({ completed: true, status: 'completed' })],
    ['cancelled', task({ status: 'cancelled' })],
  ])('rejects a %s task before creating an event', async (_label, blocked) => {
    useTaskStore.setState({ tasks: [blocked] })
    const result = await planTask('task-1', START, 'cal-a', 'delete')
    expect(result.kind).toBe('error')
    expect(createEvent).not.toHaveBeenCalled()
  })

  it('rejects tasks in read-only lists, read-only accounts and unknown calendars', async () => {
    useTaskListStore.setState({ lists: [{ id: 'list-a', name: 'Shared', color: '#000', visible: true, accessLevel: 0 }] })
    expect((await planTask('task-1', START, 'cal-a', 'label')).kind).toBe('error')
    useTaskListStore.setState({ lists: [{ id: 'list-a', name: 'Work', color: '#000', visible: true, accessLevel: 2 }] })
    expect((await planTask('task-1', START, 'missing', 'label')).kind).toBe('error')
    auth.canWrite.mockReturnValue(false)
    expect((await planTask('task-1', START, 'cal-a', 'label')).kind).toBe('error')
    expect(createEvent).not.toHaveBeenCalled()
  })

  it('keeps labels added while the event was saving', async () => {
    let confirm!: (event: CalendarEvent) => void
    createEvent.mockImplementation(() => new Promise((resolve) => { confirm = resolve }))
    const pending = planTask('task-1', START, 'cal-a', 'label')
    useTaskStore.setState({ tasks: [task({ categories: ['Work', 'Urgent'], updated_at: new Date('2026-11-15T00:00:00Z') })] })
    confirm({ id: 'server-item', uid: 'temp-uid' } as CalendarEvent)
    await pending
    expect(updateTask).toHaveBeenCalledExactlyOnceWith('task-1', { categories: ['Work', 'Urgent', SCHEDULED_LABEL] })
  })

  it('does not delete a task that was edited while the event was saving', async () => {
    let confirm!: (event: CalendarEvent) => void
    createEvent.mockImplementation(() => new Promise((resolve) => { confirm = resolve }))
    const pending = planTask('task-1', START, 'cal-a', 'delete')
    useTaskStore.setState({ tasks: [task({ description: 'Newer notes', updated_at: new Date('2026-11-15T00:00:00Z') })] })
    confirm({ id: 'server-item', uid: 'temp-uid' } as CalendarEvent)
    const result = await pending
    expect(result).toEqual({ kind: 'done', code: 'addedTaskEdited', title: 'Write report', slot: SLOT })
    expect(deleteTask).not.toHaveBeenCalled()
  })

  it('does not change the task after an account switch', async () => {
    let confirm!: (event: CalendarEvent) => void
    createEvent.mockImplementation(() => new Promise((resolve) => { confirm = resolve }))
    const pending = planTask('task-1', START, 'cal-a', 'complete')
    bumpAccountEpoch()
    confirm({ id: 'server-item', uid: 'temp-uid' } as CalendarEvent)
    expect((await pending).kind).toBe('error')
    expect(updateTask).not.toHaveBeenCalled()
  })

  it('ignores a second placement of the same task while the first is saving', async () => {
    let confirm!: (event: CalendarEvent) => void
    createEvent.mockImplementation(() => new Promise((resolve) => { confirm = resolve }))
    const first = planTask('task-1', START, 'cal-a', 'label')
    expect((await planTask('task-1', START, 'cal-a', 'label')).kind).toBe('error')
    confirm({ id: 'server-item', uid: 'temp-uid' } as CalendarEvent)
    await first
    expect(createEvent).toHaveBeenCalledTimes(1)
  })

  it('reports a task update failure after the event was added', async () => {
    updateTask.mockRejectedValue(new Error('read-only'))
    const result = await planTask('task-1', START, 'cal-a', 'complete')
    expect(result).toEqual({ kind: 'error', code: 'addedTaskNotUpdated', title: 'Write report' })
  })

  it('does not delete a task whose uncopied fields changed without a new LAST-MODIFIED', async () => {
    let confirm!: (event: CalendarEvent) => void
    createEvent.mockImplementation(() => new Promise((resolve) => { confirm = resolve }))
    const pending = planTask('task-1', START, 'cal-a', 'delete')
    useTaskStore.setState({ tasks: [task({ due_date: new Date('2026-11-20T00:00:00Z'), priority: 'low', unknownProperties: ['X-ALARM:1'] })] })
    confirm({ id: 'server-item', uid: 'temp-uid' } as CalendarEvent)
    expect(await pending).toEqual({ kind: 'done', code: 'addedTaskEdited', title: 'Write report', slot: SLOT })
    expect(deleteTask).not.toHaveBeenCalled()
  })

  it.each(['label', 'complete', 'delete'] as const)('reports a refused task change as a failure (%s)', async (disposition) => {
    updateTask.mockResolvedValue(false)
    deleteTask.mockResolvedValue(false)
    const result = await planTask('task-1', START, 'cal-a', disposition)
    expect(result).toEqual({ kind: 'error', code: 'addedTaskNotUpdated', title: 'Write report' })
  })

  it('says when the task change is only queued', async () => {
    updateTask.mockResolvedValue('queued')
    const result = await planTask('task-1', START, 'cal-a', 'complete')
    expect(result).toMatchObject({ kind: 'done', code: 'added', disposition: 'complete', taskChangeQueued: true })
  })

  it.each([[10, '09:10'], [60, '10:00'], [95, '10:35']])('uses the chosen event length of %i minutes', async (minutes, end) => {
    await planTask('task-1', START, 'cal-a', 'label', minutes)
    expect(createEvent).toHaveBeenCalledWith(expect.objectContaining({ endDate: new Date(`2026-11-16T${end}:00Z`) }))
  })

  it('falls back to 30 minutes for an invalid length', async () => {
    await planTask('task-1', START, 'cal-a', 'label', 0)
    expect(createEvent).toHaveBeenCalledWith(expect.objectContaining({ endDate: new Date('2026-11-16T09:30:00Z') }))
  })
})

describe('Planning date labels', () => {
  const now = new Date(2026, 10, 16, 15) // Monday afternoon, local time

  it.each([
    [new Date(2026, 10, 16), { when: 'today', date: '' }],
    [new Date(2026, 10, 17, 23, 59), { when: 'tomorrow', date: '' }],
    [new Date(2026, 10, 15), { when: 'yesterday', date: '' }],
    [new Date(2026, 10, 20), { when: 'on', date: 'Fri' }],
    [new Date(2026, 10, 22), { when: 'on', date: 'Sun' }],
    [new Date(2026, 10, 23), { when: 'on', date: 'Nov 23' }],
    [new Date(2026, 10, 10), { when: 'on', date: 'Nov 10' }],
  ])('labels a deadline of %s as %o', (due, label) => {
    expect(planDue(due, 'en-US', now)).toEqual(label)
  })

  it('formats the placed slot in the event zone, the chosen clock and the language', () => {
    const end = new Date('2026-11-16T09:30:00Z')
    expect(formatPlacedSlot(START, end, '24h', 'UTC', 'en-US')).toBe('Mon 09:00–09:30')
    expect(formatPlacedSlot(START, end, '12h', 'UTC', 'en-US')).toBe('Mon 9:00 AM–9:30 AM')
    expect(formatPlacedSlot(START, end, '24h', 'Pacific/Auckland', 'en-US')).toBe('Mon 22:00–22:30')
    // Exact non-English output depends on the runtime's CLDR data; the weekday must be German.
    expect(formatPlacedSlot(START, end, '24h', 'UTC', 'de')).toMatch(/^Mo\.? /)
  })
})

describe('plannableCalendars and Birthdays calendars', () => {
  it('offers neither the active nor a retired Birthdays calendar, but an ordinary "Birthdays" calendar', async () => {
    const { plannableCalendars } = await import('../plan-task')
    const { getAccountEpoch } = await import('@/app/lib/account-epoch')
    const { useBirthdayMarkerStore } = await import('@/app/lib/birthday-calendar/markers')
    const { useEtebaseStore } = await import('@/app/stores/use-etebase-store')
    useEtebaseStore.setState({ accountFingerprint: 'fp-a' } as never)
    useCalendarListStore.setState({
      calendars: [
        { id: 'cal-a', name: 'Personal', color: '#10b981', visible: true, accessLevel: 2 },
        { id: 'bday-1', name: 'Birthdays', color: '#f59e0b', visible: true, accessLevel: 1 },
        { id: 'bday-old', name: 'Birthdays', color: '#f59e0b', visible: true, accessLevel: 1 },
        { id: 'cal-named', name: 'Birthdays', color: '#ef4444', visible: true, accessLevel: 1 },
      ],
    })
    useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: 'fp-a', activeIds: ['bday-1'], retiredIds: ['bday-old'] } })
    expect(plannableCalendars().map((calendar) => calendar.id)).toEqual(['cal-a', 'cal-named'])
    useBirthdayMarkerStore.setState({ snapshot: null })
  })
})

describe('planTaskMessage', () => {
  function translator(locale: 'en' | 'de' | 'it') {
    const messages = { en, de, it: itMessages }[locale]
    return createTranslator({ locale, messages, namespace: 'CalendarViewsPlanning' }) as unknown as Parameters<typeof planTaskMessage>[1]
  }
  const now = new Date(2026, 10, 16, 8) // Monday morning, local time

  it('keeps the English wording', async () => {
    const t = translator('en')
    const added = (disposition: 'label' | 'complete' | 'delete', due: Date | null = null, taskChangeQueued = false) =>
      planTaskMessage({ kind: 'done', code: 'added', title: 'Write report', slot: SLOT, disposition, due, taskChangeQueued }, t, 'en-US', now)
    expect(added('label')).toBe('Added Mon 09:00–09:30 to Personal. Task still open.')
    expect(added('label', new Date(2026, 10, 20))).toBe('Added Mon 09:00–09:30 to Personal. Task still open, due Fri.')
    expect(added('label', new Date(2026, 10, 16))).toBe('Added Mon 09:00–09:30 to Personal. Task still open, due today.')
    expect(added('complete', null, true)).toBe('Added Mon 09:00–09:30 to Personal. Task marked completed. The task change will sync when you are back online.')
    expect(added('delete')).toBe('Added Mon 09:00–09:30 to Personal. Task deleted.')
    expect(planTaskMessage({ kind: 'done', code: 'addedOffline', title: 'Write report', slot: SLOT }, t, 'en-US'))
      .toBe('Added Mon 09:00–09:30 to Personal. Queued to sync; the task was left unchanged.')
    expect(planTaskMessage({ kind: 'done', code: 'addedTaskEdited', title: 'Write report', slot: { ...SLOT, calendar: '' } }, t, 'en-US'))
      .toBe('Added Mon 09:00–09:30 to the calendar. The task was not changed because it was edited meanwhile.')
    expect(planTaskMessage({ kind: 'error', code: 'addedTaskNotUpdated', title: 'Write report' }, t))
      .toBe('Added “Write report” to the calendar, but the task could not be updated.')
    expect(planTaskMessage({ kind: 'error', code: 'recurring' }, t)).toBe('Repeating tasks can’t be planned yet.')
    expect(planTaskMessage({ kind: 'error', code: 'maybeNotSaved' }, t))
      .toBe('The event may not have been saved. Check the calendar before trying again. The task was not changed.')
  })

  it('translates every result, with the slot and deadline in the app language', async () => {
    const tDe = translator('de')
    expect(planTaskMessage({ kind: 'done', code: 'added', title: 'Bericht', slot: SLOT, disposition: 'label', due: new Date(2026, 10, 17), taskChangeQueued: false }, tDe, 'de', now))
      .toBe(`Termin am ${formatPlacedSlot(SLOT.start, SLOT.end, '24h', 'UTC', 'de')} zu „Personal“ hinzugefügt. Aufgabe bleibt offen, morgen fällig.`)
    expect(planTaskMessage({ kind: 'error', code: 'readOnlyList' }, tDe)).toBe('Diese Aufgabenliste ist schreibgeschützt.')
    const tIt = translator('it')
    expect(planTaskMessage({ kind: 'done', code: 'added', title: 'Relazione', slot: SLOT, disposition: 'complete', due: null, taskChangeQueued: false }, tIt, 'it', now))
      .toBe(`Evento aggiunto a «Personal»: ${formatPlacedSlot(SLOT.start, SLOT.end, '24h', 'UTC', 'it')}. Attività contrassegnata come completata.`)
  })
})
