import { byteLength, nativeCalendar, readSource, MAX_SNAPSHOT_BYTES, type AssertCurrent } from './calendar'
import { ControlError, type Grant, type GrantState, type OwnerControl } from './control'
import { IntentError, makeSnapshot, prepareIntent, type Projection } from './transactions'
import { serializeNativeItem, type NativeAccount } from './wire'

export interface PublisherContext {
  account: NativeAccount
  control: OwnerControl
  assertCurrent: AssertCurrent
  assertSourceIdle: (sourceUid: string) => Promise<void>
  projection: Projection
  now?: () => number
}

const clock = ({ now }: PublisherContext) => (now ?? Date.now)()
export const hasLiveWork = (state: GrantState, now: number) => state.work.some((work) => Date.parse(work.expiresAt) > now)

async function scan(context: PublisherContext, grant: Grant) {
  const { assertCurrent, account } = context
  assertCurrent()
  await context.assertSourceIdle(grant.sourceUid)
  assertCurrent()
  const manager = account.getCollectionManager()
  const collection = await nativeCalendar(manager, grant.sourceUid, assertCurrent)
  assertCurrent()
  if (!collection || !grant.sourceToken || collection.stoken !== grant.sourceToken) throw new IntentError('conflict')
  const items = manager.getItemManager(collection)
  const rows = await readSource(items, collection, assertCurrent)
  assertCurrent()
  return { items, rows }
}

/** An in-flight commit may have succeeded despite a lost response. Re-read state on the next poll. */
export async function processWork(context: PublisherContext, state: GrantState): Promise<boolean> {
  const { assertCurrent, control, projection } = context
  const { grant } = state
  const work = state.work.find((candidate) => Date.parse(candidate.expiresAt) > clock(context))
  if (!work || !grant.sourceToken) return false
  const expires = Date.parse(work.expiresAt)
  let wire
  try {
    const { items, rows } = await scan(context, grant)
    assertCurrent()
    const item = await prepareIntent(state, work, rows, items, projection, assertCurrent)
    assertCurrent()
    wire = serializeNativeItem(item)
    if (item.collectionUid !== grant.sourceUid || wire.uid === grant.sourceUid || wire.etag !== work.nativeEtag
      || wire.content.deleted !== (work.kind === 'delete') || (work.nativeUid !== null && wire.uid !== work.nativeUid)) {
      throw new IntentError('conflict')
    }
    if (byteLength(JSON.stringify(wire)) > MAX_SNAPSHOT_BYTES) throw new IntentError('unavailable')
    await context.assertSourceIdle(grant.sourceUid)
  } catch (error) {
    assertCurrent()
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
    const { rows } = await scan(context, grant)
    assertCurrent()
    snapshot = makeSnapshot(state, rows, projection, clock(context))
  } catch {
    assertCurrent()
    snapshot = null
  }
  assertCurrent()
  const latest = await control.state(grant.id)
  assertCurrent()
  if (latest.grant.generation !== grant.generation || latest.grant.sourceToken !== grant.sourceToken
    || latest.grant.sourceUid !== grant.sourceUid || latest.grant.mode !== grant.mode || latest.grant.zone !== grant.zone
    || hasLiveWork(latest, clock(context))) return
  if (snapshot) {
    try { await context.assertSourceIdle(grant.sourceUid) }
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
