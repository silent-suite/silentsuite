import { noteFrontmatter } from './note-frontmatter'

/**
 * The published note: frontmatter from the encrypted `name` and `mtime` metadata, then the stored body.
 * Markdown notes can have no metadata at all; like notes export, that publishes without title or date.
 */
export function projectNote(meta: Record<string, unknown> | null | undefined, body: string) {
  const { name, mtime } = meta ?? {}
  const title = typeof name === 'string' && name.trim() ? name : null
  const year = typeof mtime === 'number' ? new Date(mtime).getUTCFullYear() : NaN
  const modified = typeof mtime === 'number' && year >= 0 && year <= 9999 ? mtime : null
  return { title, content: noteFrontmatter({ title, mtime: modified }) + body }
}

export function noteHref(title: string | null): string {
  const slug = title?.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-/, '').slice(0, 118).replace(/-$/, '') || 'note'
  return `${slug}-${crypto.randomUUID().slice(0, 6)}.md`
}

const escapes = { '"': '"', '\\': '\\', n: '\n', r: '\r', t: '\t' } as const

function readTitle(raw: string): string | null {
  const value = raw.trim()
  if (value.startsWith('"')) {
    if (!/^"(?:[^"\\]|\\(?:["\\nrt]|u[0-9A-Fa-f]{4}))*"$/.test(value)) return null
    return value.slice(1, -1).replace(/\\(?:(["\\nrt])|u([0-9A-Fa-f]{4}))/g,
      (_, escape: keyof typeof escapes, hex?: string) => hex ? String.fromCharCode(Number.parseInt(hex, 16)) : escapes[escape])
  }
  if (value.startsWith("'")) {
    return /^'(?:[^']|'')*'$/.test(value) ? value.slice(1, -1).replace(/''/g, "'") : null
  }
  if (!value || /^[\[{|>!&*%`#]/.test(value) || /[ \t]#|:(?:[ \t]|$)/.test(value)) return null
  const keyword = /^(?:null|true|false|~|[+-]?\.inf|\.nan)$/i
  const number = /^[+-]?(?:0[xX][0-9A-Fa-f]+|0[oO][0-7]+|(?:\p{Nd}+(?:\.\p{Nd}*)?|\.\p{Nd}+)(?:[eE][+-]?\p{Nd}+)?)$/u
  if (keyword.test(value) || number.test(value)) return null
  return value
}

/**
 * The recipient's note: an opening header block written as the export writes it, then the Markdown body.
 * The header is accepted only when each non-blank line in it is a `title` or `modified` field, at most once
 * each; `modified` is replaced by the save time. Any other header line (another field, a `#` line, anything
 * unparseable) returns null so the write is refused rather than saved without that text.
 */
export function readNote(content: string): { body: string; title?: string } | null {
  const opening = /^---\r?\n/.exec(content)
  if (!opening) return { body: content }
  // Slice by offset so line endings and blank lines in the Markdown survive a round trip.
  const rest = content.slice(opening[0].length)
  const closing = /(?:^|\r?\n)---(?:\r?\n|$)/.exec(rest)
  if (!closing) return { body: content }
  let title: string | undefined
  let modified = false
  // Both publishers accept the export syntax and single-line string scalars for title.
  for (const line of rest.slice(0, closing.index).split(/\r?\n/)) {
    if (!line.trim()) continue
    const field = /^([A-Za-z0-9_-]+)[ \t]*:[ \t]*([^\n]*)$/.exec(line)
    if (field?.[1] === 'modified' && !modified) {
      modified = true
      continue
    }
    if (field?.[1] !== 'title' || title !== undefined) return null
    const parsed = readTitle(field[2]!)
    if (parsed === null) return null
    title = parsed
  }
  return { body: rest.slice(closing.index + closing[0].length), title }
}
