import type { DateFormat, FirstDayOfWeek } from '@silentsuite/core'

function pad(n: number) {
  return String(n).padStart(2, '0')
}

/**
 * JS `Date.getDay()` index (0 = Sunday … 6 = Saturday) of the configured first
 * day of the week. Monday-start → 1, Sunday-start → 0.
 */
export function weekStartIndex(firstDay: FirstDayOfWeek): number {
  return firstDay === 'sunday' ? 0 : 1
}

/**
 * Start-of-day `Date` for the week containing `date`, honoring the first-day
 * preference. The returned date is at local midnight.
 */
export function startOfWeek(date: Date, firstDay: FirstDayOfWeek): Date {
  const startIdx = weekStartIndex(firstDay)
  const diff = (date.getDay() - startIdx + 7) % 7
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - diff)
}

/**
 * End-of-day `Date` (23:59:59.999) for the last day of the week containing
 * `date`, honoring the first-day preference.
 */
export function endOfWeek(date: Date, firstDay: FirstDayOfWeek): Date {
  const start = startOfWeek(date, firstDay)
  const end = new Date(start)
  end.setDate(start.getDate() + 6)
  end.setHours(23, 59, 59, 999)
  return end
}

const WEEKDAY_KEYS = ['su', 'mo', 'tu', 'we', 'th', 'fr', 'sa'] as const
export type WeekdayKey = (typeof WEEKDAY_KEYS)[number]

/**
 * Weekday message keys ordered starting from the configured first day; the
 * caller translates them into two-letter labels.
 * Monday-start → `['mo','tu',…,'su']`; Sunday-start → `['su','mo',…,'sa']`.
 */
export function weekdayKeys(firstDay: FirstDayOfWeek): WeekdayKey[] {
  const startIdx = weekStartIndex(firstDay)
  return Array.from({ length: 7 }, (_, i) => WEEKDAY_KEYS[(startIdx + i) % 7]!)
}

/**
 * Calendar week number for `date`, honoring the first-day preference.
 *
 * For Monday-start this is exactly ISO-8601: weeks run Monday–Sunday and the
 * week-numbering year is the year containing that week's Thursday (its 4th day),
 * so week 1 is the week containing the year's first Thursday.
 *
 * Sunday-start uses the same algorithm generalized: weeks run Sunday–Saturday
 * and a week belongs to the year containing its Wednesday (the 4th day of a
 * Sunday-start week). This keeps numbering stable and ~aligned with ISO while
 * matching the user's chosen week boundaries. It is NOT the ISO standard, which
 * is only defined for Monday-start weeks.
 */
export function getWeekNumber(date: Date, firstDay: FirstDayOfWeek): number {
  const weekStart = startOfWeek(date, firstDay)
  // The 4th day of the week (Thursday for Monday-start, Wednesday for
  // Sunday-start) determines the week-numbering year.
  const anchor = new Date(weekStart)
  anchor.setDate(anchor.getDate() + 3)
  const weekYear = anchor.getFullYear()

  // Locate the start of week 1: the first week whose anchor falls in weekYear.
  const firstWeekStart = startOfWeek(new Date(weekYear, 0, 1), firstDay)
  const firstAnchor = new Date(firstWeekStart)
  firstAnchor.setDate(firstAnchor.getDate() + 3)
  const week1Start = firstAnchor.getFullYear() === weekYear
    ? firstWeekStart
    : new Date(firstWeekStart.getFullYear(), firstWeekStart.getMonth(), firstWeekStart.getDate() + 7)

  const diffMs = weekStart.getTime() - week1Start.getTime()
  return Math.round(diffMs / (7 * 24 * 60 * 60 * 1000)) + 1
}

/**
 * Locale for dates shown in the browser's own format. When the browser language matches the
 * app language this returns undefined, so the browser's region is kept (en-GB: "Sun, 6 Dec
 * 2026"); the app locale has no region and would switch to en-US order. Otherwise the app
 * language wins so the month and weekday names match the rest of the UI.
 */
export function formatLocale(appLocale: string): string | undefined {
  if (typeof navigator === 'undefined' || !navigator.language) return appLocale
  return navigator.language.split('-')[0]!.toLowerCase() === appLocale ? undefined : appLocale
}

// ── Cached Intl formatters ──
// `Date.prototype.toLocaleDateString(locale, options)` builds a new `Intl.DateTimeFormat` on every call.
// A list that shows a date per row (5,000 notes) spent most of its render time on that. A built
// formatter formats much faster, so one is kept per locale, options set and time zone.
//
// The output must stay what `toLocaleDateString` / `toLocaleTimeString` returned, so a formatter is
// used only for option sets where both APIs pick the same fields (the checks below). Anything else,
// and any date or locale the formatter rejects, goes through the original call.

const FORMATTER_CACHE_LIMIT = 64
const formatterCache = new Map<string, Intl.DateTimeFormat>()

// A formatter fixes the time zone when it is built, but `toLocaleDateString` follows the current one.
// The zone's name and its UTC offsets at a few instants are part of every key, so a changed system
// zone builds a new formatter. They are read at most once a second, because reading them costs
// about as much as the formatting: a zone change is picked up within a second.
const ZONE_CHECK_MS = 1000
const ZONE_PROBES = [Date.UTC(1970, 0, 1), Date.UTC(2000, 0, 1), Date.UTC(2000, 6, 1), Date.UTC(2026, 0, 1), Date.UTC(2026, 6, 1)]
  .map((ms) => new Date(ms))
let zoneKey = ''
let zoneName: string | undefined
let zoneCheckedAt = Number.NEGATIVE_INFINITY

function currentZoneKey(): string {
  const now = Date.now()
  if (now - zoneCheckedAt >= ZONE_CHECK_MS || now < zoneCheckedAt) {
    zoneCheckedAt = now
    zoneName = new Intl.DateTimeFormat().resolvedOptions().timeZone
    zoneKey = `${zoneName ?? ''}|${ZONE_PROBES.map((probe) => probe.getTimezoneOffset()).join(',')}`
  }
  return zoneKey
}

// The types require an options object, but the originals also take undefined (and null throws), so any
// other value goes to the original call.
function isOptionsObject(options: unknown): options is Intl.DateTimeFormatOptions {
  return typeof options === 'object' && options !== null
}

function hasAny(options: Intl.DateTimeFormatOptions, keys: readonly (keyof Intl.DateTimeFormatOptions)[]): boolean {
  return keys.some((key) => options[key] !== undefined)
}

const DATE_FIELDS = ['weekday', 'year', 'month', 'day', 'dateStyle'] as const
const TIME_FIELDS = ['hour', 'minute', 'second', 'dayPeriod', 'fractionalSecondDigits'] as const

// The key must tell every option set apart. JSON would drop a Symbol, turn an `Intl.Locale` into `{}` and skip
// inherited properties, so a locale that is not a string, options with a prototype of their own, and values
// other than strings, numbers, booleans and undefined take the original call.
function formatterKey(locale: string, options: Intl.DateTimeFormatOptions): string | undefined {
  if (typeof locale !== 'string') return undefined
  const prototype: unknown = Object.getPrototypeOf(options)
  if (prototype !== Object.prototype && prototype !== null) return undefined
  for (const value of Object.values(options)) {
    const type = typeof value
    if (type !== 'string' && type !== 'number' && type !== 'boolean' && type !== 'undefined') return undefined
  }
  return JSON.stringify([locale, currentZoneKey(), options])
}

function cachedFormatter(locale: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat | undefined {
  const key = formatterKey(locale, options)
  if (key === undefined) return undefined
  let formatter = formatterCache.get(key)
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat(locale, options)
    } catch {
      // A locale or option the engine rejects: let the original call report it.
      return undefined
    }
    // The key's zone can be up to a second old. A formatter built in a newer zone is not stored under it:
    // it serves this call, and the next call reads the zone again.
    if (options.timeZone === undefined && formatter.resolvedOptions().timeZone !== zoneName) {
      zoneCheckedAt = Number.NEGATIVE_INFINITY
      return formatter
    }
    if (formatterCache.size >= FORMATTER_CACHE_LIMIT) formatterCache.clear()
    formatterCache.set(key, formatter)
  }
  return formatter
}

/**
 * Same result as `date.toLocaleDateString(locale, options)`, with the formatter reused. A call with
 * no locale (the browser default), an option set with no date field (where `toLocaleDateString`
 * adds year, month and day itself), options that are not an object and an invalid date take the original call.
 */
export function formatLocaleDate(date: Date, locale: string | undefined, options: Intl.DateTimeFormatOptions): string {
  if (locale === undefined || Number.isNaN(date.getTime()) || !isOptionsObject(options) || !hasAny(options, DATE_FIELDS) || options.timeStyle !== undefined) {
    return date.toLocaleDateString(locale, options)
  }
  return cachedFormatter(locale, options)?.format(date) ?? date.toLocaleDateString(locale, options)
}

/**
 * Same result as `date.toLocaleTimeString(locale, options)`, with the formatter reused. A call with
 * no locale, an option set with no time field (where `toLocaleTimeString` adds hour, minute and
 * second itself), options that are not an object and an invalid date take the original call.
 */
export function formatLocaleTime(date: Date, locale: string | undefined, options: Intl.DateTimeFormatOptions): string {
  if (locale === undefined || Number.isNaN(date.getTime()) || !isOptionsObject(options) || !hasAny(options, TIME_FIELDS) || options.dateStyle !== undefined || options.timeStyle !== undefined) {
    return date.toLocaleTimeString(locale, options)
  }
  return cachedFormatter(locale, options)?.format(date) ?? date.toLocaleTimeString(locale, options)
}

export function formatDate(input: Date | string | number, format: DateFormat = 'system', options?: Intl.DateTimeFormatOptions, locale?: string) {
  const date = typeof input === 'string' || typeof input === 'number' ? new Date(input) : input
  const y = date.getFullYear()
  const m = pad(date.getMonth() + 1)
  const d = pad(date.getDate())

  switch (format) {
    case 'YYYY-MM-DD':
      return `${y}-${m}-${d}`
    case 'YYYY/MM/DD':
      return `${y}/${m}/${d}`
    case 'DD/MM/YYYY':
      return `${d}/${m}/${y}`
    case 'MM/DD/YYYY':
      return `${m}/${d}/${y}`
    case 'DD.MM.YYYY':
      return `${d}.${m}.${y}`
    case 'system':
    default:
      return formatLocaleDate(date, locale ?? undefined, options ?? { year: 'numeric', month: 'long', day: 'numeric' })
  }
}

export default formatDate

// ── Typed date fields ──
// Text date fields (event and task editors) show and accept the date-format preference.
// 'system' falls back to ISO so a typed value is never ambiguous.

function effectiveDateFormat(dateFormat: DateFormat): Exclude<DateFormat, 'system'> {
  return dateFormat === 'system' ? 'YYYY-MM-DD' : dateFormat
}

export function dateFormatExample(dateFormat: DateFormat): string {
  return formatEventDateInput('2026-06-09', dateFormat)
}

export function formatEventDateInput(isoDate: string, dateFormat: DateFormat): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate)
  if (!match) return isoDate
  const [, y, m, d] = match

  switch (effectiveDateFormat(dateFormat)) {
    case 'DD/MM/YYYY':
      return `${d}/${m}/${y}`
    case 'MM/DD/YYYY':
      return `${m}/${d}/${y}`
    case 'DD.MM.YYYY':
      return `${d}.${m}.${y}`
    case 'YYYY/MM/DD':
      return `${y}/${m}/${d}`
    case 'YYYY-MM-DD':
      return `${y}-${m}-${d}`
  }
}

function isValidIsoDate(y: number, m: number, d: number): boolean {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false
  if (y < 1 || m < 1 || m > 12 || d < 1 || d > 31) return false
  const date = new Date(y, m - 1, d)
  return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d
}

export function parseEventDateInput(input: string, dateFormat: DateFormat): string | null {
  const value = input.trim()
  if (!value) return null

  const format = effectiveDateFormat(dateFormat)
  const separator = format.includes('.') ? '\\.' : format.includes('/') ? '/' : '-'
  const match = new RegExp(`^(\\d{1,4})${separator}(\\d{1,2})${separator}(\\d{1,4})$`).exec(value)
  if (!match) return null

  const a = Number(match[1])
  const b = Number(match[2])
  const c = Number(match[3])
  let y: number
  let m: number
  let d: number

  switch (format) {
    case 'DD/MM/YYYY':
    case 'DD.MM.YYYY':
      d = a; m = b; y = c
      break
    case 'MM/DD/YYYY':
      m = a; d = b; y = c
      break
    case 'YYYY/MM/DD':
    case 'YYYY-MM-DD':
      y = a; m = b; d = c
      break
  }

  if (y < 1000 || !isValidIsoDate(y, m, d)) return null
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}
