import { expandRecurrence } from '../../../../../packages/core/src/utils/recurrence'
import { checkParams, requireValid, type Property } from './projection-ical'

export const DAY = 86_400_000
export const OFFSET_MARGIN = 2 * DAY

export type DateForm = 'date' | 'utc' | 'floating' | 'zoned'

export type Civil = { wall: number; form: DateForm; tzid?: string }

export function civilValue(value: string, type?: string, tzid?: string): Civil {
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/i.exec(value)
  requireValid(match)
  const [, y, m, d, h, min, s, z] = match
  const year = Number(y)
  const month = Number(m)
  const day = Number(d)
  const dateOnly = h === undefined
  requireValid(year >= 100 && (dateOnly ? !tzid : !z || !tzid))
  requireValid(type === undefined || type.toUpperCase() === (dateOnly ? 'DATE' : 'DATE-TIME'))
  const hour = Number(h ?? 0)
  const minute = Number(min ?? 0)
  const second = Number(s ?? 0)
  requireValid(hour <= 23 && minute <= 59 && second <= 59)
  const wall = Date.UTC(year, month - 1, day, hour, minute, second)
  const check = new Date(wall)
  requireValid(check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day)
  const form = dateOnly ? 'date' : z ? 'utc' : tzid ? 'zoned' : 'floating'
  return { wall, form, tzid }
}

export function civilProperty(prop: Property, ...extra: string[]): Civil {
  checkParams(prop, 'VALUE', 'TZID', ...extra)
  return civilValue(prop.value, prop.params.get('VALUE'), prop.params.get('TZID'))
}

export class WorkBudget {
  private remaining = 400_000

  spend(units: number) {
    this.remaining -= units
    requireValid(Number.isSafeInteger(units) && units >= 0 && this.remaining >= 0)
  }
}

const weekdays = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']
const frequencies = ['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']

function integer(value: string, min: number, max: number): number {
  const number = Number(value)
  requireValid(/^[+-]?\d+$/.test(value) && Number.isSafeInteger(number) && number >= min && number <= max)
  return number
}

function numbers(value: string | undefined, min: number, max: number): number[] {
  return value?.split(',').map(part => {
    const number = integer(part, min, max)
    requireValid(number !== 0)
    return number
  }) ?? []
}

function periodCount(start: number, upper: number, frequency: string, interval: number): number {
  const seed = new Date(start)
  const last = new Date(upper + OFFSET_MARGIN)
  const years = last.getUTCFullYear() - seed.getUTCFullYear()
  if (frequency === 'YEARLY') return Math.floor(years / interval) + 1
  if (frequency === 'MONTHLY') return Math.floor((years * 12 + last.getUTCMonth() - seed.getUTCMonth()) / interval) + 1
  const width = frequency === 'WEEKLY' ? 7 : 1
  return Math.floor((last.getTime() - start + width * DAY) / (width * DAY * interval)) + 1
}

function expand(rule: Map<string, string>, seed: number, start: number, end: number): Date[] {
  const raw = [...rule].map(([key, value]) => `${key}=${value}`).join(';')
  return expandRecurrence(raw, new Date(seed), { start: new Date(start), end: new Date(end) },
    undefined, { timeZone: 'UTC' })
}

// The shared engine force-includes its anchor. Probe from the previous period
// to check that the source DTSTART really is in the rule's first set.
function checkAnchor(rule: Map<string, string>, seed: number, frequency: string, interval: number) {
  const probe = new Map(rule)
  probe.delete('COUNT')
  probe.delete('UNTIL')
  const day = new Date(seed)
  let prior = seed - (frequency === 'WEEKLY' ? 7 : 1) * interval * DAY
  if (frequency === 'MONTHLY' || frequency === 'YEARLY') {
    if (!probe.has('BYDAY') && !probe.has('BYMONTHDAY')) {
      probe.set('BYMONTHDAY', String(day.getUTCDate()))
      if (frequency === 'YEARLY' && !probe.has('BYMONTH')) probe.set('BYMONTH', String(day.getUTCMonth() + 1))
    }
    if (frequency === 'MONTHLY') day.setUTCMonth(day.getUTCMonth() - interval, 1)
    else day.setUTCFullYear(day.getUTCFullYear() - interval, 0, 1)
    prior = day.getTime()
  }
  requireValid(expand(probe, prior, seed, seed).length === 1)
}

/**
 * Use the shared engine for calendar-period arithmetic in UTC wall-clock space.
 * Admission proves its private iteration limit cannot truncate the requested prefix.
 * UNTIL compares in the source form, including UTC cutoffs for TZID series.
 */
export function ruleStarts(
  property: Property, seed: Civil, upper: number, budget: WorkBudget,
  toInstant: (wall: number) => number, observance = false,
): number[] {
  checkParams(property)
  const rule = new Map<string, string>()
  for (const part of property.value.toUpperCase().split(';')) {
    const match = /^([A-Z]+)=([^=]+)$/.exec(part)
    requireValid(match && !rule.has(match[1]!))
    rule.set(match[1]!, match[2]!)
  }
  const freq = rule.get('FREQ') ?? ''
  requireValid(frequencies.includes(freq) && (!observance || freq === 'YEARLY'))
  const interval = integer(rule.get('INTERVAL') ?? '1', 1, 1000)
  if (rule.has('COUNT')) integer(rule.get('COUNT')!, 1, 2_147_483_647)
  const untilValue = rule.get('UNTIL')
  requireValid(!untilValue || !rule.has('COUNT'))
  requireValid(!rule.has('WKST') || weekdays.includes(rule.get('WKST')!))
  const months = numbers(rule.get('BYMONTH'), 1, 12)
  const monthDays = numbers(rule.get('BYMONTHDAY'), -31, 31)
  const positions = numbers(rule.get('BYSETPOS'), -366, 366)
  requireValid(freq !== 'WEEKLY' || !monthDays.length)
  const byDay = rule.get('BYDAY')?.split(',') ?? []
  requireValid(byDay.length <= 31)
  for (const part of byDay) {
    const match = /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(part)
    requireValid(match)
    if (match[1]) {
      requireValid(freq === 'MONTHLY' || freq === 'YEARLY')
      const limit = freq === 'YEARLY' && !months.length ? 53 : 5
      requireValid(integer(match[1], -limit, limit) !== 0)
    }
  }
  requireValid(!positions.length || months.length || monthDays.length || byDay.length)
  requireValid(positions.length <= 31 && monthDays.length <= 62 && months.length <= 12)
  requireValid([...rule.keys()].every(part =>
    ['FREQ', 'INTERVAL', 'COUNT', 'UNTIL', 'WKST', 'BYMONTH', 'BYMONTHDAY', 'BYDAY', 'BYSETPOS'].includes(part)))

  let until: Civil | undefined
  if (untilValue) {
    until = civilValue(untilValue)
    const form = observance || seed.form === 'zoned' ? 'utc' : seed.form
    requireValid(until.form === form)
    const absolute = form === 'utc'
    requireValid((absolute ? toInstant(seed.wall) : seed.wall) <= until.wall)
    upper = Math.min(upper, until.wall + (absolute ? OFFSET_MARGIN : 0))
    rule.delete('UNTIL')
  }
  const periods = upper < seed.wall ? 0 : periodCount(seed.wall, upper, freq, interval)
  requireValid(periods < 10_000)
  const candidates = freq === 'YEARLY' ? (byDay.length || monthDays.length ? 366 : months.length || 1)
    : freq === 'MONTHLY' ? (byDay.length || monthDays.length ? 31 : 1)
      : freq === 'WEEKLY' ? 7 : 1
  budget.spend((periods + 2) * candidates * Math.max(1, byDay.length, monthDays.length, positions.length))
  checkAnchor(rule, seed.wall, freq, interval)
  if (upper < seed.wall) return []
  const dates = expand(rule, seed.wall, seed.wall, upper)
  return dates.map(date => date.getTime()).filter(wall =>
    !until || (until.form === 'utc' ? wall < until.wall - OFFSET_MARGIN || toInstant(wall) <= until.wall : wall <= until.wall))
}
