import { editVCardProperty, escapeVCardText, parseProperty, readVCardPropertyValue } from '@silentsuite/core/utils/vcard-parser'

// Keep extended properties on their original content lines. Older cached contacts
// and imported cards can then be edited without migrating or rebuilding metadata.
export const properties = {
  nickname: 'NICKNAME', phoneticGiven: 'X-PHONETIC-FIRST-NAME', phoneticMiddle: 'X-PHONETIC-MIDDLE-NAME',
  phoneticFamily: 'X-PHONETIC-LAST-NAME', role: 'ROLE', website: 'URL', social: 'SOCIALPROFILE',
  im: 'IMPP', anniversary: 'ANNIVERSARY', gender: 'GENDER', relationship: 'RELATED',
  language: 'LANG', timezone: 'TZ', coordinates: 'GEO', date: 'X-ABDATE', calendar: 'CALURI',
  availability: 'FBURL', calendarAddress: 'CALADRURI', kind: 'KIND', member: 'MEMBER',
  pronouns: 'PRONOUNS', expertise: 'EXPERTISE', hobby: 'HOBBY', interest: 'INTEREST',
  birthplace: 'BIRTHPLACE', deathplace: 'DEATHPLACE', deathdate: 'DEATHDATE', directory: 'ORG-DIRECTORY',
  mailer: 'MAILER', sortName: 'SORT-STRING', agent: 'AGENT', deliveryLabel: 'LABEL',
} as const
export type PropertyField = keyof typeof properties
export type Field = PropertyField | 'additional' | 'department' | 'poBox' | 'extended'
export const fieldNames: Field[] = ['additional', 'department', 'poBox', 'extended', ...Object.keys(properties) as PropertyField[]]

const fieldByName = new Map<string, PropertyField>(Object.entries(properties).map(([field, name]) => [name, field as PropertyField]))
for (const [name, field] of Object.entries({
  'X-SOCIALPROFILE': 'social', 'X-ANNIVERSARY': 'anniversary', 'X-EVOLUTION-ANNIVERSARY': 'anniversary',
  'X-SPOUSE': 'relationship', 'X-ABRELATEDNAMES': 'relationship', 'X-NICKNAME': 'nickname',
  'X-AIM': 'im', 'X-JABBER': 'im', 'X-SKYPE': 'im', 'X-SKYPE-USERNAME': 'im', 'X-MSN': 'im',
  'X-YAHOO': 'im', 'X-ICQ': 'im', 'X-SIP': 'im', 'X-GOOGLE-TALK': 'im', 'X-GADUGADU': 'im', 'X-GROUPWISE': 'im',
  'X-MANAGER': 'relationship', 'X-ASSISTANT': 'relationship', 'X-EVOLUTION-SPOUSE': 'relationship',
  'X-GENDER': 'gender', 'X-WAB-GENDER': 'gender', 'X-YOMI-FIRSTNAME': 'phoneticGiven', 'X-YOMI-LASTNAME': 'phoneticFamily',
} as const)) fieldByName.set(name, field)

const uriFields = new Set<PropertyField>(['website', 'social', 'im', 'calendar', 'availability', 'calendarAddress', 'directory', 'member'])
export const typeOptions = {
  website: ['home', 'work', 'other'],
  relationship: ['spouse', 'child', 'parent', 'sibling', 'friend', 'partner', 'kin', 'co-worker', 'colleague', 'emergency', 'contact',
    'acquaintance', 'met', 'co-resident', 'neighbor', 'muse', 'crush', 'date', 'sweetheart', 'me', 'agent', 'other'],
}
function isText(field: PropertyField, params: Record<string, string>) {
  if (params.VALUE) return params.VALUE.toLowerCase() === 'text'
  // Preserve structured separators in GENDER and vCard 3 GEO.
  return !uriFields.has(field) && !['gender', 'coordinates'].includes(field)
}

export function extendedRows(lines: string[]) {
  const parsed = lines.map(parseProperty)
  const labels = new Map<string, number>()
  parsed.forEach((prop, i) => { if (prop.group && prop.name === 'X-ABLABEL') labels.set(prop.group, i) })
  return parsed.flatMap((prop, index) => {
    const field = fieldByName.get(prop.name)
    if (!field) return []
    const labelIndex = labels.get(prop.group)
    const groupLabel = labelIndex !== undefined ? readVCardPropertyValue(lines[labelIndex], true).replace(/^_\$!<(.*)>!\$_$/, '$1') : ''
    return [{ field, index, labelIndex, value: readVCardPropertyValue(lines[index], isText(field, prop.params)),
      label: groupLabel || prop.params['SERVICE-TYPE']?.replace(/\^([n^'])/gi, (_, c: string) => c === "'" ? '"' : c.toLowerCase() === 'n' ? '\n' : '^') || prop.params.TYPE || (prop.name === 'X-SPOUSE' ? 'spouse' : '') }]
  })
}

export function changeProperty(lines: string[], field: PropertyField, index: number, change: { value?: string; label?: string }) {
  const next = [...lines]
  const source = next[index] ?? (field === 'relationship' ? 'RELATED;VALUE=text:' : properties[field] + ':')
  const prop = parseProperty(source)
  let text = isText(field, prop.params)
  let header = source
  if (prop.name === 'SOCIALPROFILE' && change.value !== undefined) {
    text = !isAbsoluteUri(change.value)
    if (text || prop.params.VALUE?.toLowerCase() === 'text') {
      header = editVCardProperty(source, { parameter: ['VALUE', text ? 'text' : 'uri'] }, false)
    }
  }
  let value = change.value
  if (value && prop.name === 'GENDER' && !/^(?:[MFONU]?)(?:;|$)/i.test(value)) {
    // A free-form gender identity is the second GENDER component.
    value = ';' + escapeVCardText(value)
  }
  let line = editVCardProperty(header, { value }, text)
  if (change.label !== undefined) {
    const groupLabel = prop.group ? next.findIndex(entry => {
      const p = parseProperty(entry)
      return p.group === prop.group && p.name === 'X-ABLABEL'
    }) : -1
    if (groupLabel >= 0 || field === 'date') {
      // A label belongs to its group. Isolate an edited row if it shares a
      // group with another value, so that value keeps the original label.
      const shared = prop.group && next.some((entry, i) => i !== index && i !== groupLabel && parseProperty(entry).group === prop.group)
      if (groupLabel >= 0 && !shared) {
        next[groupLabel] = editVCardProperty(next[groupLabel], { value: change.label }, true)
      } else {
        const used = new Set(next.map(entry => parseProperty(entry).group))
        let id = 1
        while (used.has('ITEM' + id)) id++
        const group = 'item' + id
        line = group + '.' + (prop.group ? line.slice(line.indexOf('.') + 1) : line)
        next[index] = line
        next.push(group + '.X-ABLabel:' + escapeVCardText(change.label))
      }
    } else {
      const parameter = field === 'social' && prop.name === 'SOCIALPROFILE' ? 'SERVICE-TYPE' : 'TYPE'
      line = editVCardProperty(line, { parameter: [parameter, change.label] }, isText(field, prop.params))
    }
  }
  next[index] = line
  return next
}

export function removeProperty(lines: string[], index: number) {
  const group = parseProperty(lines[index]).group
  const rest = lines.filter((_, i) => i !== index)
  if (!group) return rest
  const parsed = rest.map(parseProperty)
  if (parsed.some(p => p.group === group && p.name !== 'X-ABLABEL')) return rest
  return rest.filter((_, i) => parsed[i].group !== group || parsed[i].name !== 'X-ABLABEL')
}

export function isAbsoluteUri(value: string) {
  return /^[a-z][a-z0-9+.-]*:/i.test(value)
}

export function safeFieldHref(value: string) {
  try {
    const url = new URL(value)
    return ['https:', 'http:', 'mailto:', 'tel:'].includes(url.protocol) ? url.href : undefined
  } catch {
    return undefined
  }
}
