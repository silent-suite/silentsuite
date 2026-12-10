import { beforeEach, describe, expect, it } from 'vitest'
import type { CalendarEvent } from '@silentsuite/core'
import { fromVEvent } from '@silentsuite/core'
import {
  expandEventsForRange,
  expandGridEventsForRange,
  floatingFromDisplay,
  floatingToDisplay,
  getRequiredTimedHourBounds,
  isTimeGridGestureEligible,
  toScheduleXEvents,
  toScheduleXProjection,
  visibleDateRangeToInstantRange,
  type DisplayEvent,
} from '../calendar-grid-events'

function displayEvent(overrides: Partial<DisplayEvent> = {}): DisplayEvent {
  const startDate = new Date('2026-06-25T22:00:00.000Z')
  const endDate = new Date('2026-06-27T01:00:00.000Z')
  return {
    id: 'event-1',
    masterId: 'event-1',
    title: 'Multi-day trip',
    description: '',
    location: '',
    startDate,
    endDate,
    allDay: false,
    isRecurring: false,
    instanceDate: startDate,
    calendarId: 'cal-1',
    ...overrides,
  }
}

function zdt(date: Date, timeZone = 'UTC'): Temporal.ZonedDateTime {
  return Temporal.Instant.fromEpochMilliseconds(date.getTime()).toZonedDateTimeISO(timeZone)
}

function calendarEvent(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  const startDate = new Date('2026-07-12T21:00:00.000Z')
  return {
    id: 'recurring-1',
    uid: 'recurring-1',
    title: 'Overnight support',
    description: '',
    location: '',
    startDate,
    endDate: new Date('2026-07-13T01:00:00.000Z'),
    allDay: false,
    recurrenceRule: 'FREQ=DAILY;COUNT=3',
    exceptions: [],
    alarms: [],
    created: startDate,
    updated: startDate,
    calendarId: 'cal-1',
    ...overrides,
  }
}

// ── #886: grid/agenda expansion repeats each event in its own anchor zone ──
// Expectations are UTC instants, independent of the host zone. Before the caller passes the
// event anchor, these follow the host zone instead (RED on hosts whose calendar differs).

describe('recurring events expand in their anchor zone (#886)', () => {
  const springRange = { start: new Date('2026-02-20T00:00:00.000Z'), end: new Date('2026-04-05T00:00:00.000Z') }

  it('a UTC-anchored weekly series stays at 18:00Z across the US DST start (grid semantics)', () => {
    const event = calendarEvent({
      id: 'utc-weekly',
      startDate: new Date('2026-02-23T18:00:00.000Z'),
      endDate: new Date('2026-02-23T19:00:00.000Z'),
      recurrenceRule: 'FREQ=WEEKLY;COUNT=6',
      timezone: undefined,
    })
    const starts = expandGridEventsForRange([event], springRange).events.map((e) => e.startDate.toISOString())
    expect(starts).toHaveLength(6)
    expect(starts).toEqual([
      '2026-02-23T18:00:00.000Z',
      '2026-03-02T18:00:00.000Z',
      '2026-03-09T18:00:00.000Z',
      '2026-03-16T18:00:00.000Z',
      '2026-03-23T18:00:00.000Z',
      '2026-03-30T18:00:00.000Z',
    ])
  })

  it('an America/Los_Angeles series keeps 10:00 local across 2026-03-08 (list semantics)', () => {
    const event = calendarEvent({
      id: 'la-weekly',
      startDate: new Date('2026-03-02T18:00:00.000Z'),
      endDate: new Date('2026-03-02T19:00:00.000Z'),
      recurrenceRule: 'FREQ=WEEKLY;COUNT=3',
      timezone: 'America/Los_Angeles',
    })
    const starts = expandEventsForRange([event], springRange).map((e) => e.startDate.toISOString())
    expect(starts).toHaveLength(3)
    expect(starts).toEqual(['2026-03-02T18:00:00.000Z', '2026-03-09T17:00:00.000Z', '2026-03-16T17:00:00.000Z'])
  })

  it('an Asia/Tokyo BYDAY=MO series lands on Tokyo Mondays, not host Mondays', () => {
    const event = calendarEvent({
      id: 'tokyo-monday',
      startDate: new Date('2026-01-04T23:00:00.000Z'), // Mon 2026-01-05 08:00 JST
      endDate: new Date('2026-01-05T00:00:00.000Z'),
      recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=3',
      timezone: 'Asia/Tokyo',
    })
    const range = { start: new Date('2026-01-01T00:00:00.000Z'), end: new Date('2026-02-01T00:00:00.000Z') }
    const expanded = expandGridEventsForRange([event], range).events
    expect(expanded.map((e) => e.startDate.toISOString())).toEqual([
      '2026-01-04T23:00:00.000Z',
      '2026-01-11T23:00:00.000Z',
      '2026-01-18T23:00:00.000Z',
    ])
    expect(expanded.every((e) => e.timezone === 'Asia/Tokyo')).toBe(true)
  })

  it('control: a floating series keeps host-local wall times', () => {
    const event = calendarEvent({
      id: 'floating-weekly',
      startDate: new Date(2026, 0, 5, 10, 0, 0),
      endDate: new Date(2026, 0, 5, 11, 0, 0),
      recurrenceRule: 'FREQ=WEEKLY;COUNT=2',
      timezone: undefined,
      floating: true,
    })
    const range = { start: new Date(2026, 0, 1), end: new Date(2026, 1, 1) }
    expect(expandEventsForRange([event], range).map((e) => e.startDate.getTime())).toEqual([
      new Date(2026, 0, 5, 10, 0, 0).getTime(),
      new Date(2026, 0, 12, 10, 0, 0).getTime(),
    ])
  })

  it('guard: an old daily LA series viewed for one week stays within the Intl budget', () => {
    const event = calendarEvent({
      id: 'old-daily',
      startDate: new Date('2020-01-01T18:00:00.000Z'), // 10:00 PST
      endDate: new Date('2020-01-01T19:00:00.000Z'),
      recurrenceRule: 'FREQ=DAILY',
      timezone: 'America/Los_Angeles',
    })
    const week = { start: new Date('2026-03-02T00:00:00.000Z'), end: new Date('2026-03-09T00:00:00.000Z') }

    const Original = Intl.DateTimeFormat
    const originalFormatToParts = Original.prototype.formatToParts
    let constructions = 0
    let formatToParts = 0
    const counting = new Proxy(Original, {
      construct(target, args: ConstructorParameters<typeof Intl.DateTimeFormat>) {
        constructions++
        return new target(...args)
      },
      apply(target, _thisArg, args: ConstructorParameters<typeof Intl.DateTimeFormat>) {
        constructions++
        return target(...args)
      },
    })
    Original.prototype.formatToParts = function (this: Intl.DateTimeFormat, ...args: [Date | number | undefined]) {
      formatToParts++
      return originalFormatToParts.apply(this, args)
    }
    // At most one per-zone formatter may be constructed on first use; the bound allows two.
    ;(Intl as { DateTimeFormat: typeof Intl.DateTimeFormat }).DateTimeFormat = counting
    let count: number
    try {
      count = expandGridEventsForRange([event], week).events.length
    } finally {
      ;(Intl as { DateTimeFormat: typeof Intl.DateTimeFormat }).DateTimeFormat = Original
      Original.prototype.formatToParts = originalFormatToParts
    }
    expect(count).toBe(7)
    expect(constructions).toBeLessThanOrEqual(2)
    expect(formatToParts).toBeLessThanOrEqual(60)
  })
})

// #886 F1 row 8: the grid expands a series whose own DTSTART is in a DST gap at the original
// wall clock, so the ordinary-time EXDATE still matches.
describe('grid expansion of a gap-start series (#886 F1)', () => {
  it('row 8: shows 03-08 10:30Z and 03-22 09:30Z with 03-15 excluded', () => {
    const event = fromVEvent([
      'BEGIN:VEVENT',
      'UID:grid-gap-start',
      'SUMMARY:Synthetic gap series',
      'DTSTART;TZID=America/Los_Angeles:20260308T023000',
      'DTEND;TZID=America/Los_Angeles:20260308T043000',
      'RRULE:FREQ=WEEKLY;COUNT=3',
      'EXDATE;TZID=America/Los_Angeles:20260315T023000',
      'END:VEVENT',
    ].join('\r\n'))
    const range = { start: new Date('2026-03-01T00:00:00.000Z'), end: new Date('2026-04-01T00:00:00.000Z') }
    expect(expandGridEventsForRange([event], range).events.map((e) => e.startDate.toISOString())).toEqual([
      '2026-03-08T10:30:00.000Z',
      '2026-03-22T09:30:00.000Z',
    ])
  })
})

describe('expandEventsForRange', () => {
  it('includes a recurring occurrence that starts before the range and ends inside it', () => {
    const events = expandGridEventsForRange([calendarEvent()], {
      start: new Date('2026-07-13T00:00:00.000Z'),
      end: new Date('2026-07-14T00:00:00.000Z'),
    }).events

    expect(events.map((event) => event.startDate.toISOString())).toEqual([
      '2026-07-12T21:00:00.000Z',
      '2026-07-13T21:00:00.000Z',
    ])
  })

  it('uses half-open overlap semantics at both view boundaries', () => {
    const range = {
      start: new Date('2026-07-13T00:00:00.000Z'),
      end: new Date('2026-07-14T00:00:00.000Z'),
    }
    const endingAtStart = calendarEvent({
      id: 'ending',
      recurrenceRule: null,
      startDate: new Date('2026-07-12T22:00:00.000Z'),
      endDate: range.start,
    })
    const startingAtEnd = calendarEvent({
      id: 'starting',
      recurrenceRule: null,
      startDate: range.end,
      endDate: new Date('2026-07-14T01:00:00.000Z'),
    })

    expect(expandGridEventsForRange([endingAtStart, startingAtEnd], range).events).toEqual([])
  })

  it('preserves the established list-view boundary contract', () => {
    const range = {
      start: new Date('2026-07-13T00:00:00.000Z'),
      end: new Date('2026-07-14T00:00:00.000Z'),
    }
    const endingAtStart = calendarEvent({
      recurrenceRule: null,
      startDate: new Date('2026-07-12T22:00:00.000Z'),
      endDate: range.start,
    })

    expect(expandEventsForRange([endingAtStart], range)).toHaveLength(1)
  })

  it('preserves COUNT when EXDATE falls inside the carry-in lookback', () => {
    const start = new Date('2026-01-01T21:00:00.000Z')
    const expansion = expandGridEventsForRange([calendarEvent({
      startDate: start,
      endDate: new Date('2026-01-02T01:00:00.000Z'),
      recurrenceRule: 'FREQ=DAILY;COUNT=2',
      exceptions: [start],
    })], {
      start: new Date('2026-01-02T00:00:00.000Z'),
      end: new Date('2026-01-04T00:00:00.000Z'),
    })

    expect(expansion.events.map((event) => event.startDate.toISOString())).toEqual([
      '2026-01-02T21:00:00.000Z',
    ])
  })

  it('counts invalid recurring input without dropping valid siblings', () => {
    const invalid = calendarEvent({ endDate: new Date('2026-07-12T20:00:00.000Z') })
    const valid = calendarEvent({ id: 'valid', recurrenceRule: null })
    const expansion = expandGridEventsForRange([invalid, valid], {
      start: new Date('2026-07-12T00:00:00.000Z'),
      end: new Date('2026-07-14T00:00:00.000Z'),
    })

    expect(expansion.droppedCount).toBe(1)
    expect(expansion.events.map((event) => event.id)).toEqual(['valid'])
  })

  it('preserves interval phase for a recurring carry-in occurrence', () => {
    const expansion = expandGridEventsForRange([calendarEvent({
      startDate: new Date('2026-07-09T22:00:00.000Z'),
      endDate: new Date('2026-07-11T02:00:00.000Z'),
      recurrenceRule: 'FREQ=DAILY;INTERVAL=2;COUNT=4',
    })], {
      start: new Date('2026-07-12T00:00:00.000Z'),
      end: new Date('2026-07-13T00:00:00.000Z'),
    })

    expect(expansion.events.map((event) => event.startDate.toISOString())).toEqual([
      '2026-07-11T22:00:00.000Z',
    ])
  })

  it('skips a missing monthly day and preserves the next carry-in occurrence', () => {
    const expansion = expandGridEventsForRange([calendarEvent({
      startDate: new Date('2026-01-31T22:00:00.000Z'),
      endDate: new Date('2026-02-02T02:00:00.000Z'),
      recurrenceRule: 'FREQ=MONTHLY;COUNT=4',
    })], {
      start: new Date('2026-04-01T00:00:00.000Z'),
      end: new Date('2026-04-02T00:00:00.000Z'),
    })

    expect(expansion.events.map((event) => event.startDate.toISOString())).toEqual([
      '2026-03-31T22:00:00.000Z',
    ])
  })
})

describe('visibleDateRangeToInstantRange', () => {
  it('derives the half-open instant range from visible dates in the user timezone', () => {
    const range = visibleDateRangeToInstantRange({
      start: Temporal.PlainDate.from('2026-07-13'),
      end: Temporal.PlainDate.from('2026-07-13'),
    }, 'America/New_York')

    expect(range.start.toISOString()).toBe('2026-07-13T04:00:00.000Z')
    expect(range.end.toISOString()).toBe('2026-07-14T04:00:00.000Z')
  })

  it('returns an empty instant range for a single skipped local date', () => {
    const range = visibleDateRangeToInstantRange({
      start: Temporal.PlainDate.from('2011-12-30'),
      end: Temporal.PlainDate.from('2011-12-30'),
    }, 'Pacific/Apia')

    expect(range.start.getTime()).toBe(range.end.getTime())
  })

  it('derives a positive-offset user day independently of process timezone', () => {
    const range = visibleDateRangeToInstantRange({
      start: Temporal.PlainDate.from('2026-07-13'),
      end: Temporal.PlainDate.from('2026-07-13'),
    }, 'Asia/Tokyo')

    expect(range.start.toISOString()).toBe('2026-07-12T15:00:00.000Z')
    expect(range.end.toISOString()).toBe('2026-07-13T15:00:00.000Z')
  })
})

describe('toScheduleXEvents', () => {
  it('renders timed multi-day month events as one connected date-range bar', () => {
    const events = toScheduleXEvents(
      [displayEvent({
        startDate: new Date(2026, 5, 25, 22, 0),
        endDate: new Date(2026, 5, 27, 1, 0),
      })],
      new Map([['cal-1', '#10b981']]),
      'UTC',
      'month',
      zdt,
    )

    expect(events).toHaveLength(1)
    expect(events[0]!.id).toBe('event-1')
    expect(String(events[0]!.start)).toBe('2026-06-25')
    expect(String(events[0]!.end)).toBe('2026-06-27')
    expect(events[0]!._options?.additionalClasses).toEqual([
      'sx-cal-color-cal-1',
      'ss-month-multiday',
    ])
  })

  it('does not paint timed month bars onto a final midnight-only day', () => {
    const events = toScheduleXEvents(
      [displayEvent({
        startDate: new Date(2026, 5, 25, 22, 0),
        endDate: new Date(2026, 5, 27, 0, 0),
      })],
      new Map([['cal-1', '#10b981']]),
      'UTC',
      'month',
      zdt,
    )

    expect(events).toHaveLength(1)
    expect(String(events[0]!.start)).toBe('2026-06-25')
    expect(String(events[0]!.end)).toBe('2026-06-26')
    expect(events[0]!.id).toBe('event-1')
  })

  it('projects a timed multi-day event into one hourly segment per visible local date', () => {
    const source = displayEvent()
    const projection = toScheduleXProjection(
      [source],
      new Map([['cal-1', '#10b981']]),
      'UTC',
      'week',
      {
        start: Temporal.PlainDate.from('2026-06-25'),
        end: Temporal.PlainDate.from('2026-06-27'),
      },
      zdt,
    )

    expect(projection.events).toHaveLength(3)
    expect(projection.events.map((event) => String(event.start).slice(0, 10))).toEqual([
      '2026-06-25',
      '2026-06-26',
      '2026-06-27',
    ])
    expect(projection.events.every((event) => {
      return String(event.start).slice(0, 10) === String(event.end).slice(0, 10)
    })).toBe(true)
    expect(projection.events.every((event) => {
      return event._options?.additionalClasses?.includes('ss-timegrid-multiday-segment')
    })).toBe(true)
    expect(projection.sourceByRenderId.get(String(projection.events[1]!.id))).toBe(source)
  })

  it('keeps all-day multi-day events as one Schedule-X date range', () => {
    const event = displayEvent({
      allDay: true,
      startDate: new Date(2026, 5, 25),
      endDate: new Date(2026, 5, 28),
    })

    const events = toScheduleXEvents(
      [event],
      new Map([['cal-1', '#10b981']]),
      'UTC',
      'month',
      zdt,
    )

    expect(events).toHaveLength(1)
    expect(String(events[0]!.start)).toBe('2026-06-25')
    expect(String(events[0]!.end)).toBe('2026-06-27')
    expect(events[0]!._options?.additionalClasses).toEqual([
      'sx-cal-color-cal-1',
      'ss-month-multiday',
    ])
  })

  it('does not mark single-day events as multi-day month bars', () => {
    const events = toScheduleXEvents(
      [displayEvent({
        startDate: new Date('2026-06-25T09:00:00.000Z'),
        endDate: new Date('2026-06-25T10:00:00.000Z'),
      })],
      new Map([['cal-1', '#10b981']]),
      'UTC',
      'month',
      zdt,
    )

    expect(events).toHaveLength(1)
    expect(String(events[0]!.start)).toContain('2026-06-25')
    expect(events[0]!._options?.additionalClasses).toEqual(['sx-cal-color-cal-1'])
  })
})

describe('hourly projection contracts', () => {
  const visibleDates = {
    start: Temporal.PlainDate.from('2026-06-25'),
    end: Temporal.PlainDate.from('2026-06-27'),
  }

  it('omits a midnight-only final segment and uses the 23:59 approximation', () => {
    const projection = toScheduleXProjection([
      displayEvent({ endDate: new Date('2026-06-27T00:00:00.000Z') }),
    ], new Map(), 'UTC', 'week', visibleDates, zdt)

    expect(projection.events).toHaveLength(2)
    expect(String(projection.events[1]!.end)).toContain('2026-06-26T23:59:00')
  })

  it('keeps an overnight segment on the last visible day inside the Schedule-X range', () => {
    // Monday-start week; the event runs from Sunday 23:30 into the next week.
    const week = {
      start: Temporal.PlainDate.from('2026-11-30'),
      end: Temporal.PlainDate.from('2026-12-06'),
    }
    const startDate = new Date('2026-12-06T23:30:00.000Z')
    const projection = toScheduleXProjection([
      displayEvent({ startDate, endDate: new Date('2026-12-07T00:30:00.000Z'), instanceDate: startDate }),
    ], new Map(), 'UTC', 'week', week, zdt)

    expect(projection.events).toHaveLength(1)
    const segment = projection.events[0]!
    expect(String(segment.start)).toContain('2026-12-06T23:30:00')
    // Schedule-X ends the range at 23:59:00 on the last visible day and drops events that end later.
    const rangeEnd = Temporal.ZonedDateTime.from('2026-12-06T23:59:00+00:00[UTC]')
    expect(Temporal.ZonedDateTime.compare(segment.end as Temporal.ZonedDateTime, rangeEnd)).toBeLessThanOrEqual(0)
  })

  it('bounds segments to visible dates and keeps stable opaque ids across input order', () => {
    const first = displayEvent()
    const second = displayEvent({
      id: 'event-2',
      masterId: 'event-2',
      startDate: new Date('2026-06-26T09:00:00.000Z'),
      endDate: new Date('2026-06-26T10:00:00.000Z'),
      instanceDate: new Date('2026-06-26T09:00:00.000Z'),
    })
    const dates = {
      start: Temporal.PlainDate.from('2026-06-26'),
      end: Temporal.PlainDate.from('2026-06-26'),
    }
    const forward = toScheduleXProjection([first, second], new Map(), 'UTC', 'week', dates, zdt)
    const reverse = toScheduleXProjection([second, first], new Map(), 'UTC', 'week', dates, zdt)

    expect(forward.events).toHaveLength(2)
    expect(new Set(forward.events.map((event) => String(event.id)))).toEqual(
      new Set(reverse.events.map((event) => String(event.id))),
    )
    const ids = forward.events.map((event) => String(event.id))
    expect(ids.every((id) => /^r[0-9a-f]{32}$/.test(id))).toBe(true)
    expect(ids.every((id) => {
      const probe = document.createElement('div')
      probe.id = id
      document.body.appendChild(probe)
      const found = document.querySelector(`#${id}`) === probe
      probe.remove()
      return found
    })).toBe(true)
    expect(ids.every((id) => !id.includes(first.id) && !id.includes(first.masterId))).toBe(true)
    expect(ids.every((id) => !decodeURIComponent(id).includes('cal-1'))).toBe(true)
  })

  it('isolates invalid source data and reports a content-free dropped count', () => {
    const invalid = displayEvent({ startDate: new Date(Number.NaN) })
    const projection = toScheduleXProjection(
      [invalid, displayEvent({ id: 'valid', masterId: 'valid' })],
      new Map(),
      'UTC',
      'week',
      visibleDates,
      zdt,
    )

    expect(projection.droppedCount).toBe(1)
    expect(projection.events).toHaveLength(3)
  })

  it('derives full timed bounds and rejects projected segments from custom gestures', () => {
    const projection = toScheduleXProjection([displayEvent()], new Map(), 'UTC', 'week', visibleDates, zdt)
    expect(getRequiredTimedHourBounds(projection.events)).toEqual({ startHour: 0, endHour: 24 })

    const segment = document.createElement('div')
    segment.className = 'ss-timegrid-multiday-segment'
    const child = document.createElement('span')
    segment.appendChild(child)
    expect(isTimeGridGestureEligible(child)).toBe(false)
    expect(isTimeGridGestureEligible(document.createElement('div'))).toBe(true)
  })

  it('skips a nonexistent local date without fixed 24-hour day arithmetic', () => {
    const start = Temporal.ZonedDateTime.from('2011-12-29T12:00:00-10:00[Pacific/Apia]')
    const end = Temporal.ZonedDateTime.from('2011-12-31T12:00:00+14:00[Pacific/Apia]')
    const source = displayEvent({
      startDate: new Date(start.epochMilliseconds),
      endDate: new Date(end.epochMilliseconds),
      instanceDate: new Date(start.epochMilliseconds),
    })
    const projection = toScheduleXProjection([source], new Map(), 'Pacific/Apia', 'week', {
      start: Temporal.PlainDate.from('2011-12-29'),
      end: Temporal.PlainDate.from('2011-12-31'),
    }, zdt)

    expect(projection.events.map((event) => String(event.start).slice(0, 10))).toEqual([
      '2011-12-29',
      '2011-12-31',
    ])
  })

  it.each([
    {
      name: 'spring-forward gap',
      start: '2026-03-28T22:00:00.000Z',
      end: '2026-03-29T02:00:00.000Z',
      dates: ['2026-03-28', '2026-03-29'],
    },
    {
      name: 'fall-back fold',
      start: '2026-10-24T21:00:00.000Z',
      end: '2026-10-25T03:00:00.000Z',
      dates: ['2026-10-24', '2026-10-25'],
    },
  ])('splits across the Berlin $name with valid local segments', ({ start, end, dates }) => {
    const projection = toScheduleXProjection(
      [displayEvent({ startDate: new Date(start), endDate: new Date(end) })],
      new Map(),
      'Europe/Berlin',
      'week',
      {
        start: Temporal.PlainDate.from(dates[0]!),
        end: Temporal.PlainDate.from(dates[1]!),
      },
      zdt,
    )

    expect(projection.events.map((event) => String(event.start).slice(0, 10))).toEqual(dates)
    expect(projection.events.every((event) => Temporal.ZonedDateTime.compare(
      event.end as Temporal.ZonedDateTime,
      event.start as Temporal.ZonedDateTime,
    ) > 0)).toBe(true)
  })
})

describe('day and week DURATION occurrences across DST (WEB-03 follow-up)', () => {
  // Weekly from Saturday 28 Feb 2026, 10:00 New York, one nominal day long. New York springs
  // forward on Sunday 8 March, so the 7 March occurrence is 23 hours.
  const series = () => fromVEvent([
    'BEGIN:VEVENT', 'UID:p1d-weekly', 'SUMMARY:Day long',
    'DTSTART;TZID=America/New_York:20260228T100000', 'DURATION:P1D',
    'RRULE:FREQ=WEEKLY;COUNT=4',
    'END:VEVENT',
  ].join('\r\n'))
  // From 2 March, so the 28 February occurrence (ending 1 March) is outside the range.
  const march = { start: new Date('2026-03-02T00:00:00Z'), end: new Date('2026-03-31T00:00:00Z') }
  const ends = (events: DisplayEvent[]) => events.map((e) => [e.startDate.toISOString(), e.endDate.toISOString()])

  it.each([
    ['grid', (events: CalendarEvent[]) => expandGridEventsForRange(events, march).events],
    ['agenda', (events: CalendarEvent[]) => expandEventsForRange(events, march)],
  ] as const)('%s: each occurrence ends at the same wall clock the next day', (_name, expand) => {
    expect(ends(expand([series()]))).toEqual([
      ['2026-03-07T15:00:00.000Z', '2026-03-08T14:00:00.000Z'],
      ['2026-03-14T14:00:00.000Z', '2026-03-15T14:00:00.000Z'],
      ['2026-03-21T14:00:00.000Z', '2026-03-22T14:00:00.000Z'],
    ])
  })

  it('grid: a 25-hour occurrence that starts before the range still overlaps it', () => {
    // Weekly from Saturday 24 Oct 2026, 10:00 New York, P1D; the 31 Oct occurrence ends on
    // 1 Nov 10:00 EST (15:00Z), 25 hours later, after New York falls back.
    const fall = fromVEvent([
      'BEGIN:VEVENT', 'UID:p1d-fall', 'SUMMARY:Day long',
      'DTSTART;TZID=America/New_York:20261024T100000', 'DURATION:P1D',
      'RRULE:FREQ=WEEKLY;COUNT=3',
      'END:VEVENT',
    ].join('\r\n'))
    const range = { start: new Date('2026-11-01T14:30:00Z'), end: new Date('2026-11-02T00:00:00Z') }

    expect(ends(expandGridEventsForRange([fall], range).events)).toEqual([
      ['2026-10-31T14:00:00.000Z', '2026-11-01T15:00:00.000Z'],
    ])
  })

  it('control: an event with DTEND keeps its exact length', () => {
    const fixed = fromVEvent([
      'BEGIN:VEVENT', 'UID:dtend-weekly', 'SUMMARY:Fixed',
      'DTSTART;TZID=America/New_York:20260228T100000', 'DTEND;TZID=America/New_York:20260301T100000',
      'RRULE:FREQ=WEEKLY;COUNT=2',
      'END:VEVENT',
    ].join('\r\n'))

    expect(ends(expandGridEventsForRange([fixed], march).events)).toEqual([
      ['2026-03-07T15:00:00.000Z', '2026-03-08T15:00:00.000Z'],
    ])
  })
})

describe('DURATION lookback from a 23-hour first occurrence (review repro)', () => {
  it('grid: the 25-hour 31 October occurrence of a series that starts on a spring DST day still overlaps the range', () => {
    const series = fromVEvent([
      'BEGIN:VEVENT', 'UID:p1d-spring-seed', 'SUMMARY:Day long',
      'DTSTART;TZID=America/New_York:20260307T100000', 'DURATION:P1D',
      'RRULE:FREQ=WEEKLY;COUNT=40',
      'END:VEVENT',
    ].join('\r\n'))
    const range = { start: new Date('2026-11-01T14:30:00Z'), end: new Date('2026-11-02T14:30:00Z') }

    expect(expandGridEventsForRange([series], range).events.map((e) => [e.startDate.toISOString(), e.endDate.toISOString()]))
      .toEqual([['2026-10-31T14:00:00.000Z', '2026-11-01T15:00:00.000Z']])
  })
})

// ── #1097: an event without DTEND (Fossify/Android) has zero length but must still show ──
// RFC 5545 §3.6.1: a DATE-TIME DTSTART without DTEND or DURATION ends at its start.

describe('events without DTEND show in the grid (#1097)', () => {
  const fossifyVEvent = [
    'BEGIN:VEVENT',
    'DTSTAMP:20261116T111402Z',
    'UID:no-dtend-1097',
    'SUMMARY:set-up in Fossify',
    'DTSTART;TZID=Europe/Berlin:20261116T120000',
    'STATUS:CONFIRMED',
    'END:VEVENT',
  ].join('\r\n')
  const dates = {
    start: Temporal.PlainDate.from('2026-11-16'),
    end: Temporal.PlainDate.from('2026-11-16'),
  }
  const range = visibleDateRangeToInstantRange(dates, 'Europe/Berlin')
  const berlin = (date: Date) => zdt(date, 'Europe/Berlin')

  it('projects a timed event with no DTEND as a short chip at its start time', () => {
    const event = { ...fromVEvent(fossifyVEvent), id: 'no-dtend', calendarId: 'cal-1' }
    expect(event.endDate.getTime()).toBe(event.startDate.getTime())

    const expansion = expandGridEventsForRange([event], range)
    expect(expansion.events).toHaveLength(1)

    for (const view of ['week', 'month'] as const) {
      const projection = toScheduleXProjection(
        expansion.events, new Map(), 'Europe/Berlin', view, dates, berlin, expansion.droppedCount,
      )
      expect(projection.droppedCount).toBe(0)
      expect(projection.events).toHaveLength(1)
      const chip = projection.events[0]!
      expect(String(chip.start)).toContain('2026-11-16T12:00:00')
      expect(String(chip.end)).toContain('2026-11-16T12:30:00')
      // The source keeps its zero length, so drag and edit don't invent an end.
      expect(projection.sourceByRenderId.get(String(chip.id))!.endDate.getTime())
        .toBe(event.startDate.getTime())
    }
  })

  it('shows a zero-length event that starts exactly at the start of the visible range', () => {
    const start = range.start
    const event = calendarEvent({ id: 'midnight', startDate: start, endDate: start, recurrenceRule: null })
    expect(expandGridEventsForRange([event], range).events).toHaveLength(1)
  })

  it('shows each occurrence of a recurring event with no length', () => {
    const start = new Date('2026-11-15T11:00:00.000Z')
    const event = calendarEvent({
      id: 'daily-zero',
      startDate: start,
      endDate: start,
      recurrenceRule: 'FREQ=DAILY;COUNT=3',
      timezone: 'Europe/Berlin',
    })
    const expansion = expandGridEventsForRange([event], range)
    expect(expansion.droppedCount).toBe(0)
    expect(expansion.events.map((e) => e.startDate.toISOString())).toEqual(['2026-11-16T11:00:00.000Z'])
  })

  it('shows an all-day event with no DTEND on its one day', () => {
    const event = {
      ...fromVEvent(['BEGIN:VEVENT', 'UID:allday-1097', 'SUMMARY:Day off', 'DTSTART;VALUE=DATE:20261116', 'END:VEVENT'].join('\r\n')),
      id: 'allday-no-dtend',
      calendarId: 'cal-1',
    }
    const expansion = expandGridEventsForRange([event], range)
    expect(expansion.events).toHaveLength(1)
    const projection = toScheduleXProjection(
      expansion.events, new Map(), 'Europe/Berlin', 'month', dates, berlin, expansion.droppedCount,
    )
    expect(projection.droppedCount).toBe(0)
    expect(projection.events.map((e) => [String(e.start), String(e.end)])).toEqual([['2026-11-16', '2026-11-16']])
  })

  it('control: an event that ends before it starts is still dropped', () => {
    const projection = toScheduleXProjection([
      displayEvent({ startDate: new Date('2026-11-16T11:00:00.000Z'), endDate: new Date('2026-11-16T10:00:00.000Z') }),
    ], new Map(), 'Europe/Berlin', 'week', dates, berlin)
    expect(projection.droppedCount).toBe(1)
    expect(projection.events).toHaveLength(0)
  })
})

describe('a late-evening event without DTEND stays on its own day (#1097 review)', () => {
  const dates = {
    start: Temporal.PlainDate.from('2026-11-16'),
    end: Temporal.PlainDate.from('2026-11-17'),
  }
  const berlin = (date: Date) => zdt(date, 'Europe/Berlin')
  // 23:45 Berlin on 16 November.
  const start = new Date('2026-11-16T22:45:00.000Z')

  it('ends its chip before local midnight in week and month view', () => {
    for (const view of ['week', 'month'] as const) {
      const projection = toScheduleXProjection(
        [displayEvent({ startDate: start, endDate: start, instanceDate: start })],
        new Map(), 'Europe/Berlin', view, dates, berlin,
      )
      expect(projection.events).toHaveLength(1)
      const chip = projection.events[0]!
      expect(chip._options?.additionalClasses).not.toContain('ss-month-multiday')
      expect(chip._options?.additionalClasses).not.toContain('ss-timegrid-multiday-segment')
      expect(String(chip.start)).toContain('2026-11-16T23:45:00')
      expect(String(chip.end)).toContain('2026-11-16T23:59:59.999')
    }
  })
})


describe('retained recurrence overrides', () => {
  const event = calendarEvent({
    startDate: new Date('2026-11-17T10:00:00Z'), endDate: new Date('2026-11-17T11:00:00Z'),
    recurrenceRule: 'FREQ=DAILY;COUNT=3', timezone: 'UTC',
  })
  const moved = ['BEGIN:VEVENT', `UID:${event.uid}`, 'RECURRENCE-ID:20261118T100000Z', 'DTSTART:20261121T120000Z', 'DTEND:20261121T130000Z', 'SUMMARY:Moved', 'END:VEVENT']
  const cancelled = ['BEGIN:VEVENT', `UID:${event.uid}`, 'RECURRENCE-ID:20261119T100000Z', 'STATUS:CANCELLED', 'END:VEVENT']
  it('suppresses replaced slots even when the moved event is outside the view', () => {
    const result = expandGridEventsForRange([{ ...event, overrides: [moved, cancelled] }], { start: new Date('2026-11-17Z'), end: new Date('2026-11-20Z') })
    expect(result.events.map(e => e.startDate.toISOString())).toEqual(['2026-11-17T10:00:00.000Z'])
  })
  it('shows a moved occurrence whose recurrence date is outside the view, keeping its edit identity', () => {
    const result = expandGridEventsForRange([{ ...event, overrides: [moved, cancelled] }], { start: new Date('2026-11-21Z'), end: new Date('2026-11-22Z') })
    expect(result.events).toHaveLength(1)
    expect(result.events[0]).toMatchObject({ title: 'Moved', masterId: event.id, isRecurring: true, instanceDate: new Date('2026-11-18T10:00:00Z'), startDate: new Date('2026-11-21T12:00:00Z') })
  })
  it('keeps an orphan cancellation with RECURRENCE-ID hidden', () => {
    expect(expandGridEventsForRange([{ ...event, recurrenceRule: null, status: 'CANCELLED', unknownProperties: ['RECURRENCE-ID:20261117T100000Z'] }], { start: new Date('2026-11-17Z'), end: new Date('2026-11-20Z') }).events).toEqual([])
  })
  it.each([null, 'FREQ=DAILY;COUNT=3'])('preserves existing visibility of cancelled events without RECURRENCE-ID: %s', (rule) => {
    const events = [{ ...event, recurrenceRule: rule, status: 'CANCELLED' }]
    const range = { start: new Date('2026-11-17Z'), end: new Date('2026-11-20Z') }
    expect(expandGridEventsForRange(events, range).events).toHaveLength(rule ? 3 : 1)
    expect(expandEventsForRange(events, range)).toHaveLength(rule ? 3 : 1)
  })

})

// WEB-05: a floating event shows its stored wall clock in the display zone, whatever the browser zone.
describe.each(['UTC', 'Europe/Berlin'])('floating events with the browser in %s', (browserZone) => {
  const originalTz = process.env.TZ
  beforeEach(() => {
    process.env.TZ = browserZone
    return () => { process.env.TZ = originalTz }
  })

  const floating = (start: string, end: string) => fromVEvent([
    'BEGIN:VEVENT', 'UID:floating-grid', 'SUMMARY:Lunch',
    `DTSTART:${start}`, `DTEND:${end}`, 'END:VEVENT',
  ].join('\r\n'))

  it.each(['UTC', 'Europe/Berlin', 'America/New_York'])('draws 12:00 to 13:00 in display zone %s', (displayZone) => {
    expect(new Date(2026, 10, 25).getTimezoneOffset()).toBe(browserZone === 'UTC' ? 0 : -60)
    const event = floating('20261125T120000', '20261125T130000')
    const dates = { start: Temporal.PlainDate.from('2026-11-23'), end: Temporal.PlainDate.from('2026-11-29') }
    const range = visibleDateRangeToInstantRange(dates, displayZone)
    const expansion = expandGridEventsForRange([event], range, displayZone)
    expect(expansion.events).toHaveLength(1)
    expect(expansion.events[0]!.floating).toBe(true)
    // The display event keeps the stored value, so edits from the grid map back unchanged.
    expect(expansion.events[0]!.startDate.getTime()).toBe(event.startDate.getTime())

    const projection = toScheduleXProjection(expansion.events, new Map(), displayZone, 'week', dates, zdt)
    const drawn = projection.events[0]!
    const start = drawn.start as Temporal.ZonedDateTime
    const end = drawn.end as Temporal.ZonedDateTime
    expect(start.withTimeZone(displayZone).toPlainDateTime().toString()).toBe('2026-11-25T12:00:00')
    expect(end.withTimeZone(displayZone).toPlainDateTime().toString()).toBe('2026-11-25T13:00:00')
    expect(projection.sourceByRenderId.get(drawn.id as string)).toBe(expansion.events[0])
  })

  it('keeps a floating event at the start of the visible range in view', () => {
    const event = floating('20261123T003000', '20261123T004500')
    const dates = { start: Temporal.PlainDate.from('2026-11-23'), end: Temporal.PlainDate.from('2026-11-29') }
    const range = visibleDateRangeToInstantRange(dates, 'UTC')
    expect(expandGridEventsForRange([event], range, 'UTC').events).toHaveLength(1)
  })

  it('repeats a floating series at the same wall clock in the display zone', () => {
    const event = fromVEvent([
      'BEGIN:VEVENT', 'UID:floating-series', 'SUMMARY:Standup',
      'DTSTART:20261123T090000', 'DTEND:20261123T091500', 'RRULE:FREQ=DAILY;COUNT=3', 'END:VEVENT',
    ].join('\r\n'))
    const dates = { start: Temporal.PlainDate.from('2026-11-23'), end: Temporal.PlainDate.from('2026-11-29') }
    const expansion = expandGridEventsForRange([event], visibleDateRangeToInstantRange(dates, 'UTC'), 'UTC')
    const projection = toScheduleXProjection(expansion.events, new Map(), 'UTC', 'week', dates, zdt)
    expect(projection.events.map((e) => (e.start as Temporal.ZonedDateTime).toPlainDateTime().toString()))
      .toEqual(['2026-11-23T09:00:00', '2026-11-24T09:00:00', '2026-11-25T09:00:00'])
  })

  it('maps a dropped display time back to the floating wall clock', () => {
    const shown = new Date('2026-11-25T14:30:00Z')
    const stored = floatingFromDisplay(shown, 'UTC')
    expect([stored.getHours(), stored.getMinutes()]).toEqual([14, 30])
    expect(floatingToDisplay(stored, 'UTC').getTime()).toBe(shown.getTime())
  })
})
