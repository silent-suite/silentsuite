import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTranslator } from 'next-intl'
import en from '@/messages/en.json'
import de from '@/messages/de.json'
import type { CalendarEvent, Task } from '@silentsuite/core'
import { bumpAccountEpoch } from '@/app/lib/account-epoch'
import { CalendarSaveError, useCalendarStore } from '@/app/stores/use-calendar-store'
import { useCalendarListStore } from '@/app/stores/use-calendar-list-store'
import { useTaskListStore } from '@/app/stores/use-task-list-store'
import { useTaskStore } from '@/app/stores/use-task-store'
import { planTask, planTaskMessage, SCHEDULED_LABEL } from '../plan-task'

const auth = vi.hoisted(() => ({ canWrite: vi.fn(() => true) }))
vi.mock('@/app/stores/use-auth-store', () => ({ useAuthStore: { getState: () => ({ canWrite: auth.canWrite }) } }))

const START = new Date('2026-11-16T09:00:00Z')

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
    await planTask('task-1', START, 'cal-a', 'complete')
    expect(updateTask).toHaveBeenCalledExactlyOnceWith('task-1', { completed: true, status: 'completed', percent_complete: 100 })
  })

  it('deletes the task only after the event is acknowledged', async () => {
    await planTask('task-1', START, 'cal-a', 'delete')
    expect(createEvent.mock.invocationCallOrder[0]).toBeLessThan(deleteTask.mock.invocationCallOrder[0]!)
    expect(deleteTask).toHaveBeenCalledExactlyOnceWith('task-1')
  })

  it.each(['label', 'complete', 'delete'] as const)('leaves the task untouched when the event is only queued offline (%s)', async (disposition) => {
    createEvent.mockResolvedValue({ id: 'temp-uid', uid: 'temp-uid' })
    const result = await planTask('task-1', START, 'cal-a', disposition)
    expect(result).toEqual({ kind: 'done', code: 'addedOffline', title: 'Write report' })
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
    expect(result).toEqual({ kind: 'done', code: 'addedTaskEdited', title: 'Write report' })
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
    expect(await pending).toEqual({ kind: 'done', code: 'addedTaskEdited', title: 'Write report' })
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
    expect(result).toEqual({ kind: 'done', code: 'added', title: 'Write report', disposition: 'complete', taskChangeQueued: true })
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
  function translator(locale: 'en' | 'de') {
    const messages = locale === 'en' ? en : de
    return createTranslator({ locale, messages, namespace: 'CalendarViewsPlanning' }) as unknown as Parameters<typeof planTaskMessage>[1]
  }

  it('keeps the English wording', async () => {
    const t = translator('en')
    expect(planTaskMessage({ kind: 'done', code: 'added', title: 'Write report', disposition: 'label', taskChangeQueued: true }, t))
      .toBe('Added “Write report” to the calendar. The task is labelled “Scheduled”. The task change will sync when you are back online.')
    expect(planTaskMessage({ kind: 'done', code: 'added', title: 'Write report', disposition: 'delete', taskChangeQueued: false }, t))
      .toBe('Added “Write report” to the calendar. The task was deleted.')
    expect(planTaskMessage({ kind: 'done', code: 'addedOffline', title: 'Write report' }, t))
      .toBe('Added “Write report” to the calendar. It will sync when you are back online; the task was left unchanged.')
    expect(planTaskMessage({ kind: 'error', code: 'recurring' }, t)).toBe('Repeating tasks can’t be planned yet.')
    expect(planTaskMessage({ kind: 'error', code: 'maybeNotSaved' }, t))
      .toBe('The event may not have been saved. Check the calendar before trying again. The task was not changed.')
  })

  it('translates every result and keeps the label name untranslated', async () => {
    const t = translator('de')
    expect(planTaskMessage({ kind: 'done', code: 'added', title: 'Bericht', disposition: 'label', taskChangeQueued: false }, t))
      .toBe('„Bericht“ wurde zum Kalender hinzugefügt. Die Aufgabe hat das Label „Scheduled“.')
    expect(planTaskMessage({ kind: 'error', code: 'readOnlyList' }, t)).toBe('Diese Aufgabenliste ist schreibgeschützt.')
  })
})
