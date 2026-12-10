import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import ReportProblemPage from '../page'
import { NO_DESCRIPTION, formatDiagnostics } from '@/app/lib/problem-report'

const RELAY = 'https://relay.test/v1/reports'

const state = vi.hoisted(() => ({
  sync: {
    isOnline: true,
    syncStatus: 'synced' as string,
    error: null as string | null,
    lastSyncedAt: null as Date | null,
  },
  etebase: {
    isInitialized: true,
    restoreBlocked: false,
    domainLoadState: { calendar: 'loaded', contacts: 'loaded', tasks: 'loaded', notes: 'unknown' } as Record<string, string>,
    syncEngine: {} as object | null,
  },
}))

vi.mock('@/app/stores/use-sync-store', () => ({ useSyncStore: Object.assign(
  (select: (s: typeof state.sync) => unknown) => select(state.sync), { getState: () => state.sync },
) }))
vi.mock('@/app/stores/use-etebase-store', () => ({ useEtebaseStore: Object.assign(
  (select: (s: typeof state.etebase) => unknown) => select(state.etebase), { getState: () => state.etebase },
) }))
const activity = vi.hoisted(() => ({
  owner: vi.fn(), access: vi.fn(), selected: vi.fn(), mailto: vi.fn(() => "#email-draft"),
}))
vi.mock('@/app/lib/sync-activity', () => ({ activityOwner: activity.owner, takeReportSelection: () => undefined, snapshotReportFailure: activity.selected }))
vi.mock('@/app/lib/data-cache', () => ({ accessReportActivity: activity.access }))
vi.mock('@/app/lib/self-hosted', () => ({ isSelfHosted: false, isCustomServer: (url?: string) => !!url }))
vi.mock('@/app/lib/config', () => ({
  BILLING_API_URL: 'https://api.silentsuite.io',
  ETEBASE_SERVER_URL: 'https://server.silentsuite.io',
  REPORT_RELAY_URL: 'https://relay.test/v1/reports',
}))
vi.mock('@/app/lib/problem-report', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/app/lib/problem-report')>()),
  reportMailtoHref: activity.mailto,
  REPORT_SEND_TIMEOUT_MS: 50,
}))

type FetchCall = [string, RequestInit | undefined]
let fetchMock: ReturnType<typeof vi.fn>
let relayResponse: (init: RequestInit | undefined) => Promise<Response>

function relayCalls() {
  return (fetchMock.mock.calls as FetchCall[]).filter(([url]) => url === RELAY)
}

function fillForm() {
  fireEvent.change(screen.getByLabelText('Summary'), { target: { value: 'Calendar does not load' } })
  fireEvent.change(screen.getByLabelText('Description (optional)'), { target: { value: 'It spins forever.\r\nSince today.' } })
}

async function previewText() {
  const preview = await screen.findByTestId('report-diagnostics-preview')
  await waitFor(() => expect(preview.textContent).toContain('"app_version"'))
  return preview.textContent!
}

describe('Report a problem page', () => {
  beforeEach(() => {
    activity.owner.mockReset()
    activity.access.mockReset()
    activity.mailto.mockClear()
    window.history.replaceState(null, '', '/settings/report')
    state.sync.error = null
    state.sync.syncStatus = 'synced'
    state.etebase.isInitialized = true
    state.etebase.restoreBlocked = false
    state.etebase.domainLoadState = { calendar: 'loaded', contacts: 'loaded', tasks: 'loaded', notes: 'unknown' }
    state.etebase.syncEngine = {}
    state.sync.lastSyncedAt = null
    localStorage.clear()
    sessionStorage.clear()
    relayResponse = () => Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 201 }))
    fetchMock = vi.fn((url: string, init?: RequestInit) =>
      url === RELAY ? relayResponse(init) : Promise.reject(new Error(`unexpected request to ${url}`)),
    )
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('shows the disclosure, privacy link and retention before anything is sent', async () => {
    renderWithIntl(<ReportProblemPage />)
    await previewText()
    expect(
      screen.getByText(
        "Your report is sent through Cloudflare and delivered by email (via Resend) to the SilentSuite support inbox. It is not end-to-end encrypted and not linked to your account. We keep it for as long as we need it to deal with your report; to have it deleted, email support@silentsuite.io.",
        { exact: false },
      ),
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Privacy policy' })).toHaveAttribute('href', 'https://silentsuite.io/privacy#problem-reports')
  })

  it('reports the idle start-up status as unknown and keeps an observed status', async () => {
    const cases = [
      // Before restore, and after a restore that yields no account: the idle 'synced' with no engine.
      [{ syncEngine: null, syncStatus: 'synced' }, { sync_status: 'unknown', last_success: 'unknown' }],
      // Restore in progress: 'syncing' before any success means loading has not settled yet.
      [{ syncEngine: null, syncStatus: 'syncing' }, { sync_status: 'unknown', last_success: 'unknown' }],
      // Discovery failed after restore: an observed error without an engine.
      [{ syncEngine: null, syncStatus: 'error' }, { sync_status: 'error', last_success: 'unknown' }],
      // Engine running, no success recorded in this page yet.
      [{ syncEngine: {}, syncStatus: 'synced' }, { sync_status: 'synced', last_success: 'unknown' }],
    ] as const
    for (const [given, expected] of cases) {
      state.etebase.syncEngine = given.syncEngine
      state.sync.syncStatus = given.syncStatus
      const { unmount } = renderWithIntl(<ReportProblemPage />)
      expect(JSON.parse(await previewText())).toMatchObject(expected)
      unmount()
    }
  })

  it('makes no request of any kind before Send, with diagnostics on, while editing, toggling or switching kind', async () => {
    renderWithIntl(<ReportProblemPage />)
    await previewText()
    fillForm()
    fireEvent.click(screen.getByLabelText('Include diagnostic info'))
    fireEvent.click(screen.getByLabelText('Include diagnostic info'))
    fireEvent.click(screen.getByLabelText('Feature request'))
    expect(screen.getByLabelText('Include diagnostic info')).not.toBeChecked()
    fireEvent.click(screen.getByLabelText('Problem'))
    expect(screen.getByLabelText('Include diagnostic info')).toBeChecked()
    await previewText()

    expect(screen.getByLabelText('Include diagnostic info')).toBeChecked()
    expect(fetchMock).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByText('Thanks, your report was sent.')).toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(relayCalls()).toHaveLength(1)
  })

  it('sends no request at all for a feature request without diagnostics until Send', async () => {
    renderWithIntl(<ReportProblemPage />)
    fireEvent.click(screen.getByLabelText('Feature request'))
    fillForm()
    expect(fetchMock).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByText('Thanks, your report was sent.')).toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = JSON.parse(relayCalls()[0]![1]!.body as string)
    expect(body).toEqual({
      schema: 1,
      kind: 'feature',
      surface: 'web',
      summary: 'Calendar does not load',
      description: 'It spins forever.\nSince today.',
    })
  })

  it('sends the frozen diagnostics shown in the preview, byte for byte', async () => {
    renderWithIntl(<ReportProblemPage />)
    const shown = await previewText()
    expect(shown).not.toContain('build_sha')

    // Store changes after the preview is shown must not change what is sent.
    act(() => {
      state.sync.error = 'Sync initialization failed'
      state.sync.syncStatus = 'error'
    })
    fillForm()
    fireEvent.change(screen.getByLabelText('Reply email (optional)'), { target: { value: 'me@example.com' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByText('Thanks, your report was sent.')).toBeInTheDocument()

    const [[, init]] = relayCalls()
    expect(init).toMatchObject({ method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' } })
    const body = JSON.parse(init!.body as string)
    expect(formatDiagnostics(body.diagnostics)).toBe(shown)
    expect(body.diagnostics.error_codes).toEqual([])
    expect(body.contact_email).toBe('me@example.com')
  })

  it('puts the code a report link named first in the diagnostics it sends', async () => {
    window.history.replaceState(null, '', '/settings/report?code=calendar_crashed')
    state.sync.error = 'Sync failed'
    renderWithIntl(<ReportProblemPage />)
    expect(JSON.parse(await previewText()).error_codes).toEqual(['calendar_crashed', 'sync_failed'])
    fillForm()
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByText('Thanks, your report was sent.')).toBeInTheDocument()
    const [[, init]] = relayCalls()
    expect(JSON.parse(init!.body as string).diagnostics.error_codes).toEqual(['calendar_crashed', 'sync_failed'])
  })

  it('ignores a code in the URL that is not a report link code', async () => {
    for (const code of ['sync_failed', 'other', 'Private_Title', '__proto__', '']) {
      window.history.replaceState(null, '', `/settings/report?code=${encodeURIComponent(code)}`)
      const { unmount } = renderWithIntl(<ReportProblemPage />)
      expect(JSON.parse(await previewText()).error_codes).toEqual([])
      unmount()
    }
  })

  it('shows unknown values while the tab is loading and freezes the snapshot once loading has settled', async () => {
    const LOADING = 'Still loading your data. This preview updates when loading finishes.'
    const shown = () => JSON.parse(screen.getByTestId('report-diagnostics-preview').textContent!)
    state.etebase.isInitialized = false
    state.etebase.domainLoadState = { calendar: 'unknown', contacts: 'unknown', tasks: 'unknown', notes: 'unknown' }
    state.sync.syncStatus = 'syncing'
    const view = renderWithIntl(<ReportProblemPage />)
    const loading = JSON.parse(await previewText())
    expect([loading.sync_status, loading.last_success, loading.fields.domain_calendar]).toEqual(['unknown', 'unknown', 'unknown'])
    expect(screen.getByText(LOADING)).toBeInTheDocument()

    // Discovery failed: the store is initialized, but the provider still replays queued changes before
    // it publishes the error. Nothing may freeze in between.
    state.etebase.isInitialized = true
    state.etebase.domainLoadState = { calendar: 'failed', contacts: 'failed', tasks: 'failed', notes: 'unknown' }
    view.rerender(<ReportProblemPage />)
    await waitFor(() => expect(shown().fields.domain_calendar).toBe('failed'))
    expect(shown().sync_status).toBe('unknown')
    expect(screen.getByText(LOADING)).toBeInTheDocument()
    // Email and Copy at this point carry exactly what the preview shows.
    fillForm()
    const interim = screen.getByTestId('report-diagnostics-preview').textContent!
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringContaining(interim)))
    Reflect.deleteProperty(navigator, 'clipboard')
    fireEvent.click(screen.getByRole('button', { name: 'Email instead' }))
    await waitFor(() => expect(activity.mailto).toHaveBeenCalled())
    expect(formatDiagnostics((activity.mailto.mock.calls.at(-1) as unknown as [{ diagnostics: never }])[0].diagnostics)).toBe(interim)

    state.sync.syncStatus = 'error'
    view.rerender(<ReportProblemPage />)
    await waitFor(() => expect(shown().sync_status).toBe('error'))
    expect(screen.queryByText(LOADING)).toBeNull()

    // Settled: later store changes leave the preview alone.
    state.sync.syncStatus = 'synced'
    view.rerender(<ReportProblemPage />)
    const frozen = screen.getByTestId('report-diagnostics-preview').textContent!
    expect(JSON.parse(frozen).sync_status).toBe('error')

    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByText('Thanks, your report was sent.')).toBeInTheDocument()
    expect(formatDiagnostics(JSON.parse(relayCalls()[0]![1]!.body as string).diagnostics)).toBe(frozen)
  })

  it('drops the loading line when restore stops without finishing', async () => {
    const LOADING = 'Still loading your data. This preview updates when loading finishes.'
    state.etebase.isInitialized = false
    state.sync.syncStatus = 'syncing'
    const view = renderWithIntl(<ReportProblemPage />)
    await previewText()
    expect(screen.getByText(LOADING)).toBeInTheDocument()
    state.etebase.restoreBlocked = true
    view.rerender(<ReportProblemPage />)
    await waitFor(() => expect(screen.queryByText(LOADING)).toBeNull())
    expect(JSON.parse(screen.getByTestId('report-diagnostics-preview').textContent!).sync_status).toBe('unknown')
  })

  it('keeps the sync status unknown when restore is blocked after the account store initialized', async () => {
    state.etebase.restoreBlocked = true
    state.sync.syncStatus = 'synced'
    renderWithIntl(<ReportProblemPage />)
    const shown = JSON.parse(await previewText())
    expect(shown.sync_status).toBe('unknown')
    expect(screen.queryByText('Still loading your data. This preview updates when loading finishes.')).toBeNull()
  })

  it('shows the unknown-outcome message after a timeout and makes exactly one request', async () => {
    relayResponse = (init) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
      })
    renderWithIntl(<ReportProblemPage />)
    await previewText()
    fillForm()
    const send = screen.getByRole('button', { name: 'Send' })
    fireEvent.click(send)
    fireEvent.click(send)

    expect(await screen.findByRole('alert')).toHaveTextContent("We couldn't confirm your report was sent.")
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Email instead' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Copy' })).toBeEnabled()

    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(relayCalls()).toHaveLength(1)
  })

  it.each([502, 503])('treats a %i relay response as unconfirmed with Email and Copy, without retrying', async (status) => {
    relayResponse = () => Promise.resolve(new Response('{}', { status }))
    renderWithIntl(<ReportProblemPage />)
    await previewText()
    fillForm()
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByRole('alert')).toHaveTextContent("We couldn't confirm your report was sent.")
    expect(screen.getByRole('button', { name: 'Email instead' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy' })).toBeEnabled()
    expect(relayCalls()).toHaveLength(1)
  })
})

describe('recent activity on the report form', () => {
  const row = { hours_ago: 1, code: 'contacts_load_failed', app_version: '0.5.21-beta.2', count: 2 }
  const log = { version: 1, entries: [row] }
  const recent = { log, history: [], clearedAt: 0, asOfHour: Math.floor(Date.now() / 3_600_000) }
  const owner = { isCurrent: vi.fn() }
  const clipboard = vi.fn()
  beforeEach(() => {
    window.history.replaceState(null, '', '/settings/report?reason=domain&domains=contacts')
    owner.isCurrent.mockReturnValue(true)
    activity.owner.mockReturnValue(owner)
    activity.access.mockReset().mockResolvedValue(recent)
    activity.selected.mockReset()
    activity.mailto.mockClear()
    fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 400 }))
    vi.stubGlobal('fetch', fetchMock)
    clipboard.mockClear()
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: clipboard } })
  })
  afterEach(() => {
    Reflect.deleteProperty(navigator, 'clipboard')
    vi.unstubAllGlobals()
    window.history.replaceState(null, '', '/settings/report')
  })
  async function showReport() {
    renderWithIntl(<ReportProblemPage />)
    const preview = await screen.findByLabelText('Activity log that will be included')
    expect(JSON.parse(preview.textContent!)).toEqual(log)
    expect(screen.getByLabelText('Summary')).toHaveValue('My contacts could not be loaded')
    expect(screen.getByLabelText('Problem')).toBeChecked()
    fireEvent.change(screen.getByLabelText('Description (optional)'), { target: { value: 'Cannot load.' } })
  }
  it('uses one preview for Send, Copy and Email, including after an old relay rejects the field', async () => {
    await showReport()
    activity.access.mockResolvedValue({ ...recent, log: { version: 1, entries: [] } })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(activity.mailto).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByRole('alert')).toHaveTextContent("We couldn't confirm")
    expect(JSON.parse(relayCalls()[0]![1]!.body as string).activity_log).toEqual(log)
    fireEvent.click(screen.getByRole('button', { name: 'Email instead' }))
    await waitFor(() => expect(activity.mailto).toHaveBeenCalledWith(expect.objectContaining({ activity_log: log })))
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    await waitFor(() => expect(clipboard).toHaveBeenCalledWith(expect.stringContaining(JSON.stringify(log, null, 2))))
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
  it('blocks all three handoffs after the owner changes', async () => {
    await showReport()
    owner.isCurrent.mockReturnValue(false)
    for (const name of ['Copy', 'Email instead', 'Send']) fireEvent.click(screen.getByRole('button', { name }))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(clipboard).not.toHaveBeenCalled()
    expect(activity.mailto).not.toHaveBeenCalled()
    expect(screen.queryByLabelText('Activity log that will be included')).toBeNull()
  })
  it('preserves the preview on a failed clear and removes it after a successful clear', async () => {
    await showReport()
    const clear = screen.getByRole('button', { name: 'Clear log' })
    activity.access.mockRejectedValueOnce(new Error('storage unavailable'))
    fireEvent.click(clear)
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t clear')
    expect(screen.getByLabelText('Activity log that will be included')).toBeInTheDocument()
    activity.access.mockResolvedValueOnce({ ...recent, log: { version: 1, entries: [] } })
    fireEvent.click(clear)
    expect(await screen.findByText('Activity log cleared.')).toBeInTheDocument()
    expect(screen.getByLabelText('Include recent activity log (0 entries)')).toBeDisabled()
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('names one failed list and falls back for several or unknown names', async () => {
    for (const [query, summary] of [
      ['domains=calendar', 'My calendar could not be loaded'],
      ['domains=calendar,tasks', 'Some of my data could not be loaded'],
      ['domains=Private_Meeting,notes', 'My notes could not be loaded'],
      ['', 'Some of my data could not be loaded'],
    ] as const) {
      window.history.replaceState(null, '', `/settings/report?reason=domain&${query}`)
      const { unmount } = renderWithIntl(<ReportProblemPage />)
      expect(screen.getByLabelText('Summary')).toHaveValue(summary)
      await screen.findByLabelText('Activity log that will be included')
      unmount()
    }
  })
  it('sends a guided report with the prefilled summary and no typed description', async () => {
    renderWithIntl(<ReportProblemPage />)
    await screen.findByLabelText('Activity log that will be included')
    expect(screen.getByLabelText('Summary')).toHaveValue('My contacts could not be loaded')
    expect(screen.getByLabelText('Description (optional)')).toHaveValue('')
    const send = screen.getByRole('button', { name: 'Send' })
    await waitFor(() => expect(send).toBeEnabled())
    fireEvent.click(send)
    await screen.findByRole('alert')
    expect(relayCalls()).toHaveLength(1)
    const body = JSON.parse(relayCalls()[0]![1]!.body as string)
    expect(body).toMatchObject({ kind: 'problem', summary: 'My contacts could not be loaded', description: NO_DESCRIPTION, activity_log: log })
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    await waitFor(() => expect(clipboard).toHaveBeenCalledWith(expect.stringContaining(`Description:\n${NO_DESCRIPTION}`)))
  })
  it('keeps Send usable when device storage is unavailable', async () => {
    activity.access.mockRejectedValueOnce(new Error('denied'))
    renderWithIntl(<ReportProblemPage />)
    expect(await screen.findByText('The activity log is unavailable in this browser.')).toBeInTheDocument()
    fillForm()
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(JSON.parse(relayCalls()[0]![1]!.body as string)).not.toHaveProperty('activity_log'))
  })
  it('counts included sync details when there are no activity log rows', async () => {
    const failure = { kind: 'failed', hours_ago: 1, stage: 'apply', reason: 'apply_failed', service: 'notes' }
    const recovery = { kind: 'recovered', hours_ago: 0, stage: 'apply', service: 'notes', count: 1 }
    activity.selected.mockReturnValue(failure)
    activity.access.mockResolvedValue({ ...recent, log: { version: 1, entries: [] }, history: [recovery] })

    renderWithIntl(<ReportProblemPage />)
    const checkbox = await screen.findByRole('checkbox', { name: 'Include recent activity log (2 entries)' })
    expect(checkbox).toBeChecked()
    expect(screen.getByLabelText('Activity log that will be included')).toHaveTextContent('apply_failed')
    fireEvent.click(checkbox)
    expect(checkbox).not.toBeChecked()
    expect(screen.queryByLabelText('Activity log that will be included')).toBeNull()
  })

  it('freezes the selected failure, copies it after a legacy rejection and sends again only after opt-out', async () => {
    const failure = { kind: 'failed', hours_ago: 0, stage: 'apply', reason: 'apply_failed', service: 'notes' }
    activity.selected.mockReturnValue(failure)
    const recovered = { kind: 'recovered', hours_ago: 0, stage: 'apply', service: 'notes', count: 1 }
    activity.access.mockResolvedValue({ ...recent, history: [recovered] })
    fetchMock.mockResolvedValueOnce(new Response('{"ok":false,"error":"invalid"}', { status: 400 }))
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 201 }))

    renderWithIntl(<ReportProblemPage />)
    const preview = await screen.findByLabelText('Activity log that will be included')
    const expected = { version: 1, failure, history: [recovered] }
    expect(preview.textContent).toContain(JSON.stringify(expected, null, 2))
    activity.access.mockResolvedValue(recent)

    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByText(/This service rejected the report format/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    expect(JSON.parse(relayCalls()[0]![1]!.body as string).sync_context).toEqual(expected)
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    await waitFor(() => expect(clipboard).toHaveBeenCalledWith(expect.stringContaining(JSON.stringify(expected, null, 2))))
    expect(relayCalls()).toHaveLength(1)

    fireEvent.click(screen.getByLabelText(/Include recent activity log/))
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByText('Thanks, your report was sent.')).toBeInTheDocument()
    const legacy = JSON.parse(relayCalls()[1]![1]!.body as string)
    expect(legacy).not.toHaveProperty('sync_context')
    expect(legacy).not.toHaveProperty('activity_log')
  })

  it('refreshes a loading preview that settled while an old relay was rejecting the activity field', async () => {
    const LOADING = 'Still loading your data. This preview updates when loading finishes.'
    const shown = () => JSON.parse(screen.getByTestId('report-diagnostics-preview').textContent!)
    state.etebase.isInitialized = false
    state.sync.syncStatus = 'syncing'
    let answer!: () => void
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => {
      answer = () => resolve(new Response('{"ok":false,"error":"invalid"}', { status: 400 }))
    }))
    try {
      const view = renderWithIntl(<ReportProblemPage />)
      await screen.findByLabelText('Activity log that will be included')
      expect(screen.getByText(LOADING)).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
      await waitFor(() => expect(relayCalls()).toHaveLength(1))
      // Loading settles while the request is out; the form is not editing, so nothing changes yet.
      state.etebase.isInitialized = true
      state.sync.syncStatus = 'error'
      view.rerender(<ReportProblemPage />)
      await act(async () => answer())
      expect(await screen.findByText(/This service rejected the report format/)).toBeInTheDocument()
      await waitFor(() => expect(shown().sync_status).toBe('error'))
      expect(screen.queryByText(LOADING)).toBeNull()
    } finally {
      state.etebase.isInitialized = true
      state.sync.syncStatus = 'synced'
    }
  })

  it('leaves activity unchecked for ordinary entry and feature requests', async () => {
    window.history.replaceState(null, '', '/settings/report?reason=private-value')
    renderWithIntl(<ReportProblemPage />)
    const box = await screen.findByLabelText('Include recent activity log (1 entry)')
    expect(box).not.toBeChecked()
    expect(screen.getByLabelText('Summary')).toHaveValue('')
    fireEvent.click(box)
    fireEvent.click(screen.getByLabelText('Feature request'))
    expect(box).not.toBeChecked()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('preselects the kind from the feedback card link', async () => {
    window.history.replaceState(null, '', '/settings/report?kind=feature')
    renderWithIntl(<ReportProblemPage />)
    await waitFor(() => expect(screen.getByLabelText('Feature request')).toBeChecked())
    expect(screen.getByLabelText('Include diagnostic info')).not.toBeChecked()

    cleanup()
    window.history.replaceState(null, '', '/settings/report?kind=problem')
    renderWithIntl(<ReportProblemPage />)
    expect(screen.getByLabelText('Problem')).toBeChecked()
    expect(screen.getByLabelText('Include diagnostic info')).toBeChecked()
  })
})
