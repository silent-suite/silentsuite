import { describe, expect, it } from 'vitest'
import { buildLocaleCookie, resolveLocale } from '../locale'

describe('resolveLocale', () => {
  it('accepts exactly the allowlisted locales', () => {
    expect(resolveLocale('en')).toBe('en')
    expect(resolveLocale('it')).toBe('it')
    expect(resolveLocale('de')).toBe('de')
  })

  it.each(['fr', 'DE', 'de-DE', 'IT', 'it ', '', undefined, null, 42])('falls back to English for %j', (value) => {
    expect(resolveLocale(value)).toBe('en')
  })
})

describe('buildLocaleCookie', () => {
  it('builds the Secure cookie for HTTPS', () => {
    expect(buildLocaleCookie('it', true)).toBe(
      'silentsuite-locale=it; Path=/; Max-Age=31536000; SameSite=Lax; Secure',
    )
  })

  it('omits Secure on plain HTTP', () => {
    expect(buildLocaleCookie('it', false)).toBe(
      'silentsuite-locale=it; Path=/; Max-Age=31536000; SameSite=Lax',
    )
  })
})
