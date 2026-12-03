/**
 * Requests a Birthdays run from a contact or collection caller (#738).
 *
 * Fire and forget: it never throws or rejects into the caller and is never
 * awaited, so a birthday failure (or a chunk that fails to load) cannot turn a
 * successful contact sync, save or initialization into a failure.
 *
 * The account's own Birthdays calendar is the setting: unless the marker
 * projection shows an active Birthdays calendar this account administers, this
 * does nothing and no Birthdays session code is loaded.
 */
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { selectManagedBirthdayCalendarIds, useBirthdayMarkerStore } from './markers'

/** Etebase CollectionAccessLevel.Admin. */
const ACCESS_ADMIN = 1

/**
 * Whether the current account's local data shows an active Birthdays calendar it
 * administers. Only decides whether a passive run starts its reads; the run itself
 * needs a fresh qualifying calendar before it writes.
 */
export function hasAdministeredActiveBirthdayCalendar(): boolean {
  try {
    const { accountFingerprint, collections } = useEtebaseStore.getState()
    const active = selectManagedBirthdayCalendarIds(useBirthdayMarkerStore.getState().snapshot, getAccountEpoch(), accountFingerprint)
    if (active.length === 0) return false
    return (collections?.calendar ?? []).some((collection: { uid?: unknown; accessLevel?: unknown; isDeleted?: unknown }) => (
      typeof collection?.uid === 'string'
      && active.includes(collection.uid)
      && collection.accessLevel === ACCESS_ADMIN
      && !collection.isDeleted
    ))
  } catch {
    return false
  }
}

export function requestBirthdayReconcile(accountEpoch: number): void {
  if (!isCurrentAccountEpoch(accountEpoch)) return
  if (!hasAdministeredActiveBirthdayCalendar()) return
  void import('./session')
    .then(({ scheduleBirthdayReconcile }) => {
      if (isCurrentAccountEpoch(accountEpoch)) scheduleBirthdayReconcile()
    })
    .catch(() => {
      // Birthday generation never changes the caller's result.
    })
}
