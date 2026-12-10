import { parseICalDurationSeconds } from '../../../../../packages/core/src/utils/ical-duration'
import {
  calendarBytes, checkParams, properties, readCalendar, requireValid, single, textValue,
  type Component, type Property,
} from './projection-ical'
import { civilProperty, civilValue, DAY, OFFSET_MARGIN, ruleStarts, WorkBudget, type Civil } from './projection-recurrence'
import { CalendarZones, type Zone } from './projection-zones'

type Interval = { start: string; end: string }
type BusyInterval = Interval & { id: string }
type NumericInterval = { start: number; end: number }
type Options = { start: string; end: string; zone: string; previous: readonly BusyInterval[] }
type Projection = { available: true; busy: BusyInterval[] } | { available: false }

const MAX_OBJECTS = 2_000
const MAX_BYTES = 2 * 1024 * 1024
const MAX_INTERVALS = 5_000
// Raw intervals before merging, shared by up to MAX_SOURCES calendars over a 12-month window.
const MAX_RAW_INTERVALS = 50_000
const MAX_SOURCES = 8
const MAX_WINDOW = 366 * DAY
const v4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

type Moment = Civil & { at: number; zone: Zone }
type Length = { days: number; elapsed: number }
type Event = {
  component: Component
  embedded: ReadonlyMap<string, Zone>
  rid?: Property
  rule?: Property
  free: boolean
  cancelled: boolean
}

function moment(date: Civil, zones: CalendarZones, embedded: ReadonlyMap<string, Zone>): Moment {
  const zone = zones.forDate(date, embedded)
  return { ...date, zone, at: zone.resolve(date.wall) }
}

function sameFrame(a: Moment, b: Moment): boolean {
  return a.form === b.form && a.zone === b.zone
}

function eventParts(calendar: Component, zones: CalendarZones): { uid: string; events: Event[] } {
  const embedded = zones.forCalendar(calendar)
  const components = calendar.name === 'VEVENT' ? [calendar] : calendar.children.filter(c => c.name === 'VEVENT')
  requireValid(components.length > 0)

  function keyword(component: Component, name: string, values: readonly string[]): string | undefined {
    const property = single(component, name)
    if (!property) return undefined
    checkParams(property)
    const value = property.value.toUpperCase()
    requireValid(values.includes(value))
    return value
  }

  let uid: string | undefined
  const events = components.map(component => {
    const id = single(component, 'UID')
    requireValid(id && !single(component, 'METHOD') && !single(component, 'EXRULE'))
    const value = textValue(id)
    requireValid(uid === undefined || uid === value)
    uid = value

    const status = keyword(component, 'STATUS', ['CONFIRMED', 'TENTATIVE', 'CANCELLED'])
    const transp = keyword(component, 'TRANSP', ['OPAQUE', 'TRANSPARENT'])
    const rid = single(component, 'RECURRENCE-ID')
    const rule = single(component, 'RRULE')
    requireValid(!rid || (!rule && !properties(component, 'RDATE').length && !properties(component, 'EXDATE').length))
    return { component, embedded, rid, rule, free: transp === 'TRANSPARENT', cancelled: status === 'CANCELLED' }
  })
  return { uid: uid!, events }
}

function duration(value: string, dateOnly: boolean): Length {
  const seconds = parseICalDurationSeconds(value)
  requireValid(seconds !== null && seconds > 0 && seconds <= 400 * 366 * 86_400)
  const [, weeks, days] = /^\+?P(?:(\d+)W|(\d+)D)?/i.exec(value)!
  requireValid(!dateOnly || !/T/i.test(value))
  const nominal = Number(weeks ?? 0) * 7 + Number(days ?? 0)
  return { days: nominal, elapsed: (seconds - nominal * 86_400) * 1000 }
}

function endAt(start: Moment, length: Length): number {
  const end = (length.days ? start.zone.resolve(start.wall + length.days * DAY) : start.at) + length.elapsed
  requireValid(Number.isFinite(end) && end >= start.at)
  return end
}

function exactLength(start: Moment, end: Moment): Length {
  requireValid((end.form === 'date') === (start.form === 'date') && end.at >= start.at)
  if (start.form === 'date') {
    requireValid(end.wall > start.wall)
    return { days: (end.wall - start.wall) / DAY, elapsed: 0 }
  }
  requireValid(end.at > start.at && (start.form === 'floating') === (end.form === 'floating'))
  return { days: 0, elapsed: end.at - start.at }
}

function timing(event: Event, zones: CalendarZones): { start: Moment; length: Length } | null {
  const { component, embedded } = event
  const startProp = single(component, 'DTSTART')
  const endProp = single(component, 'DTEND')
  const durationProp = single(component, 'DURATION')
  requireValid(!(endProp && durationProp))
  if (!startProp) {
    requireValid(event.cancelled && !endProp && !durationProp && !!event.rid)
    return null
  }
  const start = moment(civilProperty(startProp), zones, embedded)
  let length = { days: start.form === 'date' ? 1 : 0, elapsed: 0 }
  if (endProp) {
    length = exactLength(start, moment(civilProperty(endProp), zones, embedded))
  } else if (durationProp) {
    checkParams(durationProp, 'VALUE')
    requireValid(!durationProp.params.has('VALUE') || durationProp.params.get('VALUE')!.toUpperCase() === 'DURATION')
    length = duration(durationProp.value, start.form === 'date')
  }
  endAt(start, length)
  return { start, length }
}

function withWall(start: Moment, wall: number): Moment {
  return { ...start, wall, at: start.zone.resolve(wall) }
}

function dateValues(property: Property, zones: CalendarZones, embedded: ReadonlyMap<string, Zone>, allowPeriods: boolean) {
  checkParams(property, 'VALUE', 'TZID')
  const tzid = property.params.get('TZID')
  const type = property.params.get('VALUE')
  const isPeriod = type?.toUpperCase() === 'PERIOD'
  requireValid(!isPeriod || allowPeriods)
  return property.value.split(',').map(value => {
    if (!isPeriod) return { start: moment(civilValue(value, type, tzid), zones, embedded) }
    const parts = value.split('/')
    requireValid(parts.length === 2)
    const start = moment(civilValue(parts[0]!, 'DATE-TIME', tzid), zones, embedded)
    const end = parts[1]!
    const length = /^\+?P/i.test(end)
      ? duration(end, false)
      : exactLength(start, moment(civilValue(end, 'DATE-TIME', tzid), zones, embedded))
    requireValid(endAt(start, length) > start.at)
    return { start, length }
  })
}

function sameRecurrenceType(start: Moment, reference: Moment) {
  requireValid((start.form === 'date') === (reference.form === 'date'))
  requireValid((start.form === 'floating') === (reference.form === 'floating'))
}

/** Use the civil ID for same-frame exceptions, including two wall times in a date-line gap
 * that resolve to the same instant. UTC/TZID alternatives match by instant. */
function recurrenceKey(reference: Moment, start: Moment): string {
  return sameFrame(reference, start) ? `wall:${reference.wall}` : `instant:${reference.at}`
}

function seriesIntervals(
  events: Event[], zones: CalendarZones, budget: WorkBudget, window: NumericInterval,
  add: (start: Moment, length: Length) => void,
) {
  const masters = events.filter(event => !event.rid)
  requireValid(masters.length <= 1)
  const master = masters[0]
  if (!master) {
    // The native importer can retain detached VEVENTs as individual items.
    const orphanIds = new Set<string>()
    for (const event of events) {
      const rid = event.rid!
      const date = moment(civilProperty(rid, 'RANGE'), zones, event.embedded)
      const key = `${date.form === 'date'}:${date.at}`
      requireValid(!rid.params.has('RANGE') && !orphanIds.has(key))
      orphanIds.add(key)
      const times = timing(event, zones)
      if (times && !event.cancelled && !event.free) add(times.start, times.length)
    }
    return
  }

  const seed = timing(master, zones)!
  const rdates = properties(master.component, 'RDATE').flatMap(p => dateValues(p, zones, master.embedded, true))
  const exdates = properties(master.component, 'EXDATE').flatMap(p => dateValues(p, zones, master.embedded, false))
  budget.spend(rdates.length + exdates.length)
  for (const { start } of [...rdates, ...exdates]) sameRecurrenceType(start, seed.start)

  const excluded = new Set(exdates.map(date => recurrenceKey(date.start, seed.start)))
  const overrides = new Map<string, {
    original: Moment
    changed: ReturnType<typeof timing>
    free: boolean
    range: boolean
    inheritLength: boolean
    matched: boolean
  }>()
  let latestWall = window.end + OFFSET_MARGIN
  for (const event of events) {
    if (!event.rid) continue
    const rid = event.rid
    let original = moment(civilProperty(rid, 'RANGE'), zones, event.embedded)
    sameRecurrenceType(original, seed.start)
    const range = rid.params.get('RANGE')?.toUpperCase()
    if (range && !sameFrame(original, seed.start)) {
      const wall = seed.start.zone.wallAt(original.at)
      requireValid(seed.start.zone.resolve(wall) === original.at)
      original = { ...seed.start, wall, at: original.at }
    }
    const key = recurrenceKey(original, seed.start)
    requireValid((!range || range === 'THISANDFUTURE') && !overrides.has(key))
    const changed = timing(event, zones)
    const inheritLength = !!changed && !single(event.component, 'DTEND') && !single(event.component, 'DURATION') &&
      !(changed.start.form === 'date' && seed.start.form !== 'date')
    if (range) {
      requireValid(key.startsWith('wall:') && (!changed || sameFrame(changed.start, seed.start)))
      if (changed) latestWall = Math.max(latestWall, window.end + OFFSET_MARGIN + original.wall - changed.start.wall)
    }
    latestWall = Math.max(latestWall, original.wall + OFFSET_MARGIN)
    overrides.set(key, { original, changed, free: event.free || event.cancelled, range: !!range, inheritLength, matched: false })
  }

  // Group by original wall time within the recurrence frame. An explicit RDATE
  // period can supply the length for a seed or RRULE occurrence.
  type Occurrence = { start: Moment; length?: Length }
  const occurrences = new Map<string, Occurrence>()
  function remember(key: string, entry: Occurrence) {
    const prior = occurrences.get(key)
    requireValid(!prior || prior.start.at === entry.start.at)
    if (prior?.length && entry.length) {
      requireValid(prior.length.days === entry.length.days && prior.length.elapsed === entry.length.elapsed)
    }
    if (!prior || entry.length) occurrences.set(key, entry)
  }

  const rule = master.rule
  const firstKey = recurrenceKey(seed.start, seed.start)
  remember(firstKey, { start: seed.start })
  for (const entry of rdates) remember(recurrenceKey(entry.start, seed.start), entry)
  if (rule) {
    const earliestCarry = seed.length.days * DAY + seed.length.elapsed
    const longestInherited = Math.max(earliestCarry, ...rdates.map(({ length }) =>
      length ? length.days * DAY + length.elapsed + OFFSET_MARGIN : 0))
    let earliestWall = window.start - earliestCarry - OFFSET_MARGIN
    for (const { original, changed, range, inheritLength } of overrides.values()) {
      if (range && changed) {
        const length = inheritLength ? longestInherited : changed.length.days * DAY + changed.length.elapsed
        const shift = changed.start.wall - original.wall
        earliestWall = Math.min(earliestWall, window.start - length - shift - OFFSET_MARGIN)
      }
      earliestWall = Math.min(earliestWall, original.wall - OFFSET_MARGIN)
    }
    for (const wall of ruleStarts(rule, seed.start, latestWall, budget, at => seed.start.zone.resolve(at))) {
      if (wall < earliestWall) continue
      const start = withWall(seed.start, wall)
      remember(recurrenceKey(start, seed.start), { start })
    }
  }

  // Use the series clock for additions in another time form. A concrete
  // period keeps the elapsed length computed from its original endpoints.
  const byInstant = new Map<number, string[]>()
  for (const [key, { start }] of occurrences) {
    if (key.startsWith('instant:')) continue
    const keys = byInstant.get(start.at)
    if (keys) keys.push(key)
    else byInstant.set(start.at, [key])
  }
  for (const [key, entry] of occurrences) {
    if (!key.startsWith('instant:')) continue
    const alternatives = byInstant.get(entry.start.at)
    requireValid(!alternatives || alternatives.length === 1)
    const existing = alternatives?.[0]
    const normalized = existing ? occurrences.get(existing)!.start
      : { ...seed.start, wall: seed.start.zone.wallAt(entry.start.at), at: entry.start.at }
    const canonical = existing ?? (normalized.zone.resolve(normalized.wall) === normalized.at
      ? recurrenceKey(normalized, seed.start) : key)
    const length = entry.length && { days: 0, elapsed: endAt(entry.start, entry.length) - entry.start.at }
    if (canonical === key) {
      occurrences.set(key, { start: normalized, length })
    } else {
      occurrences.delete(key)
      remember(canonical, { start: normalized, length })
      byInstant.set(entry.start.at, [canonical])
    }
  }

  const hasRange = [...overrides.values()].some(override => override.range)
  let active: { original: Moment; start: Moment; length: Length } | null | undefined
  for (const [key, { start, length }] of [...occurrences].sort((a, b) => a[1].start.wall - b[1].start.wall)) {
    requireValid(!hasRange || key.startsWith('wall:'))
    const instantKey = `instant:${start.at}`
    const alternative = overrides.get(instantKey)
    requireValid(!alternative || (byInstant.get(start.at)?.length ?? 0) <= 1)
    requireValid(!alternative || key === instantKey || !overrides.has(key))
    const exact = overrides.get(key) ?? alternative
    if (exact) {
      requireValid(!exact.matched && exact.original.at === start.at)
      exact.matched = true
    }
    const instantExcluded = excluded.has(instantKey)
    requireValid(!instantExcluded || (byInstant.get(start.at)?.length ?? 0) <= 1)
    if (exact) {
      const change = !exact.free && exact.changed ? {
        original: exact.original,
        start: exact.changed.start,
        length: exact.inheritLength ? length ?? seed.length : exact.changed.length,
      } : null
      if (exact.range) active = change
      if (change) add(change.start, change.length)
    } else if (!excluded.has(key) && !instantExcluded) {
      if (active) {
        const wall = start.wall + active.start.wall - active.original.wall
        add(withWall(active.start, wall), active.length)
      } else if (active === undefined && !master.free && !master.cancelled) {
        add(start, length ?? seed.length)
      }
    }
  }
  requireValid([...overrides.values()].every(override => override.matched))
}

function isoSecond(instant: number): string {
  const iso = new Date(instant).toISOString()
  requireValid(/^\d{4}-/.test(iso) && iso.endsWith('.000Z'))
  return iso.replace('.000Z', 'Z')
}

function utcSecond(value: string): number {
  requireValid(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.000)?Z$/.test(value))
  const instant = Date.parse(value)
  requireValid(isoSecond(instant) === value.replace('.000Z', 'Z'))
  return instant
}

function idKey(start: number, end: number): string {
  return `${start}:${end}`
}

function intervalIds(previous: Options['previous'], intervals: NumericInterval[]): BusyInterval[] {
  const existing = new Map<string, string>()
  const used = new Set<string>()
  requireValid(Array.isArray(previous) && previous.length <= MAX_INTERVALS)
  for (const row of previous) {
    const start = utcSecond(row.start)
    const end = utcSecond(row.end)
    const key = idKey(start, end)
    requireValid(start < end && typeof row.id === 'string' && v4.test(row.id) && !used.has(row.id) && !existing.has(key))
    used.add(row.id)
    existing.set(key, row.id)
  }
  return intervals.map(({ start, end }) => {
    let id = existing.get(idKey(start, end))
    if (!id) {
      id = crypto.randomUUID()
      requireValid(v4.test(id) && !used.has(id))
      used.add(id)
    }
    return { id, start: isoSecond(start), end: isoSecond(end) }
  })
}

/** `sources` holds one item list per calendar. Series are grouped by calendar and iCal UID,
 * so the same event copied into two calendars stays two series. All caps are shared. */
export function projectBusy(sources: readonly (readonly { uid: string; ics: string }[])[], options: Options): Projection {
  try {
    const start = utcSecond(options.start)
    const end = utcSecond(options.end)
    requireValid(end > start && end - start <= MAX_WINDOW)
    requireValid(Array.isArray(sources) && sources.length > 0 && sources.length <= MAX_SOURCES)
    const budget = new WorkBudget()
    const zones = new CalendarZones(options.zone, budget, end)
    const groups = new Map<string, Event[]>()
    let bytes = 0
    let objects = 0
    let eventsCount = 0
    sources.forEach((source, calendarIndex) => {
      requireValid(Array.isArray(source))
      objects += source.length
      requireValid(objects <= MAX_OBJECTS)
      const nativeUids = new Set<string>()
      for (const item of source) {
        requireValid(typeof item.uid === 'string' && item.uid.length > 0 && item.uid.length <= 1024 && !nativeUids.has(item.uid))
        nativeUids.add(item.uid)
        bytes += calendarBytes(item.ics)
        requireValid(bytes <= MAX_BYTES)
        const calendar = readCalendar(item.ics, true)
        const { uid, events } = eventParts(calendar, zones)
        eventsCount += events.length
        requireValid(eventsCount <= MAX_OBJECTS)
        const key = `${calendarIndex}\0${uid}`
        const group = groups.get(key)
        if (group) group.push(...events)
        else groups.set(key, events)
      }
    })

    const intervals: NumericInterval[] = []
    function add(time: Moment, length: Length) {
      const a = Math.max(start, time.at)
      const b = Math.min(end, endAt(time, length))
      if (a < b) {
        requireValid(intervals.length < MAX_RAW_INTERVALS)
        intervals.push({ start: a, end: b })
      }
    }

    for (const series of groups.values()) seriesIntervals(series, zones, budget, { start, end }, add)
    intervals.sort((a, b) => a.start - b.start || a.end - b.end)
    const merged: NumericInterval[] = []
    for (const interval of intervals) {
      const last = merged.at(-1)
      if (last && interval.start <= last.end) last.end = Math.max(last.end, interval.end)
      else merged.push(interval)
    }
    requireValid(merged.length <= MAX_INTERVALS)
    return { available: true, busy: intervalIds(options.previous, merged) }
  } catch {
    return { available: false }
  }
}

export function parseBookingInterval(ics: string, zone: string): Interval | null {
  try {
    calendarBytes(ics)
    const zones = new CalendarZones(zone, new WorkBudget(), -Infinity)
    const { uid, events } = eventParts(readCalendar(ics, false), zones)
    requireValid(events.length === 1 && !/^busy-/i.test(uid))
    const event = events[0]!
    requireValid(!event.rid && !event.rule && !event.cancelled && !event.free &&
      !properties(event.component, 'RDATE').length && !properties(event.component, 'EXDATE').length)
    const times = timing(event, zones)!
    const end = endAt(times.start, times.length)
    requireValid(end > times.start.at)
    return { start: isoSecond(times.start.at), end: isoSecond(end) }
  } catch {
    return null
  }
}
