import { ControlError, type Grant } from './control'
import type { SourceKind } from './kinds'
import { enforceApproval, hasLiveWork, nextWork, processWork, refreshSnapshot, refusedGrants, type PublisherContext } from './publisher'

const POLL_INTERVAL_MS = 1_500
const RENEW_AFTER_MS = 45_000
const REFRESH_RETRY_MS = 15_000
const MAX_SNAPSHOT_READS = 2
// A passive session wakes after calendar writes and settles within this time even if a share cannot be renewed.
const PASSIVE_WAKE_MS = 60_000

export interface PublisherStatus {
  availability: 'ready' | 'unavailable' | 'disabled'
  grants?: Grant[]
  /** Shares this publisher refused because their approval did not cover the server's state, with the time it checked. */
  refused?: Record<string, number>
  /** Kinds the server can share; absent when it shares single calendars only. */
  kinds?: readonly SourceKind[]
}

// What the owner's approval covers; a share is checked again when this changes.
const approvalKey = (g: Grant) => JSON.stringify([g.mode, g.accessLevel, ...g.sources.map(({ uid, kind }) => `${kind}:${uid}`)])

export interface Poller {
  stop: () => void
  /** Republish the shares covering these sources now, bypassing the retry delay. */
  wake: (sourceUids?: readonly string[]) => void
}

/**
 * Poll intents independently of slower snapshot builds, with one active state read per grant.
 * `passive` sessions (no per-browser opt-in) keep only scheduler shares current: they run at
 * start and after `wake`, and stop polling once every share is fresh with no copies pending.
 */
export function startPolling(
  context: PublisherContext, signal: AbortSignal, update: (status: PublisherStatus) => void, passive = false,
): Poller {
  const { control, assertCurrent } = context
  const inspecting = new Set<string>()
  const refreshing = new Set<string>()
  const latestAttempt = new Map<string, number>()
  const latestCopy = new Map<string, { attempt: string; at: number }>()
  const forceRefresh = new Set<string>()
  // The approval key each share was last checked at, and when a check last started.
  const checked = new Map<string, string>()
  const latestCheck = new Map<string, number>()
  let kinds: readonly SourceKind[] | undefined
  let listing = false
  let enabled = passive
  let stopped = false
  let awakeUntil = Date.now() + PASSIVE_WAKE_MS
  let grants: Grant[] | undefined

  async function inspect(g: Grant) {
    inspecting.add(g.id)
    try {
      const state = await control.state(g.id)
      assertCurrent()
      if (state.grant.sourceUid !== g.sourceUid || state.grant.mode !== g.mode || state.grant.zone !== g.zone) return
      if (!state.grant.sourceToken) return
      const now = Date.now()
      const key = approvalKey(state.grant)
      if (checked.get(g.id) !== key && now - (latestCheck.get(g.id) ?? -Infinity) >= REFRESH_RETRY_MS) {
        // A fresh share may never be renewed, so check its approval once here: an unapproved share is
        // reported unavailable, and the server stops serving it. Publication checks it again each time.
        latestCheck.set(g.id, now)
        await enforceApproval(context, state.grant)
        assertCurrent()
        checked.set(g.id, key)
      }
      const scheduler = state.grant.mode === 'scheduler'
      if (hasLiveWork(state, now)) {
        if (await processWork(context, state)) latestAttempt.delete(g.id)
        return
      }
      const work = scheduler ? nextWork(state, now) : undefined
      const attempt = work && `${work.id}:${work.version}`
      const prior = latestCopy.get(g.id)
      if (work && (!prior || prior.attempt !== attempt || now - prior.at >= REFRESH_RETRY_MS)) {
        // One copy per poll; the same item that did not commit is retried after the refresh delay.
        latestCopy.set(g.id, { attempt: attempt!, at: now })
        await processWork(context, state)
        assertCurrent()
        // A moved or cancelled booking frees time only after a full republish.
        if (work.kind !== 'create') forceRefresh.add(g.id)
        return
      }
      const published = Date.parse(state.grant.lastPublishedAt ?? '')
      const currentCopy = state.grant.phase === 'fresh' || state.grant.phase === 'conflict'
      // Scheduler shares have no lease: a publication stays valid until a covered calendar changes.
      const due = forceRefresh.has(g.id) || !currentCopy
        || (!scheduler && (!Number.isFinite(published) || published > now || now - published >= RENEW_AFTER_MS))
      if (!due || refreshing.has(g.id) || refreshing.size >= MAX_SNAPSHOT_READS
        || now - (latestAttempt.get(g.id) ?? -Infinity) < REFRESH_RETRY_MS) return
      latestAttempt.set(g.id, now)
      forceRefresh.delete(g.id)
      refreshing.add(g.id)
      void refreshSnapshot(context, state).catch(() => undefined).finally(() => refreshing.delete(g.id))
    } catch {
      // A revoked grant, stale generation or interrupted request is reconciled by the next list.
    } finally {
      inspecting.delete(g.id)
    }
  }

  function settled(current: Grant[]) {
    return refreshing.size === 0 && inspecting.size === 0 && forceRefresh.size === 0
      && current.every((g) => g.pendingCopies === 0 && (g.phase === 'fresh' || g.phase === 'conflict') && checked.get(g.id) === approvalKey(g))
  }

  async function tick() {
    if (stopped || signal.aborted || listing || (passive && Date.now() > awakeUntil)) return
    listing = true
    try {
      assertCurrent()
      if (!enabled) {
        kinds = (await control.capability()).kinds
        enabled = true
      }
      const listed = await control.list()
      assertCurrent()
      grants = listed
      update({ availability: 'ready', grants, refused: refusedGrants(control), kinds })
      const current = new Set(grants.map((grant) => grant.id))
      for (const known of [latestAttempt, checked, latestCheck]) for (const id of known.keys()) if (!current.has(id)) known.delete(id)
      const kept = passive ? grants.filter((grant) => grant.mode === 'scheduler') : grants
      // An account without scheduling shares never needs a passive session again.
      if (passive && kept.length === 0) return stop()
      if (passive && settled(kept)) {
        awakeUntil = 0
        return
      }
      for (const grant of kept) if (grant.sourceToken && !inspecting.has(grant.id)) void inspect(grant)
    } catch (error) {
      if (signal.aborted || stopped) return
      if (error instanceof ControlError && error.status === 404) {
        update({ availability: 'disabled' })
        stop()
      } else {
        // Keep known refusals with the cached grants, so a refused share never reads as published.
        update({ availability: 'unavailable', grants, refused: refusedGrants(control), kinds })
      }
    } finally {
      listing = false
    }
  }

  function stop() {
    stopped = true
    clearInterval(timer)
  }

  function wake(sourceUids?: readonly string[]) {
    if (stopped) return
    for (const grant of grants ?? []) {
      if (!sourceUids || grant.sources.some(({ uid }) => sourceUids.includes(uid))) {
        latestAttempt.delete(grant.id)
        latestCopy.delete(grant.id)
      }
    }
    awakeUntil = Date.now() + PASSIVE_WAKE_MS
    void tick()
  }

  const timer = setInterval(() => { void tick() }, POLL_INTERVAL_MS)
  void tick()
  return { stop, wake }
}
