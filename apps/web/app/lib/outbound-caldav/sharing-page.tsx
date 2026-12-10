'use client'

import Link from 'next/link'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ControlError, MAX_SCHEDULER_SOURCES, type CreateGrant, type Grant, type GrantCredentials } from '@/app/lib/outbound-caldav/control'
import { openOwnerScope, useCanShare, useExternalSharingEnabled, useOutboundSession, useOutboundStatus } from '@/app/lib/outbound-caldav/session'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'

type Session = NonNullable<ReturnType<typeof useOutboundSession>>
type Scope = ReturnType<typeof openOwnerScope>
type Calendar = { uid: string; name: string }
const OUTLINE = 'rounded-md border border-[rgb(var(--border))] px-3 py-2 text-sm disabled:opacity-50'
const FIELD = `${OUTLINE} block w-full bg-[rgb(var(--background))]`
const CARD = 'space-y-4 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4'

const utcDisplay = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'long', timeZone: 'UTC' })

const MODE_NAMES: Record<Grant['mode'], string> = { full: 'Full access', scheduler: 'Scheduling access' }
const PHASE_NAMES: Record<Grant['phase'], string> = {
  unpublished: 'Waiting for first publication', fresh: 'Published', stale: 'Out of date', conflict: 'A calendar change could not be applied',
}

export function ExternalSharingPage() {
  const session = useOutboundSession()
  const enabled = useExternalSharingEnabled(session)
  const status = useOutboundStatus(session)
  const canShare = useCanShare(enabled)
  return (
    <section className="mx-auto max-w-2xl space-y-4">
      <h2 className="text-base font-semibold">External calendar sharing</h2>
      <p className="text-sm text-[rgb(var(--muted))]">
        Keep an enabled, signed-in SilentSuite web tab online to publish calendar updates and apply changes from recipients.
      </p>
      {!session && <p role="status" className="text-sm">Sign in and finish syncing with an HTTPS SilentSuite server to manage shares.</p>}
      {session && !enabled && <p className="text-sm">
        Enable external calendar sharing in <Link className="underline" href="/settings/experimental">Experimental settings</Link> to create shares on this browser.
      </p>}
      {enabled && canShare && !status && <p role="status" className="text-sm">Checking server support for calendar sharing…</p>}
      {enabled && status?.availability === 'disabled' && <p role="status" className="text-sm">External sharing is disabled on this server.</p>}
      {enabled && status?.availability === 'unavailable' && <p role="status" className="text-sm">Could not check the current status of external sharing.</p>}
      {enabled && !canShare && <p role="status" className="text-sm">Creating shares requires an online connection and write access.</p>}
      {session && <div key={`${session.epoch}:${session.fingerprint}:${session.userId}`} className="space-y-4">
        {enabled && canShare && status?.availability === 'ready' && <CreateShare session={session} />}
        <ManageShares session={session} enabled={enabled} automatic={status?.grants} live={status?.availability === 'ready'} />
      </div>}
    </section>
  )
}

function CreateShare({ session }: { session: Session }) {
  const calendarsInStore = useEtebaseStore((s) => s.collections.calendar)
  const scopeRef = useRef<Scope | null>(null)
  const creating = useRef(false)
  const [calendars, setCalendars] = useState<Calendar[] | null>(null)
  const [sourceUid, selectCalendar] = useState('')
  const [ticked, setTicked] = useState<string[] | null>(null)
  const [mode, setMode] = useState<Grant['mode']>('full')
  const [label, setLabel] = useState('')
  const [zone, setZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')
  const [consent, setConsent] = useState(false)
  const [credentials, setCredentials] = useState<GrantCredentials | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const scope = openOwnerScope(session, 'write')
    scopeRef.current = scope
    return () => { scope.close(); scopeRef.current = null }
  }, [session])

  useEffect(() => {
    const scope = openOwnerScope(session, 'write')
    void (async () => {
      const owned = new Set(await scope.control.sources())
      scope.assertCurrent()
      const { nativeCalendar } = await import('@/app/lib/outbound-caldav/calendar')
      scope.assertCurrent()
      const manager = session.account.getCollectionManager()
      const ids = [...new Set<string>(calendarsInStore.map((item) => item.uid).filter((uid) => owned.has(uid)))]
      const eligible: Calendar[] = []
      for (let offset = 0; offset < ids.length; offset += 8) {
        await Promise.all(ids.slice(offset, offset + 8).map(async (uid) => {
          const calendar = await nativeCalendar(manager, uid, scope.assertCurrent)
          if (calendar) eligible.push({ uid, name: calendar.getMeta().name || 'Untitled calendar' })
        }))
        scope.assertCurrent()
      }
      eligible.sort((a, b) => a.name.localeCompare(b.name) || a.uid.localeCompare(b.uid))
      setCalendars(eligible)
      // Tick everything only when it fits the cap, so the owner picks the set when there are more.
      setTicked((current) => current ?? (eligible.length <= MAX_SCHEDULER_SOURCES ? eligible.map((calendar) => calendar.uid) : []))
    })().catch(() => {
      if (!scope.signal.aborted) setError('Could not load your calendars. Reload the page to try again.')
    })
    return () => scope.close()
  }, [session, calendarsInStore])

  const busyUids = ticked ?? []
  const scheduler = mode === 'scheduler'
  const selected = calendars?.find((calendar) => calendar.uid === sourceUid && (!scheduler || busyUids.includes(calendar.uid)))
  const toggleCalendar = (uid: string, checked: boolean) => {
    setTicked(checked ? [...busyUids, uid] : busyUids.filter((item) => item !== uid))
    if (!checked && uid === sourceUid) selectCalendar('')
    setConsent(false)
  }
  const handleCreate = async (event: FormEvent) => {
    event.preventDefault()
    const scope = scopeRef.current
    if (!scope || !selected || !label.trim() || !consent || credentials || creating.current) return
    let validZone: string
    try {
      validZone = new Intl.DateTimeFormat('en', { timeZone: zone.trim() }).resolvedOptions().timeZone
      if (validZone.length > 100) throw new Error()
      if (validZone !== 'UTC' && validZone !== 'GMT' && !/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)+$/.test(validZone)) throw new Error()
    } catch {
      setError('Enter an IANA timezone such as Europe/Berlin or UTC.')
      return
    }
    creating.current = true
    setBusy(true)
    setError('')
    try {
      const { nativeCalendar } = await import('@/app/lib/outbound-caldav/calendar')
      scope.assertCurrent()
      const manager = session.account.getCollectionManager()
      for (const uid of scheduler ? busyUids : [selected.uid]) {
        const expected = calendars?.find((item) => item.uid === uid)
        const calendar = await nativeCalendar(manager, uid, scope.assertCurrent)
        scope.assertCurrent()
        if (!expected || !calendar || (calendar.getMeta().name || 'Untitled calendar') !== expected.name) {
          setError('The selected calendar changed. Reload the page and confirm the share again.')
          return
        }
      }
      const input: CreateGrant = { sourceUid: selected.uid, mode, label: label.trim(), zone: validZone }
      if (scheduler) input.busySourceUids = busyUids.filter((uid) => uid !== selected.uid)
      const result = await scope.control.create(input)
      scope.assertCurrent()
      setCredentials(result)
      setConsent(false)
      setLabel('')
    } catch (error) {
      if (!scope.signal.aborted) setError(error instanceof ControlError && error.status === 404
        ? 'External sharing is disabled or this calendar is unavailable.'
        : 'Could not confirm a new share. Check existing shares before trying again.')
    } finally {
      creating.current = false
      if (!scope.signal.aborted) setBusy(false)
    }
  }

  return (
    <div className={CARD}>
      <h3 className="font-medium">Create a share</h3>
      {credentials ? <Credentials value={credentials} close={() => setCredentials(null)} /> : (
        <form onSubmit={handleCreate} className="space-y-4">
          <fieldset disabled={busy || !calendars?.length} className="space-y-4">
            <label className="block space-y-1 text-sm">Access
              <select className={FIELD} value={mode} onChange={(e) => { setMode(e.target.value === 'full' ? 'full' : 'scheduler'); selectCalendar(''); setConsent(false) }}>
                <option value="full">Full access</option>
                <option value="scheduler">Scheduling access</option>
              </select>
            </label>
            {scheduler ? (
              <>
                <fieldset className="space-y-1 text-sm">
                  <legend>Calendars that count as busy</legend>
                  {calendars?.map((calendar) => {
                    const checked = busyUids.includes(calendar.uid)
                    return <label key={calendar.uid} className="flex items-start gap-2">
                      <input type="checkbox" checked={checked} disabled={!checked && busyUids.length >= MAX_SCHEDULER_SOURCES}
                        onChange={(e) => toggleCalendar(calendar.uid, e.target.checked)} />
                      <span>{calendar.name}</span>
                    </label>
                  })}
                </fieldset>
                <label className="block space-y-1 text-sm">Bookings go to
                  <select className={FIELD} value={selected ? sourceUid : ''} required onChange={(e) => { selectCalendar(e.target.value); setConsent(false) }}>
                    <option value="">Choose a calendar</option>
                    {calendars?.filter((calendar) => busyUids.includes(calendar.uid))
                      .map((calendar) => <option key={calendar.uid} value={calendar.uid}>{calendar.name}</option>)}
                  </select>
                </label>
              </>
            ) : (
              <label className="block space-y-1 text-sm">Calendar
                <select className={FIELD} value={sourceUid} required onChange={(e) => { selectCalendar(e.target.value); setConsent(false) }}>
                  <option value="">Choose a calendar you own</option>
                  {calendars?.map((calendar) => <option key={calendar.uid} value={calendar.uid}>{calendar.name}</option>)}
                </select>
              </label>
            )}
            <label className="block space-y-1 text-sm">Recipient label
              <input className={FIELD} value={label} maxLength={80} required onChange={(e) => { setLabel(e.target.value); setConsent(false) }} />
            </label>
            <label className="block space-y-1 text-sm">Timezone for events without a timezone
              <input className={FIELD} value={zone} maxLength={100} required onChange={(e) => { setZone(e.target.value); setConsent(false) }} />
            </label>
            <p role="note" className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-[rgb(var(--foreground))]">
              {mode === 'full' ? (
                <>
                  <strong>This calendar will no longer be end-to-end encrypted.</strong>{' '}
                  SilentSuite keeps a readable copy on its servers so the other app can reach it. The recipient can see every event detail and can add, change or delete events. Revoking access stops future access, but copies the recipient already downloaded stay with them.
                </>
              ) : (
                <>
                  <strong>Your busy times will no longer be end-to-end encrypted.</strong>{' '}
                  SilentSuite keeps the combined busy times from {busyUids.length} {busyUids.length === 1 ? 'calendar' : 'calendars'} and the bookings people make in readable form on its servers. Busy times can reveal your schedule.
                </>
              )}
            </p>
            {scheduler && <p className="text-sm">Use Busy to check availability and Bookings as the destination.</p>}
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" required checked={consent} onChange={(e) => setConsent(e.target.checked)} />
              <span>{scheduler ? 'I confirm these calendars, recipient, access and timezone.' : 'I confirm this calendar, recipient, access and timezone.'}</span>
            </label>
            <button type="submit" className={OUTLINE} disabled={!selected || !consent || !label.trim()}>{busy ? 'Creating share…' : 'Create share'}</button>
          </fieldset>
        </form>
      )}
      {calendars === null && !error && <p role="status" className="text-sm">Loading your calendars…</p>}
      {calendars?.length === 0 && <p role="status" className="text-sm">There are no eligible calendars to share.</p>}
      {error && <p role="alert" className="text-sm">{error}</p>}
    </div>
  )
}

function Credentials({ value, close }: { value: GrantCredentials; close: () => void }) {
  const [message, setMessage] = useState('')
  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); setMessage('Copied.') }
    catch { setMessage('Could not copy. You can select and copy the value directly.') }
  }
  return (
    <div className="space-y-3 text-sm">
      <p>Copy these CalDAV credentials now. The password is shown once.</p>
      {([['Server URL', value.davUrl], ['Username', value.username], ['Password', value.password]] as const).map(([label, text]) => (
        <div key={label} className="flex items-end gap-2">
          <label className="min-w-0 flex-1">{label}<input className={FIELD} readOnly value={text} autoComplete="off" spellCheck={false} /></label>
          <button type="button" className={OUTLINE} aria-label={`Copy ${label}`} onClick={() => { void copy(text) }}>Copy</button>
        </div>
      ))}
      {message && <p role="status">{message}</p>}
      <button type="button" className={OUTLINE} onClick={close}>Done</button>
    </div>
  )
}

function ManageShares({ session, enabled, automatic, live }: { session: Session; enabled: boolean; automatic?: Grant[]; live: boolean }) {
  const calendars = useEtebaseStore((s) => s.collections.calendar)
  const [lastKnown, setLastKnown] = useState<Grant[] | undefined>()
  useEffect(() => { if (automatic && enabled) setLastKnown(automatic) }, [automatic, enabled])
  const [manual, setManual] = useState<Grant[] | undefined>()
  const [revoked, setRevoked] = useState<string[]>([])
  const [confirm, setConfirm] = useState<Grant | null>(null)
  // Bookings that may not be in the calendar yet, once a revoke has checked; 'unknown' when the server could not say.
  const [uncopied, setUncopied] = useState<number | 'unknown' | null>(null)
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  const active = useRef<Scope | null>(null)
  useEffect(() => () => { active.current?.close(); active.current = null }, [session])

  const run = async (action: (scope: Scope) => Promise<void>) => {
    if (active.current) return
    const scope = openOwnerScope(session, 'manual')
    active.current = scope
    setWorking(true)
    setError('')
    try { await action(scope) }
    catch (error) {
      if (active.current === scope) setError(error instanceof ControlError && error.status === 404
        ? 'External sharing or this share is unavailable on the server.'
        : 'Could not confirm the change. Check your connection and list shares again.')
    } finally {
      scope.close()
      if (active.current === scope) {
        active.current = null
        setWorking(false)
      }
    }
  }

  const grants = ((enabled ? automatic ?? lastKnown : undefined) ?? manual)?.filter((grant) => !revoked.includes(grant.id))
  const calendarName = (sourceUid: string) => {
    try { return calendars.find((calendar) => calendar.uid === sourceUid)?.getMeta?.()?.name ?? null }
    catch { return null }
  }
  return (
    <div className={CARD}>
      <h3 className="font-medium">Existing shares</h3>
      <button type="button" className={OUTLINE} disabled={working} onClick={() => { void run(async (scope) => {
        const listed = await scope.control.list()
        scope.assertCurrent()
        setManual(listed)
      }) }}>List shares</button>
      {grants && (!enabled || !live || !automatic) && <p className="text-sm text-[rgb(var(--muted))]">Status at the last successful check.</p>}
      {grants?.length === 0 && <p className="text-sm">No shares.</p>}
      {grants && grants.length > 0 && <ul className="divide-y divide-[rgb(var(--border))]">
        {grants.map((grant) => {
          const sources = grant.mode === 'scheduler' ? grant.sources : undefined
          const name = sources
            ? sources.map((source) => calendarName(source.uid)).filter((item) => item !== null).join(', ') || null
            : calendarName(grant.sourceUid)
          return <li key={grant.id} className="flex flex-wrap items-start justify-between gap-3 py-3 text-sm">
            <div className="min-w-0 space-y-1">
              <p className="break-words font-medium">{grant.label}</p>
              {name && <p>{name}</p>}
              <p>{MODE_NAMES[grant.mode]} · {PHASE_NAMES[grant.phase]}</p>
              {grant.lastPublishedAt && <p>Last published {new Date(grant.lastPublishedAt).toLocaleString()}</p>}
              {grant.coverageStart && grant.coverageEnd && <p>Coverage {utcDisplay.format(new Date(grant.coverageStart))} to {utcDisplay.format(new Date(grant.coverageEnd))}</p>}
              {grant.phase === 'conflict' && <p>Check the event in your calendar before the recipient retries.</p>}
              {sources?.some((source) => source.token === null) && <p>A calendar in this share is no longer available. Revoke this share and create a new one.</p>}
            </div>
            <button type="button" className={OUTLINE} aria-label={`Revoke access for ${grant.label}`} disabled={working} onClick={() => { setConfirm(grant); setUncopied(null) }}>Revoke</button>
          </li>
        })}
      </ul>}
      {confirm && <div className="space-y-2 rounded-md border border-[rgb(var(--border))] p-3 text-sm">
        <p>{uncopied === 'unknown'
          ? 'Some bookings may not have been added to your calendar. Revoke anyway?'
          : uncopied
            ? `${uncopied} ${uncopied === 1 ? 'booking' : 'bookings'} could not be added to your calendar. Revoke anyway?`
            : `Revoke access for ${confirm.label}? Events already added to your calendar stay there.`}</p>
        <div className="flex gap-2">
          <button type="button" className={OUTLINE} disabled={working} onClick={() => { void run(async (scope) => {
            // Copy bookings into the calendar first; the server deletes uncopied bookings with the share.
            if (confirm.mode === 'scheduler' && uncopied === null) {
              const remaining = await reconcile(session, scope, confirm.id)
              scope.assertCurrent()
              if (remaining !== 0) { setUncopied(remaining); return }
            }
            await scope.control.revoke(confirm.id)
            scope.assertCurrent()
            setRevoked((ids) => [...ids, confirm.id])
            setConfirm(null)
            setUncopied(null)
          }) }}>Revoke access</button>
          <button type="button" className={OUTLINE} disabled={working} onClick={() => { setConfirm(null); setUncopied(null) }}>Cancel</button>
        </div>
      </div>}
      {error && <p role="alert" className="text-sm">{error}</p>}
    </div>
  )
}

// Copying writes to the calendar, so it runs in its own write-capable scope. 'passive' is the scope every
// signed-in session that can write uses to keep scheduling shares current, with or without the opt-in.
// Resolves to the bookings still not copied, or 'unknown' so the owner is asked rather than revoking silently.
async function reconcile(session: Session, scope: Scope, grantId: string): Promise<number | 'unknown'> {
  const copier = openOwnerScope(session, 'passive')
  try {
    const { reconcileCopies } = await import('@/app/lib/outbound-caldav/publisher')
    copier.assertCurrent()
    return await reconcileCopies(copier, grantId)
  } catch {
    // A read-only or interrupted copier: ask the server for the current count instead of a cached one.
    scope.assertCurrent()
  } finally {
    copier.close()
  }
  try {
    return (await scope.control.state(grantId)).grant.pendingCopies
  } catch (error) {
    scope.assertCurrent()
    if (error instanceof ControlError && error.status === 404) throw error
    return 'unknown'
  }
}
