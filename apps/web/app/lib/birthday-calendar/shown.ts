/**
 * Calendars and events the user sees.
 *
 * A retired Birthdays calendar (readable marker `retired`) is hidden whatever it holds.
 * Until this session has read the markers, a calendar the saved list remembers as a
 * Birthdays calendar (or saved before markers were recorded), and a discovered calendar
 * not yet known as ordinary, are hidden too, so neither a reload nor a fresh login paints
 * one that was turned off elsewhere. An active Birthdays calendar shows only
 * its generated birthdays; anything else stored in it stays on the server, unshown.
 * Hiding writes nothing. Unreadable content or no marker → shown. Store-internal sync
 * code keeps using the raw lists.
 */
import { useMemo } from 'react'
import { isGeneratedBirthdayUid } from '@silentsuite/core'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { useCalendarListStore, type CalendarList } from '@/app/stores/use-calendar-list-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import type { CalendarEvent } from '@silentsuite/core'
import {
  NO_BIRTHDAY_CALENDARS,
  isBirthdayProjectionReady,
  selectManagedBirthdayCalendarIds,
  selectRetiredBirthdayCalendarIds,
  useBirthdayMarkerStore,
  type BirthdayMarkerSnapshot,
} from './markers'

/** The calendars of `calendars` that are not hidden; the same array when nothing is hidden. */
export function withoutHiddenCalendars<T extends { id: string }>(calendars: T[], hiddenIds: readonly string[]): T[] {
  if (hiddenIds.length === 0) return calendars
  return calendars.filter((calendar) => !hiddenIds.includes(calendar.id))
}

type Discovered = ReadonlyArray<{ uid?: unknown }> | undefined

function hiddenIdsFor(
  calendars: readonly CalendarList[],
  discovered: Discovered,
  snapshot: BirthdayMarkerSnapshot | null,
  epoch: number,
  fingerprint: string | null,
): readonly string[] {
  if (isBirthdayProjectionReady(snapshot, epoch, fingerprint)) {
    const retired = selectRetiredBirthdayCalendarIds(snapshot, epoch, fingerprint)
    // A calendar discovered after this marker read waits for its own read.
    const read = snapshot?.readIds
    if (!read || !discovered) return retired
    const unread = discovered
      .map((collection) => collection.uid)
      .filter((uid): uid is string => typeof uid === 'string' && !read.includes(uid) && !retired.includes(uid))
    return unread.length === 0 ? retired : [...retired, ...unread]
  }
  const pending = calendars
    .filter((calendar) => calendar.birthdayMarker !== undefined && calendar.birthdayMarker !== 'none')
    .map((calendar) => calendar.id)
  // A discovered calendar the saved list does not know as ordinary (a fresh login) waits too.
  const ordinary = new Set(calendars.filter((calendar) => calendar.birthdayMarker === 'none').map((calendar) => calendar.id))
  for (const collection of discovered ?? []) {
    if (typeof collection.uid === 'string' && !ordinary.has(collection.uid) && !pending.includes(collection.uid)) pending.push(collection.uid)
  }
  return pending.length === 0 ? NO_BIRTHDAY_CALENDARS : pending
}

/**
 * Hidden calendar ids of the current account. `savedListOnly` leaves out discovered
 * calendars not yet in the list, for the write guards, which check list targets.
 */
export function hiddenCalendarIds(options?: { savedListOnly?: boolean }): readonly string[] {
  return hiddenIdsFor(
    useCalendarListStore.getState().calendars,
    options?.savedListOnly ? undefined : useEtebaseStore.getState().collections?.calendar,
    useBirthdayMarkerStore.getState().snapshot,
    getAccountEpoch(),
    useEtebaseStore.getState().accountFingerprint,
  )
}

/** Non-React getter for the shown calendars. */
export function shownCalendars(): CalendarList[] {
  return withoutHiddenCalendars(useCalendarListStore.getState().calendars, hiddenCalendarIds())
}

/** React hook: hidden calendar ids of the current account. */
export function useHiddenCalendarIds(): readonly string[] {
  const calendars = useCalendarListStore((state) => state.calendars)
  const discovered = useEtebaseStore((state) => state.collections?.calendar) as Discovered
  const snapshot = useBirthdayMarkerStore((state) => state.snapshot)
  const fingerprint = useEtebaseStore((state) => state.accountFingerprint)
  const epoch = getAccountEpoch()
  return useMemo(
    () => hiddenIdsFor(calendars, discovered, snapshot, epoch, fingerprint),
    [calendars, discovered, snapshot, epoch, fingerprint],
  )
}

/** React hook: the shown calendars, stable while neither the list nor the hidden ids change. */
export function useShownCalendars(): CalendarList[] {
  const calendars = useCalendarListStore((state) => state.calendars)
  const hidden = useHiddenCalendarIds()
  return useMemo(() => withoutHiddenCalendars(calendars, hidden), [calendars, hidden])
}

/**
 * The events of `events` the user sees: none from a hidden calendar, and only generated
 * birthdays from an active Birthdays calendar. The same array when nothing is left out.
 */
export function withoutHiddenEvents<T extends Pick<CalendarEvent, 'calendarId' | 'uid'>>(
  events: T[],
  hiddenIds: readonly string[],
  activeIds: readonly string[],
): T[] {
  if (hiddenIds.length === 0 && activeIds.length === 0) return events
  const kept = events.filter((event) => {
    const calendarId = event.calendarId ?? 'default'
    if (hiddenIds.includes(calendarId)) return false
    return !activeIds.includes(calendarId) || isGeneratedBirthdayUid(event.uid ?? '')
  })
  return kept.length === events.length ? events : kept
}

/** React hook: the active Birthdays calendar ids of the current account. */
function useActiveBirthdayCalendarIds(): readonly string[] {
  const snapshot = useBirthdayMarkerStore((state) => state.snapshot)
  const fingerprint = useEtebaseStore((state) => state.accountFingerprint)
  return selectManagedBirthdayCalendarIds(snapshot, getAccountEpoch(), fingerprint)
}

/** React hook: `events` without what the user must not see (see withoutHiddenEvents). */
export function useShownEventsOf<T extends Pick<CalendarEvent, 'calendarId' | 'uid'>>(events: T[]): T[] {
  const hidden = useHiddenCalendarIds()
  const active = useActiveBirthdayCalendarIds()
  return useMemo(() => withoutHiddenEvents(events, hidden, active), [events, hidden, active])
}
