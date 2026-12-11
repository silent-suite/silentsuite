import { isMap, parseDocument } from 'yaml'
import { noteFrontmatter } from '@/app/lib/notes-export'
import type { SourceItem } from './native'

export function projectNote(row: SourceItem, body: string) {
  const { name, mtime } = row.item.getMeta<Record<string, unknown>>()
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

export function readNote(content: string): { body: string; title?: string } | null {
  const opening = /^---\r?\n/.exec(content)
  if (!opening) return { body: content }
  // Slice by offset so line endings and blank lines in the Markdown survive a round trip.
  const closing = /^---(?:\r?\n|$)/gm
  closing.lastIndex = opening[0].length
  const end = closing.exec(content)
  if (!end) return { body: content }
  try {
    const doc = parseDocument(content.slice(opening[0].length, end.index))
    if (doc.errors.length) return null
    if (doc.contents && !isMap(doc.contents)) return { body: content }
    // Read one scalar without resolving aliases or materializing other YAML values.
    const title = doc.get('title')
    if (title !== undefined && typeof title !== 'string') return null
    return { body: content.slice(closing.lastIndex), title }
  } catch {
    return null
  }
}
