import { Temporal } from 'temporal-polyfill'
import { resolveTimeZone } from '../../../../../packages/core/src/utils/zoned-time'
import { checkParams, properties, requireValid, single, textValue, type Component } from './projection-ical'
import { civilProperty, civilValue, DAY, OFFSET_MARGIN, ruleStarts, type Civil, type WorkBudget } from './projection-recurrence'

export type Zone = { resolve(wall: number): number; wallAt(instant: number): number }

const utc: Zone = { resolve: wall => wall, wallAt: instant => instant }
const namedZone = /^[a-z][a-z0-9._+-]*(?:\/[a-z0-9._+-]+)*$/i

export class CalendarZones {
  private readonly named = new Map<string, Zone>()
  private readonly embedded = new Map<string, Zone>()
  readonly owner: Zone

  constructor(zone: string, private readonly budget: WorkBudget, private readonly horizon: number) {
    requireValid(typeof zone === 'string' && zone.length <= 128 && namedZone.test(zone))
    const canonical = new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone
    this.owner = this.iana(canonical)
  }

  private iana(name: string): Zone {
    if (name === 'UTC') return utc
    return {
      // Compatible selects the first occurrence in a fold and applies the
      // previous offset in a gap (RFC 5545 §3.3.5).
      resolve: wall => Temporal.PlainDateTime.from(new Date(wall).toISOString().slice(0, -1))
        .toZonedDateTime(name, { disambiguation: 'compatible' }).epochMilliseconds,
      wallAt: instant => instant + Temporal.Instant.fromEpochMilliseconds(instant)
        .toZonedDateTimeISO(name).offsetNanoseconds / 1_000_000,
    }
  }

  forDate(date: Civil, embedded: ReadonlyMap<string, Zone>): Zone {
    if (date.form === 'utc') return utc
    if (!date.tzid) return this.owner
    const local = embedded.get(date.tzid)
    if (local) return local
    const existing = this.named.get(date.tzid)
    if (existing) return existing
    requireValid(this.named.size < 64 && date.tzid.length <= 128)
    const resolved = resolveTimeZone(date.tzid)
    requireValid(resolved && namedZone.test(resolved))
    const canonical = new Intl.DateTimeFormat('en', { timeZone: resolved }).resolvedOptions().timeZone
    const zone = this.named.get(canonical) ?? this.iana(canonical)
    this.named.set(canonical, zone)
    this.named.set(date.tzid, zone)
    return zone
  }

  forCalendar(calendar: Component): ReadonlyMap<string, Zone> {
    const embedded = new Map<string, Zone>()
    for (const component of calendar.children) {
      if (component.name !== 'VTIMEZONE') continue
      this.budget.spend(100)
      const id = single(component, 'TZID')
      requireValid(id && id.params.size === 0)
      const tzid = textValue(id)
      requireValid(tzid.length <= 128 && !embedded.has(tzid) && embedded.size < 32)
      const signature = JSON.stringify(component.children.map(child => [...child.properties].map(([name, values]) =>
        [name, values.map(value => [value.value, [...value.params]])])))
      let zone = this.embedded.get(signature)
      if (!zone) {
        requireValid(this.embedded.size < 64)
        zone = embeddedZone(component, this.budget, this.horizon)
        this.embedded.set(signature, zone)
      }
      embedded.set(tzid, zone)
    }
    return embedded
  }
}

function offset(component: Component, name: string): number {
  const prop = single(component, name)
  requireValid(prop && prop.params.size === 0)
  const match = /^([+-])(\d{2})(\d{2})(\d{2})?$/.exec(prop.value)
  requireValid(match)
  const [, sign, h, m, s] = match
  const hour = Number(h)
  const minute = Number(m)
  const second = Number(s ?? 0)
  requireValid(hour <= 23 && minute <= 59 && second <= 59)
  const seconds = hour * 3600 + minute * 60 + second
  requireValid(seconds !== 0 || sign === '+')
  return seconds * (sign === '+' ? 1000 : -1000)
}

type Transition = { at: number; from: number; to: number }

function embeddedZone(component: Component, budget: WorkBudget, horizon: number): Zone {
  requireValid(component.children.length > 0 && component.children.length <= 32)
  const observances = component.children.map(observance => {
    const start = single(observance, 'DTSTART')
    requireValid(start && !single(observance, 'EXRULE') && !single(observance, 'EXDATE'))
    const seed = civilProperty(start)
    requireValid(seed.form === 'floating')
    const from = offset(observance, 'TZOFFSETFROM')
    const to = offset(observance, 'TZOFFSETTO')
    const rule = single(observance, 'RRULE')
    const onsets = new Set([seed.wall])
    for (const property of properties(observance, 'RDATE')) {
      checkParams(property, 'VALUE')
      for (const value of property.value.split(',')) {
        const date = civilValue(value, property.params.get('VALUE'))
        requireValid(date.form === 'floating')
        onsets.add(date.wall)
      }
    }
    budget.spend(onsets.size)
    return { seed, from, to, rule, onsets }
  })
  const firstOnset = Math.min(...observances.map(({ onsets, from }) =>
    Math.min(...onsets) - from))
  const firstRules = observances.filter(({ onsets, from }) => onsets.has(firstOnset + from))
  const first = firstRules[0]!
  requireValid(firstRules.every(rule => rule.from === first.from && rule.to === first.to))

  let through = -Infinity
  let changes: Transition[] = []
  function cover(wall: number) {
    if (wall <= through) return
    through = Date.UTC(new Date(Math.max(horizon, wall)).getUTCFullYear() + 2, 0, 1)
    const transitions = new Map<number, Transition>()
    for (const { seed, from, to, rule, onsets } of observances) {
      const recurring = rule ? ruleStarts(rule, seed, through + OFFSET_MARGIN, budget, at => at - from, true) : []
      for (const onset of new Set([...onsets, ...recurring])) {
        if (onset > through + OFFSET_MARGIN) continue
        const at = onset - from
        const existing = transitions.get(at)
        requireValid(!existing || (existing.from === from && existing.to === to))
        transitions.set(at, { at, from, to })
      }
    }
    changes = [...transitions.values()].sort((a, b) => a.at - b.at)
    requireValid(changes.length <= 4096)
    for (let i = 1; i < changes.length; i++) {
      const before = changes[i - 1]!
      const after = changes[i]!
      requireValid(before.to === after.from)
      // Exotic overlapping transitions have no single RFC fold or gap.
      requireValid(before.at + Math.max(before.from, before.to) < after.at + Math.min(after.from, after.to))
    }
  }

  function offsetAt(value: number, boundary: (change: Transition) => number) {
    requireValid(Number.isFinite(value))
    cover(value + DAY)
    let low = 0
    let high = changes.length
    while (low < high) {
      const mid = Math.floor((low + high) / 2)
      if (value < boundary(changes[mid]!)) high = mid
      else low = mid + 1
    }
    return low === 0 ? first.from : changes[low - 1]!.to
  }

  return {
    // At a fold keep the pre-transition offset until the first copy ends.
    // At a gap keep that same offset until the first valid wall time.
    resolve: wall => wall - offsetAt(wall, change => change.at + Math.max(change.from, change.to)),
    wallAt: instant => instant + offsetAt(instant, change => change.at),
  }
}
