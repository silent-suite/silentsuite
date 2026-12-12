const MAX_OBJECT_BYTES = 128 * 1024
const MAX_LINES = 4096
const encoder = new TextEncoder()

export type Property = { value: string; params: ReadonlyMap<string, string> }
export type Component = { name: string; properties: Map<string, Property[]>; children: Component[] }

const contained = new Map([
  ['VEVENT', new Set(['VALARM'])],
  ['VTODO', new Set(['VALARM'])],
  ['VTIMEZONE', new Set(['STANDARD', 'DAYLIGHT'])],
])

const relevant = new Set([
  'VERSION', 'METHOD', 'UID', 'DTSTART', 'DTEND', 'DURATION', 'STATUS', 'TRANSP',
  'RRULE', 'RDATE', 'EXDATE', 'RECURRENCE-ID', 'EXRULE', 'TZID', 'TZOFFSETFROM', 'TZOFFSETTO',
])

export function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error('Unsupported calendar data')
}

function unfoldedLines(ics: string): string[] {
  requireValid(typeof ics === 'string' && ics.length <= MAX_OBJECT_BYTES &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\r(?!\n)/.test(ics))
  const physical = ics.split(/\r?\n/)
  if (physical.at(-1) === '') physical.pop()
  requireValid(physical.length <= MAX_LINES)

  const logical: string[] = []
  for (const line of physical) {
    requireValid(line.length > 0)
    if (/^[ \t]/.test(line)) {
      requireValid(logical.length > 0)
      logical[logical.length - 1] += line.slice(1)
    } else {
      logical.push(line)
    }
  }
  return logical
}

export function calendarBytes(ics: string): number {
  requireValid(typeof ics === 'string' && ics.length <= MAX_OBJECT_BYTES)
  const bytes = encoder.encode(ics).length
  requireValid(bytes <= MAX_OBJECT_BYTES)
  return bytes
}

// Parameters are scanned before the value so colons and semicolons in quoted
// metadata cannot turn into event properties.
export const contentLine = /^([a-z0-9-]+)((?:;[a-z0-9-]+=(?:"[^"]*"|[^";:,]*)(?:,(?:"[^"]*"|[^";:,]*))*)*):([\s\S]*)$/i
const paramField = /;([a-z0-9-]+)=((?:"[^"]*"|[^";:,]*)(?:,(?:"[^"]*"|[^";:,]*))*)/gi

function paramsFor(fields: string): Map<string, string> {
  const params = new Map<string, string>()
  for (const [, rawName, rawValue] of fields.matchAll(paramField)) {
    const name = rawName!.toUpperCase()
    const value = rawValue!
    requireValid(!params.has(name) && /^(?:"[^"]+"|[^",]+)$/.test(value))
    params.set(name, value.replace(/^"(.*)"$/, '$1'))
  }
  return params
}

export function readCalendar(ics: string, allowBareEvent: boolean, type: 'VEVENT' | 'VTODO' = 'VEVENT'): Component {
  const stack: Component[] = []
  let root: Component | undefined
  for (const line of unfoldedLines(ics)) {
    const match = contentLine.exec(line)
    requireValid(match)
    const [, rawName, fields, value] = match
    const name = rawName!.toUpperCase()
    const parent = stack.at(-1)
    if (name === 'BEGIN') {
      const componentName = value!.toUpperCase()
      requireValid(!fields && (parent
        ? (parent.name === 'VCALENDAR' ? componentName === type || componentName === 'VTIMEZONE'
          : contained.get(parent.name)?.has(componentName))
        : !root && (componentName === 'VCALENDAR' || (allowBareEvent && componentName === 'VEVENT'))))
      const component: Component = { name: componentName, properties: new Map(), children: [] }
      if (parent) parent.children.push(component)
      else root = component
      stack.push(component)
    } else if (name === 'END') {
      requireValid(!fields && parent?.name === value!.toUpperCase())
      stack.pop()
    } else {
      requireValid(parent)
      if (relevant.has(name) && parent.name !== 'VALARM') {
        const property = { value: value!, params: paramsFor(fields!) }
        const values = parent.properties.get(name)
        if (values) values.push(property)
        else parent.properties.set(name, [property])
      }
    }
  }
  requireValid(root && stack.length === 0)
  if (root.name === 'VCALENDAR') {
    const version = single(root, 'VERSION')
    requireValid(version?.value === '2.0' && version.params.size === 0 && !single(root, 'METHOD'))
  }
  return root
}

export function single(component: Component, name: string): Property | undefined {
  const properties = component.properties.get(name)
  requireValid(!properties || properties.length === 1)
  return properties?.[0]
}

export function properties(component: Component, name: string): readonly Property[] {
  return component.properties.get(name) ?? []
}

export function checkParams(property: Property, ...allowed: string[]) {
  requireValid([...property.params.keys()].every(name => allowed.includes(name)))
}

export function textValue(property: Property): string {
  requireValid(/^(?:[^\\]|\\[nN\\,;])+$/.test(property.value))
  return property.value.replace(/\\([nN\\,;])/g, (_, c: string) => c.toLowerCase() === 'n' ? '\n' : c)
}
