'use client'

import { useCallback, useMemo, useState, useRef, useEffect } from 'react'
import { createPortal } from 'react-dom'
import { X, ChevronDown, ChevronRight, Calendar, Flag, WifiOff, TriangleAlert, Plus, AlignLeft, Pencil, List, Folder, Tag, MapPin, Link, BarChart3, CircleDot } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { LabelEditor, LabelChips } from '@/app/components/LabelEditor'
import { useTaskStore, type TaskSaveError } from '@/app/stores/use-task-store'
import { useDomainInitializing, useTaskListsLoading } from '@/app/hooks/use-domain-initializing'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useTaskListStore } from '@/app/stores/use-task-list-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { usePreferencesSyncStore } from '@/app/stores/use-preferences-sync-store'
import { formatDate } from '@/app/lib/date'
import { canWriteCollection, defaultWritableListId, findItemCollection } from '@/app/lib/collection-access'

import { PullToRefresh } from '@/app/components/PullToRefresh'
import { MobileCollectionSheet } from '@/app/components/MobileCollectionSheet'
import { EmptyState, TasksEmptyState } from '@/app/components/empty-state'
import { ConfirmDialog } from '@/app/components/confirm-dialog'
import { useFocusTrap } from '@/app/lib/use-focus-trap'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { useAndroidOverlayBack } from '@/app/lib/use-android-overlay-back'
import { ReportFailureLink } from '@/app/components/report-failure-link'
import { TaskDateInput } from './components/TaskDateInput'
import type { Task, TaskStatus, Priority } from '@silentsuite/core'

// ── Priority config ──

const PRIORITY_ORDER: Record<Priority, number> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
}

const PRIORITY_COLORS: Record<Priority, string> = {
  low: 'bg-success-100 text-success-800 dark:bg-success-500/30 dark:text-success-300',
  medium: 'bg-amber-100 text-amber-800 dark:bg-amber-500/30 dark:text-amber-300',
  high: 'bg-orange-100 text-orange-800 dark:bg-orange-500/30 dark:text-orange-300',
  urgent: 'bg-red-100 text-red-800 dark:bg-red-500/30 dark:text-red-300',
}

const PRIORITY_DOT_COLORS: Record<Priority, string> = {
  low: 'bg-success-500 dark:bg-success-400',
  medium: 'bg-amber-500 dark:bg-amber-400',
  high: 'bg-orange-500 dark:bg-orange-400',
  urgent: 'bg-red-500 dark:bg-red-400',
}

// TasksPage message keys.
const PRIORITY_LABELS: Record<Priority, string> = {
  low: 'priorityLow',
  medium: 'priorityMedium',
  high: 'priorityHigh',
  urgent: 'priorityUrgent',
}

const STATUS_LABELS: Record<TaskStatus, string> = {
  'needs-action': 'statusNeedsAction',
  'in-process': 'statusInProgress',
  completed: 'statusCompleted',
  cancelled: 'statusCancelled',
}

type Translate = ReturnType<typeof useTranslations>

const STATUS_OPTIONS: TaskStatus[] = ['needs-action', 'in-process', 'completed', 'cancelled']

// ── Helpers ──

/**
 * Calendar days from today to `date` in the browser's time zone (negative = past). The due
 * labels and the list headings both use this, so they cannot disagree about which day a task
 * is due. A date-only due date is stored as local midnight, so it keeps its own day; a timed
 * deadline counts on the local day it falls on. Rounding absorbs 23- and 25-hour DST days.
 */
function dueDayOffset(date: Date, now: Date = new Date()): number {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const due = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  return Math.round((due.getTime() - today.getTime()) / (1000 * 60 * 60 * 24))
}

/** Completed and cancelled tasks are closed: never overdue and never in a due-date heading. */
function isClosedTask(task: Task): boolean {
  return task.completed || task.status === 'completed' || task.status === 'cancelled'
}

// A closed task is never overdue: past dates show as a plain date in neutral text.
// "In Nd" stops at 6 so it matches the Next 7 days heading (today plus the next six days).
function formatDueDate(t: Translate, date: Date, closed = false, now: Date = new Date()): string {
  const diffDays = dueDayOffset(date, now)

  if (diffDays === 0) return t('today')
  if (diffDays === 1) return t('tomorrow')
  if (diffDays === -1) return t('yesterday')
  if (diffDays < -1 && !closed) return t('daysOverdue', { count: Math.abs(diffDays) })
  if (diffDays >= 2 && diffDays <= 6) return t('inDays', { count: diffDays })
  return formatDate(date, 'system', { month: 'short', day: 'numeric' })
}

function dueDateColor(date: Date, closed = false, now: Date = new Date()): string {
  if (closed) return 'text-[rgb(var(--muted))]'
  const diffDays = dueDayOffset(date, now)

  if (diffDays < 0) return 'text-red-400'
  if (diffDays === 0) return 'text-amber-400'
  return 'text-[rgb(var(--muted))]'
}

function dateInputValue(date: Date | null | undefined): string {
  return date
    ? `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    : ''
}

function parseDateInput(value: string): Date | null {
  if (!value) return null
  const [y, m, d] = value.split('-').map(Number)
  return new Date(y!, m! - 1, d!)
}

function normalizeTaskProgress(status: TaskStatus, percent: number): { completed: boolean; percent_complete: number } {
  if (status === 'completed') return { completed: true, percent_complete: 100 }
  return { completed: false, percent_complete: Math.max(0, Math.min(99, Math.round(percent))) }
}

/**
 * The outcome shown beside a kept draft. Only a create that was never sent is reported as
 * unsaved; anything else may already exist remotely, so it is never called absent.
 */
function createFailureMessage(t: Translate, err: unknown): string {
  const neverSent = err instanceof Error && err.name === 'TaskSaveError' && (err as TaskSaveError).unconfirmed === false
  return neverSent ? t('createNotSaved') : t('createUnconfirmed')
}

function sortTasks(tasks: Task[]): Task[] {
  return [...tasks].sort((a, b) => {
    // Incomplete first
    if (a.completed !== b.completed) return a.completed ? 1 : -1
    // By due date (earliest first, null last)
    if (a.due_date !== b.due_date) {
      if (!a.due_date) return 1
      if (!b.due_date) return -1
      const diff = a.due_date.getTime() - b.due_date.getTime()
      if (diff !== 0) return diff
    }
    // By priority (urgent > high > medium > low)
    return PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority]
  })
}

// ── Due-date headings ──

type TaskGroupKey = 'overdue' | 'today' | 'next7' | 'later' | 'none' | 'completed' | 'cancelled'

// Overdue sits above Today so missed work is seen first. Next 7 days is today plus the next six
// local dates, so its heading holds days 1–6 (day 0 is Today). Completed and Cancelled come last,
// each under its own heading that can be collapsed, so closed tasks stay reachable without
// counting as due.
const TASK_GROUPS: readonly TaskGroupKey[] = ['overdue', 'today', 'next7', 'later', 'none', 'completed', 'cancelled']

// A cancelled task was not done, so it never counts as completed.
function taskGroupKey(task: Task, now: Date): TaskGroupKey {
  if (task.status === 'cancelled') return 'cancelled'
  if (isClosedTask(task)) return 'completed'
  if (!task.due_date) return 'none'
  const offset = dueDayOffset(task.due_date, now)
  if (offset < 0) return 'overdue'
  if (offset === 0) return 'today'
  if (offset <= 6) return 'next7'
  return 'later'
}

/** Splits already-sorted tasks into the non-empty headings, keeping their order inside each. */
function groupTasksByDue(tasks: Task[], now: Date) {
  const byKey = new Map<TaskGroupKey, Task[]>()
  for (const task of tasks) {
    const key = taskGroupKey(task, now)
    const group = byKey.get(key)
    if (group) group.push(task)
    else byKey.set(key, [task])
  }
  return TASK_GROUPS.flatMap(key => {
    const groupTasks = byKey.get(key)
    return groupTasks ? [{ key, tasks: groupTasks }] : []
  })
}

/**
 * The current time, refreshed just after each local midnight so headings and due labels move
 * to the new day while the page stays open. A timer delayed by sleep fires on wake.
 */
function useLocalNow(): Date {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
    const id = window.setTimeout(() => setNow(new Date()), nextMidnight.getTime() - Date.now() + 1000)
    return () => window.clearTimeout(id)
  }, [now])
  return now
}

// Whether Completed and Cancelled are open is a synced preference. Quick toggles send one save,
// a second after the last one; a save that fails or is overtaken changes nothing here, as the
// choice is already kept in this browser and goes out with the next save.
let sectionSaveTimer: ReturnType<typeof setTimeout> | null = null

function saveTaskSectionsSoon() {
  if (sectionSaveTimer) clearTimeout(sectionSaveTimer)
  sectionSaveTimer = setTimeout(() => {
    sectionSaveTimer = null
    usePreferencesSyncStore.getState().pushNow().catch(() => {})
  }, 1000)
}

// ── TaskQuickAdd ──

/** Local calendar day `offset` days from now, as an ISO day. */
function localIsoDay(offset: number): string {
  const now = new Date()
  return dateInputValue(new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset))
}

/**
 * Optional due date for quick add: a Due menu with Today, Tomorrow and Choose date.
 * Today and Tomorrow resolve to a real local day when picked and the button shows that day,
 * so the saved date is the one on screen. Choose date shows the editor's typed date field.
 * `value` follows TaskDateInput: '' no date, an ISO day, or null while the typed text is invalid.
 */
function QuickDueControl({
  value,
  onChange,
  typing,
  onTypingChange,
  disabled,
  readOnly,
}: {
  value: string | null
  onChange: (isoDate: string | null) => void
  typing: boolean
  onTypingChange: (typing: boolean) => void
  disabled: boolean
  readOnly: boolean
}) {
  const t = useTranslations('TasksPage')
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const itemsRef = useRef<(HTMLButtonElement | null)[]>([])

  useEffect(() => {
    if (!open) return
    function handleClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handleClick)
    requestAnimationFrame(() => itemsRef.current[0]?.focus())
    return () => document.removeEventListener('mousedown', handleClick)
  }, [open])

  // A save in flight or a read-only list closes the menu, so a pick cannot land mid-save.
  useEffect(() => {
    if (disabled || readOnly) setOpen(false)
  }, [disabled, readOnly])

  const close = () => {
    setOpen(false)
    buttonRef.current?.focus()
  }

  const pick = (offset: number) => {
    onChange(localIsoDay(offset))
    onTypingChange(false)
    close()
  }

  const chooseDate = () => {
    setOpen(false)
    onTypingChange(true)
    requestAnimationFrame(() => ref.current?.querySelector<HTMLInputElement>('input')?.focus())
  }

  const clear = () => {
    onChange('')
    onTypingChange(false)
    requestAnimationFrame(() => buttonRef.current?.focus())
  }

  const handleMenuKeyDown = (e: React.KeyboardEvent) => {
    const items = itemsRef.current.filter(Boolean) as HTMLElement[]
    const idx = items.indexOf(document.activeElement as HTMLElement)
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      items[(idx + 1) % items.length]?.focus()
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      items[(idx - 1 + items.length) % items.length]?.focus()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      close()
    }
  }

  const controlClass = 'rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-emerald-500 disabled:opacity-40 disabled:cursor-not-allowed'
  const clearButton = (
    <button
      type="button"
      onClick={clear}
      disabled={disabled || readOnly}
      aria-label={t('removeDueDate')}
      className="flex shrink-0 items-center justify-center rounded-md p-1 max-md:min-h-[44px] max-md:min-w-[44px] text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-emerald-500 disabled:opacity-40"
    >
      <X className="h-4 w-4" />
    </button>
  )

  if (typing) {
    // Below md a set or typed date takes its own line so the title keeps the row's width.
    return (
      <div ref={ref} className="flex shrink-0 items-start gap-1 max-md:order-last max-md:basis-full">
        <TaskDateInput
          value={value}
          onChange={onChange}
          aria-label={t('dueDate')}
          readOnly={readOnly}
          containerClassName="max-md:flex-1"
          className={`${controlClass} w-32 max-md:w-full px-3 py-2 max-md:min-h-[44px] placeholder:text-[rgb(var(--muted))]`}
        />
        <span className="flex max-md:min-h-[44px] md:h-[38px] items-center">{clearButton}</span>
      </div>
    )
  }

  const day = value ? parseDateInput(value)! : null
  const label = day ? t('dueOn', { date: formatDate(day, 'system', { weekday: 'short', month: 'short', day: 'numeric' }) }) : t('due')

  return (
    <div
      ref={ref}
      className={`relative flex shrink-0 items-center gap-1 ${day ? 'max-md:order-last max-md:basis-full' : ''}`}
      // Focus moving to another element outside the control (Tab or Shift+Tab, from a menu item
      // or the trigger) closes the menu; moves between the trigger and its items keep it open.
      // A blur with no new target (Safari does not focus a clicked button) is left to the
      // outside-mousedown handler, so a click on the trigger or an item still lands.
      onBlur={(e) => {
        const next = e.relatedTarget as Node | null
        if (next && !e.currentTarget.contains(next)) setOpen(false)
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        disabled={disabled || readOnly}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        className={`${controlClass} flex items-center gap-1.5 whitespace-nowrap px-3 py-2 max-md:min-h-[44px] max-md:min-w-[44px] max-md:justify-center ${disabled || readOnly ? '' : 'hover:bg-[rgb(var(--background))]'}`}
      >
        <Calendar className="h-4 w-4 shrink-0 text-[rgb(var(--muted))]" aria-hidden="true" />
        {/* Below md an unset Due is the icon alone, so the title keeps the row's width. */}
        <span className={day ? undefined : 'max-md:hidden'}>{label}</span>
      </button>
      {value && clearButton}
      {open && (
        <div
          role="menu"
          aria-label={t('dueDate')}
          onKeyDown={handleMenuKeyDown}
          className="absolute right-0 top-full z-[100] mt-1 w-40 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--background))] py-1 shadow-lg"
        >
          {[
            { label: t('today'), onSelect: () => pick(0) },
            { label: t('tomorrow'), onSelect: () => pick(1) },
            { label: t('chooseDate'), onSelect: chooseDate },
          ].map((item, i) => (
            <button
              key={item.label}
              ref={(el) => { itemsRef.current[i] = el }}
              type="button"
              role="menuitem"
              tabIndex={-1}
              onClick={item.onSelect}
              className="flex w-full items-center px-3 py-2 max-md:min-h-[44px] text-sm text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] focus:bg-[rgb(var(--surface))] focus:outline-none"
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function TaskQuickAdd() {
  const t = useTranslations('TasksWorkspace')
  const tp = useTranslations('TasksPage')
  const [title, setTitle] = useState('')
  // Optional due date ('' none, ISO day, or null while a typed date is invalid); kept with the title on failure.
  const [dueDate, setDueDate] = useState<string | null>('')
  const [typingDue, setTypingDue] = useState(false)
  // The submitted title stays, read-only, until its create settles.
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const createTask = useTaskStore((s) => s.createTask)
  const canWriteAccount = useAuthStore((s) => s.canWrite())
  const taskLists = useTaskListStore((s) => s.lists)
  const activeListId = useTaskListStore((s) => s.activeListId)
  const inputRef = useRef<HTMLInputElement>(null)
  // Until the real lists arrive, writability is unknown: say "Loading…", not "Read-only mode".
  const listsLoading = useTaskListsLoading(taskLists)

  // A new task never goes to a list shared read-only.
  const defaultListId = useMemo(() => defaultWritableListId(taskLists, activeListId), [activeListId, taskLists])
  const canWrite = canWriteAccount && defaultListId !== undefined
  const readOnlyTitle = listsLoading ? undefined : !canWriteAccount ? tp('subscriptionRequired') : tp('listReadOnly')

  const handleSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault()
      // An invalid typed date blocks the save; the field already says which format it needs.
      if (pending || !canWrite || dueDate === null) return
      const trimmed = title.trim()
      if (!trimmed) return
      setPending(true)
      setError(null)
      try {
        const due = parseDateInput(dueDate)
        // The explicit DATE identity keeps it date-only even where DST skips local midnight
        // and the parsed Date lands at 01:00.
        const dueFields = due ? { due_date: due, due_ical: { kind: 'date' as const, value: dueDate.replaceAll('-', '') } } : {}
        await createTask({ title: trimmed, listId: defaultListId, ...dueFields })
        setTitle('')
        setDueDate('')
        setTypingDue(false)
      } catch (err) {
        setError(createFailureMessage(tp, err))
      } finally {
        setPending(false)
      }
    },
    [pending, canWrite, title, dueDate, createTask, defaultListId, tp],
  )

  return (
    <div>
      <form onSubmit={handleSubmit} className="flex items-start gap-2 max-md:flex-wrap">
        <input
          ref={inputRef}
          type="text"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder={canWrite ? t('addTaskPlaceholder') : listsLoading ? t('loading') : t('readOnly')}
          aria-label={t('addTask')}
          disabled={!canWrite}
          readOnly={pending}
          className={`flex-1 max-md:min-w-0 max-md:min-h-[44px] rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-transparent ${!canWrite ? 'opacity-50 cursor-not-allowed' : ''}`}
          title={!canWrite ? readOnlyTitle : undefined}
        />
        <QuickDueControl
          value={dueDate}
          onChange={setDueDate}
          typing={typingDue}
          onTypingChange={setTypingDue}
          disabled={!canWrite}
          readOnly={pending}
        />
        <button
          type="submit"
          disabled={!title.trim() || !canWrite || pending || dueDate === null}
          className={`rounded-lg bg-emerald-700 px-4 py-2 max-md:min-h-[44px] text-sm font-medium text-white disabled:opacity-40 disabled:cursor-not-allowed transition-colors focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:ring-offset-2 ${canWrite ? 'hover:bg-emerald-800' : ''}`}
          title={!canWrite ? readOnlyTitle : undefined}
        >
          {tp('add')}
        </button>
      </form>
      {error && (
        <>
          <p role="alert" className="mt-2 rounded-md bg-red-500/10 px-3 py-2 text-sm text-red-400">{error}</p>
          <ReportFailureLink code="task_save_failed" newTab />
        </>
      )}
    </div>
  )
}

// ── TaskDialog (full task creation/edit form) ──

const PRIORITY_BUTTON_ACTIVE: Record<Priority, string> = {
  low: 'bg-success-100 text-success-800 dark:bg-success-500/30 dark:text-success-300',
  medium: 'bg-amber-100 text-amber-800 dark:bg-amber-500/30 dark:text-amber-300',
  high: 'bg-orange-100 text-orange-800 dark:bg-orange-500/30 dark:text-orange-300',
  urgent: 'bg-red-100 text-red-800 dark:bg-red-500/30 dark:text-red-300',
}

function TaskDialog({
  mode,
  task,
  onClose,
}: {
  mode: 'create' | 'edit'
  task?: Task
  onClose: () => void
}) {
  const createTask = useTaskStore((s) => s.createTask)
  const updateTask = useTaskStore((s) => s.updateTask)
  const canWriteAccount = useAuthStore((s) => s.canWrite())
  const taskLists = useTaskListStore((s) => s.lists)
  const activeListId = useTaskListStore((s) => s.activeListId)
  const titleRef = useRef<HTMLInputElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const t = useTranslations('Labels')
  const tp = useTranslations('TasksPage')

  // Focus trap: keep Tab cycling within the dialog
  useFocusTrap(dialogRef)

  // Only lists the account may write to are offered for a new task, and the default is one of them.
  const writableLists = useMemo(() => taskLists.filter(canWriteCollection), [taskLists])
  const defaultListId = useMemo(() => defaultWritableListId(taskLists, activeListId), [activeListId, taskLists])

  const [title, setTitle] = useState(task?.title ?? '')
  const [description, setDescription] = useState(task?.description ?? '')
  // An ISO day, '' for none, or null while the typed date is not valid (Save waits for a valid one).
  const [startDate, setStartDate] = useState<string | null>(dateInputValue(task?.start_date))
  const [dueDate, setDueDate] = useState<string | null>(dateInputValue(task?.due_date))
  const datesValid = startDate !== null && dueDate !== null
  const [priority, setPriority] = useState<Priority>(task?.priority ?? 'medium')
  const [status, setStatus] = useState<TaskStatus>(task?.status ?? (task?.completed ? 'completed' : 'needs-action'))
  const [percentComplete, setPercentComplete] = useState(task?.percent_complete ?? (task?.completed ? 100 : 0))
  const [location, setLocation] = useState(task?.location ?? '')
  const [url, setUrl] = useState(task?.url ?? '')
  const [categories, setCategories] = useState<string[]>(task?.categories ?? [])
  const [selectedListId, setSelectedListId] = useState(task?.listId ?? defaultListId)
  // An edit is checked against the task's own list; a create against the chosen one.
  const listWritable = mode === 'edit'
    ? canWriteCollection(findItemCollection(taskLists, task?.listId))
    : writableLists.some((list) => list.id === selectedListId)
  const canWrite = canWriteAccount && listWritable
  const readOnlyTitle = !canWriteAccount ? tp('subscriptionRequired') : tp('listReadOnly')

  useEffect(() => {
    if (mode !== 'create' || !defaultListId) return
    if (writableLists.some((list) => list.id === selectedListId)) return
    setSelectedListId(defaultListId)
  }, [mode, writableLists, defaultListId, selectedListId])
  // What each field held when the dialog opened. An edit sends only the fields the user changed, so
  // values synced from another device while the dialog is open are not overwritten by stale ones.
  const opened = useRef({
    title: task?.title ?? '',
    description: task?.description ?? '',
    start: dateInputValue(task?.start_date),
    due: dateInputValue(task?.due_date),
    priority: task?.priority ?? 'medium',
    status: task?.status ?? (task?.completed ? 'completed' : 'needs-action'),
    percentComplete: task?.percent_complete ?? (task?.completed ? 100 : 0),
    location: task?.location ?? '',
    url: task?.url ?? '',
    categories: [...(task?.categories ?? [])],
  })
  // Keep the submitted draft open until a create or bundled edit settles.
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  useEffect(() => {
    const timer = setTimeout(() => titleRef.current?.focus(), 50)
    return () => clearTimeout(timer)
  }, [])

  // Keep the submitted draft during a save.
  const close = useCallback(() => {
    if (!saving) onClose()
  }, [saving, onClose])
  useAndroidOverlayBack(true, close, !saving)

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
      // While saving, every control is disabled and focus rests on the dialog itself; the shared
      // trap neither wraps nor cancels from there, so Tab must not move focus into the background.
      else if (e.key === 'Tab' && saving) e.preventDefault()
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [close, saving])

  // A failed save returns focus to the editable draft.
  useEffect(() => {
    if (saveError) titleRef.current?.focus()
  }, [saveError])

  const handleSave = useCallback(async () => {
    const trimmed = title.trim()
    if (!trimmed || saving || !canWrite || startDate === null || dueDate === null) return

    const parsedStart = parseDateInput(startDate)
    const parsedDue = parseDateInput(dueDate)
    const progress = normalizeTaskProgress(status, percentComplete)

    if (mode === 'create') {
      // Create and every field are about to be disabled; keep focus inside the modal on the dialog itself.
      dialogRef.current?.focus()
      setSaving(true)
      setSaveError(null)
      try {
        await createTask({
          title: trimmed,
          description,
          start_date: parsedStart,
          due_date: parsedDue,
          priority,
          status,
          ...progress,
          location,
          url,
          categories,
          listId: selectedListId,
        })
      } catch (err) {
        // Every field stays as submitted so the draft can be saved again.
        setSaving(false)
        setSaveError(createFailureMessage(tp, err))
        return
      }
      onClose()
      return
    } else if (task) {
      const was = opened.current
      const categoriesChanged = categories.length !== was.categories.length
        || categories.some((category, index) => category !== was.categories[index])
      const patch: Partial<Task> = {
        ...(trimmed !== was.title.trim() ? { title: trimmed } : {}),
        ...(description !== was.description ? { description } : {}),
        // A date field only holds the day, so resending an untouched date would replace its
        // original time and time zone. Send a date only when it was changed or cleared.
        ...(startDate !== was.start ? { start_date: parsedStart } : {}),
        ...(dueDate !== was.due ? { due_date: parsedDue } : {}),
        ...(priority !== was.priority ? { priority } : {}),
        // Status, completion and progress are sent together, and only when one of them changed.
        ...(status !== was.status || percentComplete !== was.percentComplete ? { status, ...progress } : {}),
        ...(location !== was.location ? { location } : {}),
        ...(url !== was.url ? { url } : {}),
        ...(categoriesChanged ? { categories } : {}),
      }
      if (Object.keys(patch).length > 0) {
        if (isAndroidBundle) {
          dialogRef.current?.focus()
          setSaving(true)
          setSaveError(null)
          let saved = false
          try {
            saved = Boolean(await updateTask(task.id, patch))
          } catch {
            // Access or the session can change before the save starts.
          }
          if (!saved) {
            setSaving(false)
            setSaveError(tp('saveFailed'))
            return
          }
        } else {
          void updateTask(task.id, patch)
        }
      }
    }
    onClose()
  }, [title, saving, canWrite, description, startDate, dueDate, priority, status, percentComplete, location, url, categories, selectedListId, mode, task, createTask, updateTask, onClose, tp])

  if (typeof document === 'undefined') return null

  // Rendered into the body: the page's `main` is its own stacking context, so
  // inside it the dialog painted under the bottom nav and the nav stayed tappable.
  return createPortal(
    <>
      <div className="fixed inset-0 z-[60] bg-black/40" aria-hidden="true" onClick={close} />
      <div className="fixed inset-0 z-[61] flex items-end justify-center sm:items-center sm:p-4">
        <div ref={dialogRef} role="dialog" aria-modal="true" aria-label={mode === 'create' ? tp('newTaskTitle') : tp('editTaskTitle')} tabIndex={-1} className="flex w-full max-h-[90vh] flex-col bg-[rgb(var(--background))] sm:max-w-lg sm:rounded-xl sm:border sm:border-[rgb(var(--border))] sm:shadow-xl rounded-t-2xl focus:outline-none">
          {/* Mobile drag handle */}
          <div className="mx-auto mt-2 mb-1 h-1 w-10 rounded-full bg-[rgb(var(--border))] sm:hidden" />

          {/* Header */}
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[rgb(var(--border))] px-4 py-3">
            <button
              onClick={close}
              disabled={saving}
              className="shrink-0 rounded-md px-2 py-1 max-md:min-h-[44px] text-sm text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] transition-colors"
            >
              {tp('cancel')}
            </button>
            <span className="text-sm font-semibold text-[rgb(var(--foreground))]">
              {mode === 'create' ? tp('newTaskTitle') : tp('editTaskTitle')}
            </span>
            <button
              onClick={handleSave}
              disabled={!title.trim() || saving || !canWrite || !datesValid}
              className="shrink-0 rounded-md bg-emerald-700 px-3 py-1 max-md:min-h-[44px] text-sm font-medium text-white hover:bg-emerald-800 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              title={!canWrite ? readOnlyTitle : undefined}
            >
              {mode === 'create' ? tp('create') : tp('save')}
            </button>
          </div>

          {/* Body */}
          {/* Keep fields fixed while the submitted draft is saving. */}
          {/* An ordinary div owns the scrolling: the fieldset as scroller left the lower fields out of reach in the browser. */}
          <div className="min-h-0 flex-1 overflow-y-auto">
          <fieldset disabled={saving} className="min-w-0 px-4 py-4 flex flex-col gap-4">
            {saveError && (
              <div>
                <p role="alert" className="rounded-md bg-red-500/10 px-3 py-2 text-sm text-red-400">{saveError}</p>
                <ReportFailureLink code="task_save_failed" newTab />
              </div>
            )}

            {/* Title */}
            <input
              ref={titleRef}
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && title.trim()) handleSave()
              }}
              placeholder={tp('taskTitle')}
              className="w-full text-base font-medium bg-transparent text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] focus:outline-none border-b border-[rgb(var(--border))] pb-2"
            />

            {/* Dates */}
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="flex items-center gap-3">
                <Calendar className="h-4 w-4 shrink-0 text-[rgb(var(--muted))]" />
                <span className="sr-only">{tp('startDate')}</span>
                <div className="flex flex-1 items-center gap-2">
                  <span className="text-sm text-[rgb(var(--muted))]">{tp('start')}</span>
                  <TaskDateInput
                    value={startDate}
                    onChange={setStartDate}
                    aria-label={tp('startDate')}
                    containerClassName="flex-1"
                    className="w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-2 py-1.5 text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </div>
              </label>
              <label className="flex items-center gap-3">
                <Calendar className="h-4 w-4 shrink-0 text-[rgb(var(--muted))]" />
                <span className="sr-only">{tp('dueDate')}</span>
                <div className="flex flex-1 items-center gap-2">
                  <span className="text-sm text-[rgb(var(--muted))]">{tp('due')}</span>
                  <TaskDateInput
                    value={dueDate}
                    onChange={setDueDate}
                    aria-label={tp('dueDate')}
                    containerClassName="flex-1"
                    className="w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-2 py-1.5 text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </div>
              </label>
            </div>

            {/* Status and progress */}
            <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
              <label className="flex items-center gap-3">
                <CircleDot className="h-4 w-4 shrink-0 text-[rgb(var(--muted))]" />
                <span className="sr-only">{tp('taskStatus')}</span>
                <select
                  value={status}
                  onChange={(e) => setStatus(e.target.value as TaskStatus)}
                  aria-label={tp('taskStatus')}
                  className="w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-emerald-500"
                >
                  {STATUS_OPTIONS.map((option) => (
                    <option key={option} value={option}>{tp(STATUS_LABELS[option])}</option>
                  ))}
                </select>
              </label>
              <label className="flex items-center gap-2">
                <BarChart3 className="h-4 w-4 shrink-0 text-[rgb(var(--muted))]" />
                <span className="text-sm text-[rgb(var(--muted))]">{tp('progress')}</span>
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={percentComplete}
                  onChange={(e) => setPercentComplete(Number(e.target.value))}
                  aria-label={tp('percentComplete')}
                  className="w-20 rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-2 py-1.5 text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </label>
            </div>

            {/* Location and URL */}
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="flex items-center gap-3">
                <MapPin className="h-4 w-4 shrink-0 text-[rgb(var(--muted))]" />
                <span className="sr-only">{tp('location')}</span>
                <input
                  type="text"
                  value={location}
                  onChange={(e) => setLocation(e.target.value)}
                  placeholder={tp('location')}
                  aria-label={tp('location')}
                  className="min-w-0 flex-1 rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </label>
              <label className="flex items-center gap-3">
                <Link className="h-4 w-4 shrink-0 text-[rgb(var(--muted))]" />
                <span className="sr-only">URL</span>
                <input
                  type="url"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="URL"
                  aria-label="URL"
                  className="min-w-0 flex-1 rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </label>
            </div>

            {/* Priority */}
            <div className="flex items-center gap-3">
              <Flag className="h-4 w-4 shrink-0 text-[rgb(var(--muted))]" />
              <div className="inline-flex rounded-lg border border-[rgb(var(--border))] overflow-hidden">
                {(['low', 'medium', 'high', 'urgent'] as Priority[]).map((p) => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => setPriority(p)}
                    className={`px-3 py-1.5 text-xs font-medium transition-colors ${
                      priority === p
                        ? PRIORITY_BUTTON_ACTIVE[p]
                        : 'bg-[rgb(var(--surface))] text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))]'
                    }`}
                  >
                    {tp(PRIORITY_LABELS[p])}
                  </button>
                ))}
              </div>
            </div>

            {/* List selector — create only. An edit must not move the task. */}
            {mode === 'create' && (
            <div className="flex items-center gap-3">
              <List className="h-4 w-4 shrink-0 text-[rgb(var(--muted))]" />
              <div className="flex flex-wrap gap-1.5 max-md:min-w-0">
                {writableLists.map((list) => (
                  <button
                    key={list.id}
                    type="button"
                    onClick={() => setSelectedListId(list.id)}
                    className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors border max-md:max-w-full ${
                      selectedListId === list.id
                        ? 'border-transparent text-white'
                        : 'border-[rgb(var(--border))] text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] bg-[rgb(var(--surface))]'
                    }`}
                    style={selectedListId === list.id ? { backgroundColor: list.color } : undefined}
                  >
                    <div
                      className="h-2 w-2 rounded-full max-md:shrink-0"
                      style={{ backgroundColor: list.color }}
                    />
                    <span className="max-md:truncate">{list.name}</span>
                  </button>
                ))}
              </div>
            </div>
            )}

            {/* Labels / categories */}
            <div className="flex items-start gap-3">
              <Tag className="mt-2.5 h-4 w-4 shrink-0 text-[rgb(var(--muted))]" />
              <LabelEditor
                labels={categories}
                onChange={setCategories}
                source="tasks"
                aria-label={t('taskLabels')}
              />
            </div>

            {/* Description / Notes */}
            <div className="flex items-start gap-3">
              <AlignLeft className="mt-2 h-4 w-4 shrink-0 text-[rgb(var(--muted))]" />
              <textarea
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={tp('addNotes')}
                rows={4}
                className="flex-1 resize-none rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
            </div>
          </fieldset>
          </div>
        </div>
      </div>
    </>,
    document.body,
  )
}

// ── PrioritySelector ──

function PrioritySelector({
  value,
  onChange,
  disabled = false,
  disabledTitle,
}: {
  value: Priority
  onChange: (p: Priority) => void
  disabled?: boolean
  disabledTitle?: string
}) {
  const tp = useTranslations('TasksPage')
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const optionsRef = useRef<(HTMLButtonElement | null)[]>([])
  const priorities: Priority[] = ['urgent', 'high', 'medium', 'low']

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    if (open) document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [open])

  // Auto-focus selected option on open
  useEffect(() => {
    if (open) {
      requestAnimationFrame(() => {
        const idx = priorities.indexOf(value)
        optionsRef.current[idx >= 0 ? idx : 0]?.focus()
      })
    }
  }, [open, value])

  const handleListKeyDown = (e: React.KeyboardEvent) => {
    const items = optionsRef.current.filter(Boolean) as HTMLElement[]
    const idx = items.indexOf(document.activeElement as HTMLElement)
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      items[(idx + 1) % items.length]?.focus()
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      items[(idx - 1 + items.length) % items.length]?.focus()
    } else if (e.key === 'Home') {
      e.preventDefault()
      items[0]?.focus()
    } else if (e.key === 'End') {
      e.preventDefault()
      items[items.length - 1]?.focus()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      setOpen(false)
    }
  }

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => !disabled && setOpen(!open)}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium ${PRIORITY_COLORS[value]} transition-opacity ${disabled ? 'opacity-50 cursor-not-allowed' : 'hover:opacity-80'}`}
        title={disabled ? (disabledTitle ?? tp('subscriptionRequired')) : undefined}
      >
        <Flag className="h-3 w-3" />
        {tp(PRIORITY_LABELS[value])}
        <ChevronDown className="h-3 w-3" />
      </button>
      {open && (
        <div
          className="absolute right-0 top-full z-30 mt-1 w-32 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--background))] py-1 shadow-lg"
          role="listbox"
          aria-label={tp('priority')}
          aria-activedescendant={`priority-${value}`}
          onKeyDown={handleListKeyDown}
        >
          {priorities.map((p, i) => (
            <button
              key={p}
              ref={(el) => { optionsRef.current[i] = el }}
              id={`priority-${p}`}
              type="button"
              role="option"
              aria-selected={p === value}
              tabIndex={-1}
              onClick={() => {
                onChange(p)
                setOpen(false)
              }}
              className={`flex w-full items-center gap-2 px-3 py-1.5 text-xs hover:bg-[rgb(var(--surface))] focus:bg-[rgb(var(--surface))] focus:outline-none transition-colors ${
                p === value ? 'font-medium' : ''
              }`}
            >
              <span className={`inline-block h-2 w-2 rounded-full ${PRIORITY_DOT_COLORS[p]}`} />
              <span className="text-[rgb(var(--foreground))]">{tp(PRIORITY_LABELS[p])}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

// ── DateInput ──

// The expanded row saves the due date as soon as a valid one is entered and the field is left.
function DateInput({
  value,
  onChange,
  disabled = false,
  disabledTitle,
}: {
  value: Date | null
  onChange: (d: Date | null) => void
  disabled?: boolean
  disabledTitle?: string
}) {
  const tp = useTranslations('TasksPage')
  return (
    <div className="flex items-center gap-1">
      <Calendar className="h-3.5 w-3.5 text-[rgb(var(--muted))]" />
      <TaskDateInput
        value={dateInputValue(value)}
        onChange={(iso) => onChange(parseDateInput(iso ?? ''))}
        commitOnBlur
        readOnly={disabled}
        aria-label={tp('taskDueDate')}
        className={`w-28 bg-transparent text-xs text-[rgb(var(--foreground))] focus:outline-none focus:ring-1 focus:ring-emerald-500 rounded px-2 py-1.5 border border-transparent hover:border-[rgb(var(--border))] ${disabled ? 'opacity-50 cursor-not-allowed' : ''}`}
        title={disabled ? (disabledTitle ?? tp('subscriptionRequired')) : undefined}
      />
    </div>
  )
}

// ── TaskItem ──

function TaskItem({ task, onEdit, now }: { task: Task; onEdit: (task: Task) => void; now?: Date }) {
  const closed = isClosedTask(task)
  const updateTask = useTaskStore((s) => s.updateTask)
  const deleteTask = useTaskStore((s) => s.deleteTask)
  const toggleComplete = useTaskStore((s) => s.toggleComplete)
  const canWriteAccount = useAuthStore((s) => s.canWrite())
  // A task in a list shared read-only is read-only, as when the subscription has ended.
  const listWritable = useTaskListStore((s) => canWriteCollection(findItemCollection(s.lists, task.listId)))
  const canWrite = canWriteAccount && listWritable
  const t = useTranslations('Labels')
  const tp = useTranslations('TasksPage')
  const readOnlyTitle = !canWriteAccount ? tp('subscriptionRequired') : tp('listReadOnly')

  const [expanded, setExpanded] = useState(false)
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleValue, setTitleValue] = useState(task.title)
  const [descValue, setDescValue] = useState(task.description)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const titleInputRef = useRef<HTMLInputElement>(null)
  useAndroidOverlayBack(confirmDelete, () => setConfirmDelete(false))

  useEffect(() => {
    setTitleValue(task.title)
    setDescValue(task.description)
  }, [task.title, task.description])

  useEffect(() => {
    if (editingTitle && titleInputRef.current) {
      titleInputRef.current.focus()
      titleInputRef.current.select()
    }
  }, [editingTitle])

  const handleTitleBlur = useCallback(() => {
    setEditingTitle(false)
    const trimmed = titleValue.trim()
    if (canWrite && trimmed && trimmed !== task.title) {
      updateTask(task.id, { title: trimmed })
    } else {
      setTitleValue(task.title)
    }
  }, [canWrite, titleValue, task.title, task.id, updateTask])

  const handleTitleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter') {
        ;(e.target as HTMLInputElement).blur()
      }
      if (e.key === 'Escape') {
        setTitleValue(task.title)
        setEditingTitle(false)
      }
    },
    [task.title],
  )

  const handleDescBlur = useCallback(() => {
    if (canWrite && descValue !== task.description) {
      updateTask(task.id, { description: descValue })
    }
  }, [canWrite, descValue, task.description, task.id, updateTask])

  return (
    <div className="group rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] transition-colors hover:border-[rgb(var(--muted))]/30">
      {/* Main row */}
      <div className="flex items-center gap-3 max-md:gap-1.5 px-3 py-2.5">
        {/* Checkbox */}
        <button
          type="button"
          onClick={() => canWrite && toggleComplete(task.id)}
          disabled={!canWrite}
          className={`max-md:min-h-[44px] max-md:min-w-[44px] flex shrink-0 items-center justify-center ${!canWrite ? 'opacity-50 cursor-not-allowed' : ''}`}
          aria-label={task.completed ? tp('markIncomplete') : tp('markComplete')}
          title={!canWrite ? readOnlyTitle : undefined}
        >
          <span
            className={`flex h-5 w-5 items-center justify-center rounded-full border-2 ${
              task.completed
                ? 'border-emerald-500 bg-[rgb(var(--accent-solid))]'
                : 'border-[rgb(var(--muted))]/50 hover:border-emerald-500'
            }`}
          >
            {task.completed && (
              <svg className="h-3 w-3 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
              </svg>
            )}
          </span>
        </button>

        {/* Title */}
        <div
          className="flex-1 min-w-0 cursor-pointer"
          onClick={() => {
            if (!editingTitle) setExpanded(!expanded)
          }}
        >
          {editingTitle ? (
            <input
              ref={titleInputRef}
              type="text"
              value={titleValue}
              onChange={(e) => setTitleValue(e.target.value)}
              onBlur={handleTitleBlur}
              onKeyDown={handleTitleKeyDown}
              className="w-full bg-transparent text-sm text-[rgb(var(--foreground))] focus:outline-none"
            />
          ) : (
            <span
              className={`text-sm block truncate ${
                task.completed
                  ? 'line-through text-[rgb(var(--muted))]'
                  : 'text-[rgb(var(--foreground))]'
              }`}
              onDoubleClick={(e) => {
                if (!canWrite) return
                e.stopPropagation()
                setEditingTitle(true)
              }}
            >
              {task.title || tp('untitled')}
            </span>
          )}
          {/* Below md the due date and priority sit under the title, leaving the row width to the title. */}
          {!expanded && (
            <div className="mt-0.5 flex items-center gap-2 md:hidden">
              {task.due_date && (
                <span className={`text-xs ${dueDateColor(task.due_date, closed, now)}`}>
                  {formatDueDate(tp, task.due_date, closed, now)}
                </span>
              )}
              <span className={`inline-flex items-center rounded-md px-1.5 py-0.5 text-xs font-medium ${PRIORITY_COLORS[task.priority]}`}>
                {tp(PRIORITY_LABELS[task.priority])}
              </span>
            </div>
          )}
          {!expanded && <LabelChips labels={task.categories} className="mt-1" />}
        </div>

        {/* Badges */}
        <div className="flex items-center gap-2 shrink-0 max-md:gap-1.5 max-md:min-w-0">
          {task.due_date && !expanded && (
            <span className={`text-xs max-md:hidden ${dueDateColor(task.due_date, closed, now)}`}>
              {formatDueDate(tp, task.due_date, closed, now)}
            </span>
          )}
          {!expanded && (
            <span className={`inline-flex items-center rounded-md px-1.5 py-0.5 text-xs font-medium max-md:hidden ${PRIORITY_COLORS[task.priority]}`}>
              {tp(PRIORITY_LABELS[task.priority])}
            </span>
          )}
          {/* The full editor at every width; a row click still opens the inline panel. */}
          {canWrite ? (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onEdit(task) }}
              className="flex rounded max-md:min-h-[44px] max-md:min-w-[44px] items-center justify-center text-[rgb(var(--muted))] md:opacity-0 md:group-hover:opacity-100 hover:text-[rgb(var(--primary-text))] transition-all focus:outline-none focus:opacity-100 md:p-0.5"
              aria-label={tp('editTask')}
            >
              <Pencil className="h-3.5 w-3.5" />
            </button>
          ) : (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); setExpanded(!expanded) }}
              className="hidden md:flex rounded p-1 min-h-[44px] min-w-[44px] md:min-h-0 md:min-w-0 items-center justify-center text-[rgb(var(--muted))] md:opacity-0 md:group-hover:opacity-100 hover:text-[rgb(var(--primary-text))] transition-all focus:outline-none focus:opacity-100 md:p-0.5"
              aria-label={tp('editTask')}
            >
              <Pencil className="h-3.5 w-3.5" />
            </button>
          )}
          {canWrite && (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); setConfirmDelete(true) }}
              className="rounded p-1 min-h-[44px] min-w-[44px] md:min-h-0 md:min-w-0 flex items-center justify-center text-[rgb(var(--muted))] md:opacity-0 md:group-hover:opacity-100 hover:text-red-400 transition-all focus:outline-none focus:opacity-100 md:p-0.5"
              aria-label={tp('deleteTask')}
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

      {/* Expanded detail */}
      {expanded && (
        <div className="border-t border-[rgb(var(--border))] px-3 py-3 space-y-3">
          <div className="flex items-center gap-4 flex-wrap">
            <DateInput
              value={task.due_date}
              onChange={(d) => canWrite && updateTask(task.id, { due_date: d })}
              disabled={!canWrite}
              disabledTitle={readOnlyTitle}
            />
            <PrioritySelector
              value={task.priority}
              onChange={(p) => canWrite && updateTask(task.id, { priority: p })}
              disabled={!canWrite}
              disabledTitle={readOnlyTitle}
            />
          </div>
          <textarea
            value={descValue}
            onChange={(e) => setDescValue(e.target.value)}
            onBlur={handleDescBlur}
            placeholder={tp('addDescription')}
            rows={3}
            readOnly={!canWrite}
            className={`w-full resize-none rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--background))] px-3 py-2 text-sm text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] focus:outline-none focus:ring-1 focus:ring-emerald-500 ${!canWrite ? 'opacity-60' : ''}`}
          />
          <div className="flex items-start gap-2">
            <Tag className="mt-2.5 h-3.5 w-3.5 shrink-0 text-[rgb(var(--muted))]" />
            <LabelEditor
              labels={task.categories ?? []}
              onChange={(next) => canWrite && updateTask(task.id, { categories: next })}
              disabled={!canWrite}
              source="tasks"
              aria-label={t('taskLabels')}
            />
          </div>
        </div>
      )}

      {/* Delete confirmation, in the body so it paints above the bottom nav */}
      {confirmDelete && typeof document !== 'undefined' && createPortal(
        <ConfirmDialog
          title={tp('deleteConfirmTitle')}
          message={tp('deleteConfirmMessage', { title: task.title })}
          confirmLabel={tp('deleteTask')}
          onConfirm={() => { if (canWrite) deleteTask(task.id); setConfirmDelete(false) }}
          onCancel={() => setConfirmDelete(false)}
        />,
        document.body,
      )}
    </div>
  )
}

// ── TaskList Skeleton ──

function TaskSkeleton() {
  return (
    <div className="space-y-2">
      {[1, 2, 3, 4, 5].map((i) => (
        <div key={i} className="flex items-center gap-3 rounded-lg border border-[rgb(var(--border))]/50 px-3 py-3">
          <div className="h-5 w-5 rounded-full skeleton-shimmer" />
          <div className="flex-1 space-y-1.5">
            <div className="h-3.5 rounded skeleton-shimmer" style={{ width: `${60 + i * 5}%` }} />
          </div>
          <div className="h-5 w-14 rounded-md skeleton-shimmer" />
        </div>
      ))}
    </div>
  )
}

// ── Page ──

export default function TasksPage() {
  const t = useTranslations('Collections')
  const android = useTranslations('AndroidSettings')
  const navigation = useTranslations('Navigation')
  const taskText = useTranslations('TasksWorkspace')
  const tp = useTranslations('TasksPage')
  const canWriteAccount = useAuthStore((s) => s.canWrite())
  // A new task needs a list the account may write to.
  const hasWritableList = useTaskListStore((s) => s.lists.some(canWriteCollection))
  const canWrite = canWriteAccount && hasWritableList
  const tasks = useTaskStore((s) => s.tasks)
  const isLoading = useDomainInitializing('tasks') && tasks.length === 0
  // Zero tasks means "no tasks yet" only once the tasks domain has loaded; after a failed or
  // unfinished load (for example offline with nothing cached) the account may still have tasks.
  const tasksLoaded = useEtebaseStore((s) => s.domainLoadState.tasks === 'loaded')
  const isOnline = useSyncStore((s) => s.isOnline)
  const taskLists = useTaskListStore((s) => s.lists)
  const listsLoading = useTaskListsLoading(taskLists)
  const [showDialog, setShowDialog] = useState(false)
  const [editTask, setEditTask] = useState<Task | null>(null)
  const [collectionSheetOpen, setCollectionSheetOpen] = useState(false)
  const [taskQuery, setTaskQuery] = useState('')

  // Visible lists first, then local search, then the existing sort.
  const visibleListIds = useMemo(() => new Set(taskLists.filter(l => l.visible).map(l => l.id)), [taskLists])
  const visibleTasks = useMemo(
    () => tasks.filter((t) => visibleListIds.has(t.listId ?? 'default')),
    [tasks, visibleListIds],
  )
  const searchedTasks = useMemo(() => {
    const query = taskQuery.trim().toLowerCase()
    if (!query) return visibleTasks
    return visibleTasks.filter((task) => {
      const title = (task.title ?? '').toLowerCase()
      const description = (task.description ?? '').toLowerCase()
      const location = (task.location ?? '').toLowerCase()
      const categories = (task.categories ?? []).join(' ').toLowerCase()
      return title.includes(query) || description.includes(query) || location.includes(query) || categories.includes(query)
    })
  }, [visibleTasks, taskQuery])
  const sortedTasks = useMemo(() => sortTasks(searchedTasks), [searchedTasks])
  const now = useLocalNow()
  const taskGroups = useMemo(() => groupTasksByDue(sortedTasks, now), [sortedTasks, now])
  const completedExpanded = usePreferencesStore((s) => s.tasksCompletedExpanded)
  const cancelledExpanded = usePreferencesStore((s) => s.tasksCancelledExpanded)
  const setSectionExpanded = usePreferencesStore((s) => s.setTaskSectionExpanded)
  const isEmpty = tasks.length === 0 && !isLoading
  const loadFailed = isEmpty && !tasksLoaded

  return (
    <div className="flex h-full flex-col gap-3">
      {/* Offline banner */}
      {!isOnline && (
        <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-400">
          <WifiOff className="h-3.5 w-3.5 shrink-0" />
          {isAndroidBundle ? android('offline') : tp('offline')}
        </div>
      )}

      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <h2 className="text-lg font-semibold text-[rgb(var(--foreground))]">{navigation('tasks')}</h2>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => setCollectionSheetOpen(true)}
            className="touch-target md:hidden rounded-md text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2"
            aria-label={t('manageTaskLists')}
          >
            <Folder className="h-5 w-5" />
          </button>
          <button
            onClick={() => setShowDialog(true)}
            disabled={!canWrite}
            className={`flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3 py-1.5 max-md:min-h-[44px] text-sm font-medium text-white transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2 ${!canWrite ? 'opacity-50 cursor-not-allowed' : 'hover:bg-emerald-800'}`}
            title={listsLoading ? undefined : !canWriteAccount ? tp('subscriptionRequired') : !hasWritableList ? tp('listReadOnly') : undefined}
          >
            <Plus className="h-4 w-4" />
            {taskText('newTask')}
          </button>
        </div>
      </div>

      {/* Quick add */}
      <TaskQuickAdd />

      {!isLoading && !isEmpty && (
        <input
          type="search"
          value={taskQuery}
          onChange={(e) => setTaskQuery(e.target.value)}
          aria-label={taskText('search')}
          placeholder={taskText('search')}
          className="w-full rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] focus:outline-none focus:ring-2 focus:ring-emerald-500"
        />
      )}

      {/* Content */}
      {isLoading ? (
        <TaskSkeleton />
      ) : loadFailed ? (
        <EmptyState
          icon={isOnline ? TriangleAlert : WifiOff}
          title={t('tasksLoadFailedTitle')}
          description={isOnline ? t('tasksLoadFailedDescription') : t('tasksLoadFailedOffline')}
          action={isOnline ? { label: t('tasksLoadFailedRetry'), onClick: () => window.location.reload() } : undefined}
        />
      ) : isEmpty ? (
        <TasksEmptyState />
      ) : taskQuery.trim() && sortedTasks.length === 0 ? (
        <p>{taskText('noMatches')}</p>
      ) : (
        <PullToRefresh>
          {/* Headings and rows are keyed siblings of one parent, not nested per heading, so a row
              that moves heading (at midnight or after a due-date edit) keeps its open editor and
              unsaved draft instead of remounting. */}
          <div className="space-y-1.5">
            {taskGroups.flatMap((group, index) => {
              const headingClass = `px-1 pb-0.5 text-xs font-medium text-[rgb(var(--muted))] ${index > 0 ? 'pt-3' : ''}`
              const rows = group.tasks.map((task) => (
                <TaskItem key={task.id} task={task} onEdit={setEditTask} now={now} />
              ))
              if (group.key !== 'completed' && group.key !== 'cancelled') {
                return [
                  <h3 key={`heading-${group.key}`} className={headingClass}>
                    {taskText(`groups.${group.key}`)} · {group.tasks.length}
                  </h3>,
                  ...rows,
                ]
              }
              const section = group.key
              const expanded = section === 'completed' ? completedExpanded : cancelledExpanded
              const Chevron = expanded ? ChevronDown : ChevronRight
              return [
                <h3 key={`heading-${section}`} className={headingClass}>
                  <button
                    type="button"
                    onClick={() => {
                      setSectionExpanded(section, !expanded)
                      saveTaskSectionsSoon()
                    }}
                    aria-expanded={expanded}
                    className="-ml-1 inline-flex items-center gap-1 rounded-md px-1 py-1 max-md:min-h-[44px] hover:text-[rgb(var(--foreground))] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
                  >
                    <Chevron className="h-3.5 w-3.5" aria-hidden="true" />
                    {taskText(`groups.${group.key}`)} · {group.tasks.length}
                  </button>
                </h3>,
                ...(expanded ? rows : []),
              ]
            })}
          </div>
        </PullToRefresh>
      )}

      {/* Task creation dialog */}
      {showDialog && (
        <TaskDialog
          mode="create"
          onClose={() => setShowDialog(false)}
        />
      )}

      {/* Task edit dialog */}
      {editTask && (
        <TaskDialog
          mode="edit"
          task={editTask}
          onClose={() => setEditTask(null)}
        />
      )}

      {/* Mobile collection management sheet */}
      <MobileCollectionSheet
        type="tasks"
        open={collectionSheetOpen}
        onClose={() => setCollectionSheetOpen(false)}
      />
    </div>
  )
}
