'use client'

import { useState } from 'react'
import { useConnectedCalendars, resolveConnectedConflict, toggleConnectedVisibility, type Proposal } from '@/app/stores/connected-calendars'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { useAuthStore } from '@/app/stores/use-auth-store'
import type { TemporalValue } from '@silentsuite/core'

function display(value: string | TemporalValue | null) {
  if (value === null) return '(empty)'
  if (typeof value === 'string') return value
  return value.form === 'tzid' ? value.value + ' ' + value.tzid : value.value
}

const states = {
  queued: 'Waiting for provider', conflict: 'Conflict', denied: 'Permission denied',
  unsupported: 'Unsupported change', 'needs-confirmation': 'Needs confirmation', applied: 'Confirmed', discarded: 'Discarded',
}
const fields = { SUMMARY: 'Title', LOCATION: 'Location', DESCRIPTION: 'Notes', DTSTART: 'Start', DTEND: 'End' }

function PendingChange({ proposal, title, paused }: { proposal: Proposal; title: string; paused: boolean }) {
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
      <span>{title} · {body.action} · {paused || proposal.held ? 'Paused' : proposal.local ? 'Saved on this device' : states[body.state]}</span>
      {body.state !== 'queued' && body.changes.map(change => {
        const current = reviewed?.changes.find(c => c.field === change.field)
        return <p key={change.field}>{fields[change.field]} · Proposed {display(change.after)}
          {reviewed && <> · Provider {display(current ? current.before : change.after)}</>}</p>
      })}
      {body.componentKey.recurrenceId && <p>Occurrence {display(body.componentKey.recurrenceId)}</p>}
      {decidable && <div className="flex gap-3">
        <button type="button" className="underline" disabled={busy} onClick={() => void resolve(false)}>Keep provider version</button>
        {reviewed && <button type="button" className="underline" disabled={busy} onClick={() => void resolve(true)}>Apply my change</button>}
      </div>}
      {error && <p role="alert">Could not confirm this choice. Sync and review the current provider version.</p>}
    </li>
  )
}

export function ConnectedCalendarStatus() {
  const { calendars, proposals, events, unavailable } = useConnectedCalendars()
  if (!calendars.length && !unavailable) return null
  return <section aria-label="Connected calendars" className="space-y-1 px-1 text-sm">
    {unavailable && <p role="status">Connected calendars could not be refreshed.</p>}
    {calendars.map(calendar => {
      const changes = proposals.filter(p => p.calendarId === calendar.id)
      return <div key={calendar.id}>
        <label><input type="checkbox" checked={calendar.visible} onChange={() => toggleConnectedVisibility(calendar.id)} /> {calendar.name}</label>
        <span className="ml-2 text-[rgb(var(--muted))]">{calendar.control.state === 'active'
          ? calendar.control.lastConfirmedExchange ? 'Last confirmed exchange ' + new Date(calendar.control.lastConfirmedExchange).toLocaleString() : 'Awaiting first exchange'
          : calendar.control.state}</span>
        {changes.length > 0 && <ul>{changes.map(p => <PendingChange key={p.uid} proposal={p}
          title={events.find(e => e.id === calendar.id + ':' + p.body.eventUid)?.title || p.body.componentKey.uid}
          paused={p.body.epoch !== calendar.control.epoch || calendar.control.state !== 'active'} />)}</ul>}
      </div>
    })}
  </section>
}
