import { render } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import deMessages from '@/messages/de.json'
import type { CalendarEventExternal } from '@schedule-x/calendar'
import { afterEach, describe, expect, it } from 'vitest'
import 'temporal-polyfill/global'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { MonthGridEventChip, TimeGridEventChip } from '../ScheduleXEventChips'

const initialPreferences = usePreferencesStore.getState()

const event: CalendarEventExternal = {
  id: 'e1',
  title: 'Zahnarzt',
  start: Temporal.ZonedDateTime.from('2026-12-07T13:05:00+00:00[UTC]'),
  end: Temporal.ZonedDateTime.from('2026-12-07T14:30:00+00:00[UTC]'),
}

function renderGerman(timeFormat: '12h' | '24h') {
  usePreferencesStore.setState({ timeFormat, defaultTimezone: 'UTC' })
  return render(
    <NextIntlClientProvider locale="de" messages={deMessages}>
      <div className="sx__time-grid-event"><div data-testid="time" className="sx__time-grid-event-inner"><TimeGridEventChip calendarEvent={event} /></div></div>
      <div data-testid="month" className="sx__month-grid-event"><MonthGridEventChip calendarEvent={event} /></div>
    </NextIntlClientProvider>,
  )
}

describe('Schedule-X event chips', () => {
  afterEach(() => usePreferencesStore.setState(initialPreferences, true))

  it('show German chip times with the 12-hour preference', () => {
    const { getByTestId } = renderGerman('12h')
    expect(getByTestId('time')).toHaveTextContent('Zahnarzt1:05 PM – 2:30 PM')
    expect(getByTestId('month')).toHaveTextContent('1:05 PMZahnarzt')
  })

  it('show German chip times with the 24-hour preference', () => {
    const { getByTestId } = renderGerman('24h')
    expect(getByTestId('time')).toHaveTextContent('Zahnarzt13:05 – 14:30')
    expect(getByTestId('month')).toHaveTextContent('13:05Zahnarzt')
  })

  it('show no time on an all-day month chip', () => {
    usePreferencesStore.setState({ timeFormat: '12h', defaultTimezone: 'UTC' })
    const { container } = render(
      <NextIntlClientProvider locale="de" messages={deMessages}>
        <MonthGridEventChip calendarEvent={{ ...event, start: Temporal.PlainDate.from('2026-12-07'), end: Temporal.PlainDate.from('2026-12-07') }} />
      </NextIntlClientProvider>,
    )
    expect(container).toHaveTextContent(/^Zahnarzt$/)
  })
})
