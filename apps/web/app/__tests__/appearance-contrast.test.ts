import { describe, expect, it } from 'vitest'
import { ACCENT_PRESETS } from '@/app/lib/appearance'
import {
  OPTED_IN_STATES,
  composite,
  contrast,
  describeState,
  globalsCss,
  hexRgb,
  luminance,
  resolveTokens,
  tokenRgb,
  type Rgb,
} from './theme-tokens'

const WHITE: Rgb = [255, 255, 255]

const STOCK_EMERALD: Record<number, string> = {
  50: '#ecfdf5', 100: '#d1fae5', 200: '#a7f3d0', 300: '#6ee7b7', 400: '#34d399', 500: '#10b981',
  600: '#059669', 700: '#047857', 800: '#065f46', 900: '#064e3b', 950: '#022c22',
}

const triplet = (hex: string) => hexRgb(hex).join(' ')

describe('original appearance (no stored choice)', () => {
  it.each([
    [false, { primary: '16 185 129', 'primary-hover': '5 150 105', 'focus-ring': '5 150 105', 'primary-text': '4 120 87', 'primary-strong': '4 120 87', 'primary-strong-hover': '6 95 70', 'danger-text': '185 28 28', foreground: '17 27 39', muted: '71 85 105', border: '200 210 222', background: '252 253 255', surface: '243 245 249', success: '16 185 129', 'success-text': '4 120 87' }],
    [true, { primary: '52 211 153', 'primary-hover': '16 185 129', 'focus-ring': '52 211 153', 'primary-text': '52 211 153', 'primary-strong': '4 120 87', 'primary-strong-hover': '6 95 70', 'danger-text': '248 113 113', foreground: '217 223 232', muted: '163 179 201', border: '37 53 73', background: '10 16 24', surface: '17 27 39', success: '52 211 153', 'success-text': '52 211 153' }],
  ])('dark=%s resolves every role to its pre-appearance value', (dark, expected) => {
    const tokens = resolveTokens({ dark })
    for (const [name, value] of Object.entries(expected)) expect(tokens[name], name).toBe(value)
  })

  it.each([false, true])('dark=%s keeps the emerald scale and the utility mappings on that scale', (dark) => {
    const tokens = resolveTokens({ dark })
    for (const [shade, hex] of Object.entries(STOCK_EMERALD)) expect(tokens[`accent-${shade}`], shade).toBe(triplet(hex))
    for (const shade of [300, 400, 500, 600, 700]) expect(tokens[`accent-line-${shade}`]).toBe(triplet(STOCK_EMERALD[shade]!))
    for (const shade of [400, 500, 600]) expect(tokens[`accent-teal-text-${shade}`]).toBe(triplet(STOCK_EMERALD[shade]!))
    expect(tokens['accent-solid']).toBe(triplet(STOCK_EMERALD[500]!))
    expect(tokens['accent-solid-hover']).toBe(triplet(STOCK_EMERALD[600]!))
    expect(tokens['line-alpha-floor']).toBe('0')
  })
})

describe('presets', () => {
  it.each(ACCENT_PRESETS.filter((accent) => accent !== 'emerald'))('%s matches the emerald luminance of every shade within 2%%', (accent) => {
    const tokens = resolveTokens({ dark: false, accent })
    for (const [shade, hex] of Object.entries(STOCK_EMERALD)) {
      const preset = tokenRgb(tokens, `accent-${shade}`)
      expect(preset.join(' '), `${accent} ${shade} differs from emerald`).not.toBe(triplet(hex))
      const [a, b] = [luminance(preset) + 0.05, luminance(hexRgb(hex)) + 0.05]
      expect(Math.max(a, b) / Math.min(a, b), `${accent} ${shade}`).toBeLessThanOrEqual(1.02)
    }
  })
})

describe.each(OPTED_IN_STATES.map((state) => [describeState(state), state] as const))('%s', (_label, state) => {
  const tokens = resolveTokens(state)
  const rgb = (name: string) => tokenRgb(tokens, name)
  const pages = { background: rgb('background'), surface: rgb('surface') }

  it('keeps the page backgrounds that event chip text is chosen against', () => {
    expect(tokens.background).toBe(state.dark ? '10 16 24' : '252 253 255')
    expect(tokens.surface).toBe(state.dark ? '17 27 39' : '243 245 249')
  })

  it('draws focus rings and accent lines at 3:1 or more on the page and surface', () => {
    for (const name of ['focus-ring', 'accent-line-300', 'accent-line-400', 'accent-line-500', 'accent-line-600', 'accent-line-700']) {
      for (const [page, colour] of Object.entries(pages)) expect(contrast(rgb(name), colour), `${name} on ${page}`).toBeGreaterThanOrEqual(3)
    }
  })

  it('keeps white text at 4.5:1 on every solid fill and the fills at 3:1 on the page', () => {
    for (const name of ['primary-strong', 'primary-strong-hover', 'accent-solid', 'accent-solid-hover']) {
      expect(contrast(WHITE, rgb(name)), `white on ${name}`).toBeGreaterThanOrEqual(4.5)
    }
    for (const name of ['primary-strong', 'accent-solid']) {
      for (const [page, colour] of Object.entries(pages)) expect(contrast(rgb(name), colour), `${name} on ${page}`).toBeGreaterThanOrEqual(3)
    }
    expect(tokens['accent-solid']).not.toBe(tokens['accent-solid-hover'])
    expect(tokens['primary-strong']).not.toBe(tokens['primary-strong-hover'])
  })

  it('keeps accent, teal, status and danger text at 4.5:1 on the page, surface and accent tints', () => {
    for (const name of ['primary-text', 'accent-teal-text-400', 'accent-teal-text-500', 'accent-teal-text-600', 'success-text', 'danger-text']) {
      for (const [page, colour] of Object.entries(pages)) expect(contrast(rgb(name), colour), `${name} on ${page}`).toBeGreaterThanOrEqual(4.5)
    }
    for (const alpha of [0.05, 0.1, 0.15, 0.2]) {
      for (const [page, colour] of Object.entries(pages)) {
        const tint = composite(rgb('primary'), alpha, colour)
        expect(contrast(rgb('primary-text'), tint), `primary-text on ${alpha} primary over ${page}`).toBeGreaterThanOrEqual(4.5)
      }
    }
  })

  if (state.increaseContrast) {
    it('raises text, muted text and borders', () => {
      expect(tokens.foreground).toBe(state.dark ? '255 255 255' : '0 0 0')
      for (const [page, colour] of Object.entries(pages)) {
        expect(contrast(rgb('muted'), colour), `muted on ${page}`).toBeGreaterThanOrEqual(state.dark ? 4.5 : 7)
        expect(contrast(rgb('border'), colour), `border on ${page}`).toBeGreaterThanOrEqual(3)
      }
      expect(tokens['line-alpha-floor']).toBe('1')
    })
  }
})

describe('faded separators', () => {
  it('lets Increase contrast make every faded border solid (the loading shimmer excepted)', () => {
    const start = globalsCss.indexOf('.skeleton-shimmer {')
    const css = globalsCss.slice(0, start) + globalsCss.slice(globalsCss.indexOf('}', start))
    const faded = [...css.matchAll(/rgb\(var\(--border\) \/ ([^)]+)\)/g)].map((match) => match[1]!)
    expect(faded.length).toBeGreaterThan(10)
    for (const alpha of faded) expect(alpha).toMatch(/^max\(0?\.\d+, var\(--line-alpha-floor$/)
  })
})
