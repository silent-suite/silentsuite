'use client'

import { useEffect, useId, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { PLANNING_DURATION_MAX, PLANNING_DURATION_MIN } from '@/app/stores/use-experimental-store'
import { defaultPlaceSlot, parsePlanDuration, placeSlotStart } from '../lib/plan-task'

/** Calendar and length of the one event a placement creates. */
export interface PlaceOptions {
  calendarId: string
  durationMinutes: number
}

/** The form's current calendar and length; `durationMinutes` is null while the field is invalid. */
export interface ArmedPlaceOptions {
  calendarId: string
  durationMinutes: number | null
}

interface PlaceTaskFormProps {
  calendars: ReadonlyArray<{ id: string; name: string }>
  defaultCalendarId: string
  defaultDuration: number
  /** First day of the week on screen, at local midnight. */
  weekStart: Date
  timeZone: string
  /** Reports the form's calendar and length, so a slot click while armed uses them too; null on unmount. */
  onOptionsChange: (options: ArmedPlaceOptions | null) => void
  onAdd: (start: Date, options: PlaceOptions) => void
}

const fieldClass = 'min-w-0 rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--background))] px-1.5 py-0.5 text-xs text-[rgb(var(--foreground))] aria-[invalid=true]:border-red-500'

/**
 * Keyboard path for placing a task: a date and start time, plus this event's calendar and
 * length, prefilled from the sidebar defaults. Changing them affects only this one event.
 */
export function PlaceTaskForm({ calendars, defaultCalendarId, defaultDuration, weekStart, timeZone, onOptionsChange, onAdd }: PlaceTaskFormProps) {
  const t = useTranslations('CalendarViewsPlanning.placeForm')
  const id = useId()
  const [initial] = useState(() => defaultPlaceSlot(weekStart, timeZone))
  const [date, setDate] = useState(initial.date)
  const [time, setTime] = useState(initial.time)
  const [durationText, setDurationText] = useState(String(defaultDuration))
  const [calendarId, setCalendarId] = useState(defaultCalendarId)
  const [durationChecked, setDurationChecked] = useState(false)
  const [slotError, setSlotError] = useState(false)
  const dateRef = useRef<HTMLInputElement>(null)
  const timeRef = useRef<HTMLInputElement>(null)
  const durationRef = useRef<HTMLInputElement>(null)
  const duration = parsePlanDuration(durationText)
  const durationError = durationChecked && duration === null

  useEffect(() => { onOptionsChange({ calendarId, durationMinutes: duration }) }, [calendarId, duration, onOptionsChange])
  useEffect(() => () => onOptionsChange(null), [onOptionsChange])

  return (
    <form
      noValidate
      className="mt-1.5 space-y-1.5"
      onSubmit={(e) => {
        e.preventDefault()
        const start = placeSlotStart(date, time, timeZone)
        setSlotError(!start)
        setDurationChecked(true)
        if (start && duration !== null) {
          onAdd(start, { calendarId, durationMinutes: duration })
          return
        }
        // noValidate skips the browser's own focus move: take keyboard and screen-reader users to
        // the first invalid field, whose description names the problem.
        const firstInvalid = !start ? (/^\d{4}-\d{2}-\d{2}$/.test(date) ? timeRef : dateRef) : durationRef
        firstInvalid.current?.focus()
      }}
    >
      <div className="grid grid-cols-[auto_1fr] items-center gap-x-2 gap-y-1 text-xs text-[rgb(var(--muted))]">
        <label htmlFor={`${id}-date`}>{t('date')}</label>
        <input
          ref={dateRef}
          id={`${id}-date`}
          type="date"
          autoFocus
          required
          value={date}
          onChange={(e) => { setDate(e.target.value); setSlotError(false) }}
          aria-invalid={slotError && !/^\d{4}-\d{2}-\d{2}$/.test(date)}
          aria-describedby={slotError ? `${id}-slot-error` : undefined}
          className={fieldClass}
        />
        <label htmlFor={`${id}-time`}>{t('start')}</label>
        <input
          ref={timeRef}
          id={`${id}-time`}
          type="time"
          required
          value={time}
          onChange={(e) => { setTime(e.target.value); setSlotError(false) }}
          aria-invalid={slotError && !/^\d{2}:\d{2}$/.test(time)}
          aria-describedby={slotError ? `${id}-slot-error` : undefined}
          className={fieldClass}
        />
        <label htmlFor={`${id}-duration`}>{t('duration')}</label>
        <span className="flex items-center gap-1">
          <input
            ref={durationRef}
            id={`${id}-duration`}
            type="number"
            inputMode="numeric"
            min={PLANNING_DURATION_MIN}
            max={PLANNING_DURATION_MAX}
            step={1}
            value={durationText}
            onChange={(e) => setDurationText(e.target.value)}
            onBlur={() => setDurationChecked(true)}
            aria-invalid={durationError}
            aria-describedby={durationError ? `${id}-duration-error` : undefined}
            className={`${fieldClass} w-16`}
          />
          {t('minutes')}
        </span>
        <label htmlFor={`${id}-calendar`}>{t('calendar')}</label>
        <select id={`${id}-calendar`} value={calendarId} onChange={(e) => setCalendarId(e.target.value)} className={fieldClass}>
          {calendars.map((calendar) => <option key={calendar.id} value={calendar.id}>{calendar.name}</option>)}
        </select>
      </div>
      {slotError && <p id={`${id}-slot-error`} className="text-xs text-red-400">{t('slotError')}</p>}
      {durationError && <p id={`${id}-duration-error`} className="text-xs text-red-400">{t('durationError', { min: PLANNING_DURATION_MIN, max: PLANNING_DURATION_MAX })}</p>}
      <div className="flex items-center gap-2">
        <button
          type="submit"
          className="no-min-size rounded-md bg-[rgb(var(--primary-strong))] px-2.5 py-0.5 text-xs font-medium text-white hover:bg-[rgb(var(--primary-strong-hover))] focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-1"
        >
          {t('add')}
        </button>
        <span className="text-xs text-[rgb(var(--muted))]">{t('orClickSlot')}</span>
      </div>
    </form>
  )
}
