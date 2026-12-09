import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// The collection row, the mobile collection sheet and the empty state are shared by every
// service. Their focus indicators use the focus-ring token, which keeps 3:1 on the page
// and the surface in each appearance (WCAG 1.4.11); the raw brand color does not.

const FILES = [
  'app/components/CollectionListItem.tsx',
  'app/components/MobileCollectionSheet.tsx',
  'app/components/empty-state.tsx',
]

const FORBIDDEN = ['ring-emerald-', 'outline-emerald-', 'outline-[rgb(var(--primary))]']

// A line that turns the outline off must draw a token-colored indicator instead.
const TOKEN_INDICATORS = [
  'ring-[rgb(var(--focus-ring))]',
  'ring-[rgb(var(--primary-text))]',
  'outline-[rgb(var(--focus-ring))]',
]

describe('shared collection focus colors', () => {
  it('uses no raw brand color for focus, and no outline-none without a token indicator', () => {
    const found: string[] = []
    for (const file of FILES) {
      readFileSync(join(process.cwd(), file), 'utf8').split('\n').forEach((line, index) => {
        const where = `${file}:${index + 1}`
        for (const token of FORBIDDEN) {
          if (line.includes(token)) found.push(`${where} uses ${token}`)
        }
        if (/\boutline-none\b/.test(line) && !TOKEN_INDICATORS.some((token) => line.includes(token))) {
          found.push(`${where} turns the outline off with no token-colored indicator`)
        }
      })
    }
    expect(found).toEqual([])
  })
})
