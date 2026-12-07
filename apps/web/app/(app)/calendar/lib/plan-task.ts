import type { Task } from '@silentsuite/core'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { canWriteCollection, findItemCollection } from '@/app/lib/collection-access'
import { selectManagedBirthdayCalendarIds, useBirthdayMarkerStore } from '@/app/lib/birthday-calendar/markers'
import { resolveUserTimezone } from '@/app/lib/tz'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { CalendarSaveError, useCalendarStore } from '@/app/stores/use-calendar-store'
import { shownCalendars } from '@/app/lib/birthday-calendar/shown'
import { isValidPlanningDuration, PLANNING_DURATION_DEFAULT, type PlanningDisposition } from '@/app/stores/use-experimental-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { useTaskListStore } from '@/app/stores/use-task-list-store'
import { useTaskStore, type TaskSyncOutcome } from '@/app/stores/use-task-store'

/** Written as a task category; a fixed string so the filter works in every language. */
export const SCHEDULED_LABEL = 'Scheduled'
/** MIME type carrying a task id while it is dragged onto the calendar. */
export const TASK_DRAG_TYPE = 'application/x-silentsuite-task'

const RECURRENCE_LINE = /^(RRULE|RDATE|EXDATE|RECURRENCE-ID)[;:]/i

export function isRecurringTask(task: Task): boolean {
  return (task.unknownProperties ?? []).some((line) => RECURRENCE_LINE.test(line))
}

export function isOpenTask(task: Task): boolean {
  return !task.completed && task.status !== 'completed' && task.status !== 'cancelled'
}

export function hasScheduledLabel(task: Task): boolean {
  return (task.categories ?? []).some((c) => c.toLowerCase() === SCHEDULED_LABEL.toLowerCase())
}

/** A CalendarViewsPlanning.blocked message key. */
export type PlanBlockReason = 'notOpen' | 'recurring' | 'readOnlyList'

/** Why a task cannot be placed, or null when it can. */
export function planBlockReason(task: Task): PlanBlockReason | null {
  if (!isOpenTask(task)) return 'notOpen'
  if (isRecurringTask(task)) return 'recurring'
  const list = findItemCollection(useTaskListStore.getState().lists, task.listId)
  if (!canWriteCollection(list)) return 'readOnlyList'
  return null
}

/** Calendars an event can be planned into: writable and not app-managed (Birthdays). */
export function plannableCalendars() {
  const managed = selectManagedBirthdayCalendarIds(
    useBirthdayMarkerStore.getState().snapshot, getAccountEpoch(), useEtebaseStore.getState().accountFingerprint)
  return shownCalendars().filter((c) => canWriteCollection(c) && !managed.includes(c.id))
}

/**
 * The outcome as CalendarViewsPlanning message codes, translated where it is shown
 * (see planTaskMessage). `title` is the task title for messages that name it.
 */
export type PlanTaskResult =
  | { kind: 'done'; code: 'addedOffline' | 'addedTaskEdited'; title: string }
  | { kind: 'done'; code: 'added'; title: string; disposition: PlanningDisposition; taskChangeQueued: boolean }
  | { kind: 'error'; code: 'addedTaskNotUpdated'; title: string }
  | { kind: 'error'; code: PlanBlockReason }
  | { kind: 'error'; code: 'inFlight' | 'missing' | 'readOnlyAccount' | 'noCalendar' | 'maybeNotSaved' | 'notAdded' | 'accountChanged' }

type PlanningTranslator = (key: string, values?: Record<string, string>) => string

const DISPOSITION_DONE = {
  label: 'results.labelled',
  complete: 'results.completed',
  delete: 'results.deleted',
} as const satisfies Record<PlanningDisposition, string>

/** Renders a planTask result with the CalendarViewsPlanning translator. */
export function planTaskMessage(result: PlanTaskResult, t: PlanningTranslator): string {
  switch (result.code) {
    case 'notOpen':
    case 'recurring':
    case 'readOnlyList':
      return t(`blocked.${result.code}`)
    case 'added': {
      const disposition = t(DISPOSITION_DONE[result.disposition], { label: SCHEDULED_LABEL })
      const queued = result.taskChangeQueued ? ` ${t('results.taskChangeQueued')}` : ''
      return `${t('results.added', { title: result.title })} ${disposition}${queued}`
    }
    case 'addedOffline':
    case 'addedTaskEdited':
    case 'addedTaskNotUpdated':
      return t(`results.${result.code}`, { title: result.title })
    default:
      return t(`results.${result.code}`)
  }
}

const inFlight = new Set<string>()

function disposeTask(task: Task, disposition: PlanningDisposition): Promise<TaskSyncOutcome> {
  const tasks = useTaskStore.getState()
  if (disposition === 'delete') return tasks.deleteTask(task.id)
  if (disposition === 'complete') {
    return tasks.updateTask(task.id, { completed: true, status: 'completed', percent_complete: 100 })
  }
  if (hasScheduledLabel(task)) return Promise.resolve('remote')
  return tasks.updateTask(task.id, { categories: [...(task.categories ?? []), SCHEDULED_LABEL] })
}

/** The whole task, not just the copied fields: a sync can change any of them without touching LAST-MODIFIED. */
function sameTask(copied: Task, current: Task): boolean {
  return copied === current || JSON.stringify(copied) === JSON.stringify(current)
}

/**
 * Creates an event of `durationMinutes` for the task at `start`, then, only once the server has confirmed the
 * event, applies the chosen disposition to the task. Any failure or offline-only save leaves the
 * task untouched.
 */
export async function planTask(
  taskId: string,
  start: Date,
  calendarId: string,
  disposition: PlanningDisposition,
  durationMinutes: number = PLANNING_DURATION_DEFAULT,
): Promise<PlanTaskResult> {
  const minutes = isValidPlanningDuration(durationMinutes) ? durationMinutes : PLANNING_DURATION_DEFAULT
  if (inFlight.has(taskId)) return { kind: 'error', code: 'inFlight' }
  const task = useTaskStore.getState().tasks.find((t) => t.id === taskId)
  if (!task) return { kind: 'error', code: 'missing' }
  if (!useAuthStore.getState().canWrite()) return { kind: 'error', code: 'readOnlyAccount' }
  const blocked = planBlockReason(task)
  if (blocked) return { kind: 'error', code: blocked }
  if (!plannableCalendars().some((c) => c.id === calendarId)) {
    return { kind: 'error', code: 'noCalendar' }
  }

  inFlight.add(taskId)
  const epoch = getAccountEpoch()
  try {
    const description = [task.description?.trim(), task.url?.trim()].filter(Boolean).join('\n\n')
    let created
    try {
      created = await useCalendarStore.getState().createEvent({
        title: task.title,
        description: description || undefined,
        location: task.location?.trim() || undefined,
        categories: (task.categories ?? []).filter((c) => c.toLowerCase() !== SCHEDULED_LABEL.toLowerCase()),
        startDate: start,
        endDate: new Date(start.getTime() + minutes * 60_000),
        timezone: resolveUserTimezone(usePreferencesStore.getState().defaultTimezone),
        calendarId,
      })
    } catch (err) {
      if (err instanceof CalendarSaveError && err.unconfirmed) {
        return { kind: 'error', code: 'maybeNotSaved' }
      }
      return { kind: 'error', code: 'notAdded' }
    }

    // An acknowledged create carries the server item id; a create held in the offline queue keeps
    // its temporary id, which is also its UID. Only an acknowledged event may change the task.
    if (created.id === created.uid) {
      return { kind: 'done', code: 'addedOffline', title: task.title }
    }
    if (!isCurrentAccountEpoch(epoch)) return { kind: 'error', code: 'accountChanged' }
    // Re-check: the task or its list may have changed while the event was saving.
    const current = useTaskStore.getState().tasks.find((t) => t.id === taskId)
    const unchanged = !!current && sameTask(task, current)
    // Labelling and completing act on the current task, so newer labels survive. Deleting would
    // lose anything edited since the event was copied, so it needs the task exactly as copied.
    if (!current || planBlockReason(current) || !useAuthStore.getState().canWrite() || (disposition === 'delete' && !unchanged)) {
      return { kind: 'done', code: 'addedTaskEdited', title: task.title }
    }
    let outcome: TaskSyncOutcome
    try {
      outcome = await disposeTask(current, disposition)
    } catch {
      outcome = false
    }
    if (outcome === false) {
      return { kind: 'error', code: 'addedTaskNotUpdated', title: task.title }
    }
    return { kind: 'done', code: 'added', title: task.title, disposition, taskChangeQueued: outcome === 'queued' }
  } finally {
    inFlight.delete(taskId)
  }
}
