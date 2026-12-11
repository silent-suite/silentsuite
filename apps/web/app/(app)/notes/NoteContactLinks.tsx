'use client'

import { useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslations } from 'next-intl'
import { Users } from 'lucide-react'
import type { Contact } from '@silentsuite/core'
import { ModalDialog } from '@/app/components/modal-dialog'
import { NoteContactLinkRow, UnavailableNoteContactLinkRow } from '@/app/components/NoteContactLinkRow'
import { useDomainInitializing } from '@/app/hooks/use-domain-initializing'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { ReportFailureLink } from '@/app/components/report-failure-link'
import { getFilteredContacts } from '@/app/stores/use-contact-store'
import { useContactListStore } from '@/app/stores/use-contact-list-store'
import { useCanLinkNoteContact, useLinkableContacts, useLinkedContacts, useNoteContactLinkStore } from '@/app/stores/use-note-contact-link-store'

const BUTTON_CLASS = 'touch-target rounded-lg border border-[rgb(var(--border))] px-3 text-sm text-[rgb(var(--foreground))] hover:bg-[rgb(var(--background))] focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--primary-text))] disabled:opacity-60'

function ContactChoice({ contact, book, selected, disabled, onToggle }: {
  contact: Contact
  book: string | undefined
  selected: boolean
  disabled: boolean
  onToggle: () => void
}) {
  const t = useTranslations('NoteContactLinks')
  const detail = contact.emails[0]?.value || contact.phones[0]?.value || book
  return (
    <label className="flex min-h-11 items-center gap-3 rounded-lg px-2 py-1 hover:bg-[rgb(var(--background))]" translate="no">
      <input
        type="checkbox"
        checked={selected}
        disabled={disabled}
        onChange={onToggle}
        className="h-4 w-4 shrink-0 accent-emerald-700 focus-visible:ring-2 focus-visible:ring-[rgb(var(--primary-text))]"
      />
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <span className="block text-sm text-[rgb(var(--foreground))]">{contact.displayName || t('unnamedContact')}</span>
        {detail && (<>
          {' '}<span className="block text-xs text-[rgb(var(--muted))]">{detail}</span>
        </>)}
      </span>
    </label>
  )
}

function ContactPicker({ noteId, linkedIds, restoreFocusTo, onClose }: {
  noteId: string
  linkedIds: ReadonlySet<string>
  restoreFocusTo: HTMLButtonElement | null
  onClose: () => void
}) {
  const t = useTranslations('NoteContactLinks')
  const contacts = useLinkableContacts()
  const books = useContactListStore((state) => state.lists)
  const initializing = useDomainInitializing('contacts')
  const setLinked = useNoteContactLinkStore((state) => state.setLinked)
  const isError = useNoteContactLinkStore((state) => state.status === 'error')
  const refresh = useNoteContactLinkStore((state) => state.refresh)
  const canLink = useCanLinkNoteContact(noteId)
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const inFlight = useRef(false)
  const visibleBooks = useMemo(() => new Map(books.filter((book) => book.visible).map((book) => [book.id, book.name])), [books])
  const candidates = useMemo(() => contacts.filter((contact) => (
    visibleBooks.has(contact.listId ?? 'default') && !linkedIds.has(contact.id)
  )).sort((a, b) => a.displayName.localeCompare(b.displayName)), [contacts, linkedIds, visibleBooks])
  const choices = useMemo(() => getFilteredContacts(candidates, query.trim()), [candidates, query])
  const candidateIds = useMemo(() => new Set(candidates.map((contact) => contact.id)), [candidates])
  const selectedIds = [...selected].filter((id) => candidateIds.has(id))

  const submit = async () => {
    if (inFlight.current || !canLink || !selectedIds.length) return
    const epoch = getAccountEpoch()
    if (!isCurrentAccountEpoch(epoch)) return
    inFlight.current = true
    setSaving(true)
    setFailed(false)
    const unfinished = new Set(selectedIds)
    try {
      for (const contactId of selectedIds) {
        if (!isCurrentAccountEpoch(epoch)) return
        if (await setLinked(noteId, contactId, true) === 'saved') unfinished.delete(contactId)
      }
      if (!isCurrentAccountEpoch(epoch)) return
      if (!unfinished.size) onClose()
      else {
        setSelected(unfinished)
        setFailed(true)
      }
    } finally {
      inFlight.current = false
      if (isCurrentAccountEpoch(epoch)) setSaving(false)
    }
  }

  return createPortal(
    <ModalDialog
      title={t('linkContacts')}
      description={t('privateLinks')}
      onClose={onClose}
      closeOnEscape={!saving}
      closeOnBackdrop={!saving}
      className="flex max-h-[85dvh] flex-col overflow-y-auto"
      restoreFocusTo={restoreFocusTo}
    >
      <p className="mt-1 text-sm text-[rgb(var(--muted))]" aria-hidden="true">{t('privateLinks')}</p>
      <input
        type="search"
        aria-label={t('searchContacts')}
        placeholder={t('searchContacts')}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        spellCheck={false}
        autoComplete="off"
        data-gramm="false"
        className="mt-3 min-h-11 w-full shrink-0 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--background))] px-3 text-base text-[rgb(var(--foreground))] focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--primary-text))]"
      />
      <div className="mt-2 max-h-60 min-h-[3rem] overflow-y-auto">
        {choices.length > 0 ? choices.map((contact) => (
          <ContactChoice
            key={contact.id}
            contact={contact}
            book={visibleBooks.get(contact.listId ?? 'default')}
            selected={selected.has(contact.id)}
            disabled={saving || !canLink}
            onToggle={() => setSelected((previous) => {
              const next = new Set(previous)
              if (next.has(contact.id)) next.delete(contact.id)
              else next.add(contact.id)
              return next
            })}
          />
        )) : (
          <p role="status" className="p-2 text-sm text-[rgb(var(--muted))]">
            {t(initializing ? 'loadingContacts' : query.trim() ? 'noMatches' : 'noContacts')}
          </p>
        )}
      </div>
      {failed && <p role="alert" className="mt-2 text-sm text-[rgb(var(--foreground))]">{t('linkFailed')}</p>}
      {failed && <ReportFailureLink code="note_save_failed" newTab />}
      {isError && (
        <button type="button" className={`${BUTTON_CLASS} mt-2 self-start`} disabled={saving} onClick={() => void refresh()}>
          {t('reloadLinks')}
        </button>
      )}
      <div className="mt-4 flex shrink-0 flex-wrap justify-end gap-2">
        <button type="button" className={BUTTON_CLASS} onClick={onClose} disabled={saving}>{t('cancel')}</button>
        <button
          type="button"
          className={`${BUTTON_CLASS} bg-[rgb(var(--primary-strong))] !text-white hover:bg-emerald-800 disabled:cursor-not-allowed`}
          disabled={saving || !canLink || !selectedIds.length}
          onClick={() => void submit()}
        >
          {saving ? t('linking') : selectedIds.length ? t('linkSelected', { count: selectedIds.length }) : t('linkContacts')}
        </button>
      </div>
    </ModalDialog>,
    document.body,
  )
}

export function NoteContactLinks({ noteId, disabled }: { noteId: string; disabled: boolean }) {
  const t = useTranslations('NoteContactLinks')
  const rows = useLinkedContacts(noteId)
  const books = useContactListStore((state) => state.lists)
  const isError = useNoteContactLinkStore((state) => state.status === 'error')
  const refresh = useNoteContactLinkStore((state) => state.refresh)
  const canLink = useCanLinkNoteContact(noteId)
  const [open, setOpen] = useState(false)
  const opener = useRef<HTMLButtonElement>(null)
  const linkedIds = useMemo(() => new Set(rows.map((row) => row.id)), [rows])
  const visibleBookIds = useMemo(() => new Set(books.filter((book) => book.visible).map((book) => book.id)), [books])
  const visibleRows = rows.filter((row) => visibleBookIds.has(row.collectionId))

  return (
    <section className="flex shrink-0 flex-wrap items-start gap-2" aria-label={t('linkedContacts')}>
      <button
        ref={opener}
        type="button"
        aria-haspopup="dialog"
        disabled={disabled || !canLink}
        className={`${BUTTON_CLASS} gap-1.5 whitespace-nowrap`}
        onClick={() => setOpen(true)}
      >
        <Users className="h-4 w-4" aria-hidden="true" />
        {t('linkContacts')}
      </button>
      {visibleRows.length > 0 && (
        <ul className="flex max-h-28 min-w-0 flex-1 basis-40 flex-wrap gap-1.5 overflow-y-auto" aria-label={t('linkedContacts')}>
          {visibleRows.map((row) => row.item ? (
            <NoteContactLinkRow
              key={row.id}
              noteId={noteId}
              contactId={row.id}
              item="contacts"
              label={row.item.displayName || t('unnamedContact')}
              mutationBlocked={disabled}
            />
          ) : (
            <UnavailableNoteContactLinkRow key={row.linkKey} item="contacts" linkKey={row.linkKey} mutationBlocked={disabled} />
          ))}
        </ul>
      )}
      {isError && (
        <div className="flex items-center gap-2 text-sm">
          <span role="status">{t('loadFailed')}</span>
          <button type="button" className={BUTTON_CLASS} onClick={() => void refresh()}>{t('reloadLinks')}</button>
        </div>
      )}
      {open && !disabled && (
        <ContactPicker noteId={noteId} linkedIds={linkedIds} restoreFocusTo={opener.current} onClose={() => setOpen(false)} />
      )}
    </section>
  )
}
