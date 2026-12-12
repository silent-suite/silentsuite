import { byteLength, SOURCE_FORMAT, type SourceKind } from './kinds'
import { contentLine, readCalendar, single, textValue } from './projection-ical'

export function calendarUID(ics: string, kind: 'events' | 'tasks' = 'events'): string | null {
  if (byteLength(ics) > SOURCE_FORMAT[kind].maxBytes) return null
  const type = kind === 'tasks' ? 'VTODO' : 'VEVENT'
  try {
    const calendar = readCalendar(ics, false, type)
    const recurrenceIds = new Set<string | undefined>()
    let uid: string | null = null
    for (const component of calendar.children) {
      if (component.name !== type) continue
      const property = single(component, 'UID')
      if (!property || property.params.size || !property.value.trim() || byteLength(property.value) > 1024) return null
      const current = textValue(property)
      const recurrence = single(component, 'RECURRENCE-ID')?.value
      if ((uid !== null && uid !== current) || recurrenceIds.has(recurrence)) return null
      uid = current
      recurrenceIds.add(recurrence)
    }
    return uid
  } catch {
    return null
  }
}

/** Web and Android write different vCard versions. Keep their native fields and encoding. */
function cardUID(card: string): string | null {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufffe\uffff]|\r(?!\n)/.test(card)) return null
  const lines = card.replace(/\r?\n[ \t]/g, '').replace(/\r?\n$/, '').split(/\r?\n/)
  if (lines.shift()?.toUpperCase() !== 'BEGIN:VCARD' || lines.pop()?.toUpperCase() !== 'END:VCARD') return null
  let uid: string | null = null
  let version = false
  let hasName = false
  try {
    for (const line of lines) {
      const match = contentLine.exec(line.replace(/^[a-z0-9-]+\./i, ''))
      if (!match) return null
      const [, name, , value] = match
      switch (name!.toUpperCase()) {
        case 'BEGIN':
        case 'END':
          return null
        case 'VERSION':
          if (version || (value !== '3.0' && value !== '4.0')) return null
          version = true
          break
        case 'FN':
          hasName = true
          break
        case 'UID':
          if (uid || !value?.trim() || byteLength(value) > 1024) return null
          uid = textValue({ value, params: new Map() })
          break
      }
    }
  } catch {
    return null
  }
  return version && hasName ? uid : null
}

export function resourceUID(kind: SourceKind, href: string, content: string): string | null {
  if (content.includes('\0') || byteLength(content) > SOURCE_FORMAT[kind].maxBytes) return null
  if (kind === 'notes') return href
  if (kind === 'contacts') return cardUID(content)
  return calendarUID(content, kind)
}

export function projectCalendar(kind: 'events' | 'tasks', content: string): string {
  if (kind !== 'tasks' || !/^BEGIN:VTODO\r?\n/i.test(content)) return content
  // Older task items can store a bare VTODO. DAV needs a calendar envelope.
  return `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//SilentSuite//EN\r\n${content.replace(/\r?\n$/, '')}\r\nEND:VCALENDAR\r\n`
}
