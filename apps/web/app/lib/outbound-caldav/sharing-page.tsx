'use client'

import Link from 'next/link'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useNotesEnabled } from '@/app/hooks/use-notes-enabled'
import type { ApprovalState } from './approval'
import { ControlError, MAX_SCHEDULER_SOURCES, type CreateGrant, type Grant, type GrantCredentials, type GrantSource } from '@/app/lib/outbound-caldav/control'
import { SOURCE_FORMAT, SOURCE_KINDS, type SourceKind } from '@/app/lib/outbound-caldav/kinds'
import { openOwnerScope, useCanShare, useExternalSharingEnabled, useOutboundSession, useOutboundStatus } from '@/app/lib/outbound-caldav/session'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'

type Session = NonNullable<ReturnType<typeof useOutboundSession>>
type Scope = ReturnType<typeof openOwnerScope>
type Access = 'full' | 'read_only' | 'scheduler'
type Collection = { uid: string; kind: SourceKind; name: string }
const OUTLINE = 'rounded-md border border-[rgb(var(--border))] px-3 py-2 text-sm disabled:opacity-50'
const FIELD = `${OUTLINE} block w-full bg-[rgb(var(--background))]`
const CARD = 'space-y-4 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4'
const WARNING = 'rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-[rgb(var(--foreground))]'

const utcDisplay = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'long', timeZone: 'UTC' })

const ACCESS: Access[] = ['full', 'read_only', 'scheduler']
// A server without per-kind sharing takes one calendar with full access, or a scheduling share, in the original request shape.
const LEGACY_ACCESS: Access[] = ['full', 'scheduler']
const LEGACY_HINT = 'This server can share one calendar with full access, or calendars with scheduling access.'
const READ_ONLY_HINT = "The recipient can see everything in these collections but can't add, change or delete anything."
const KINDS: Record<SourceKind, { group: string; one: string; untitled: string }> = {
  events: { group: 'Calendars', one: 'Calendar', untitled: 'Untitled calendar' },
  tasks: { group: 'Task lists', one: 'Task list', untitled: 'Untitled task list' },
  contacts: { group: 'Address books', one: 'Address book', untitled: 'Untitled address book' },
  notes: { group: 'Notebooks', one: 'Notebook', untitled: 'Untitled notebook' },
}
const REVOKE_NOTE = 'Revoking access stops future access, but copies the recipient already downloaded stay with them.'
// [lead, full access, read only]. Read only leaves out what the recipient could change, since the server refuses those writes.
const WARNINGS: Record<SourceKind, [string, string, string]> = {
  events: [
    'This calendar will no longer be end-to-end encrypted.',
    'SilentSuite keeps a readable copy on its servers so the other app can reach it. The recipient can see every event detail and can add, change or delete events.',
    'SilentSuite keeps a readable copy on its servers so the other app can reach it. The recipient can see every event detail.',
  ],
  tasks: [
    'This task list will no longer be end-to-end encrypted.',
    'SilentSuite keeps a readable copy on its servers so the other app can reach it. The recipient can see every task and can add, change, complete or delete tasks.',
    'SilentSuite keeps a readable copy on its servers so the other app can reach it. The recipient can see every task.',
  ],
  contacts: [
    'This address book will no longer be end-to-end encrypted.',
    "SilentSuite keeps a readable copy on its servers. It holds other people's personal details, such as phone numbers, addresses, birthdays and photos. Share it only with an app or service you trust with their data. The recipient can add, change or delete contacts.",
    "SilentSuite keeps a readable copy on its servers. It holds other people's personal details, such as phone numbers, addresses, birthdays and photos. Share it only with an app or service you trust with their data.",
  ],
  notes: [
    'This notebook will no longer be end-to-end encrypted.',
    'SilentSuite keeps a readable copy on its servers. The recipient can read every note and can add, change or delete notes. Do not share a notebook that holds passwords, keys or recovery codes.',
    'SilentSuite keeps a readable copy on its servers. The recipient can read every note. Do not share a notebook that holds passwords, keys or recovery codes.',
  ],
}
const PHASE_NAMES: Record<Grant['phase'], string> = {
  unpublished: 'Waiting for first publication', fresh: 'Published', stale: 'Out of date', conflict: 'A change could not be applied',
}
// [not served, still served]. The server keeps serving a fresh share until a publisher reports it
// unavailable, so a refused share reads as not published only once the server no longer lists it as fresh.
const APPROVAL_NAMES = {
  needs_confirmation: ['Needs your confirmation · Not published', 'Needs your confirmation · Still shared, not updated'],
  mismatch: [
    'Not published: the shared collections changed. Revoke this share and create it again.',
    'Still shared, not updated: the shared collections changed. Revoke this share and create it again.',
  ],
  unchecked: ['Could not check the approval', 'Could not check the approval'],
}
const stillShared = (grant: Grant) => grant.phase === 'fresh' || grant.phase === 'conflict'

function accessName(grant: Grant) {
  if (grant.mode === 'scheduler') return 'Scheduling access'
  return grant.accessLevel === 'read_only' ? 'Read only' : 'Full access'
}

export function ExternalSharingPage() {
  const session = useOutboundSession()
  const enabled = useExternalSharingEnabled(session)
  const status = useOutboundStatus(session)
  const canShare = useCanShare(enabled)
  // When this page created each share, so its approval is read again and an earlier refusal no longer counts.
  const [created, setCreated] = useState<Record<string, number>>({})
  return (
    <section className="mx-auto max-w-2xl space-y-4">
      <h2 className="text-base font-semibold">External sharing</h2>
      <p className="text-sm text-[rgb(var(--muted))]">
        Keep an enabled, signed-in SilentSuite web tab online, or turn on External sharing in the Bridge, to publish updates and apply changes from apps and AI agents.
      </p>
      {!session && <p role="status" className="text-sm">Sign in and finish syncing with an HTTPS SilentSuite server to manage shares.</p>}
      {session && !enabled && <p className="text-sm">
        Enable External sharing in <Link className="underline" href="/settings/experimental">Experimental settings</Link> to create shares on this browser.
      </p>}
      {enabled && canShare && !status && <p role="status" className="text-sm">Checking server support for external sharing…</p>}
      {enabled && status?.availability === 'disabled' && <p role="status" className="text-sm">External sharing is disabled on this server.</p>}
      {enabled && status?.availability === 'unavailable' && <p role="status" className="text-sm">Could not check the current status of external sharing.</p>}
      {enabled && !canShare && <p role="status" className="text-sm">Creating shares requires an online connection and write access.</p>}
      {session && <div key={`${session.epoch}:${session.fingerprint}:${session.userId}`} className="space-y-4">
        {enabled && canShare && status?.availability === 'ready' && <CreateShare session={session} kinds={status.kinds}
          onCreated={(id) => setCreated((current) => ({ ...current, [id]: Date.now() }))} />}
        <ManageShares session={session} enabled={enabled} automatic={status?.grants} refused={status?.refused} live={status?.availability === 'ready'}
          created={created} />
      </div>}
    </section>
  )
}

function CreateShare({ session, kinds, onCreated }: {
  session: Session; kinds?: readonly SourceKind[]; onCreated: (grantId: string) => void
}) {
  const calendarsInStore = useEtebaseStore((s) => s.collections.calendar)
  const tasksInStore = useEtebaseStore((s) => s.collections.tasks)
  const contactsInStore = useEtebaseStore((s) => s.collections.contacts)
  const notesInStore = useEtebaseStore((s) => s.collections.notes)
  const notesEnabled = useNotesEnabled()
  const scopeRef = useRef<Scope | null>(null)
  const creating = useRef(false)
  const [collections, setCollections] = useState<Collection[] | null>(null)
  const [picked, setPicked] = useState<string[]>([])
  const [sourceUid, selectCalendar] = useState('')
  const [ticked, setTicked] = useState<string[] | null>(null)
  const [access, setAccess] = useState<Access>('full')
  const [label, setLabel] = useState('')
  const [zone, setZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')
  const [consent, setConsent] = useState(false)
  const [credentials, setCredentials] = useState<GrantCredentials | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const legacy = !kinds
  const accessChoices = legacy ? LEGACY_ACCESS : ACCESS
  const maxPicked = legacy ? 1 : MAX_SCHEDULER_SOURCES

  useEffect(() => {
    const scope = openOwnerScope(session, 'write')
    scopeRef.current = scope
    return () => { scope.close(); scopeRef.current = null }
  }, [session])

  useEffect(() => {
    const scope = openOwnerScope(session, 'write')
    const listed: [SourceKind, { uid: string }[] | undefined][] = [
      ['events', calendarsInStore], ['tasks', tasksInStore], ['contacts', contactsInStore],
      ...(notesEnabled ? [['notes', notesInStore] as [SourceKind, { uid: string }[] | undefined]] : []),
    ]
    const stores = listed.filter(([kind]) => (kinds ?? ['events']).includes(kind))
    void (async () => {
      const owned = new Set(await scope.control.sources())
      scope.assertCurrent()
      const { nativeSource } = await import('@/app/lib/outbound-caldav/native')
      scope.assertCurrent()
      const candidates = stores.flatMap(([kind, items]) => [...new Set((items ?? []).map((item) => item.uid))]
        .filter((uid) => owned.has(uid)).map((uid) => ({ uid, kind })))
      const eligible: Collection[] = []
      for (let offset = 0; offset < candidates.length; offset += 8) {
        await Promise.all(candidates.slice(offset, offset + 8).map(async ({ uid, kind }) => {
          const collection = await nativeSource(session.account, uid, kind, scope.assertCurrent)
          if (collection) eligible.push({ uid, kind, name: collection.getMeta().name || KINDS[kind].untitled })
        }))
        scope.assertCurrent()
      }
      eligible.sort((a, b) => SOURCE_KINDS.indexOf(a.kind) - SOURCE_KINDS.indexOf(b.kind)
        || a.name.localeCompare(b.name) || a.uid.localeCompare(b.uid))
      setCollections(eligible)
      const calendars = eligible.filter((item) => item.kind === 'events')
      // Tick every busy calendar only when they fit the cap, so the owner picks the set when there are more.
      setTicked((current) => current ?? (calendars.length <= MAX_SCHEDULER_SOURCES ? calendars.map((calendar) => calendar.uid) : []))
    })().catch(() => {
      if (!scope.signal.aborted) setError('Could not load your collections. Reload the page to try again.')
    })
    return () => scope.close()
  }, [session, kinds, calendarsInStore, tasksInStore, contactsInStore, notesInStore, notesEnabled])

  const busyUids = ticked ?? []
  const scheduler = access === 'scheduler'
  const calendars = collections?.filter((item) => item.kind === 'events') ?? []
  const selected = calendars.find((calendar) => calendar.uid === sourceUid && busyUids.includes(calendar.uid))
  const chosen = collections?.filter((item) => picked.includes(item.uid)) ?? []
  const chosenKinds = SOURCE_KINDS.filter((kind) => chosen.some((item) => item.kind === kind))
  const ready = accessChoices.includes(access) && (scheduler ? !!selected : chosen.length > 0 && chosen.length <= maxPicked)
  const showZone = scheduler || chosenKinds.includes('events') || chosenKinds.includes('tasks')
  const toggleCalendar = (uid: string, checked: boolean) => {
    setTicked(checked ? [...busyUids, uid] : busyUids.filter((item) => item !== uid))
    if (!checked && uid === sourceUid) selectCalendar('')
    setConsent(false)
  }
  const togglePick = (uid: string, checked: boolean) => {
    setPicked(checked ? [...picked, uid] : picked.filter((item) => item !== uid))
    setConsent(false)
  }
  const handleCreate = async (event: FormEvent) => {
    event.preventDefault()
    const scope = scopeRef.current
    if (!scope || !ready || !label.trim() || !consent || credentials || creating.current) return
    // Address books and notebooks carry no times; the server still records a zone for every share.
    let validZone = 'UTC'
    if (showZone) {
      try {
        validZone = new Intl.DateTimeFormat('en', { timeZone: zone.trim() }).resolvedOptions().timeZone
        if (validZone.length > 100) throw new Error()
        if (validZone !== 'UTC' && validZone !== 'GMT' && !/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)+$/.test(validZone)) throw new Error()
      } catch {
        setError('Enter an IANA timezone such as Europe/Berlin or UTC.')
        return
      }
    }
    creating.current = true
    setBusy(true)
    setError('')
    try {
      const { nativeSource } = await import('@/app/lib/outbound-caldav/native')
      scope.assertCurrent()
      const expected = scheduler ? busyUids.map((uid) => calendars.find((item) => item.uid === uid)) : chosen
      for (const item of expected) {
        const collection = item && await nativeSource(session.account, item.uid, item.kind, scope.assertCurrent)
        scope.assertCurrent()
        if (!item || !collection || (collection.getMeta().name || KINDS[item.kind].untitled) !== item.name) {
          setError('The selected collections changed. Reload the page and confirm the share again.')
          return
        }
      }
      const input: CreateGrant = scheduler && selected
        ? { sourceUid: selected.uid, mode: 'scheduler', label: label.trim(), zone: validZone, busySourceUids: busyUids.filter((uid) => uid !== selected.uid) }
        : legacy
          ? { mode: 'full', sourceUid: chosen[0]!.uid, label: label.trim(), zone: validZone }
          : {
            mode: 'full', label: label.trim(), zone: validZone, accessLevel: access === 'read_only' ? 'read_only' : 'read_write',
            sources: chosen.map(({ uid, kind }) => ({ uid, kind })),
          }
      const result = await scope.control.create(input)
      scope.assertCurrent()
      onCreated(result.grant.id)
      setCredentials(result)
      setConsent(false)
      setLabel('')
      setPicked([])
    } catch (error) {
      if (!scope.signal.aborted) setError(error instanceof ControlError && error.status === 404
        ? 'External sharing is disabled or a selected collection is unavailable.'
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
          <fieldset disabled={busy || !collections?.length} className="space-y-4">
            <div className="space-y-1">
              <label className="block space-y-1 text-sm">Access
                <select className={FIELD} value={access} onChange={(e) => {
                  setAccess(accessChoices.find((value) => value === e.target.value) ?? 'full'); selectCalendar(''); setConsent(false)
                }}>
                  <option value="full">Full access</option>
                  {!legacy && <option value="read_only">Read only</option>}
                  <option value="scheduler">Scheduling access</option>
                </select>
              </label>
              {access === 'read_only' && <p className="text-sm text-[rgb(var(--muted))]">{READ_ONLY_HINT}</p>}
              {legacy && <p className="text-sm text-[rgb(var(--muted))]">{LEGACY_HINT}</p>}
            </div>
            {scheduler ? (
              <>
                <fieldset className="space-y-1 text-sm">
                  <legend>Calendars that count as busy</legend>
                  {calendars.map((calendar) => {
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
                    {calendars.filter((calendar) => busyUids.includes(calendar.uid))
                      .map((calendar) => <option key={calendar.uid} value={calendar.uid}>{calendar.name}</option>)}
                  </select>
                </label>
              </>
            ) : (
              <fieldset className="space-y-3 text-sm">
                <legend className="mb-1">What to share</legend>
                {SOURCE_KINDS.map((kind) => {
                  const items = collections?.filter((item) => item.kind === kind) ?? []
                  if (!items.length) return null
                  return <fieldset key={kind} className="space-y-1">
                    <legend className="font-medium">{KINDS[kind].group}</legend>
                    {items.map((item) => {
                      const checked = picked.includes(item.uid)
                      return <label key={item.uid} className="flex items-start gap-2">
                        <input type="checkbox" checked={checked} disabled={!checked && chosen.length >= maxPicked}
                          onChange={(e) => togglePick(item.uid, e.target.checked)} />
                        <span>{item.name}</span>
                      </label>
                    })}
                  </fieldset>
                })}
              </fieldset>
            )}
            <label className="block space-y-1 text-sm">Recipient label
              <input className={FIELD} value={label} maxLength={80} required onChange={(e) => { setLabel(e.target.value); setConsent(false) }} />
            </label>
            {showZone && <label className="block space-y-1 text-sm">Timezone for events without a timezone
              <input className={FIELD} value={zone} maxLength={100} required onChange={(e) => { setZone(e.target.value); setConsent(false) }} />
            </label>}
            <Warnings scheduler={scheduler} calendars={busyUids.length} kinds={chosenKinds} readOnly={access === 'read_only'} />
            {scheduler && <p className="text-sm">Use Busy to check availability and Bookings as the destination.</p>}
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" required checked={consent} onChange={(e) => setConsent(e.target.checked)} />
              <span>{scheduler ? 'I confirm these calendars, recipient, access and timezone.' : 'I confirm these collections, recipient and access.'}</span>
            </label>
            <button type="submit" className={OUTLINE} disabled={!ready || !consent || !label.trim()}>{busy ? 'Creating share…' : 'Create share'}</button>
          </fieldset>
        </form>
      )}
      {collections === null && !error && <p role="status" className="text-sm">Loading your collections…</p>}
      {collections?.length === 0 && <p role="status" className="text-sm">There are no eligible collections to share.</p>}
      {error && <p role="alert" className="text-sm">{error}</p>}
    </div>
  )
}

// The warnings shown before creating a share, and again before confirming one that has no approval.
function Warnings({ scheduler, calendars, kinds, readOnly }: { scheduler: boolean; calendars: number; kinds: readonly SourceKind[]; readOnly: boolean }) {
  if (scheduler) return (
    <p role="note" className={WARNING}>
      <strong>Your busy times will no longer be end-to-end encrypted.</strong>{' '}
      SilentSuite keeps the combined busy times from {calendars} {calendars === 1 ? 'calendar' : 'calendars'} and the bookings people make in readable form on its servers. Busy times can reveal your schedule.
    </p>
  )
  return kinds.length > 0 && (
    <div className="space-y-2">
      {kinds.map((kind) => <p key={kind} role="note" className={WARNING}>
        <strong>{WARNINGS[kind][0]}</strong>{' '}{WARNINGS[kind][readOnly ? 2 : 1]} {REVOKE_NOTE}
      </p>)}
    </div>
  )
}

// CalDAV clients find calendars and task lists from the server root. WebDAV has no discovery, and some
// CardDAV clients skip it, so notebooks and address books get the address of their home collection.
function addresses({ davUrl, grant }: GrantCredentials): [string, string][] {
  const kinds = new Set(grant.sources.map((source) => source.kind))
  const home = (kind: SourceKind) => new URL(`${SOURCE_FORMAT[kind].home}/${grant.id}/`, davUrl).href
  return [
    ...(kinds.has('events') || kinds.has('tasks') ? [['CalDAV address for calendars and task lists', davUrl] as [string, string]] : []),
    ...(kinds.has('contacts') ? [['CardDAV address for address books', home('contacts')] as [string, string]] : []),
    ...(kinds.has('notes') ? [['WebDAV address for notebooks', home('notes')] as [string, string]] : []),
  ]
}

function Credentials({ value, close }: { value: GrantCredentials; close: () => void }) {
  const [message, setMessage] = useState('')
  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); setMessage('Copied.') }
    catch { setMessage('Could not copy. You can select and copy the value directly.') }
  }
  return (
    <div className="space-y-3 text-sm">
      <p>Copy these credentials now. The password is shown once. You can give them to an app or an AI agent.</p>
      {[['Username', value.username], ['Password', value.password], ...addresses(value)].map(([label, text]) => (
        <div key={label} className="flex items-end gap-2">
          <label className="min-w-0 flex-1">{label}<input className={FIELD} readOnly value={text} autoComplete="off" spellCheck={false} /></label>
          <button type="button" className={OUTLINE} aria-label={`Copy ${label}`} onClick={() => { void copy(text!) }}>Copy</button>
        </div>
      ))}
      {message && <p role="status">{message}</p>}
      <button type="button" className={OUTLINE} onClick={close}>Done</button>
    </div>
  )
}

function ManageShares({ session, enabled, automatic, refused, live, created }: {
  session: Session; enabled: boolean; automatic?: Grant[]; refused?: Record<string, number>; live: boolean; created: Record<string, number>
}) {
  const collections = useEtebaseStore((s) => s.collections)
  const [lastKnown, setLastKnown] = useState<Grant[] | undefined>()
  useEffect(() => { if (automatic && enabled) setLastKnown(automatic) }, [automatic, enabled])
  const [manual, setManual] = useState<Grant[] | undefined>()
  const [revoked, setRevoked] = useState<string[]>([])
  const [confirm, setConfirm] = useState<Grant | null>(null)
  // Names come from the collections themselves; 'missing' when one of them cannot be identified.
  const [approve, setApprove] = useState<{ grant: Grant; names?: string[]; missing?: true } | null>(null)
  // Approvals read for one set of listed shares; bump the round to read them again after a confirmation.
  const [approvals, setApprovals] = useState<{ key: string; state?: (grant: Grant) => ApprovalState } | null>(null)
  const [approvalRound, setApprovalRound] = useState(0)
  // When this page confirmed each share; a publisher refusal checked before then is out of date.
  const confirmedAt = useRef(new Map<string, number>())
  // Bookings that may not be in the calendar yet, once a revoke has checked; 'unknown' when the server could not say.
  const [uncopied, setUncopied] = useState<number | 'unknown' | null>(null)
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  // Listing and revoking stay available to an account that can no longer write; confirming a share does not.
  const canWrite = useAuthStore((s) => s.isAuthenticated && s.canWrite())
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

  const openApproval = (grant: Grant) => {
    setApprove({ grant })
    setConfirm(null)
    void run(async (scope) => {
      // The owner only approves collections this device can open and name, never an ID the server supplied alone.
      const { nativeSource } = await import('@/app/lib/outbound-caldav/native')
      scope.assertCurrent()
      const names: string[] = []
      for (const { uid, kind } of grant.sources) {
        const name = await nativeSource(scope.account, uid, kind, scope.assertCurrent)
          .then((collection) => collection && (collection.getMeta().name || KINDS[kind].untitled), () => null)
        scope.assertCurrent()
        if (name === null) break
        names.push(name)
      }
      const found = names.length === grant.sources.length
      setApprove((current) => current?.grant !== grant ? current : found ? { grant, names } : { grant, missing: true })
    })
  }
  const grants = ((enabled ? automatic ?? lastKnown : undefined) ?? manual)?.filter((grant) => !revoked.includes(grant.id))
  // Read approvals again only when the listed shares or their sources change, not on every status poll.
  const approvalKey = grants?.length ? JSON.stringify([approvalRound, created, ...grants.map((grant) => [
    grant.id, grant.mode, grant.accessLevel, ...grant.sources.map(({ uid, kind }) => `${kind}:${uid}`),
  ])]) : ''
  useEffect(() => {
    if (!approvalKey) return
    const scope = openOwnerScope(session, 'manual')
    void (async () => {
      // Loaded on demand like the rest of the encrypted-data code, so the settings page stays light.
      const { grantApprovalState, loadApprovals } = await import('./approval')
      scope.assertCurrent()
      const loaded = await loadApprovals(scope)
      scope.assertCurrent()
      setApprovals({ key: approvalKey, state: (grant) => grantApprovalState(grant, loaded) })
    })().catch(() => {
      // Unreadable approvals are reported as such, never as approved; List shares reads them again.
      if (!scope.signal.aborted) setApprovals({ key: approvalKey })
    })
    return () => scope.close()
  }, [session, approvalKey])
  // Until approvals for the current list are read, rows show the server status and no Confirm button.
  const approvalState = (grant: Grant): ApprovalState | 'unchecked' | null => {
    if (approvals?.key !== approvalKey) return null
    if (!approvals.state) return 'unchecked'
    const state = approvals.state(grant)
    // The publisher checks the server's current state of the share, which can differ from this list.
    const refusal = refused?.[grant.id]
    const confirmed = Math.max(confirmedAt.current.get(grant.id) ?? -Infinity, created[grant.id] ?? -Infinity)
    return state === 'approved' && refusal !== undefined && refusal > confirmed ? 'mismatch' : state
  }
  const collectionName = (source: GrantSource): string | null => {
    try {
      const found = (collections?.[SOURCE_FORMAT[source.kind].store] ?? []).find((item: { uid: string }) => item.uid === source.uid)
      return found?.getMeta ? found.getMeta()?.name || KINDS[source.kind].untitled : null
    } catch { return null }
  }
  return (
    <div className={CARD}>
      <h3 className="font-medium">Existing shares</h3>
      <button type="button" className={OUTLINE} disabled={working} onClick={() => { setApprovalRound((round) => round + 1); void run(async (scope) => {
        const listed = await scope.control.list()
        scope.assertCurrent()
        setManual(listed)
      }) }}>List shares</button>
      {grants && (!enabled || !live || !automatic) && <p className="text-sm text-[rgb(var(--muted))]">Status at the last successful check.</p>}
      {grants?.length === 0 && <p className="text-sm">No shares.</p>}
      {grants && grants.length > 0 && <ul className="divide-y divide-[rgb(var(--border))]">
        {grants.map((grant) => {
          const approval = approvalState(grant)
          const names = grant.sources.map(collectionName).filter((name) => name !== null)
          const shown = names.length > 2 ? [...names.slice(0, 2), `+${names.length - 2} more`] : names
          const parts = [accessName(grant), ...(shown.length ? [shown.join(', ')] : []),
            approval === 'approved' || approval === null ? PHASE_NAMES[grant.phase] : APPROVAL_NAMES[approval][stillShared(grant) ? 1 : 0]]
          return <li key={grant.id} className="flex flex-wrap items-start justify-between gap-3 py-3 text-sm">
            <div className="min-w-0 space-y-1">
              <p className="break-words"><span className="font-medium">{grant.label}</span>{parts.map((part) => ` · ${part}`).join('')}</p>
              {grant.lastPublishedAt && <p>Last published {new Date(grant.lastPublishedAt).toLocaleString()}</p>}
              {grant.coverageStart && grant.coverageEnd && <p>Coverage {utcDisplay.format(new Date(grant.coverageStart))} to {utcDisplay.format(new Date(grant.coverageEnd))}</p>}
              {grant.phase === 'conflict' && <p>Check the changed item before the recipient retries.</p>}
              {grant.sources.some((source) => source.token === null) && <p>{grant.mode === 'scheduler'
                ? 'A calendar in this share is no longer available. Revoke this share and create a new one.'
                : 'A collection in this share is no longer available. Revoke this share and create a new one.'}</p>}
            </div>
            <div className="flex gap-2">
              {approval === 'needs_confirmation' && canWrite && <button type="button" className={OUTLINE} aria-label={`Confirm share for ${grant.label}`}
                disabled={working} onClick={() => openApproval(grant)}>Confirm</button>}
              <button type="button" className={OUTLINE} aria-label={`Revoke access for ${grant.label}`} disabled={working}
                onClick={() => { setConfirm(grant); setApprove(null); setUncopied(null) }}>Revoke</button>
            </div>
          </li>
        })}
      </ul>}
      {approve && <div className="space-y-2 rounded-md border border-[rgb(var(--border))] p-3 text-sm">
        {approve.missing ? <p>Some collections in this share can&apos;t be found. Revoke this share and create it again.</p> : <>
          <p>Confirm that this share may include:</p>
          {/* Each kind was checked against the collection itself, so a calendar and a notebook with one name stay apart. */}
          <ul>{approve.names?.map((name, index) => {
            const { uid, kind } = approve.grant.sources[index]!
            return <li key={uid}>{name} · {KINDS[kind].one}</li>
          })}</ul>
          {approve.names && <>
            {approve.grant.mode === 'scheduler' && <p>Bookings go to {approve.names[0]}</p>}
            <Warnings scheduler={approve.grant.mode === 'scheduler'} calendars={approve.grant.sources.length}
              kinds={SOURCE_KINDS.filter((kind) => approve.grant.sources.some((source) => source.kind === kind))}
              readOnly={approve.grant.accessLevel === 'read_only'} />
          </>}
        </>}
        <div className="flex gap-2">
          {!approve.missing && <button type="button" className={OUTLINE} disabled={working || !approve.names || !canWrite} onClick={() => { void run(async (scope) => {
            const { writeGrantApproval } = await import('./approval')
            // An approval lets publishers publish the share, so it is saved in a scope that ends as soon as
            // the account can no longer write, which the save checks again before each upload.
            const writer = openOwnerScope(session, 'passive')
            try { await writeGrantApproval(approve.grant, writer) }
            finally { writer.close() }
            scope.assertCurrent()
            confirmedAt.current.set(approve.grant.id, Date.now())
            setApprove(null)
            setApprovalRound((round) => round + 1)
            // The approval is saved; a failed refresh only leaves the last listed status in place.
            const listed = await scope.control.list().catch(() => null)
            scope.assertCurrent()
            if (listed) setManual(listed)
          }) }}>Confirm</button>}
          {/* Cancel stays open while names are looked up; once they are shown, work in progress is the save, which it cannot stop. */}
          <button type="button" className={OUTLINE} disabled={working && !!approve.names} onClick={() => setApprove(null)}>Cancel</button>
        </div>
      </div>}
      {confirm && <div className="space-y-2 rounded-md border border-[rgb(var(--border))] p-3 text-sm">
        <p>{uncopied === 'unknown'
          ? 'Some bookings may not have been added to your calendar. Revoke anyway?'
          : uncopied
            ? `${uncopied} ${uncopied === 1 ? 'booking' : 'bookings'} could not be added to your calendar. Revoke anyway?`
            : `Revoke access for ${confirm.label}?${confirm.sources.some(({ kind }) => kind === 'events') ? ' Events already added to your calendar stay there.' : ''}`}</p>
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
