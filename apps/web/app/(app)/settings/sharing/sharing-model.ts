import type { CollectionAccessLevel } from '@silentsuite/core'

export type SharingCollectionType = 'calendar' | 'tasks' | 'contacts' | 'notes'

export type CollectionCard = {
  type: SharingCollectionType
  uid: string
  name: string
  accessLevel?: number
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
 * `otherMembers` is undefined while loading and null when the member list could not be read;
 * an unknown list is never reported as "Only you".
 */
export function accessSummary(
  card: CollectionCard,
  otherMembers: readonly Member[] | null | undefined,
  pendingNames: readonly string[],
): AccessSummary {
  if (card.accessLevel !== 1) {
    return { state: 'shared', summary: `Shared with you · ${accessLevelLabel(card.accessLevel)}` }
  }
  if (otherMembers === null) return { state: 'shared', summary: MEMBERS_UNKNOWN_SUMMARY }
  const members = otherMembers?.map((member) => member.username) ?? []
  if (members.length > 0 && pendingNames.length > 0) {
    const invites = pendingNames.length === 1 ? '1 invite pending' : `${pendingNames.length} invites pending`
    return { state: 'shared', summary: `${shortNameList(members)} · ${invites}` }
  }
  if (members.length > 0) return { state: 'shared', summary: shortNameList(members) }
  if (pendingNames.length > 0) {
    const suffix = pendingNames.length === 1 ? '(invite pending)' : '(invites pending)'
    return { state: 'shared', summary: `${shortNameList(pendingNames)} ${suffix}` }
  }
  if (!otherMembers) return { state: 'loading' }
  return { state: 'unshared', summary: 'Only you' }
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
