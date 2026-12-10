import { byteLength, nativeCalendar, readSource, MAX_SNAPSHOT_BYTES, type AssertCurrent, type SourceItem } from './calendar'
import { ControlError, type Grant, type GrantState, type Intent, type OwnerControl } from './control'
import { IntentError, makeSnapshot, prepareIntent, type Projection } from './transactions'
import { serializeNativeItem, type NativeAccount, type NativeItemManager } from './wire'

export interface PublisherContext {
  account: NativeAccount
  control: OwnerControl
  assertCurrent: AssertCurrent
  assertSourcesIdle: (sourceUids: readonly string[]) => Promise<void>
  projection: Projection
  now?: () => number
}

/** What a copy reconcile needs; an owner scope from `openOwnerScope` satisfies it. */
export type CopyContext = Omit<PublisherContext, 'projection'>

const clock = ({ now }: CopyContext) => (now ?? Date.now)()
const sourceUids = (grant: Grant) => grant.sources.map(({ uid }) => uid)
// Scheduler copy work is durable and never blocks publication: the server already serves its bookings as busy.
const expiry = (work: Intent) => work.expiresAt === undefined ? Infinity : Date.parse(work.expiresAt)
export const nextWork = (state: GrantState, now: number) => state.work.find((work) => expiry(work) > now)
export const hasLiveWork = (state: GrantState, now: number) => state.grant.mode === 'full' && !!nextWork(state, now)

/** Read calendars from scratch; each must still be at the revision the grant reports. */
async function scan(context: CopyContext, grant: Grant, count = grant.sources.length) {
  const { assertCurrent, account } = context
  assertCurrent()
  await context.assertSourcesIdle(sourceUids(grant).slice(0, count))
  assertCurrent()
  const manager = account.getCollectionManager()
  const calendars: { items: NativeItemManager; rows: SourceItem[] }[] = []
  for (const { uid, token } of grant.sources.slice(0, count)) {
    const collection = await nativeCalendar(manager, uid, assertCurrent)
    assertCurrent()
    if (!collection || !token || collection.stoken !== token) throw new IntentError('conflict')
    const items = manager.getItemManager(collection)
    calendars.push({ items, rows: await readSource(items, collection, assertCurrent) })
    assertCurrent()
  }
  return calendars
}

/** An in-flight commit may have succeeded despite a lost response. Re-read state on the next poll. */
export async function processWork(context: CopyContext, state: GrantState): Promise<boolean> {
  const { assertCurrent, control } = context
  const { grant } = state
  const work = nextWork(state, clock(context))
  if (!work || !grant.sourceToken) return false
  const expires = expiry(work)
  const copy = grant.mode === 'scheduler'
  let wire
  try {
    // Copies and full-access writes touch only the destination calendar.
    let destination
    try { [destination] = await scan(context, grant, 1) }
    catch (error) {
      // A copy rejection detaches the booking for good, so a transient read failure only retries later.
      if (copy) { assertCurrent(); return true }
      throw error
    }
    const { items, rows } = destination!
    assertCurrent()
    const item = await prepareIntent(state, work, rows, items, assertCurrent)
    assertCurrent()
    wire = serializeNativeItem(item)
    if (item.collectionUid !== grant.sourceUid || wire.uid === grant.sourceUid || wire.etag !== work.nativeEtag
      || wire.content.deleted !== (work.kind === 'delete') || (work.nativeUid !== null && wire.uid !== work.nativeUid)) {
      throw new IntentError('conflict')
    }
    if (byteLength(JSON.stringify(wire)) > MAX_SNAPSHOT_BYTES) throw new IntentError('unavailable')
    await context.assertSourcesIdle([grant.sourceUid])
  } catch (error) {
    assertCurrent()
    if (copy && !(error instanceof IntentError && error.reason !== 'unavailable')) return true
    if (expires > clock(context)) {
      await control.reject(grant, work, error instanceof IntentError ? error.reason : 'unavailable')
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
  let snapshot = null
  try {
    const calendars = await scan(context, grant)
    assertCurrent()
    snapshot = makeSnapshot(state, calendars.map(({ rows }) => rows), projection, clock(context))
  } catch {
    assertCurrent()
    snapshot = null
  }
  assertCurrent()
  const latest = await control.state(grant.id)
  assertCurrent()
  if (latest.grant.generation !== grant.generation || latest.grant.sourceToken !== grant.sourceToken
    || latest.grant.sourceUid !== grant.sourceUid || latest.grant.mode !== grant.mode || latest.grant.zone !== grant.zone
    || sourceUids(latest.grant).join('\n') !== sourceUids(grant).join('\n') || hasLiveWork(latest, clock(context))) return
  if (snapshot) {
    try { await context.assertSourcesIdle(sourceUids(grant)) }
    catch { snapshot = null }
    assertCurrent()
  }
  if (snapshot) {
    try {
      await control.publish(grant, snapshot)
      return
    } catch (error) {
      assertCurrent()
      if (!(error instanceof ControlError) || ![400, 413, 422].includes(error.status)) throw error
    }
  }
  await control.unavailable(grant)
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
