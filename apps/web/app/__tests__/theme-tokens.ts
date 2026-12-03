// Test helper: resolves the colour tokens app/globals.css gives <html> for one theme
// and appearance state, the way the browser cascade does (matching rule blocks,
// then specificity, then source order; var() substituted on the same element).

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ACCENT_PRESETS, type AccentPreset } from '@/app/lib/appearance'

export type Rgb = [number, number, number]

export interface ThemeState {
  dark: boolean
  /** Stored preset; undefined (or 'emerald') leaves data-accent off. */
  accent?: AccentPreset
  increaseContrast?: boolean
}

export const globalsCss = readFileSync(join(process.cwd(), 'app/globals.css'), 'utf8')

interface Block {
  selectors: string[]
  declarations: Record<string, string>
  order: number
}

/** Top-level rule blocks that target the root element only (:root, .dark and their attribute forms). */
const rootBlocks: Block[] = [...globalsCss.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{};]+)\{([^{}]*)\}/g)]
  .map((match, order) => ({
    selectors: match[1]!.split(',').map((selector) => selector.trim()),
    declarations: Object.fromEntries([...match[2]!.matchAll(/--([\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name!, value!.trim()])),
    order,
  }))
  .filter((block) => block.selectors.every((selector) => /^(:root|\.dark)(\.dark|:not\(\.dark\)|\[data-(accent|contrast)(="[\w-]+")?\])*$/.test(selector)))

function attributes(state: ThemeState): Record<string, string> {
  const result: Record<string, string> = {}
  if (state.accent && state.accent !== 'emerald') result['data-accent'] = state.accent
  if (state.increaseContrast) result['data-contrast'] = 'more'
  return result
}

/** The specificity (class/attribute/pseudo-class count) of a matching selector, or -1. */
function match(selector: string, state: ThemeState): number {
  const attrs = attributes(state)
  let specificity = 0
  for (const [part] of selector.matchAll(/:root|\.dark|:not\(\.dark\)|\[[^\]]+\]/g)) {
    specificity += 1
    if (part === '.dark' && !state.dark) return -1
    if (part === ':not(.dark)' && state.dark) return -1
    const attr = /^\[(data-[\w-]+)(?:="([\w-]+)")?\]$/.exec(part)
    if (attr && (attrs[attr[1]!] === undefined || (attr[2] !== undefined && attrs[attr[1]!] !== attr[2]))) return -1
  }
  return specificity
}

/** Every custom property on <html> for this state, with var() references resolved to "R G B". */
export function resolveTokens(state: ThemeState): Record<string, string> {
  const applied: { specificity: number; order: number; declarations: Record<string, string> }[] = []
  for (const block of rootBlocks) {
    const specificity = Math.max(...block.selectors.map((selector) => match(selector, state)))
    if (specificity >= 0) applied.push({ specificity, order: block.order, declarations: block.declarations })
  }
  applied.sort((a, b) => a.specificity - b.specificity || a.order - b.order)
  const raw: Record<string, string> = {}
  for (const { declarations } of applied) Object.assign(raw, declarations)
  const resolve = (name: string, depth = 0): string => {
    const value = raw[name]
    if (value === undefined) throw new Error(`--${name} is not defined for ${JSON.stringify(state)}`)
    if (depth > 10) throw new Error(`var() cycle at --${name}`)
    const ref = /^var\(--([\w-]+)\)$/.exec(value)
    return ref ? resolve(ref[1]!, depth + 1) : value
  }
  return Object.fromEntries(Object.keys(raw).map((name) => [name, resolve(name)]))
}

export function tokenRgb(tokens: Record<string, string>, name: string): Rgb {
  const value = tokens[name]
  const parts = value?.match(/^(\d+) (\d+) (\d+)$/)
  if (!parts) throw new Error(`--${name} is not an RGB triplet: ${value}`)
  return [Number(parts[1]), Number(parts[2]), Number(parts[3])]
}

export function hexRgb(hex: string): Rgb {
  const value = hex.replace('#', '')
  return [0, 2, 4].map((index) => Number.parseInt(value.slice(index, index + 2), 16)) as Rgb
}

export function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((channel) => {
    const c = channel / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }) as Rgb
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function contrast(a: Rgb, b: Rgb): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (light + 0.05) / (dark + 0.05)
}

/** `top` at `alpha` over an opaque `bottom`, blended in sRGB as browsers do. */
export function composite(top: Rgb, alpha: number, bottom: Rgb): Rgb {
  return top.map((channel, index) => channel * alpha + bottom[index]! * (1 - alpha)) as Rgb
}

export const ORIGINAL_STATES: ThemeState[] = [{ dark: false }, { dark: true }]

/** Every stored-choice state: each preset in each theme with and without Increase contrast, plus Emerald with it. */
export const OPTED_IN_STATES: ThemeState[] = ACCENT_PRESETS.flatMap((accent) =>
  [false, true].flatMap((dark) =>
    (accent === 'emerald' ? [true] : [false, true]).map((increaseContrast) => ({ dark, accent, increaseContrast })),
  ),
)

export function describeState(state: ThemeState): string {
  return `${state.dark ? 'dark' : 'light'} ${state.accent ?? 'emerald'}${state.increaseContrast ? ' + more contrast' : ''}`
}
