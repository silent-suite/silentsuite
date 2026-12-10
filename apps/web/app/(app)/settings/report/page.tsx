'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button, Input } from '@silentsuite/ui'
import { accessReportActivity, type ActivityOwner } from '@/app/lib/data-cache'
import { activityOwner, snapshotReportFailure, takeReportSelection } from '@/app/lib/sync-activity'
import { ACTIVITY_DOMAINS } from '@/app/lib/activity-log'
import type { WebSyncContext } from '@/app/lib/web-sync-context'
import { DISPLAY_VERSION, MS_PER_HOUR } from '@/app/lib/constants'
import { isCustomServer, isSelfHosted } from '@/app/lib/self-hosted'
import { readRestoreDiagnostics } from '@/app/lib/sync-restore-diagnostics'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import {
  DESCRIPTION_MAX_CHARS,
  PRIVACY_POLICY_URL,
  REPORT_RELAY_URL,
  REPORT_SEND_TIMEOUT_MS,
  SUMMARY_MAX_CHARS,
  SUPPORT_EMAIL,
  buildProblemReport,
  buildWebDiagnostics,
  codePoints,
  formatDiagnostics,
  formatReportText,
  reportLinkCode,
  reportMailtoHref,
  type ReportKind,
  type ReportLinkCode,
  type WebDiagnostics,
} from '@/app/lib/problem-report'

function storedServerIsCustom(): boolean {
  if (isSelfHosted) return true
  try {
    return isCustomServer(window.localStorage.getItem('silentsuite-server-url') ?? undefined)
  } catch {
    return false
  }
}

/**
 * Loading has settled once restore stopped, or the account loaded and the sync provider published
 * a status other than "syncing" (after a failed discovery it first replays queued changes). A later
 * routine poll shows "syncing" too, but by then a sync has succeeded in this tab.
 */
function loadSettled(): boolean {
  const etebase = useEtebaseStore.getState()
  const sync = useSyncStore.getState()
  return etebase.restoreBlocked || (etebase.isInitialized && (sync.syncStatus !== 'syncing' || sync.lastSyncedAt != null))
}

/** Reads the current store values once; the result is frozen for the preview and the send. */
function collectDiagnostics(linkCode: ReportLinkCode | undefined): WebDiagnostics {
  const sync = useSyncStore.getState()
  return buildWebDiagnostics({
    appVersion: DISPLAY_VERSION,
    userAgent: typeof navigator === 'undefined' ? undefined : navigator.userAgent,
    customServer: storedServerIsCustom(),
    isOnline: sync.isOnline,
    // A blocked restore ends loading, but the sync status it leaves behind describes no account.
    initialized: useEtebaseStore.getState().isInitialized && !useEtebaseStore.getState().restoreBlocked && loadSettled(),
    syncStatus: sync.syncStatus,
    syncError: sync.error,
    lastSyncedAt: sync.lastSyncedAt,
    domainLoadState: useEtebaseStore.getState().domainLoadState,
    syncRunning: !!useEtebaseStore.getState().syncEngine,
    restoreSnapshot: readRestoreDiagnostics(),
    nowMs: Date.now(),
    linkCode,
  })
}

type SendState = 'editing' | 'sending' | 'sent' | 'unconfirmed'

const CLEAR_CHANNEL = 'silentsuite-report-log-cleared'

const fieldClass =
  'w-full rounded-md border border-[rgb(var(--border))] bg-transparent px-3 py-2 text-sm text-[rgb(var(--foreground))] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-teal-500'

export default function ReportProblemPage() {
  const t = useTranslations('SettingsReport')
  const [kind, setKind] = useState<ReportKind>('problem')
  const [summary, setSummary] = useState('')
  const [description, setDescription] = useState('')
  const [contactEmail, setContactEmail] = useState('')
  const [includeDiagnostics, setIncludeDiagnostics] = useState(true)
  const [diagnostics, setDiagnostics] = useState<WebDiagnostics | null>(null)
  const [activity, setActivity] = useState<(Awaited<ReturnType<typeof accessReportActivity>> & { owner: ActivityOwner; failure?: WebSyncContext['failure'] }) | null>(null)
  const [includeActivity, setIncludeActivity] = useState(false)
  const [activityStatus, setActivityStatus] = useState<'loading' | 'ready' | 'unavailable' | 'clearing' | 'cleared' | 'clearFailed'>('loading')
  const accountFingerprint = useEtebaseStore(s => s.accountFingerprint)
  const initialized = useEtebaseStore(s => s.isInitialized)
  const guided = useRef(false)
  const failureSelection = useRef<ReturnType<typeof takeReportSelection>>(undefined)
  const [legacyOnly, setLegacyOnly] = useState(false)
  const formOwner = useRef<ActivityOwner | null>(null)
  const loadedOwner = useRef<ActivityOwner | null>(null)
  const [sendState, setSendState] = useState<SendState>('editing')
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  const sendStarted = useRef(false)
  const clearRevision = useRef(0)
  // True while the shown snapshot was taken before loading settled: it then follows the stores until
  // loading settles, and stays frozen from then on.
  const [snapshotLoading, setSnapshotLoading] = useState(false)
  // The code an error screen's or failed action's link named; read once from the URL.
  const linkCode = useRef<ReportLinkCode | undefined>(undefined)
  const takeSnapshot = () => {
    setSnapshotLoading(!loadSettled())
    return collectDiagnostics(linkCode.current)
  }
  const restoreBlocked = useEtebaseStore(s => s.restoreBlocked)
  const domainLoadState = useEtebaseStore(s => s.domainLoadState)
  const syncStatus = useSyncStore(s => s.syncStatus)
  const lastSyncedAt = useSyncStore(s => s.lastSyncedAt)

  // Built from local state only (no network). Frozen when the preview is shown; Send uses it unchanged.
  // Collected after mount because the stores and storage exist only in the browser.
  useEffect(() => {
    linkCode.current = reportLinkCode(new URLSearchParams(window.location.search).get('code'))
    setDiagnostics(takeSnapshot())
    const params = new URLSearchParams(window.location.search)
    if (params.get('kind') === 'feature') chooseKind('feature')
    const reason = params.get('reason')
    if (reason === 'sync' || reason === 'domain') {
      guided.current = true
      failureSelection.current ??= takeReportSelection(reason)
      if (reason === 'sync') setSummary(t('summarySync'))
      else {
        // The banner link names the failed lists; only known names are used.
        const named = new URLSearchParams(window.location.search).get('domains')?.split(',') ?? []
        const domains = ACTIVITY_DOMAINS.filter(domain => named.includes(domain))
        setSummary(t('summaryDomain', { domain: domains.length === 1 ? domains[0]! : 'several' }))
      }
    }
    // A locale change must not replace the user's edited summary.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (loadedOwner.current?.isCurrent()) return
    let active = true
    const owner = activityOwner()
    setActivity(null)
    setIncludeActivity(false)
    if (!owner) {
      setActivityStatus('unavailable')
      return
    }
    formOwner.current ??= owner
    setActivityStatus('loading')
    void accessReportActivity(owner).then(recent => {
      if (!active || !owner.isCurrent()) return
      loadedOwner.current = owner
      const failure = snapshotReportFailure(failureSelection.current, owner, recent.clearedAt)
      failureSelection.current = undefined
      setActivity({ owner, ...recent, failure })
      setIncludeActivity(guided.current && Boolean(failure || recent.history.length || recent.log.entries.length))
      guided.current = false
      setActivityStatus('ready')
    }).catch(() => { if (active) setActivityStatus('unavailable') })
    return () => { active = false }
  }, [accountFingerprint, initialized])

  useEffect(() => {
    if (!activity || typeof BroadcastChannel === 'undefined') return
    let channel: BroadcastChannel
    try {
      channel = new BroadcastChannel(CLEAR_CHANNEL)
    } catch {
      return
    }
    let closed = false
    channel.onmessage = async () => {
      try {
        const { clearedAt } = await accessReportActivity(activity.owner)
        if (clearedAt === activity.clearedAt) return
      } catch {
        // Ownership or storage changed.
      }
      if (closed) return
      setActivity(current => current === activity ? null : current)
      if (loadedOwner.current === activity.owner) {
        setIncludeActivity(false)
        setActivityStatus('unavailable')
      }
    }
    return () => { closed = true; channel.close() }
  }, [activity])

  const clearActivity = async () => {
    if (!activity || !activity.owner.isCurrent()) return
    clearRevision.current++
    setActivityStatus('clearing')
    try {
      const cleared = await accessReportActivity(activity.owner, 'clear')
      if (!activity.owner.isCurrent()) return
      setActivity({ owner: activity.owner, ...cleared })
      setIncludeActivity(false)
      setActivityStatus('cleared')
      if (typeof BroadcastChannel !== 'undefined') {
        try {
          const channel = new BroadcastChannel(CLEAR_CHANNEL)
          channel.postMessage(null)
          channel.close()
        } catch {
          // Other tabs also check the clear watermark before sharing.
        }
      }
    } catch {
      if (activity.owner.isCurrent()) setActivityStatus('clearFailed')
    }
  }

  // A snapshot taken while this tab was still loading holds only defaults. Take it again as loading
  // progresses; the preview still shows exactly what Send, Email and Copy use.
  useEffect(() => {
    if (!snapshotLoading || !includeDiagnostics || sendState !== 'editing') return
    setDiagnostics(takeSnapshot())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialized, restoreBlocked, domainLoadState, syncStatus, lastSyncedAt, sendState])

  const setInclude = (on: boolean) => {
    setIncludeDiagnostics(on)
    setDiagnostics(on ? takeSnapshot() : null)
  }

  const syncContext = useMemo<WebSyncContext | undefined>(() => {
    if (kind !== 'problem' || !activity || (!activity.failure && !activity.history.length)) return
    return {
      version: 1,
      ...(activity.failure && { failure: activity.failure }),
      ...(activity.history.length > 0 && { history: activity.history }),
    }
  }, [activity, kind])
  const report = useMemo(
    () => buildProblemReport({ kind, summary, description, contactEmail,
      syncContext: includeActivity ? syncContext : undefined,
      activityLog: includeActivity ? activity?.log : null,
      diagnostics: includeDiagnostics ? diagnostics : null }),
    [kind, summary, description, contactEmail, includeDiagnostics, diagnostics, activity, includeActivity, syncContext],
  )
  // Before the mount effect runs, nothing can be sent, emailed or copied.
  const shareReady = !!report.payload && activityStatus !== 'loading' && activityStatus !== 'clearing' &&
    (!includeDiagnostics || diagnostics !== null)
  const ready = shareReady && report.ok && (!legacyOnly || !includeActivity)
  const locked = sendState !== 'editing'

  const chooseKind = (next: ReportKind) => {
    setKind(next)
    if (next === 'feature') {
      guided.current = false
      setIncludeActivity(false)
    }
    setInclude(next === 'problem')
  }

  const canShare = async () => {
    if (!shareReady) return false
    if (!formOwner.current || formOwner.current.isCurrent()) {
      if (!includeActivity || !activity) return true
      const revision = clearRevision.current
      try {
        const { clearedAt } = await accessReportActivity(activity.owner)
        if (revision !== clearRevision.current) return false
        const age = Math.floor(Date.now() / MS_PER_HOUR) - activity.asOfHour
        const rows = [...activity.log.entries, ...(syncContext?.history ?? []),
          ...(syncContext?.failure ? [syncContext.failure] : [])]
        if (activity.owner.isCurrent() && clearedAt === activity.clearedAt && age >= 0 &&
            rows.every(row => age + row.hours_ago < 168)) return true
      } catch {
        // The preview is unusable once ownership or storage can no longer be proved.
      }
    }
    setActivity(null)
    setIncludeActivity(false)
    setActivityStatus('unavailable')
    return false
  }

  const send = async () => {
    if (!ready || !report.ok || !await canShare() || sendStarted.current) return
    // Only a confirmed validation rejection permits another explicit Send.
    sendStarted.current = true
    setSendState('sending')
    const controller = new AbortController()
    const timer = window.setTimeout(() => controller.abort(), REPORT_SEND_TIMEOUT_MS)
    try {
      const response = await fetch(REPORT_RELAY_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: report.body,
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        signal: controller.signal,
      })
      const rejection = response.status === 400 && (report.payload.activity_log || report.payload.sync_context)
        ? await response.json() : null
      if (rejection?.ok === false && rejection.error === 'invalid') {
        sendStarted.current = false
        setLegacyOnly(true)
        setSendState('editing')
      } else {
        setSendState(response.status === 201 ? 'sent' : 'unconfirmed')
      }
    } catch {
      setSendState('unconfirmed')
    } finally {
      window.clearTimeout(timer)
    }
  }

  const copy = async () => {
    if (!report.payload || !await canShare()) return
    try {
      if (!navigator.clipboard) throw new Error('Clipboard API unavailable')
      await navigator.clipboard.writeText(formatReportText(report.payload))
      setCopyStatus('copied')
    } catch {
      setCopyStatus('failed')
    }
    window.setTimeout(() => setCopyStatus('idle'), 2000)
  }

  const fieldError = (problem: string | undefined) =>
    problem === 'too_long' ? t('errors.tooLong') : problem === 'control_chars' ? t('errors.controlChars') : problem === 'invalid' ? t('errors.email') : null
  const errors = report.ok ? {} : report.errors
  const activityCount = (activity?.log.entries.length ?? 0) + (syncContext?.history?.length ?? 0) + (syncContext?.failure ? 1 : 0)
  const hasActivity = activityCount > 0
  const summaryError = fieldError(errors.summary)
  const descriptionError = fieldError(errors.description)
  const emailError = fieldError(errors.contactEmail)

  if (sendState === 'sent') {
    return (
      <section className="rounded-lg border border-[rgb(var(--border))] p-4">
        <p role="status" className="text-sm text-[rgb(var(--foreground))]">{t('sent')}</p>
      </section>
    )
  }

  const emailAndCopy = (
    <>
      <Button type="button" variant="secondary" size="sm" className="max-md:min-h-[44px]" disabled={!shareReady}
        onClick={async () => {
          if (report.payload && await canShare()) window.location.assign(reportMailtoHref(report.payload))
        }}>
        {t('emailInstead')}
      </Button>
      <Button type="button" variant="secondary" size="sm" className="max-md:min-h-[44px]" disabled={!shareReady} onClick={copy}>
        {copyStatus === 'copied' ? t('copied') : copyStatus === 'failed' ? t('copyFailed') : t('copy')}
      </Button>
    </>
  )

  return (
    <section className="rounded-lg border border-[rgb(var(--border))] p-4 space-y-5">
      <div className="space-y-1">
        <h2 className="text-sm font-semibold text-[rgb(var(--foreground))]">{t('title')}</h2>
        <p className="text-xs text-[rgb(var(--muted))]">{t('intro')}</p>
      </div>

      <fieldset disabled={locked} className="space-y-5">
        <fieldset className="space-y-2">
          <legend className="text-xs text-[rgb(var(--muted))]">{t('kindLabel')}</legend>
          <div className="flex flex-wrap gap-4">
            {(['problem', 'feature'] as const).map((value) => (
              <label key={value} className="flex min-h-11 items-center gap-2 text-sm text-[rgb(var(--foreground))]">
                <input
                  type="radio"
                  name="report-kind"
                  checked={kind === value}
                  onChange={() => chooseKind(value)}
                  className="accent-emerald-500"
                />
                {value === 'problem' ? t('kindProblem') : t('kindFeature')}
              </label>
            ))}
          </div>
        </fieldset>

        <div className="space-y-1">
          <label htmlFor="report-summary" className="text-xs text-[rgb(var(--muted))]">{t('summaryLabel')}</label>
          <Input
            id="report-summary"
            value={summary}
            onChange={(event) => setSummary(event.target.value)}
            aria-invalid={summaryError ? true : undefined}
            className="text-[rgb(var(--foreground))]"
          />
          <p className="text-xs text-[rgb(var(--muted))]">
            {summaryError ?? t('counter', { count: codePoints(summary), max: SUMMARY_MAX_CHARS })}
          </p>
        </div>

        <div className="space-y-1">
          <label htmlFor="report-description" className="text-xs text-[rgb(var(--muted))]">{t('descriptionLabel')}</label>
          <textarea
            id="report-description"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            rows={6}
            aria-invalid={descriptionError ? true : undefined}
            className={`${fieldClass} resize-y`}
          />
          <p className="text-xs text-[rgb(var(--muted))]">
            {descriptionError ?? t('counter', { count: codePoints(description), max: DESCRIPTION_MAX_CHARS })}
          </p>
        </div>

        <div className="space-y-1">
          <label htmlFor="report-email" className="text-xs text-[rgb(var(--muted))]">{t('emailLabel')}</label>
          <Input
            id="report-email"
            type="email"
            autoComplete="email"
            value={contactEmail}
            onChange={(event) => setContactEmail(event.target.value)}
            aria-invalid={emailError ? true : undefined}
            className="text-[rgb(var(--foreground))]"
          />
          <p className="text-xs text-[rgb(var(--muted))]">{emailError ?? t(contactEmail ? 'replyIncluded' : 'emailHint')}</p>
        </div>

        <div className="space-y-2">
          <label className="flex min-h-11 items-center gap-2 text-sm text-[rgb(var(--foreground))]">
            <input
              type="checkbox"
              checked={includeDiagnostics}
              onChange={(event) => setInclude(event.target.checked)}
              className="h-4 w-4 rounded border-[rgb(var(--border))] accent-emerald-500"
            />
            {t('includeDiagnostics')}
          </label>
          {includeDiagnostics && diagnostics && (
            <div className="space-y-1">
              <p className="text-xs text-[rgb(var(--muted))]">{t('previewHint')}</p>
              {snapshotLoading && <p className="text-xs text-[rgb(var(--muted))]">{t('previewLoading')}</p>}
              <pre
                aria-label={t('previewLabel')}
                data-testid="report-diagnostics-preview"
                className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-3 font-mono text-xs text-[rgb(var(--foreground))]"
              >
                {formatDiagnostics(diagnostics)}
              </pre>
            </div>
          )}
        </div>
        <div className="space-y-2">
          <label className="flex min-h-11 items-center gap-2 text-sm">
            <input type="checkbox" checked={includeActivity}
              disabled={!hasActivity || activityStatus === 'clearing'}
              onChange={event => setIncludeActivity(event.target.checked)} />
            {t('includeActivity', { count: activityCount })}
          </label>
          <p className="text-xs">{t('timestampHint')}</p>
          {includeActivity && activity && (
            <div>
              <p id="activity-preview-label" className="text-xs">{t('activityPreview')}</p>
              <pre aria-labelledby="activity-preview-label" className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs">
                {activity.log.entries.length > 0 && JSON.stringify(activity.log, null, 2)}
                {syncContext && <>{activity.log.entries.length > 0 && '\n\n'}{JSON.stringify(syncContext, null, 2)}</>}
              </pre>
            </div>
          )}
          <Button type="button" size="sm" variant="secondary" onClick={clearActivity}
            disabled={!hasActivity || activityStatus === 'clearing'}>{t('clearLog')}</Button>
          {activityStatus === 'unavailable' && <p role="status">{t('logUnavailable')}</p>}
          {activityStatus === 'cleared' && <p role="status">{t('logCleared')}</p>}
          {activityStatus === 'clearFailed' && <p role="alert">{t('logClearFailed')}</p>}
        </div>
        {errors.body && <p role="alert">{t('reportTooLarge')}</p>}
      </fieldset>

      <p className="text-xs text-[rgb(var(--muted))]">
        {t('disclosure', { email: SUPPORT_EMAIL })}{' '}
        <a href={PRIVACY_POLICY_URL} target="_blank" rel="noopener noreferrer" className="underline">
          {t('privacyLink')}
        </a>
      </p>

      {legacyOnly && includeActivity && <p role="alert">{t('unsupportedActivity')}</p>}
      {sendState === 'unconfirmed' && (
        <p role="alert" className="text-sm text-amber-700 dark:text-amber-400">{t('unconfirmed')}</p>
      )}

      <div className="flex flex-wrap gap-2">
        {sendState !== 'unconfirmed' && (
          <Button type="button" size="sm" className="max-md:min-h-[44px]" disabled={!ready || locked} onClick={send}>
            {sendState === 'sending' ? t('sending') : t('send')}
          </Button>
        )}
        {emailAndCopy}
      </div>
    </section>
  )
}
