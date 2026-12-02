// Compiles accent utilities with the project's Tailwind config, so the token tests can
// rely on which custom property each class reads.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import postcss from 'postcss'
import tailwindcss from 'tailwindcss'
import { describe, expect, it } from 'vitest'
import tailwindConfig from '@/tailwind.config'
import { resolveTokens } from './theme-tokens'

const CLASSES = [
  'text-emerald-500', 'text-emerald-700', 'text-teal-500', 'text-success-500', 'bg-teal-500', 'hover:bg-teal-600',
  'bg-emerald-500', 'bg-emerald-500/15', 'bg-success-500', 'ring-emerald-500', 'border-emerald-500', 'outline-emerald-500',
  'text-emerald-600/[var(--accent-soft-alpha)]', 'bg-[rgb(var(--accent-solid))]',
  'bg-success-700', 'text-success-700', 'text-success-300', 'border-success-500/30', 'bg-success-500/10',
]

// Success states that must keep their green under every accent: [file, text right after
// the opening tag of the element that carries the colours].
const SUCCESS_SITES: [string, string][] = [
  ['app/(auth)/signup/page.tsx', 'Payment confirmed for your'],
  ['app/components/bitcoin-payment-panel.tsx', '{settledMessage}'],
  ['app/(app)/settings/import/page.tsx', '{toast.message}'],
  ['app/(app)/settings/mobile/page.tsx', 'Available now'],
  ['app/(auth)/signup/pending-payment/payment-recovery.tsx', '<Check className="h-5 w-5 shrink-0 text-success-600'],
]

async function compile(): Promise<Record<string, string>> {
  const result = await postcss([tailwindcss({ ...tailwindConfig, content: [{ raw: CLASSES.join(' '), extension: 'html' }], corePlugins: { preflight: false } })])
    .process('@tailwind utilities;', { from: undefined })
  const rules: Record<string, string> = {}
  result.root.walkRules((rule) => {
    const declarations: string[] = []
    rule.walkDecls((decl) => { if (!decl.prop.startsWith('--tw-')) declarations.push(`${decl.prop}: ${decl.value}`) })
    rules[rule.selector.replace(/\\/g, '')] = declarations.join('; ')
  })
  return rules
}

describe('accent utilities', () => {
  it('read the intended custom properties', async () => {
    const rules = await compile()
    const expected: Record<string, RegExp> = {
      '.text-emerald-500': /color: rgb\(var\(--primary-text\) \//,
      '.text-emerald-700': /color: rgb\(var\(--accent-text-700\) \//,
      '.text-teal-500': /color: rgb\(var\(--accent-teal-text-500\) \//,
      '.text-success-500': /color: rgb\(var\(--success-text\) \//,
      '.bg-teal-500': /background-color: rgb\(var\(--accent-solid\) \//,
      '.hover:bg-teal-600:hover': /background-color: rgb\(var\(--accent-solid-hover\) \//,
      '.bg-emerald-500': /background-color: rgb\(var\(--accent-500\) \//,
      '.bg-emerald-500/15': /background-color: rgb\(var\(--accent-500\) \/ 0\.15\)/,
      '.bg-success-500': /background-color: rgb\(16 185 129 \//,
      '.border-emerald-500': /border-color: rgb\(var\(--accent-line-500\) \//,
      '.outline-emerald-500': /outline-color: rgb\(var\(--accent-line-500\) \//,
      '.text-emerald-600/[var(--accent-soft-alpha)]': /color: rgb\(var\(--primary-text\) \/ var\(--accent-soft-alpha\)\)/,
      '.bg-[rgb(var(--accent-solid))]': /background-color: rgb\(var\(--accent-solid\)\)/,
    }
    for (const [selector, pattern] of Object.entries(expected)) expect(rules[selector], selector).toMatch(pattern)
  })

  it('compiles success colours to fixed values that no accent changes', async () => {
    const rules = await compile()
    for (const selector of ['.bg-success-700', '.text-success-700', '.text-success-300', '.border-success-500/30', '.bg-success-500/10']) {
      expect(rules[selector], selector).toMatch(/rgb\(\d+ \d+ \d+ \//)
    }
  })

  it.each(SUCCESS_SITES)('%s keeps its success state on the success palette', (file, marker) => {
    const source = readFileSync(path.join(__dirname, '..', '..', file), 'utf8')
    let index = source.indexOf(marker)
    expect(index, marker).toBeGreaterThan(-1)
    while (index > -1) {
      const element = source.slice(source.lastIndexOf('<', index - 1), index)
      expect(element).toMatch(/success-/)
      expect(element).not.toMatch(/emerald-|teal-|--primary|--accent/)
      index = source.indexOf(marker, index + 1)
    }
  })

  it('compiles ring colours to the line variable, soft rings becoming opaque once a choice is stored', async () => {
    const result = await postcss([tailwindcss({ ...tailwindConfig, content: [{ raw: 'ring-emerald-500 focus:ring-emerald-500/[var(--accent-soft-alpha)]', extension: 'html' }], corePlugins: { preflight: false } })])
      .process('@tailwind utilities;', { from: undefined })
    expect(result.css).toMatch(/--tw-ring-color: rgb\(var\(--accent-line-500\) \/ var\(--tw-ring-opacity/)
    expect(result.css).toMatch(/--tw-ring-color: rgb\(var\(--accent-line-500\) \/ var\(--accent-soft-alpha\)\)/)
  })

  it.each([false, true])('dark=%s: the import list keeps its original selected-colour ring when nothing is stored', (dark) => {
    const source = readFileSync(path.join(__dirname, '..', 'components', 'import', 'ImportListSelector.tsx'), 'utf8')
    expect(source).toContain('ring-[rgb(var(--accent-line-500))] dark:ring-[rgb(var(--accent-line-400))]')
    const tokens = resolveTokens({ dark })
    expect(tokens[dark ? 'accent-line-400' : 'accent-line-500']).toBe(tokens.primary)
    expect(tokens.primary).toBe(dark ? '52 211 153' : '16 185 129')
  })

  it.each([false, true])('dark=%s: emerald text keeps the text role and teal text its raw shade in the original look', (dark) => {
    const tokens = resolveTokens({ dark })
    expect(tokens['primary-text']).toBe(dark ? '52 211 153' : '4 120 87')
    expect(tokens['accent-teal-text-500']).toBe('16 185 129')
    expect(tokens['accent-text-700']).toBe('4 120 87')
    expect(tokens['accent-soft-alpha']).toBe('0.8')
  })
})
