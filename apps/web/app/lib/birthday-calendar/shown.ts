/**
 * Calendars the user sees: every listed calendar except retired Birthdays calendars.
 *
 * A retired Birthdays calendar (readable marker `retired`) is hidden whatever it holds.
 * Hiding writes nothing. Unreadable content or no marker → shown. Store-internal sync
 * code keeps using the raw calendar list.
 */
import { useMemo } from 'react'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { useCalendarListStore, type CalendarList } from '@/app/stores/use-calendar-list-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { selectRetiredBirthdayCalendarIds, useBirthdayMarkerStore } from './markers'

/** The calendars of `calendars` that are not hidden; the same array when nothing is hidden. */
export function withoutHiddenCalendars<T extends { id: string }>(calendars: T[], hiddenIds: readonly string[]): T[] {
  if (hiddenIds.length === 0) return calendars
  return calendars.filter((calendar) => !hiddenIds.includes(calendar.id))
}

/** Hidden (retired Birthdays) calendar ids of the current account. */
export function hiddenCalendarIds(): readonly string[] {
  return selectRetiredBirthdayCalendarIds(
    useBirthdayMarkerStore.getState().snapshot, getAccountEpoch(), useEtebaseStore.getState().accountFingerprint)
}

/** Non-React getter for the shown calendars. */
export function shownCalendars(): CalendarList[] {
  return withoutHiddenCalendars(useCalendarListStore.getState().calendars, hiddenCalendarIds())
}

/** React hook: hidden (retired Birthdays) calendar ids of the current account. */
export function useHiddenCalendarIds(): readonly string[] {
  const snapshot = useBirthdayMarkerStore((state) => state.snapshot)
  const fingerprint = useEtebaseStore((state) => state.accountFingerprint)
  return selectRetiredBirthdayCalendarIds(snapshot, getAccountEpoch(), fingerprint)
}

/** React hook: the shown calendars, stable while neither the list nor the hidden ids change. */
export function useShownCalendars(): CalendarList[] {
  const calendars = useCalendarListStore((state) => state.calendars)
  const hidden = useHiddenCalendarIds()
  return useMemo(() => withoutHiddenCalendars(calendars, hidden), [calendars, hidden])
}
