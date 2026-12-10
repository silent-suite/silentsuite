import { describe, expect, it } from 'vitest'
import { deserializeContact, serializeContact } from '@silentsuite/core'
import { changeProperty, extendedRows, properties, removeProperty, safeFieldHref } from '../contact-fields'

describe.each(['3.0', '4.0'])('vCard %s contact fields', version => {
  const values = [
    'item4.X-SOCIALPROFILE;TYPE=Mastodon:https://example.org/@ada',
    'item4.X-ABLabel:Friends', 'item4.X-PRIVATE:opaque',
    'item6.X-ABDATE;X-APPLE-OMIT-YEAR=1604:1604-01-02', 'item6.X-ABLabel:Graduation',
    'URL;TYPE=work;PREF=1:https://example.org/a;b?x=1,2', 'X-VENDOR;X-ID="q:r":untouched',
  ]
  function contact(lines: string[]) {
    return deserializeContact(['BEGIN:VCARD', 'VERSION:' + version, 'UID:field-test', 'FN:Ada', ...lines, 'END:VCARD'].join('\r\n'))
  }

  it.each(Object.entries(properties))('preserves %s across a note edit and updates just its value', (name, property) => {
    const source = contact([...values, property + ';LANGUAGE=it:Original'])
    const wire = serializeContact({ ...source, notes: 'Updated' })
    const parsed = deserializeContact(wire)
    expect(parsed.unknownProperties).toEqual([...values, property + ';LANGUAGE=it:Original'])
    const row = extendedRows(parsed.unknownProperties!).at(-1)!
    expect(row).toMatchObject({ field: name, value: 'Original' })
    const value = name === 'social' ? 'https://example.org/changed' : name === 'gender' ? 'F' : 'Changed'
    const next = changeProperty(parsed.unknownProperties!, row.field, row.index, { value })
    expect(deserializeContact(serializeContact({ ...parsed, unknownProperties: next })).unknownProperties)
      .toEqual([...values, property + ';LANGUAGE=it:' + value])
  })

  it('keeps structured names, address components, departments, fax and callback numbers', () => {
    const original = contact(['N:Lee;Ada;Lou;Dr.;Jr.', 'ADR;TYPE=home:Box 2;Apartment 3;Street;City;;;',
      'ORG:Acme\\; Ltd;Engineering;Maps', 'TEL;TYPE=home,fax:123', 'TEL;TYPE=X-CALLBACK:456'])
    expect(original.name.additional).toBe('Lou')
    expect(original.addresses[0]).toMatchObject({ poBox: 'Box 2', extended: 'Apartment 3' })
    expect(original.organization).toBe('Acme; Ltd')
    expect(original.departments).toEqual(['Engineering', 'Maps'])
    expect(original.phones.map(phone => phone.type)).toEqual(['home,fax', 'callback'])
    const edited = serializeContact({ ...original, departments: ['Sales', 'Places'] })
    expect(edited).toContain('ORG:Acme\\; Ltd;Sales;Places')
    expect(edited).toContain('TEL;TYPE=X-CALLBACK:456')
    expect(deserializeContact(edited).addresses).toEqual(original.addresses)
  })

  it('updates and removes only the chosen labelled value', () => {
    const rows = extendedRows(values)
    expect(rows.map(row => row.label)).toEqual(['Friends', 'Graduation', 'work'])
    const changed = changeProperty(values, 'date', 3, { value: '1604-01-03', label: 'New date' })
    expect(changed.slice(3, 5)).toEqual(['item6.X-ABDATE;X-APPLE-OMIT-YEAR=1604:1604-01-03', 'item6.X-ABLabel:New date'])
    expect(removeProperty(changed, 3)).toEqual(values.filter((_, i) => i !== 3 && i !== 4))
    expect(removeProperty(values, 0)).toEqual(values.slice(1))
    const relabelled = changeProperty(values, 'social', 0, { label: 'Personal' })
    expect(extendedRows(relabelled)[0].label).toBe('Personal')
    expect(relabelled).toContain('item4.X-ABLabel:Friends')
  })

  it('writes usernames as text with their social service, and URLs as URIs', () => {
    const next = changeProperty([], 'social', 0, { label: 'Example', value: 'ada,lee' })
    expect(next).toEqual(['SOCIALPROFILE;VALUE=text;SERVICE-TYPE=Example:ada\\,lee'])
    expect(extendedRows(next)[0]).toMatchObject({ label: 'Example', value: 'ada,lee' })
    const changed = changeProperty(next, 'social', 0, { value: 'https://example.org/ada' })
    expect(changed[0]).toContain(';VALUE=uri:https://')
  })

  it('creates a labelled date alongside existing groups and rewrites edited encoded text', () => {
    const lines = [...values, 'ROLE;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:Caf=C3=A9']
    const role = extendedRows(lines).at(-1)!
    expect(role.value).toBe('Café')
    const edited = changeProperty(lines, 'role', role.index, { value: 'Editor, translator' })
    expect(edited.at(-1)).toBe('ROLE:Editor\\, translator')
    const next = changeProperty(edited, 'date', edited.length, { value: '2026-03-04', label: 'First met' })
    expect(extendedRows(deserializeContact(serializeContact({ ...contact([]), unknownProperties: next })).unknownProperties!).at(-1))
      .toMatchObject({ field: 'date', value: '2026-03-04', label: 'First met' })
  })
})

it('only enables absolute links with the supported schemes', () => {
  for (const uri of ['https://example.org/', 'http://example.org/', 'mailto:a@example.org', 'tel:+123']) expect(safeFieldHref(uri)).toBe(uri)
  for (const uri of ['/local', '//example.org', 'file:///local', 'javascript:void(0)', 'data:text/plain,abc']) expect(safeFieldHref(uri)).toBeUndefined()
})
