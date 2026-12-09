'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useLocale, useTranslations } from 'next-intl'
import {
  Search, ArrowLeft, Phone, Mail, MapPin, Building2, Cake,
  StickyNote, User, WifiOff, Plus, Trash2, X, Pencil, Camera, BookUser, List, Folder, Tag, Star,
} from 'lucide-react'
import { NoteContactLinkRow, UnavailableNoteContactLinkRow } from '@/app/components/NoteContactLinkRow'
import { LabelEditor, LabelChips } from '@/app/components/LabelEditor'
import {
  beginContactPhoto,
  endContactPhoto,
  getFilteredContacts,
  registerContactOwner,
  releaseContactOwnerWhenSettled,
  setContactFieldDraft,
  useContactStore,
  type CreateContactResult,
} from '@/app/stores/use-contact-store'
import { useContactListStore } from '@/app/stores/use-contact-list-store'
import { useLinkedItemSelection } from '@/app/hooks/use-linked-item-selection'
import { useNotesEnabled } from '@/app/hooks/use-notes-enabled'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useLinkedNotes, useNoteContactLinkStore } from '@/app/stores/use-note-contact-link-store'
import { useNotebookStore } from '@/app/stores/use-notebook-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { formatDate } from '@/app/lib/date'
import { showErrorToast } from '@/app/stores/use-toast-store'
import { useDomainInitializing } from '@/app/hooks/use-domain-initializing'
import { isSnapshotApplied, useDomainSnapshotStore } from '@/app/stores/use-domain-snapshot-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { showSuccessToast } from '@/app/stores/use-toast-store'
import { ContactsEmptyState, SearchEmptyState, ContactDetailEmptyState } from '@/app/components/empty-state'
import { ConfirmDialog } from '@/app/components/confirm-dialog'
import { MobileCollectionSheet } from '@/app/components/MobileCollectionSheet'
import { useFocusTrap } from '@/app/lib/use-focus-trap'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { useAndroidOverlayBack } from '@/app/lib/use-android-overlay-back'
import { getSafeErrorDetails } from '@/app/lib/privacy-safe-errors'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { canWriteCollection, defaultWritableListId } from '@/app/lib/collection-access'
import { ContactsMap } from '@/app/components/ContactsMap'
import { useContactsMapMode } from '@/app/hooks/use-contacts-map-mode'
import { ReportFailureLink } from '@/app/components/report-failure-link'
import { MoreContactFields } from './MoreContactFields'
import { extendedRows } from './contact-fields'
import type { Contact } from '@silentsuite/core'

// ── Helpers ──

const UNNAMED_CONTACT = 'Unnamed Contact'

function personalDisplayName(given: string, family: string): string {
  return [given.trim(), family.trim()].filter(Boolean).join(' ')
}

function getInitials(contact: Contact): string {
  const { given, family } = contact.name
  if (given && family) return `${given[0]}${family[0]}`.toUpperCase()
  if (given) return given[0]!.toUpperCase()
  if (family) return family[0]!.toUpperCase()
  const parts = contact.displayName.trim().split(/\s+/)
  if (parts.length >= 2) return `${parts[0]![0]}${parts[parts.length - 1]![0]}`.toUpperCase()
  if (parts[0]) return parts[0][0]!.toUpperCase()
  return '?'
}

function nameColor(name: string): string {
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

// Family name, then given name, then display name, so "Dr. Ada Lovelace" files under L.
// A contact without a family name files under its given name, or else its display name.
function sortContacts(contacts: Contact[]): Contact[] {
  const keys = (c: Contact) => {
    const family = c.name.family.trim()
    const given = c.name.given.trim()
    const display = c.displayName.trim()
    return [family || given || display, family ? given : '', display]
  }
  const compare = new Intl.Collator(undefined, { sensitivity: 'base' }).compare
  return [...contacts].sort((a, b) => {
    const ka = keys(a)
    const kb = keys(b)
    for (let i = 0; i < ka.length; i++) {
      const order = compare(ka[i]!, kb[i]!)
      if (order !== 0) return order
    }
    return 0
  })
}

const INPUT_CLASS =
  'w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-1.5 text-sm text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] focus:outline-none focus:ring-1 focus:ring-emerald-500'

// ── Photo processing ──

async function processContactPhoto(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = (e) => {
      const img = new window.Image()
      img.onload = () => {
        const canvas = document.createElement('canvas')
        const MAX_SIZE = 256
        let { width, height } = img
        if (width > height) {
          if (width > MAX_SIZE) { height = (height * MAX_SIZE) / width; width = MAX_SIZE }
        } else {
          if (height > MAX_SIZE) { width = (width * MAX_SIZE) / height; height = MAX_SIZE }
        }
        canvas.width = width
        canvas.height = height
        const ctx = canvas.getContext('2d')!
        ctx.drawImage(img, 0, 0, width, height)
        resolve(canvas.toDataURL('image/jpeg', 0.8))
      }
      img.onerror = reject
      img.src = e.target?.result as string
    }
    reader.onerror = reject
    reader.readAsDataURL(file)
  })
}

// ── ContactAvatar ──

function isEmbeddedPhoto(photoUrl: Contact['photoUrl']): photoUrl is string {
  return !!photoUrl && /^(data:image\/|blob:)/i.test(photoUrl)
}

function ContactAvatar({
  contact,
  size = 'md',
  className = '',
}: {
  contact: Pick<Contact, 'displayName' | 'photoUrl' | 'name'>
  size?: 'sm' | 'md' | 'lg'
  className?: string
}) {
  const sizeClasses = {
    sm: 'h-9 w-9 text-sm',
    md: 'h-16 w-16 text-2xl',
    lg: 'h-20 w-20 text-2xl',
  }

  if (isEmbeddedPhoto(contact.photoUrl)) {
    return (
      <img
        src={contact.photoUrl}
        alt={contact.displayName}
        referrerPolicy="no-referrer"
        className={`${sizeClasses[size]} shrink-0 rounded-full object-cover ${className}`}
      />
    )
  }

  const initials = (() => {
    const { given, family } = contact.name
    if (given && family) return `${given[0]}${family[0]}`.toUpperCase()
    if (given) return given[0]!.toUpperCase()
    if (family) return family[0]!.toUpperCase()
    const parts = contact.displayName.trim().split(/\s+/)
    if (parts.length >= 2) return `${parts[0]![0]}${parts[parts.length - 1]![0]}`.toUpperCase()
    if (parts[0]) return parts[0][0]!.toUpperCase()
    return '?'
  })()

  return (
    <div
      className={`flex shrink-0 items-center justify-center rounded-full font-semibold text-white ${sizeClasses[size]} ${nameColor(contact.displayName)} ${className}`}
    >
      {initials}
    </div>
  )
}

const PHONE_TYPES = ['cell', 'home', 'work', 'voice', 'fax', 'home,fax', 'work,fax', 'pager', 'text', 'video', 'textphone', 'callback', 'main', 'car', 'msg', 'bbs', 'modem', 'isdn', 'pcs', 'other']
const EMAIL_TYPES = ['home', 'work', 'other']
const ADDRESS_TYPES = ['home', 'work', 'other']
// Types with a ContactsPage label; any other type from a synced card shows as stored.
const TYPE_LABEL_KEYS: Record<string, string> = { cell: 'typeCell', home: 'typeHome', work: 'typeWork', other: 'typeOther',
  voice: 'typeVoice', fax: 'typeFax', 'home,fax': 'typeHomeFax', 'work,fax': 'typeWorkFax',
  pager: 'typePager', text: 'typeText', video: 'typeVideo', textphone: 'typeTextphone',
  callback: 'typeCallback', main: 'typeMain', car: 'typeCar', msg: 'typeMsg',
  bbs: 'typeBbs', modem: 'typeModem', isdn: 'typeIsdn', pcs: 'typePcs',
}

function useTypeLabel() {
  const t = useTranslations('ContactsPage')
  return useCallback((type: string) => (Object.hasOwn(TYPE_LABEL_KEYS, type) ? t(TYPE_LABEL_KEYS[type]) : null), [t])
}

function useFavoriteLabel() {
  const t = useTranslations('ContactsPage')
  return useCallback(
    (contact: Contact) => (contact.favorite ? t('removeFavorite', { name: contact.displayName }) : t('addFavorite', { name: contact.displayName })),
    [t],
  )
}

// ── SearchBar ──

function SearchBar() {
  const t = useTranslations('ContactsWorkspace')
  const searchQuery = useContactStore((s) => s.searchQuery)
  const setSearchQuery = useContactStore((s) => s.setSearchQuery)
  const [localQuery, setLocalQuery] = useState(searchQuery)
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const handleChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value
    setLocalQuery(value)
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => setSearchQuery(value), 300)
  }, [setSearchQuery])

  // Clean up timeout on unmount
  useEffect(() => () => { if (debounceRef.current) clearTimeout(debounceRef.current) }, [])

  return (
    <div className="relative">
      <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[rgb(var(--muted))]" />
      <input
        type="text"
        value={localQuery}
        onChange={handleChange}
        placeholder={t('searchPlaceholder')}
        aria-label={t('search')}
        className="w-full rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] pl-9 pr-3 py-2 text-sm text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-transparent"
      />
    </div>
  )
}

// ── ContactListItem ──

function ContactListItem({
  contact,
  isSelected,
  onSelect,
  onToggleFavorite,
  canFavorite,
}: {
  contact: Contact
  isSelected: boolean
  onSelect: () => void
  onToggleFavorite: () => void
  canFavorite: boolean
}) {
  const primaryEmail = contact.emails[0]?.value ?? ''
  const primaryPhone = contact.phones[0]?.value ?? ''
  const favoriteLabel = useFavoriteLabel()

  return (
    <div
      className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-colors ${
        isSelected
          ? 'bg-emerald-600/15 border border-emerald-500/30'
          : 'border border-transparent hover:bg-[rgb(var(--surface))]'
      }`}
    >
      <button type="button" onClick={onSelect} className="flex min-h-11 min-w-0 flex-1 items-center gap-3 text-left">
        <ContactAvatar contact={contact} size="sm" />
        <div className="min-w-0 flex-1">
        <div className="line-clamp-2 break-words text-sm font-medium text-[rgb(var(--foreground))]">
          {contact.displayName}
        </div>
        <div className="truncate text-xs text-[rgb(var(--muted))]">
          {primaryEmail || primaryPhone || ''}
        </div>
        </div>
      </button>
      <button
        type="button"
        onClick={onToggleFavorite}
        disabled={!canFavorite}
        aria-label={favoriteLabel(contact)}
        className="touch-target shrink-0 rounded-md text-amber-400 disabled:cursor-not-allowed disabled:opacity-40"
      >
        <Star className={`h-5 w-5 ${contact.favorite ? 'fill-current' : ''}`} />
      </button>
    </div>
  )
}

// ── TypeSelector ──

function TypeSelector({
  value,
  options,
  onChange,
}: {
  value: string
  options: string[]
  onChange: (v: string) => void
}) {
  const typeLabel = useTypeLabel()
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-2 py-1.5 text-xs text-[rgb(var(--foreground))] focus:outline-none focus:ring-1 focus:ring-emerald-500"
    >
      {(options.includes(value) ? options : [value, ...options]).map((o) => (
        <option key={o} value={o}>
          {typeLabel(o) ?? o.charAt(0).toUpperCase() + o.slice(1)}
        </option>
      ))}
    </select>
  )
}

// ── ContactForm (New Contact modal) ──

function ContactForm({
  accountEpoch,
  onClose,
  onSaved,
}: {
  accountEpoch: number
  onClose: () => void
  onSaved: (id: string) => void
}) {
  const createContact = useContactStore((s) => s.createContact)
  const canWriteAccount = useAuthStore((s) => s.canWrite())
  const contactLists = useContactListStore((s) => s.lists)
  const activeListId = useContactListStore((s) => s.activeListId)
  const photoInputRef = useRef<HTMLInputElement>(null)
  const modalRef = useRef<HTMLDivElement>(null)
  const mounted = useRef(false)
  const submitting = useRef(false)
  const retrySave = useRef<(() => Promise<CreateContactResult>) | null>(null)
  const [nameError, setNameError] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveProblem, setSaveProblem] = useState<'rejected' | 'uncertain' | null>(null)
  const fieldsLocked = saving || saveProblem === 'uncertain'
  const t = useTranslations('Labels')
  const ct = useTranslations('ContactsPage')
  const workspace = useTranslations('ContactsWorkspace')

  // Focus trap: keep Tab cycling within the modal
  useFocusTrap(modalRef)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const close = useCallback(() => {
    if (!submitting.current) onClose()
  }, [onClose])
  useAndroidOverlayBack(true, close, !saving)

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [close])

  // Only address books the account may write to are offered, and the default is one of them.
  const writableLists = useMemo(() => contactLists.filter(canWriteCollection), [contactLists])
  const defaultListId = useMemo(() => defaultWritableListId(contactLists, activeListId), [activeListId, contactLists])

  const [selectedListId, setSelectedListId] = useState(defaultListId)
  const listWritable = writableLists.some((list) => list.id === selectedListId)
  const canWrite = canWriteAccount && listWritable

  useEffect(() => {
    if (saving || saveProblem || !defaultListId || writableLists.some((list) => list.id === selectedListId)) return
    setSelectedListId(defaultListId)
  }, [saving, saveProblem, writableLists, defaultListId, selectedListId])
  const [given, setGiven] = useState('')
  const [additional, setAdditional] = useState('')
  const [departments, setDepartments] = useState<string[]>([])
  const [unknownProperties, setUnknownProperties] = useState<string[]>([])
  const [family, setFamily] = useState('')
  const [prefix, setPrefix] = useState('')
  const [suffix, setSuffix] = useState('')
  const [photoUrl, setPhotoUrl] = useState<string | null>(null)
  const [phones, setPhones] = useState<Array<{ type: string; value: string }>>([
    { type: 'cell', value: '' },
  ])
  const [emails, setEmails] = useState<Array<{ type: string; value: string }>>([
    { type: 'home', value: '' },
  ])
  const [addresses, setAddresses] = useState<Contact['addresses']>([])
  const [organization, setOrganization] = useState('')
  const [title, setTitle] = useState('')
  const [birthday, setBirthday] = useState('')
  const [notes, setNotes] = useState('')
  const [categories, setCategories] = useState<string[]>([])
  const displayName = personalDisplayName(given, family) || organization.trim()
  const hasDisplayName = Boolean(displayName)

  const handlePhotoChange = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    try {
      const dataUrl = await processContactPhoto(file)
      if (mounted.current && isCurrentAccountEpoch(accountEpoch) && !submitting.current && !retrySave.current) setPhotoUrl(dataUrl)
    } catch (err) {
      console.error('[contacts] Failed to process photo', getSafeErrorDetails(err))
    }
    // Reset so the same file can be re-selected
    e.target.value = ''
  }, [accountEpoch])

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    const ownsForm = () => mounted.current && isCurrentAccountEpoch(accountEpoch)
    if (!ownsForm() || submitting.current || !canWrite || !hasDisplayName) return
    submitting.current = true
    setSaving(true)
    let accepted = false
    try {
      const result = await (retrySave.current ? retrySave.current() : createContact({
        displayName,
        name: { prefix, given, family, suffix, ...(additional && { additional }) },
        ...(departments.length ? { departments } : {}),
        ...(unknownProperties.length ? { unknownProperties } : {}),
        phones: phones.filter((p) => p.value.trim()),
        emails: emails.filter((em) => em.value.trim()),
        addresses: addresses.filter(({ type: _type, ...parts }) => Object.values(parts).some(value => value?.trim())),
        organization,
        title,
        birthday: birthday || null,
        notes,
        photoUrl,
        categories,
        listId: selectedListId,
      }))
      if (!ownsForm()) return
      if (result.kind === 'saved') {
        accepted = true
        onSaved(result.contact.id)
      } else if (result.kind === 'queued') {
        accepted = true
        onClose()
        showSuccessToast(ct('queuedForSync'))
      } else {
        retrySave.current = result.kind === 'uncertain' ? result.retry : null
        setSaveProblem(result.kind)
      }
    } catch {
      if (ownsForm() && !accepted) setSaveProblem(retrySave.current ? 'uncertain' : 'rejected')
    } finally {
      if (!accepted) {
        submitting.current = false
        if (ownsForm()) setSaving(false)
      }
    }
  }

  const handleNameBlur = useCallback(() => {
    if (!hasDisplayName) setNameError(true)
  }, [hasDisplayName])

  useEffect(() => {
    if (hasDisplayName) setNameError(false)
  }, [hasDisplayName])

  if (typeof document === 'undefined') return null

  // Rendered into the body: the page's `main` is its own stacking context, so
  // inside it the form painted under the bottom nav and the nav stayed tappable.
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 md:items-start md:p-4 md:pt-16">
      {/* Backdrop */}
      <div className="fixed inset-0" aria-hidden="true" onClick={close} />
      <div ref={modalRef} role="dialog" aria-modal="true" aria-label={workspace('newContact')} className="relative w-full max-h-[92vh] overflow-y-auto rounded-t-2xl border-t border-[rgb(var(--border))] bg-[rgb(var(--background))] px-4 pb-8 pt-3 shadow-2xl md:max-w-lg md:rounded-xl md:border md:p-6">
        {/* Drag indicator (mobile) */}
        <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-[rgb(var(--border))] md:hidden" />
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-lg font-semibold text-[rgb(var(--foreground))]">{workspace('newContact')}</h3>
          <button type="button" onClick={close} disabled={saving} className="rounded-lg p-2 max-md:min-h-[44px] max-md:min-w-[44px] max-md:flex max-md:items-center max-md:justify-center text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] transition-colors" aria-label={ct('close')}>
            <X className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} aria-busy={saving} className="space-y-4">
          {!isAndroidBundle && (
            <>
              <input type="file" ref={photoInputRef} accept="image/*" onChange={handlePhotoChange} disabled={fieldsLocked} className="hidden" />
              <div className="flex justify-center pb-2">
                <button
                  type="button"
                  onClick={() => photoInputRef.current?.click()}
                  disabled={fieldsLocked}
                  className="group relative flex h-20 w-20 items-center justify-center rounded-full bg-emerald-700 text-2xl font-semibold text-white transition-opacity"
                  aria-label={ct('addPhoto')}
                >
                  {photoUrl ? (
                    <img src={photoUrl} alt={ct('contactPhoto')} className="h-20 w-20 rounded-full object-cover" />
                  ) : given || family ? (
                    <span>
                      {(given?.[0] ?? '').toUpperCase()}
                      {(family?.[0] ?? '').toUpperCase()}
                    </span>
                  ) : (
                    <User className="h-8 w-8" />
                  )}
                  {/* Hover overlay */}
                  <div className="absolute inset-0 flex flex-col items-center justify-center rounded-full bg-black/50 opacity-0 transition-opacity group-hover:opacity-100">
                    <Camera className="h-4 w-4 text-white" />
                    <span className="mt-0.5 text-[10px] font-medium text-white">{photoUrl ? ct('changePhotoShort') : ct('addPhoto')}</span>
                  </div>
                </button>
              </div>
            </>
          )}

          {/* Name */}
          <fieldset disabled={fieldsLocked} className="space-y-2">
            <legend className="text-xs font-medium uppercase tracking-wide text-[rgb(var(--muted))]">{ct('name')}</legend>
            <div>
              <input
                value={given}
                onChange={(e) => setGiven(e.target.value)}
                onBlur={handleNameBlur}
                placeholder={ct('givenName')}
                aria-label={ct('givenName')}
                aria-invalid={nameError || undefined}
                aria-describedby={nameError ? 'name-error' : undefined}
                className={INPUT_CLASS}
                autoFocus
              />
            </div>
            <div>
              <input
                value={family}
                onChange={(e) => setFamily(e.target.value)}
                onBlur={handleNameBlur}
                placeholder={ct('familyName')}
                aria-label={ct('familyName')}
                aria-invalid={nameError || undefined}
                aria-describedby={nameError ? 'name-error' : undefined}
                className={INPUT_CLASS}
              />
              {/* The error line keeps its space while hidden. Showing it on blur used to push the
                  form down mid-tap, so the first tap on "+ Add phone" could land beside the button. */}
              <p id="name-error" role="alert" className="mt-1 min-h-4 text-xs text-red-400">
                {nameError ? ct('nameRequired') : null}
              </p>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input value={prefix} onChange={(e) => setPrefix(e.target.value)} placeholder={ct('prefix')} className={INPUT_CLASS} />
              <input value={suffix} onChange={(e) => setSuffix(e.target.value)} placeholder={ct('suffix')} className={INPUT_CLASS} />
            </div>
          </fieldset>

          {/* Phones */}
          <fieldset disabled={fieldsLocked} className="space-y-2">
            <legend className="text-xs font-medium uppercase tracking-wide text-[rgb(var(--muted))]">{ct('phone')}</legend>
            {phones.map((p, i) => (
              <div key={i} className="flex gap-2">
                <TypeSelector value={p.type} options={PHONE_TYPES} onChange={(t) => { const next = [...phones]; next[i] = { ...p, type: t }; setPhones(next) }} />
                <input value={p.value} onChange={(e) => { const next = [...phones]; next[i] = { ...p, value: e.target.value }; setPhones(next) }} placeholder={ct('phoneNumber')} className={INPUT_CLASS} />
                {phones.length > 1 && (
                  <button type="button" onClick={() => setPhones(phones.filter((_, j) => j !== i))} className="shrink-0 rounded p-1 max-md:min-h-[44px] max-md:min-w-[44px] max-md:flex max-md:items-center max-md:justify-center text-[rgb(var(--muted))] hover:text-red-400" aria-label={ct('removePhone')}>
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>
            ))}
            <button type="button" onClick={() => setPhones([...phones, { type: 'cell', value: '' }])} className="text-xs text-emerald-400 hover:text-[rgb(var(--accent-link-hover))]">
              {ct('addPhone')}
            </button>
          </fieldset>

          {/* Emails */}
          <fieldset disabled={fieldsLocked} className="space-y-2">
            <legend className="text-xs font-medium uppercase tracking-wide text-[rgb(var(--muted))]">{ct('email')}</legend>
            {emails.map((em, i) => (
              <div key={i} className="flex gap-2">
                <TypeSelector value={em.type} options={EMAIL_TYPES} onChange={(t) => { const next = [...emails]; next[i] = { ...em, type: t }; setEmails(next) }} />
                <input value={em.value} onChange={(e) => { const next = [...emails]; next[i] = { ...em, value: e.target.value }; setEmails(next) }} placeholder={ct('emailAddress')} className={INPUT_CLASS} />
                {emails.length > 1 && (
                  <button type="button" onClick={() => setEmails(emails.filter((_, j) => j !== i))} className="shrink-0 rounded p-1 max-md:min-h-[44px] max-md:min-w-[44px] max-md:flex max-md:items-center max-md:justify-center text-[rgb(var(--muted))] hover:text-red-400" aria-label={ct('removeEmail')}>
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>
            ))}
            <button type="button" onClick={() => setEmails([...emails, { type: 'home', value: '' }])} className="text-xs text-emerald-400 hover:text-[rgb(var(--accent-link-hover))]">
              {ct('addEmail')}
            </button>
          </fieldset>

          {/* Addresses */}
          <fieldset disabled={fieldsLocked} className="space-y-2">
            <legend className="text-xs font-medium uppercase tracking-wide text-[rgb(var(--muted))]">{ct('address')}</legend>
            {addresses.map((a, i) => (
              <div key={i} className="space-y-1.5 rounded-md border border-[rgb(var(--border))] p-2">
                <div className="flex items-center justify-between">
                  <TypeSelector value={a.type} options={ADDRESS_TYPES} onChange={(t) => { const next = [...addresses]; next[i] = { ...a, type: t }; setAddresses(next) }} />
                  <button type="button" onClick={() => setAddresses(addresses.filter((_, j) => j !== i))} className="rounded p-1 max-md:min-h-[44px] max-md:min-w-[44px] max-md:flex max-md:items-center max-md:justify-center text-[rgb(var(--muted))] hover:text-red-400" aria-label={ct('removeAddress')}>
                    <X className="h-4 w-4" />
                  </button>
                </div>
                <input value={a.street} onChange={(e) => { const next = [...addresses]; next[i] = { ...a, street: e.target.value }; setAddresses(next) }} placeholder={ct('street')} className={INPUT_CLASS} />
                <div className="grid grid-cols-2 gap-1.5">
                  <input value={a.city} onChange={(e) => { const next = [...addresses]; next[i] = { ...a, city: e.target.value }; setAddresses(next) }} placeholder={ct('city')} className={INPUT_CLASS} />
                  <input value={a.state} onChange={(e) => { const next = [...addresses]; next[i] = { ...a, state: e.target.value }; setAddresses(next) }} placeholder={ct('state')} className={INPUT_CLASS} />
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <input value={a.postalCode} onChange={(e) => { const next = [...addresses]; next[i] = { ...a, postalCode: e.target.value }; setAddresses(next) }} placeholder={ct('postalCode')} className={INPUT_CLASS} />
                  <input value={a.country} onChange={(e) => { const next = [...addresses]; next[i] = { ...a, country: e.target.value }; setAddresses(next) }} placeholder={ct('country')} className={INPUT_CLASS} />
                </div>
              </div>
            ))}
            <button type="button" onClick={() => setAddresses([...addresses, { type: 'home', street: '', city: '', state: '', postalCode: '', country: '' }])} className="text-xs text-emerald-400 hover:text-[rgb(var(--accent-link-hover))]">
              {ct('addAddress')}
            </button>
          </fieldset>

          {/* Organization & Title */}
          <fieldset disabled={fieldsLocked} className="space-y-2">
            <legend className="text-xs font-medium uppercase tracking-wide text-[rgb(var(--muted))]">{ct('work')}</legend>
            <input value={organization} onChange={(e) => setOrganization(e.target.value)} placeholder={ct('organization')} className={INPUT_CLASS} />
            <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={ct('jobTitle')} className={INPUT_CLASS} />
          </fieldset>

          {/* Address Book selector — colored pill buttons */}
          <fieldset disabled={fieldsLocked} className="space-y-2">
            <legend className="text-xs font-medium uppercase tracking-wide text-[rgb(var(--muted))]">{ct('addressBook')}</legend>
            <div className="flex items-center gap-3">
              <BookUser className="h-4 w-4 shrink-0 text-[rgb(var(--muted))]" />
              <div className="flex flex-wrap gap-1.5">
                {writableLists.map((list) => (
                  <button
                    key={list.id}
                    type="button"
                    onClick={() => setSelectedListId(list.id)}
                    className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors border ${
                      selectedListId === list.id
                        ? 'border-transparent text-white'
                        : 'border-[rgb(var(--border))] text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] bg-[rgb(var(--surface))]'
                    }`}
                    style={selectedListId === list.id ? { backgroundColor: list.color } : undefined}
                  >
                    <div
                      className="h-2 w-2 rounded-full"
                      style={{ backgroundColor: list.color }}
                    />
                    {list.name}
                  </button>
                ))}
              </div>
            </div>
          </fieldset>

          {/* Birthday & Notes */}
          <fieldset disabled={fieldsLocked} className="space-y-2">
            <legend className="text-xs font-medium uppercase tracking-wide text-[rgb(var(--muted))]">{ct('personal')}</legend>
            <BirthdayInput value={birthday} onChange={setBirthday} onYearlessCleared={() => setBirthday('')} />
            <textarea value={notes} onChange={(e) => setNotes(e.target.value)} placeholder={ct('notes')} aria-label={ct('notes')} rows={3} className={`${INPUT_CLASS} resize-none`} />
          </fieldset>

          {/* Labels / categories */}
          <fieldset disabled={fieldsLocked} className="space-y-2">
            <legend className="text-xs font-medium uppercase tracking-wide text-[rgb(var(--muted))]">{t('sectionTitle')}</legend>
            <LabelEditor
              labels={categories}
              onChange={setCategories}
              source="contacts"
              aria-label={t('contactLabels')}
            />
          </fieldset>

          <fieldset disabled={fieldsLocked}>
            <MoreContactFields values={{ name: { prefix, given, family, additional, suffix }, addresses, departments, unknownProperties }} immediate
              onChange={patch => {
                if (patch.name) setAdditional(patch.name.additional ?? '')
                if (patch.addresses) setAddresses(patch.addresses)
                if (patch.departments) setDepartments(patch.departments)
                if (patch.unknownProperties) setUnknownProperties(patch.unknownProperties)
              }} />
          </fieldset>

          {saveProblem && (
            <p role="alert" className="text-sm text-[rgb(var(--foreground))]">
              {saveProblem === 'uncertain'
                ? ct('saveUnconfirmed')
                : ct('saveRejected')}
            </p>
          )}
          {saveProblem && <ReportFailureLink code="contact_save_failed" newTab />}
          <div className="flex gap-3 pt-4">
            <button type="button" onClick={close} disabled={saving} className="flex-1 rounded-lg border border-[rgb(var(--border))] px-4 py-2.5 text-sm font-medium text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] transition-colors md:flex-initial">
              {ct('cancel')}
            </button>
            <button
              type="submit"
              disabled={saving || !hasDisplayName || !canWrite}
              className="flex-1 rounded-lg bg-emerald-700 px-4 py-2.5 text-sm font-medium text-white hover:bg-emerald-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors md:flex-initial"
              title={!canWriteAccount ? ct('subscriptionRequired') : !listWritable ? ct('bookReadOnly') : undefined}
            >
              {saving ? ct('saving') : saveProblem === 'uncertain' ? ct('retrySave') : ct('saveContact')}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  )
}

// ── DetailSection ──

function DetailSection({
  icon,
  title,
  children,
}: {
  icon: React.ReactNode
  title: string
  children: React.ReactNode
}) {
  return (
    <div className="rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-4 py-3">
      <div className="mb-2 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-[rgb(var(--muted))]">
        {icon}
        {title}
      </div>
      <div className="space-y-1.5">{children}</div>
    </div>
  )
}

function ContactLinkedNotes({ contactId }: { contactId: string }) {
  const t = useTranslations('NoteContactLinks')
  const notesT = useTranslations('Notes')
  const locale = useLocale()
  const dateFormat = usePreferencesStore((state) => state.dateFormat)
  const rows = useLinkedNotes(contactId)
  const notebooks = useNotebookStore((state) => state.lists)
  const isError = useNoteContactLinkStore((state) => state.status === 'error')
  const refresh = useNoteContactLinkStore((state) => state.refresh)
  const visibleNotebookIds = useMemo(() => new Set(notebooks.filter((notebook) => notebook.visible).map((notebook) => notebook.id)), [notebooks])
  const visibleRows = rows.filter((row) => visibleNotebookIds.has(row.collectionId)).sort((a, b) => {
    if (!a.item || !b.item) return Number(!a.item) - Number(!b.item) || a.id.localeCompare(b.id)
    const aTime = a.item.updated_at.getTime()
    const bTime = b.item.updated_at.getTime()
    const aDate = Number.isFinite(aTime) ? aTime : -Infinity
    const bDate = Number.isFinite(bTime) ? bTime : -Infinity
    return bDate - aDate || a.id.localeCompare(b.id)
  })
  if (!visibleRows.length && !isError) return null

  return (
    <DetailSection icon={<StickyNote className="h-4 w-4" aria-hidden="true" />} title={t('linkedNotes')}>
      {visibleRows.length > 0 && (
        <ul className="flex flex-wrap gap-1.5" aria-label={t('linkedNotes')}>
          {visibleRows.map((row) => {
            if (!row.item) return <UnavailableNoteContactLinkRow key={row.linkKey} item="notes" linkKey={row.linkKey} />
            const date = row.item.updated_at
            const edited = Number.isFinite(date.getTime()) ? {
              iso: date.toISOString(),
              label: t('editedDate', { date: formatDate(date, dateFormat, { year: 'numeric', month: 'short', day: 'numeric' }, locale) }),
            } : undefined
            return (
              <NoteContactLinkRow
                key={row.id}
                noteId={row.id}
                contactId={contactId}
                item="notes"
                label={row.item.title.trim() || notesT('untitled')}
                edited={edited}
              />
            )
          })}
        </ul>
      )}
      {isError && (
        <div className="flex items-center gap-2 text-sm">
          <span role="status">{t('loadFailed')}</span>
          <button type="button" className="touch-target rounded-lg px-2 text-[rgb(var(--primary-text))] underline focus-visible:ring-2" onClick={() => void refresh()}>{t('reloadLinks')}</button>
        </div>
      )}
    </DetailSection>
  )
}

// ── Other fields (#865, display only) ──

/** Splits a retained raw vCard line for display; the stored line is never changed.
 *  Plain TEXT values are unescaped like the core parser; encoded or non-text values stay raw. */
function otherFieldRow(line: string): { label: string; value: string } {
  let colon = -1
  let quoted = false
  // Parameter boundaries, like the colon, count only outside quoted values.
  const cuts: number[] = []
  for (let i = 0; i < line.length && colon === -1; i++) {
    if (line[i] === '"') quoted = !quoted
    else if (line[i] === ';' && !quoted) cuts.push(i)
    else if (line[i] === ':' && !quoted) colon = i
  }
  const left = colon === -1 ? line : line.slice(0, colon)
  const raw = colon === -1 ? '' : line.slice(colon + 1)
  const name = left.slice(0, cuts[0] ?? left.length)
  const label = name.slice(name.lastIndexOf('.') + 1)
  const params = cuts.map((at, k) => left.slice(at + 1, cuts[k + 1] ?? left.length))
  const paramValues = (key: string) => params.flatMap((p) => {
    const eq = p.indexOf('=')
    return eq !== -1 && p.slice(0, eq).toUpperCase() === key ? [p.slice(eq + 1)] : []
  })
  const isText = paramValues('ENCODING').length === 0 && paramValues('VALUE').every((v) => /^"?text"?$/i.test(v))
  const value = isText ? raw.replace(/\\([nN,;\\])/g, (_, ch: string) => (/n/i.test(ch) ? '\n' : ch)) : raw
  return { label, value }
}

// ── EditableField (auto-save on blur) ──

function EditableField({
  value,
  onChange,
  placeholder,
  type = 'text',
  multiline = false,
}: {
  value: string
  onChange: (v: string) => void
  placeholder: string
  type?: string
  multiline?: boolean
}) {
  const [localValue, setLocalValue] = useState(value)
  const didMount = useRef(false)

  useEffect(() => {
    setLocalValue(value)
  }, [value])

  const handleBlur = useCallback(() => {
    if (localValue !== value) {
      onChange(localValue)
    }
  }, [localValue, value, onChange])

  if (multiline) {
    return (
      <textarea
        value={localValue}
        onChange={(e) => setLocalValue(e.target.value)}
        onBlur={handleBlur}
        placeholder={placeholder}
        rows={3}
        className={`${INPUT_CLASS} resize-none`}
      />
    )
  }

  return (
    <input
      type={type}
      value={localValue}
      onChange={(e) => setLocalValue(e.target.value)}
      onBlur={handleBlur}
      placeholder={placeholder}
      className={INPUT_CLASS}
    />
  )
}

const YEARLESS_BIRTHDAY = /^--(\d{2})-?(\d{2})$/
// A leap year, so a yearless 29 February still shows in the date picker.
const NO_YEAR_PICKER_YEAR = '2000'

/**
 * Birthday as the contact model holds it: `YYYY-MM-DD`, or `--MM-DD` when "No year"
 * is ticked. The picker needs some year, so a yearless birthday shows in 2000; that
 * year is never saved. Turning "No year" off clears the picker rather than keeping
 * 2000, and any other stored value stays as it is until a date is picked.
 */
function BirthdayInput({ value, onChange, onDateBlur, onYearlessCleared }: {
  value: string
  onChange: (value: string, fromCheckbox: boolean) => void
  onDateBlur?: () => void
  /** "No year" was turned off on a yearless birthday, so the picker is now empty. */
  onYearlessCleared?: () => void
}) {
  const ct = useTranslations('ContactsPage')
  const yearless = YEARLESS_BIRTHDAY.exec(value)
  const [noYear, setNoYear] = useState(!!yearless)
  useEffect(() => {
    if (value) setNoYear(YEARLESS_BIRTHDAY.test(value))
  }, [value])
  const dateValue = yearless ? (noYear ? `${NO_YEAR_PICKER_YEAR}-${yearless[1]}-${yearless[2]}` : '') : value
  const toValue = (date: string, withoutYear: boolean) => (date && withoutYear ? `--${date.slice(5)}` : date)

  return (
    <div className="flex items-center gap-3">
      <input
        type="date"
        value={dateValue}
        onChange={(e) => onChange(toValue(e.target.value, noYear), false)}
        onBlur={onDateBlur}
        aria-label={ct('birthday')}
        className={INPUT_CLASS}
      />
      <label className="flex shrink-0 items-center gap-1.5 text-xs text-[rgb(var(--muted))]">
        <input
          type="checkbox"
          checked={noYear}
          onChange={(e) => {
            const withoutYear = e.target.checked
            setNoYear(withoutYear)
            // A yearless birthday has no year to restore: the picker clears, a
            // draft follows it (onYearlessCleared), the editor waits for a date.
            if (yearless && !withoutYear) onYearlessCleared?.()
            else if (!yearless && /^\d{4}-\d{2}-\d{2}$/.test(value)) onChange(toValue(value, withoutYear), true)
          }}
        />
        {ct('noYear')}
      </label>
    </div>
  )
}

/** The detail editor's birthday: a picked date saves on blur, "No year" at once. */
function EditableBirthday({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [localValue, setLocalValue] = useState(value)
  useEffect(() => {
    setLocalValue(value)
  }, [value])

  return (
    <BirthdayInput
      value={localValue}
      onChange={(next, fromCheckbox) => {
        setLocalValue(next)
        if (fromCheckbox && next !== value) onChange(next)
      }}
      onDateBlur={() => {
        if (localValue !== value) onChange(localValue)
      }}
    />
  )
}

// ── ContactDetail (with edit + delete) ──

/**
 * Read from the stores when a save is dispatched, not from a render, so a save
 * that completes after the address book turned read-only (a photo still being
 * processed) is dropped.
 */
function canWriteContactBookNow(listId: string | undefined): boolean {
  return useAuthStore.getState().canWrite()
    && canWriteCollection(useContactListStore.getState().lists.find((list) => list.id === listId))
}

function ContactDetail({
  contact,
  onBack,
  onDeleted,
}: {
  contact: Contact
  onBack: () => void
  /** Called with the deleted contact's id, only once the server accepted the delete. */
  onDeleted: (id: string) => void
}) {
  const saveContact = useContactStore((s) => s.updateContact)
  const deleteContact = useContactStore((s) => s.deleteContact)
  const setContactFavorite = useContactStore((s) => s.setContactFavorite)
  const canFavorite = useContactStore((s) => s.canWriteContact(contact))
  // A refused draft stays visible here, marked Not saved (#744 §10).
  const saveState = useContactStore((s) => s.contactSaveStates[contact.id])
  const canWriteAccount = useAuthStore((s) => s.canWrite())
  // A contact in an address book shared read-only is read-only, as when the subscription has ended.
  const bookWritable = useContactListStore((s) => canWriteCollection(s.lists.find((list) => list.id === contact.listId)))
  const canWrite = canWriteAccount && bookWritable
  // Every edit below goes through here, so an editor left open when the share turns read-only saves nothing.
  const updateContact = useCallback(
    (id: string, patch: Partial<Contact>) => (canWriteContactBookNow(contact.listId) ? saveContact(id, patch) : Promise.resolve(false)),
    [contact.listId, saveContact],
  )
  const photoInputRef = useRef<HTMLInputElement>(null)
  const editViewRef = useRef<HTMLDivElement>(null)
  const [editing, setEditing] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  useAndroidOverlayBack(editing && canWrite, () => {
    // System Back does not move focus like a tap on Done. Save before removing the field.
    const focused = document.activeElement
    if (focused instanceof HTMLElement && editViewRef.current?.contains(focused)) focused.blur()
    setEditing(false)
  })
  useAndroidOverlayBack(confirmDelete, () => setConfirmDelete(false))
  const t = useTranslations('Labels')
  const ct = useTranslations('ContactsPage')
  const typeLabel = useTypeLabel()
  const favoriteLabel = useFavoriteLabel()
  const notesEnabled = useNotesEnabled()
  // This detail owns its late results only while it is mounted for this contact.
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  // This detail owns the contact until its photos and saves settle; a reopened
  // detail takes over, so this one's cleanup can never release the newer owner.
  const ownerRef = useRef<object | null>(null)
  useEffect(() => {
    const token = registerContactOwner(contact.id)
    ownerRef.current = token
    return () => {
      setContactFieldDraft(contact.id, token, false)
      releaseContactOwnerWhenSettled(contact.id, token)
    }
  }, [contact.id])
  // Typing a field holds until its blur hands it to a save; until then it still belongs to this detail (#744 §10).
  const handleFieldTyping = useCallback((event: React.FormEvent<HTMLDivElement>) => {
    const target = event.target as HTMLInputElement
    if (target.type === 'file' || !ownerRef.current) return
    setContactFieldDraft(contact.id, ownerRef.current, true)
  }, [contact.id])
  const handleFieldSettled = useCallback(() => {
    if (ownerRef.current) setContactFieldDraft(contact.id, ownerRef.current, false)
  }, [contact.id])

  const handlePhotoChange = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const input = e.target
    const file = input.files?.[0]
    if (!file) return
    // The origin account and the owning detail are captured before the photo is processed.
    const accountEpoch = getAccountEpoch()
    const owner = ownerRef.current
    const counted = owner ? beginContactPhoto(contact.id, owner) : false
    try {
      const dataUrl = await processContactPhoto(file)
      // Completion goes through the ordinary record-base save.
      if (isCurrentAccountEpoch(accountEpoch)) void updateContact(contact.id, { photoUrl: dataUrl })
    } catch (err) {
      console.error('[contacts] Failed to process photo', getSafeErrorDetails(err))
    } finally {
      if (counted && owner) endContactPhoto(contact.id, owner)
      input.value = ''
    }
  }, [contact.id, updateContact])

  const handleFieldUpdate = useCallback(
    (patch: Partial<Contact>) => {
      updateContact(contact.id, patch)
    },
    [contact.id, updateContact],
  )

  const handleNameUpdate = useCallback(
    (field: keyof Contact['name'], value: string) => {
      const newName = { ...contact.name, [field]: value }
      const displayName = personalDisplayName(newName.given, newName.family) || contact.organization.trim() || UNNAMED_CONTACT
      updateContact(contact.id, { name: newName, displayName })
    },
    [contact.id, contact.name, contact.organization, updateContact],
  )

  function handleOrganizationUpdate(organization: string) {
    const patch: Partial<Contact> = { organization }
    // Imported cards can have a formatted name that differs from the organization.
    if (!personalDisplayName(contact.name.given, contact.name.family) &&
        contact.displayName === (contact.organization.trim() || UNNAMED_CONTACT)) {
      patch.displayName = organization.trim() || UNNAMED_CONTACT
    }
    handleFieldUpdate(patch)
  }

  // Not optimistic: the detail stays until the server accepts the delete.
  const handleDeleteConfirmed = useCallback(async () => {
    setConfirmDelete(false)
    if (!canWrite) return
    let deleted = false
    try {
      deleted = await deleteContact(contact.id)
    } catch (err) {
      console.error('[contacts] Failed to delete contact', getSafeErrorDetails(err))
    }
    // A draft begun while the delete was in flight keeps its contact, so this detail stays open on it (#744).
    const kept = useContactStore.getState().contacts.some((entry) => entry.id === contact.id)
    if (deleted && mountedRef.current && !kept) onDeleted(contact.id)
  }, [canWrite, contact.id, deleteContact, onDeleted])

  const saveNotice = saveState === 'refused'
    ? <span role="status" className="px-1 text-xs text-amber-500">{ct('notSaved')}</span>
    : null

  const handlePhoneUpdate = useCallback(
    (index: number, field: 'type' | 'value', val: string) => {
      const next = [...contact.phones]
      next[index] = { ...next[index]!, [field]: val }
      updateContact(contact.id, { phones: next })
    },
    [contact.id, contact.phones, updateContact],
  )

  const handleEmailUpdate = useCallback(
    (index: number, field: 'type' | 'value', val: string) => {
      const next = [...contact.emails]
      next[index] = { ...next[index]!, [field]: val }
      updateContact(contact.id, { emails: next })
    },
    [contact.id, contact.emails, updateContact],
  )

  const handleAddPhone = useCallback(() => {
    updateContact(contact.id, { phones: [...contact.phones, { type: 'cell', value: '' }] })
  }, [contact.id, contact.phones, updateContact])

  const handleAddEmail = useCallback(() => {
    updateContact(contact.id, { emails: [...contact.emails, { type: 'home', value: '' }] })
  }, [contact.id, contact.emails, updateContact])

  const handleRemovePhone = useCallback(
    (index: number) => {
      updateContact(contact.id, { phones: contact.phones.filter((_, i) => i !== index) })
    },
    [contact.id, contact.phones, updateContact],
  )

  const handleRemoveEmail = useCallback(
    (index: number) => {
      updateContact(contact.id, { emails: contact.emails.filter((_, i) => i !== index) })
    },
    [contact.id, contact.emails, updateContact],
  )

  const handleAddAddress = useCallback(() => {
    updateContact(contact.id, {
      addresses: [...contact.addresses, { type: 'home', street: '', city: '', state: '', postalCode: '', country: '' }],
    })
  }, [contact.id, contact.addresses, updateContact])

  const handleRemoveAddress = useCallback(
    (index: number) => {
      updateContact(contact.id, { addresses: contact.addresses.filter((_, i) => i !== index) })
    },
    [contact.id, contact.addresses, updateContact],
  )

  const handleAddressUpdate = useCallback(
    (index: number, field: string, val: string) => {
      const next = [...contact.addresses]
      next[index] = { ...next[index]!, [field]: val }
      updateContact(contact.id, { addresses: next })
    },
    [contact.id, contact.addresses, updateContact],
  )

  // In the body so it paints above the bottom nav.
  const deleteConfirmDialog = confirmDelete && typeof document !== 'undefined' ? createPortal(
    <ConfirmDialog
      title={ct('deleteConfirmTitle')}
      message={ct('deleteConfirmMessage', { name: contact.displayName })}
      confirmLabel={ct('deleteContact')}
      onConfirm={handleDeleteConfirmed}
      onCancel={() => setConfirmDelete(false)}
    />,
    document.body,
  ) : null

  // ── Read-only view ──
  if (!editing || !canWrite) {
    const retained = contact.unknownProperties ?? []
    const displayed = new Set(extendedRows(retained).flatMap(row => [row.index, row.labelIndex]))
    const otherFields = retained.filter((_, index) => !displayed.has(index))
    return (
      <div className="flex h-full flex-col overflow-y-auto">
        <div className="flex items-center justify-between md:justify-end">
          <button
            type="button"
            onClick={onBack}
            className="flex items-center gap-1 px-1 py-2 text-sm text-emerald-400 hover:text-[rgb(var(--accent-link-hover))] md:hidden"
          >
            <ArrowLeft className="h-4 w-4" />
            {ct('back')}
          </button>
          <div className="flex items-center gap-1">
            {saveNotice}
            <button
              type="button"
              onClick={() => setContactFavorite(contact.id, !contact.favorite)}
              disabled={!canFavorite}
              aria-label={favoriteLabel(contact)}
              className="touch-target rounded text-amber-400 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Star className={`h-5 w-5 ${contact.favorite ? 'fill-current' : ''}`} />
            </button>
            {canWrite && (
              <>
                <button
                  type="button"
                  onClick={() => setEditing(true)}
                  className="rounded p-1.5 max-md:min-h-[44px] max-md:min-w-[44px] max-md:flex max-md:items-center max-md:justify-center text-[rgb(var(--muted))] hover:text-emerald-400 transition-colors"
                  aria-label={ct('editContact')}
                >
                  <Pencil className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  className="rounded p-1.5 max-md:min-h-[44px] max-md:min-w-[44px] max-md:flex max-md:items-center max-md:justify-center text-[rgb(var(--muted))] hover:text-red-400 transition-colors"
                  aria-label={ct('deleteContact')}
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </>
            )}
          </div>
        </div>

        {/* Header */}
        {!isAndroidBundle && <input type="file" ref={photoInputRef} accept="image/*" onChange={handlePhotoChange} className="hidden" />}
        <div className="flex flex-col items-center gap-3 pb-6 pt-2">
          {isAndroidBundle ? (
            <ContactAvatar contact={contact} size="md" />
          ) : (
            <button
              type="button"
              onClick={() => canWrite && photoInputRef.current?.click()}
              className="group relative flex h-16 w-16 items-center justify-center rounded-full text-2xl font-semibold text-white"
              aria-label={contact.photoUrl ? ct('changePhoto') : ct('addPhoto')}
            >
              <ContactAvatar contact={contact} size="md" />
              {/* Hover overlay */}
              {canWrite && (
                <div className="absolute inset-0 flex flex-col items-center justify-center rounded-full bg-black/50 opacity-0 transition-opacity group-hover:opacity-100">
                  <Camera className="h-4 w-4 text-white" />
                  <span className="mt-0.5 text-[10px] font-medium text-white">{contact.photoUrl ? ct('changePhotoShort') : ct('addPhoto')}</span>
                </div>
              )}
            </button>
          )}
          <div className="text-center">
            <h3 className="text-lg font-semibold text-[rgb(var(--foreground))]">{contact.displayName}</h3>
            {(contact.organization || contact.title) && (
              <p className="text-sm text-[rgb(var(--muted))]">
                {contact.title && contact.organization
                  ? ct('titleAtOrganization', { title: contact.title, organization: contact.organization })
                  : contact.title || contact.organization}
              </p>
            )}
          </div>
        </div>

        <div className="space-y-5">
          {contact.phones.length > 0 && (
            <DetailSection icon={<Phone className="h-4 w-4" />} title={ct('phone')}>
              {contact.phones.map((p, i) => (
                <div key={i} className="text-sm text-[rgb(var(--foreground))]">
                  <span className="text-[rgb(var(--muted))] capitalize">{typeLabel(p.type) ?? p.type}:</span> {p.value}
                </div>
              ))}
            </DetailSection>
          )}
          {contact.emails.length > 0 && (
            <DetailSection icon={<Mail className="h-4 w-4" />} title={ct('email')}>
              {contact.emails.map((e, i) => (
                <div key={i} className="text-sm text-[rgb(var(--foreground))]">
                  <span className="text-[rgb(var(--muted))] capitalize">{typeLabel(e.type) ?? e.type}:</span> {e.value}
                </div>
              ))}
            </DetailSection>
          )}
          {contact.addresses.length > 0 && (
            <DetailSection icon={<MapPin className="h-4 w-4" />} title={ct('address')}>
              {contact.addresses.map((a, i) => (
                <div key={i} className="text-sm text-[rgb(var(--foreground))]">
                  <span className="text-[rgb(var(--muted))] capitalize">{typeLabel(a.type) ?? a.type}:</span>{' '}
                  {[a.street, a.city, a.state, a.postalCode, a.country].filter(Boolean).join(', ')}
                </div>
              ))}
            </DetailSection>
          )}
          {(contact.organization || contact.title) && (
            <DetailSection icon={<Building2 className="h-4 w-4" />} title={ct('work')}>
              {contact.organization && (
                <div className="text-sm text-[rgb(var(--foreground))]">
                  <span className="text-[rgb(var(--muted))]">{ct('organizationLabel')}</span> {contact.organization}
                </div>
              )}
              {contact.title && (
                <div className="text-sm text-[rgb(var(--foreground))]">
                  <span className="text-[rgb(var(--muted))]">{ct('titleLabel')}</span> {contact.title}
                </div>
              )}
            </DetailSection>
          )}
          {(contact.birthday || contact.notes) && (
            <DetailSection icon={<User className="h-4 w-4" />} title={ct('personal')}>
              {contact.birthday && (
                <div className="flex items-center gap-2 text-sm text-[rgb(var(--foreground))]">
                  <Cake className="h-3.5 w-3.5 text-[rgb(var(--muted))]" />
                  {contact.birthday}
                </div>
              )}
              {contact.notes && (
                <div className="flex items-start gap-2 text-sm text-[rgb(var(--foreground))]">
                  <StickyNote className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[rgb(var(--muted))]" />
                  <span className="whitespace-pre-wrap">{contact.notes}</span>
                </div>
              )}
            </DetailSection>
          )}
          {notesEnabled && <ContactLinkedNotes contactId={contact.id} />}
          {contact.categories && contact.categories.length > 0 && (
            <DetailSection icon={<Tag className="h-4 w-4" />} title={t('sectionTitle')}>
              <LabelChips labels={contact.categories} />
            </DetailSection>
          )}
          <MoreContactFields values={contact} />
          {otherFields.length > 0 && (
            <DetailSection icon={<List className="h-4 w-4" />} title={ct('otherFields')}>
              {otherFields.map((line, i) => {
                const { label, value } = otherFieldRow(line)
                return (
                  <div key={i} className="min-w-0 text-sm text-[rgb(var(--foreground))]">
                    <span className="text-[rgb(var(--muted))] [overflow-wrap:anywhere]">{label}</span>{' '}
                    <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{value}</span>
                  </div>
                )
              })}
            </DetailSection>
          )}
        </div>
        {deleteConfirmDialog}
      </div>
    )
  }

  // ── Edit view (auto-save on blur) ──
  return (
    <div ref={editViewRef} className="flex h-full flex-col overflow-y-auto" onChange={handleFieldTyping} onBlur={handleFieldSettled}>
      <div className="flex items-center justify-between md:justify-end">
        <button
          type="button"
          onClick={onBack}
          className="flex items-center gap-1 px-1 py-2 text-sm text-emerald-400 hover:text-[rgb(var(--accent-link-hover))] md:hidden"
        >
          <ArrowLeft className="h-4 w-4" />
          {ct('back')}
        </button>
        <div className="flex items-center gap-1">
          {saveNotice}
          <button
            type="button"
            onClick={() => setEditing(false)}
            className="rounded-md px-3 py-1 text-xs font-medium text-emerald-400 hover:text-[rgb(var(--accent-link-hover))] border border-emerald-500/30"
          >
            {ct('done')}
          </button>
          {canWrite && (
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              className="rounded p-1.5 max-md:min-h-[44px] max-md:min-w-[44px] max-md:flex max-md:items-center max-md:justify-center text-[rgb(var(--muted))] hover:text-red-400 transition-colors"
              aria-label={ct('deleteContact')}
            >
              <Trash2 className="h-4 w-4" />
            </button>
          )}
          </div>
        </div>

        {/* Header (avatar) */}
      <div className="flex flex-col items-center gap-3 pb-4 pt-2">
        {isAndroidBundle ? (
          <ContactAvatar contact={contact} size="md" />
        ) : (
          <button
            type="button"
            onClick={() => photoInputRef.current?.click()}
            className="group relative flex h-16 w-16 items-center justify-center rounded-full text-2xl font-semibold text-white"
            aria-label={contact.photoUrl ? ct('changePhoto') : ct('addPhoto')}
          >
            <ContactAvatar contact={contact} size="md" />
            {/* Hover overlay */}
            <div className="absolute inset-0 flex flex-col items-center justify-center rounded-full bg-black/50 opacity-0 transition-opacity group-hover:opacity-100">
              <Camera className="h-4 w-4 text-white" />
              <span className="mt-0.5 text-[10px] font-medium text-white">{contact.photoUrl ? ct('changePhotoShort') : ct('addPhoto')}</span>
            </div>
          </button>
        )}
      </div>

      <div className="space-y-5">
        {/* Name */}
        <DetailSection icon={<User className="h-4 w-4" />} title={ct('name')}>
          <EditableField value={contact.name.given} onChange={(v) => handleNameUpdate('given', v)} placeholder={ct('givenName')} />
          <EditableField value={contact.name.family} onChange={(v) => handleNameUpdate('family', v)} placeholder={ct('familyName')} />
          <div className="grid grid-cols-2 gap-2">
            <EditableField value={contact.name.prefix} onChange={(v) => handleNameUpdate('prefix', v)} placeholder={ct('prefix')} />
            <EditableField value={contact.name.suffix} onChange={(v) => handleNameUpdate('suffix', v)} placeholder={ct('suffix')} />
          </div>
        </DetailSection>

        {/* Phones */}
        <DetailSection icon={<Phone className="h-4 w-4" />} title={ct('phone')}>
          {contact.phones.map((p, i) => (
            <div key={i} className="flex gap-2">
              <TypeSelector value={p.type} options={PHONE_TYPES} onChange={(t) => handlePhoneUpdate(i, 'type', t)} />
              <EditableField value={p.value} onChange={(v) => handlePhoneUpdate(i, 'value', v)} placeholder={ct('phoneNumber')} />
              {canWrite && (
                <button type="button" onClick={() => handleRemovePhone(i)} className="shrink-0 rounded p-1 max-md:min-h-[44px] max-md:min-w-[44px] max-md:flex max-md:items-center max-md:justify-center text-[rgb(var(--muted))] hover:text-red-400" aria-label={ct('removePhone')}>
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
          ))}
          {canWrite && (
            <button type="button" onClick={handleAddPhone} className="text-xs text-emerald-400 hover:text-[rgb(var(--accent-link-hover))]">
              {ct('addPhone')}
            </button>
          )}
        </DetailSection>

        {/* Emails */}
        <DetailSection icon={<Mail className="h-4 w-4" />} title={ct('email')}>
          {contact.emails.map((em, i) => (
            <div key={i} className="flex gap-2">
              <TypeSelector value={em.type} options={EMAIL_TYPES} onChange={(t) => handleEmailUpdate(i, 'type', t)} />
              <EditableField value={em.value} onChange={(v) => handleEmailUpdate(i, 'value', v)} placeholder={ct('emailAddress')} />
              {canWrite && (
                <button type="button" onClick={() => handleRemoveEmail(i)} className="shrink-0 rounded p-1 max-md:min-h-[44px] max-md:min-w-[44px] max-md:flex max-md:items-center max-md:justify-center text-[rgb(var(--muted))] hover:text-red-400" aria-label={ct('removeEmail')}>
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
          ))}
          {canWrite && (
            <button type="button" onClick={handleAddEmail} className="text-xs text-emerald-400 hover:text-[rgb(var(--accent-link-hover))]">
              {ct('addEmail')}
            </button>
          )}
        </DetailSection>

        {/* Addresses */}
        <DetailSection icon={<MapPin className="h-4 w-4" />} title={ct('address')}>
          {contact.addresses.map((a, i) => (
            <div key={i} className="space-y-1.5 rounded-md border border-[rgb(var(--border))] p-2">
              <div className="flex items-center justify-between">
                <TypeSelector value={a.type} options={ADDRESS_TYPES} onChange={(t) => handleAddressUpdate(i, 'type', t)} />
                {canWrite && (
                  <button type="button" onClick={() => handleRemoveAddress(i)} className="rounded p-1 max-md:min-h-[44px] max-md:min-w-[44px] max-md:flex max-md:items-center max-md:justify-center text-[rgb(var(--muted))] hover:text-red-400" aria-label={ct('removeAddress')}>
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>
              <EditableField value={a.street} onChange={(v) => handleAddressUpdate(i, 'street', v)} placeholder={ct('street')} />
              <div className="grid grid-cols-2 gap-1.5">
                <EditableField value={a.city} onChange={(v) => handleAddressUpdate(i, 'city', v)} placeholder={ct('city')} />
                <EditableField value={a.state} onChange={(v) => handleAddressUpdate(i, 'state', v)} placeholder={ct('state')} />
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                <EditableField value={a.postalCode} onChange={(v) => handleAddressUpdate(i, 'postalCode', v)} placeholder={ct('postalCode')} />
                <EditableField value={a.country} onChange={(v) => handleAddressUpdate(i, 'country', v)} placeholder={ct('country')} />
              </div>
            </div>
          ))}
          {canWrite && (
            <button type="button" onClick={handleAddAddress} className="text-xs text-emerald-400 hover:text-[rgb(var(--accent-link-hover))]">
              {ct('addAddress')}
            </button>
          )}
        </DetailSection>

        {/* Work */}
        <DetailSection icon={<Building2 className="h-4 w-4" />} title={ct('work')}>
          <EditableField value={contact.organization} onChange={handleOrganizationUpdate} placeholder={ct('organization')} />
          <EditableField value={contact.title} onChange={(v) => handleFieldUpdate({ title: v })} placeholder={ct('jobTitle')} />
        </DetailSection>

        {/* Personal */}
        <DetailSection icon={<Cake className="h-4 w-4" />} title={ct('personal')}>
          <EditableBirthday
            value={contact.birthday ?? ''}
            onChange={(v) => handleFieldUpdate({ birthday: v || null })}
          />
          <EditableField
            value={contact.notes}
            onChange={(v) => handleFieldUpdate({ notes: v })}
            placeholder={ct('notes')}
            multiline
          />
        </DetailSection>

        <MoreContactFields values={contact} onChange={handleFieldUpdate} />

        {/* Labels */}
        <DetailSection icon={<Tag className="h-4 w-4" />} title={t('sectionTitle')}>
          <LabelEditor
            labels={contact.categories ?? []}
            onChange={(next) => handleFieldUpdate({ categories: next })}
            disabled={!canWrite}
            aria-label={t('contactLabels')}
          />
        </DetailSection>
      </div>
      {deleteConfirmDialog}
    </div>
  )
}

// ── Skeleton ──

function ContactSkeleton() {
  return (
    <div className="space-y-1">
      {[1, 2, 3, 4, 5, 6].map((i) => (
        <div key={i} className="flex items-center gap-3 rounded-lg px-3 py-2.5">
          <div className="h-9 w-9 rounded-full skeleton-shimmer" />
          <div className="flex-1 space-y-1.5">
            <div className="h-3.5 rounded skeleton-shimmer" style={{ width: `${40 + i * 8}%` }} />
            <div className="h-3 rounded skeleton-shimmer" style={{ width: `${50 + i * 6}%` }} />
          </div>
        </div>
      ))}
    </div>
  )
}

// ── Page ──

export default function ContactsPage() {
  const fingerprint = useEtebaseStore((state) => state.accountFingerprint)
  return <ContactsPageBody key={fingerprint} fingerprint={fingerprint} />
}

function ContactsPageBody({ fingerprint }: { fingerprint: string | null }) {
  const t = useTranslations('Collections')
  const android = useTranslations('AndroidSettings')
  const navigation = useTranslations('Navigation')
  const contactsText = useTranslations('ContactsWorkspace')
  const linksT = useTranslations('NoteContactLinks')
  const ct = useTranslations('ContactsPage')
  const canWriteAccount = useAuthStore((s) => s.canWrite())
  // A new contact needs an address book the account may write to.
  const hasWritableList = useContactListStore((s) => s.lists.some(canWriteCollection))
  const canWrite = canWriteAccount && hasWritableList
  const contacts = useContactStore((s) => s.contacts)
  const initializing = useDomainInitializing('contacts')
  const isLoading = initializing && contacts.length === 0
  // The total shows only once this account's loaded server contacts reached the store,
  // never while loading or after a failed load.
  const contactCountKnown = useDomainSnapshotStore((s) => isSnapshotApplied(s.appliedEpoch, 'contacts'))
  const searchQuery = useContactStore((s) => s.searchQuery)
  const isOnline = useSyncStore((s) => s.isOnline)
  const contactLists = useContactListStore((s) => s.lists)
  const setContactFavorite = useContactStore((s) => s.setContactFavorite)
  const canWriteContact = useContactStore((s) => s.canWriteContact)
  const [newFormEpoch, setNewFormEpoch] = useState<number | null>(null)
  const openNewForm = () => setNewFormEpoch(getAccountEpoch())
  const [collectionSheetOpen, setCollectionSheetOpen] = useState(false)
  const [contactView, setContactView] = useState<'all' | 'favorites'>('all')
  // Experimental map (#50). An open map belongs to the account and setting it was opened under:
  // any change of either closes it during render, so a stale map is never painted.
  const mapMode = useContactsMapMode()
  const mapViewKey = `${fingerprint ?? ''}:${mapMode !== 'off'}`
  const [mapOpen, setMapOpen] = useState(false)
  const [mapOpenedUnder, setMapOpenedUnder] = useState(mapViewKey)
  if (mapOpenedUnder !== mapViewKey) {
    setMapOpenedUnder(mapViewKey)
    setMapOpen(false)
  }
  const showMap = mapOpen && mapMode !== 'off' && mapOpenedUnder === mapViewKey

  // Filter contacts by visible lists
  const visibleListIds = useMemo(() => new Set(contactLists.filter(l => l.visible).map(l => l.id)), [contactLists])
  const listFilteredContacts = useMemo(
    () => contacts.filter((c) => visibleListIds.has(c.listId ?? 'default')),
    [contacts, visibleListIds],
  )
  const showUnavailableContact = useCallback(() => showErrorToast(linksT('openContactFailed')), [linksT])
  const [selectedId, setSelectedId] = useLinkedItemSelection('contacts', fingerprint, listFilteredContacts, initializing, showUnavailableContact)
  const viewFilteredContacts = useMemo(
    () => contactView === 'favorites' ? listFilteredContacts.filter((contact) => contact.favorite === true) : listFilteredContacts,
    [contactView, listFilteredContacts],
  )

  const filtered = useMemo(
    () => sortContacts(getFilteredContacts(viewFilteredContacts, searchQuery)),
    [viewFilteredContacts, searchQuery],
  )

  const selectedContact = useMemo(
    () => contacts.find((c) => c.id === selectedId) ?? null,
    [contacts, selectedId],
  )

  useAndroidOverlayBack(selectedContact != null, () => setSelectedId(null))

  // An empty list never replaces the selected detail: its draft and save state stay visible (#744).
  const isEmpty = contactView === 'all' && listFilteredContacts.length === 0 && !isLoading && !selectedContact
  const isEmptySearch = filtered.length === 0 && searchQuery.trim() !== '' && !isLoading && !selectedContact
  const isEmptyFavorites = contactView === 'favorites' && viewFilteredContacts.length === 0 && !searchQuery.trim() && !isLoading && !selectedContact

  return (
    <div className="flex h-full flex-col gap-3">
      {/* Offline banner */}
      {!isOnline && (
        <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-400">
          <WifiOff className="h-3.5 w-3.5 shrink-0" />
          {isAndroidBundle ? android('offline') : ct('offline')}
        </div>
      )}

      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <h2 className="text-lg font-semibold text-[rgb(var(--foreground))]">{navigation('contacts')}</h2>
          {contactCountKnown && (
            <span className="text-sm tabular-nums text-[rgb(var(--muted))]" data-testid="contact-total">
              {t('contactCount', { count: contacts.length })}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setCollectionSheetOpen(true)}
            className="touch-target md:hidden rounded-md text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2"
            aria-label={t('manageAddressBooks')}
          >
            <Folder className="h-5 w-5" />
          </button>
          <button
            type="button"
            onClick={openNewForm}
            disabled={!canWrite}
            className={`flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3 py-1.5 max-md:min-h-[44px] text-sm font-medium text-white transition-colors ${!canWrite ? 'opacity-50 cursor-not-allowed' : 'hover:bg-emerald-800'}`}
            title={!canWriteAccount ? ct('subscriptionRequired') : !hasWritableList ? ct('bookReadOnly') : undefined}
          >
            <Plus className="h-4 w-4" />
            {contactsText('newContact')}
          </button>
        </div>
      </div>

      {/* Search */}
      <SearchBar />

      <div className="inline-flex w-fit rounded-lg bg-[rgb(var(--surface))] p-1" role="group" aria-label={contactsText('view')}>
        {(['all', 'favorites'] as const).map((view) => (
          <button
            key={view}
            type="button"
            aria-pressed={contactView === view}
            onClick={() => setContactView(view)}
            className={`min-h-11 rounded-md px-3 text-sm ${contactView === view ? 'bg-emerald-700 text-white' : 'text-[rgb(var(--muted))]'}`}
          >
            {contactsText(view)}
          </button>
        ))}
      </div>
      {mapMode !== 'off' && (
        <div className="inline-flex w-fit rounded-lg bg-[rgb(var(--surface))] p-1" role="group" aria-label={contactsText('display')}>
          {([false, true] as const).map((map) => (
            <button
              key={map ? 'map' : 'list'}
              type="button"
              aria-pressed={showMap === map}
              onClick={() => setMapOpen(map)}
              className={`min-h-11 rounded-md px-3 text-sm ${showMap === map ? 'bg-emerald-700 text-white' : 'text-[rgb(var(--muted))]'}`}
            >
              {contactsText(map ? 'map' : 'list')}
            </button>
          ))}
        </div>
      )}

      {/* New Contact Form */}
      {newFormEpoch === getAccountEpoch() && (
        <ContactForm
          key={newFormEpoch}
          accountEpoch={newFormEpoch}
          onClose={() => setNewFormEpoch(null)}
          onSaved={(id) => {
            setNewFormEpoch(null)
            setSelectedId(id)
          }}
        />
      )}

      {/* Content */}
      {isLoading ? (
        <ContactSkeleton />
      ) : isEmpty ? (
        <ContactsEmptyState onAddContact={canWrite ? openNewForm : undefined} />
      ) : isEmptyFavorites ? (
        <div className="flex flex-1 flex-col items-center justify-center text-center">
          <Star className="mb-3 h-10 w-10 text-[rgb(var(--muted))]" />
          <h3 className="font-medium text-[rgb(var(--foreground))]">{contactsText('noFavorites')}</h3>
          <p className="mt-1 text-sm text-[rgb(var(--muted))]">{contactsText('noFavoritesDescription')}</p>
        </div>
      ) : isEmptySearch ? (
        <SearchEmptyState query={searchQuery} />
      ) : (
        <div className="flex flex-1 gap-4 overflow-hidden">
          {showMap ? (
            // The map takes the list's place only; an open contact detail beside it stays mounted.
            <div
              key="map"
              className={selectedContact
                ? 'hidden flex-1 overflow-y-auto md:block md:max-w-xs md:flex-none md:border-r md:border-[rgb(var(--border))] md:pr-4 xl:max-w-sm'
                : 'flex-1 overflow-y-auto'}
            >
              <ContactsMap key={`${fingerprint ?? ''}:${mapMode}`} contacts={filtered} showCities={mapMode === 'cities'} />
            </div>
          ) : (
          /* Contact list */
          <div
            key="list"
            className={`flex-1 overflow-y-auto space-y-0.5 md:max-w-xs xl:max-w-sm md:flex-none md:border-r md:border-[rgb(var(--border))] md:pr-4 ${
              selectedContact ? 'hidden md:block' : ''
            }`}
          >
            {filtered.map((contact) => (
              <ContactListItem
                key={contact.id}
                contact={contact}
                isSelected={contact.id === selectedId}
                onSelect={() => setSelectedId(contact.id)}
                onToggleFavorite={() => setContactFavorite(contact.id, !contact.favorite)}
                canFavorite={canWriteContact(contact)}
              />
            ))}
          </div>
          )}

          {/* Detail panel */}
          {selectedContact ? (
            <div className="flex-1 overflow-y-auto md:pl-2">
              <ContactDetail
                key={selectedContact.id}
                contact={selectedContact}
                onBack={() => setSelectedId(null)}
                // A late delete closes the detail only if that contact is still the selected one.
                onDeleted={(id) => setSelectedId((current) => (current === id ? null : current))}
              />
            </div>
          ) : showMap ? null : (
            <div className="hidden flex-1 md:flex">
              <ContactDetailEmptyState />
            </div>
          )}
        </div>
      )}

      {/* Mobile collection management sheet */}
      <MobileCollectionSheet
        type="contacts"
        open={collectionSheetOpen}
        onClose={() => setCollectionSheetOpen(false)}
      />
    </div>
  )
}
