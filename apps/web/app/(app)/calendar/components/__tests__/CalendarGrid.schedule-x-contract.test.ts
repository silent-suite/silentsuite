import 'temporal-polyfill/global'
import { createCalendar, createViewWeek } from '@schedule-x/calendar'
import { describe, expect, it } from 'vitest'

describe('pinned Schedule-X locale contract', () => {
  it('constructs a synchronous mutable locale signal in both directions', () => {
    const calendar = createCalendar({
      views: [createViewWeek()],
      locale: 'en-US',
    }) as any

    expect(calendar.$app.config.locale.value).toBe('en-US')
    calendar.$app.config.locale.value = 'en-GB'
    expect(calendar.$app.config.locale.value).toBe('en-GB')
    calendar.$app.config.locale.value = 'en-US'
    expect(calendar.$app.config.locale.value).toBe('en-US')
  })

  it('ships German and Italian wording for the locales the app passes', () => {
    const calendar = createCalendar({ views: [createViewWeek()], locale: 'de-DE' }) as any
    expect(calendar.$app.translate('Full day- and multiple day events')).toBe('Ganztägige und mehrtägige Termine')
    calendar.$app.config.locale.value = 'it-IT'
    expect(calendar.$app.translate('+ 1 event')).toBe('+ 1 evento')
  })
})
