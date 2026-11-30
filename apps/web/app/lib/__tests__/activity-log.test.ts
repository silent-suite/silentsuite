import { describe, expect, it } from 'vitest'
import { updateActivityRecord, validActivityLog } from '../activity-log'
import { MS_PER_HOUR } from '../constants'
import { buildProblemReport, formatReportText, reportMailtoHref, utf8Bytes } from '../problem-report'

const now = 500 * MS_PER_HOUR
const version = '0.5.21-beta.2'
const first = updateActivityRecord(null, null, now, version, 'sync_failed')

describe('local activity format', () => {
  it('prunes by UTC hour on read and tolerates a clock rollback or unknown format', () => {
    expect(updateActivityRecord(first.record, null, now + 167 * MS_PER_HOUR, version).log.entries[0]?.hours_ago).toBe(167)
    for (const time of [now + 168 * MS_PER_HOUR, now - 1]) {
      expect(updateActivityRecord(first.record, null, time, version).log.entries).toEqual([])
    }
    expect(updateActivityRecord({ ...first.record, version: 2 }, null, now, version).log.entries).toEqual([])
    expect(updateActivityRecord(first.record, 'new-owner', now, version).log.entries).toEqual([])
  })

  it('saturates adjacent repeats and retains only the latest 128 rows', () => {
    let value = first
    for (let i = 0; i < 300; i++) value = updateActivityRecord(value.record, null, now, version, 'sync_failed')
    expect(value.log.entries).toEqual([{ hours_ago: 0, code: 'sync_failed', app_version: version, count: 255 }])
    for (let i = 0; i < 128; i++) {
      value = updateActivityRecord(value.record, null, now, version, i % 2 ? 'sync_failed' : 'sync_recovered')
    }
    expect(value.log.entries).toHaveLength(128)
    expect(value.log.entries[0]?.code).toBe('sync_recovered')
  })

  it('drops corrupt rows and reconstructs only allowed fields', () => {
    const row = first.record.entries[0]!
    for (const patch of [{ message: 'private note' }, { app_version: 'https://private.test/' },
      { code: 'owner@example.test' }, { hour: 1.25 }, { count: 256 }]) {
      const value = updateActivityRecord({ ...first.record, entries: [{ ...row, ...patch }, row] }, null, now, version)
      expect(value.log).toEqual(first.log)
      expect(value.record.entries).toEqual([row])
    }
    expect(validActivityLog({ ...first.log, extra: 'secret' })).toBe(false)
  })

  it('fits a maximum attachment and Unicode user text and shares the exact attachment in fallback text', () => {
    const row = { hours_ago: 167, count: 255, code: 'contacts_load_failed' as const, app_version: '1'.repeat(32) }
    const activityLog = { version: 1 as const, entries: Array(128).fill(row) }
    expect(utf8Bytes(JSON.stringify(activityLog))).toBe(13977)
    const report = buildProblemReport({ kind: 'problem', summary: '😀'.repeat(120), description: '😀'.repeat(4000),
      contactEmail: 'a'.repeat(64) + '@' + 'b'.repeat(189), activityLog,
      diagnostics: { app_version: version, server: 'hosted', platform: 'firefox-linux', sync_status: 'error',
        last_success: 'under_1d', error_codes: ['sync_failed'], fields: { domain_calendar: 'loaded',
          domain_contacts: 'failed', domain_tasks: 'unknown', domain_notes: 'loaded', restore_status: 'ok' } } })
    expect(report.ok).toBe(true)
    if (!report.ok) return
    expect(JSON.parse(report.body).activity_log).toEqual(activityLog)
    expect(utf8Bytes(report.body)).toBeLessThanOrEqual(32768)
    expect(formatReportText(report.payload)).toContain(JSON.stringify(activityLog, null, 2))
    expect(new URL(reportMailtoHref(report.payload)).searchParams.get('body')).toBe(formatReportText(report.payload))
  })
})
