import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// Notes controls draw focus and status colors from the theme tokens, so every
// focus indicator keeps 3:1 and every status text 4.5:1 in each appearance
// (WCAG 1.4.11 and 1.4.3). This scan keeps the raw brand colors from coming back.

const NOTES_DIR = 'app/(app)/notes'
const FILES = [
  ...readdirSync(join(process.cwd(), NOTES_DIR))
    .filter((name) => name.endsWith('.tsx'))
    .map((name) => `${NOTES_DIR}/${name}`),
  'app/components/NotebookListPanel.tsx',
]

const FORBIDDEN = [
  'ring-emerald-',
  'outline-emerald-',
  'outline-[rgb(var(--primary))]',
  'text-amber-500',
  "color: 'rgb(16, 185, 129)'",
]

// A line that turns the outline off must draw a token-colored indicator instead.
const TOKEN_INDICATORS = [
  'ring-[rgb(var(--focus-ring))]',
  'ring-[rgb(var(--primary-text))]',
  'outline-[rgb(var(--focus-ring))]',
]

const ALLOWED_OUTLINE_NONE: Record<string, string> = {
  [`${NOTES_DIR}/NoteMarkdownPreview.tsx: data-note-preview="format-anyway"`]:
    'a tabIndex={-1} box that only receives focus from code, after Format anyway',
}

function findings(): string[] {
  const found: string[] = []
  for (const file of FILES) {
    const lines = readFileSync(join(process.cwd(), file), 'utf8').split('\n')
    lines.forEach((line, index) => {
      const where = `${file}:${index + 1}`
      for (const token of FORBIDDEN) {
        if (line.includes(token)) found.push(`${where} uses ${token}`)
      }
      if (/\boutline-none\b/.test(line) && !TOKEN_INDICATORS.some((token) => line.includes(token))) {
        const allowed = Object.keys(ALLOWED_OUTLINE_NONE).some((key) => {
          const [keyFile, marker] = key.split(': ')
          return keyFile === file && line.includes(marker)
        })
        if (!allowed) found.push(`${where} turns the outline off with no token-colored indicator`)
      }
    })
  }
  return found
}

describe('Notes focus and status colors', () => {
  it('scans the Notes page, its components and the notebook panel', () => {
    expect(FILES).toContain(`${NOTES_DIR}/page.tsx`)
    expect(FILES).toContain(`${NOTES_DIR}/MarkdownEditor.tsx`)
    expect(FILES).toContain(`${NOTES_DIR}/NoteMarkdownPreview.tsx`)
    expect(FILES).toContain('app/components/NotebookListPanel.tsx')
  })

  it('uses no raw brand color for focus or status, and no outline-none without a token ring', () => {
    expect(findings()).toEqual([])
  })

  it('allows the format-anyway box only while it exists', () => {
    const preview = readFileSync(join(process.cwd(), `${NOTES_DIR}/NoteMarkdownPreview.tsx`), 'utf8')
    expect(preview).toMatch(/tabIndex=\{-1\} className="outline-none" data-note-preview="format-anyway"/)
  })
})
