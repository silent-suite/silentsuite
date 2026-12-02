import { afterEach, describe, expect, it } from 'vitest'
import {
  ACCENT_PRESETS,
  ACCENT_STORAGE_KEY,
  APPEARANCE_INIT_SCRIPT,
  CONTRAST_STORAGE_KEY,
  DEFAULT_APPEARANCE,
  applyAppearance,
  readAppearance,
  saveAppearance,
  type Appearance,
} from '../appearance'

const root = document.documentElement

afterEach(() => {
  localStorage.clear()
  root.removeAttribute('data-accent')
  root.removeAttribute('data-contrast')
})

function runInitScript() {
  // eslint-disable-next-line no-new-func -- runs the exact inline script the layout ships
  new Function(APPEARANCE_INIT_SCRIPT)()
}

describe('appearance storage', () => {
  it('offers six presets with the original emerald first', () => {
    expect(ACCENT_PRESETS).toEqual(['emerald', 'cyan', 'blue', 'violet', 'pink', 'graphite'])
  })

  it('reads the original look when nothing, something unknown or nothing readable is stored', () => {
    expect(readAppearance()).toEqual(DEFAULT_APPEARANCE)
    localStorage.setItem(ACCENT_STORAGE_KEY, 'chartreuse')
    localStorage.setItem(CONTRAST_STORAGE_KEY, 'yes')
    expect(readAppearance()).toEqual(DEFAULT_APPEARANCE)
    expect(readAppearance({ getItem: () => { throw new Error('blocked') } })).toEqual(DEFAULT_APPEARANCE)
    expect(readAppearance(undefined)).toEqual(DEFAULT_APPEARANCE)
  })

  it('saves choices and removes the keys for the original values', () => {
    saveAppearance({ accent: 'violet', increaseContrast: true })
    expect(localStorage.getItem(ACCENT_STORAGE_KEY)).toBe('violet')
    expect(localStorage.getItem(CONTRAST_STORAGE_KEY)).toBe('more')
    expect(readAppearance()).toEqual({ accent: 'violet', increaseContrast: true })
    saveAppearance(DEFAULT_APPEARANCE)
    expect(localStorage.getItem(ACCENT_STORAGE_KEY)).toBeNull()
    expect(localStorage.getItem(CONTRAST_STORAGE_KEY)).toBeNull()
  })

  it('saves only the choice that changed, keeping one made in another tab', () => {
    saveAppearance({ accent: 'blue' })
    saveAppearance({ increaseContrast: true })
    expect(readAppearance()).toEqual({ accent: 'blue', increaseContrast: true })
    saveAppearance({ accent: 'emerald' })
    expect(readAppearance()).toEqual({ accent: 'emerald', increaseContrast: true })
  })

  it('lets a storage failure reach the caller', () => {
    const failing = { setItem: () => { throw new Error('quota') }, removeItem: () => { throw new Error('quota') } }
    expect(() => saveAppearance({ accent: 'blue', increaseContrast: false }, failing)).toThrow('quota')
  })
})

describe('applying the appearance', () => {
  it('sets and clears the <html> attributes, leaving none for the original look', () => {
    applyAppearance({ accent: 'pink', increaseContrast: true })
    expect(root.getAttribute('data-accent')).toBe('pink')
    expect(root.getAttribute('data-contrast')).toBe('more')
    applyAppearance(DEFAULT_APPEARANCE)
    expect(root.hasAttribute('data-accent')).toBe(false)
    expect(root.hasAttribute('data-contrast')).toBe(false)
  })

  it.each<Appearance>([
    DEFAULT_APPEARANCE,
    { accent: 'emerald', increaseContrast: true },
    { accent: 'cyan', increaseContrast: false },
    { accent: 'graphite', increaseContrast: true },
  ])('the inline script applies the same attributes as applyAppearance for %o', (appearance) => {
    saveAppearance(appearance)
    runInitScript()
    const fromScript = [root.getAttribute('data-accent'), root.getAttribute('data-contrast')]
    root.removeAttribute('data-accent')
    root.removeAttribute('data-contrast')
    applyAppearance(readAppearance())
    expect(fromScript).toEqual([root.getAttribute('data-accent'), root.getAttribute('data-contrast')])
  })

  it('the inline script ignores unknown values and unavailable storage', () => {
    localStorage.setItem(ACCENT_STORAGE_KEY, '" onload="x')
    localStorage.setItem(CONTRAST_STORAGE_KEY, 'MORE')
    runInitScript()
    expect(root.hasAttribute('data-accent')).toBe(false)
    expect(root.hasAttribute('data-contrast')).toBe(false)
    const descriptor = Object.getOwnPropertyDescriptor(window, 'localStorage')!
    Object.defineProperty(window, 'localStorage', { configurable: true, get: () => { throw new Error('blocked') } })
    try {
      expect(runInitScript).not.toThrow()
    } finally {
      Object.defineProperty(window, 'localStorage', descriptor)
    }
  })
})
