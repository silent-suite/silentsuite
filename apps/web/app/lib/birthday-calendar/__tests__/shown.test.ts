import { beforeEach, describe, expect, it } from 'vitest'
import { renderHook } from '@testing-library/react'
import { bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { useCalendarListStore } from '@/app/stores/use-calendar-list-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useBirthdayMarkerStore } from '../markers'
import { shownCalendars, useShownCalendars, withoutHiddenCalendars } from '../shown'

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
})
