import type { Task } from '@silentsuite/core'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { canWriteCollection, findItemCollection } from '@/app/lib/collection-access'
import { selectManagedBirthdayCalendarIds, useBirthdayMarkerStore } from '@/app/lib/birthday-calendar/markers'
import { formatDateForInputInZone, formatTimeForInputInZone, instantFromWallClock, partsInZone, resolveUserTimezone } from '@/app/lib/tz'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { CalendarSaveError, useCalendarStore } from '@/app/stores/use-calendar-store'
import { shownCalendars } from '@/app/lib/birthday-calendar/shown'
import { isValidPlanningDuration, PLANNING_DURATION_DEFAULT, PLANNING_DURATION_MAX, PLANNING_DURATION_MIN, type PlanningDisposition } from '@/app/stores/use-experimental-store'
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

/** Why a task cannot be placed, or null when it can. */
export function planBlockReason(task: Task): string | null {
  if (!isOpenTask(task)) return 'Only open tasks can be planned.'
  if (isRecurringTask(task)) return 'Repeating tasks can’t be planned yet.'
  const list = findItemCollection(useTaskListStore.getState().lists, task.listId)
  if (!canWriteCollection(list)) return 'This task list is read-only.'
  return null
}

/** Calendars an event can be planned into: writable and not app-managed (Birthdays). */
export function plannableCalendars() {
  const managed = selectManagedBirthdayCalendarIds(
    useBirthdayMarkerStore.getState().snapshot, getAccountEpoch(), useEtebaseStore.getState().accountFingerprint)
  return shownCalendars().filter((c) => canWriteCollection(c) && !managed.includes(c.id))
}

export type PlanTaskResult =
  /** `hidesTask`: the task got the Scheduled label, so the default Planning filter now hides it. */
  | { kind: 'done'; message: string; title: string; hidesTask?: boolean }
  | { kind: 'error'; message: string }

const WEEKDAY: Intl.DateTimeFormatOptions = { weekday: 'short' }

function localDayDiff(date: Date, now: Date): number {
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  return Math.round((day.getTime() - today.getTime()) / 86_400_000)
}

/** Short due-date label for Planning: "today", "tomorrow", "Fri" within the coming week, else "Dec 12". */
export function formatPlanDue(due: Date, now: Date = new Date()): string {
  const diff = localDayDiff(due, now)
  if (diff === 0) return 'today'
  if (diff === 1) return 'tomorrow'
  if (diff === -1) return 'yesterday'
  if (diff > 1 && diff < 7) return due.toLocaleDateString('en-US', WEEKDAY)
  return due.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

export function isOverdue(due: Date, now: Date = new Date()): boolean {
  return localDayDiff(due, now) < 0
}

/** "Wed 10:00–10:30" in the zone and clock format the event was created with. */
export function formatPlacedSlot(start: Date, end: Date, timeFormat: string, timeZone: string): string {
  const time = (date: Date) => date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: timeFormat !== '24h', timeZone })
  return `${start.toLocaleDateString('en-US', { ...WEEKDAY, timeZone })} ${time(start)}–${time(end)}`
}

export const PLAN_DURATION_ERROR = `Enter a whole number of minutes from ${PLANNING_DURATION_MIN} to ${PLANNING_DURATION_MAX}.`

/** Minutes typed into the Place form, or null when they are not a valid length. */
export function parsePlanDuration(text: string): number | null {
  const minutes = Number(text)
  return text.trim() !== '' && isValidPlanningDuration(minutes) ? minutes : null
}

const pad = (n: number) => String(n).padStart(2, '0')

/**
 * Where the Place form starts, as `<input type="date">`/`<input type="time">` values in the
 * calendar's time zone: the next full hour when the week on screen contains today,
 * otherwise 09:00 on the week's first day.
 */
export function defaultPlaceSlot(weekStart: Date, timeZone: string, now: Date = new Date()): { date: string; time: string } {
  const days = Array.from({ length: 7 }, (_, i) => {
    const day = new Date(weekStart.getFullYear(), weekStart.getMonth(), weekStart.getDate() + i)
    return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`
  })
  const today = formatDateForInputInZone(now, timeZone)
  if (!days.includes(today)) return { date: days[0], time: '09:00' }
  // The next local full hour (after 23:00, midnight on the next day). Clock changes can skip or
  // repeat local times, so each candidate is shown as the instant it resolves to and accepted only
  // if Add would read it back as a time after now; clock changes are at most a few hours.
  const p = partsInZone(now, timeZone)
  let slot = { date: '', time: '' }
  for (let hours = 1; hours <= 4; hours++) {
    const wall = new Date(Date.UTC(p.year, p.month - 1, p.day, p.hour + hours))
    const candidate = instantFromWallClock(wall.getUTCFullYear(), wall.getUTCMonth() + 1, wall.getUTCDate(), wall.getUTCHours(), 0, timeZone)
    slot = { date: formatDateForInputInZone(candidate, timeZone), time: formatTimeForInputInZone(candidate, timeZone) }
    const start = placeSlotStart(slot.date, slot.time, timeZone)
    if (start && start.getTime() > now.getTime()) break
  }
  return slot
}

/** The instant a date and time typed into the Place form mean in the calendar's time zone, or null if incomplete. */
export function placeSlotStart(date: string, time: string, timeZone: string): Date | null {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  const t = /^(\d{2}):(\d{2})$/.exec(time)
  if (!d || !t) return null
  const [year, month, day, hour, minute] = [d[1], d[2], d[3], t[1], t[2]].map(Number)
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null
  try {
    return instantFromWallClock(year, month, day, hour, minute, timeZone)
  } catch {
    return null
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

function dispositionDone(task: Task, disposition: PlanningDisposition): string {
  if (disposition === 'complete') return 'Task marked completed.'
  if (disposition === 'delete') return 'Task deleted.'
  return task.due_date ? `Task still open, due ${formatPlanDue(new Date(task.due_date))}.` : 'Task still open.'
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
  if (inFlight.has(taskId)) return { kind: 'error', message: 'This task is already being added.' }
  const task = useTaskStore.getState().tasks.find((t) => t.id === taskId)
  if (!task) return { kind: 'error', message: 'This task no longer exists.' }
  if (!useAuthStore.getState().canWrite()) return { kind: 'error', message: 'Your account is currently read-only.' }
  const blocked = planBlockReason(task)
  if (blocked) return { kind: 'error', message: blocked }
  if (!plannableCalendars().some((c) => c.id === calendarId)) {
    return { kind: 'error', message: 'Choose a calendar you can add events to.' }
  }

  inFlight.add(taskId)
  const epoch = getAccountEpoch()
  try {
    const description = [task.description?.trim(), task.url?.trim()].filter(Boolean).join('\n\n')
    const end = new Date(start.getTime() + minutes * 60_000)
    const timezone = resolveUserTimezone(usePreferencesStore.getState().defaultTimezone)
    const calendarName = plannableCalendars().find((c) => c.id === calendarId)?.name
    const added = `Added ${formatPlacedSlot(start, end, usePreferencesStore.getState().timeFormat, timezone)} to ${calendarName || 'the calendar'}.`
    let created
    try {
      created = await useCalendarStore.getState().createEvent({
        title: task.title,
        description: description || undefined,
        location: task.location?.trim() || undefined,
        categories: (task.categories ?? []).filter((c) => c.toLowerCase() !== SCHEDULED_LABEL.toLowerCase()),
        startDate: start,
        endDate: end,
        timezone,
        calendarId,
      })
    } catch (err) {
      if (err instanceof CalendarSaveError && err.unconfirmed) {
        return { kind: 'error', message: 'The event may not have been saved. Check the calendar before trying again. The task was not changed.' }
      }
      return { kind: 'error', message: 'Could not add the event. The task was not changed.' }
    }

    // An acknowledged create carries the server item id; a create held in the offline queue keeps
    // its temporary id, which is also its UID. Only an acknowledged event may change the task.
    if (created.id === created.uid) {
      return { kind: 'done', title: task.title, message: `${added} Queued to sync; the task was left unchanged.` }
    }
    if (!isCurrentAccountEpoch(epoch)) return { kind: 'error', message: 'The account changed; the task was not changed.' }
    // Re-check: the task or its list may have changed while the event was saving.
    const current = useTaskStore.getState().tasks.find((t) => t.id === taskId)
    const unchanged = !!current && sameTask(task, current)
    // Labelling and completing act on the current task, so newer labels survive. Deleting would
    // lose anything edited since the event was copied, so it needs the task exactly as copied.
    if (!current || planBlockReason(current) || !useAuthStore.getState().canWrite() || (disposition === 'delete' && !unchanged)) {
      return { kind: 'done', title: task.title, message: `${added} The task was not changed because it was edited meanwhile.` }
    }
    let outcome: TaskSyncOutcome
    try {
      outcome = await disposeTask(current, disposition)
    } catch {
      outcome = false
    }
    if (outcome === false) {
      return { kind: 'error', message: `Added \u201c${task.title}\u201d to the calendar, but the task could not be updated.` }
    }
    const pendingSync = outcome === 'queued' ? ' The task change will sync when you are back online.' : ''
    return { kind: 'done', title: task.title, message: `${added} ${dispositionDone(current, disposition)}${pendingSync}`, hidesTask: disposition === 'label' }
  } finally {
    inFlight.delete(taskId)
  }
}
