import type { CollectionAccessLevel } from '@silentsuite/core'

export type SharingCollectionType = 'calendar' | 'tasks' | 'contacts' | 'notes'

export type CollectionCard = {
  type: SharingCollectionType
  uid: string
  name: string
  accessLevel?: number
  /** The generated Birthdays calendar: listed for information, never shareable. */
  managed?: boolean
}

export type Member = { username: string; accessLevel: number }

/** Page order of the collection groups. */
export const COLLECTION_TYPES: readonly SharingCollectionType[] = ['calendar', 'contacts', 'tasks', 'notes']

export const COLLECTION_LABELS: Record<SharingCollectionType, string> = {
  calendar: 'Calendar',
  tasks: 'Task list',
  contacts: 'Address book',
  notes: 'Notebook',
}

export const GROUP_LABELS: Record<SharingCollectionType, string> = {
  calendar: 'Calendars',
  tasks: 'Task lists',
  contacts: 'Address books',
  notes: 'Notebooks',
}

export const ACCESS_LEVEL_LABELS: Record<CollectionAccessLevel, string> = {
  admin: 'Admin',
  readWrite: 'Read/write',
  readOnly: 'Read-only',
}

/** Option order for access selects: the least access first, so the default is the safest. */
export const ACCESS_LEVEL_OPTIONS: readonly CollectionAccessLevel[] = ['readOnly', 'readWrite', 'admin']

export const MANAGED_BIRTHDAYS_MESSAGE = 'This Birthdays calendar is generated from your contacts and can’t be shared.'
export const MANAGED_BIRTHDAYS_SUMMARY = 'Generated from your contacts · can’t be shared'

export function collectionName(collection: any, fallback: string): string {
  try {
    return collection?.getMeta?.()?.name || collection?.meta?.name || fallback
  } catch {
    return fallback
  }
}

export function accessLevelLabel(accessLevel?: number): string {
  if (accessLevel === 1) return 'Admin'
  if (accessLevel === 0) return 'Read-only'
  if (accessLevel === 2) return 'Read/write'
  return 'Unknown access'
}

export function accessLevelValue(accessLevel?: number): CollectionAccessLevel {
  if (accessLevel === 1) return 'admin'
  if (accessLevel === 2) return 'readWrite'
  return 'readOnly'
}

export function outgoingInvitationTitle(invitation: any): string {
  return invitation?.username || invitation?.toUsername || 'Unknown recipient'
}

/** "A", "A and B", "A, B and C". */
export function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? ''
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/** First two names, then "+N more". */
export function shortNameList(names: readonly string[]): string {
  if (names.length <= 2) return names.join(', ')
  return `${names.slice(0, 2).join(', ')} +${names.length - 2} more`
}

export function sameName(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false
  return a.trim().toLowerCase() === b.trim().toLowerCase()
}

export type AccessSummary =
  | { state: 'loading' }
  | { state: 'shared' | 'unshared'; summary: string }

export const MEMBERS_UNKNOWN_SUMMARY = 'Couldn’t check who has access'

/**
 * Who can see a collection, as one row summary. A collection counts as shared when it has
 * members other than you, a pending sent invitation, or you are not its admin.
 * Each list is undefined while loading and null when it could not be read. "Only you" is
 * claimed only when both lists were read; an unreadable list is never reported as "Only you".
 */
export function accessSummary(
  card: CollectionCard,
  otherMembers: readonly Member[] | null | undefined,
  pendingNames: readonly string[] | null | undefined,
): AccessSummary {
  if (card.managed) return { state: 'unshared', summary: MANAGED_BIRTHDAYS_SUMMARY }
  if (card.accessLevel !== 1) {
    return { state: 'shared', summary: `Shared with you · ${accessLevelLabel(card.accessLevel)}` }
  }
  const pending = pendingNames ?? []
  const members = otherMembers?.map((member) => member.username) ?? []
  if (members.length > 0 && pending.length > 0) {
    const invites = pending.length === 1 ? '1 invite pending' : `${pending.length} invites pending`
    return { state: 'shared', summary: `${shortNameList(members)} · ${invites}` }
  }
  if (members.length > 0) return { state: 'shared', summary: shortNameList(members) }
  if (pending.length > 0) {
    const suffix = pending.length === 1 ? '(invite pending)' : '(invites pending)'
    return { state: 'shared', summary: `${shortNameList(pending)} ${suffix}` }
  }
  if (otherMembers === null || pendingNames === null) return { state: 'shared', summary: MEMBERS_UNKNOWN_SUMMARY }
  if (otherMembers === undefined || pendingNames === undefined) return { state: 'loading' }
  return { state: 'unshared', summary: 'Only you' }
}

/**
 * Labels that tell collections apart in one message: the name alone when it is unique, the
 * type when names collide across types, and a number when they collide within one type.
 * Every label is unique, even against a collection literally named like a generated label.
 */
export function distinctLabels(cards: readonly CollectionCard[]): Map<string, string> {
  const labels = new Map<string, string>()
  const used = new Set<string>()
  const duplicates: CollectionCard[] = []
  // Unique names keep their text and are reserved first.
  for (const card of cards) {
    if (cards.filter((other) => other.name === card.name).length === 1) {
      labels.set(card.uid, card.name)
      used.add(card.name)
    } else {
      duplicates.push(card)
    }
  }
  for (const card of duplicates) {
    const type = COLLECTION_LABELS[card.type].toLowerCase()
    const sameType = duplicates.filter((other) => other.name === card.name && other.type === card.type)
    const candidate = (n: number) => (n === 0 ? `${card.name} (${type})` : `${card.name} (${type} ${n})`)
    let n = sameType.length === 1 ? 0 : sameType.indexOf(card) + 1
    while (used.has(candidate(n))) n = n === 0 ? 2 : n + 1
    labels.set(card.uid, candidate(n))
    used.add(candidate(n))
  }
  // Callers list labels in map order, so return them in the original card order.
  return new Map(cards.map((card) => [card.uid, labels.get(card.uid) ?? card.name]))
}

/** Honest outcome of a share: names exactly what was sent and what was not. */
export function shareResultMessage(username: string, sent: readonly string[], failed: readonly string[], managed: readonly string[]): string {
  const parts: string[] = []
  if (sent.length > 0) parts.push(`Shared ${joinNames(sent)} with ${username}.`)
  if (failed.length > 0) parts.push(`Not sent: ${joinNames(failed)} — invite again.`)
  if (managed.length > 0) {
    parts.push(`Not sent: ${joinNames(managed)} — a Birthdays calendar is generated from your contacts and can’t be shared.`)
  }
  return parts.join(' ')
}

export function accessChangeMessage(username: string, collection: string, accessLevel: CollectionAccessLevel): string {
  if (accessLevel === 'admin') return `${username} is now an admin of ${collection}.`
  if (accessLevel === 'readWrite') return `${username} can now edit ${collection}.`
  return `${username} can now only view ${collection}.`
}

export function groupCards<T extends { card: CollectionCard }>(rows: readonly T[]): { type: SharingCollectionType; rows: T[] }[] {
  return COLLECTION_TYPES
    .map((type) => ({ type, rows: rows.filter((row) => row.card.type === type) }))
    .filter((group) => group.rows.length > 0)
}
