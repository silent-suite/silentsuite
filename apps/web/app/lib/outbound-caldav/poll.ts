import { ControlError, type Grant } from './control'
import { hasLiveWork, processWork, refreshSnapshot, type PublisherContext } from './publisher'

const POLL_INTERVAL_MS = 1_500
const RENEW_AFTER_MS = 45_000
const REFRESH_RETRY_MS = 15_000
const MAX_SNAPSHOT_READS = 2

export interface PublisherStatus {
  availability: 'ready' | 'unavailable' | 'disabled'
  grants?: Grant[]
}

/** Poll intents independently of slower snapshot builds, with one active state read per grant. */
export function startPolling(context: PublisherContext, signal: AbortSignal, update: (status: PublisherStatus) => void): () => void {
  const { control, assertCurrent } = context
  const inspecting = new Set<string>()
  const refreshing = new Set<string>()
  const latestAttempt = new Map<string, number>()
  let listing = false
  let enabled = false
  let stopped = false
  let grants: Grant[] | undefined

  async function inspect(g: Grant) {
    inspecting.add(g.id)
    try {
      const state = await control.state(g.id)
      assertCurrent()
      if (state.grant.sourceUid !== g.sourceUid || state.grant.mode !== g.mode || state.grant.zone !== g.zone) return
      if (!state.grant.sourceToken) return
      const now = Date.now()
      if (hasLiveWork(state, now)) {
        if (await processWork(context, state)) latestAttempt.delete(g.id)
        return
      }
      const published = Date.parse(state.grant.lastPublishedAt ?? '')
      const currentCopy = state.grant.phase === 'fresh' || state.grant.phase === 'conflict'
      const due = !currentCopy || !Number.isFinite(published) || published > now || now - published >= RENEW_AFTER_MS
      if (!due || refreshing.has(g.id) || refreshing.size >= MAX_SNAPSHOT_READS
        || now - (latestAttempt.get(g.id) ?? -Infinity) < REFRESH_RETRY_MS) return
      latestAttempt.set(g.id, now)
      refreshing.add(g.id)
      void refreshSnapshot(context, state).catch(() => undefined).finally(() => refreshing.delete(g.id))
    } catch {
      // A revoked grant, stale generation or interrupted request is reconciled by the next list.
    } finally {
      inspecting.delete(g.id)
    }
  }

  async function tick() {
    if (stopped || signal.aborted || listing) return
    listing = true
    try {
      assertCurrent()
      if (!enabled) enabled = await control.capability()
      grants = await control.list()
      assertCurrent()
      update({ availability: 'ready', grants })
      const current = new Set(grants.map((grant) => grant.id))
      for (const id of latestAttempt.keys()) if (!current.has(id)) latestAttempt.delete(id)
      for (const grant of grants) if (grant.sourceToken && !inspecting.has(grant.id)) void inspect(grant)
    } catch (error) {
      if (signal.aborted || stopped) return
      if (error instanceof ControlError && error.status === 404) {
        update({ availability: 'disabled' })
        stop()
      } else {
        update({ availability: 'unavailable', grants })
      }
    } finally {
      listing = false
    }
  }

  function stop() {
    stopped = true
    clearInterval(timer)
  }

  const timer = setInterval(() => { void tick() }, POLL_INTERVAL_MS)
  void tick()
  return stop
}
