import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  BODY_MAX_BYTES,
  NO_DESCRIPTION,
  REPORT_LINK_CODES,
  buildProblemReport,
  buildWebDiagnostics,
  formatDiagnostics,
  formatReportText,
  lastSuccessBucket,
  platformLabel,
  reportLinkCode,
  reportMailtoHref,
  restoreStatus,
  utf8Bytes,
  type DiagnosticsInput,
  type ProblemReportPayload,
} from '../problem-report'

const schema = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../../../../../contracts/problem-report.schema.json'), 'utf8'),
)

const FIREFOX_LINUX_UA = 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0'
const NOW = Date.UTC(2026, 10, 12, 12, 0, 0)

function diagnosticsInput(overrides: Partial<DiagnosticsInput> = {}): DiagnosticsInput {
  return {
    appVersion: '0.5.18-beta',
    userAgent: FIREFOX_LINUX_UA,
    customServer: false,
    isOnline: true,
    initialized: true,
    syncStatus: 'synced',
    syncError: null,
    lastSyncedAt: new Date(NOW - 5 * 60 * 1000),
    domainLoadState: { calendar: 'loaded', contacts: 'loaded', tasks: 'loaded', notes: 'unknown', preferences: 'loaded' },
    restoreSnapshot: null,
    nowMs: NOW,
    syncRunning: true,
    ...overrides,
  }
}

const codePointLength = (value: string) => [...value].length

/** Checks a web payload against the shared contract: keys, required, enums, patterns, lengths. */
function expectMatchesSchema(payload: ProblemReportPayload) {
  const props = schema.properties
  expect(Object.keys(payload).every((key) => key in props)).toBe(true)
  for (const key of schema.required) expect(payload).toHaveProperty(key)
  expect(payload.schema).toBe(props.schema.const)
  expect(props.kind.enum).toContain(payload.kind)
  expect(props.surface.enum).toContain(payload.surface)
  const userText = new RegExp(schema.$defs.userText.pattern, 'u')
  for (const key of ['summary', 'description'] as const) {
    expect(userText.test(payload[key])).toBe(true)
    expect(codePointLength(payload[key])).toBeGreaterThanOrEqual(props[key].minLength)
    expect(codePointLength(payload[key])).toBeLessThanOrEqual(props[key].maxLength)
  }
  if (payload.contact_email !== undefined) {
    expect(new RegExp(props.contact_email.pattern).test(payload.contact_email)).toBe(true)
    expect(payload.contact_email.length).toBeLessThanOrEqual(props.contact_email.maxLength)
  }
  const d = payload.diagnostics
  if (!d) return
  const dp = props.diagnostics.properties
  expect(Object.keys(d).sort()).toEqual([...props.diagnostics.required].sort())
  expect(new RegExp(dp.app_version.pattern).test(d.app_version)).toBe(true)
  expect(new RegExp(dp.platform.pattern).test(d.platform)).toBe(true)
  expect(dp.server.enum).toContain(d.server)
  expect(dp.sync_status.enum).toContain(d.sync_status)
  expect(dp.last_success.enum).toContain(d.last_success)
  expect(d.error_codes.length).toBeLessThanOrEqual(dp.error_codes.maxItems)
  expect(new Set(d.error_codes).size).toBe(d.error_codes.length)
  for (const code of d.error_codes) expect(schema.$defs.webErrorCode.enum).toContain(code)
  const webFields = schema.$defs.webFields.properties
  for (const [key, value] of Object.entries(d.fields)) {
    expect(key in webFields).toBe(true)
    const def = webFields[key]
    const allowed = def.$ref ? schema.$defs[def.$ref.split('/').pop()].enum : def.enum
    if (allowed) expect(allowed).toContain(value)
    else expect(new RegExp(def.pattern).test(value as string)).toBe(true)
  }
}

describe('buildWebDiagnostics', () => {
  it('returns only allowlisted keys and coarse values', () => {
    const d = buildWebDiagnostics(diagnosticsInput())
    expect(d).toEqual({
      app_version: '0.5.18-beta',
      platform: 'firefox-linux',
      server: 'hosted',
      sync_status: 'synced',
      last_success: 'under_1h',
      error_codes: [],
      fields: {
        domain_calendar: 'loaded',
        domain_contacts: 'loaded',
        domain_tasks: 'loaded',
        domain_notes: 'unknown',
        restore_status: 'none',
      },
    })
  })

  it('reports the idle start-up status as unknown and keeps observed statuses', () => {
    // Before restore, or after a restore that yielded no account: idle 'synced', no engine, no success.
    const idle = buildWebDiagnostics(diagnosticsInput({
      syncRunning: false, syncStatus: 'synced', lastSyncedAt: null, domainLoadState: undefined,
    }))
    expect(idle.sync_status).toBe('unknown')
    expect(idle.last_success).toBe('unknown')
    expect(idle.fields).toMatchObject({ domain_calendar: 'unknown', domain_contacts: 'unknown', domain_tasks: 'unknown', domain_notes: 'unknown' })
    expect(buildWebDiagnostics(diagnosticsInput({ syncRunning: false, isOnline: false })).sync_status).toBe('offline')

    // A restore in progress or a failed discovery is an observed status even without an engine.
    expect(buildWebDiagnostics(diagnosticsInput({ syncRunning: false, syncStatus: 'syncing', lastSyncedAt: null })))
      .toMatchObject({ sync_status: 'syncing', last_success: 'unknown' })
    expect(buildWebDiagnostics(diagnosticsInput({ syncRunning: false, syncStatus: 'error', lastSyncedAt: null })))
      .toMatchObject({ sync_status: 'error', last_success: 'unknown' })
    // A success recorded earlier in this page stays real after the engine is gone.
    expect(buildWebDiagnostics(diagnosticsInput({ syncRunning: false, syncStatus: 'synced' })))
      .toMatchObject({ sync_status: 'synced', last_success: 'under_1h' })

    // An engine running without a success in this tab: the status is observed, the last success is not known.
    expect(buildWebDiagnostics(diagnosticsInput({ syncRunning: true, syncStatus: 'synced', lastSyncedAt: null })))
      .toMatchObject({ sync_status: 'synced', last_success: 'unknown' })
  })

  it('maps the fixed sync errors, failed domains and a failed restore by table lookup', () => {
    const d = buildWebDiagnostics(
      diagnosticsInput({
        syncStatus: 'error',
        syncError: 'Sync initialization failed',
        domainLoadState: { calendar: 'failed', contacts: 'failed', tasks: 'failed', notes: 'failed' },
        restoreSnapshot: { failedPhase: 'restoreSession', entries: [{ status: 'failed' }] },
        customServer: true,
      }),
    )
    expect(d.error_codes).toEqual([
      'sync_init_failed',
      'calendar_load_failed',
      'contacts_load_failed',
      'tasks_load_failed',
      'notes_load_failed',
      'restore_failed',
    ])
    expect(d.server).toBe('custom')
    expect(d.sync_status).toBe('error')
    expect(buildWebDiagnostics(diagnosticsInput({ syncError: 'Sync error occurred' })).error_codes).toEqual(['sync_failed'])
    expect(buildWebDiagnostics(diagnosticsInput({ syncError: 'Sync failed' })).error_codes).toEqual(['sync_failed'])
  })

  it('puts a report link code first and keeps it only when it is on the list', () => {
    const d = buildWebDiagnostics(diagnosticsInput({
      linkCode: 'event_save_failed',
      syncError: 'Sync failed',
      domainLoadState: { calendar: 'failed' },
    }))
    expect(d.error_codes).toEqual(['event_save_failed', 'sync_failed', 'calendar_load_failed'])
    expectMatchesSchema({ schema: 1, kind: 'problem', surface: 'web', summary: 'S', description: 'D', diagnostics: d })
    for (const linkCode of ['sync_failed', 'other', 'Event_Save_Failed', 'toString', '__proto__', 42, null, ['tasks_crashed']]) {
      expect(buildWebDiagnostics(diagnosticsInput({ linkCode })).error_codes).toEqual([])
    }
  })

  it('offers only report link codes that the contract allows', () => {
    const allowed = schema.$defs.webErrorCode.enum
    for (const code of REPORT_LINK_CODES) {
      expect(allowed).toContain(code)
      expect(reportLinkCode(code)).toBe(code)
    }
    // Load and sync codes come from the app's own state, never from a link.
    for (const code of ['sync_init_failed', 'sync_failed', 'calendar_load_failed', 'restore_failed', 'other']) {
      expect(reportLinkCode(code)).toBeUndefined()
    }
    expect(new Set(REPORT_LINK_CODES).size).toBe(REPORT_LINK_CODES.length)
  })

  it('turns hostile or unknown inputs into "other"/"unknown" and never copies them', () => {
    const hostile = [
      'Private_Meeting_Title',
      'Failed to sync alice@example.com at https://cal.example.org/dav/Private_Meeting_Title',
      'TypeError: Cannot read properties of undefined\n    at secretFn (https://app.example/x.js:1:2)',
      'toString',
      '__proto__',
    ]
    for (const syncError of hostile) {
      const d = buildWebDiagnostics(
        diagnosticsInput({
          syncError,
          syncStatus: 'Private_Meeting_Title',
          appVersion: 'alice@example.com',
          domainLoadState: { calendar: 'Private_Meeting_Title', contacts: 'constructor', tasks: syncError, notes: undefined },
          restoreSnapshot: {
            failedPhase: null,
            entries: [{ status: 'ok', phase: 'Private_Meeting_Title', errorName: 'Private_Meeting_Title' } as { status: string }],
          },
          userAgent: `${FIREFOX_LINUX_UA} Private_Meeting_Title alice@example.com`,
        }),
      )
      expect(d.error_codes).toEqual(['other'])
      expect(d.sync_status).toBe('unknown')
      expect(d.app_version).toBe('unknown')
      expect(d.fields.domain_calendar).toBe('unknown')
      expect(d.fields.domain_contacts).toBe('unknown')
      expect(d.fields.domain_tasks).toBe('unknown')
      const report = buildProblemReport({ kind: 'problem', summary: 'S', description: 'D', contactEmail: '', diagnostics: d })
      expect(report.ok).toBe(true)
      if (!report.ok) return
      const outputs = [report.body, formatDiagnostics(d), formatReportText(report.payload), decodeURIComponent(reportMailtoHref(report.payload))]
      for (const out of outputs) {
        for (const needle of ['Private_Meeting_Title', 'alice@example.com', 'example.org', 'https://', 'TypeError', 'secretFn', 'Mozilla', 'Gecko', '140.0']) {
          expect(out).not.toContain(needle)
        }
      }
      expectMatchesSchema(report.payload)
    }
  })

  it('reports offline when the browser is offline and buckets the last success', () => {
    expect(buildWebDiagnostics(diagnosticsInput({ isOnline: false, syncStatus: 'synced' })).sync_status).toBe('offline')
    // Before this tab has loaded the account, the store still holds its default "synced".
    const loading = buildWebDiagnostics(diagnosticsInput({ initialized: false, syncStatus: 'synced', lastSyncedAt: null,
      domainLoadState: { calendar: 'unknown', contacts: 'unknown', tasks: 'unknown', notes: 'unknown' } }))
    expect([loading.sync_status, loading.last_success]).toEqual(['unknown', 'unknown'])
    expect(buildWebDiagnostics(diagnosticsInput({ initialized: false, isOnline: false })).sync_status).toBe('offline')
    // The web app keeps the last success in memory only, so a missing one is unknown, not "never".
    expect(lastSuccessBucket(null, NOW)).toBe('unknown')
    expect(lastSuccessBucket(new Date(NOW - 2 * 3600_000), NOW)).toBe('under_1d')
    expect(lastSuccessBucket(new Date(NOW - 3 * 86400_000), NOW)).toBe('under_7d')
    expect(lastSuccessBucket(new Date(NOW - 30 * 86400_000), NOW)).toBe('over_7d')
    expect(lastSuccessBucket(new Date(NOW + 60_000), NOW)).toBe('unknown')
    expect(lastSuccessBucket(new Date(Number.NaN), NOW)).toBe('unknown')
  })

  it('labels platforms with fixed families only', () => {
    expect(platformLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0')).toBe('edge-windows')
    expect(platformLabel('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15')).toBe('safari-macos')
    expect(platformLabel('Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Mobile Safari/537.36')).toBe('chrome-android')
    expect(platformLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/140.0 Mobile/15E148 Safari/605.1.15')).toBe('firefox-ios')
    expect(platformLabel(undefined)).toBe('other-other')
    expect(platformLabel('Private_Meeting_Title')).toBe('other-other')
  })

  it('derives restore status from status values only', () => {
    expect(restoreStatus(null)).toBe('none')
    expect(restoreStatus({ failedPhase: null, entries: [{ status: 'ok' }] })).toBe('ok')
    expect(restoreStatus({ failedPhase: null, entries: [{ status: 'skipped' }] })).toBe('skipped')
    expect(restoreStatus({ failedPhase: 'unknown', entries: [] })).toBe('failed')
  })
})

describe('buildProblemReport', () => {
  const base = { kind: 'problem' as const, summary: 'Summary', description: 'Description', contactEmail: '', diagnostics: null }

  it('builds a schema-shaped payload without optional keys when they are empty', () => {
    const report = buildProblemReport(base)
    expect(report.ok).toBe(true)
    if (!report.ok) return
    expect(report.payload).toEqual({ schema: 1, kind: 'problem', surface: 'web', summary: 'Summary', description: 'Description' })
    expect(JSON.parse(report.body)).toEqual(report.payload)
    expectMatchesSchema(report.payload)
  })

  it('accepts maximum 4-byte text, a maximum contact and full diagnostics, and rejects one character over', () => {
    const summary = '😀'.repeat(120)
    const description = '𝄞'.repeat(4000)
    const contactEmail = `${'a'.repeat(64)}@${'b'.repeat(185)}.com`
    expect(contactEmail).toHaveLength(254)
    const diagnostics = buildWebDiagnostics(
      diagnosticsInput({
        syncError: 'x',
        domainLoadState: { calendar: 'failed', contacts: 'failed', tasks: 'failed', notes: 'failed' },
        restoreSnapshot: { failedPhase: 'unknown', entries: [] },
      }),
    )
    const report = buildProblemReport({ kind: 'feature', summary, description, contactEmail, diagnostics })
    expect(report.ok).toBe(true)
    if (!report.ok) return
    expect(utf8Bytes(report.payload.summary)).toBe(480)
    expect(utf8Bytes(report.payload.description)).toBe(16000)
    expect(utf8Bytes(report.body)).toBeLessThanOrEqual(20 * 1024)
    expect(report.body).toContain('😀') // not ASCII-escaped
    expectMatchesSchema(report.payload)

    expect(buildProblemReport({ ...base, summary: `${summary}😀` })).toEqual({ ok: false, errors: { summary: 'too_long' } })
    expect(buildProblemReport({ ...base, description: `${description}𝄞` })).toEqual({ ok: false, errors: { description: 'too_long' } })
    expect(buildProblemReport({ ...base, contactEmail: `a${contactEmail}` })).toEqual({ ok: false, errors: { contactEmail: 'invalid' } })
  })

  it('accepts maximum escaped characters within the byte limits and rejects one over', () => {
    const description = '"\\\n\t'.repeat(1000)
    const summary = '"\\'.repeat(60)
    const report = buildProblemReport({ ...base, summary, description })
    expect(report.ok).toBe(true)
    if (!report.ok) return
    expect(utf8Bytes(report.body)).toBeLessThanOrEqual(BODY_MAX_BYTES)
    expect(JSON.parse(report.body).description).toBe(description)
    expectMatchesSchema(report.payload)
    expect(buildProblemReport({ ...base, description: `${description}"` }).ok).toBe(false)
    expect(buildProblemReport({ ...base, summary: `${summary}"` }).ok).toBe(false)
  })

  it('enforces the full contextual payload limit while preserving the over-limit copy', () => {
    const row = { hours_ago: 167, code: 'calendar_load_failed' as const, app_version: 'x'.repeat(32), count: 255 }
    const observation = { kind: 'failed' as const, hours_ago: 167, stage: 'download' as const,
      reason: 'download_failed' as const, service: 'calendar' as const }
    const attachment = {
      activityLog: { version: 1 as const, entries: Array(128).fill(row) },
      syncContext: { version: 1 as const, failure: observation, history: Array(32).fill({ ...observation, count: 255 }) },
    }
    const short = buildProblemReport({ ...base, ...attachment, description: '"' })
    if (!short.ok) throw new Error('Short report must fit')
    const room = BODY_MAX_BYTES - utf8Bytes(short.body)
    const description = '"' + '😀'.repeat(Math.floor(room / 4)) + 'a'.repeat(room % 4)

    const exact = buildProblemReport({ ...base, ...attachment, description })
    expect(exact.ok && utf8Bytes(exact.body)).toBe(BODY_MAX_BYTES)
    const over = buildProblemReport({ ...base, ...attachment, description: description + 'a' })
    expect(!over.ok && over.errors.body).toBe('too_long')
    expect(over.payload?.sync_context).toEqual(attachment.syncContext)
    expect(over.payload && utf8Bytes(JSON.stringify(over.payload))).toBe(BODY_MAX_BYTES + 1)
  })

  it('rejects control characters except tab and newline, and normalises CRLF', () => {
    for (const control of ['\u0000', '\u0007', '\u000B', '\u000C', '\r', '\u001B', '\u007F', '\u0085', '\u009F']) {
      expect(buildProblemReport({ ...base, description: `a${control}b` })).toEqual({ ok: false, errors: { description: 'control_chars' } })
      expect(buildProblemReport({ ...base, summary: `a${control}b` })).toEqual({ ok: false, errors: { summary: 'control_chars' } })
    }
    const report = buildProblemReport({ ...base, description: 'line 1\r\nline 2\tend' })
    expect(report.ok && report.payload.description).toBe('line 1\nline 2\tend')
  })

  it('rejects lone UTF-16 surrogates but accepts valid pairs', () => {
    for (const lone of ['\uD83D', '\uDE00', 'a\uDE00\uD83D', '\uD83Dx']) {
      expect(buildProblemReport({ ...base, description: lone })).toEqual({ ok: false, errors: { description: 'control_chars' } })
      expect(buildProblemReport({ ...base, summary: lone })).toEqual({ ok: false, errors: { summary: 'control_chars' } })
    }
    expect(buildProblemReport({ ...base, summary: '\uD83D\uDE00', description: '\uD834\uDD1E' }).ok).toBe(true)
  })

  it('accepts exactly one address that fully matches the schema pattern', () => {
    for (const contactEmail of ['a@x.io\r', 'a@x.io\n', 'a@\nx.io', 'a@x.io\t', '\ta@x.io', 'a@x.io\r\nb@y.io', 'a@x.io,b@y.io', 'Name <a@x.io>', ' a@x.io', '   ']) {
      expect(buildProblemReport({ ...base, contactEmail })).toEqual({ ok: false, errors: { contactEmail: 'invalid' } })
    }
    const report = buildProblemReport({ ...base, contactEmail: 'a@x.io' })
    expect(report.ok && report.payload.contact_email).toBe('a@x.io')
  })

  it('requires a summary but not a description', () => {
    expect(buildProblemReport({ ...base, summary: '  ', description: '' })).toEqual({
      ok: false,
      errors: { summary: 'required' },
    })
  })

  it('sends the fixed placeholder for a blank description so v1 relays still accept it', () => {
    for (const description of ['', '   ', '\r\n\t\n']) {
      const report = buildProblemReport({ ...base, description })
      if (!report.ok) throw new Error('expected ok')
      expect(report.payload.description).toBe(NO_DESCRIPTION)
      expect(JSON.parse(report.body).description).toBe(NO_DESCRIPTION)
      expectMatchesSchema(report.payload)
    }
    expect(schema.required).toContain('description')
    expect(NO_DESCRIPTION).toBe('(No description provided)')
  })

  it('still rejects a non-blank description with control characters', () => {
    expect(buildProblemReport({ ...base, description: ' \u0001 ' })).toEqual({ ok: false, errors: { description: 'control_chars' } })
  })
})
