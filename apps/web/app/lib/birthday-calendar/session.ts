/**
 * Account-scoped Birthdays session for the web app.
 *
 * The encrypted collection marker is the setting. This module does not store
 * an enable flag, and it does not publish when the captured account is no
 * longer current.
 */
import { deserializeCalendarEvent, parseBirthdayMarker } from '@silentsuite/core'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { androidDomainVisible, runAndroidDomainWrite } from '@/app/lib/android-presentation'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useCalendarStore } from '@/app/stores/use-calendar-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { disableBirthdayCalendar, enableBirthdayCalendar } from './lifecycle'
import {
  projectBirthdayMarkers,
  resetBirthdayMarkers,
  selectManagedBirthdayCalendarIds,
  publishBirthdayQualifying,
  selectQualifyingBirthdayCalendarIds,
  useBirthdayMarkerStore,
  type QualifyingInventory,
} from './markers'
import { runBirthdayCalendar } from './orchestrate'
import type { BirthdayGates, BirthdayTransport } from './reconcile'
import { hasAdministeredActiveBirthdayCalendar } from './trigger'

const DEBOUNCE_MS = 5000
/** Transport calls that can change the server; any attempt means the visible calendars may be stale. */
const MUTATING = new Set<PropertyKey>(['applyChanges', 'retireCalendar', 'createBirthdayCalendar'])

type Origin = {
  epoch: number
  fingerprint: string
  account: object
  username: string
}

let timer: ReturnType<typeof setTimeout> | null = null
let pendingEpoch: number | null = null

/** Wraps the transport so the caller learns whether this run attempted any server write. */
function recordingWrites(transport: BirthdayTransport): { transport: BirthdayTransport; wrote: () => boolean } {
  let wrote = false
  const wrapped = new Proxy(transport, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (typeof value !== 'function') return value
      if (!MUTATING.has(prop)) return value.bind(target)
      return (...args: unknown[]) => {
        wrote = true
        return value.apply(target, args)
      }
    },
  })
  return { transport: wrapped, wrote: () => wrote }
}

/**
 * After a run that wrote, publish what the server now holds for this account: the
 * collection listing (which picks up a newly created calendar and re-seeds markers),
 * then the calendar events. Only after a write, so a quiet run never refreshes and the
 * refresh-triggered follow-up run ends the cycle.
 */
async function refreshCalendarsAfterWrite(origin: Origin): Promise<void> {
  if (!sameOrigin(origin)) return
  await useEtebaseStore.getState().reconcileCollections()
  if (!sameOrigin(origin)) return
  const engine = useEtebaseStore.getState().syncEngine
  if (engine?.appliesSnapshots) {
    await engine.refreshSnapshots(['etebase.vevent'])
    return
  }
  await useEtebaseStore.getState().refreshCollection('calendar')
  if (!sameOrigin(origin)) return
  const items = await useEtebaseStore.getState().fetchAllItems('calendar', origin.epoch)
  if (!sameOrigin(origin)) return
  const events = []
  for (const item of items) {
    try {
      events.push({ ...deserializeCalendarEvent(item.content), id: item.uid, calendarId: item.collectionUid, ...(item.revision ? { revision: item.revision } : {}) })
    } catch {
      // An item that does not parse is left out; it must not hide the others.
    }
  }
  if (!sameOrigin(origin)) return
  useCalendarStore.getState().syncFromRemote(events)
}

function hasSubtleCrypto(): boolean {
  return Boolean(globalThis.crypto?.subtle)
}

function capture(): Origin | null {
  const live = useEtebaseStore.getState()
  const username = live.account?.user?.username
  if (!live.account || !live.accountFingerprint || typeof username !== 'string' || username.length === 0) return null
  return { epoch: getAccountEpoch(), fingerprint: live.accountFingerprint, account: live.account, username }
}

function sameOrigin(origin: Origin): boolean {
  const live = useEtebaseStore.getState()
  return isCurrentAccountEpoch(origin.epoch)
    && androidDomainVisible('calendar')
    && androidDomainVisible('contacts')
    && live.account === origin.account
    && live.accountFingerprint === origin.fingerprint
}

function gatesFor(origin: Origin): BirthdayGates {
  return {
    accountEpoch: origin.epoch,
    isCurrentEpoch: () => sameOrigin(origin),
    canWrite: () => useAuthStore.getState().canWrite(),
    isOnline: () => useSyncStore.getState().isOnline,
    hasSubtleCrypto,
  }
}

/**
 * The transport uses core's collection helpers, which import the Etebase SDK.
 * Loading it only when a run starts keeps the SDK, and the libsodium it loads
 * (which removes the process error listeners), out of the server pages that
 * import this module for its hooks.
 */
async function createTransport(origin: Origin, gates: BirthdayGates = gatesFor(origin)): Promise<BirthdayTransport> {
  const { createEtebaseBirthdayTransport } = await import('./etebase-transport')
  return createEtebaseBirthdayTransport(origin.account as never, gates)
}

/** Gates for the state check: same account and online only. Write access is not needed, and no write may pass. */
function readGatesFor(origin: Origin): BirthdayGates {
  return {
    accountEpoch: origin.epoch,
    isCurrentEpoch: () => sameOrigin(origin),
    canWrite: () => false,
    isOnline: () => useSyncStore.getState().isOnline,
    hasSubtleCrypto,
  }
}

function ready(origin: Origin): boolean {
  return sameOrigin(origin) && useAuthStore.getState().canWrite() && useSyncStore.getState().isOnline && hasSubtleCrypto()
}

/**
 * A passive run starts its reads only while this account's local data shows an active
 * Birthdays calendar it administers; checked again when the debounce ends.
 */
function passiveReady(origin: Origin): boolean {
  return ready(origin) && hasAdministeredActiveBirthdayCalendar()
}

/** Debounced passive run. A newer schedule for the same process replaces the pending one. */
export function scheduleBirthdayReconcile(): void {
  const origin = capture()
  if (!origin || !passiveReady(origin)) return
  if (timer) clearTimeout(timer)
  pendingEpoch = origin.epoch
  timer = setTimeout(() => {
    timer = null
    if (pendingEpoch !== origin.epoch) return
    pendingEpoch = null
    void runAndroidDomainWrite('calendar', undefined, () => runOrigin(origin))
  }, DEBOUNCE_MS)
}

async function runOrigin(origin: Origin): Promise<void> {
  if (!passiveReady(origin)) return
  try {
    const recorded = recordingWrites(await createTransport(origin))
    if (!passiveReady(origin)) return
    await runBirthdayCalendar({
      accountKey: origin.fingerprint,
      username: origin.username,
      gates: gatesFor(origin),
      transport: recorded.transport,
    })
    if (!sameOrigin(origin)) return
    if (recorded.wrote()) await refreshCalendarsAfterWrite(origin)
    if (!sameOrigin(origin)) return
    await projectMarkers(origin)
    await projectQualifying(origin, recorded.transport)
  } catch {
    // A birthday failure must not surface as a contact-sync or toast failure.
  }
}

/** Publishes qualifying consent from the adapter's fresh inventory (with membership) for this account. */
async function projectQualifying(origin: Origin, transport: BirthdayTransport): Promise<void> {
  if (!sameOrigin(origin)) return
  let inventory: QualifyingInventory | null = null
  try {
    inventory = (await transport.listInventory()) ?? null
  } catch {
    inventory = null
  }
  publishBirthdayQualifying({ epoch: origin.epoch, fingerprint: origin.fingerprint, isCurrent: () => sameOrigin(origin) }, origin.username, inventory)
}

/** Re-reads the content markers of this account's listed calendars into the reactive projection. */
async function projectMarkers(origin: Origin): Promise<void> {
  await projectBirthdayMarkers({
    epoch: origin.epoch,
    fingerprint: origin.fingerprint,
    isCurrent: () => sameOrigin(origin),
  }, useEtebaseStore.getState().collections?.calendar ?? [])
}

/** Managed (active Birthdays) calendar ids for the current account; a stable, shared list. */
export function managedBirthdayCalendarIds(): readonly string[] {
  return selectManagedBirthdayCalendarIds(
    useBirthdayMarkerStore.getState().snapshot, getAccountEpoch(), useEtebaseStore.getState().accountFingerprint)
}

/** Kept for existing callers: same as managedBirthdayCalendarIds. */
export function birthdayActiveCalendarIds(): string[] {
  return [...managedBirthdayCalendarIds()]
}

/** Whether a calendar is a managed Birthdays calendar for the current account. */
export function isManagedBirthdayCalendar(calendarId: string | null | undefined): boolean {
  return Boolean(calendarId) && managedBirthdayCalendarIds().includes(calendarId!)
}

/** React hook: this account's verified qualifying Birthdays calendars (generation is on). */
export function useQualifyingBirthdayCalendarIds(): readonly string[] {
  const snapshot = useBirthdayMarkerStore((state) => state.snapshot)
  const fingerprint = useEtebaseStore((state) => state.accountFingerprint)
  return selectQualifyingBirthdayCalendarIds(snapshot, getAccountEpoch(), fingerprint)
}

/** React hook for the UI: re-renders when this account's managed calendars change. */
export function useManagedBirthdayCalendarIds(): readonly string[] {
  const snapshot = useBirthdayMarkerStore((state) => state.snapshot)
  const fingerprint = useEtebaseStore((state) => state.accountFingerprint)
  return selectManagedBirthdayCalendarIds(snapshot, getAccountEpoch(), fingerprint)
}

/** Drop a leaving account's debounce and marker projection. A newer epoch is left alone. */
export function resetBirthdayProjection(epoch: number): void {
  if (timer && pendingEpoch === epoch) {
    clearTimeout(timer)
    timer = null
    pendingEpoch = null
  }
  resetBirthdayMarkers(epoch)
}

export type BirthdayCalendarState = 'on' | 'off' | 'unknown'

function isOwnActive(
  collection: QualifyingInventory['collections'][number],
  username: string,
): boolean {
  return collection.kind === 'calendar'
    && collection.accessLevel === 'admin'
    && collection.membersComplete
    && collection.members.length === 1
    && collection.members[0] === username
    && collection.content !== null
    && parseBirthdayMarker(collection.content) === 'active'
}

/**
 * Read-only check of this account's Birthdays setting from a fresh listing: on when it
 * has an active Birthdays calendar it administers alone, off when the complete listing
 * shows none, unknown when it cannot tell (offline, incomplete or unreadable listing,
 * account changed). Needs no write access and writes nothing.
 */
export async function checkBirthdayStateFromSession(): Promise<BirthdayCalendarState> {
  const origin = capture()
  if (!origin || !sameOrigin(origin) || !useSyncStore.getState().isOnline) return 'unknown'
  try {
    const transport = await createTransport(origin, readGatesFor(origin))
    if (!sameOrigin(origin)) return 'unknown'
    const inventory = await transport.listInventory()
    if (!sameOrigin(origin) || !inventory.complete) return 'unknown'
    publishBirthdayQualifying({ epoch: origin.epoch, fingerprint: origin.fingerprint, isCurrent: () => sameOrigin(origin) }, origin.username, inventory)
    const calendars = inventory.collections.filter((collection) => collection.kind === 'calendar')
    if (calendars.some((calendar) => isOwnActive(calendar, origin.username))) return 'on'
    // A calendar whose marker or members could not be read might be this account's own.
    const unsure = calendars.some((calendar) => calendar.content === null
      || (calendar.accessLevel === 'admin' && !calendar.membersComplete && parseBirthdayMarker(calendar.content) === 'active'))
    return unsure ? 'unknown' : 'off'
  } catch {
    return 'unknown'
  }
}

export async function enableBirthdayCalendarFromSession(): Promise<{ status: string }> {
  const origin = capture()
  if (!origin || !ready(origin)) return { status: 'skipped' }
  try {
    const recorded = recordingWrites(await createTransport(origin))
    if (!ready(origin)) return { status: 'skipped' }
    const result = await enableBirthdayCalendar({
      accountKey: origin.fingerprint,
      username: origin.username,
      gates: gatesFor(origin),
      transport: recorded.transport,
    })
    if (recorded.wrote()) await refreshCalendarsAfterWrite(origin)
    if (sameOrigin(origin)) await projectMarkers(origin)
    await projectQualifying(origin, recorded.transport)
    return { status: result.status }
  } catch {
    return { status: 'failed' }
  }
}

export async function disableBirthdayCalendarFromSession(): Promise<{ status: string }> {
  const origin = capture()
  if (!origin || !ready(origin)) return { status: 'skipped' }
  try {
    const recorded = recordingWrites(await createTransport(origin))
    if (!ready(origin)) return { status: 'skipped' }
    const result = await disableBirthdayCalendar({
      accountKey: origin.fingerprint,
      username: origin.username,
      gates: gatesFor(origin),
      transport: recorded.transport,
    })
    if (recorded.wrote()) await refreshCalendarsAfterWrite(origin)
    if (sameOrigin(origin)) await projectMarkers(origin)
    await projectQualifying(origin, recorded.transport)
    return { status: result.status }
  } catch {
    return { status: 'failed' }
  }
}
