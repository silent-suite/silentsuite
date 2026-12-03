import { beforeEach, describe, expect, it } from 'vitest'
import { renderHook } from '@testing-library/react'
import { bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { useCalendarListStore } from '@/app/stores/use-calendar-list-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useBirthdayMarkerStore } from '../markers'
import { hiddenCalendarIds, shownCalendars, useShownCalendars, useShownEventsOf, withoutHiddenCalendars, withoutHiddenEvents } from '../shown'

const calendar = (id: string, name = id) => ({ id, name, color: '#10b981', visible: true, accessLevel: 1 })

describe('shown calendars', () => {
  beforeEach(() => {
    useEtebaseStore.setState({ accountFingerprint: 'fp-a' } as never)
    useCalendarListStore.setState({
      calendars: [calendar('cal-1', 'Personal'), calendar('bday-old', 'Birthdays'), calendar('bday-1', 'Birthdays'), calendar('cal-named', 'Birthdays')],
    })
    useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: 'fp-a', activeIds: ['bday-1'], retiredIds: ['bday-old'] } })
  })

  it('hides retired Birthdays calendars only; active and ordinary "Birthdays" calendars stay', () => {
    expect(shownCalendars().map((entry) => entry.id)).toEqual(['cal-1', 'bday-1', 'cal-named'])
    const { result } = renderHook(() => useShownCalendars())
    expect(result.current.map((entry) => entry.id)).toEqual(['cal-1', 'bday-1', 'cal-named'])
  })

  it('returns the same list when nothing is hidden, and hides nothing for another account', () => {
    const list = [calendar('a'), calendar('b')]
    expect(withoutHiddenCalendars(list, [])).toBe(list)
    bumpAccountEpoch()
    expect(shownCalendars().map((entry) => entry.id)).toEqual(['cal-1', 'bday-old', 'bday-1', 'cal-named'])
  })

  it('the hook keeps a stable array between renders', () => {
    const { result, rerender } = renderHook(() => useShownCalendars())
    const first = result.current
    rerender()
    expect(result.current).toBe(first)
  })

  it('before this session reads the markers, hides only calendars the saved list remembers as Birthdays or could not classify', () => {
    useBirthdayMarkerStore.setState({ snapshot: null })
    useCalendarListStore.setState({
      calendars: [
        { ...calendar('cal-1', 'Personal'), birthdayMarker: 'none' },
        { ...calendar('bday-1', 'Birthdays'), birthdayMarker: 'active' },
        { ...calendar('bday-old', 'Birthdays'), birthdayMarker: 'retired' },
        { ...calendar('legacy', 'Work'), birthdayMarker: 'unknown' },
        { ...calendar('cal-named', 'Birthdays'), birthdayMarker: 'none' },
        calendar('added-here', 'Added'),
      ],
    })
    expect(shownCalendars().map((entry) => entry.id)).toEqual(['cal-1', 'cal-named', 'added-here'])
    // Once read, the projection decides: only retired calendars stay hidden.
    useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: 'fp-a', activeIds: ['bday-1'], retiredIds: ['bday-old'] } })
    expect(hiddenCalendarIds()).toEqual(['bday-old'])
    expect(shownCalendars().map((entry) => entry.id)).toEqual(['cal-1', 'bday-1', 'legacy', 'cal-named', 'added-here'])
  })
})

describe('calendars discovered after the marker read', () => {
  it('hides a discovered calendar the ready read has not covered until its own read; write guards look at the saved list only', () => {
    useEtebaseStore.setState({ accountFingerprint: 'fp-a', collections: { calendar: [{ uid: 'cal-1' }, { uid: 'cal-new' }] } } as never)
    useCalendarListStore.setState({ calendars: [{ ...calendar('cal-1', 'Personal'), birthdayMarker: 'none' }] })
    useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: 'fp-a', activeIds: [], retiredIds: [], readIds: ['cal-1'] } })
    expect(hiddenCalendarIds()).toEqual(['cal-new'])
    expect(hiddenCalendarIds({ savedListOnly: true })).toEqual([])
    useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: 'fp-a', activeIds: [], retiredIds: [], readIds: ['cal-1', 'cal-new'] } })
    expect(hiddenCalendarIds()).toEqual([])
    useEtebaseStore.setState({ collections: { calendar: [] } } as never)
  })
})

describe('shown events', () => {
  const GENERATED = 'ss-bday1-0123456789abcdef0123456789abcdef'
  const event = (id: string, calendarId: string, uid?: string) => ({ id, calendarId, ...(uid ? { uid } : {}) })

  beforeEach(() => {
    useEtebaseStore.setState({ accountFingerprint: 'fp-a' } as never)
    useCalendarListStore.setState({ calendars: [calendar('bday-1', 'Birthdays'), calendar('cal-named', 'Birthdays')] })
    useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: 'fp-a', activeIds: ['bday-1'], retiredIds: ['bday-old'] } })
  })

  it('an active Birthdays calendar shows its generated birthdays only; an ordinary calendar shows the same kinds of items', () => {
    const events = [
      event('generated', 'bday-1', GENERATED),
      event('legacy-uid', 'bday-1', 'hand-added@example.invalid'),
      event('legacy-no-uid', 'bday-1'),
      event('legacy-near', 'bday-1', `${GENERATED}0`),
      event('old', 'bday-old', GENERATED),
      event('own-generated-form', 'cal-named', GENERATED),
      event('own-plain', 'cal-named', 'hand-added@example.invalid'),
      event('own-no-uid', 'cal-named'),
    ]
    const { result } = renderHook(() => useShownEventsOf(events))
    expect(result.current.map((entry) => entry.id)).toEqual(['generated', 'own-generated-form', 'own-plain', 'own-no-uid'])
  })

  it('returns the same array when nothing is left out', () => {
    const events = [event('generated', 'bday-1', GENERATED), event('own', 'cal-named')]
    expect(withoutHiddenEvents(events, ['bday-old'], ['bday-1'])).toBe(events)
    expect(withoutHiddenEvents(events, [], [])).toBe(events)
  })
})
