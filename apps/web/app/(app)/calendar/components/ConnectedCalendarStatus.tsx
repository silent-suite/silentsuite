'use client'

import { useState } from 'react'
import { ReportFailureLink } from '@/app/components/report-failure-link'
import { useLocale, useTranslations } from 'next-intl'
import { useConnectedCalendars, resolveConnectedConflict, toggleConnectedVisibility, type Proposal } from '@/app/stores/connected-calendars'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { useAuthStore } from '@/app/stores/use-auth-store'
import type { TemporalValue } from '@silentsuite/core'
import { formatLocale } from '@/app/lib/date'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'

function display(value: string | TemporalValue | null, empty: string) {
  if (value === null) return empty
  if (typeof value === 'string') return value
  return value.form === 'tzid' ? value.value + ' ' + value.tzid : value.value
}

// Message keys under CalendarViewsConnected.states.
const states = {
  queued: 'queued', conflict: 'conflict', denied: 'denied',
  unsupported: 'unsupported', 'needs-confirmation': 'needsConfirmation', applied: 'applied', discarded: 'discarded',
} as const

function PendingChange({ proposal, title, paused }: { proposal: Proposal; title: string; paused: boolean }) {
  const t = useTranslations('CalendarViewsConnected')
  const show = (value: string | TemporalValue | null) => display(value, t('empty'))
  const { body, reviewed } = proposal
  const canWrite = useAuthStore(s => s.canWrite())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  async function resolve(apply: boolean) {
    const epoch = getAccountEpoch()
    setBusy(true)
    setError(false)
    try { await resolveConnectedConflict(proposal, apply) } catch {
      if (isCurrentAccountEpoch(epoch)) setError(true)
    } finally { if (isCurrentAccountEpoch(epoch)) setBusy(false) }
  }
  const decidable = canWrite && !paused && !proposal.local && ['conflict', 'unsupported', 'denied'].includes(body.state)
  return (
    <li>
      <span>{title} · {t(`actions.${body.action}`)} · {paused || proposal.held ? t('paused') : proposal.local ? t('savedOnDevice') : t(`states.${states[body.state]}`)}</span>
      {body.state !== 'queued' && body.changes.map(change => {
        const current = reviewed?.changes.find(c => c.field === change.field)
        return <p key={change.field}>{t(`fields.${change.field}`)} · {t('proposed', { value: show(change.after) })}
          {reviewed && <> · {t('provider', { value: show(current ? current.before : change.after) })}</>}</p>
      })}
      {body.componentKey.recurrenceId && <p>{t('occurrence', { value: show(body.componentKey.recurrenceId) })}</p>}
      {decidable && <div className="flex gap-3">
        <button type="button" className="underline" disabled={busy} onClick={() => void resolve(false)}>{t('keepProvider')}</button>
        {reviewed && <button type="button" className="underline" disabled={busy} onClick={() => void resolve(true)}>{t('applyMine')}</button>}
      </div>}
      {error && <p role="alert">{t('resolveError')}</p>}
      {error && <ReportFailureLink code="event_save_failed" />}
    </li>
  )
}

export function ConnectedCalendarStatus() {
  const t = useTranslations('CalendarViewsConnected')
  const locale = useLocale()
  const hour12 = usePreferencesStore((s) => s.timeFormat) !== '24h'
  const { calendars, proposals, events, unavailable } = useConnectedCalendars()
  if (!calendars.length && !unavailable) return null
  return <section aria-label={t('label')} className="space-y-1 px-1 text-sm">
    {unavailable && <p role="status">{t('unavailable')}</p>}
    {calendars.map(calendar => {
      const changes = proposals.filter(p => p.calendarId === calendar.id)
      return <div key={calendar.id}>
        <label><input type="checkbox" checked={calendar.visible} onChange={() => toggleConnectedVisibility(calendar.id)} /> {calendar.name}</label>
        <span className="ml-2 text-[rgb(var(--muted))]">{calendar.control.state === 'active'
          ? calendar.control.lastConfirmedExchange ? t('lastConfirmed', { date: new Date(calendar.control.lastConfirmedExchange).toLocaleString(formatLocale(locale), { hour12 }) }) : t('awaitingFirst')
          : t(`controlStates.${calendar.control.state}`)}</span>
        {changes.length > 0 && <ul>{changes.map(p => <PendingChange key={p.uid} proposal={p}
          title={events.find(e => e.id === calendar.id + ':' + p.body.eventUid)?.title || p.body.componentKey.uid}
          paused={p.body.epoch !== calendar.control.epoch || calendar.control.state !== 'active'} />)}</ul>}
      </div>
    })}
  </section>
}
