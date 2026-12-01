'use client'

import { useId, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { X } from 'lucide-react'
import { requestLinkedItem, type LinkedItemPage } from '@/app/hooks/use-linked-item-selection'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import {
  useCanLinkNoteContact,
  useCanRemoveUnavailableNoteContactLink,
  useNoteContactLinkStore,
} from '@/app/stores/use-note-contact-link-store'
import { showErrorToast } from '@/app/stores/use-toast-store'

const FOCUS_CLASS = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[rgb(var(--primary-text))]'

type EditedDate = { iso: string; label: string }

function OpenLinkedItem({ label, item, id, edited }: { label: string; item: LinkedItemPage; id: string; edited?: EditedDate }) {
  const labelId = useId()
  const dateId = useId()
  const router = useRouter()
  const fingerprint = useEtebaseStore((state) => state.accountFingerprint)
  return (
    <button
      type="button"
      translate="no"
      aria-labelledby={labelId}
      aria-describedby={edited ? dateId : undefined}
      disabled={!fingerprint}
      className={`touch-target min-w-0 justify-start rounded-lg px-2.5 text-left text-[rgb(var(--primary-text))] hover:underline ${FOCUS_CLASS}`}
      onClick={() => {
        if (!fingerprint || !requestLinkedItem(item, id, fingerprint)) return
        router.push(item === 'notes' ? '/notes' : '/contacts')
      }}
    >
      <span className="min-w-0 [overflow-wrap:anywhere]">
        <span id={labelId}>{label}</span>
        {edited && (
          <time id={dateId} dateTime={edited.iso} className="block text-xs text-[rgb(var(--muted))]">{edited.label}</time>
        )}
      </span>
    </button>
  )
}

function RemoveLink({ label, remove }: { label: string; remove: () => Promise<'saved' | 'unavailable' | 'failed'> }) {
  const t = useTranslations('NoteContactLinks')
  const [pending, setPending] = useState(false)
  const running = useRef(false)

  const handleRemove = async () => {
    if (running.current) return
    const epoch = getAccountEpoch()
    if (!isCurrentAccountEpoch(epoch)) return
    running.current = true
    setPending(true)
    try {
      const result = await remove()
      if (result !== 'saved' && isCurrentAccountEpoch(epoch)) showErrorToast(t('removeFailed'))
    } finally {
      running.current = false
      if (isCurrentAccountEpoch(epoch)) setPending(false)
    }
  }

  return (
    <button
      type="button"
      aria-label={label}
      translate="no"
      disabled={pending}
      onClick={() => void handleRemove()}
      className={`touch-target shrink-0 rounded-lg text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] disabled:opacity-60 ${FOCUS_CLASS}`}
    >
      <X className="h-4 w-4" aria-hidden="true" />
    </button>
  )
}

const ROW_CLASS = 'flex min-h-11 min-w-0 max-w-full items-center gap-0.5 rounded-lg border border-[rgb(var(--border))] text-sm'

export function NoteContactLinkRow({ noteId, contactId, item, label, edited, mutationBlocked = false }: {
  noteId: string
  contactId: string
  item: LinkedItemPage
  label: string
  edited?: EditedDate
  mutationBlocked?: boolean
}) {
  const t = useTranslations('NoteContactLinks')
  const canRemove = useCanLinkNoteContact(noteId, contactId)
  const setLinked = useNoteContactLinkStore((state) => state.setLinked)
  return (
    <li className={ROW_CLASS}>
      <OpenLinkedItem label={label} item={item} id={item === 'notes' ? noteId : contactId} edited={edited} />
      {canRemove && !mutationBlocked && <RemoveLink label={t('removeNamed', { name: label })} remove={() => setLinked(noteId, contactId, false)} />}
    </li>
  )
}

export function UnavailableNoteContactLinkRow({ item, linkKey, mutationBlocked = false }: {
  item: LinkedItemPage
  linkKey: string
  mutationBlocked?: boolean
}) {
  const t = useTranslations('NoteContactLinks')
  const canRemove = useCanRemoveUnavailableNoteContactLink(linkKey)
  const removeUnavailable = useNoteContactLinkStore((state) => state.removeUnavailable)
  const label = t(item === 'notes' ? 'unavailableNote' : 'unavailableContact')
  return (
    <li className={ROW_CLASS}>
      <span className="min-w-0 px-2.5 py-2 text-[rgb(var(--muted))]">{label}</span>
      {canRemove && !mutationBlocked && <RemoveLink label={t('removeNamed', { name: label })} remove={() => removeUnavailable(linkKey)} />}
    </li>
  )
}
