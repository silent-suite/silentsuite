'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import type { Contact } from '@silentsuite/core'
import { escapeVCardText, unescapeVCardText } from '@silentsuite/core/utils/vcard-parser'
import { changeProperty, extendedRows, fieldNames, isAbsoluteUri, properties, removeProperty, safeFieldHref, typeOptions, type Field, type PropertyField } from './contact-fields'

type Values = Pick<Contact, 'name' | 'addresses' | 'departments' | 'unknownProperties'>
const input = 'min-w-0 w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm'
const button = 'min-h-11 rounded px-2 text-sm text-[rgb(var(--primary-text))]'

function fieldsOf(values: Values) {
  const rows: { field: Field; index: number; value: string; label?: string }[] = []
  if (values.name.additional) rows.push({ field: 'additional', index: 0, value: unescapeVCardText(values.name.additional) })
  values.departments?.forEach((value, index) => rows.push({ field: 'department', index, value }))
  values.addresses.forEach((address, index) => {
    for (const field of ['poBox', 'extended'] as const) {
      if (address[field]) rows.push({ field, index, value: unescapeVCardText(address[field]), label: address.street || address.type })
    }
  })
  return [...rows, ...extendedRows(values.unknownProperties ?? [])]
}

export function MoreContactFields({ values, onChange, immediate = false }: {
  values: Values
  onChange?: (patch: Partial<Values>) => void
  immediate?: boolean
}) {
  const t = useTranslations('ContactFields')
  const [open, setOpen] = useState(false)
  const [adding, setAdding] = useState<Field | null>(null)
  const [addressIndex, setAddressIndex] = useState(0)
  const [newLabel, setNewLabel] = useState('')
  const rows = fieldsOf(values)
  const lines = values.unknownProperties ?? []

  function update(field: Field, index: number, value: string) {
    if (field === 'additional') return onChange?.({ name: { ...values.name, additional: escapeVCardText(value) } })
    if (field === 'department') {
      const departments = [...(values.departments ?? [])]
      departments[index] = value
      return onChange?.({ departments: departments.filter(Boolean) })
    }
    if (field === 'poBox' || field === 'extended') {
      const addresses = [...values.addresses]
      const address = addresses[index] ?? { type: 'home', city: '', street: '', state: '', postalCode: '', country: '' }
      addresses[index] = { ...address, [field]: escapeVCardText(value) }
      return onChange?.({ addresses })
    }
    const label = index === lines.length && newLabel ? newLabel : undefined
    onChange?.({ unknownProperties: changeProperty(lines, field, index, { value, label }) })
  }

  function remove(field: Field, index: number) {
    if (Object.hasOwn(properties, field)) onChange?.({ unknownProperties: removeProperty(lines, index) })
    else update(field, index, '')
  }

  function labelInput(field: Field, label: string, commit: (value: string) => void, draft = false, required = false) {
    const options = field === 'website' || field === 'relationship' ? typeOptions[field] : null
    if (options) return (
      <select aria-label={t('label')} className={input} value={label} onChange={event => commit(event.target.value)}>
        <option value="">{t('label')}</option>
        {label && !options.includes(label) && <option value={label}>{label}</option>}
        {options.map(type => <option key={type} value={type}>{t('types.' + type)}</option>)}
      </select>
    )
    if (field === 'date' || field === 'social') return (
      <FieldInput value={label} label={field === 'social' ? t('service') : t('label')} immediate={draft || immediate} required={required} commit={commit} />
    )
    return label ? <span className="text-sm">{label}</span> : null
  }

  const addressField = adding === 'poBox' || adding === 'extended'
  const availableAddresses = addressField ? values.addresses.map((a, index) => ({ a, index })).filter(({ a }) => !a[adding]) : []
  const targetAddress = availableAddresses.find(({ index }) => index === addressIndex)?.index ?? availableAddresses[0]?.index ?? values.addresses.length
  const newIndex = adding === 'department' ? values.departments?.length ?? 0 : addressField ? targetAddress : lines.length

  return (
    <div className="space-y-2">
      {rows.map(({ field, index, value, label }) => {
        const title = t(field)
        const key = field + '-' + index
        if (!onChange) {
          const href = ['website', 'social', 'im', 'calendar', 'calendarAddress', 'availability', 'directory'].includes(field) && safeFieldHref(value)
          return <div key={key} className="text-sm [overflow-wrap:anywhere]">
            <span className="text-[rgb(var(--muted))]">{title}{label ? ' (' + (Object.values(typeOptions).some(options => options.includes(label)) ? t('types.' + label) : label) + ')' : ''}</span>{' '}
            {href ? <a href={href} rel="noreferrer" className="underline">{value}</a> : <span>{value}</span>}
          </div>
        }
        return <div key={key} className="space-y-1">
          <div className="flex items-center justify-between"><span className="text-sm">{title}</span>
            <button type="button" className={button} onClick={() => remove(field, index)} aria-label={t('remove', { field: title })}>×</button>
          </div>
          {labelInput(field, label ?? '', next => onChange({ unknownProperties: changeProperty(lines, field as PropertyField, index, { label: next }) }), false, field === 'social' && !isAbsoluteUri(value))}
          <FieldInput label={title} value={value} uriOnly={field === 'social' && !label} immediate={immediate} commit={next => update(field, index, next)} />
        </div>
      })}
      {adding && <div className="space-y-1">
        <span className="text-sm">{t(adding)}</span>
        {addressField && availableAddresses.length > 0 && <select className={input} aria-label={t('address')} value={targetAddress} onChange={e => setAddressIndex(Number(e.target.value))}>
          {availableAddresses.map(({ a, index }) => <option key={index} value={index}>{a.street || a.type} ({index + 1})</option>)}
        </select>}
        {labelInput(adding, newLabel, setNewLabel, true)}
        <FieldInput key={adding + '-' + newIndex} label={t(adding)} value="" uriOnly={adding === 'social' && !newLabel} immediate={false} commit={value => {
          if (!value) return
          update(adding, newIndex, value)
          setAdding(null)
        }} />
        <button type="button" className={button} onMouseDown={event => event.preventDefault()} onClick={() => setAdding(null)}>{t('cancel')}</button>
      </div>}
      {onChange && <div>
        <button type="button" className={button} aria-expanded={open} onClick={() => setOpen(!open)}>{t('more')}</button>
        {open && <select className={input} aria-label={t('add')} value="" onChange={event => {
          setAdding(event.target.value as Field)
          setNewLabel('')
          setAddressIndex(0)
          setOpen(false)
        }}>
          <option value="" disabled>{t('add')}</option>
          {fieldNames.filter(field => !['additional', 'kind', 'gender', 'anniversary'].includes(field) || !rows.some(row => row.field === field)).map(field => <option key={field} value={field}>{t(field)}</option>)}
        </select>}
      </div>}
    </div>
  )
}

// Existing contacts save on blur. The create form owns its draft until submit.
function FieldInput({ value, label, immediate, commit, uriOnly = false, required = false }: {
  value: string; label: string; immediate: boolean; commit: (value: string) => void; uriOnly?: boolean; required?: boolean
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const t = useTranslations('ContactFields')
  return <input className={input} required={required} aria-label={label} placeholder={label} value={draft ?? value}
    onChange={event => {
      const field = event.currentTarget
      field.setCustomValidity(uriOnly && field.value && !isAbsoluteUri(field.value) ? t('socialHint') : '')
      if (immediate && field.validity.valid) {
        setDraft(null)
        commit(field.value)
      } else setDraft(field.value)
    }}
    onKeyDown={event => { if (event.key === 'Enter' && draft !== null) { event.preventDefault(); event.currentTarget.blur() } }}
    onBlur={event => {
      event.currentTarget.setCustomValidity(uriOnly && draft && !isAbsoluteUri(draft) ? t('socialHint') : '')
      if (!event.currentTarget.reportValidity()) return
      if (draft !== null && draft !== value) commit(draft)
      setDraft(null)
    }} />
}
