export const SOURCE_KINDS = ['events', 'tasks', 'contacts', 'notes'] as const
export type SourceKind = typeof SOURCE_KINDS[number]

export const MAX_ITEMS = 2000
export const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024
export const SOURCE_FORMAT = {
  events: { extension: '.ics', maxBytes: 128 * 1024, home: 'calendars', store: 'calendar' },
  tasks: { extension: '.ics', maxBytes: 128 * 1024, home: 'calendars', store: 'tasks' },
  contacts: { extension: '.vcf', maxBytes: 256 * 1024, home: 'addressbooks', store: 'contacts' },
  notes: { extension: '.md', maxBytes: 512 * 1024, home: 'notes', store: 'notes' },
} as const

export const PUBLISH_FAILURES = ['item_too_large', 'share_too_large', 'invalid_item', 'source_unavailable'] as const
export type PublishFailure = typeof PUBLISH_FAILURES[number]

export class PublicationError extends Error {
  constructor(readonly reason: PublishFailure) { super(reason) }
}

const encoder = new TextEncoder()

export function byteLength(text: string): number {
  return encoder.encode(text).byteLength
}

export function validHref(href: string, kind: SourceKind): boolean {
  const { extension } = SOURCE_FORMAT[kind]
  return href.length <= 128 && href.endsWith(extension) && /^[A-Za-z0-9._~-]+$/.test(href.slice(0, -extension.length))
}
