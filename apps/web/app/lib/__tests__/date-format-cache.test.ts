import { afterEach, describe, expect, it, vi } from 'vitest'
import { formatDate, formatLocaleDate, formatLocaleTime } from '../date'

// Every option set that a caller of formatDate passes today (calendar, contacts, notes, settings, tasks),
// plus shapes the callers could grow into.
const DATE_OPTIONS: Intl.DateTimeFormatOptions[] = [
  { year: 'numeric', month: 'long', day: 'numeric' },
  { year: 'numeric', month: 'short', day: 'numeric' },
  { month: 'short', day: 'numeric' },
  { month: 'short' },
  { month: 'long' },
  { month: 'long', year: 'numeric' },
  { weekday: 'short', month: 'short', day: 'numeric' },
  { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' },
  { dateStyle: 'medium' },
  { dateStyle: 'full' },
  { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' },
  { month: 'numeric', day: 'numeric', timeZone: 'UTC' },
  // No date field: toLocaleDateString adds year, month and day, so these take the original call.
  { hour: 'numeric' },
  {},
]

const TIME_OPTIONS: Intl.DateTimeFormatOptions[] = [
  { hour: 'numeric', minute: '2-digit', hour12: true },
  { hour: 'numeric', minute: '2-digit', hour12: false },
  { hour: '2-digit', minute: '2-digit', second: '2-digit' },
  { timeStyle: 'short' },
  { weekday: 'short', hour: 'numeric' },
  {},
]

const LOCALES: (string | undefined)[] = [undefined, 'en', 'en-GB', 'de', 'fr', 'ja', 'ar', 'it', 'es', 'pt-BR']

const DATES = [
  new Date(2026, 0, 1, 0, 0, 0),
  new Date(2026, 5, 9, 12, 30),
  new Date(2026, 11, 31, 23, 59, 59, 999),
  new Date(2024, 1, 29, 8, 5),
  new Date(1999, 6, 4, 15),
  new Date(2026, 2, 8, 2, 30),
]

function constructorSpy() {
  const Original = Intl.DateTimeFormat
  const calls: unknown[][] = []
  const spy = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (this: unknown, ...args: unknown[]) {
    // The zone lookup builds a formatter with no arguments; only the list's own formatters are counted.
    if (args.length > 0) calls.push(args)
    return new (Original as unknown as new (...a: unknown[]) => Intl.DateTimeFormat)(...args)
  } as unknown as typeof Intl.DateTimeFormat)
  return { calls, spy }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('formatLocaleDate and formatLocaleTime match the Date methods they replace', () => {
  it('returns what toLocaleDateString returns for every locale, option set and date', () => {
    for (const locale of LOCALES) {
      for (const options of DATE_OPTIONS) {
        for (const date of DATES) {
          expect(formatLocaleDate(date, locale, options), `${locale} ${JSON.stringify(options)} ${date.toISOString()}`)
            .toBe(date.toLocaleDateString(locale, options))
        }
      }
    }
  })

  it('returns what toLocaleTimeString returns for every locale, option set and date', () => {
    for (const locale of LOCALES) {
      for (const options of TIME_OPTIONS) {
        for (const date of DATES) {
          expect(formatLocaleTime(date, locale, options), `${locale} ${JSON.stringify(options)} ${date.toISOString()}`)
            .toBe(date.toLocaleTimeString(locale, options))
        }
      }
    }
  })

  it('formatDate with the system format matches toLocaleDateString, with and without a locale', () => {
    for (const locale of LOCALES) {
      for (const options of DATE_OPTIONS) {
        for (const date of DATES) {
          expect(formatDate(date, 'system', options, locale)).toBe(date.toLocaleDateString(locale ?? undefined, options))
        }
      }
      for (const date of DATES) {
        expect(formatDate(date, 'system', undefined, locale))
          .toBe(date.toLocaleDateString(locale ?? undefined, { year: 'numeric', month: 'long', day: 'numeric' }))
      }
    }
  })

  it('formatDate accepts the string and number inputs it always did', () => {
    const options = { month: 'short', day: 'numeric' } as const
    const date = new Date(2026, 5, 9, 12)
    expect(formatDate('2026-06-09T12:00:00', 'system', options, 'en')).toBe(date.toLocaleDateString('en', options))
    expect(formatDate(date.getTime(), 'system', options, 'en')).toBe(date.toLocaleDateString('en', options))
  })

  it('keeps an invalid date as "Invalid Date" instead of throwing', () => {
    const invalid = new Date(Number.NaN)
    expect(formatLocaleDate(invalid, 'en', { month: 'short', day: 'numeric' })).toBe('Invalid Date')
    expect(formatLocaleTime(invalid, 'en', { hour: 'numeric' })).toBe('Invalid Date')
    expect(formatDate(invalid, 'system', { month: 'short' }, 'en')).toBe('Invalid Date')
  })

  it('keeps throwing the RangeError that an invalid locale or option always raised', () => {
    const date = new Date(2026, 5, 9)
    expect(() => formatLocaleDate(date, 'not a locale!', { month: 'short' })).toThrow(RangeError)
    expect(() => date.toLocaleDateString('not a locale!', { month: 'short' })).toThrow(RangeError)
    expect(() => formatLocaleDate(date, 'en', { month: 'bogus' as 'short' })).toThrow(RangeError)
    expect(() => formatLocaleTime(date, 'en', { hour: 'bogus' as 'numeric' })).toThrow(RangeError)
    // toLocaleTimeString rejects a dateStyle; the wrapper must not turn that into a formatted string.
    expect(() => formatLocaleTime(date, 'en', { dateStyle: 'short', hour: 'numeric' })).toThrow(TypeError)
    // toLocaleDateString rejects a timeStyle in the same way.
    expect(() => formatLocaleDate(date, 'en', { timeStyle: 'short', month: 'short' })).toThrow(TypeError)
    expect(() => date.toLocaleDateString('en', { timeStyle: 'short', month: 'short' })).toThrow(TypeError)
  })

  it('does not let a locale object or a symbol option share the key of a string locale or a plain option', () => {
    const date = new Date(2026, 5, 9)
    // Two locale objects would both key as {} if JSON built the key, and the second would get the first's text.
    const ja = new Intl.Locale('ja') as unknown as string
    const fr = new Intl.Locale('fr') as unknown as string
    expect(formatLocaleDate(date, ja, { month: 'long' })).toBe(date.toLocaleDateString(ja, { month: 'long' }))
    expect(formatLocaleDate(date, fr, { month: 'long' })).toBe(date.toLocaleDateString(fr, { month: 'long' }))
    expect(formatLocaleDate(date, fr, { month: 'long' })).not.toBe(formatLocaleDate(date, ja, { month: 'long' }))
    // Options that inherit their fields would share the key of the empty own-property set.
    const inheritedLong = Object.create({ month: 'long' }) as Intl.DateTimeFormatOptions
    const inheritedShort = Object.create({ month: 'short' }) as Intl.DateTimeFormatOptions
    expect(formatLocaleDate(date, 'en', inheritedLong)).toBe(date.toLocaleDateString('en', inheritedLong))
    expect(formatLocaleDate(date, 'en', inheritedShort)).toBe(date.toLocaleDateString('en', inheritedShort))
    formatLocaleDate(date, 'en', { month: 'short', day: 'numeric' })
    const withSymbol = { month: 'short', day: 'numeric', era: Symbol('e') } as unknown as Intl.DateTimeFormatOptions
    expect(() => formatLocaleDate(date, 'en', withSymbol)).toThrow(TypeError)
    expect(() => date.toLocaleDateString('en', withSymbol)).toThrow(TypeError)
  })

  it('treats options that are not an object as the originals do', () => {
    const date = new Date(2026, 5, 9, 12)
    // The types forbid these, but plain JavaScript callers can pass them: undefined means the defaults, null throws.
    const none = undefined as unknown as Intl.DateTimeFormatOptions
    const nothing = null as unknown as Intl.DateTimeFormatOptions
    expect(formatLocaleDate(date, 'en', none)).toBe(date.toLocaleDateString('en', none))
    expect(formatLocaleTime(date, 'en', none)).toBe(date.toLocaleTimeString('en', none))
    expect(() => formatLocaleDate(date, 'en', nothing)).toThrow(TypeError)
    expect(() => formatLocaleTime(date, 'en', nothing)).toThrow(TypeError)
  })
})

// The cache lives in the module, so each test loads its own copy and counts from zero.
async function freshDate() {
  vi.resetModules()
  return import('../date')
}

describe('formatter reuse', () => {
  it('builds one formatter for any number of calls with the same locale and options', async () => {
    const { formatDate } = await freshDate()
    const { calls } = constructorSpy()
    for (let i = 0; i < 200; i++) {
      // A new options object each call, as the list rows pass.
      formatDate(new Date(2026, 5, 1 + (i % 28)), 'system', { month: 'short', day: 'numeric' }, 'en')
    }
    expect(calls).toHaveLength(1)
  })

  it('builds one formatter for repeated time-of-day calls', async () => {
    const { formatLocaleTime } = await freshDate()
    const { calls } = constructorSpy()
    for (let i = 0; i < 200; i++) {
      formatLocaleTime(new Date(2026, 5, 9, 1 + (i % 20)), 'de', { hour: 'numeric', minute: '2-digit', hour12: false })
    }
    expect(calls).toHaveLength(1)
  })

  it('leaves a call with no locale to the Date methods, so a browser default is not frozen', async () => {
    const { formatLocaleDate, formatLocaleTime } = await freshDate()
    const { calls } = constructorSpy()
    const toLocaleDateString = vi.spyOn(Date.prototype, 'toLocaleDateString').mockReturnValue('date')
    const toLocaleTimeString = vi.spyOn(Date.prototype, 'toLocaleTimeString').mockReturnValue('time')
    expect(formatLocaleDate(new Date(2026, 5, 9), undefined, { month: 'short', day: 'numeric' })).toBe('date')
    expect(formatLocaleTime(new Date(2026, 5, 9), undefined, { hour: 'numeric' })).toBe('time')
    expect(toLocaleDateString).toHaveBeenCalledTimes(1)
    expect(toLocaleTimeString).toHaveBeenCalledTimes(1)
    expect(calls).toHaveLength(0)
  })

  it('builds a separate formatter for each locale and options set', async () => {
    const { formatDate } = await freshDate()
    const { calls } = constructorSpy()
    const date = new Date(2026, 5, 9)
    for (let i = 0; i < 3; i++) {
      formatDate(date, 'system', { month: 'short', day: 'numeric' }, 'en-GB')
      formatDate(date, 'system', { month: 'long', day: 'numeric' }, 'en-GB')
      formatDate(date, 'system', { month: 'short', day: 'numeric' }, 'fr')
    }
    expect(calls).toHaveLength(3)
  })

  it('does not build a formatter for the numeric date formats', async () => {
    const { formatDate } = await freshDate()
    const { calls } = constructorSpy()
    formatDate(new Date(2026, 5, 9), 'YYYY-MM-DD')
    formatDate(new Date(2026, 5, 9), 'DD.MM.YYYY')
    expect(calls).toHaveLength(0)
  })

  it('stays correct when more option sets are used than the cache keeps', () => {
    const zones = ['UTC', 'Europe/Berlin', 'Asia/Tokyo', 'America/Denver', 'Pacific/Auckland', 'Asia/Kolkata']
    const styles = ['numeric', '2-digit'] as const
    const months = ['short', 'long', 'narrow', 'numeric'] as const
    const date = new Date(Date.UTC(2026, 11, 31, 23, 30))
    for (let round = 0; round < 2; round++) {
      for (const timeZone of zones) {
        for (const day of styles) {
          for (const month of months) {
            for (const locale of ['en', 'de', 'ja']) {
              const options: Intl.DateTimeFormatOptions = { timeZone, day, month }
              expect(formatLocaleDate(date, locale, options)).toBe(date.toLocaleDateString(locale, options))
            }
          }
        }
      }
    }
  })

  it('keeps the cache bounded: it clears when full and rebuilds after', async () => {
    const { formatLocaleDate } = await freshDate()
    const { calls } = constructorSpy()
    const date = new Date(2026, 5, 9, 12)
    const months = ['short', 'long', 'narrow', 'numeric', '2-digit'] as const
    const years = [undefined, 'numeric', '2-digit'] as const
    const weekdays = [undefined, 'short', 'long'] as const
    const optionSet = (i: number): Intl.DateTimeFormatOptions => ({ month: months[i % 5], day: i % 2 ? 'numeric' : '2-digit', year: years[Math.floor(i / 10) % 3], weekday: weekdays[Math.floor(i / 30) % 3] })
    const keys = new Set<string>()
    for (let i = 0; i < 64; i++) {
      keys.add(JSON.stringify(optionSet(i)))
      formatLocaleDate(date, 'en', optionSet(i))
    }
    expect(keys.size).toBe(64)
    expect(calls).toHaveLength(64)
    for (let i = 0; i < 64; i++) formatLocaleDate(date, 'en', optionSet(i))
    expect(calls).toHaveLength(64)
    // The 65th set finds the cache full and clears it; the first set is then built again.
    formatLocaleDate(date, 'de', { month: 'short' })
    expect(calls).toHaveLength(65)
    formatLocaleDate(date, 'en', optionSet(0))
    expect(calls).toHaveLength(66)
  })

  describe('system time zone', () => {
    const originalTz = process.env.TZ
    afterEach(() => {
      if (originalTz === undefined) delete process.env.TZ
      else process.env.TZ = originalTz
    })

    it('builds a new formatter within a second of a change in the offsets', async () => {
      const { formatLocaleDate } = await freshDate()
      const { calls } = constructorSpy()
      const now = vi.spyOn(Date, 'now')
      now.mockReturnValue(1_000_000)
      const date = new Date(2026, 5, 9, 12)
      formatLocaleDate(date, 'en', { month: 'short', day: 'numeric' })
      formatLocaleDate(date, 'en', { month: 'short', day: 'numeric' })
      expect(calls).toHaveLength(1)

      const real = Date.prototype.getTimezoneOffset
      vi.spyOn(Date.prototype, 'getTimezoneOffset').mockImplementation(function (this: Date) {
        return real.call(this) + 60
      })
      // The zone is read once a second, so the same second still uses the old formatter.
      formatLocaleDate(date, 'en', { month: 'short', day: 'numeric' })
      expect(calls).toHaveLength(1)
      now.mockReturnValue(1_001_100)
      formatLocaleDate(date, 'en', { month: 'short', day: 'numeric' })
      formatLocaleDate(date, 'en', { month: 'short', day: 'numeric' })
      expect(calls).toHaveLength(2)
    })

    it('follows a change to a zone with the same offsets at the probe dates but other rules', async () => {
      const { formatLocaleDate, formatLocaleTime } = await freshDate()
      // Israel starts summer time on the Friday before the EU does, so on this night the zones differ.
      const instant = new Date(Date.UTC(2026, 2, 28, 21, 30))
      const dateOptions = { month: 'short', day: 'numeric' } as const
      const timeOptions = { hour: 'numeric', minute: '2-digit' } as const
      const now = vi.spyOn(Date, 'now')
      now.mockReturnValue(2_000_000)
      // The case this test is named for needs equal offsets at every probe date; a tzdata change would break that.
      const probes = [Date.UTC(1970, 0, 1), Date.UTC(2000, 0, 1), Date.UTC(2000, 6, 1), Date.UTC(2026, 0, 1), Date.UTC(2026, 6, 1)]
      const offsetsIn = (zone: string) => { process.env.TZ = zone; return probes.map((ms) => new Date(ms).getTimezoneOffset()) }
      expect(offsetsIn('Europe/Athens')).toEqual(offsetsIn('Asia/Jerusalem'))
      process.env.TZ = 'Europe/Athens'
      expect(formatLocaleDate(instant, 'en', dateOptions)).toBe(instant.toLocaleDateString('en', dateOptions))
      expect(formatLocaleTime(instant, 'en', timeOptions)).toBe(instant.toLocaleTimeString('en', timeOptions))
      const athens = formatLocaleTime(instant, 'en', timeOptions)

      process.env.TZ = 'Asia/Jerusalem'
      now.mockReturnValue(2_002_000)
      const jerusalem = instant.toLocaleTimeString('en', timeOptions)
      expect(jerusalem).not.toBe(athens)
      expect(formatLocaleDate(instant, 'en', dateOptions)).toBe(instant.toLocaleDateString('en', dateOptions))
      expect(formatLocaleTime(instant, 'en', timeOptions)).toBe(jerusalem)
    })

    it('does not store a formatter built in a new zone under the old zone key', async () => {
      const { formatLocaleTime } = await freshDate()
      const instant = new Date(Date.UTC(2026, 2, 28, 21, 30))
      const a = { hour: 'numeric', minute: '2-digit' } as const
      const b = { hour: '2-digit', minute: '2-digit' } as const
      const now = vi.spyOn(Date, 'now')
      now.mockReturnValue(3_000_000)
      process.env.TZ = 'Europe/Athens'
      formatLocaleTime(instant, 'en', a)
      // The zone changes, and a new option set is first used within the second before the zone is read again.
      process.env.TZ = 'Asia/Jerusalem'
      now.mockReturnValue(3_000_500)
      expect(formatLocaleTime(instant, 'en', b)).toBe(instant.toLocaleTimeString('en', b))
      process.env.TZ = 'Europe/Athens'
      now.mockReturnValue(3_005_000)
      expect(formatLocaleTime(instant, 'en', b)).toBe(instant.toLocaleTimeString('en', b))
      now.mockReturnValue(3_065_000)
      expect(formatLocaleTime(instant, 'en', b)).toBe(instant.toLocaleTimeString('en', b))
    })
  })
})
