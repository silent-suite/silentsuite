import { ACTIVITY_DOMAINS, type ActivityDomain } from './activity-log'
import { MS_PER_HOUR } from './constants'

const STAGES = ['session', 'discovery', 'download', 'apply', 'sync'] as const
export type WebSyncStage = (typeof STAGES)[number]
type WebSyncReason = 'session_failed' | 'discovery_failed' | 'download_failed' | 'apply_failed' | 'other'

type Facts = { stage: WebSyncStage; service?: ActivityDomain }
export type Observation = Facts & ({ kind: 'failed'; reason: WebSyncReason } | { kind: 'recovered' })
export type Observed = Observation & { at: number; startedAt: number }
type Stored = Observation & { hour: number; count: number }
export type WebSyncRow = Observation & { hours_ago: number; count?: number }
export type WebSyncContext = { version: 1; failure?: WebSyncRow; history?: WebSyncRow[] }

function facts(value: unknown): Observation | undefined {
  if (!value || typeof value !== 'object') return
  const row = value as Record<string, unknown>
  const stage = STAGES.find(item => item === row.stage)
  if (!stage) return
  const service = ACTIVITY_DOMAINS.find(item => item === row.service)
  if (row.service !== undefined && !service) return
  if (row.kind === 'recovered') return { kind: 'recovered', stage, ...(service && { service }) }
  const reason = stage === 'sync' ? 'other' : `${stage}_failed` as const
  if (row.kind === 'failed' && row.reason === reason) return { kind: 'failed', stage, reason, ...(service && { service }) }
}

export function webSyncObservation(stage: WebSyncStage, kind: Observation['kind'], service?: ActivityDomain): Observation {
  if (kind === 'recovered') return { kind, stage, service }
  return { kind, stage, service, reason: stage === 'sync' ? 'other' : `${stage}_failed` }
}

function toRow(observation: Observation, hoursAgo: number, count?: number): WebSyncRow {
  const { stage, service } = observation
  const position = { hours_ago: hoursAgo, stage }
  const suffix = { ...(service && { service }), ...(count && { count }) }
  return observation.kind === 'failed'
    ? { kind: 'failed', ...position, reason: observation.reason, ...suffix }
    : { kind: 'recovered', ...position, ...suffix }
}

export function selectedWebSyncRow(failure: Observed, clearedAt: number, now: number): WebSyncRow | undefined {
  const age = Math.floor(now / MS_PER_HOUR) - Math.floor(failure.at / MS_PER_HOUR)
  const observation = facts(failure)
  if (observation?.kind === 'failed' && failure.startedAt > clearedAt && age >= 0 && age < 168) return toRow(observation, age)
}

export function updateWebSyncRows(raw: unknown, now: number, event?: Observed) {
  const hour = Math.floor(now / MS_PER_HOUR)
  const entries: Stored[] = []
  if (Array.isArray(raw)) {
    for (const candidate of raw.slice(-32)) {
      const row = facts(candidate)
      if (!row || !Number.isSafeInteger(candidate.hour) || candidate.hour > hour || hour - candidate.hour >= 168 ||
          !Number.isInteger(candidate.count) || candidate.count < 1 || candidate.count > 255) continue
      entries.push({ ...row, hour: candidate.hour, count: candidate.count })
    }
  }
  let changed = Array.isArray(raw) && raw.length !== entries.length
  const observation = facts(event)
  if (event && observation) {
    const eventHour = Math.floor(event.at / MS_PER_HOUR)
    const previous = entries.slice().reverse().find(row => row.stage === observation.stage && row.service === observation.service)
    if (eventHour <= hour && hour - eventHour < 168 &&
        (observation.kind === 'failed' || previous?.kind === 'failed')) {
      changed = true
      const last = entries.at(-1)
      if (last && last.hour === eventHour && last.kind === observation.kind &&
          last.stage === observation.stage && last.service === observation.service) {
        last.count = Math.min(255, last.count + 1)
      } else {
        entries.push({ ...observation, hour: eventHour, count: 1 })
        if (entries.length > 32) entries.shift()
      }
    }
  }
  return { changed, entries, history: entries.map(entry => toRow(entry, hour - entry.hour, entry.count)) }
}

/** Rebuild the wire attachment from known facts, even when called with modified input. */
export function buildWebSyncContext(value: WebSyncContext | undefined): WebSyncContext | undefined {
  if (!value || value.version !== 1) return
  const rebuild = (candidate: WebSyncRow, selected: boolean) => {
    const observation = facts(candidate)
    if (!observation || (selected && observation.kind !== 'failed') ||
        !Number.isInteger(candidate.hours_ago) || candidate.hours_ago < 0 || candidate.hours_ago >= 168) return
    const count = candidate.count
    if (count !== undefined && (selected || !Number.isInteger(count) || count < 1 || count > 255)) return
    return toRow(observation, candidate.hours_ago, count)
  }
  const failure = value.failure && rebuild(value.failure, true)
  const history = Array.isArray(value.history) && value.history.length <= 32
    ? value.history.flatMap(candidate => rebuild(candidate, false) ?? []) : []
  if (failure || history.length) return {
    version: 1,
    ...(failure && { failure }),
    ...(history.length > 0 && { history }),
  }
}
