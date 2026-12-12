'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { useShallow } from 'zustand/react/shallow'
import { ChevronLeft, ChevronRight, Plus, Folder, PanelRightOpen, Search as SearchIcon } from 'lucide-react'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { formatDate, formatLocale, startOfWeek, getWeekNumber } from '@/app/lib/date'
import { useCalendarStore } from '@/app/stores/use-calendar-store'
import { useCalendarListStore } from '@/app/stores/use-calendar-list-store'
import { useShownCalendars, useShownEventsOf } from '@/app/lib/birthday-calendar/shown'
import { useDomainInitializing } from '@/app/hooks/use-domain-initializing'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { PullToRefresh } from '@/app/components/PullToRefresh'
import { MobileCollectionSheet } from '@/app/components/MobileCollectionSheet'
import { CalendarViewSwitcher } from './components/CalendarViewSwitcher'
import { CalendarGrid, type SlotClickEvent, type EventClickInfo } from './components/CalendarGrid'
import { AgendaView } from './components/AgendaView'
import { EventDialog } from './components/EventDialog'
import { FloatingAddButton } from './components/FloatingAddButton'
import { useConnectedCalendars } from '@/app/stores/connected-calendars'
import { ConnectedCalendarStatus } from './components/ConnectedCalendarStatus'
import { CalendarTimezoneNote } from './components/CalendarTimezoneNote'
import { resolveUserTimezone } from '@/app/lib/tz'
import { logCalendarPaintTiming } from '@/app/lib/sync-timing'
import { usePreferencesSyncStore } from '@/app/stores/use-preferences-sync-store'
import { usePlanningDisposition, usePlanningDuration, usePlanningEnabled } from '@/app/hooks/use-planning-enabled'
import { showErrorToast, showSuccessToast } from '@/app/stores/use-toast-store'
import { PLANNING_DURATION_MAX, PLANNING_DURATION_MIN } from '@/app/stores/use-experimental-store'
import { PlanningPanel, type PlanNote } from './components/PlanningPanel'
import type { ArmedPlaceOptions, PlaceOptions } from './components/PlaceTaskForm'
import { RightSidebarPortal } from '@/app/components/right-sidebar'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { planTask, planTaskMessage, plannableCalendars, resultHidesTask, TASK_DRAG_TYPE } from './lib/plan-task'
import { floatingToDisplay } from './lib/calendar-grid-events'
import { toSearchResults } from './lib/search-results'

const PLANNING_SIDEBAR_KEY = 'silentsuite-planning-sidebar-open-v1'

/** Whether the task sidebar was left open in this browser; closed when unknown. */
function readPlanningSidebarOpen(): boolean {
  try { return localStorage.getItem(PLANNING_SIDEBAR_KEY) === '1' } catch { return false }
}

/** Snap a Date to the nearest 30-minute boundary */
function snapTo30Min(date: Date): Date {
  const snapped = new Date(date)
  const minutes = snapped.getMinutes()
  const remainder = minutes % 30
  if (remainder < 15) {
    snapped.setMinutes(minutes - remainder, 0, 0)
  } else {
    snapped.setMinutes(minutes + (30 - remainder), 0, 0)
  }
  return snapped
}

function formatSearchResultDate(
  date: Date,
  dateFormat: import('@silentsuite/core').DateFormat,
  timeFormat: string,
  timeZone: string,
  allDay: boolean,
  locale: string,
): string {
  const dateLabel = formatDate(date, dateFormat, { dateStyle: 'medium' })
  if (allDay) return dateLabel

  const timeLabel = date.toLocaleTimeString(locale, {
    hour: 'numeric',
    minute: '2-digit',
    hour12: timeFormat !== '24h',
    timeZone,
  })
  return `${dateLabel}, ${timeLabel}`
}

type CalendarDateLabelView = 'week' | 'month' | 'threeDay' | 'sevenDay'
type MobileCalendarMode = 'agenda' | 'threeDay' | 'sevenDay'

function addDays(date: Date, days: number): Date {
  const next = new Date(date)
  next.setDate(next.getDate() + days)
  return next
}

function formatDateRange(
  date: Date,
  view: CalendarDateLabelView,
  dateFormat: import('@silentsuite/core').DateFormat,
  firstDay: import('@silentsuite/core').FirstDayOfWeek,
): string {
  const opts: Intl.DateTimeFormatOptions = { month: 'long', year: 'numeric' }

  if (view === 'month') {
    return formatDate(date, dateFormat, opts)
  }

  if (view === 'threeDay' || view === 'sevenDay') {
    const rangeStart = new Date(date.getFullYear(), date.getMonth(), date.getDate())
    const rangeEnd = addDays(rangeStart, view === 'threeDay' ? 2 : 6)
    const startMonth = formatDate(rangeStart, 'system', { month: 'short' })
    const endMonth = formatDate(rangeEnd, 'system', { month: 'short' })

    if (rangeStart.getFullYear() !== rangeEnd.getFullYear()) {
      return `${startMonth} ${rangeStart.getDate()}, ${rangeStart.getFullYear()} – ${endMonth} ${rangeEnd.getDate()}, ${rangeEnd.getFullYear()}`
    }
    if (rangeStart.getMonth() !== rangeEnd.getMonth()) {
      return `${startMonth} ${rangeStart.getDate()} – ${endMonth} ${rangeEnd.getDate()}, ${rangeStart.getFullYear()}`
    }
    return `${startMonth} ${rangeStart.getDate()}–${rangeEnd.getDate()}, ${rangeStart.getFullYear()}`
  }

  // Week view: derive the week start/end from the first-day preference
  const weekStart = startOfWeek(date, firstDay)
  const weekEnd = new Date(weekStart)
  weekEnd.setDate(weekStart.getDate() + 6)

  const startMonth = formatDate(weekStart, 'system', { month: 'long' })
  const endMonth = formatDate(weekEnd, 'system', { month: 'long' })

  if (weekStart.getMonth() === weekEnd.getMonth()) {
    return `${startMonth} ${weekStart.getDate()}–${weekEnd.getDate()}, ${weekStart.getFullYear()}`
  }
  if (weekStart.getFullYear() === weekEnd.getFullYear()) {
    return `${startMonth} ${weekStart.getDate()} – ${endMonth} ${weekEnd.getDate()}, ${weekStart.getFullYear()}`
  }
  return `${startMonth} ${weekStart.getDate()}, ${weekStart.getFullYear()} – ${endMonth} ${weekEnd.getDate()}, ${weekEnd.getFullYear()}`
}

function CalendarSkeleton() {
  return (
    <div className="flex flex-1 flex-col gap-3">
      {/* Desktop: grid skeleton */}
      <div className="hidden md:flex md:flex-1 md:flex-col gap-2">
        <div className="flex gap-1">
          {[1, 2, 3, 4, 5, 6, 7].map((i) => (
            <div key={i} className="flex-1 h-8 rounded skeleton-shimmer" />
          ))}
        </div>
        <div className="flex-1 rounded-lg skeleton-shimmer" />
      </div>
      {/* Mobile: agenda skeleton */}
      <div className="flex flex-col gap-2 md:hidden">
        {[1, 2, 3].map((i) => (
          <div key={i} className="flex items-start gap-3 rounded-lg border border-[rgb(var(--border))]/50 p-3">
            <div className="mt-1 h-2 w-2 rounded-full skeleton-shimmer" />
            <div className="flex-1 space-y-2">
              <div className="h-4 rounded skeleton-shimmer" style={{ width: `${50 + i * 10}%` }} />
              <div className="h-3 w-24 rounded skeleton-shimmer" />
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

interface CreateDialogState {
  startDate: Date
  endDate: Date
  allDay: boolean
}

function CalendarPageBody() {
  const t = useTranslations('Collections')
  const calendarText = useTranslations('CalendarWorkspace')
  const planningText = useTranslations('CalendarViewsPlanning')
  const locale = useLocale()
  const canWrite = useAuthStore((s) => s.canWrite())
  const nativeEvents = useCalendarStore((s) => s.events)
  const connected = useConnectedCalendars()
  // Keep the connected replica events while hiding retired Birthdays calendars and
  // non-generated events from an active Birthdays calendar.
  const events = useShownEventsOf(useMemo(() => [...nativeEvents, ...connected.events], [nativeEvents, connected.events]))
  const isLoading = useDomainInitializing('calendar') && events.length === 0
  const currentView = useCalendarStore((s) => s.currentView)
  const currentDate = useCalendarStore((s) => s.currentDate)
  const navigateForward = useCalendarStore((s) => s.navigateForward)
  const navigateBackward = useCalendarStore((s) => s.navigateBackward)
  const navigateToday = useCalendarStore((s) => s.navigateToday)
  const setCurrentDate = useCalendarStore((s) => s.setCurrentDate)
  const selectedEventId = useCalendarStore((s) => s.selectedEventId)
  const setSelectedEvent = useCalendarStore((s) => s.setSelectedEvent)
  const shownNativeCalendars = useShownCalendars()
  const calendars = useMemo(() => [...shownNativeCalendars, ...connected.calendars], [shownNativeCalendars, connected.calendars])
  const dateFormat = usePreferencesStore((s) => s.dateFormat)
  const timeFormat = usePreferencesStore((s) => s.timeFormat)
  const defaultTimezonePref = usePreferencesStore((s) => s.defaultTimezone)
  const firstDayOfWeek = usePreferencesStore((s) => s.firstDayOfWeek)
  const userTz = resolveUserTimezone(defaultTimezonePref)

  const [createDialog, setCreateDialog] = useState<CreateDialogState | null>(null)
  const [eventInstanceDate, setEventInstanceDate] = useState<Date | undefined>(undefined)
  const [collectionSheetOpen, setCollectionSheetOpen] = useState(false)
  const [mobileCalendarMode, setMobileCalendarMode] = useState<MobileCalendarMode>('agenda')
  const firstContentPaintLoggedRef = useRef(false)

  // Experimental planning view (#286): tasks beside the desktop week grid.
  const planningEnabled = usePlanningEnabled()
  const planningDisposition = usePlanningDisposition()
  const planningDuration = usePlanningDuration()
  const defaultCalendarId = useCalendarListStore((s) => s.defaultCalendarId)
  const [planningOpen, setPlanningOpenState] = useState(false)
  // Read after mount so the server-rendered and first client render agree.
  useEffect(() => { setPlanningOpenState(readPlanningSidebarOpen()) }, [])
  const [planCalendarId, setPlanCalendarId] = useState<string | undefined>(undefined)
  const [armedTaskId, setArmedTaskId] = useState<string | null>(null)
  const [pendingTaskIds, setPendingTaskIds] = useState<ReadonlySet<string>>(new Set())
  // The last placement's outcome, shown in the sidebar until the next planning action.
  const [planNote, setPlanNote] = useState<PlanNote | null>(null)
  const showPlanning = planningEnabled && planningOpen && canWrite
  // A placement's result goes to the sidebar only while the sidebar is shown and nothing newer
  // happened there; otherwise (another placement, a new Place, closing it, leaving Calendar) it is a toast.
  const showPlanningRef = useRef(showPlanning)
  const planActionRef = useRef(0)
  useEffect(() => { showPlanningRef.current = showPlanning }, [showPlanning])
  useEffect(() => () => { showPlanningRef.current = false }, [])
  // Tasks land in a time slot, so placing works only in the week view; the sidebar stays open in month view.
  const canPlace = showPlanning && currentView === 'week'
  const setPlanningOpen = useCallback((open: boolean) => {
    setPlanningOpenState(open)
    setArmedTaskId(null)
    setPlanNote(null)
    planActionRef.current += 1
    try { localStorage.setItem(PLANNING_SIDEBAR_KEY, open ? '1' : '0') } catch { /* this browser only; not saving is harmless */ }
  }, [])
  const effectivePlanCalendarId = useMemo(() => {
    if (!showPlanning) return undefined
    const options = plannableCalendars()
    if (planCalendarId && options.some((c) => c.id === planCalendarId)) return planCalendarId
    return (options.find((c) => c.id === defaultCalendarId) ?? options[0])?.id
  }, [showPlanning, planCalendarId, defaultCalendarId, calendars]) // eslint-disable-line react-hooks/exhaustive-deps

  // The armed task's Place form may pick another calendar or length for its one event; a slot click
  // then uses them too. Drags keep the sidebar defaults, which the grid's drop preview shows. Null
  // while no form is shown.
  const armedOptionsRef = useRef<ArmedPlaceOptions | null>(null)
  const setArmedOptions = useCallback((options: ArmedPlaceOptions | null) => { armedOptionsRef.current = options }, [])

  const placeTask = useCallback(async (taskId: string, start: Date, options?: PlaceOptions): Promise<'done' | 'error' | undefined> => {
    const calendarId = options?.calendarId ?? effectivePlanCalendarId
    if (!calendarId) return undefined
    setArmedTaskId(null)
    setPlanNote(null)
    const action = ++planActionRef.current
    setPendingTaskIds((ids) => new Set(ids).add(taskId))
    const epoch = getAccountEpoch()
    try {
      const result = await planTask(taskId, start, calendarId, planningDisposition, options?.durationMinutes ?? planningDuration)
      // Results describe this account's data: never show them after a sign-out or account switch.
      if (!isCurrentAccountEpoch(epoch)) return undefined
      const message = planTaskMessage(result, planningText, formatLocale(locale))
      if (result.kind === 'error') showErrorToast(message)
      else if (showPlanningRef.current && planActionRef.current === action) setPlanNote({ taskId, message, hidesTask: resultHidesTask(result) })
      else showSuccessToast(`${result.title || planningText('untitled')}: ${message}`)
      return result.kind
    } finally {
      setPendingTaskIds((ids) => {
        const next = new Set(ids)
        next.delete(taskId)
        return next
      })
    }
  }, [effectivePlanCalendarId, planningDisposition, planningDuration, planningText, locale])
  const armTask = useCallback((taskId: string | null) => {
    if (taskId) {
      setPlanNote(null)
      planActionRef.current += 1
    }
    setArmedTaskId(taskId)
  }, [])

  /** The armed task's form options for a slot click; false when its length is invalid. */
  const armedPlaceOptions = useCallback((): PlaceOptions | undefined | false => {
    const options = armedOptionsRef.current
    if (!options) return undefined
    if (options.durationMinutes === null) {
      showErrorToast(planningText('placeForm.durationError', { min: PLANNING_DURATION_MIN, max: PLANNING_DURATION_MAX }))
      return false
    }
    return { calendarId: options.calendarId, durationMinutes: options.durationMinutes }
  }, [planningText])

  const handleTaskDrop = useCallback((start: Date, dataTransfer: DataTransfer) => {
    const taskId = dataTransfer.getData(TASK_DRAG_TYPE)
    if (taskId) void placeTask(taskId, start)
  }, [placeTask])

  const dateLabel = useMemo(
    () => formatDateRange(currentDate, currentView, dateFormat, firstDayOfWeek),
    [currentDate, currentView, dateFormat, firstDayOfWeek],
  )
  const mobileDateLabel = useMemo(
    () => formatDateRange(
      currentDate,
      mobileCalendarMode === 'agenda' ? currentView : mobileCalendarMode,
      dateFormat,
      firstDayOfWeek,
    ),
    [currentDate, currentView, dateFormat, firstDayOfWeek, mobileCalendarMode],
  )

  const currentDateForNote = currentDate instanceof Date ? currentDate : new Date(currentDate)

  // The Place form starts on a day of the week on screen.
  const planWeekStart = useMemo(
    () => startOfWeek(currentDate instanceof Date ? currentDate : new Date(currentDate), firstDayOfWeek),
    [currentDate, firstDayOfWeek],
  )

  // Active calendar-week indicator (#292). Shown in week view; respects the
  // first-day-of-week preference (ISO-8601 for Monday-start). Updates as the
  // user navigates because it derives from currentDate.
  const weekNumber = useMemo(
    () => (currentView === 'week' ? getWeekNumber(currentDate, firstDayOfWeek) : null),
    [currentView, currentDate, firstDayOfWeek],
  )

  const visibleCalendarIds = useMemo(
    () => {
      const visibleIds = calendars.filter((calendar) => calendar.visible).map((calendar) => calendar.id)
      return new Set(calendars.length === 0 ? ['default', ...visibleIds] : visibleIds)
    },
    [calendars],
  )

  const visibleEvents = useMemo(
    () => events.filter((event) => visibleCalendarIds.has(event.calendarId ?? 'default')),
    [events, visibleCalendarIds],
  )

  useEffect(() => {
    if (isLoading || firstContentPaintLoggedRef.current) return
    const requestFrame = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame
      : (callback: FrameRequestCallback) => window.setTimeout(() => callback(Date.now()), 0)
    const cancelFrame = typeof cancelAnimationFrame === 'function'
      ? cancelAnimationFrame
      : (handle: number) => window.clearTimeout(handle)
    let cancelled = false
    const frame = requestFrame(() => {
      if (cancelled || firstContentPaintLoggedRef.current) return
      firstContentPaintLoggedRef.current = true
      logCalendarPaintTiming({
        view: currentView,
        totalEventCount: events.length,
        visibleEventCount: visibleEvents.length,
        visibleCalendarCount: calendars.filter((calendar) => calendar.visible).length,
        hasEvents: visibleEvents.length > 0,
      })
    })
    return () => {
      cancelled = true
      cancelFrame(frame)
    }
  }, [calendars, currentView, events.length, isLoading, visibleEvents.length])

  // Search
  const searchQuery = useCalendarStore((s) => s.searchQuery)
  const setSearchQuery = useCalendarStore((s) => s.setSearchQuery)
  // getFilteredEvents builds a new array for a non-empty query; shallow comparison keeps the
  // selected snapshot stable while its events are unchanged, so typing a search cannot loop.
  const nativeResults = useCalendarStore(useShallow((s) => s.getFilteredEvents()))
  const filteredEvents = useShownEventsOf(useMemo(() => {
    const query = searchQuery.trim().toLowerCase()
    return [...nativeResults, ...connected.events.filter(event => [event.title, event.location, event.description, ...(event.categories ?? [])]
      .some(text => text?.toLowerCase().includes(query)))]
  }, [nativeResults, connected.events, searchQuery]))
  const calendarColors = useMemo(() => {
    const colors = new Map<string, string>()
    for (const calendar of calendars) colors.set(calendar.id, calendar.color)
    if (!colors.has('default')) colors.set('default', '#10b981')
    return colors
  }, [calendars])
  // Results render only for a query, and an empty query returns every event, so recurrences are
  // expanded only while there is something to search for.
  const searching = searchQuery.trim() !== ''
  const visibleSearchResults = useMemo(
    () => searching
      ? toSearchResults(filteredEvents.filter((event) => visibleCalendarIds.has(event.calendarId ?? 'default')))
      : [],
    [searching, filteredEvents, visibleCalendarIds],
  )

  const handleSlotClick = useCallback((slot: SlotClickEvent) => {
    if (!canWrite) return
    if (canPlace && armedTaskId && !slot.allDay) {
      const options = armedPlaceOptions()
      if (options !== false) void placeTask(armedTaskId, slot.startDate, options)
      return
    }
    setCreateDialog({
      startDate: slot.startDate,
      endDate: slot.endDate,
      allDay: slot.allDay,
    })
  }, [canWrite, canPlace, armedTaskId, placeTask, armedPlaceOptions])

  const handleCreateDialogClose = useCallback(() => {
    setCreateDialog(null)
  }, [])

  const handleEventClick = useCallback((info: EventClickInfo) => {
    setEventInstanceDate(info.instanceDate)
    // Close create dialog if open
    setCreateDialog(null)
  }, [])

  const handleEventDetailClose = useCallback(() => {
    setSelectedEvent(null)
    setEventInstanceDate(undefined)
  }, [setSelectedEvent])

  const selectedEvent = useMemo(
    () => (selectedEventId ? events.find((e) => e.id === selectedEventId) : undefined),
    [selectedEventId, events],
  )

  const handleMobileNavigateBackward = useCallback(() => {
    if (mobileCalendarMode !== 'agenda') {
      setCurrentDate(addDays(currentDate, mobileCalendarMode === 'threeDay' ? -3 : -7))
      return
    }
    navigateBackward()
  }, [currentDate, mobileCalendarMode, navigateBackward, setCurrentDate])

  const handleMobileNavigateForward = useCallback(() => {
    if (mobileCalendarMode !== 'agenda') {
      setCurrentDate(addDays(currentDate, mobileCalendarMode === 'threeDay' ? 3 : 7))
      return
    }
    navigateForward()
  }, [currentDate, mobileCalendarMode, navigateForward, setCurrentDate])

  const searchResults = searchQuery.trim() !== '' ? (
    <div className="mt-2 max-w-md space-y-1">
      {visibleSearchResults.map(({ event: e, startDate, instanceDate }) => {
        const calendarId = e.calendarId ?? 'default'
        const calendarName = calendars.find((calendar) => calendar.id === calendarId)?.name
        return (
          <button
            key={e.id}
            type="button"
            onClick={() => {
              useCalendarStore.getState().setCurrentDate(new Date(startDate))
              useCalendarStore.getState().setSelectedEvent(e.id)
              setEventInstanceDate(instanceDate)
            }}
            className="w-full text-left rounded-md px-3 py-2 hover:bg-[rgb(var(--surface))]"
          >
            <div className="flex items-center gap-2">
              <span
                aria-hidden="true"
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ backgroundColor: calendarColors.get(calendarId) ?? '#10b981' }}
              />
              <span className="text-sm font-medium text-[rgb(var(--foreground))] truncate">{e.title || calendarText('untitled')}</span>
            </div>
            <div className="ml-4 text-xs text-[rgb(var(--muted))] truncate">
              {calendarName ? `${calendarName} · ` : ''}{formatSearchResultDate(e.floating && !e.allDay ? floatingToDisplay(startDate, userTz) : startDate, dateFormat, timeFormat, userTz, e.allDay, locale)}
            </div>
          </button>
        )
      })}
      {visibleSearchResults.length === 0 && (
        <div className="text-xs text-[rgb(var(--muted))]">{calendarText('noResults')}</div>
      )}
    </div>
  ) : null

  return (
    <div className="flex h-full flex-col gap-3">
      {/* Desktop toolbar */}
      <div className="hidden md:flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <button
            onClick={navigateToday}
            className="no-min-size rounded-md border border-[rgb(var(--border))] px-3 py-1.5 text-sm font-medium text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2"
          >
            {calendarText('today')}
          </button>
          <button
            onClick={navigateBackward}
            className="no-min-size rounded-md p-1.5 text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2"
            aria-label={calendarText('previous')}
          >
            <ChevronLeft className="h-5 w-5" />
          </button>
          <button
            onClick={navigateForward}
            className="no-min-size rounded-md p-1.5 text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2"
            aria-label={calendarText('next')}
          >
            <ChevronRight className="h-5 w-5" />
          </button>
          <h2 className="text-lg font-semibold text-[rgb(var(--foreground))]">{dateLabel}</h2>
          {weekNumber !== null && (
            <span
              className="rounded-md bg-[rgb(var(--surface))] px-2 py-0.5 text-xs font-medium text-[rgb(var(--muted))]"
              title={calendarText('calendarWeek')}
            >
              {calendarText('week', { number: weekNumber })}
            </span>
          )}
          <CalendarTimezoneNote displayTz={userTz} refDate={currentDateForNote} />
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <CalendarViewSwitcher />
          {/* Read-only accounts can't create events; the read-only banner explains why. */}
          {canWrite && (
            <button
              onClick={() => {
                const now = new Date()
                const start = snapTo30Min(now)
                const end = new Date(start)
                end.setHours(end.getHours() + 1)
                setCreateDialog({ startDate: start, endDate: end, allDay: false })
              }}
              className="flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-emerald-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2"
              aria-label={calendarText('newEvent')}
            >
              <Plus className="h-4 w-4" />
              <span className="hidden lg:inline">{calendarText('newEvent')}</span>
            </button>
          )}
        </div>
      </div>

      {/* Mobile toolbar */}
      <div className="flex flex-col gap-2 md:hidden">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1">
            <button
              onClick={handleMobileNavigateBackward}
              className="max-md:min-h-[44px] max-md:min-w-[44px] max-md:flex max-md:items-center max-md:justify-center rounded-md text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] active:bg-[rgb(var(--surface))] transition-colors"
              aria-label={calendarText('previous')}
            >
              <ChevronLeft className="h-5 w-5" />
            </button>
            <button
              onClick={navigateToday}
              className="max-md:min-h-[44px] max-md:min-w-[44px] max-md:flex max-md:items-center max-md:justify-center rounded-md px-3 text-sm font-medium text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] active:bg-[rgb(var(--border))] transition-colors"
            >
              {calendarText('today')}
            </button>
            <button
              onClick={handleMobileNavigateForward}
              className="max-md:min-h-[44px] max-md:min-w-[44px] max-md:flex max-md:items-center max-md:justify-center rounded-md text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] active:bg-[rgb(var(--surface))] transition-colors"
              aria-label={calendarText('next')}
            >
              <ChevronRight className="h-5 w-5" />
            </button>
          </div>
          <button
            onClick={() => setCollectionSheetOpen(true)}
            className="touch-target md:hidden rounded-md text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] active:bg-[rgb(var(--surface))] transition-colors"
            aria-label={t('manageCalendars')}
          >
            <Folder className="h-5 w-5" />
          </button>
        </div>
        <div className="flex items-center gap-2 px-1">
          <h2 className="text-base font-semibold text-[rgb(var(--foreground))]">{mobileDateLabel}</h2>
          {mobileCalendarMode === 'agenda' && weekNumber !== null && (
            <span
              className="rounded-md bg-[rgb(var(--surface))] px-2 py-0.5 text-xs font-medium text-[rgb(var(--muted))]"
              title={calendarText('calendarWeek')}
            >
              {calendarText('week', { number: weekNumber })}
            </span>
          )}
        </div>
        <CalendarTimezoneNote displayTz={userTz} refDate={currentDateForNote} className="px-1" />
        <div className="flex items-center gap-1 px-1" role="group" aria-label={calendarText('mobileView')}>
          <button
            type="button"
            onClick={() => setMobileCalendarMode('agenda')}
            aria-pressed={mobileCalendarMode === 'agenda'}
            className={`max-md:min-h-[44px] rounded-md px-3 text-sm font-medium transition-colors ${
              mobileCalendarMode === 'agenda'
                ? 'bg-[rgb(var(--primary-strong))] text-white'
                : 'text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] active:bg-[rgb(var(--surface))]'
            }`}
          >
            {calendarText('agenda')}
          </button>
          <button
            type="button"
            onClick={() => setMobileCalendarMode('threeDay')}
            aria-pressed={mobileCalendarMode === 'threeDay'}
            className={`max-md:min-h-[44px] rounded-md px-3 text-sm font-medium transition-colors ${
              mobileCalendarMode === 'threeDay'
                ? 'bg-[rgb(var(--primary-strong))] text-white'
                : 'text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] active:bg-[rgb(var(--surface))]'
            }`}
          >
            {calendarText('threeDays')}
          </button>
          <button
            type="button"
            onClick={() => setMobileCalendarMode('sevenDay')}
            aria-pressed={mobileCalendarMode === 'sevenDay'}
            className={`max-md:min-h-[44px] rounded-md px-3 text-sm font-medium transition-colors ${
              mobileCalendarMode === 'sevenDay'
                ? 'bg-[rgb(var(--primary-strong))] text-white'
                : 'text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] active:bg-[rgb(var(--surface))]'
            }`}
          >
            {calendarText('sevenDays')}
          </button>
        </div>
      </div>

      <ConnectedCalendarStatus />

      {/* Content */}
      {isLoading ? (
        <CalendarSkeleton />
      ) : (
        <>
          {/* Search bar */}
          <div className="px-1">
            <div className="hidden md:block">
              <div className="relative max-w-md">
                <SearchIcon className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[rgb(var(--muted))]" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={calendarText('searchPlaceholder')}
                  aria-label={calendarText('search')}
                  className="w-full rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] pl-9 pr-3 py-2 text-sm text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-transparent"
                />
              </div>
              {searchResults}
            </div>

            {/* Mobile search: inline above agenda */}
            <div className="md:hidden mb-2">
              <div className="relative">
                <SearchIcon className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[rgb(var(--muted))]" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={calendarText('searchPlaceholder')}
                  aria-label={calendarText('search')}
                  className="w-full rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] pl-9 pr-3 py-2 text-sm text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-transparent"
                />
              </div>
              {searchResults}
            </div>
          </div>

          {/* Desktop: schedule-x grid */}
          <div className="hidden md:flex md:flex-1 md:min-h-0">
            <CalendarGrid
              events={visibleEvents}
              onSlotClick={handleSlotClick}
              onEventClick={handleEventClick}
              externalDragType={canPlace ? TASK_DRAG_TYPE : undefined}
              onExternalDrop={canPlace ? handleTaskDrop : undefined}
              externalDropMinutes={planningDuration}
            />
            {planningEnabled && canWrite && (
              <RightSidebarPortal>
                {showPlanning ? (
                  <PlanningPanel
                    calendarId={effectivePlanCalendarId}
                    onCalendarChange={setPlanCalendarId}
                    armedTaskId={armedTaskId}
                    onArm={armTask}
                    pendingTaskIds={pendingTaskIds}
                    note={planNote}
                    onNoteDone={() => setPlanNote(null)}
                    canPlace={canPlace}
                    onClose={() => setPlanningOpen(false)}
                    duration={planningDuration}
                    weekStart={planWeekStart}
                    onPlace={placeTask}
                    onArmedOptionsChange={setArmedOptions}
                  />
                ) : (
                  <div className="flex w-14 shrink-0 flex-col items-center border-l border-[rgb(var(--border))] bg-[rgb(var(--surface))] py-3">
                    <button
                      type="button"
                      onClick={() => setPlanningOpen(true)}
                      aria-expanded={false}
                      aria-label={calendarText('showTasksSidebar')}
                      title={calendarText('showTasks')}
                      className="no-min-size flex flex-col items-center gap-2 rounded-md px-2 py-2 text-[rgb(var(--muted))] transition-colors hover:bg-[rgb(var(--background))] hover:text-[rgb(var(--foreground))] focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
                    >
                      <PanelRightOpen className="h-5 w-5" aria-hidden="true" />
                      <span className="text-xs font-medium [writing-mode:vertical-rl]">{calendarText('tasks')}</span>
                    </button>
                  </div>
                )}
              </RightSidebarPortal>
            )}
          </div>

          {/* Mobile: upcoming agenda list or multi-day grid */}
          <div className="flex flex-col flex-1 min-h-0 md:hidden">
            {mobileCalendarMode === 'agenda' ? (
              <PullToRefresh>
                <AgendaView
                  events={visibleEvents}
                  currentDate={currentDate}
                  calendars={calendars}
                  mode="upcoming"
                  onEventClick={(id, instanceDate) => {
                    setSelectedEvent(id)
                    setEventInstanceDate(instanceDate)
                  }}
                />
              </PullToRefresh>
            ) : (
              <div className="mobile-calendar-grid-scroll flex flex-1 min-h-[520px] overflow-x-auto overflow-y-hidden pb-1">
                <CalendarGrid
                  key={mobileCalendarMode}
                  displayView={mobileCalendarMode}
                  events={visibleEvents}
                  onSlotClick={handleSlotClick}
                  onEventClick={handleEventClick}
                />
              </div>
            )}
          </div>
        </>
      )}

      {/* Create event dialog (GNOME-style centered modal) */}
      {createDialog && (
        <EventDialog
          mode="create"
          startDate={createDialog.startDate}
          endDate={createDialog.endDate}
          allDay={createDialog.allDay}
          onClose={handleCreateDialogClose}
        />
      )}

      {/* Edit event dialog (GNOME-style centered modal) */}
      {selectedEvent && (
        <EventDialog
          key={selectedEvent.id}
          mode="edit"
          event={selectedEvent}
          instanceDate={eventInstanceDate}
          onClose={handleEventDetailClose}
        />
      )}

      {/* Mobile floating add button */}
      <FloatingAddButton />

      {/* Mobile collection management sheet */}
      <MobileCollectionSheet
        type="calendar"
        open={collectionSheetOpen}
        onClose={() => setCollectionSheetOpen(false)}
      />
    </div>
  )
}

export default function CalendarPage() {
  const preferenceStatus = usePreferencesSyncStore((state) => state.status)
  const accountKey = useAuthStore((state) => state.user?.email ?? 'no-account')
  const preferencesTerminal = preferenceStatus === 'ready' || preferenceStatus === 'unavailable' || preferenceStatus === 'failed'

  if (!preferencesTerminal) {
    return <div className="flex h-full flex-col"><CalendarSkeleton /></div>
  }

  return <CalendarPageBody key={accountKey} />
}
