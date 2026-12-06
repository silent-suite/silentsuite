'use client'

import { useLayoutEffect, useRef, useState } from 'react'
import { useLocale } from 'next-intl'
import type { CalendarEventExternal } from '@schedule-x/calendar'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { resolveUserTimezone } from '@/app/lib/tz'
import 'temporal-polyfill/global'

/*
 * Event chip contents for Schedule-X. Schedule-X formats chip times from its locale only, and
 * accepts only `xx-YY` locales, so German and Italian chips would always show a 24-hour clock.
 * These components copy Schedule-X 4.3.1's default chip markup (same class names, so the theme
 * and globals.css styling still apply) and format the times with the 12/24-hour preference.
 * The chip wrapper (colour classes, role, focus, click handling) stays Schedule-X's own.
 */

type ChipProps = { calendarEvent: CalendarEventExternal }

// Schedule-X's default stroke; the app sets no Schedule-X calendars, so every event is 'primary'.
const ICON_STROKE = 'var(--sx-color-on-primary-container)'

function useChipTime() {
  const locale = useLocale()
  const use12h = usePreferencesStore((s) => s.timeFormat) !== '24h'
  const defaultTimezone = usePreferencesStore((s) => s.defaultTimezone)
  const timeZone = resolveUserTimezone(defaultTimezone)
  return (dateTime: Temporal.ZonedDateTime) => new Date(dateTime.epochMilliseconds)
    .toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit', hour12: use12h, timeZone })
}

function TimeIcon() {
  return <svg className="sx__event-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path d="M12 8V12L15 15" stroke={ICON_STROKE} strokeWidth="2" strokeLinecap="round" />
    <circle cx="12" cy="12" r="9" stroke={ICON_STROKE} strokeWidth="2" />
  </svg>
}

function LocationPinIcon() {
  return <svg className="sx__event-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <rect x="12" y="11" width="0.01" height="0.01" stroke={ICON_STROKE} strokeWidth="2" strokeLinejoin="round" />
    <path d="M12 22L17.5 16.5C20.5376 13.4624 20.5376 8.53757 17.5 5.5C14.4624 2.46244 9.53757 2.46244 6.5 5.5C3.46244 8.53757 3.46244 13.4624 6.5 16.5L12 22Z" stroke={ICON_STROKE} strokeWidth="2" strokeLinejoin="round" />
  </svg>
}

/** Week/day chip. Short chips (under 36px, as in Schedule-X) put the start time beside the title. */
export function TimeGridEventChip({ calendarEvent }: ChipProps) {
  const formatTime = useChipTime()
  const ref = useRef<HTMLDivElement>(null)
  const [compact, setCompact] = useState(false)
  useLayoutEffect(() => {
    const chip = ref.current?.closest<HTMLElement>('.sx__time-grid-event')
    if (!chip || typeof ResizeObserver === 'undefined') return
    const check = () => setCompact(chip.offsetHeight < 36)
    check()
    const observer = new ResizeObserver(check)
    observer.observe(chip)
    return () => observer.disconnect()
  }, [])
  const { title, location } = calendarEvent
  const start = calendarEvent.start as Temporal.ZonedDateTime
  const end = calendarEvent.end as Temporal.ZonedDateTime
  const compactRow = compact && title
  return <>
    {compactRow && <div ref={ref} className="sx__title-and-time-compact">
      <div className="sx__time-grid-event-title">{title}</div>
      <div className="sx__time-grid-event-time">{formatTime(start)}</div>
    </div>}
    {!compactRow && title && <div ref={ref} className="sx__time-grid-event-title">{title}</div>}
    {!compactRow && <div ref={title ? undefined : ref} className="sx__time-grid-event-time">
      <TimeIcon />{formatTime(start)} – {formatTime(end)}
    </div>}
    {/* Kept in compact chips too: globals.css hides it there, and the chip tooltip reads it. */}
    {location && <div className="sx__time-grid-event-location"><LocationPinIcon />{location}</div>}
  </>
}

/** Month chip: start time (timed events only) and title. */
export function MonthGridEventChip({ calendarEvent }: ChipProps) {
  const formatTime = useChipTime()
  return <>
    {calendarEvent.start instanceof Temporal.ZonedDateTime
      && <div className="sx__month-grid-event-time">{formatTime(calendarEvent.start)}</div>}
    <div className="sx__month-grid-event-title">{calendarEvent.title}</div>
  </>
}

// Stable object: ScheduleXCalendar re-renders the whole calendar when this prop changes identity.
export const SCHEDULE_X_EVENT_CHIPS = { timeGridEvent: TimeGridEventChip, monthGridEvent: MonthGridEventChip }
