// Compiles accent utilities with the project's Tailwind config, so the token tests can
// rely on which custom property each class reads.

import postcss from 'postcss'
import tailwindcss from 'tailwindcss'
import { describe, expect, it } from 'vitest'
import tailwindConfig from '@/tailwind.config'
import { resolveTokens } from './theme-tokens'

const CLASSES = [
  'text-emerald-500', 'text-emerald-700', 'text-teal-500', 'text-success-500', 'bg-teal-500', 'hover:bg-teal-600',
  'bg-emerald-500', 'bg-emerald-500/15', 'bg-success-500', 'ring-emerald-500', 'border-emerald-500', 'outline-emerald-500',
  'text-emerald-600/[var(--accent-soft-alpha)]', 'bg-[rgb(var(--accent-solid))]',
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

  it('compiles ring colours to the line variable', async () => {
    const result = await postcss([tailwindcss({ ...tailwindConfig, content: [{ raw: 'ring-emerald-500', extension: 'html' }], corePlugins: { preflight: false } })])
      .process('@tailwind utilities;', { from: undefined })
    expect(result.css).toMatch(/--tw-ring-color: rgb\(var\(--accent-line-500\) \/ var\(--tw-ring-opacity/)
  })

  it.each([false, true])('dark=%s: emerald text keeps the text role and teal text its raw shade in the original look', (dark) => {
    const tokens = resolveTokens({ dark })
    expect(tokens['primary-text']).toBe(dark ? '52 211 153' : '4 120 87')
    expect(tokens['accent-teal-text-500']).toBe('16 185 129')
    expect(tokens['accent-text-700']).toBe('4 120 87')
    expect(tokens['accent-soft-alpha']).toBe('0.8')
  })
})
