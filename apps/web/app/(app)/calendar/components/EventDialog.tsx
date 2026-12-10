'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Trash2, MapPin, Clock, AlignLeft, Repeat, Pencil, Bell, X, CalendarDays, Tag } from 'lucide-react'
import { useLocale, useTranslations } from 'next-intl'
import { LabelEditor } from '@/app/components/LabelEditor'
import { useCalendarStore, type CalendarSaveError, type StoredCalendarEvent } from '@/app/stores/use-calendar-store'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { showErrorToast } from '@/app/stores/use-toast-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { isConnectedId } from '@/app/lib/connected-calendar-id'
import { useConnectedCalendars } from '@/app/stores/connected-calendars'
import { useCalendarListStore } from '@/app/stores/use-calendar-list-store'
import { useShownCalendars } from '@/app/lib/birthday-calendar/shown'
import { useManagedBirthdayCalendarIds } from '@/app/lib/birthday-calendar/session'
import { BirthdayContactLink } from './BirthdayContactLink'
import { RecurrencePicker } from './RecurrencePicker'
import { RecurrenceScopeDialog, type RecurrenceScope } from './RecurrenceScopeDialog'
import type { CalendarEvent, DateFormat, VAlarm } from '@silentsuite/core'
import { resolveTimeZone, buildAlarmTrigger, eventOccurrenceWallClock, gapWallClock, occurrenceEnd, parseAlarmTriggerMinutes, validStartWallClock } from '@silentsuite/core'
import { useNotifications } from '@/app/providers/notification-provider'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { dateFormatExample, formatDate, formatEventDateInput, formatLocale, parseEventDateInput } from '@/app/lib/date'
import { canWriteCollection, findItemCollection } from '@/app/lib/collection-access'
import { Globe } from 'lucide-react'
import {
  formatDateForInputInZone,
  formatTimeForInputInZone,
  deviceTimezone,
  instantFromWallClock,
  resolveUserTimezone,
  shortTimezoneLabel,
  timezoneOptions,
} from '@/app/lib/tz'
import { inclusiveAllDayEndDate } from '../lib/all-day'
import { overriddenOccurrence } from '../lib/calendar-grid-events'

// ---------------------------------------------------------------------------
// Time formatting (respects user preference)
// ---------------------------------------------------------------------------

function makeFormatTime(hour12: boolean, tz: string, locale: string) {
  return function formatTime(date: Date): string {
    return date.toLocaleTimeString(locale, {
      hour: 'numeric',
      minute: '2-digit',
      hour12,
      timeZone: resolveTimeZone(tz) ?? 'UTC',
    })
  }
}
import { useFocusTrap } from '@/app/lib/use-focus-trap'
import { useAndroidOverlayBack } from '@/app/lib/use-android-overlay-back'
import { ReportFailureLink } from '@/app/components/report-failure-link'

type EventTimeFormat = '12h' | '24h'

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

interface EventDialogProps {
  /** 'create' or 'edit' mode */
  mode: 'create' | 'edit'
  /** Pre-filled start date (from clicked time slot) */
  startDate?: Date
  /** Pre-filled end date */
  endDate?: Date
  /** Pre-filled all-day flag */
  allDay?: boolean
  /** Existing event for edit mode */
  event?: StoredCalendarEvent
  /** Instance date for recurring event operations */
  instanceDate?: Date
  /** Close handler */
  onClose: () => void
}

// ---------------------------------------------------------------------------
// Helper functions
// ---------------------------------------------------------------------------

// formatTime is created per-render via makeFormatTime — see below

/** All-day events have undefined event.timezone and are stored as local-midnight
 * Date objects, so their wall-clock components are read in browser-local. Timed
 * events use the event's TZ (or user default) to read/write wall-clock components. */
function formatTimeForInput(date: Date, tz: string | undefined): string {
  if (!tz) {
    const h = String(date.getHours()).padStart(2, '0')
    const m = String(date.getMinutes()).padStart(2, '0')
    return `${h}:${m}`
  }
  return formatTimeForInputInZone(date, resolveTimeZone(tz) ?? 'UTC')
}

function normalizeTimeFormat(timeFormat: string): EventTimeFormat {
  return timeFormat === '24h' ? '24h' : '12h'
}

export function formatEventTimeInput(value: string, timeFormat: string): string {
  const match = /^(\d{2}):(\d{2})$/.exec(value)
  if (!match) return value

  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour > 23 || minute > 59) return value

  if (normalizeTimeFormat(timeFormat) === '24h') {
    return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
  }

  const meridiem = hour >= 12 ? 'PM' : 'AM'
  const displayHour = hour % 12 === 0 ? 12 : hour % 12
  return `${displayHour}:${String(minute).padStart(2, '0')} ${meridiem}`
}

export function parseEventTimeInput(input: string, timeFormat: string): string | null {
  const value = input.trim().replace(/\s+/g, ' ')
  if (!value) return null

  const meridiemMatch = /^(\d{1,2})(?::([0-5]\d))?\s*([ap])\.?m\.?$/i.exec(value)
  if (meridiemMatch) {
    const rawHour = Number(meridiemMatch[1])
    const minute = Number(meridiemMatch[2] ?? '00')
    if (rawHour < 1 || rawHour > 12) return null
    const meridiem = meridiemMatch[3]!.toLowerCase()
    const hour = meridiem === 'p' ? (rawHour % 12) + 12 : rawHour % 12
    return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
  }

  const twentyFourHourMatch = /^(\d{1,2}):([0-5]\d)$/.exec(value)
  if (!twentyFourHourMatch) return null

  const hour = Number(twentyFourHourMatch[1])
  const minute = Number(twentyFourHourMatch[2])
  if (hour > 23) return null

  if (normalizeTimeFormat(timeFormat) === '12h' && hour >= 1 && hour <= 12) {
    return null
  }

  // 12-hour users may still paste or type a stored 24-hour HH:mm value;
  // normalize it back to storage format and let the display formatter add AM/PM.
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

export { dateFormatExample, formatEventDateInput, parseEventDateInput }

const PRESET_ALARM_MINUTES = ['0', '5', '15', '30', '60', '1440'] as const

function isPresetAlarm(value: string): boolean {
  return PRESET_ALARM_MINUTES.includes(value as typeof PRESET_ALARM_MINUTES[number])
}

function normalizeAlarmMinutes(value: string): string | null {
  const minutes = Number(value)
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 525600) return null
  return String(minutes)
}

function alarmToVAlarm(minutes: string, title: string): VAlarm | null {
  const normalized = normalizeAlarmMinutes(minutes)
  if (!normalized) return null
  return {
    action: 'DISPLAY' as const,
    trigger: buildAlarmTrigger(Number(normalized)),
    description: title.trim(),
  }
}

interface AlarmRow {
  value: string | null
  initial: string | null
  source?: VAlarm
}

function alarmRow(alarm: VAlarm): AlarmRow {
  const param = (key: string) => alarm.triggerParams?.[key]?.replace(/^"(.*)"$/, '$1').toUpperCase()
  const minutes = parseAlarmTriggerMinutes(alarm.trigger)
  const value = alarm.action.toUpperCase() === 'DISPLAY' && (!param('RELATED') || param('RELATED') === 'START')
    && (!param('VALUE') || param('VALUE') === 'DURATION') && minutes !== null && Number.isInteger(minutes)
    && minutes >= 0 && minutes <= 525600 ? String(minutes) : null
  return { value, initial: value, source: alarm }
}

function rowAlarm(row: AlarmRow, title: string): VAlarm | null {
  if (row.source && row.value === row.initial) return row.source
  return row.value === null ? null : alarmToVAlarm(row.value, title)
}

function formatDateForInput(date: Date, tz: string | undefined): string {
  if (!tz) {
    const y = date.getFullYear()
    const m = String(date.getMonth() + 1).padStart(2, '0')
    const d = String(date.getDate()).padStart(2, '0')
    return `${y}-${m}-${d}`
  }
  return formatDateForInputInZone(date, resolveTimeZone(tz) ?? 'UTC')
}

function formatDateForDisplay(date: Date, tz: string | undefined, locale: string): string {
  const pref = usePreferencesStore.getState().dateFormat
  if (pref === 'system') {
    return date.toLocaleDateString(formatLocale(locale), {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      ...(tz ? { timeZone: resolveTimeZone(tz) ?? 'UTC' } : {}),
    })
  }

  const weekday = date.toLocaleDateString(formatLocale(locale), { weekday: 'short', ...(tz ? { timeZone: resolveTimeZone(tz) ?? 'UTC' } : {}) })
  const datePart = formatDate(date, pref)
  return `${weekday} ${datePart}`
}

/** Date (YYYY-MM-DD) and time (HH:MM) inputs of the form's start and end. */
interface WallInputs {
  startDate: string
  startTime: string
  endDate: string
  endTime: string
}

/** The inputs an existing event opens with, read in `tz` (all-day ends shown inclusive). */
function editWallInputs(event: CalendarEvent, tz: string | undefined): WallInputs {
  // A DST-gap start keeps its intended wall clock, which the instant alone would show shifted.
  const wall = validStartWallClock(event)
  const end = event.allDay ? inclusiveAllDayEndDate(event.endDate) : event.endDate
  return {
    startDate: wall ? `${wall.slice(0, 4)}-${wall.slice(4, 6)}-${wall.slice(6, 8)}` : formatDateForInput(event.startDate, tz),
    startTime: wall ? `${wall.slice(9, 11)}:${wall.slice(11, 13)}` : formatTimeForInput(event.startDate, tz),
    endDate: formatDateForInput(end, tz),
    endTime: formatTimeForInput(end, tz),
  }
}

/**
 * The occurrence of `master` at `instance` as an event of its own: its start, its end and, for a
 * start in a DST gap, the series' intended wall clock. The store seeds scoped copies the same way.
 */
function occurrenceOf(master: CalendarEvent, instance: Date): CalendarEvent {
  const intended = eventOccurrenceWallClock(master, instance)
  const wall = intended ? gapWallClock(master.timezone, intended) : undefined
  const occurrence: CalendarEvent = { ...master, startDate: instance, endDate: occurrenceEnd(master, instance) }
  if (wall) occurrence.startWallClock = wall
  else delete occurrence.startWallClock
  return occurrence
}

function civilOf(dateIso: string, time: string): number {
  const [y, m, d] = dateIso.split('-').map(Number)
  const [h, min] = time.split(':').map(Number)
  return Date.UTC(y!, m! - 1, d!, h!, min!)
}

function civilInputs(civil: number): [string, string] {
  const c = new Date(civil)
  const pad = (n: number) => String(n).padStart(2, '0')
  return [`${c.getUTCFullYear()}-${pad(c.getUTCMonth() + 1)}-${pad(c.getUTCDate())}`, `${pad(c.getUTCHours())}:${pad(c.getUTCMinutes())}`]
}

/**
 * Apply the change made to an occurrence's inputs (`from` to `to`) to the series' own inputs, as
 * wall-clock date and time arithmetic: moving one occurrence by an hour or a day moves the series
 * start by the same hour or day.
 */
function shiftWallInputs(series: WallInputs, from: WallInputs, to: WallInputs): WallInputs {
  const [startDate, startTime] = civilInputs(
    civilOf(series.startDate, series.startTime) + civilOf(to.startDate, to.startTime) - civilOf(from.startDate, from.startTime),
  )
  const [endDate, endTime] = civilInputs(
    civilOf(series.endDate, series.endTime) + civilOf(to.endDate, to.endTime) - civilOf(from.endDate, from.endTime),
  )
  return { startDate, startTime, endDate, endTime }
}

/** The message (CalendarEditor key) shown beside a kept draft. Only a create that was never sent is called unsaved. */
function createFailureMessage(err: unknown): 'unconfirmedSave' | 'notSaved' | null {
  if (!(err instanceof Error) || err.name !== 'CalendarSaveError') return null
  return (err as CalendarSaveError).unconfirmed ? 'unconfirmedSave' : 'notSaved'
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function EventDialog({
  mode,
  startDate: initialStartDate,
  endDate: initialEndDate,
  allDay: initialAllDay = false,
  event: openedEvent,
  instanceDate,
  onClose,
}: EventDialogProps) {
  // The event as the dialog opened it. A sync can replace the store's event while the dialog is
  // open; the form and the changes it saves are read against what was opened, so a save sends only
  // what was edited here and keeps another device's changes to the other fields.
  const [event] = useState(openedEvent)
  const [openedEpoch] = useState(getAccountEpoch)
  // Store actions
  const createEvent = useCalendarStore((s) => s.createEvent)
  const updateEvent = useCalendarStore((s) => s.updateEvent)
  const deleteEvent = useCalendarStore((s) => s.deleteEvent)
  const updateRecurringEvent = useCalendarStore((s) => s.updateRecurringEvent)
  const deleteRecurringEvent = useCalendarStore((s) => s.deleteRecurringEvent)

  const canWriteAccount = useAuthStore((s) => s.canWrite())
  const managedCalendarIds = useManagedBirthdayCalendarIds()
  // A generated birthday changes only through its contact, so its dialog is read-only.
  const isManagedEvent = mode === 'edit' && Boolean(event?.calendarId && managedCalendarIds.includes(event.calendarId))
  const notifications = useNotifications()
  const t = useTranslations('Labels')
  const te = useTranslations('CalendarEditor')
  const tr = useTranslations('CalendarEditorReminders')
  const locale = useLocale()
  const defaultReminder = usePreferencesStore((s) => s.defaultReminder)
  const timeFormat = usePreferencesStore((s) => s.timeFormat)
  const dateFormat = usePreferencesStore((s) => s.dateFormat)
  const defaultTimezonePref = usePreferencesStore((s) => s.defaultTimezone)
  const userTz = resolveUserTimezone(defaultTimezonePref)
  const defaultTimezone = userTz

  // ---------------------------------------------------------------------------
  // Derive initial state
  // ---------------------------------------------------------------------------

  const isEdit = mode === 'edit' && !!event
  // A floating event's times are its stored wall clock, which the app keeps in the device zone, so
  // the form reads and writes them there: they match what the calendar shows in its display zone.
  const isRecurring = isEdit && !!event.recurrenceRule
  // Delete and save go by whether the event is recurring now: another device may have made it
  // recurring, or single, since the dialog opened.
  const isRecurringNow = isEdit && !!openedEvent?.recurrenceRule
  // Without a clicked occurrence (calendar search), "this" means the event's start as it is now.
  const effectiveInstanceDate = instanceDate ?? openedEvent?.startDate ?? new Date()

  // A later occurrence of a series opens at its own date and time, so the form shows what was
  // clicked and "this" / "this and future" edits are made against that occurrence. A generated
  // birthday is read-only, so it also shows the clicked occurrence rather than the series start
  // (a fixed leap year that is neither the birth year nor this year).
  // An occurrence another client moved or changed (a RECURRENCE-ID override) opens as it shows.
  const overridden = useMemo(
    () => (isRecurring && instanceDate ? overriddenOccurrence(event, instanceDate) : undefined),
    [isRecurring, event, instanceDate],
  )
  const occurrence = useMemo(() => {
    if (!isEdit || !instanceDate) return undefined
    if (overridden) return overridden
    if (instanceDate.getTime() === event.startDate.getTime()) return undefined
    if (isRecurring) return occurrenceOf(event, instanceDate)
    if (!isManagedEvent) return undefined
    const shift = instanceDate.getTime() - event.startDate.getTime()
    const shifted: CalendarEvent = {
      ...event,
      startDate: instanceDate,
      endDate: new Date(event.endDate.getTime() + shift),
    }
    delete shifted.startWallClock
    return shifted
  }, [isEdit, isRecurring, isManagedEvent, event, instanceDate, overridden])
  const formEvent = isEdit ? (occurrence ?? event) : undefined
  // A moved occurrence keeps its own time form, which can differ from the series' (timed in an
  // all-day series): the form opens, and compares its all-day flag and zone, in that form.
  const floatingZone = formEvent?.floating && !formEvent.allDay ? deviceTimezone() : undefined
  const ownForm = isEdit && (formEvent!.allDay !== event.allDay || formEvent!.timezone !== event.timezone
    || !!formEvent!.floating !== !!event.floating)

  // Initial all-day flag — needed before form state so we can pick the right
  // TZ for formatting the initial date/time strings.
  const initialIsAllDay = formEvent ? formEvent.allDay : initialAllDay
  const initialFormTz: string | undefined = initialIsAllDay
    ? undefined
    : formEvent
      ? (formEvent.timezone ?? floatingZone ?? userTz)
      : userTz

  // ---------------------------------------------------------------------------
  // Form state
  // ---------------------------------------------------------------------------

  const [title, setTitle] = useState(formEvent ? formEvent.title : '')
  const [location, setLocation] = useState(formEvent ? (formEvent.location || '') : '')
  const [description, setDescription] = useState(formEvent ? (formEvent.description || '') : '')
  const [allDay, setAllDay] = useState(initialIsAllDay)
  // For all-day events, `endDate` follows iCal DTEND;VALUE=DATE convention (exclusive — the day
  // *after* the last day of the event); the form shows the inclusive last day.
  const initialInputs = useMemo((): WallInputs => {
    if (formEvent) return editWallInputs(formEvent, initialFormTz)
    const defaultStart = initialStartDate ?? new Date()
    const defaultEnd = initialEndDate ?? new Date(defaultStart.getTime() + 30 * 60 * 1000)
    return {
      startDate: formatDateForInput(defaultStart, initialFormTz),
      startTime: formatTimeForInput(defaultStart, initialFormTz),
      endDate: formatDateForInput(defaultEnd, initialFormTz),
      endTime: formatTimeForInput(defaultEnd, initialFormTz),
    }
  }, [formEvent, initialFormTz, initialStartDate, initialEndDate])
  const initialStartTime = initialInputs.startTime
  const initialEndTime = initialInputs.endTime
  const initialStartDateIso = initialInputs.startDate
  const initialEndDateIso = initialInputs.endDate
  const [startDate, setStartDate] = useState(initialStartDateIso)
  const [startDateInput, setStartDateInput] = useState(() => formatEventDateInput(initialStartDateIso, dateFormat))
  const [startDateError, setStartDateError] = useState<string | null>(null)
  const [startTime, setStartTime] = useState(initialStartTime)
  const [startTimeInput, setStartTimeInput] = useState(() => formatEventTimeInput(initialStartTime, timeFormat))
  const [endDate, setEndDate] = useState(initialEndDateIso)
  const [endDateInput, setEndDateInput] = useState(() => formatEventDateInput(initialEndDateIso, dateFormat))
  const [endDateError, setEndDateError] = useState<string | null>(null)
  const [endTime, setEndTime] = useState(initialEndTime)
  const [endTimeInput, setEndTimeInput] = useState(() => formatEventTimeInput(initialEndTime, timeFormat))
  const [recurrenceRule, setRecurrenceRule] = useState<string | null>(
    isEdit ? event.recurrenceRule : null,
  )
  const [categories, setCategories] = useState<string[]>(
    formEvent ? (formEvent.categories ?? []) : [],
  )
  const [alarms, setAlarms] = useState<AlarmRow[]>(() => {
    if (isEdit) return (event.alarms ?? []).map(alarmRow)
    return defaultReminder !== 'none' ? [{ value: defaultReminder, initial: defaultReminder }] : []
  })

  // Timezone state — per-event override, defaults to user preference
  const [timezone, setTimezone] = useState(
    formEvent ? (formEvent.timezone ?? defaultTimezone) : defaultTimezone,
  )
  // Active TZ for form fields and subtitle: undefined for all-day (local-midnight)
  // semantics, otherwise the picker's value.
  // A floating event keeps its wall clock until its zone is changed (which makes it zoned).
  const inputZone = floatingZone && timezone === (formEvent?.timezone ?? defaultTimezone) ? floatingZone : timezone
  const formTz: string | undefined = allDay ? undefined : inputZone
  const formatTime = makeFormatTime(timeFormat !== '24h', formTz ?? userTz, locale)
  const allTimezones = timezoneOptions(timezone)

  useEffect(() => {
    setStartTimeInput(formatEventTimeInput(startTime, timeFormat))
  }, [startTime, timeFormat])

  useEffect(() => {
    setEndTimeInput(formatEventTimeInput(endTime, timeFormat))
  }, [endTime, timeFormat])

  useEffect(() => {
    if (!startDateError) setStartDateInput(formatEventDateInput(startDate, dateFormat))
    if (!endDateError) setEndDateInput(formatEventDateInput(endDate, dateFormat))
    // Re-render displayed dates when the account preference changes; regular
    // typing is normalized on blur so partial-but-valid entries are not clobbered.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dateFormat])

  // Calendar selection
  const listedCalendars = useShownCalendars()
  // Only ordinary calendars can be chosen (or defaulted to) for a user event.
  const connectedCalendars = useConnectedCalendars(s => s.calendars)
  const linked = useConnectedCalendars(s => s.events.find(e => e.id === event?.id)?.linked)
  const proposal = useConnectedCalendars(s => s.proposals.find(p => p.calendarId + ':' + p.body.eventUid === event?.id))
  const isConnected = isEdit && isConnectedId(event.calendarId)
  const calendarLists = useMemo(
    () => [
      ...listedCalendars.filter((calendar) => !managedCalendarIds.includes(calendar.id)),
      ...connectedCalendars.filter(calendar => !isEdit || calendar.id === event?.calendarId),
    ],
    [listedCalendars, managedCalendarIds, connectedCalendars, isEdit, event?.calendarId],
  )
  const managedCalendar = isManagedEvent
    ? listedCalendars.find((calendar) => calendar.id === event?.calendarId)
    : undefined
  const defaultCalendarId = useCalendarListStore((s) => s.defaultCalendarId)
  const [selectedCalendarId, setSelectedCalendarId] = useState(
    isEdit ? (event.calendarId ?? defaultCalendarId) : defaultCalendarId,
  )

  // Only calendars the account may write to are offered as targets; an edited
  // event's own calendar stays listed so it always shows.
  const writableCalendars = useMemo(() => calendarLists.filter(canWriteCollection), [calendarLists])
  const eventCalendar = isEdit ? findItemCollection(calendarLists, event.calendarId) : undefined
  const pickerCalendars = isConnected ? (eventCalendar ? [eventCalendar] : []) : eventCalendar && !writableCalendars.includes(eventCalendar)
    ? [eventCalendar, ...writableCalendars]
    : writableCalendars
  // An event in a calendar shared read-only opens read-only, as when the subscription has ended.
  const target = isConnectedId(selectedCalendarId) ? connectedCalendars.find(c => c.id === selectedCalendarId)
    : findItemCollection(listedCalendars.filter(c => !managedCalendarIds.includes(c.id)), selectedCalendarId)
  const calendarWritable = isConnected ? !!linked?.update : canWriteCollection(isEdit ? eventCalendar : target)
  const canWrite = canWriteAccount && calendarWritable && !isManagedEvent

  const canDelete = isConnected ? canWriteAccount && !!linked?.delete : canWrite

  useEffect(() => {
    if (isEdit || isConnectedId(selectedCalendarId) || writableCalendars.length === 0) return
    if (writableCalendars.some((calendar) => calendar.id === selectedCalendarId)) return
    const nativeTargets = writableCalendars.filter(calendar => !isConnectedId(calendar.id))
    if (!nativeTargets.length) return
    setSelectedCalendarId(
      nativeTargets.some((calendar) => calendar.id === defaultCalendarId)
        ? defaultCalendarId
        : nativeTargets[0]!.id,
    )
  }, [writableCalendars, defaultCalendarId, isEdit, selectedCalendarId])

  // Saving state to prevent double-submission
  const [saving, setSaving] = useState(false)
  const savingScope = useRef(false)
  // Keep the dialog and its input when a save needs the user to retry.
  const [saveError, setSaveError] = useState<string | null>(null)

  // Scope dialog state (recurring edit/delete)
  const [scopeDialog, setScopeDialog] = useState<{
    mode: 'edit' | 'delete'
    /** Changes to the occurrence shown, for "this" and "this and future". */
    pendingPatch?: Partial<CalendarEvent>
    /** The same changes applied to the series itself, for "all events". */
    seriesPatch?: Partial<CalendarEvent>
    /** The same changes applied to the series' own slot of the occurrence, for "this and future". */
    futurePatch?: Partial<CalendarEvent>
  } | null>(null)

  useAndroidOverlayBack(true, onClose)
  useAndroidOverlayBack(scopeDialog !== null, () => setScopeDialog(null))

  // Refs
  const dialogRef = useRef<HTMLDivElement>(null)
  const titleRef = useRef<HTMLInputElement>(null)

  // Focus trap
  useFocusTrap(dialogRef)

  // ---------------------------------------------------------------------------
  // Initial focus: the title for a new event; the dialog itself for an
  // existing one, so a stray keystroke can't edit its title.
  // ---------------------------------------------------------------------------

  useEffect(() => {
    // Short delay to ensure the dialog animation has started. It also runs
    // after the focus trap's own first-input focus, so it decides the result.
    const timer = setTimeout(() => {
      if (isEdit) dialogRef.current?.focus()
      else titleRef.current?.focus()
    }, 50)
    return () => clearTimeout(timer)
    // Initial focus only: mode does not change while the dialog is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ---------------------------------------------------------------------------
  // Keyboard handler: Escape to close
  // ---------------------------------------------------------------------------

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        if (scopeDialog) {
          setScopeDialog(null)
          return
        }
        onClose()
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [onClose, scopeDialog])

  // ---------------------------------------------------------------------------
  // Build date objects from form state
  // ---------------------------------------------------------------------------

  const startFromInputs = useCallback((dateIso: string, time: string): Date => {
    const [y, m, d] = dateIso.split('-').map(Number)
    if (allDay) {
      // All-day events stored as browser-local midnight; matches how the
      // import path and core ical parser handle DATE-only DTSTART.
      return new Date(y, m - 1, d, 0, 0, 0, 0)
    }
    const [h, min] = time.split(':').map(Number)
    return instantFromWallClock(y, m, d, h, min, resolveTimeZone(inputZone) ?? 'UTC')
  }, [allDay, inputZone])

  const endFromInputs = useCallback((dateIso: string, time: string): Date => {
    const [y, m, d] = dateIso.split('-').map(Number)
    if (allDay) {
      // RFC 5545: VALUE=DATE DTEND is exclusive — i.e. the day after the last day
      // of the event. Stored as the next day's local-midnight to match how the
      // ical parser surfaces DTEND for events synced from upstream.
      return new Date(y, m - 1, d + 1, 0, 0, 0, 0)
    }
    const [h, min] = time.split(':').map(Number)
    return instantFromWallClock(y, m, d, h, min, resolveTimeZone(inputZone) ?? 'UTC')
  }, [allDay, inputZone])

  const buildStartDate = useCallback(
    (): Date => startFromInputs(startDate, startTime),
    [startFromInputs, startDate, startTime],
  )

  const buildEndDate = useCallback(
    (): Date => endFromInputs(endDate, endTime),
    [endFromInputs, endDate, endTime],
  )

  // ---------------------------------------------------------------------------
  // Save handler
  // ---------------------------------------------------------------------------

  const handleSave = useCallback(async () => {
    // A generated birthday is read-only; its shown dates are the clicked occurrence, not edits.
    if (isManagedEvent || !isCurrentAccountEpoch(openedEpoch)) return
    if (!canWrite || !title.trim() || saving) return
    if (startDateError || endDateError) return

    const kindAndZoneUnchanged = isEdit && allDay === formEvent!.allDay && timezone === (formEvent!.timezone ?? defaultTimezone)
    const typed: WallInputs = { startDate, startTime, endDate, endTime }

    /**
     * Start and end from `inputs`. An untouched start or end keeps the exact stored instant of
     * `base`: the form rebuilds minutes only, which would drop seconds, a zero length or a DST-gap
     * wall clock, and would overwrite a time another device saved since.
     */
    const resolveTimes = (base: CalendarEvent | undefined, initial: WallInputs, inputs: WallInputs) => {
      const gapStart = base ? validStartWallClock(base) : undefined
      const keepExactStart = !!base && kindAndZoneUnchanged
        && inputs.startDate === initial.startDate && inputs.startTime === initial.startTime
      const keepExactEnd = !!base && kindAndZoneUnchanged
        && inputs.endDate === initial.endDate && inputs.endTime === initial.endTime
      const start = keepExactStart ? base!.startDate : startFromInputs(inputs.startDate, inputs.startTime)
      const end = keepExactEnd ? base!.endDate : endFromInputs(inputs.endDate, inputs.endTime)
      // Ensure an edited end is after start; an untouched one (a zero-length event) stays.
      const effectiveEnd = end > start || (keepExactStart && keepExactEnd) ? end : new Date(start.getTime() + 30 * 60 * 1000)
      return { start, effectiveEnd, gapStart, keepExactStart }
    }

    /** The start, end and DST-gap wall clock changes of `base` for `inputs`. */
    const timePatch = (base: CalendarEvent, initial: WallInputs, inputs: WallInputs): Partial<CalendarEvent> => {
      const { start, effectiveEnd, gapStart, keepExactStart } = resolveTimes(base, initial, inputs)
      const patch: Partial<CalendarEvent> = {}
      if (start.getTime() !== base.startDate.getTime()) patch.startDate = start
      if (effectiveEnd.getTime() !== base.endDate.getTime()) patch.endDate = effectiveEnd
      // An edited start, zone or kind replaces a DST-gap wall clock with the typed one (kept only if
      // it is itself in a gap).
      if (gapStart && !keepExactStart) {
        patch.startWallClock = allDay
          ? undefined
          : gapWallClock(timezone, `${inputs.startDate.replace(/-/g, '')}T${inputs.startTime.replace(':', '')}00`)
      }
      return patch
    }

    setSaving(true)
    setSaveError(null)

    try {
      if (isEdit) {
        const patch: Partial<CalendarEvent> = {}
        // Text fields are compared with what the form opened with: a moved occurrence's own
        // title and the like are not changes.
        // A field is sent only when its input was edited, so untouched spaces are not trimmed away.
        const shown = formEvent!
        const edited = (input: string, opened: string) => input !== opened && input.trim() !== opened

        if (edited(title, shown.title)) patch.title = title.trim()
        if (edited(description, shown.description || '')) patch.description = description.trim()
        if (edited(location, shown.location || '')) patch.location = location.trim()
        if (recurrenceRule !== event.recurrenceRule) patch.recurrenceRule = recurrenceRule
        if (JSON.stringify(categories) !== JSON.stringify(shown.categories ?? [])) patch.categories = categories
        if (selectedCalendarId !== (event.calendarId ?? defaultCalendarId)) patch.calendarId = selectedCalendarId
        if (allDay !== shown.allDay) patch.allDay = allDay
        if (timezone !== (shown.timezone ?? defaultTimezone)) patch.timezone = timezone
        // An all-day event without a zone that becomes timed is anchored in the dialog's zone,
        // rather than being saved as a UTC instant.
        if (shown.allDay && !allDay && !shown.timezone) patch.timezone = timezone
        // An explicit zone change or an all-day switch replaces a floating start time.
        if (shown.floating && (patch.timezone !== undefined || patch.allDay !== undefined)) patch.floating = undefined

        // Compare alarms
        const eventAlarms: VAlarm[] = alarms
          .map((row) => rowAlarm(row, title))
          .filter((a): a is VAlarm => a !== null)
        if (eventAlarms.length !== event.alarms.length || eventAlarms.some((alarm, i) => alarm !== event.alarms[i])) {
          patch.alarms = eventAlarms
        }

        // Times are compared with what the form opened with: the clicked occurrence, or the event.
        const formPatch = { ...patch, ...timePatch(formEvent!, initialInputs, typed) }

        if (Object.keys(formPatch).length === 0) {
          // No changes — just close
          onClose()
          return
        }

        if (isRecurringNow && ownForm) {
          // A moved occurrence in another time form than its series: the series keeps its own form
          // and times, so "all events" and "this and future" take only the other changes.
          const fieldPatch = Object.fromEntries(Object.entries(patch)
            .filter(([key]) => key !== 'allDay' && key !== 'timezone' && key !== 'floating')) as Partial<CalendarEvent>
          setScopeDialog({ mode: 'edit', pendingPatch: formPatch, seriesPatch: fieldPatch, futurePatch: fieldPatch })
          setSaving(false)
          return
        }

        if (isRecurringNow) {
          // "All events" applies the same change to the series start, by the same days and time.
          const seriesInitial = occurrence ? editWallInputs(event, initialFormTz) : initialInputs
          const seriesPatch = occurrence
            ? { ...patch, ...timePatch(event, seriesInitial, shiftWallInputs(seriesInitial, initialInputs, typed)) }
            : formPatch
          // "This and future" starts the new series at the series' own slot of this occurrence, so a
          // moved occurrence's time change is applied to that slot, by the same days and time.
          let futurePatch = formPatch
          if (overridden) {
            const slot = occurrenceOf(event, instanceDate!)
            const slotInitial = editWallInputs(slot, initialFormTz)
            futurePatch = { ...patch, ...timePatch(slot, slotInitial, shiftWallInputs(slotInitial, initialInputs, typed)) }
          }
          // Show scope dialog for recurring events
          setScopeDialog({ mode: 'edit', pendingPatch: formPatch, seriesPatch, futurePatch })
          setSaving(false)
          return
        }

        if (isConnected) await updateEvent(event.id, formPatch, event)
        else await updateEvent(event.id, formPatch)
      } else {
        const { start, effectiveEnd } = resolveTimes(undefined, initialInputs, typed)
        try {
          await createEvent({
            title: title.trim(),
            description: description.trim() || undefined,
            location: location.trim() || undefined,
            startDate: start,
            endDate: effectiveEnd,
            allDay,
            recurrenceRule,
            categories,
            timezone,
            calendarId: selectedCalendarId,
            alarms: alarms
              .map((row) => rowAlarm(row, title))
              .filter((a): a is VAlarm => a !== null),
          })
        } catch (err) {
          // A create that was not saved keeps the dialog and its input, with the outcome shown.
          const message = createFailureMessage(err)
          if (message === null) throw err
          setSaveError(te(message))
          return
        }
      }

      if (isCurrentAccountEpoch(openedEpoch)) onClose()
    } catch (error) {
      if (!isConnected && !isConnectedId(selectedCalendarId)) throw error
      if (isCurrentAccountEpoch(openedEpoch)) setSaveError(error instanceof Error ? error.message : te('couldNotSave'))
    } finally {
      setSaving(false)
    }
  }, [
    isManagedEvent,
    openedEpoch,
    isConnected,
    title,
    description,
    location,
    allDay,
    recurrenceRule,
    categories,
    alarms,
    selectedCalendarId,
    timezone,
    defaultTimezone,
    defaultCalendarId,
    saving,
    startDateError,
    endDateError,
    isEdit,
    isRecurringNow,
    event,
    occurrence,
    overridden,
    ownForm,
    instanceDate,
    formEvent,
    initialInputs,
    initialFormTz,
    startFromInputs,
    endFromInputs,
    startDate,
    startTime,
    endDate,
    endTime,
    canWrite,
    createEvent,
    updateEvent,
    onClose,
    te,
  ])

  // ---------------------------------------------------------------------------
  // Delete handler
  // ---------------------------------------------------------------------------

  const handleDelete = useCallback(async () => {
    if (!isEdit || !canDelete || !isCurrentAccountEpoch(openedEpoch)) return

    if (isRecurringNow) {
      setScopeDialog({ mode: 'delete' })
    } else {
      try {
        if (isConnected) await deleteEvent(event.id, event)
        else void deleteEvent(event.id)
        if (isCurrentAccountEpoch(openedEpoch)) onClose()
      } catch {
        if (isCurrentAccountEpoch(openedEpoch)) setSaveError(te('deletionNotSaved'))
      }
    }
  }, [isEdit, canDelete, isConnected, openedEpoch, isRecurringNow, event, deleteEvent, onClose, te])

  // ---------------------------------------------------------------------------
  // Scope dialog confirm / cancel
  // ---------------------------------------------------------------------------

  const handleScopeConfirm = useCallback(
    async (scope: RecurrenceScope) => {
      if (!scopeDialog || !isEdit || savingScope.current || !isCurrentAccountEpoch(openedEpoch)) return
      // The calendar may have turned read-only while the scope choice was open.
      if (scopeDialog.mode === 'delete' ? !canDelete : !canWrite) {
        setScopeDialog(null)
        return
      }

      if (scopeDialog.mode === 'delete') {
        setScopeDialog(null)
        try {
          if (isConnected) await deleteRecurringEvent(event.id, scope, effectiveInstanceDate, event)
          else void deleteRecurringEvent(event.id, scope, effectiveInstanceDate)
          if (isCurrentAccountEpoch(openedEpoch)) onClose()
        } catch {
          if (isCurrentAccountEpoch(openedEpoch)) setSaveError(te('seriesDeletionNotSaved'))
        }
      } else if (scopeDialog.mode === 'edit' && scopeDialog.pendingPatch) {
        const patch = scope === 'all'
          ? (scopeDialog.seriesPatch ?? scopeDialog.pendingPatch)
          : scope === 'this_and_future'
            ? (scopeDialog.futurePatch ?? scopeDialog.pendingPatch)
            : scopeDialog.pendingPatch
        // Nothing for the series to take (a time edit of an occurrence in its own form): only this
        // occurrence changes, rather than an empty series update or a split.
        const seriesUntouched = scope !== 'this' && Object.keys(patch).length === 0
        const chosenScope = seriesUntouched ? 'this' : scope
        setScopeDialog(null)
        if (chosenScope === 'all' && !isConnected) {
          void updateRecurringEvent(event.id, patch, chosenScope, effectiveInstanceDate)
          onClose()
          return
        }

        savingScope.current = true
        setSaving(true)
        setSaveError(null)
        try {
          const result = await updateRecurringEvent(
            event.id, seriesUntouched ? scopeDialog.pendingPatch : patch, chosenScope, effectiveInstanceDate, event,
          )
          if (!isCurrentAccountEpoch(openedEpoch)) return
          if (result === 'saved' || result === 'move-unconfirmed') {
            if (result === 'move-unconfirmed') {
              showErrorToast(te('moveUnconfirmed'))
            }
            onClose()
          } else if (result === 'retry-online') {
            setSaveError(te('connectBeforeSaving'))
          } else {
            setSaveError(te(result === 'unconfirmed' ? 'unconfirmedSave' : 'notSaved'))
          }
        } catch {
          if (isCurrentAccountEpoch(openedEpoch)) setSaveError(te('notSaved'))
        } finally {
          savingScope.current = false
          setSaving(false)
        }
      }
    },
    [
      scopeDialog,
      isEdit,
      canWrite,
      canDelete,
      isConnected,
      event,
      openedEpoch,
      effectiveInstanceDate,
      updateRecurringEvent,
      deleteRecurringEvent,
      onClose,
      te,
    ],
  )

  const handleScopeCancel = useCallback(() => {
    setScopeDialog(null)
  }, [])

  // ---------------------------------------------------------------------------
  // Date/time change handlers
  // ---------------------------------------------------------------------------

  const handleStartDateChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const value = e.target.value
      setStartDateInput(value)
      const parsedDate = parseEventDateInput(value, dateFormat)
      if (!parsedDate) {
        setStartDateError(te('dateFormatHint', { example: dateFormatExample(dateFormat) }))
        return
      }

      setStartDateError(null)
      setStartDate(parsedDate)
      // If end date is before start date, push it forward
      if (parsedDate > endDate) {
        setEndDate(parsedDate)
        setEndDateInput(formatEventDateInput(parsedDate, dateFormat))
        setEndDateError(null)
      }
    },
    [dateFormat, endDate, te],
  )

  const handleStartTimeChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const value = e.target.value
      setStartTimeInput(value)
      const parsedTime = parseEventTimeInput(value, timeFormat)
      if (!parsedTime) return

      setStartTime(parsedTime)
      // Auto-adjust end time to 30 min after start if on same day. Pure HH:MM
      // arithmetic via a synthetic local Date; format back as browser-local
      // since we only need the wall-clock string back.
      if (startDate === endDate) {
        const [h, m] = parsedTime.split(':').map(Number)
        const newEnd = new Date(2000, 0, 1, h, m + 30)
        setEndTime(formatTimeForInput(newEnd, undefined))
      }
    },
    [startDate, endDate, timeFormat],
  )

  const handleEndDateChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value
    setEndDateInput(value)
    const parsedDate = parseEventDateInput(value, dateFormat)
    if (!parsedDate) {
      setEndDateError(te('dateFormatHint', { example: dateFormatExample(dateFormat) }))
      return
    }

    setEndDateError(null)
    setEndDate(parsedDate)
  }, [dateFormat, te])

  const handleEndTimeChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value
    setEndTimeInput(value)
    const parsedTime = parseEventTimeInput(value, timeFormat)
    if (parsedTime) setEndTime(parsedTime)
  }, [timeFormat])

  const handleStartTimeBlur = useCallback(() => {
    setStartTimeInput(formatEventTimeInput(startTime, timeFormat))
  }, [startTime, timeFormat])

  const handleEndTimeBlur = useCallback(() => {
    setEndTimeInput(formatEventTimeInput(endTime, timeFormat))
  }, [endTime, timeFormat])

  const handleStartDateBlur = useCallback(() => {
    if (!startDateError) setStartDateInput(formatEventDateInput(startDate, dateFormat))
  }, [dateFormat, startDate, startDateError])

  const handleEndDateBlur = useCallback(() => {
    if (!endDateError) setEndDateInput(formatEventDateInput(endDate, dateFormat))
  }, [dateFormat, endDate, endDateError])

  const handleAllDayToggle = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    setAllDay(e.target.checked)
  }, [])

  // ---------------------------------------------------------------------------
  // Title Enter key — save in create mode
  // ---------------------------------------------------------------------------

  const handleTitleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        if (title.trim()) {
          void handleSave()
        }
      }
    },
    [title, handleSave],
  )

  // ---------------------------------------------------------------------------
  // Subtitle text
  // ---------------------------------------------------------------------------

  const alarmLabel = (value: string): string => {
    if (value === '0') return tr('atStart')
    if (value === '60') return tr('hourBefore')
    if (value === '1440') return tr('dayBefore')
    return tr('minutesBefore', { count: Number(value) })
  }

  const subtitle = (() => {
    if (allDay) {
      const sd = formatDateForDisplay(buildStartDate(), undefined, locale)
      // buildEndDate returns iCal-exclusive next-day midnight; subtract a day for human display.
      const ed = formatDateForDisplay(inclusiveAllDayEndDate(buildEndDate()), undefined, locale)
      return startDate === endDate ? sd : `${sd} – ${ed}`
    }
    const s = buildStartDate()
    const e = buildEndDate()
    if (startDate === endDate) {
      return `${formatDateForDisplay(s, formTz, locale)}, ${formatTime(s)} – ${formatTime(e)}`
    }
    return `${formatDateForDisplay(s, formTz, locale)}, ${formatTime(s)} – ${formatDateForDisplay(e, formTz, locale)}, ${formatTime(e)}`
  })()

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  const canSave = title.trim().length > 0 && !startDateError && !endDateError
  const datePlaceholder = dateFormatExample(dateFormat)
  const focusRing = 'focus:outline-none focus:ring-2 focus:ring-emerald-500/[var(--accent-soft-alpha)] focus:ring-offset-2 focus:ring-offset-[rgb(var(--background))]'
  const fieldClass = `min-h-11 rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3.5 py-2.5 text-sm text-[rgb(var(--foreground))] shadow-sm shadow-black/5 transition-colors placeholder:text-[rgb(var(--muted))] hover:border-emerald-500/40 focus:border-emerald-500 ${focusRing}`
  const compactFieldClass = `min-h-10 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] shadow-sm shadow-black/5 transition-colors hover:border-emerald-500/40 focus:border-emerald-500 ${focusRing}`
  const disabledClass = !canWrite ? 'opacity-60 cursor-not-allowed' : ''
  const sectionClass = 'rounded-2xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))]/55 p-4 shadow-sm shadow-black/5 dark:bg-white/[0.03]'
  const sectionTitleClass = 'text-[11px] font-semibold uppercase tracking-[0.16em] text-[rgb(var(--muted))]'
  const iconClass = 'h-4 w-4 shrink-0 text-emerald-500/80'

  if (typeof document === 'undefined') return null

  // Rendered into the body: the calendar page's `main` is its own stacking context,
  // so inside it the dialog painted under the bottom nav and the nav stayed tappable.
  return createPortal(
    <>
      {/* Backdrop */}
      <div
        className="fixed inset-0 z-[200] bg-slate-950/55 backdrop-blur-sm transition-opacity dark:bg-black/75"
        aria-hidden="true"
        onClick={onClose}
      />

      {/* Dialog container — centered on desktop, full-screen on mobile */}
      <div className="fixed inset-0 z-[201] flex items-end justify-center p-0 sm:items-center sm:p-6">
        <div
          ref={dialogRef}
          role="dialog"
          aria-label={isManagedEvent ? te('birthday') : isEdit ? te('editEvent') : te('newEvent')}
          aria-modal="true"
          tabIndex={-1}
          className="flex h-full w-full flex-col overflow-hidden focus:outline-none bg-[rgb(var(--background))] text-[rgb(var(--foreground))] shadow-2xl shadow-black/25 pb-[env(safe-area-inset-bottom)] sm:h-auto sm:max-h-[88vh] sm:w-full sm:max-w-2xl sm:rounded-3xl sm:border sm:border-[rgb(var(--border))] dark:shadow-black/60"
        >
          {/* Mobile drag handle / swipe indicator */}
          <div className="flex justify-center bg-[rgb(var(--background))] pt-2 sm:hidden" aria-hidden="true">
            <div className="h-1.5 w-12 rounded-full bg-[rgb(var(--border))]" />
          </div>

          {/* Header */}
          <div className="sticky top-0 z-10 shrink-0 border-b border-[rgb(var(--border))] bg-[rgb(var(--background))]/95 px-4 py-4 pt-[max(1rem,env(safe-area-inset-top))] backdrop-blur sm:px-6">
            <div className="flex items-center justify-between gap-3">
              <button
                onClick={onClose}
                className={`shrink-0 rounded-full border border-transparent px-3 py-2 text-sm font-medium text-[rgb(var(--muted))] transition-colors hover:border-[rgb(var(--border))] hover:bg-[rgb(var(--surface))] hover:text-[rgb(var(--foreground))] ${focusRing}`}
              >
                {isManagedEvent ? te('close') : te('cancel')}
              </button>

              <div className="flex min-w-0 flex-1 flex-col items-center px-1 text-center">
                <span className="text-base font-semibold tracking-tight text-[rgb(var(--foreground))]">
                  {isManagedEvent ? te('birthday') : isEdit ? te('editEvent') : te('newEvent')}
                </span>
                <span className="mt-0.5 max-w-full truncate text-xs text-[rgb(var(--muted))] sm:text-sm">
                  {subtitle}
                </span>
              </div>

              {isManagedEvent ? (
                <span className="w-[4.25rem] shrink-0" aria-hidden="true" />
              ) : (
              <button
                onClick={() => void handleSave()}
                disabled={!canSave || saving || !canWrite}
                className={`shrink-0 rounded-full bg-emerald-700 px-4 py-2 text-sm font-semibold text-white shadow-sm shadow-emerald-950/20 transition-colors hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50 ${focusRing}`}
                title={!canWriteAccount ? te('subscriptionRequired') : !calendarWritable ? te('calendarReadOnly') : undefined}
              >
                {saving ? te('saving') : te('done')}
              </button>
              )}
            </div>
            {saveError && (
              <>
                <p className="mt-2 text-center text-xs text-red-500" role="alert">
                  {saveError}
                </p>
                {/* Being offline is not a failure to report. */}
                {saveError !== te('connectBeforeSaving') && (
                  <div className="text-center"><ReportFailureLink code="event_save_failed" newTab /></div>
                )}
              </>
            )}
          </div>

          {/* Body — scrollable */}
          <div className="flex-1 overflow-y-auto overscroll-contain">
            <div className="flex flex-col gap-4 px-4 py-5 sm:px-6 sm:py-6">
              {isConnected && (
                <div className="text-sm text-[rgb(var(--muted))]">
                  {!proposal && linked && <span>{te('confirmedByProvider')} · </span>}
                  {linked?.scheduled ? te('scheduledViewOnly') : !linked?.update && !linked?.delete ? te('connectedViewOnly') : te('connectedEvent')}
                  {linked?.participants.map((participant, i) => <p key={i}>{participant}</p>)}
                </div>
              )}
              {isManagedEvent && (
                <div className="space-y-1 rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--background))]/60 px-3 py-2 text-sm text-[rgb(var(--muted))]">
                  <p>{te('birthdayFromContacts')}</p>
                  <BirthdayContactLink eventUid={event?.uid ?? ''} />
                </div>
              )}
              {/* Details */}
              <section className={`${sectionClass} space-y-4`}>
                <div className="flex items-center gap-2">
                  <Pencil className={iconClass} />
                  <span className={sectionTitleClass}>{te('details')}</span>
                </div>

                <input
                  ref={titleRef}
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  onKeyDown={handleTitleKeyDown}
                  placeholder={te('eventTitle')}
                  aria-label={te('eventTitle')}
                  readOnly={!canWrite}
                  className={`w-full ${fieldClass} text-base font-medium ${disabledClass}`}
                />

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start">
                  <div className="flex items-center gap-2 rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--background))]/60 px-3 py-2.5">
                    <MapPin className={iconClass} />
                    <input
                      type="text"
                      value={location}
                      onChange={(e) => setLocation(e.target.value)}
                      placeholder={te('addLocation')}
                      aria-label={te('eventLocation')}
                      readOnly={!canWrite}
                      className={`min-w-0 flex-1 bg-transparent text-sm text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] ${focusRing} ${disabledClass}`}
                    />
                  </div>

                  {!(isManagedEvent && categories.length === 0) && (
                  <div className="flex items-start gap-2 rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--background))]/60 px-3 py-2.5 sm:min-w-[14rem]">
                    <Tag className={`${iconClass} mt-1`} />
                    <div className="min-w-0 flex-1">
                      <LabelEditor
                        labels={categories}
                        onChange={setCategories}
                        disabled={!canWrite || isConnected}
                        source="calendar"
                        aria-label={t('eventLabels')}
                      />
                    </div>
                  </div>
                  )}
                </div>

                {isManagedEvent && managedCalendar && (
                  <div className="flex flex-col gap-2 rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--background))]/60 px-3 py-3">
                    <div className="flex items-center gap-2">
                      <CalendarDays className={iconClass} />
                      <span className="text-sm font-medium text-[rgb(var(--foreground))]">{te('calendar')}</span>
                    </div>
                    <div className="flex flex-wrap gap-2 pl-0 sm:pl-6">
                      <span
                        className="inline-flex min-h-9 items-center gap-2 rounded-full border border-transparent px-3 py-1.5 text-xs font-semibold text-white shadow-sm shadow-black/10"
                        style={{ backgroundColor: managedCalendar.color }}
                      >
                        <span className="h-2.5 w-2.5 rounded-full ring-1 ring-white/40" style={{ backgroundColor: managedCalendar.color }} />
                        {managedCalendar.name}
                      </span>
                    </div>
                  </div>
                )}

                {!isManagedEvent && pickerCalendars.length > 0 && (
                  <div className="flex flex-col gap-2 rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--background))]/60 px-3 py-3">
                    <div className="flex items-center gap-2">
                      <CalendarDays className={iconClass} />
                      <span className="text-sm font-medium text-[rgb(var(--foreground))]">{te('calendar')}</span>
                    </div>
                    <div className="flex flex-wrap gap-2 pl-0 sm:pl-6">
                      {pickerCalendars.map((cal) => (
                        <button
                          key={cal.id}
                          type="button"
                          onClick={() => setSelectedCalendarId(cal.id)}
                          className={`inline-flex min-h-9 items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-semibold transition-colors ${focusRing} ${
                            selectedCalendarId === cal.id
                              ? 'border-transparent text-white shadow-sm shadow-black/10'
                              : 'border-[rgb(var(--border))] bg-[rgb(var(--surface))] text-[rgb(var(--muted))] hover:border-emerald-500/40 hover:text-[rgb(var(--foreground))]'
                          }`}
                          style={selectedCalendarId === cal.id ? { backgroundColor: cal.color } : undefined}
                        >
                          <div
                            className="h-2.5 w-2.5 rounded-full ring-1 ring-white/40"
                            style={{ backgroundColor: cal.color }}
                          />
                          {cal.name}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </section>

              {/* Schedule section */}
              <section className={`${sectionClass} space-y-4`}>
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <Clock className={iconClass} />
                    <span className={sectionTitleClass}>{te('schedule')}</span>
                  </div>
                  <label className="inline-flex cursor-pointer items-center gap-2 rounded-full border border-[rgb(var(--border))] bg-[rgb(var(--background))]/70 px-3 py-2 text-sm font-medium text-[rgb(var(--foreground))] transition-colors hover:border-emerald-500/40">
                    <input
                      type="checkbox"
                      checked={allDay}
                      onChange={handleAllDayToggle}
                      disabled={!canWrite || isConnected}
                      className={`h-4 w-4 rounded border-[rgb(var(--border))] accent-emerald-500 ${disabledClass}`}
                    />
                    {te('allDay')}
                  </label>
                </div>

                <div className="grid gap-3">
                  <div className="rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--background))]/60 p-3">
                    <div className="grid gap-2 sm:grid-cols-[5rem_minmax(0,1fr)_7.5rem] sm:items-center">
                      <span className="text-sm font-medium text-[rgb(var(--muted))]">{te('starts')}</span>
                      <div>
                        <input
                          type="text"
                          inputMode="text"
                          placeholder={datePlaceholder}
                          value={startDateInput}
                          onChange={handleStartDateChange}
                          onBlur={handleStartDateBlur}
                          aria-label={te('startDate')}
                          aria-invalid={startDateError ? 'true' : undefined}
                          aria-describedby={startDateError ? 'start-date-error' : undefined}
                          readOnly={!canWrite}
                          className={`w-full ${compactFieldClass} ${disabledClass}`}
                        />
                        {startDateError && (
                          <p id="start-date-error" className="mt-1 text-xs text-red-500" role="alert">
                            {startDateError}
                          </p>
                        )}
                      </div>
                      {!allDay && (
                        <input
                          type="text"
                          inputMode="text"
                          pattern={timeFormat === '24h' ? '[0-2]?[0-9]:[0-5][0-9]' : undefined}
                          placeholder={timeFormat === '24h' ? '14:00' : '2:00 PM'}
                          value={startTimeInput}
                          onChange={handleStartTimeChange}
                          onBlur={handleStartTimeBlur}
                          aria-label={te('startTime')}
                          readOnly={!canWrite}
                          className={`w-full ${compactFieldClass} ${disabledClass}`}
                        />
                      )}
                    </div>
                  </div>

                  <div className="rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--background))]/60 p-3">
                    <div className="grid gap-2 sm:grid-cols-[5rem_minmax(0,1fr)_7.5rem] sm:items-center">
                      <span className="text-sm font-medium text-[rgb(var(--muted))]">{te('ends')}</span>
                      <div>
                        <input
                          type="text"
                          inputMode="text"
                          placeholder={datePlaceholder}
                          value={endDateInput}
                          onChange={handleEndDateChange}
                          onBlur={handleEndDateBlur}
                          aria-label={te('endDate')}
                          aria-invalid={endDateError ? 'true' : undefined}
                          aria-describedby={endDateError ? 'end-date-error' : undefined}
                          readOnly={!canWrite}
                          className={`w-full ${compactFieldClass} ${disabledClass}`}
                        />
                        {endDateError && (
                          <p id="end-date-error" className="mt-1 text-xs text-red-500" role="alert">
                            {endDateError}
                          </p>
                        )}
                      </div>
                      {!allDay && (
                        <input
                          type="text"
                          inputMode="text"
                          pattern={timeFormat === '24h' ? '[0-2]?[0-9]:[0-5][0-9]' : undefined}
                          placeholder={timeFormat === '24h' ? '14:30' : '2:30 PM'}
                          value={endTimeInput}
                          onChange={handleEndTimeChange}
                          onBlur={handleEndTimeBlur}
                          aria-label={te('endTime')}
                          readOnly={!canWrite}
                          className={`w-full ${compactFieldClass} ${disabledClass}`}
                        />
                      )}
                    </div>
                  </div>
                </div>

                <div className="flex items-start gap-3 rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--background))]/60 p-3">
                  <Repeat className={`${iconClass} mt-2`} />
                  <div className="min-w-0 flex-1">
                    <RecurrencePicker
                      value={recurrenceRule}
                      onChange={setRecurrenceRule}
                      disabled={!canWrite || isConnected}
                      allDay={allDay}
                      // The zone the saved series expands in: the event's own (a floating or UTC
                      // anchor included) unless the zone is changed or an all-day event turns timed.
                      timeZone={isEdit && !event.allDay && timezone === (event.timezone ?? defaultTimezone)
                        ? (event.timezone ?? (event.floating ? undefined : 'UTC'))
                        : timezone}
                    />
                  </div>
                </div>

                {!allDay && (
                  <div className="space-y-2 rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--background))]/60 p-3">
                    <div className="flex items-center gap-3">
                      <Globe className={iconClass} />
                      <select
                        value={timezone}
                        onChange={(e) => setTimezone(e.target.value)}
                        disabled={!canWrite || isConnected}
                        aria-label={te('eventTimezone')}
                        className={`min-w-0 flex-1 ${compactFieldClass} ${disabledClass}`}
                      >
                        {allTimezones.map((tz) => (
                          <option key={tz} value={tz}>{tz.replace(/_/g, ' ')}</option>
                        ))}
                      </select>
                    </div>
                    {!resolveTimeZone(timezone) && <p className="text-xs text-[rgb(var(--muted))]">{te('timezoneUnrecognised')}</p>}
                    {timezone !== userTz && (
                      <span className="block pl-7 text-xs leading-relaxed text-[rgb(var(--muted))]">
                        {te('timezoneAnchored', {
                          eventZone: shortTimezoneLabel(resolveTimeZone(timezone) ?? 'UTC', buildStartDate()),
                          displayZone: shortTimezoneLabel(userTz, buildStartDate()),
                        })}
                      </span>
                    )}
                  </div>
                )}
              </section>

              {/* Reminders */}
              <section className={`${sectionClass} space-y-3`}>
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <Bell className={iconClass} />
                    <span className={sectionTitleClass}>{tr('title')}</span>
                  </div>
                  {canWrite && !isConnected && (
                    <button
                      type="button"
                      onClick={() => setAlarms((prev) => [...prev, { value: '15', initial: '15' }])}
                      className={`rounded-full border border-emerald-500/30 px-3 py-1.5 text-xs font-semibold text-emerald-600 transition-colors hover:bg-emerald-500/10 dark:text-emerald-400 ${focusRing}`}
                    >
                      {tr('add')}
                    </button>
                  )}
                </div>

                {alarms.length === 0 && (
                  <div className="rounded-xl border border-dashed border-[rgb(var(--border))] bg-[rgb(var(--background))]/45 px-3 py-3 text-sm text-[rgb(var(--muted))]">
                    {tr('none')}
                  </div>
                )}

                {alarms.map((row, i) => {
                  const alarm = row.value
                  if (alarm === null) return <p key={i} className="text-sm text-[rgb(var(--muted))]">{tr('importedKept')}</p>
                  const isCustomAlarm = !isPresetAlarm(alarm)
                  return (
                  <div key={i} className="flex flex-col gap-2 rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--background))]/60 p-2 sm:flex-row sm:items-start">
                    <select
                      value={isCustomAlarm ? 'custom' : alarm}
                      onChange={(e) => {
                        const next = [...alarms]
                        next[i] = { ...next[i]!, value: e.target.value === 'custom' ? '10' : e.target.value }
                        setAlarms(next)
                      }}
                      disabled={!canWrite || isConnected}
                      aria-label={tr('reminderNumber', { number: i + 1 })}
                      className={`min-w-0 flex-1 ${compactFieldClass} ${disabledClass}`}
                    >
                      <option value="0">{tr('atStart')}</option>
                      <option value="5">{tr('minutesBefore', { count: 5 })}</option>
                      <option value="15">{tr('minutesBefore', { count: 15 })}</option>
                      <option value="30">{tr('minutesBefore', { count: 30 })}</option>
                      <option value="60">{tr('hourBefore')}</option>
                      <option value="1440">{tr('dayBefore')}</option>
                      <option value="custom">{tr('custom')}</option>
                    </select>
                    {isCustomAlarm && (
                      <label className="flex min-w-0 flex-1 items-center gap-2 text-sm text-[rgb(var(--muted))] sm:max-w-[14rem]">
                        <input
                          type="number"
                          min="0"
                          max="525600"
                          step="1"
                          value={alarm}
                          onChange={(e) => {
                            const next = [...alarms]
                            next[i] = { ...next[i]!, value: e.target.value }
                            setAlarms(next)
                          }}
                          onBlur={(e) => {
                            const next = [...alarms]
                            next[i] = { ...next[i]!, value: normalizeAlarmMinutes(e.target.value) ?? '15' }
                            setAlarms(next)
                          }}
                          aria-label={tr('customMinutesLabel', { number: i + 1 })}
                          readOnly={!canWrite || isConnected}
                          className={`w-24 ${compactFieldClass} ${disabledClass}`}
                        />
                        {tr('minutesBeforeUnit')}
                      </label>
                    )}
                    {!isCustomAlarm && (
                      <span className="sr-only">{alarmLabel(alarm)}</span>
                    )}
                    <button
                      type="button"
                      onClick={() => setAlarms((prev) => prev.filter((_, j) => j !== i))}
                      disabled={!canWrite || isConnected}
                      className={`self-start rounded-full p-2 text-[rgb(var(--muted))] transition-colors hover:bg-red-500/10 hover:text-red-500 disabled:cursor-not-allowed disabled:opacity-50 ${focusRing}`}
                      aria-label={tr('remove')}
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                  )
                })}

                {alarms.length > 0 && notifications.permission === 'default' && (
                  <div className="flex flex-col gap-2 rounded-xl border border-amber-500/25 bg-amber-500/10 px-3 py-3 sm:flex-row sm:items-center sm:justify-between">
                    <span className="text-sm text-amber-700 dark:text-amber-300">
                      {tr('allowPrompt')}
                    </span>
                    <button
                      type="button"
                      onClick={() => void notifications.requestPermission()}
                      className={`rounded-full bg-amber-500 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-amber-600 ${focusRing}`}
                    >
                      {tr('allow')}
                    </button>
                  </div>
                )}
              </section>

              {/* Description */}
              <section className={`${sectionClass} space-y-3`}>
                <div className="flex items-center gap-2">
                  <AlignLeft className={iconClass} />
                  <span className={sectionTitleClass}>{te('notes')}</span>
                </div>
                <textarea
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder={te('addDescription')}
                  aria-label={te('eventDescription')}
                  rows={4}
                  readOnly={!canWrite}
                  className={`w-full resize-none ${fieldClass} ${disabledClass}`}
                />
              </section>

              {isEdit && canDelete && (
                <section className="rounded-2xl border border-red-500/20 bg-red-500/5 p-4">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <div>
                      <h3 className="text-sm font-semibold text-red-600 dark:text-red-400">{te('deleteEventHeading')}</h3>
                      <p className="mt-1 text-xs text-[rgb(var(--muted))]">{te('deleteEventDescription')}</p>
                    </div>
                    <button
                      onClick={handleDelete}
                      className={`inline-flex items-center justify-center gap-2 rounded-full border border-red-500/30 px-4 py-2 text-sm font-semibold text-red-600 transition-colors hover:bg-red-500/10 dark:text-red-400 ${focusRing}`}
                    >
                      <Trash2 className="h-4 w-4" />
                      {te('deleteEvent')}
                    </button>
                  </div>
                </section>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* RecurrenceScopeDialog for recurring events */}
      {scopeDialog && (
        <RecurrenceScopeDialog
          allowSingle={!isConnected || (scopeDialog.mode === 'edit' && !!overridden)}
          allowSplit={!isConnected}
          mode={scopeDialog.mode}
          onConfirm={handleScopeConfirm}
          onCancel={handleScopeCancel}
        />
      )}
    </>,
    document.body,
  )
}
