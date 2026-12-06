import { screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useConnectedCalendars } from '@/app/stores/connected-calendars'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { ConnectedCalendarStatus } from '../ConnectedCalendarStatus'

const initialPreferences = usePreferencesStore.getState()
const initialConnected = useConnectedCalendars.getState()

describe('ConnectedCalendarStatus', () => {
  afterEach(() => {
    usePreferencesStore.setState(initialPreferences, true)
    useConnectedCalendars.setState(initialConnected, true)
  })

  it.each([
    ['12h', /1:05:00\s?PM/i],
    ['24h', /13:05:00/],
  ] as const)('shows the last confirmed exchange with the %s preference', (timeFormat, expected) => {
    usePreferencesStore.setState({ timeFormat })
    useConnectedCalendars.setState({
      calendars: [{
        id: 'connected-1', name: 'Team', color: '#10b981', visible: true,
        control: { state: 'active', lastConfirmedExchange: '2026-12-06T13:05:00Z', epoch: 1 },
      }] as never,
    })
    // Format in UTC so the expected wall clock does not depend on the test machine.
    const toLocaleString = Date.prototype.toLocaleString
    const spy = vi.spyOn(Date.prototype, 'toLocaleString').mockImplementation(function (this: Date, locales, options) {
      return toLocaleString.call(this, locales, { ...options, timeZone: 'UTC' })
    })
    try {
      renderWithIntl(<ConnectedCalendarStatus />)
      expect(screen.getByText(/Last confirmed exchange/)).toHaveTextContent(expected)
    } finally {
      spy.mockRestore()
    }
  })
})
