import { CalendarDays, CheckSquare, Settings, StickyNote, Users } from 'lucide-react'
import { androidNotesSettingsHref } from '@/app/lib/android-bundle'

const calendar = { href: '/calendar', labelKey: 'calendar', icon: CalendarDays }
const tasks = { href: '/tasks', labelKey: 'tasks', icon: CheckSquare }
const notes = { href: '/notes', labelKey: 'notes', icon: StickyNote }
const contacts = { href: '/contacts', labelKey: 'contacts', icon: Users }
export const settingsNavItem = { href: '/settings', labelKey: 'settings', icon: Settings }
export const browserDataNavItems = [calendar, tasks, notes, contacts]

export const androidNavItems = (notesVisible: boolean) => [
  { ...calendar, href: '/calendar/' },
  { ...tasks, href: '/tasks/' },
  { ...contacts, href: '/contacts/' },
  { ...notes, href: notesVisible ? '/notes/' : androidNotesSettingsHref },
  { ...settingsNavItem, href: '/settings/' },
]

export function isAndroidNavItemActive(pathname: string, href: string): boolean {
  const path = pathname.replace(/\/?$/, '/')
  return href !== androidNotesSettingsHref && path.startsWith(href)
}
