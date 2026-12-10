import { describe, expect, it } from 'vitest'
import { DISPLAY_VERSION } from '@/app/lib/constants'
import { SUPPORTED_LOCALES } from '@/i18n/locale'
import notes from './current.json'

describe('bundled web release notes', () => {
  it('ships notes for the display version', () => {
    expect(notes.version).toBe(DISPLAY_VERSION)
  })

  it.each(SUPPORTED_LOCALES)('has changes and internal experimental settings links for %s', (locale) => {
    const { changes, experimental } = notes[locale]
    expect(Array.isArray(changes)).toBe(true)
    expect(changes.length).toBeGreaterThan(0)
    for (const change of changes) expect(change.trim()).not.toBe('')
    expect(Array.isArray(experimental)).toBe(true)
    for (const { text, href } of experimental) {
      expect(text.trim()).not.toBe('')
      expect(href).toMatch(/^\/settings\/experimental\/?(#[\w-]+)?$/)
    }
  })
})
