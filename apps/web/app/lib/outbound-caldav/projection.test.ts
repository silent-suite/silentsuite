import { describe, expect, it } from 'vitest'
import { parseBookingInterval, projectBusy as projectCalendars } from './projection'

const priorId = 'cdeb9071-ac46-4c85-9e07-e5c081448c82'
const window = { start: '2026-03-01T00:00:00Z', end: '2026-04-01T00:00:00Z', zone: 'UTC', previous: [] }
const event = (uid: string, ...lines: string[]) => ['BEGIN:VEVENT', `UID:${uid}`, ...lines, 'END:VEVENT'].join('\r\n')
const calendar = (...parts: string[]) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Synthetic tests//EN', ...parts, 'END:VCALENDAR', ''].join('\r\n')
const source = (...items: string[]) => items.map((ics, i) => ({ uid: `native-private-${i}`, ics }))
type Items = Parameters<typeof projectCalendars>[0][number]
// Most cases cover one calendar.
const projectBusy = (items: Items, options: Parameters<typeof projectCalendars>[1]) => projectCalendars([items], options)

function slots(result: ReturnType<typeof projectBusy>) {
  expect(result.available).toBe(true)
  if (!result.available) throw new Error('Expected available projection')
  return result.busy.map(({ start, end }) => [start, end])
}

describe('projectBusy', () => {
  it('clips half-open intersections and merges touching intervals', () => {
    const input = source(
      event('carry-in', 'DTSTART:20260228T210000Z', 'DURATION:PT4H'),
      event('touching', 'DTSTART:20260301T010000Z', 'DTEND:20260301T020000Z'),
      event('ends-at-start', 'DTSTART:20260228T220000Z', 'DTEND:20260301T000000Z'),
      event('begins-at-end', 'DTSTART:20260401T000000Z', 'DURATION:PT1H'),
      event('crosses-end', 'DTSTART:20260331T230000Z', 'DURATION:PT2H'),
      event('zero-length-default', 'DTSTART:20260303T090000Z'),
    )
    expect(slots(projectBusy(input, window))).toEqual([
      ['2026-03-01T00:00:00Z', '2026-03-01T02:00:00Z'],
      ['2026-03-31T23:00:00Z', '2026-04-01T00:00:00Z'],
    ])
  })

  it('treats date ranges as exclusive local days and defaults a date to one day', () => {
    const input = source(
      event('spring', 'DTSTART;VALUE=DATE:20260308'),
      event('multi-day', 'DTSTART;VALUE=DATE:20260310', 'DTEND;VALUE=DATE:20260312'),
      event('floating', 'DTSTART:20260313T090000', 'DURATION:PT30M'),
    )
    expect(slots(projectBusy(input, { ...window, zone: 'America/New_York' }))).toEqual([
      ['2026-03-08T05:00:00Z', '2026-03-09T04:00:00Z'],
      ['2026-03-10T04:00:00Z', '2026-03-12T04:00:00Z'],
      ['2026-03-13T13:00:00Z', '2026-03-13T13:30:00Z'],
    ])
  })

  it('repeats local wall clocks; uses an exact DTEND duration and a nominal day DURATION', () => {
    const input = source(
      event('exact', 'DTSTART;TZID=America/New_York:20260307T120000',
        'DTEND;TZID=America/New_York:20260308T120000', 'RRULE:FREQ=WEEKLY;COUNT=2'),
      event('nominal', 'DTSTART;TZID=America/New_York:20260307T120000',
        'DURATION:P1D', 'RRULE:FREQ=WEEKLY;COUNT=2'),
    )
    expect(slots(projectBusy([input[0]!], window))).toEqual([
      ['2026-03-07T17:00:00Z', '2026-03-08T16:00:00Z'],
      ['2026-03-14T16:00:00Z', '2026-03-15T15:00:00Z'],
    ])
    expect(slots(projectBusy([input[1]!], window))).toEqual([
      ['2026-03-07T17:00:00Z', '2026-03-08T16:00:00Z'],
      ['2026-03-14T16:00:00Z', '2026-03-15T16:00:00Z'],
    ])
  })

  it('uses the previous offset in a DST gap and the first instant in a fold', () => {
    const gap = event('gap', 'DTSTART;TZID=America/New_York:20260307T023000',
      'DURATION:PT15M', 'RRULE:FREQ=DAILY;COUNT=3')
    expect(slots(projectBusy(source(gap), window))).toEqual([
      ['2026-03-07T07:30:00Z', '2026-03-07T07:45:00Z'],
      ['2026-03-08T07:30:00Z', '2026-03-08T07:45:00Z'],
      ['2026-03-09T06:30:00Z', '2026-03-09T06:45:00Z'],
    ])
    expect(parseBookingInterval(calendar(event('fold', 'DTSTART;TZID=America/New_York:20261101T013000',
      'DURATION:PT15M')), 'UTC')).toEqual({ start: '2026-11-01T05:30:00Z', end: '2026-11-01T05:45:00Z' })
  })

  it('honors embedded observances, even when their TZID matches an IANA zone', () => {
    const zone = [
      'BEGIN:VTIMEZONE', 'TZID:America/New_York', 'TZURL:https://private-zone.invalid/',
      'BEGIN:DAYLIGHT', 'DTSTART:20200308T020000', 'TZOFFSETFROM:+0200', 'TZOFFSETTO:+0300',
      'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU', 'TZNAME:private-daylight', 'END:DAYLIGHT',
      'BEGIN:STANDARD', 'DTSTART:20201101T020000', 'TZOFFSETFROM:+0300', 'TZOFFSETTO:+0200',
      'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU', 'END:STANDARD', 'END:VTIMEZONE',
    ].join('\r\n')
    const gap = event('embedded', 'DTSTART;TZID="America/New_York":20260307T023000',
      'DURATION:PT15M', 'RRULE:FREQ=DAILY;COUNT=3')
    expect(slots(projectBusy(source(calendar(zone, gap)), window))).toEqual([
      ['2026-03-07T00:30:00Z', '2026-03-07T00:45:00Z'],
      ['2026-03-08T00:30:00Z', '2026-03-08T00:45:00Z'],
      ['2026-03-08T23:30:00Z', '2026-03-08T23:45:00Z'],
    ])
    const fold = event('fold-embedded', 'DTSTART;TZID=America/New_York:20261101T013000', 'DURATION:PT15M')
    expect(parseBookingInterval(calendar(zone, fold), 'UTC')).toEqual({
      start: '2026-10-31T22:30:00Z', end: '2026-10-31T22:45:00Z',
    })
  })

  it('applies every VTIMEZONE RDATE and keeps definitions local to the source object', () => {
    const zone = (id: string, offset: string) => [
      'BEGIN:VTIMEZONE', `TZID:${id}`, 'BEGIN:STANDARD',
      'DTSTART:20260301T000000', `TZOFFSETFROM:${offset}`, `TZOFFSETTO:${offset}`,
      'RDATE:20260302T000000,20260303T000000', 'END:STANDARD', 'END:VTIMEZONE',
    ].join('\r\n')
    const zoned = (uid: string) => event(uid, 'DTSTART;TZID=Local:20260305T120000', 'DURATION:PT30M')
    expect(slots(projectBusy(source(calendar(zone('Local', '+023030'), zoned('one')),
      calendar(zone('Local', '+0100'), zoned('two'))), window))).toEqual([
      ['2026-03-05T09:29:30Z', '2026-03-05T09:59:30Z'],
      ['2026-03-05T11:00:00Z', '2026-03-05T11:30:00Z'],
    ])
  })

  it('uses the earliest observance offset before the first embedded transition', () => {
    const zone = [
      'BEGIN:VTIMEZONE', 'TZID:Future/Change', 'BEGIN:STANDARD',
      'DTSTART:20300101T010000', 'TZOFFSETFROM:+0330', 'TZOFFSETTO:+0500', 'END:STANDARD', 'END:VTIMEZONE',
    ].join('\r\n')
    const input = calendar(zone, event('pre-onset', 'DTSTART;TZID=Future/Change:20260310T090000', 'DURATION:PT1H'))
    expect(slots(projectBusy(source(input), window))).toEqual([
      ['2026-03-10T05:30:00Z', '2026-03-10T06:30:00Z'],
    ])
  })

  it('projects interval RRULEs, UTC UNTIL, explicit dates, periods and exclusions together', () => {
    const e = event('weekly', 'DTSTART;TZID=America/New_York:20260302T100000', 'DURATION:PT1H',
      'RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20260323T140000Z',
      'EXDATE:20260309T140000Z', 'EXDATE;TZID=America/New_York:20260316T100000',
      'RDATE;VALUE=PERIOD:20260323T140000Z/20260323T170000Z,20260330T140000Z/PT30M')
    expect(slots(projectBusy(source(e), window))).toEqual([
      ['2026-03-02T15:00:00Z', '2026-03-02T16:00:00Z'],
      ['2026-03-23T14:00:00Z', '2026-03-23T17:00:00Z'],
      ['2026-03-30T14:00:00Z', '2026-03-30T14:30:00Z'],
    ])
  })

  it('keeps recurrence count anchored through carry-in and exclusions', () => {
    const e = event('carry', 'DTSTART:20260227T230000Z', 'DURATION:PT26H',
      'RRULE:FREQ=DAILY;COUNT=3', 'EXDATE:20260301T230000Z')
    expect(slots(projectBusy(source(e), window))).toEqual([
      ['2026-03-01T00:00:00Z', '2026-03-02T01:00:00Z'],
    ])
  })

  it('matches additions and exclusions in different time forms and keeps nominal lengths in the series zone', () => {
    const e = event('mixed-frames', 'DTSTART;TZID=America/New_York:20260301T093000', 'DURATION:P1D',
      'RDATE:20260307T143000Z,20260321T133000Z', 'EXDATE;TZID=America/New_York:20260321T093000')
    expect(slots(projectBusy(source(e), window))).toEqual([
      ['2026-03-01T14:30:00Z', '2026-03-02T14:30:00Z'],
      ['2026-03-07T14:30:00Z', '2026-03-08T13:30:00Z'],
    ])
  })

  it('keeps a UTC RDATE in the second copy of a fold at its explicit instant', () => {
    const e = event('mixed-fold', 'DTSTART;TZID=America/New_York:20261101T013000',
      'DURATION:PT15M', 'RDATE:20261101T063000Z')
    expect(slots(projectBusy(source(e), { ...window, start: '2026-11-01T00:00:00Z', end: '2026-11-02T00:00:00Z' }))).toEqual([
      ['2026-11-01T05:30:00Z', '2026-11-01T05:45:00Z'],
      ['2026-11-01T06:30:00Z', '2026-11-01T06:45:00Z'],
    ])
  })

  it('uses BYSETPOS and skips invalid civil days without counting them', () => {
    const inputs = source(
      event('last-weekday', 'DTSTART:20260130T090000Z', 'DURATION:PT1H',
        'RRULE:FREQ=MONTHLY;COUNT=3;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1'),
      event('day-31', 'DTSTART:20260131T110000Z', 'DURATION:PT1H',
        'RRULE:FREQ=MONTHLY;COUNT=2'),
    )
    expect(slots(projectBusy(inputs, window))).toEqual([
      ['2026-03-31T09:00:00Z', '2026-03-31T10:00:00Z'],
      ['2026-03-31T11:00:00Z', '2026-03-31T12:00:00Z'],
    ])
  })

  it('handles moved, transparent and cancelled detached instances across source items', () => {
    const input = source(calendar(
      event('series', 'DTSTART:20260301T090000Z', 'DURATION:PT1H', 'RRULE:FREQ=DAILY;COUNT=4'),
      event('series', 'RECURRENCE-ID:20260302T090000Z', 'STATUS:CANCELLED'),
    ),
    event('series', 'RECURRENCE-ID:20260303T090000Z', 'DTSTART:20260303T160000Z', 'TRANSP:TRANSPARENT'),
    event('series', 'RECURRENCE-ID:20260304T090000Z', 'DTSTART:20260302T120000Z'),
    event('free', 'DTSTART:20260306T090000Z', 'DURATION:PT1H', 'TRANSP:TRANSPARENT'),
    event('cancelled', 'DTSTART:20260305T090000Z', 'DURATION:PT1H', 'STATUS:CANCELLED'),
    event('tentative', 'DTSTART:20260307T090000Z', 'DURATION:PT1H', 'STATUS:TENTATIVE'))
    expect(slots(projectBusy(input, window))).toEqual([
      ['2026-03-01T09:00:00Z', '2026-03-01T10:00:00Z'],
      ['2026-03-02T12:00:00Z', '2026-03-02T13:00:00Z'],
      ['2026-03-07T09:00:00Z', '2026-03-07T10:00:00Z'],
    ])
  })

  it('includes exact and THISANDFUTURE moves into the window from beyond it', () => {
    const ics = calendar(
      event('range', 'DTSTART:20260404T090000Z', 'DURATION:PT1H', 'RRULE:FREQ=DAILY;COUNT=4'),
      event('range', 'RECURRENCE-ID;RANGE=THISANDFUTURE:20260404T090000Z', 'DTSTART:20260329T130000Z', 'DURATION:PT2H'),
      event('range', 'RECURRENCE-ID:20260405T090000Z', 'DTSTART:20260315T150000Z', 'DURATION:PT45M'),
      event('range', 'RECURRENCE-ID;RANGE=THISANDFUTURE:20260407T090000Z', 'STATUS:CANCELLED'),
    )
    expect(slots(projectBusy(source(ics), window))).toEqual([
      ['2026-03-15T15:00:00Z', '2026-03-15T15:45:00Z'],
      ['2026-03-29T13:00:00Z', '2026-03-29T15:00:00Z'],
      ['2026-03-31T13:00:00Z', '2026-03-31T15:00:00Z'],
    ])
  })

  it('keeps a zoned THISANDFUTURE change at the new wall time across DST', () => {
    const input = source(
      event('range-zoned', 'DTSTART;TZID=America/New_York:20260306T090000', 'DURATION:PT1H', 'RRULE:FREQ=DAILY;COUNT=4'),
      event('range-zoned', 'RECURRENCE-ID;RANGE=THISANDFUTURE;TZID=America/New_York:20260307T090000',
        'DTSTART;TZID=America/New_York:20260307T120000', 'DURATION:PT2H'),
    )
    const expected = [
      ['2026-03-06T14:00:00Z', '2026-03-06T15:00:00Z'],
      ['2026-03-07T17:00:00Z', '2026-03-07T19:00:00Z'],
      ['2026-03-08T16:00:00Z', '2026-03-08T18:00:00Z'],
      ['2026-03-09T16:00:00Z', '2026-03-09T18:00:00Z'],
    ]
    expect(slots(projectBusy(input, window))).toEqual(expected)
    const absoluteId = input[1]!.ics.replace('TZID=America/New_York:20260307T090000', 'VALUE=DATE-TIME:20260307T140000Z')
    expect(slots(projectBusy([input[0]!, { ...input[1]!, ics: absoluteId }], window))).toEqual(expected)
  })

  it('keeps a moved period length when the detached instance supplies only a new start', () => {
    const input = source(calendar(
      event('period', 'DTSTART:20260301T090000Z', 'DURATION:PT1H', 'RDATE;VALUE=PERIOD:20260302T090000Z/PT3H'),
      event('period', 'RECURRENCE-ID:20260302T090000Z', 'DTSTART:20260303T090000Z'),
    ))
    expect(slots(projectBusy(input, window))).toEqual([
      ['2026-03-01T09:00:00Z', '2026-03-01T10:00:00Z'],
      ['2026-03-03T09:00:00Z', '2026-03-03T12:00:00Z'],
    ])
  })

  it('preserves one random ID for unchanged normalized intervals and exports only the allowlist', () => {
    const secretZone = [
      'BEGIN:VTIMEZONE', 'TZID:Canary-Private-Timezone', 'BEGIN:STANDARD', 'DTSTART:20200101T000000',
      'TZOFFSETFROM:+0000', 'TZOFFSETTO:+0000', 'TZNAME:canary-zone-name', 'END:STANDARD', 'END:VTIMEZONE',
    ].join('\r\n')
    const input = source(calendar(secretZone, event('canary-private-ics-uid',
      'DTSTART;TZID=Canary-Private-Timezone:20260312T100000', 'DURATION:PT1H', 'SUMMARY:canary-private-summary',
      'DESCRIPTION;ALTREP="https://canary-private.invalid/note;a=1":canary-private-note',
      'DESCRIPTION:folded-canary-private-\r\n note', 'LOCATION:canary-private-location',
      'ATTENDEE;CN="canary-private-contact; please":mailto:canary-attendee@invalid',
      'ORGANIZER:mailto:canary-organizer@invalid', 'URL:https://canary-url.invalid',
      'X-SECRET:canary-custom-data', 'BEGIN:VALARM', 'DESCRIPTION:canary-alarm',
      'DTSTART:20300101T000000Z', 'END:VALARM',
    )))
    const previous = [{ id: priorId, start: '2026-03-12T10:00:00.000Z', end: '2026-03-12T11:00:00.000Z' }]
    const exact = projectBusy(input, { ...window, previous })
    expect(exact).toEqual({ available: true, busy: [{ id: priorId, start: '2026-03-12T10:00:00Z', end: '2026-03-12T11:00:00Z' }] })
    const independent = projectBusy(input, window)
    expect(independent).toMatchObject({ available: true, busy: [{ id: /^[0-9a-f-]{36}$/ }] })
    expect(independent).not.toEqual(exact)
    expect(projectBusy(input, window)).not.toEqual(independent)
    expect(JSON.stringify(independent)).not.toMatch(/canary|native-private/)
  })

  it.each([
    ['unknown zone', ['DTSTART;TZID=No/Such_Zone:20260304T100000', 'DURATION:PT1H']],
    ['invalid date', ['DTSTART:20260230T100000Z', 'DURATION:PT1H']],
    ['offset time', ['DTSTART:20260304T100000-0500', 'DURATION:PT1H']],
    ['duplicate DTSTART', ['DTSTART:20260304T100000Z', 'DTSTART:20260305T100000Z']],
    ['duplicate TZID', ['DTSTART;TZID=UTC;TZID=America/New_York:20260304T100000', 'DURATION:PT1H']],
    ['dual end', ['DTSTART:20260304T100000Z', 'DTEND:20260304T120000Z', 'DURATION:PT1H']],
    ['unsupported recurrence', ['DTSTART:20260304T100000Z', 'RRULE:FREQ=HOURLY;COUNT=5']],
    ['unsupported BY rule', ['DTSTART:20260304T100000Z', 'RRULE:FREQ=YEARLY;BYWEEKNO=12']],
    ['invalid UNTIL', ['DTSTART;TZID=America/New_York:20260304T100000', 'RRULE:FREQ=DAILY;UNTIL=20260308T100000']],
    ['time before a recurrence cap', ['DTSTART:19800101T100000Z', 'RRULE:FREQ=DAILY', 'DURATION:PT1H']],
    ['out-of-rule DTSTART', ['DTSTART:20260304T100000Z', 'RRULE:FREQ=WEEKLY;BYDAY=MO']],
    ['orphan range override', ['RECURRENCE-ID;RANGE=THISANDFUTURE:20260304T100000Z', 'DTSTART:20260304T120000Z']],
  ])('returns unavailable for %s and keeps errors free of source fields', (_, lines) => {
    const input = source(
      event('would-be-good', 'DTSTART:20260312T100000Z', 'DURATION:PT1H'),
      event('sensitive-uid', ...lines),
    )
    expect(projectBusy(input, window)).toEqual({ available: false })
  })

  it('rejects duplicate masters, mixed components, mismatched ends, and ambiguous range data', () => {
    const master = event('same', 'DTSTART:20260304T100000Z', 'DURATION:PT1H', 'RRULE:FREQ=DAILY;COUNT=3')
    expect(projectBusy(source(master, master), window)).toEqual({ available: false })
    expect(projectBusy(source(calendar(master, 'BEGIN:VTODO\r\nEND:VTODO')), window)).toEqual({ available: false })
    expect(projectBusy(source(calendar(master, event('other', 'DTSTART:20260305T100000Z'))), window)).toEqual({ available: false })
    const absent = event('same', 'RECURRENCE-ID:20260310T100000Z', 'DTSTART:20260304T130000Z')
    expect(projectBusy(source(master, absent), window)).toEqual({ available: false })
    const badEnd = event('bad-end', 'DTSTART:20260304T100000Z', 'DTEND;VALUE=DATE:20260305')
    expect(projectBusy(source(badEnd), window)).toEqual({ available: false })
    const badZone = ['BEGIN:VTIMEZONE', 'TZID:Incomplete', 'BEGIN:STANDARD', 'DTSTART:20200101T000000',
      'TZOFFSETTO:+0000', 'END:STANDARD', 'END:VTIMEZONE'].join('\r\n')
    expect(projectBusy(source(calendar(badZone, master)), window)).toEqual({ available: false })
  })

  it('distinguishes empty coverage from work, input, and output overruns', () => {
    expect(projectBusy([], window)).toEqual({ available: true, busy: [] })
    expect(projectBusy([], { ...window, zone: '+03:00' })).toEqual({ available: false })
    expect(projectBusy([], { ...window, start: '2026-02-29T00:00:00Z' })).toEqual({ available: false })
    expect(projectBusy([], { ...window, end: '2026-04-01T00:00:00.001Z' })).toEqual({ available: false })
    const heavy = source(event('heavy', 'DTSTART:20260304T100000Z', `SUMMARY:${'界'.repeat(48 * 1024)}`))
    expect(projectBusy(heavy, window)).toEqual({ available: false })
    const tooMany = Array.from({ length: 28 }, (_, i) => event(`dense-${i}`,
      `DTSTART:20260101T${String(i >> 1).padStart(2, '0')}${i % 2 ? '30' : '00'}00Z`, 'DURATION:PT5M', 'RRULE:FREQ=DAILY;COUNT=190'))
    expect(projectBusy(source(...tooMany), { ...window, start: '2026-01-01T00:00:00Z',
      end: '2026-08-01T00:00:00Z' })).toEqual({ available: false })
  })

  it('groups series per calendar, so the same event in two calendars stays valid, and merges all calendars', () => {
    const weekly = event('shared-uid', 'DTSTART:20260302T090000Z', 'DURATION:PT1H', 'RRULE:FREQ=WEEKLY;COUNT=2')
    const single = event('shared-uid', 'DTSTART:20260302T093000Z', 'DURATION:PT1H')
    expect(projectBusy(source(weekly, single), window)).toEqual({ available: false })
    expect(slots(projectCalendars([source(weekly), source(single)], window))).toEqual([
      ['2026-03-02T09:00:00Z', '2026-03-02T10:30:00Z'],
      ['2026-03-09T09:00:00Z', '2026-03-09T10:00:00Z'],
    ])
    expect(projectCalendars([], window)).toEqual({ available: false })
    expect(projectCalendars(Array.from({ length: 9 }, () => []), window)).toEqual({ available: false })
    expect(projectCalendars(Array.from({ length: 8 }, () => []), window)).toEqual({ available: true, busy: [] })
  })

  it('shares the object cap across calendars', () => {
    const many = (prefix: string, count: number) => source(...Array.from({ length: count }, (_, i) =>
      event(`${prefix}-${i}`, 'DTSTART:20260304T100000Z', 'DURATION:PT1H')))
    expect(projectCalendars([many('a', 1000), many('b', 1000)], window).available).toBe(true)
    expect(projectCalendars([many('a', 1000), many('b', 1001)], window)).toEqual({ available: false })
  })

  it('projects daily series over 12 months in eight calendars within the work and interval caps', () => {
    const year = { ...window, end: '2027-03-02T00:00:00Z' }
    const calendars = Array.from({ length: 8 }, (_, c) => source(
      event(`morning-${c}`, `DTSTART:20260301T0${c}0000Z`, 'DURATION:PT30M', 'RRULE:FREQ=DAILY'),
      event(`overlap-${c}`, `DTSTART:20260301T0${c}1500Z`, 'DURATION:PT30M', 'RRULE:FREQ=DAILY'),
    ))
    const result = projectCalendars(calendars, year)
    expect(result.available && result.busy.length).toBe(8 * 366)
  })
})

describe('parseBookingInterval', () => {
  const ordinary = event('booking', 'DTSTART:20260312T100000Z', 'DTEND:20260312T110000Z')
  it('returns a single concrete UTC interval with no source metadata', () => {
    expect(parseBookingInterval(calendar(ordinary), 'UTC')).toEqual({
      start: '2026-03-12T10:00:00Z', end: '2026-03-12T11:00:00Z',
    })
  })

  it('rejects fake free bookings, recurrence, zero duration, and unsupported shapes', () => {
    for (const lines of [
      ['TRANSP:TRANSPARENT', 'DURATION:PT1H'],
      ['STATUS:CANCELLED', 'DURATION:PT1H'],
      ['RRULE:FREQ=DAILY;COUNT=1', 'DURATION:PT1H'],
      ['RDATE:20260313T100000Z', 'DURATION:PT1H'],
      ['EXDATE:20260312T100000Z', 'DURATION:PT1H'],
      ['RECURRENCE-ID:20260312T100000Z', 'DURATION:PT1H'],
      [],
    ]) {
      expect(parseBookingInterval(calendar(event('booking', 'DTSTART:20260312T100000Z', ...lines)), 'UTC')).toBeNull()
    }
    expect(parseBookingInterval(calendar(ordinary, ordinary), 'UTC')).toBeNull()
    expect(parseBookingInterval(calendar(event('busy-conflict', 'DTSTART:20260312T100000Z', 'DURATION:PT1H')), 'UTC')).toBeNull()
    expect(parseBookingInterval(calendar(ordinary, 'METHOD:REQUEST'), 'UTC')).toBeNull()
  })
})
