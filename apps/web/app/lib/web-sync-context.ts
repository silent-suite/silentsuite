import { ACTIVITY_DOMAINS, type ActivityDomain } from './activity-log'
import { MS_PER_HOUR } from './constants'

const STAGES = ['session', 'discovery', 'download', 'apply', 'sync', 'import'] as const
export type WebSyncStage = (typeof STAGES)[number]
type WebSyncReason = 'session_failed' | 'discovery_failed' | 'download_failed' | 'apply_failed' | 'import_failed' | 'other'

export const FAILURE_CAUSES = [
  'no_response', 'timed_out', 'http_401', 'http_403', 'http_404', 'http_409', 'http_429', 'http_4xx',
  'http_500', 'http_502', 'http_503', 'http_504', 'http_5xx', 'decrypt', 'other',
] as const
export type FailureCause = (typeof FAILURE_CAUSES)[number]
const IMPORT_OUTCOMES = ['saved', 'partly_saved', 'not_saved', 'uncertain'] as const
export type ImportOutcome = (typeof IMPORT_OUTCOMES)[number]
export type ImportService = Exclude<ActivityDomain, 'notes'>
const IMPORT_SERVICES: readonly ActivityDomain[] = ['calendar', 'contacts', 'tasks']
type YesNo = 'yes' | 'no'

const ERROR_NAMES: Readonly<Record<string, FailureCause>> = {
  FileImportTimeoutError: 'timed_out',
  NetworkError: 'no_response',
  UnauthorizedError: 'http_401',
  PermissionDeniedError: 'http_403',
  NotFoundError: 'http_404',
  ConflictError: 'http_409',
  IntegrityError: 'decrypt',
  CollectionIntegrityError: 'decrypt',
  MissingContentError: 'decrypt',
}
const EXACT_STATUSES: readonly number[] = [401, 403, 404, 409, 429, 500, 502, 503, 504]

/**
 * A fixed cause for a failure, from the error's class name and numeric HTTP status only.
 * Messages are never read: they can hold URLs, content or server text.
 */
export function failureCause(error: unknown): FailureCause {
  if (typeof error !== 'object' || error === null) return 'other'
  const { name, status } = error as { name?: unknown; status?: unknown }
  if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599) {
    if (EXACT_STATUSES.includes(status)) return `http_${status}` as FailureCause
    return status < 500 ? 'http_4xx' : 'http_5xx'
  }
  // Etebase turns a request that got no response into NetworkError. A bare TypeError stays "other":
  // it is just as likely to be a local bug.
  if (typeof name === 'string' && Object.prototype.hasOwnProperty.call(ERROR_NAMES, name)) return ERROR_NAMES[name]!
  return 'other'
}

type Facts = { stage: WebSyncStage; service?: ActivityDomain }
type Detail = { cause?: FailureCause; outcome?: ImportOutcome; retried?: YesNo }
export type Observation = Facts & (
  | ({ kind: 'failed'; reason: WebSyncReason } & Detail)
  | { kind: 'recovered' }
  | { kind: 'completed'; outcome: 'saved'; retried: YesNo }
)
export type Observed = Observation & { at: number; startedAt: number }
type Stored = Observation & { hour: number; count: number }
export type WebSyncRow = Observation & { hours_ago: number; count?: number }
export type WebSyncContext = { version: 1; failure?: WebSyncRow; history?: WebSyncRow[] }

const pick = <T extends string>(values: readonly T[], value: unknown) => values.find(item => item === value)

function facts(value: unknown): Observation | undefined {
  if (!value || typeof value !== 'object') return
  const row = value as Record<string, unknown>
  const stage = STAGES.find(item => item === row.stage)
  if (!stage) return
  const service = ACTIVITY_DOMAINS.find(item => item === row.service)
  if (row.service !== undefined && !service) return
  const cause = pick(FAILURE_CAUSES, row.cause)
  const outcome = pick(IMPORT_OUTCOMES, row.outcome)
  const retried = pick(['yes', 'no'] as const, row.retried)
  if ((row.cause !== undefined && !cause) || (row.outcome !== undefined && !outcome) ||
      (row.retried !== undefined && !retried)) return
  if (stage === 'import') {
    // Import rows always name a service, the outcome and whether a batch was retried.
    if (!service || !IMPORT_SERVICES.includes(service) || !outcome || !retried) return
    if (row.kind === 'completed' && outcome === 'saved' && !cause) return { kind: 'completed', stage, service, outcome, retried }
    if (row.kind === 'failed' && outcome !== 'saved' && row.reason === 'import_failed') {
      return { kind: 'failed', stage, reason: 'import_failed', service, ...(cause && { cause }), outcome, retried }
    }
    return
  }
  if (outcome || retried) return
  if (row.kind === 'recovered' && !cause) return { kind: 'recovered', stage, ...(service && { service }) }
  const reason = stage === 'sync' ? 'other' : `${stage}_failed` as const
  if (row.kind === 'failed' && row.reason === reason) {
    return { kind: 'failed', stage, reason, ...(service && { service }), ...(cause && { cause }) }
  }
}

export function webSyncObservation(stage: Exclude<WebSyncStage, 'import'>, kind: 'failed' | 'recovered',
  service?: ActivityDomain, error?: unknown): Observation {
  if (kind === 'recovered') return { kind, stage, service }
  return {
    kind, stage, service, reason: stage === 'sync' ? 'other' : `${stage}_failed`,
    ...(error !== undefined && { cause: failureCause(error) }),
  }
}

export function webImportObservation(service: ImportService, outcome: ImportOutcome, retried: boolean,
  error?: unknown): Observation {
  const flag: YesNo = retried ? 'yes' : 'no'
  if (outcome === 'saved') return { kind: 'completed', stage: 'import', service, outcome, retried: flag }
  return {
    kind: 'failed', stage: 'import', reason: 'import_failed', service,
    ...(error !== undefined && { cause: failureCause(error) }), outcome, retried: flag,
  }
}

/** Fixed key order; only known facts are copied. */
function toRow(observation: Observation, hoursAgo: number, count?: number): WebSyncRow {
  const { stage, service } = observation
  const position = { hours_ago: hoursAgo, stage }
  const tail = { ...(count && { count }) }
  if (observation.kind === 'recovered') return { kind: 'recovered', ...position, ...(service && { service }), ...tail }
  if (observation.kind === 'completed') {
    return { kind: 'completed', ...position, service, outcome: 'saved', retried: observation.retried, ...tail }
  }
  const { reason, cause, outcome, retried } = observation
  return {
    kind: 'failed', ...position, reason, ...(service && { service }), ...(cause && { cause }),
    ...(outcome && { outcome }), ...(retried && { retried }), ...tail,
  }
}

const sameFacts = (a: Observation, b: Observation) => {
  const left = a as Observation & Detail & { reason?: string }
  const right = b as Observation & Detail & { reason?: string }
  return left.kind === right.kind && left.stage === right.stage && left.service === right.service &&
    left.cause === right.cause && left.outcome === right.outcome && left.retried === right.retried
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
    // Failures and finished imports are always kept; a recovery only after a failure of the same step.
    if (eventHour <= hour && hour - eventHour < 168 &&
        (observation.kind !== 'recovered' || previous?.kind === 'failed')) {
      changed = true
      const last = entries.at(-1)
      if (last && last.hour === eventHour && sameFacts(last, observation)) {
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
