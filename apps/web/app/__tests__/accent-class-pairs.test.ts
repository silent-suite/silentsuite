// Every text colour that renders on an accent background, and every accent text colour,
// must keep 4.5:1 once an appearance is chosen in Settings > Experimental.
//
// The scan walks the JSX of every component file. An element's text classes are paired
// with its own background classes, or (when it has none) with those of its nearest
// ancestor that has one, so a parent's tint and a child's text in separate class strings
// still meet (e.g. the calendar drag preview). Ternary branches stay separate
// alternatives. Translucent backgrounds and text are composited in sRGB over the page
// background and the surface. Pairs across component files (a child component's text
// inside another file's tinted container) are listed in CROSS_FILE_PAIRS below.

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'
import resolveConfig from 'tailwindcss/resolveConfig'
import { describe, expect, it } from 'vitest'
import tailwindConfig from '@/tailwind.config'
import { OPTED_IN_STATES, composite, contrast, describeState, hexRgb, resolveTokens, tokenRgb, type Rgb, type ThemeState } from './theme-tokens'

const theme = resolveConfig(tailwindConfig).theme as unknown as Record<'textColor' | 'backgroundColor', Record<string, unknown>>
const WEB = process.cwd()
const ROOTS = [join(WEB, 'app'), join(WEB, '../../packages/ui/src')]
const ACCENT = /emerald|teal|success|--primary|--success|--accent/
const MAX_ALTERNATIVES = 256

/** Text and background classes that meet across component files: a child's text inside another component's tint. */
const CROSS_FILE_PAIRS: { where: string; text: string; bg: string }[] = []

/**
 * Pairs that are not body text, keyed "file: text-class on bg-class". Icons and other
 * graphics need 3:1 (WCAG 1.4.11); decoration and logotypes have no minimum (1.4.3).
 */
const NOT_TEXT: Record<string, { minimum: number; reason: string }> = {
  'app/providers/auth-provider.tsx: text-[rgb(var(--primary))] on bg-[rgb(var(--background))]': { minimum: 1, reason: 'the "app." part of the app.silentsuite.io wordmark on the loading screen (logotype)' },
  'app/components/empty-state.tsx: text-[rgb(var(--primary-text))]/60 on bg-[rgb(var(--primary))]/10': { minimum: 1, reason: 'large decorative illustration icon above the empty-state heading and text' },
  'app/(app)/tasks/page.tsx: text-white on bg-[rgb(var(--accent-solid))]': { minimum: 3, reason: 'check mark icon in the completed-task circle' },
  'app/components/OnboardingChecklist.tsx: text-success-500 on bg-success-500/20': { minimum: 3, reason: 'check mark icon of a completed onboarding step' },
  'app/(app)/calendar/components/EventDialog.tsx: text-emerald-500/80 on bg-[rgb(var(--surface))]/55': { minimum: 3, reason: 'field icons in the event dialog (iconClass)' },
  'app/(app)/calendar/components/EventDialog.tsx: text-emerald-500/80 on bg-[rgb(var(--background))]/60': { minimum: 3, reason: 'field icons in the event dialog (iconClass)' },
}

/**
 * Status colours (amber) that the appearance settings deliberately leave alone and that
 * already fall short in the original look. They must not get worse under any choice
 * (2 % tolerance for the hue of the tint behind them); the shortfall itself is tracked
 * separately.
 */
const STATUS_UNCHANGED: Record<string, string> = {
  'app/(app)/contacts/page.tsx: text-amber-400 on bg-emerald-600/15': 'favourite star icon in a selected contact row (amber-400 is below 3:1 on any light background)',
  'app/(app)/settings/settings-nav.tsx: text-amber-700 on bg-[rgb(var(--primary))]/10': 'trial days note in the active settings item',
  'app/(app)/settings/settings-nav.tsx: text-amber-700 on hover:bg-[rgb(var(--primary))]/5': 'trial days note in a hovered settings item',
}

type Prop = 'text' | 'bg'
interface ClassColour { cls: string; prop: Prop; dark: boolean | null; value: string }
interface Pair { file: string; text: ClassColour; bg: ClassColour | null; under: ClassColour | null }

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === '__tests__' || name === 'node_modules' ? [] : sourceFiles(path)
    return /\.tsx$/.test(name) && !/\.test\.tsx$/.test(name) ? [path] : []
  })
}

function product(sets: string[][][]): string[][] {
  let result: string[][] = [[]]
  for (const options of sets) {
    const next: string[][] = []
    for (const prefix of result) for (const option of options) if (next.length < MAX_ALTERNATIVES) next.push([...prefix, ...option])
    result = next
  }
  return result
}

const words = (text: string) => text.split(/\s+/).filter(Boolean)

/** The class lists an expression can produce, one per alternative. */
function alternatives(node: ts.Node, file: ts.SourceFile, consts: Map<string, ts.Expression>, depth = 0): string[][] {
  if (depth > 8) return [[]]
  const recurse = (child: ts.Node) => alternatives(child, file, consts, depth + 1)
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [words(node.text)]
  if (ts.isTemplateExpression(node)) {
    return product([[words(node.head.text)], ...node.templateSpans.flatMap((span) => [recurse(span.expression), [words(span.literal.text)]])])
  }
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return recurse(node.expression)
  if (ts.isConditionalExpression(node)) return [...recurse(node.whenTrue), ...recurse(node.whenFalse)]
  if (ts.isBinaryExpression(node)) {
    const kind = node.operatorToken.kind
    if (kind === ts.SyntaxKind.AmpersandAmpersandToken) return [...recurse(node.right), []]
    if (kind === ts.SyntaxKind.BarBarToken || kind === ts.SyntaxKind.QuestionQuestionToken) return [...recurse(node.left), ...recurse(node.right)]
    if (kind === ts.SyntaxKind.PlusToken) return product([recurse(node.left), recurse(node.right)])
    return [[]]
  }
  if (ts.isIdentifier(node)) {
    const init = consts.get(node.text)
    return init ? recurse(init) : [[]]
  }
  if (ts.isObjectLiteralExpression(node)) {
    // A lookup table (PRIORITY_COLORS[p]): any one value.
    return node.properties.flatMap((property) => (ts.isPropertyAssignment(property) ? recurse(property.initializer) : []))
  }
  if (ts.isElementAccessExpression(node) || ts.isPropertyAccessExpression(node)) {
    const target = recurse(node.expression)
    return target.length ? target : [[]]
  }
  if (ts.isArrayLiteralExpression(node)) return product(node.elements.map(recurse))
  if (ts.isCallExpression(node)) {
    const callee = node.expression
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'join') return recurse(callee.expression)
    if (ts.isIdentifier(callee) && callee.text === 'cva') {
      // Base classes plus one option per variant group.
      const [base, config] = node.arguments
      const variants = config && ts.isObjectLiteralExpression(config)
        ? config.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText(file) === 'variants')
        : undefined
      const groups = variants && ts.isPropertyAssignment(variants) && ts.isObjectLiteralExpression(variants.initializer)
        ? variants.initializer.properties.flatMap((group) => (ts.isPropertyAssignment(group) ? [recurse(group.initializer)] : []))
        : []
      return product([base ? recurse(base) : [[]], ...groups.map((options) => [...options, []])])
    }
    return product(node.arguments.map(recurse))
  }
  return [[]]
}

function classColours(classes: string[]): ClassColour[] {
  const parsed = classes.flatMap((token) => {
    const match = /^((?:[\w-]+:)*)!?(text|bg)-(.+)$/.exec(token)
    return match ? [{ cls: token, prop: match[2] as Prop, dark: match[1]!.split(':').includes('dark'), value: match[3]!, important: token.includes('!') }] : []
  })
  // An !important colour wins over the plain one for the same property.
  .filter((entry, _index, all) => entry.important || !all.some((other) => other.important && other.prop === entry.prop && other.dark === entry.dark))
  // A base class gives way to a dark: class for the same property in dark mode.
  return parsed.map((entry) => ({
    ...entry,
    dark: entry.dark ? true : parsed.some((other) => other.dark && other.prop === entry.prop) ? false : null,
  }))
}

function scanFile(path: string): Pair[] {
  const file = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const consts = new Map<string, ts.Expression>()
  const collect = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) consts.set(node.name.text, node.initializer)
    ts.forEachChild(node, collect)
  }
  collect(file)
  // A component that takes a className and is given one elsewhere in the file (e.g. cva's
  // buttonVariants({ className })) is reached through alternatives() of that expression.
  const pairs: Pair[] = []
  const name = relative(WEB, path)
  const walk = (node: ts.Node, inheritedText: ClassColour[], inheritedBg: ClassColour[]) => {
    let text = inheritedText
    let bg = inheritedBg
    const attributes = ts.isJsxElement(node) ? node.openingElement.attributes : ts.isJsxSelfClosingElement(node) ? node.attributes : null
    const className = attributes?.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText(file) === 'className')
    if (className?.initializer) {
      const expression = ts.isJsxExpression(className.initializer) ? className.initializer.expression : className.initializer
      const options = expression ? alternatives(expression, file, consts).map(classColours) : []
      for (const colours of options) {
        const texts = colours.filter((c) => c.prop === 'text')
        const bgs = colours.filter((c) => c.prop === 'bg')
        // Own text on own background, else on the nearest ancestor's; a background without
        // text of its own sits under the inherited text. A translucent own background is
        // composited over the ancestor's background (or the page when there is none).
        const pairTexts = texts.length ? texts : bgs.length ? inheritedText : []
        for (const t of pairTexts) {
          if (bgs.length) {
            for (const b of bgs) for (const under of inheritedBg.length ? inheritedBg : [null]) pairs.push({ file: name, text: t, bg: b, under })
          } else if (inheritedBg.length) {
            for (const b of inheritedBg) pairs.push({ file: name, text: t, bg: b, under: null })
          } else {
            pairs.push({ file: name, text: t, bg: null, under: null })
          }
        }
      }
      const ownText = options.flatMap((colours) => colours.filter((c) => c.prop === 'text'))
      const ownBg = options.flatMap((colours) => colours.filter((c) => c.prop === 'bg'))
      if (ownText.length) text = ownText
      if (ownBg.length) bg = ownBg
    }
    ts.forEachChild(node, (child) => walk(child, text, bg))
  }
  walk(file, [], [])
  return pairs
}

interface Colour { rgb: Rgb; alpha: number }

function themeColour(prop: Prop, path: string): string | null {
  const shade = /-(\d+)$/.exec(path)?.[1]
  const group = theme[prop === 'text' ? 'textColor' : 'backgroundColor'][shade ? path.replace(/-\d+$/, '') : path]
  const value = shade && group && typeof group === 'object' ? (group as Record<string, unknown>)[shade] : group
  return typeof value === 'string' ? value : null
}

/** The colour a class paints in this state, or null when it is not a fixed colour (sizes, alignment, currentColor). */
function resolveColour(entry: ClassColour, tokens: Record<string, string>): Colour | null {
  const match = /^(\[[^\]]+\]|[a-z]+(?:-\d+)?)(?:\/(\d+|\[[\d.]+\]|\[var\(--[\w-]+\)\]))?$/.exec(entry.value)
  if (!match) return null
  const alphaVar = /^\[var\(--([\w-]+)\)\]$/.exec(match[2] ?? '')?.[1]
  const alpha = match[2] === undefined ? 1 : alphaVar ? Number(tokens[alphaVar]) : match[2].startsWith('[') ? Number(match[2].slice(1, -1)) : Number(match[2]) / 100
  let css = match[1]!.startsWith('[') ? match[1]!.slice(1, -1) : themeColour(entry.prop, match[1]!)
  if (!css) return null
  const varRef = /^rgb\(var\(--([\w-]+)\)(?: \/ <alpha-value>)?\)$/.exec(css)
  if (varRef) return tokens[varRef[1]!] ? { rgb: tokenRgb(tokens, varRef[1]!), alpha } : null
  if (css === '#fff') css = '#ffffff'
  if (css === '#000') css = '#000000'
  return /^#[0-9a-fA-F]{6}$/.test(css) ? { rgb: hexRgb(css), alpha } : null
}

const appliesIn = (entry: ClassColour, dark: boolean) => entry.dark === null || entry.dark === dark

const pairs: Pair[] = [
  ...ROOTS.flatMap(sourceFiles).flatMap(scanFile),
  ...CROSS_FILE_PAIRS.map(({ where, text, bg }) => ({ file: where, text: classColours([text])[0]!, bg: classColours([bg])[0]!, under: null })),
].filter(({ text, bg }) => ACCENT.test(text.cls) || (bg !== null && ACCENT.test(bg.cls)))

const used = new Set<string>()
const original = [resolveTokens({ dark: false }), resolveTokens({ dark: true })]

/** Contrast of a text class over its background layers, composited over the page or surface. */
function pairContrast(values: Record<string, string>, page: string, text: ClassColour, bg: ClassColour | null, under: ClassColour | null): number {
  const fg = resolveColour(text, values)!
  const layer = bg ? resolveColour(bg, values) : null
  const base = under ? resolveColour(under, values) : null
  const pageRgb = tokenRgb(values, page)
  // Translucent layers stack: the ancestor background over the page, then this one.
  const ground = base ? composite(base.rgb, base.alpha, pageRgb) : pageRgb
  const surface = layer ? composite(layer.rgb, layer.alpha, ground) : ground
  return contrast(composite(fg.rgb, fg.alpha, surface), surface)
}

describe('accent class pairs keep 4.5:1 in every chosen appearance', () => {
  it('finds the accent pairs, including the split calendar drag preview', () => {
    expect(new Set(pairs.map((p) => p.file)).size).toBeGreaterThan(40)
    expect(pairs.some((p) => p.file.endsWith('CalendarGrid.tsx') && p.text.cls === 'text-emerald-600/[var(--accent-soft-alpha)]' && p.bg?.cls === 'bg-emerald-500/20')).toBe(true)
  })

  it.each(OPTED_IN_STATES.map((state) => [describeState(state), state] as const))('%s', (_label, state: ThemeState) => {
    const values = resolveTokens(state)
    const failures = new Set<string>()
    for (const { file, text, bg, under } of pairs) {
      if (![text, bg, under].every((entry) => !entry || appliesIn(entry, state.dark))) continue
      if (!resolveColour(text, values) || (bg && !resolveColour(bg, values)) || (under && !resolveColour(under, values))) continue
      const key = `${file}: ${text.cls} on ${bg?.cls ?? '(page)'}`
      used.add(key)
      for (const page of ['background', 'surface']) {
        const ratio = pairContrast(values, page, text, bg, under)
        const minimum = STATUS_UNCHANGED[key] ? pairContrast(original[state.dark ? 1 : 0]!, page, text, bg, under) * 0.98 : NOT_TEXT[key]?.minimum ?? 4.5
        if (ratio < minimum) failures.add(`${key}${under ? ` (over ${under.cls})` : ''} over ${page}: ${ratio.toFixed(2)}`)
      }
    }
    expect([...failures]).toEqual([])
  })

  it('lists only pairs the scan still finds', () => {
    for (const key of [...Object.keys(NOT_TEXT), ...Object.keys(STATUS_UNCHANGED)]) expect(used.has(key), key).toBe(true)
  })
})
