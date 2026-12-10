import type { Contact } from '@silentsuite/core'

type AvatarContact = Pick<Contact, 'displayName' | 'name'>

/** Up to two initials from the structured name, else from the display name. */
export function getInitials(contact: AvatarContact): string {
  const { given, family } = contact.name
  if (given && family) return `${given[0]}${family[0]}`.toUpperCase()
  if (given) return given[0]!.toUpperCase()
  if (family) return family[0]!.toUpperCase()
  const parts = contact.displayName.trim().split(/\s+/)
  if (parts.length >= 2) return `${parts[0]![0]}${parts[parts.length - 1]![0]}`.toUpperCase()
  if (parts[0]) return parts[0][0]!.toUpperCase()
  return '?'
}

/** A stable background class for an initials avatar. */
export function nameColor(name: string): string {
  let hash = 0
  for (let i = 0; i < name.length; i++) {
    hash = name.charCodeAt(i) + ((hash << 5) - hash)
  }
  const colors = [
    'bg-[#059669]', 'bg-blue-600', 'bg-purple-600', 'bg-pink-600',
    'bg-amber-600', 'bg-cyan-600', 'bg-rose-600', 'bg-indigo-600',
  ]
  return colors[Math.abs(hash) % colors.length]!
}

/** Only photos embedded in the card are shown; a photo given as a link would be a request to that host. */
export function isEmbeddedPhoto(photoUrl: Contact['photoUrl']): photoUrl is string {
  return !!photoUrl && /^(data:image\/|blob:)/i.test(photoUrl)
}
