'use client'

import { useMemo } from 'react'
import { Clock, MapPin, Repeat2 } from 'lucide-react'
import { useLocale, useTranslations } from 'next-intl'
import { CalendarEmptyState } from '@/app/components/empty-state'
import { LabelChips } from '@/app/components/LabelEditor'
import { resolveTimeZone, type CalendarEvent, type DateRange } from '@silentsuite/core'
import type { CalendarList } from '@/app/stores/use-calendar-list-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { resolveUserTimezone, shortTimezoneLabel } from '@/app/lib/tz'
import { formatLocale } from '@/app/lib/date'
import { expandEventsForRange, floatingToDisplay, type DisplayEvent } from '../lib/calendar-grid-events'

interface AgendaViewProps {
  events: CalendarEvent[]
  currentDate: Date
  calendars?: CalendarList[]
  mode?: 'day' | 'upcoming'
  onEventClick?: (eventId: string, instanceDate?: Date) => void
}

function formatTime(date: Date, tz: string, hour12: boolean, locale: string): string {
  return date.toLocaleTimeString(locale, {
    hour: 'numeric',
    minute: '2-digit',
    hour12,
    timeZone: tz,
  })
}

function isSameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  )
}

function formatAgendaDate(
  date: Date,
  currentDate: Date,
  tz: string,
  locale: string,
  labels: { today: string; tomorrow: string },
): string {
  if (isSameDay(date, currentDate)) return labels.today

  const tomorrow = new Date(currentDate)
  tomorrow.setDate(currentDate.getDate() + 1)
  if (isSameDay(date, tomorrow)) return labels.tomorrow

  return date.toLocaleDateString(formatLocale(locale), {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: tz,
  })
}

function compareEvents(a: DisplayEvent, b: DisplayEvent): number {
  if (!isSameDay(a.startDate, b.startDate)) return a.startDate.getTime() - b.startDate.getTime()
  if (a.allDay && !b.allDay) return -1
  if (!a.allDay && b.allDay) return 1
  return a.startDate.getTime() - b.startDate.getTime()
}

function getAgendaRange(currentDate: Date, mode: 'day' | 'upcoming'): DateRange {
  const start = new Date(currentDate.getFullYear(), currentDate.getMonth(), currentDate.getDate())
  const end = new Date(start)
  if (mode === 'upcoming') {
    // Wide enough to catch normal weekly/monthly recurrences while keeping expansion bounded.
    end.setDate(start.getDate() + 180)
  }
  end.setHours(23, 59, 59, 999)
  return { start, end }
}

function collectionFallback(calendarId: string, personal: string): string {
  return calendarId === 'default' ? personal : calendarId
}

export function AgendaView({ events, currentDate, calendars = [], mode = 'day', onEventClick }: AgendaViewProps) {
  const t = useTranslations('CalendarViewsAgenda')
  const locale = useLocale()
  const defaultTimezonePref = usePreferencesStore((s) => s.defaultTimezone)
  const timeFormat = usePreferencesStore((s) => s.timeFormat)
  const canWrite = useAuthStore((s) => s.canWrite())
  const userTz = resolveUserTimezone(defaultTimezonePref)
  const use12h = timeFormat !== '24h'
  const calendarMeta = useMemo(() => {
    const map = new Map<string, { name: string; color: string }>()
    for (const calendar of calendars) {
      map.set(calendar.id, { name: calendar.name, color: calendar.color })
    }
    if (!map.has('default')) map.set('default', { name: t('personal'), color: '#10b981' })
    return map
  }, [calendars, t])

  const agendaEvents = useMemo(() => {
    const range = getAgendaRange(currentDate, mode)
    // A floating event keeps its wall clock as browser-local fields, and the range's browser-local
    // day is the display-zone day it names, so it is expanded and compared before the projection
    // (as the grid converts its range for floating events). Projecting first would move a 00:15
    // event out of its own day when the display and browser zones differ.
    return expandEventsForRange(events, range)
      .filter((event) => {
        const endComparison = event.allDay ? event.endDate > range.start : event.endDate >= range.start
        return endComparison && event.startDate <= range.end
      })
      // A floating event shows its stored wall clock in the display zone.
      .map((event) => event.floating
        ? { ...event, startDate: floatingToDisplay(event.startDate, userTz), endDate: floatingToDisplay(event.endDate, userTz) }
        : event)
      .sort(compareEvents)
      .slice(0, mode === 'upcoming' ? 6 : undefined)
  }, [events, currentDate, mode, userTz])

  if (agendaEvents.length === 0) {
    return <CalendarEmptyState canWrite={canWrite} />
  }

  return (
    <div className="flex flex-col gap-2 px-4 py-3">
      {mode === 'upcoming' && (
        <p className="px-1 text-xs font-medium text-[rgb(var(--muted))]">
          {t('nextEvents')}
        </p>
      )}
      {agendaEvents.map((event, index) => {
        const calendarId = event.calendarId ?? 'default'
        const collection = calendarMeta.get(calendarId) ?? { name: collectionFallback(calendarId, t('personal')), color: '#10b981' }
        const eventTz = event.timezone ? resolveTimeZone(event.timezone) : undefined
        return (
          <button
            key={event.id}
            type="button"
            onClick={() => onEventClick?.(event.masterId, event.instanceDate)}
            className={`w-full text-left rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-3 transition-colors hover:border-[rgb(var(--primary))] focus:outline-none focus:ring-2 focus:ring-emerald-500 ${
              mode === 'upcoming' && index === 5 ? 'max-[389px]:hidden' : ''
            }`}
          >
            <div className="flex items-start gap-3">
              <div
                className="mt-0.5 h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ backgroundColor: collection.color }}
                aria-hidden="true"
              />
              <div className="flex-1 min-w-0">
                <div className="flex items-start justify-between gap-2">
                  <p className="text-sm font-medium text-[rgb(var(--foreground))] truncate">
                    {event.title}
                  </p>
                  {mode === 'upcoming' && (
                    <span className="shrink-0 text-xs text-[rgb(var(--muted))]">
                      {formatAgendaDate(event.startDate, currentDate, userTz, locale, { today: t('today'), tomorrow: t('tomorrow') })}
                    </span>
                  )}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[rgb(var(--muted))]">
                  <span className="inline-flex min-w-0 items-center gap-1 rounded-full bg-[rgb(var(--background))] px-2 py-0.5 font-medium">
                    <span
                      className="h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: collection.color }}
                      aria-hidden="true"
                    />
                    <span className="truncate">{collection.name}</span>
                  </span>
                  {event.isRecurring && (
                    <span className="inline-flex items-center gap-1">
                      <Repeat2 className="h-3 w-3" />
                      {t('repeats')}
                    </span>
                  )}
                </div>
                {!event.allDay && (
                  <div className="mt-1 flex items-center gap-1 text-xs text-[rgb(var(--muted))]">
                    <Clock className="h-3 w-3" />
                    <span>
                      {formatTime(event.startDate, userTz, use12h, locale)} – {formatTime(event.endDate, userTz, use12h, locale)}
                    </span>
                    {eventTz && eventTz !== userTz && (
                      // The row shows display-zone times; the badge gives the event's own time
                      // so its zone label matches what it labels (as EventDialog names both zones).
                      <span className="ml-1 rounded bg-[rgb(var(--surface-muted))] px-1 py-0.5 text-[10px] font-medium text-[rgb(var(--muted))]">
                        {formatTime(event.startDate, eventTz, use12h, locale)} – {formatTime(event.endDate, eventTz, use12h, locale)}{' '}
                        {shortTimezoneLabel(eventTz, event.startDate)}
                      </span>
                    )}
                    {event.timezone && !eventTz && (
                      <span className="ml-1 rounded bg-[rgb(var(--surface-muted))] px-1 py-0.5 text-[10px] font-medium text-[rgb(var(--muted))]">
                        {event.timezone}
                      </span>
                    )}
                  </div>
                )}
                {event.allDay && (
                  <span className="mt-1 inline-block text-xs text-[rgb(var(--muted))]">{t('allDay')}</span>
                )}
                {event.location && (
                  <div className="mt-1 flex items-center gap-1 text-xs text-[rgb(var(--muted))]">
                    <MapPin className="h-3 w-3" />
                    <span className="truncate">{event.location}</span>
                  </div>
                )}
                {event.description && (
                  <p className="mt-1 text-xs text-[rgb(var(--muted))] line-clamp-2">
                    {event.description}
                  </p>
                )}
                <LabelChips labels={event.categories} className="mt-1.5" />
              </div>
            </div>
          </button>
        )
      })}
    </div>
  )
}
