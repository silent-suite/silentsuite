import { MS_PER_HOUR } from './constants'

export const DOMAIN_FAILURES = {
  calendar: 'calendar_load_failed',
  contacts: 'contacts_load_failed',
  tasks: 'tasks_load_failed',
  notes: 'notes_load_failed',
} as const
export const ACTIVITY_CODES = ['sync_failed', 'sync_recovered', 'sync_init_failed', ...Object.values(DOMAIN_FAILURES)] as const
export type ActivityCode = (typeof ACTIVITY_CODES)[number]
export type ActivityDomain = keyof typeof DOMAIN_FAILURES
export const ACTIVITY_DOMAINS = Object.keys(DOMAIN_FAILURES) as ActivityDomain[]
export const APP_VERSION_RE = /^[A-Za-z0-9._+-]{1,32}$/

interface EventFields {
  code: ActivityCode
  app_version: string
  count: number
}
interface StoredEntry extends EventFields { hour: number }
export interface ActivityLog {
  version: 1
  entries: Array<EventFields & { hours_ago: number }>
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validFields(row: Record<string, unknown>): boolean {
  return Object.keys(row).length === 4 && ACTIVITY_CODES.some(code => code === row.code) &&
    typeof row.app_version === 'string' && APP_VERSION_RE.test(row.app_version) &&
    Number.isInteger(row.count) && Number(row.count) >= 1 && Number(row.count) <= 255
}

export function validActivityLog(log: unknown): log is ActivityLog {
  return object(log) && Object.keys(log).length === 2 && log.version === 1 &&
    Array.isArray(log.entries) && log.entries.length > 0 && log.entries.length <= 128 &&
    log.entries.every(row => object(row) && validFields(row) &&
      Number.isInteger(row.hours_ago) && Number(row.hours_ago) >= 0 && Number(row.hours_ago) < 168)
}

/** The local record carries an ownership marker. Only the rebuilt attachment leaves this module. */
export function updateActivityRecord(
  raw: unknown, generation: string | null, now: number, appVersion: string, code?: ActivityCode,
) {
  const hour = Math.floor(now / MS_PER_HOUR)
  const rows: StoredEntry[] = []
  if (object(raw) && raw.version === 1 && raw.generation === generation && Array.isArray(raw.entries)) {
    for (const row of raw.entries.slice(-128)) {
      if (!object(row) || !validFields(row) || !Number.isSafeInteger(row.hour)) continue
      const age = hour - Number(row.hour)
      if (age >= 0 && age < 168) {
        rows.push({ hour: Number(row.hour), code: row.code as ActivityCode, app_version: String(row.app_version), count: Number(row.count) })
      }
    }
  }
  if (code && ACTIVITY_CODES.includes(code)) {
    const version = APP_VERSION_RE.test(appVersion) ? appVersion : 'unknown'
    const last = rows.at(-1)
    if (last && last.hour === hour && last.code === code && last.app_version === version) {
      last.count = Math.min(255, last.count + 1)
    } else {
      rows.push({ hour, code, app_version: version, count: 1 })
      if (rows.length > 128) rows.shift()
    }
  }
  const log: ActivityLog = { version: 1, entries: rows.map(row => ({
    hours_ago: hour - row.hour, code: row.code, app_version: row.app_version, count: row.count,
  })) }
  return { record: { version: 1, generation, entries: rows }, log }
}
