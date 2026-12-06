'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { birthdayEventUid, isGeneratedBirthdayUid } from '@silentsuite/core'
import { requestLinkedItem } from '@/app/hooks/use-linked-item-selection'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { useContactListStore } from '@/app/stores/use-contact-list-store'
import { useContactStore } from '@/app/stores/use-contact-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'

const LINK_CLASS = 'inline-block text-sm font-medium text-[rgb(var(--primary-text))] underline focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--primary-text))]'

type Match = { id: string; fingerprint: string; epoch: number }

/**
 * Link from a generated birthday to its contact. "Open contact" only for an exact match:
 * the generator's event UID of a contact in a visible address book of this account. The
 * contact opens in the app; its id never goes into the URL. Otherwise a plain Contacts link.
 */
export function BirthdayContactLink({ eventUid }: { eventUid: string }) {
  const t = useTranslations('CalendarEditor')
  const router = useRouter()
  const fingerprint = useEtebaseStore((state) => state.accountFingerprint)
  const contacts = useContactStore((state) => state.contacts)
  const lists = useContactListStore((state) => state.lists)
  const [match, setMatch] = useState<Match | null>(null)

  useEffect(() => {
    setMatch(null)
    if (!fingerprint || !isGeneratedBirthdayUid(eventUid)) return
    let cancelled = false
    const epoch = getAccountEpoch()
    const current = () => !cancelled && isCurrentAccountEpoch(epoch) && useEtebaseStore.getState().accountFingerprint === fingerprint
    // The same eligibility as the Contacts page that receives the link: visible address books only.
    const visible = new Set(lists.filter((list) => list.visible).map((list) => list.id))
    const candidates = contacts.filter((contact) => contact.listId && visible.has(contact.listId))
    void (async () => {
      for (const contact of candidates) {
        let uid: string
        try {
          uid = await birthdayEventUid(contact.listId!, contact.id)
        } catch {
          return
        }
        if (!current()) return
        if (uid === eventUid) {
          setMatch({ id: contact.id, fingerprint, epoch })
          return
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [eventUid, fingerprint, contacts, lists])

  const usable = match && match.fingerprint === fingerprint && isCurrentAccountEpoch(match.epoch)
  if (!usable) return <Link href="/contacts" className={LINK_CLASS}>{t('openContacts')}</Link>
  return (
    <button
      type="button"
      className={LINK_CLASS}
      onClick={() => {
        if (!requestLinkedItem('contacts', match.id, match.fingerprint)) return
        router.push('/contacts')
      }}
    >
      {t('openContact')}
    </button>
  )
}
