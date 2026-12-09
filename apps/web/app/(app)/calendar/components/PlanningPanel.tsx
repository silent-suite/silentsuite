'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { PanelRightClose } from 'lucide-react'
import { useLocale, useTranslations } from 'next-intl'
import type { Task } from '@silentsuite/core'
import { findItemCollection } from '@/app/lib/collection-access'
import { formatLocale } from '@/app/lib/date'
import { useBirthdayMarkerStore } from '@/app/lib/birthday-calendar/markers'
import { useCalendarListStore } from '@/app/stores/use-calendar-list-store'
import { useTaskListStore } from '@/app/stores/use-task-list-store'
import { useTaskStore } from '@/app/stores/use-task-store'
import { hasScheduledLabel, isOpenTask, isOverdue, planBlockReason, planDue, plannableCalendars, SCHEDULED_LABEL, TASK_DRAG_TYPE } from '../lib/plan-task'

const PRIORITY_ORDER: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3 }

function comparePlanningTasks(a: Task, b: Task): number {
  const aDue = a.due_date ? new Date(a.due_date).getTime() : Infinity
  const bDue = b.due_date ? new Date(b.due_date).getTime() : Infinity
  if (aDue !== bDue) return aDue - bDue
  const priority = (PRIORITY_ORDER[a.priority] ?? 2) - (PRIORITY_ORDER[b.priority] ?? 2)
  if (priority !== 0) return priority
  return a.title.localeCompare(b.title)
}

/** What the last placement did; `hidesTask` means the default filter now hides the task. */
export interface PlanNote {
  taskId: string
  message: string
  hidesTask: boolean
}

interface PlanningPanelProps {
  calendarId: string | undefined
  onCalendarChange: (calendarId: string) => void
  armedTaskId: string | null
  onArm: (taskId: string | null) => void
  pendingTaskIds: ReadonlySet<string>
  /** False outside the week view: tasks are listed but cannot be placed. */
  canPlace: boolean
  onClose: () => void
  note: PlanNote | null
  onNoteDone: () => void
}

/** Open tasks that can be dragged onto the week grid, or armed and placed with a slot click. */
export function PlanningPanel({ calendarId, onCalendarChange, armedTaskId, onArm, pendingTaskIds, canPlace, onClose, note, onNoteDone }: PlanningPanelProps) {
  const t = useTranslations('CalendarViewsPlanning')
  const locale = formatLocale(useLocale())
  const tasks = useTaskStore((s) => s.tasks)
  const taskLists = useTaskListStore((s) => s.lists)
  const calendarLists = useCalendarListStore((s) => s.calendars)
  const birthdayMarkers = useBirthdayMarkerStore((s) => s.snapshot)
  // plannableCalendars reads both stores; these subscriptions keep the list current.
  const calendars = useMemo(() => plannableCalendars(), [calendarLists, birthdayMarkers]) // eslint-disable-line react-hooks/exhaustive-deps
  const [showScheduled, setShowScheduled] = useState(false)
  const [focusTaskId, setFocusTaskId] = useState<string | null>(null)
  const showButtonRef = useRef<HTMLButtonElement>(null)
  const showScheduledRef = useRef<HTMLInputElement>(null)
  const rows = useRef(new Map<string, HTMLLIElement>())
  const listable = (task: Task) => isOpenTask(task) && (findItemCollection(taskLists, task.listId)?.visible ?? true)
  const dueLabel = (due: Date) => {
    const { when, date } = planDue(due, locale)
    return t(`due.${when}`, { date })
  }

  const visibleTasks = useMemo(
    () => tasks
      .filter((task) => listable(task) && (showScheduled || !hasScheduledLabel(task)))
      .sort(comparePlanningTasks),
    [tasks, taskLists, showScheduled], // eslint-disable-line react-hooks/exhaustive-deps
  )
  // Offer Show only while the filter is what hides the task: since the placement it may have been
  // completed, deleted, unlabelled or its list hidden (from another device, for example).
  const offerShow = !!note?.hidesTask && !showScheduled
    && tasks.some((task) => task.id === note.taskId && listable(task) && hasScheduledLabel(task))

  // A new note offering Show takes focus so keyboard users reach it without hunting for it.
  useEffect(() => {
    showButtonRef.current?.focus()
  }, [note])

  // After Show, focus moves to the revealed task: its Place button, or the row itself where
  // placing is unavailable (Month view); the filter if the row is gone.
  useEffect(() => {
    if (!focusTaskId) return
    const row = rows.current.get(focusTaskId)
    ;(row?.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? row ?? showScheduledRef.current)?.focus()
    setFocusTaskId(null)
  }, [focusTaskId])

  useEffect(() => {
    if (!armedTaskId) return
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') onArm(null) }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [armedTaskId, onArm])

  return (
    <aside id="planning-sidebar" aria-label={t('sidebarLabel')} className="flex w-72 shrink-0 flex-col gap-3 overflow-hidden border-l border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-3">
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-[rgb(var(--foreground))]">{t('title')}</h3>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('hideSidebar')}
            aria-expanded={true}
            aria-controls="planning-sidebar"
            title={t('hide')}
            className="no-min-size rounded p-1 text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
          >
            <PanelRightClose className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
        <p className="text-xs text-[rgb(var(--muted))]">
          {canPlace ? t('hintPlace') : t('hintWeekView')}
        </p>
      </div>
      <div role="status">
        {note && (
          <div className="space-y-1 rounded-md border border-emerald-500/40 bg-emerald-500/10 px-2 py-1.5 text-xs text-[rgb(var(--foreground))]">
            <p>{note.message}</p>
            {offerShow && (
              <button
                ref={showButtonRef}
                type="button"
                onClick={() => {
                  setShowScheduled(true)
                  setFocusTaskId(note.taskId)
                  onNoteDone()
                }}
                className="no-min-size rounded px-1 py-0.5 font-medium text-[rgb(var(--primary-text))] hover:bg-[rgb(var(--surface))] focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
              >
                {t('showScheduledTasks')}
              </button>
            )}
          </div>
        )}
      </div>
      <label className="flex flex-col gap-1 text-xs text-[rgb(var(--muted))]">
        {t('addEventsTo')}
        <select
          value={calendarId ?? ''}
          onChange={(e) => onCalendarChange(e.target.value)}
          disabled={calendars.length === 0}
          className="rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--background))] px-2 py-1 text-sm text-[rgb(var(--foreground))]"
        >
          {calendars.length === 0 && <option value="">{t('noCalendar')}</option>}
          {calendars.map((calendar) => <option key={calendar.id} value={calendar.id}>{calendar.name}</option>)}
        </select>
      </label>
      <label className="flex items-center gap-2 text-xs text-[rgb(var(--muted))]">
        <input ref={showScheduledRef} type="checkbox" checked={showScheduled} onChange={(e) => setShowScheduled(e.target.checked)} className="accent-emerald-600" />
        {t('showScheduled', { label: SCHEDULED_LABEL })}
      </label>
      {armedTaskId && (
        <p role="status" className="text-xs text-[rgb(var(--foreground))]">{t('armedHint')}</p>
      )}
      <ul className="-mx-1 flex-1 space-y-1 overflow-y-auto px-1">
        {visibleTasks.map((task) => {
          const reason = planBlockReason(task)
          const pending = pendingTaskIds.has(task.id)
          const armed = armedTaskId === task.id
          const usable = canPlace && !reason && !pending && !!calendarId
          return (
            <li
              key={task.id}
              ref={(el) => { if (el) rows.current.set(task.id, el); else rows.current.delete(task.id) }}
              tabIndex={-1}
              draggable={usable}
              onDragStart={(e) => {
                e.dataTransfer.setData(TASK_DRAG_TYPE, task.id)
                e.dataTransfer.effectAllowed = 'move'
              }}
              className={`rounded-md border px-2 py-1.5 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 ${armed ? 'border-emerald-500 bg-emerald-500/10' : 'border-[rgb(var(--border))] bg-[rgb(var(--background))]'} ${usable ? 'cursor-grab' : 'opacity-60'}`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="flex min-w-0 items-baseline gap-1">
                  <span className="truncate text-[rgb(var(--foreground))]">{task.title || t('untitled')}</span>
                  {task.due_date && (
                    <span className={`shrink-0 text-xs ${isOverdue(new Date(task.due_date)) ? 'text-red-400' : 'text-[rgb(var(--muted))]'}`}>
                      · {dueLabel(new Date(task.due_date))}
                    </span>
                  )}
                </span>
                <button
                  type="button"
                  onClick={() => onArm(armed ? null : task.id)}
                  disabled={!usable}
                  aria-pressed={armed}
                  aria-label={t(armed ? 'cancelPlacing' : 'placeTask', { title: task.title || t('untitled') })}
                  className="no-min-size shrink-0 rounded px-1.5 py-0.5 text-xs font-medium text-[rgb(var(--primary-text))] hover:bg-[rgb(var(--surface))] disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
                >
                  {pending ? t('adding') : armed ? t('cancel') : t('place')}
                </button>
              </div>
              {reason && <p className="mt-0.5 text-xs text-[rgb(var(--muted))]">{t(`blocked.${reason}`)}</p>}
            </li>
          )
        })}
        {visibleTasks.length === 0 && <li className="text-xs text-[rgb(var(--muted))]">{t('empty')}</li>}
      </ul>
    </aside>
  )
}
