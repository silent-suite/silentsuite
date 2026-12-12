import { byteLength, MAX_ITEMS, MAX_SNAPSHOT_BYTES, PublicationError, type PublishFailure } from './kinds'
import { nativeSource, readSource, type AssertCurrent, type SourceItem } from './native'
import { isGrantApproved } from './approval'
import { ControlError, type Grant, type GrantSource, type GrantState, type Intent, type OwnerControl } from './control'
import { IntentError, makeSnapshot, prepareIntent, type Projection } from './transactions'
import { serializeNativeItem, type NativeAccount, type NativeItemManager } from './wire'

export interface PublisherContext {
  account: NativeAccount
  control: OwnerControl
  assertCurrent: AssertCurrent
  assertSourcesIdle: (sources: readonly GrantSource[]) => Promise<void>
  projection: Projection
  now?: () => number
}

/** What a copy reconcile needs; an owner scope from `openOwnerScope` satisfies it. */
export type CopyContext = Omit<PublisherContext, 'projection'>

const clock = ({ now }: CopyContext) => (now ?? Date.now)()
// Scheduler copy work is durable and never blocks publication: the server already serves its bookings as busy.
const expiry = (work: Intent) => work.expiresAt === undefined ? Infinity : Date.parse(work.expiresAt)
export const nextWork = (state: GrantState, now: number) => state.work.find((work) => expiry(work) > now)
export const hasLiveWork = (state: GrantState, now: number) => state.grant.mode === 'full' && !!nextWork(state, now)

// Generations already reported unavailable for a missing approval, per owner control and grant ID.
const refusals = new WeakMap<OwnerControl, Map<string, Set<number>>>()
// Enough to cover stale states that move between recent generations, without growing for ever.
const MAX_REPORTED_GENERATIONS = 32
// When each owner control last found a grant its approval did not cover, by grant ID.
const refusedAt = new WeakMap<OwnerControl, Map<string, number>>()

async function checkApproval(context: CopyContext, grant: Grant) {
  const allowed = await isGrantApproved(context, grant)
  context.assertCurrent()
  const refused = refusedAt.get(context.control) ?? new Map<string, number>()
  refusedAt.set(context.control, refused)
  if (allowed) refused.delete(grant.id)
  else refused.set(grant.id, Date.now())
  return allowed
}

/** The grants this owner control refused at its latest approval check, with the time of that check. */
export function refusedGrants(control: OwnerControl): Record<string, number> {
  return Object.fromEntries(refusedAt.get(control) ?? [])
}

/** Tell the server at most once per generation, so an unapproved share does not loop. */
async function refuse({ control, assertCurrent }: CopyContext, grant: Grant) {
  const byGrant = refusals.get(control) ?? new Map<string, Set<number>>()
  refusals.set(control, byGrant)
  const reported = byGrant.get(grant.id) ?? new Set<number>()
  byGrant.set(grant.id, reported)
  if (reported.has(grant.generation)) return
  // Recorded before sending: a failed or lost report is not repeated for the same generation.
  reported.add(grant.generation)
  if (reported.size > MAX_REPORTED_GENERATIONS) reported.delete(reported.values().next().value!)
  await control.unavailable(grant, 'source_unavailable')
  assertCurrent()
}

/**
 * Check a listed share against the owner's approval even when nothing is due, since a published
 * scheduling share is never renewed: without this, an unapproved one stays served. Resolves to
 * whether the share is approved; an unapproved one is reported unavailable once per generation.
 */
export async function enforceApproval(context: CopyContext, grant: Grant): Promise<boolean> {
  if (await checkApproval(context, grant)) return true
  await refuse(context, grant)
  return false
}

/** Read each source from scratch at the native token reported for that collection. */
async function scan(context: CopyContext, sources: readonly GrantSource[], shareWideLimit = false, growing?: string) {
  const { assertCurrent, account } = context
  assertCurrent()
  await context.assertSourcesIdle(sources)
  assertCurrent()
  const manager = account.getCollectionManager()
  const budget = shareWideLimit ? { items: MAX_ITEMS, bytes: MAX_SNAPSHOT_BYTES } : undefined
  const scanned: { items: NativeItemManager; rows: SourceItem[] }[] = []
  for (const { uid, token, kind } of sources) {
    if (!token) throw new IntentError('conflict')
    const collection = await nativeSource(account, uid, kind, assertCurrent)
    assertCurrent()
    if (!collection || collection.stoken !== token) throw new IntentError('conflict')
    const items = manager.getItemManager(collection)
    scanned.push({ items, rows: await readSource(items, collection, kind, assertCurrent, budget, uid === growing ? 1 : 0) })
    assertCurrent()
  }
  return scanned
}

/** An in-flight commit may have succeeded despite a lost response. Re-read state on the next poll. */
export async function processWork(context: CopyContext, state: GrantState): Promise<boolean> {
  const { assertCurrent, control } = context
  const { grant } = state
  const work = nextWork(state, clock(context))
  if (!work || !grant.sourceToken || grant.accessLevel === 'read_only') return false
  const expires = expiry(work)
  const copy = grant.mode === 'scheduler'
  let wire
  try {
    const source = grant.sources.find(({ uid, kind }) => uid === work.sourceUid && kind === work.sourceKind)
    if (!source || (copy && source.uid !== grant.sourceUid)) throw new IntentError('conflict')
    // Only the owner's encrypted approval, never the server's grant alone, admits a source; check before any read.
    if (!await checkApproval(context, grant)) throw new IntentError('unavailable')
    // A full share's write is sized against the whole publication, so it reads every source.
    const sources = copy ? [source] : grant.sources
    let scanned
    // A create adds a native row, which must still fit the source's listing afterwards.
    try { scanned = await scan(context, sources, !copy, work.kind === 'create' ? source.uid : undefined) }
    catch (error) {
      // A copy rejection detaches the booking for good, so a transient read failure only retries later.
      if (copy) { assertCurrent(); return true }
      throw error
    }
    const { items, rows } = scanned[sources.indexOf(source)]!
    assertCurrent()
    const item = await prepareIntent(state, work, rows, items, assertCurrent, copy ? undefined : scanned.map((read) => read.rows))
    assertCurrent()
    wire = serializeNativeItem(item)
    if (item.collectionUid !== source.uid || wire.uid === source.uid || wire.etag !== work.nativeEtag
      || wire.content.deleted !== (work.kind === 'delete') || (work.nativeUid !== null && wire.uid !== work.nativeUid)) {
      throw new IntentError('conflict')
    }
    if (byteLength(JSON.stringify(wire)) > MAX_SNAPSHOT_BYTES) throw new IntentError('unavailable')
    await context.assertSourcesIdle([source])
  } catch (error) {
    assertCurrent()
    if (copy && !(error instanceof IntentError && error.reason !== 'unavailable')) return true
    if (expires > clock(context)) {
      // A write the share has no room for cannot succeed on a retry either.
      const tooLarge = error instanceof PublicationError && error.reason === 'share_too_large'
      await control.reject(grant, work, error instanceof IntentError ? error.reason : tooLarge ? 'unsupported' : 'unavailable')
    }
    return true
  }
  assertCurrent()
  if (expires > clock(context)) await control.commit(grant, work, wire)
  return true
}

/** Whole-share replacement. A failed scan can explicitly invalidate coverage and never renew it. */
export async function refreshSnapshot(context: PublisherContext, state: GrantState): Promise<void> {
  const { assertCurrent, control, projection } = context
  const { grant } = state
  if (!grant.sourceToken || hasLiveWork(state, clock(context))) return
  // Only the owner's encrypted approval, never the server's grant alone, admits a source; check before any read.
  if (!await enforceApproval(context, grant)) return
  let snapshot
  let reason: PublishFailure = 'source_unavailable'
  try {
    const scanned = await scan(context, grant.sources, grant.mode === 'full')
    assertCurrent()
    snapshot = makeSnapshot(state, scanned.map(({ rows }) => rows), projection, clock(context))
  } catch (error) {
    assertCurrent()
    if (error instanceof PublicationError) reason = error.reason
  }

  const latestState = await control.state(grant.id)
  const { grant: latest } = latestState
  assertCurrent()
  if (latest.generation !== grant.generation || latest.sourceToken !== grant.sourceToken
    || latest.mode !== grant.mode || latest.zone !== grant.zone || latest.accessLevel !== grant.accessLevel
    || latest.sources.length !== grant.sources.length || !latest.sources.every((source, index) => {
      const prior = grant.sources[index]!
      return source.uid === prior.uid && source.kind === prior.kind && source.token === prior.token
    }) || hasLiveWork(latestState, clock(context))) return

  if (snapshot) {
    try { await context.assertSourcesIdle(grant.sources) }
    catch { snapshot = undefined }
    assertCurrent()
  }
  if (snapshot) {
    try {
      await control.publish(grant, snapshot)
      return
    } catch (error) {
      assertCurrent()
      if (error instanceof PublicationError) reason = error.reason
      else if (error instanceof ControlError && [400, 413, 422].includes(error.status)) {
        // The server already recorded fixed validation failures in the same revision guard.
        if (error.code) return
        reason = error.status === 413 ? 'share_too_large' : 'invalid_item'
      } else throw error
    }
  }
  await control.unavailable(grant, reason)
}

const MAX_RECONCILE_ROUNDS = 32

/**
 * Copy every pending booking of one scheduling share into its destination calendar, for example
 * before revoking it. Resolves to the number of bookings that still could not be copied.
 */
export async function reconcileCopies(context: CopyContext, grantId: string): Promise<number> {
  const { assertCurrent, control } = context
  const attempted = new Set<string>()
  for (let round = 0; ; round++) {
    const state = await control.state(grantId)
    assertCurrent()
    const work = state.grant.mode === 'scheduler' ? nextWork(state, clock(context)) : undefined
    const attempt = work && `${work.id}:${work.version}`
    if (!work || attempted.has(attempt!) || round >= MAX_RECONCILE_ROUNDS) return state.grant.pendingCopies
    attempted.add(attempt!)
    try { await processWork(context, state) }
    catch { assertCurrent() } // A failed commit stays pending; the next state read reports it.
  }
}
