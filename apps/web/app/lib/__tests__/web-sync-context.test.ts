import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  FAILURE_CAUSES,
  buildWebSyncContext,
  failureCause,
  selectedWebSyncRow,
  updateWebSyncRows,
  webImportObservation,
  webSyncObservation,
  type Observed,
} from '../web-sync-context'

const schema = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../../../../../contracts/problem-report.schema.json'), 'utf8'),
)
const HOUR = 3_600_000
const NOW = Date.UTC(2026, 11, 6, 12, 30)
const at = (hoursAgo: number, observation: ReturnType<typeof webSyncObservation>): Observed =>
  ({ ...observation, at: NOW - hoursAgo * HOUR, startedAt: NOW - hoursAgo * HOUR })

const named = (name: string, extra: object = {}) => Object.assign(new Error('https://host.example/secret 503'), { name }, extra)

describe('failureCause', () => {
  it('uses only the error class and numeric HTTP status', () => {
    expect(failureCause(named('ServerError', { status: 500 }))).toBe('http_500')
    expect(failureCause(named('TemporaryServerError', { status: 503 }))).toBe('http_503')
    expect(failureCause(named('TemporaryServerError', { status: 504 }))).toBe('http_504')
    expect(failureCause(named('ServerError', { status: 524 }))).toBe('http_5xx')
    expect(failureCause(named('HTTPError', { status: 429 }))).toBe('http_429')
    expect(failureCause(named('HTTPError', { status: 418 }))).toBe('http_4xx')
    expect(failureCause(named('UnauthorizedError'))).toBe('http_401')
    expect(failureCause(named('PermissionDeniedError'))).toBe('http_403')
    expect(failureCause(named('NotFoundError'))).toBe('http_404')
    expect(failureCause(named('ConflictError'))).toBe('http_409')
    expect(failureCause(named('NetworkError'))).toBe('no_response')
    expect(failureCause(named('FileImportTimeoutError'))).toBe('timed_out')
    expect(failureCause(named('IntegrityError'))).toBe('decrypt')
    expect(failureCause(named('MissingContentError'))).toBe('decrypt')
  })

  it('never derives a cause from messages or unexpected values', () => {
    expect(failureCause(new Error('503 Service Unavailable: network'))).toBe('other')
    expect(failureCause(new TypeError('Failed to fetch'))).toBe('other')
    expect(failureCause(named('toString'))).toBe('other')
    expect(failureCause(named('ServerError', { status: 200 }))).toBe('other')
    expect(failureCause(named('ServerError', { status: '503' }))).toBe('other')
    expect(failureCause('NetworkError')).toBe('other')
    expect(failureCause(null)).toBe('other')
  })

  it('stays inside the contract enum', () => {
    expect([...FAILURE_CAUSES]).toEqual(schema.$defs.failureCause.enum)
  })
})

describe('sync history with causes and imports', () => {
  it('records the approved example: import saved, load failed with a 503, then recovered', () => {
    let raw: unknown
    for (const event of [
      at(2, webImportObservation('calendar', 'saved', true)),
      at(1, webSyncObservation('download', 'failed', 'calendar', named('TemporaryServerError', { status: 503 }))),
      at(0, webSyncObservation('download', 'recovered', 'calendar')),
    ]) raw = updateWebSyncRows(raw, NOW, event).entries
    expect(updateWebSyncRows(raw, NOW).history).toEqual([
      { kind: 'completed', hours_ago: 2, stage: 'import', service: 'calendar', outcome: 'saved', retried: 'yes', count: 1 },
      { kind: 'failed', hours_ago: 1, stage: 'download', reason: 'download_failed', service: 'calendar', cause: 'http_503', count: 1 },
      { kind: 'recovered', hours_ago: 0, stage: 'download', service: 'calendar', count: 1 },
    ])
  })

  it('records failed imports with outcome, retry and cause', () => {
    const { history } = updateWebSyncRows(undefined, NOW,
      at(0, webImportObservation('tasks', 'uncertain', true, named('FileImportTimeoutError'))))
    expect(history).toEqual([{ kind: 'failed', hours_ago: 0, stage: 'import', reason: 'import_failed', service: 'tasks',
      cause: 'timed_out', outcome: 'uncertain', retried: 'yes', count: 1 }])
  })

  it('counts only identical rows together in the same hour', () => {
    let raw: unknown
    for (const status of [503, 503, 504]) {
      raw = updateWebSyncRows(raw, NOW,
        at(0, webSyncObservation('download', 'failed', 'calendar', named('TemporaryServerError', { status })))).entries
    }
    expect(updateWebSyncRows(raw, NOW).history.map(row => [('cause' in row) && row.cause, row.count]))
      .toEqual([['http_503', 2], ['http_504', 1]])
  })

  it('keeps rows stored by older builds and drops rows with unknown or misplaced details', () => {
    const hour = Math.floor(NOW / HOUR)
    const old = { kind: 'failed', stage: 'download', reason: 'download_failed', service: 'calendar', hour, count: 1 }
    const rows = [
      old,
      { ...old, cause: 'http_418' },
      { ...old, outcome: 'saved' },
      { kind: 'recovered', stage: 'download', service: 'calendar', cause: 'other', hour, count: 1 },
      { kind: 'completed', stage: 'import', service: 'notes', outcome: 'saved', retried: 'no', hour, count: 1 },
      { kind: 'completed', stage: 'import', service: 'calendar', outcome: 'uncertain', retried: 'no', hour, count: 1 },
      { kind: 'failed', stage: 'import', reason: 'import_failed', service: 'calendar', outcome: 'not_saved', hour, count: 1 },
    ]
    const result = updateWebSyncRows(rows, NOW)
    expect(result.history).toEqual([{ kind: 'failed', hours_ago: 0, stage: 'download', reason: 'download_failed', service: 'calendar', count: 1 }])
    expect(result.changed).toBe(true)
  })

  it('rebuilds the wire attachment from known facts only and keeps the selected failure cause', () => {
    const failure = at(0, webSyncObservation('discovery', 'failed', undefined, named('NetworkError')))
    const selected = selectedWebSyncRow(failure, 0, NOW)
    expect(selected).toEqual({ kind: 'failed', hours_ago: 0, stage: 'discovery', reason: 'discovery_failed', cause: 'no_response' })
    const tampered = { ...selected!, message: 'secret' } as never
    const history = [{ kind: 'completed', hours_ago: 1, stage: 'import', service: 'contacts', outcome: 'saved', retried: 'no', count: 1, file: 'x.ics' }]
    expect(buildWebSyncContext({ version: 1, failure: tampered, history: history as never })).toEqual({
      version: 1,
      failure: selected,
      history: [{ kind: 'completed', hours_ago: 1, stage: 'import', service: 'contacts', outcome: 'saved', retried: 'no', count: 1 }],
    })
  })
})
