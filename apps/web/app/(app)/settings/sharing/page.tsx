'use client'

import { appPageHref, isAndroidBundle } from '@/app/lib/android-bundle'

import { useEffect, useMemo, useRef, useState } from 'react'
import { DesktopBrowserLink } from '@/app/components/desktop-browser-link'
import { ChevronDown, ChevronRight, Plus, RefreshCcw } from 'lucide-react'
import type { CollectionAccessLevel } from '@silentsuite/core'
import { ExternalSharingLink } from '@/app/lib/outbound-caldav/settings-entry'
import { isManagedBirthdayCalendar, useManagedBirthdayCalendarIds } from '@/app/lib/birthday-calendar/session'
import { useHiddenCalendarIds } from '@/app/lib/birthday-calendar/shown'
import {
  useEtebaseStore,
  type IncomingInvitationView,
  type PendingCollectionInvite,
} from '@/app/stores/use-etebase-store'
import { CollectionDialog } from './collection-dialog'
import { ShareDialog, type ShareForm } from './share-dialog'
import { FingerprintConfirmDialog } from './sharing-dialogs'
import {
  ACCESS_LEVEL_LABELS,
  COLLECTION_LABELS,
  COLLECTION_TYPES,
  GROUP_LABELS,
  MANAGED_BIRTHDAYS_MESSAGE,
  accessChangeMessage,
  accessLevelLabel,
  accessSummary,
  collectionName,
  groupCards,
  joinNames,
  outgoingInvitationTitle,
  sameName,
  shareResultMessage,
  type CollectionCard,
  type Member,
} from './sharing-model'

type MembersByCollection = Record<string, Member[]>

type PendingShareItem = {
  pending: PendingCollectionInvite
  card: CollectionCard
  collection: unknown
}

/**
 * One fingerprint confirmation covering one or more collections. Every token is single-use and
 * bound to the form values it was prepared for; any change discards all of them.
 */
type PendingShare = {
  origin: 'share' | 'collection'
  username: string
  accessLevel: CollectionAccessLevel
  items: PendingShareItem[]
}

type AddForm = { username: string; accessLevel: CollectionAccessLevel }

const EMPTY_SHARE_FORM: ShareForm = { username: '', accessLevel: 'readOnly', selected: [] }
const EMPTY_ADD_FORM: AddForm = { username: '', accessLevel: 'readOnly' }

// The sender name comes from the server; never fall back to the recipient's own username.
function invitationTitle(invitation: IncomingInvitationView): string {
  return invitation.senderName ?? 'Unknown sender'
}

function sameUidSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const set = new Set(a)
  return b.every((uid) => set.has(uid))
}

const secondaryButton = 'max-md:min-h-[44px] inline-flex items-center gap-1.5 rounded-lg border border-[rgb(var(--border))] px-3 py-1.5 text-xs font-medium text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] disabled:opacity-50'
const primaryButton = 'max-md:min-h-[44px] inline-flex items-center gap-1.5 rounded-lg bg-[rgb(var(--primary-strong))] px-3 py-1.5 text-xs font-medium text-white hover:bg-[rgb(var(--primary-strong-hover))] disabled:opacity-50'
const groupLabelClass = 'px-1 text-[11px] font-semibold uppercase tracking-wide text-[rgb(var(--muted))]'

export default function SharingSettingsPage() {
  const account = useEtebaseStore((state) => state.account)
  const accountFingerprint = useEtebaseStore((state) => state.accountFingerprint)
  const collections = useEtebaseStore((state) => state.collections)
  const listIncomingInvitations = useEtebaseStore((state) => state.listIncomingInvitations)
  const listOutgoingInvitations = useEtebaseStore((state) => state.listOutgoingInvitations)
  const acceptInvitation = useEtebaseStore((state) => state.acceptInvitation)
  const rejectInvitation = useEtebaseStore((state) => state.rejectInvitation)
  const cancelOutgoingInvitation = useEtebaseStore((state) => state.cancelOutgoingInvitation)
  const prepareCollectionInvite = useEtebaseStore((state) => state.prepareCollectionInvite)
  const confirmCollectionInvite = useEtebaseStore((state) => state.confirmCollectionInvite)
  const discardCollectionInvite = useEtebaseStore((state) => state.discardCollectionInvite)
  const listCollectionMembers = useEtebaseStore((state) => state.listCollectionMembers)
  const removeCollectionMember = useEtebaseStore((state) => state.removeCollectionMember)
  const modifyCollectionMemberAccess = useEtebaseStore((state) => state.modifyCollectionMemberAccess)
  const leaveCollection = useEtebaseStore((state) => state.leaveCollection)

  const [incomingInvitations, setIncomingInvitations] = useState<IncomingInvitationView[]>([])
  const [outgoingInvitations, setOutgoingInvitations] = useState<any[]>([])
  const [members, setMembers] = useState<MembersByCollection>({})
  const [loadingInvites, setLoadingInvites] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [pendingShare, setPendingShare] = useState<PendingShare | null>(null)
  const [pendingAccept, setPendingAccept] = useState<IncomingInvitationView | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [openCollectionUid, setOpenCollectionUid] = useState<string | null>(null)
  const [addForm, setAddForm] = useState<AddForm>(EMPTY_ADD_FORM)
  const [shareOpen, setShareOpen] = useState(false)
  const [shareForm, setShareForm] = useState<ShareForm>(EMPTY_SHARE_FORM)
  const [notSharedOpen, setNotSharedOpen] = useState(false)
  const [accessOverrides, setAccessOverrides] = useState<Record<string, CollectionAccessLevel>>({})
  // Bumped on account/server change and unmount so stale async results never publish.
  const requestGeneration = useRef(0)
  const pendingShareRef = useRef<PendingShare | null>(null)
  const prepareInFlight = useRef(false)
  const submitInFlight = useRef(false)
  const accountUser = (account as any)?.user
  const currentUsername: string | null = accountUser?.username ?? (account as any)?.username ?? null
  const currentEmail: string | null = accountUser?.email ?? null
  const managedCalendarIds = useManagedBirthdayCalendarIds()
  const hiddenCalendarIds = useHiddenCalendarIds()
  // Live identity at the moment of the action, so a stale card or open dialog cannot share it.
  const isManagedCard = (card: CollectionCard) => card.type === 'calendar' && isManagedBirthdayCalendar(card.uid)
  const isSelf = (name: string | null | undefined) => sameName(name, currentUsername) || sameName(name, currentEmail)

  const collectionCards = useMemo<CollectionCard[]>(() => {
    const cards: CollectionCard[] = []
    for (const type of COLLECTION_TYPES) {
      collections[type].forEach((collection, index) => {
        // Hidden (retired) and managed Birthdays calendars never appear on this page.
        if (type === 'calendar' && (hiddenCalendarIds.includes(collection.uid) || managedCalendarIds.includes(collection.uid))) return
        cards.push({
          type,
          uid: collection.uid,
          name: collectionName(collection, index === 0 ? COLLECTION_LABELS[type] : `${COLLECTION_LABELS[type]} ${index + 1}`),
          accessLevel: collection.accessLevel,
        })
      })
    }
    return cards
  }, [collections, hiddenCalendarIds, managedCalendarIds])

  const adminCards = useMemo(() => collectionCards.filter((card) => card.accessLevel === 1), [collectionCards])
  const adminCardsKey = adminCards.map((card) => `${card.type}:${card.uid}`).join('|')

  const pendingByCollection = useMemo(() => {
    const map = new Map<string, any[]>()
    for (const invitation of outgoingInvitations) {
      // SignedInvitation.collection is the collection uid.
      const uid = typeof invitation?.collection === 'string' ? invitation.collection : null
      if (!uid) continue
      map.set(uid, [...(map.get(uid) ?? []), invitation])
    }
    return map
  }, [outgoingInvitations])

  /**
   * Members other than you: undefined while loading, null when unknown. A successful member list
   * of a collection you administer always includes you, and the store answers a failed load with
   * an empty list, so an empty list means the load failed, never "only you".
   */
  const otherMembers = (uid: string): Member[] | null | undefined => {
    const list = members[uid]
    if (!list) return undefined
    if (list.length === 0) return null
    return list.filter((member) => !isSelf(member.username))
  }

  const rows = collectionCards.map((card) => ({
    card,
    access: accessSummary(card, otherMembers(card.uid), (pendingByCollection.get(card.uid) ?? []).map(outgoingInvitationTitle)),
  }))
  const sharedRows = rows.filter((row) => row.access.state === 'shared')
  const notSharedRows = rows.filter((row) => row.access.state === 'unshared')
  const loadingAccess = rows.some((row) => row.access.state === 'loading')

  const shareRecipient = shareForm.username.trim()
  const alreadyShared = useMemo(() => {
    const uids = new Set<string>()
    // You are a member of everything you administer; Continue then explains that you can't share with yourself.
    if (!shareRecipient || isSelf(shareRecipient)) return uids
    for (const card of adminCards) {
      // A failed member load is an empty list, so it never marks a collection as already shared.
      const hasMember = members[card.uid]?.some((member) => sameName(member.username, shareRecipient))
      const hasInvite = pendingByCollection.get(card.uid)?.some((invitation) => sameName(outgoingInvitationTitle(invitation), shareRecipient))
      if (hasMember || hasInvite) uids.add(card.uid)
    }
    return uids
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adminCards, members, pendingByCollection, shareRecipient, currentUsername, currentEmail])
  const shareTargets = adminCards.filter((card) => shareForm.selected.includes(card.uid) && !alreadyShared.has(card.uid))
  const shareTargetKey = shareTargets.map((card) => card.uid).join('|')

  const openCard = openCollectionUid ? collectionCards.find((card) => card.uid === openCollectionUid) ?? null : null

  function dismissPendingShare() {
    const current = pendingShareRef.current
    if (current) current.items.forEach((item) => discardCollectionInvite(item.pending))
    pendingShareRef.current = null
    setPendingShare(null)
  }

  async function refreshInvitations() {
    const generation = requestGeneration.current
    setLoadingInvites(true)
    try {
      const [incoming, outgoing] = await Promise.all([
        listIncomingInvitations(),
        listOutgoingInvitations(),
      ])
      if (generation !== requestGeneration.current) return
      setIncomingInvitations(incoming)
      setOutgoingInvitations(outgoing)
    } finally {
      setLoadingInvites(false)
    }
  }

  async function loadMembers(cards: CollectionCard[]) {
    const generation = requestGeneration.current
    const loaded = await Promise.all(cards.map(async (card) => [card.uid, await listCollectionMembers(card.type, card.uid)] as const))
    if (generation !== requestGeneration.current) return
    setMembers((current) => {
      const next = { ...current }
      for (const [uid, list] of loaded) next[uid] = list
      return next
    })
  }

  async function refreshAll() {
    await Promise.all([refreshInvitations(), loadMembers(adminCards)])
  }

  useEffect(() => {
    requestGeneration.current += 1
    dismissPendingShare()
    setPendingAccept(null)
    setIncomingInvitations([])
    setOutgoingInvitations([])
    setMembers({})
    setAccessOverrides({})
    setMessage(null)
    setOpenCollectionUid(null)
    setShareOpen(false)
    setShareForm(EMPTY_SHARE_FORM)
    setAddForm(EMPTY_ADD_FORM)
    if (!account) return
    void refreshInvitations()
    // Store functions are stable enough for this client-only settings panel.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account, accountFingerprint])

  // Who has access is loaded for every collection you administer, whenever that set changes.
  useEffect(() => {
    if (!account || adminCards.length === 0) return
    void loadMembers(adminCards)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account, accountFingerprint, adminCardsKey])

  useEffect(() => {
    const generationRef = requestGeneration
    const pendingRef = pendingShareRef
    return () => {
      generationRef.current += 1
      pendingRef.current?.items.forEach((item) => discardCollectionInvite(item.pending))
      pendingRef.current = null
    }
  }, [discardCollectionInvite])

  // Pending invites are only valid for the exact collection objects and form values they were fetched for.
  useEffect(() => {
    if (!pendingShare) return
    const form = pendingShare.origin === 'share'
      ? { open: shareOpen, username: shareForm.username, accessLevel: shareForm.accessLevel, uids: shareTargets.map((card) => card.uid) }
      : { open: openCard !== null, username: addForm.username, accessLevel: addForm.accessLevel, uids: openCard ? [openCard.uid] : [] }
    const collectionsCurrent = pendingShare.items.every(({ pending, collection }) =>
      collections[pending.type]?.find((candidate) => candidate.uid === pending.collectionUid) === collection)
    const stillCurrent = form.open
      && collectionsCurrent
      && form.username.trim() === pendingShare.username
      && form.accessLevel === pendingShare.accessLevel
      && sameUidSet(form.uids, pendingShare.items.map((item) => item.pending.collectionUid))
    if (!stillCurrent) dismissPendingShare()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collections, shareOpen, shareForm, shareTargetKey, openCard, addForm, pendingShare])

  // A collection that disappears (left, deleted, or now a managed Birthdays calendar) closes its dialog.
  useEffect(() => {
    if (openCollectionUid && !openCard) setOpenCollectionUid(null)
  }, [openCollectionUid, openCard])

  /**
   * Prepares one invite per collection, all-or-nothing: any failure, a managed Birthdays calendar,
   * or recipient keys that differ between collections discards every token and sends nothing.
   */
  async function startShare(origin: PendingShare['origin'], targets: CollectionCard[], rawUsername: string, accessLevel: CollectionAccessLevel) {
    if (prepareInFlight.current || pendingShareRef.current || targets.length === 0) return
    const username = rawUsername.trim()
    if (!username) {
      setMessage('Enter the account username or email to invite.')
      return
    }
    if (isSelf(username)) {
      setMessage('You can’t share with your own account.')
      return
    }
    if (targets.some(isManagedCard)) {
      setMessage(MANAGED_BIRTHDAYS_MESSAGE)
      return
    }
    const generation = requestGeneration.current
    const prepared: PendingShareItem[] = []
    const discardPrepared = () => prepared.forEach((item) => discardCollectionInvite(item.pending))
    setMessage(null)
    prepareInFlight.current = true
    try {
      for (const card of targets) {
        const pending = await prepareCollectionInvite(card.type, card.uid, username, accessLevel)
        if (generation !== requestGeneration.current) {
          if (pending) discardCollectionInvite(pending)
          discardPrepared()
          return
        }
        if (!pending) {
          discardPrepared()
          setMessage(`Nothing was sent. Could not get the security key for ${username} to share ${card.name}.`)
          return
        }
        const collection = useEtebaseStore.getState().collections[card.type]?.find((candidate) => candidate.uid === card.uid)
        prepared.push({ pending, card, collection })
      }
      if (targets.some(isManagedCard)) {
        discardPrepared()
        setMessage(MANAGED_BIRTHDAYS_MESSAGE)
        return
      }
      const fingerprint = prepared[0].pending.fingerprint
      if (prepared.some((item) => item.pending.fingerprint !== fingerprint)) {
        discardPrepared()
        setMessage(`The security key for ${username} changed while preparing. Nothing was sent. Try again.`)
        return
      }
      const next: PendingShare = { origin, username, accessLevel, items: prepared }
      pendingShareRef.current = next
      setPendingShare(next)
    } catch (error) {
      discardPrepared()
      throw error
    } finally {
      prepareInFlight.current = false
    }
  }

  async function handleConfirmShare() {
    const current = pendingShareRef.current
    if (!current || submitInFlight.current) return
    submitInFlight.current = true
    setSubmitting(true)
    const generation = requestGeneration.current
    const sent: string[] = []
    const failed: string[] = []
    const managed: string[] = []
    try {
      for (const item of current.items) {
        // On an account change every token was already discarded; nothing more is sent or reported.
        if (generation !== requestGeneration.current) return
        // A calendar may have become a managed Birthdays calendar while the dialog was open.
        if (isManagedCard(item.card)) {
          discardCollectionInvite(item.pending)
          managed.push(item.card.name)
          continue
        }
        if (await confirmCollectionInvite(item.pending)) sent.push(item.card.name)
        else failed.push(item.card.name)
      }
      if (generation !== requestGeneration.current) return
      if (pendingShareRef.current === current) {
        pendingShareRef.current = null
        setPendingShare(null)
      }
      setMessage(shareResultMessage(current.username, sent, failed, managed))
      if (current.origin === 'share') {
        if (failed.length === 0 && managed.length === 0) {
          setShareOpen(false)
          setShareForm(EMPTY_SHARE_FORM)
        }
      } else if (sent.length > 0) {
        setAddForm((form) => ({ ...form, username: '' }))
      }
      if (sent.length > 0) await refreshAll()
    } finally {
      submitInFlight.current = false
      setSubmitting(false)
    }
  }

  async function handleReject(invitation: IncomingInvitationView) {
    const generation = requestGeneration.current
    setMessage(null)
    const ok = await rejectInvitation(invitation)
    if (generation !== requestGeneration.current) return
    if (ok) {
      setMessage(`Declined the invitation from ${invitationTitle(invitation)}.`)
      await refreshInvitations()
    }
  }

  async function handleCancelOutgoing(card: CollectionCard, invitation: any) {
    const generation = requestGeneration.current
    setMessage(null)
    const ok = await cancelOutgoingInvitation(invitation)
    if (generation !== requestGeneration.current) return
    if (ok) {
      setMessage(`Cancelled the invite for ${outgoingInvitationTitle(invitation)} to ${card.name}.`)
      await refreshInvitations()
    }
  }

  function handleAccept(invitation: IncomingInvitationView) {
    if (!invitation.senderFingerprint) return
    setMessage(null)
    setPendingAccept(invitation)
  }

  async function handleConfirmAccept() {
    const invitation = pendingAccept
    if (!invitation?.senderFingerprint || submitInFlight.current) return
    submitInFlight.current = true
    setSubmitting(true)
    const generation = requestGeneration.current
    try {
      const ok = await acceptInvitation(invitation, invitation.senderFingerprint)
      if (generation !== requestGeneration.current) return
      setPendingAccept(null)
      if (!ok) {
        setMessage('The invitation was not accepted. Refresh and compare the fingerprint again before retrying.')
        return
      }
      setMessage('Invitation accepted. Shared collections are refreshing now.')
      await refreshInvitations()
    } finally {
      submitInFlight.current = false
      setSubmitting(false)
    }
  }

  async function handleRemoveMember(card: CollectionCard, member: Member) {
    const ok = window.confirm(`Remove ${member.username} from ${card.name}? Removing someone does not revoke a key they already received.`)
    if (!ok) return
    const generation = requestGeneration.current
    const removed = await removeCollectionMember(card.type, card.uid, member.username)
    if (generation !== requestGeneration.current) return
    if (removed) {
      setMessage(`Removed ${member.username} from ${card.name}.`)
      await loadMembers([card])
    }
  }

  async function handleChangeMemberAccess(card: CollectionCard, member: Member, accessLevel: CollectionAccessLevel) {
    const key = `${card.uid}:${member.username}`
    if (accessLevel === 'admin') {
      const ok = window.confirm(`Make ${member.username} an admin of ${card.name}? Admins can invite and remove people, including you.`)
      if (!ok) return
    }
    const generation = requestGeneration.current
    setMessage(null)
    setAccessOverrides((current) => ({ ...current, [key]: accessLevel }))
    try {
      const changed = await modifyCollectionMemberAccess(card.type, card.uid, member.username, accessLevel)
      if (generation !== requestGeneration.current) return
      if (changed) {
        setMessage(accessChangeMessage(member.username, card.name, accessLevel))
        await loadMembers([card])
      }
    } finally {
      if (generation === requestGeneration.current) {
        setAccessOverrides((current) => {
          const next = { ...current }
          delete next[key]
          return next
        })
      }
    }
  }

  async function handleLeave(card: CollectionCard) {
    const ok = window.confirm(`Leave shared ${card.name}? This removes it from this account.`)
    if (!ok) return
    const generation = requestGeneration.current
    const left = await leaveCollection(card.type, card.uid)
    if (generation !== requestGeneration.current) return
    if (left) {
      setOpenCollectionUid(null)
      setMessage(`Left ${card.name}.`)
    }
  }

  function openCollection(card: CollectionCard) {
    setMessage(null)
    setAddForm(EMPTY_ADD_FORM)
    setOpenCollectionUid(card.uid)
  }

  function closeCollection() {
    if (pendingShareRef.current?.origin === 'collection') dismissPendingShare()
    setOpenCollectionUid(null)
  }

  function openShare() {
    setMessage(null)
    setShareForm(EMPTY_SHARE_FORM)
    setShareOpen(true)
  }

  function closeShare() {
    if (pendingShareRef.current?.origin === 'share') dismissPendingShare()
    setShareOpen(false)
    setShareForm(EMPTY_SHARE_FORM)
  }

  if (!account) {
    return (
      <div className="space-y-3">
        <h2 className="text-base font-semibold text-[rgb(var(--foreground))]">Sharing</h2>
        <p className="text-sm text-[rgb(var(--muted))]">
          Sign in before managing shared calendars, task lists, address books, or notebooks.
        </p>
      </div>
    )
  }

  const status = message ? (
    <div role="status" className="rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-3 text-sm text-[rgb(var(--foreground))]">
      {message}
    </div>
  ) : null
  const sheetOpen = shareOpen || openCard !== null

  const shareButton = (
    <button type="button" onClick={openShare} className={primaryButton}>
      <Plus className="h-3.5 w-3.5" aria-hidden="true" />
      Share
    </button>
  )

  const renderGroups = (list: typeof rows) => groupCards(list).map((group) => (
    <div key={group.type} className="space-y-1">
      <p className={groupLabelClass}>{GROUP_LABELS[group.type]}</p>
      <ul className="divide-y divide-[rgb(var(--border))] rounded-lg border border-[rgb(var(--border))]">
        {group.rows.map(({ card, access }) => (
          <li key={card.uid}>
            <button
              type="button"
              onClick={() => openCollection(card)}
              className="max-md:min-h-[44px] flex w-full items-center gap-3 px-3 py-2.5 text-left hover:bg-[rgb(var(--surface))]"
            >
              <span className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-baseline sm:gap-2">
                <span className="truncate text-sm font-medium text-[rgb(var(--foreground))]">{card.name}</span>
                {access.state !== 'loading' && (
                  <span className="truncate text-xs text-[rgb(var(--muted))]">{access.summary}</span>
                )}
              </span>
              <ChevronRight className="h-4 w-4 flex-shrink-0 text-[rgb(var(--muted))]" aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
    </div>
  ))

  const nothingShared = sharedRows.length === 0

  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <h2 className="text-base font-semibold text-[rgb(var(--foreground))]">Sharing</h2>
        <p className="text-sm text-[rgb(var(--muted))]">
          Share calendars, address books, task lists and notebooks with other SilentSuite accounts. Everything stays
          end-to-end encrypted.
        </p>
        <p className="text-xs text-[rgb(var(--muted))]">
          Your own fingerprint is under{' '}
          <DesktopBrowserLink href={appPageHref('/settings/security')} className="underline text-[rgb(var(--primary-text))]">Settings → Security</DesktopBrowserLink>.
        </p>
      </div>

      {!sheetOpen && status}

      {incomingInvitations.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-sm font-semibold text-[rgb(var(--foreground))]">
            {incomingInvitations.length === 1 ? 'Invitation for you' : `Invitations for you (${incomingInvitations.length})`}
          </h3>
          <ul className="divide-y divide-[rgb(var(--border))] rounded-lg border border-[rgb(var(--border))]">
            {incomingInvitations.map((invitation, index) => (
              <li key={invitation.uid || `invalid-${index}`} className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <p className="truncate text-sm text-[rgb(var(--foreground))]">
                    {invitationTitle(invitation)} · {accessLevelLabel(invitation.accessLevel)}
                  </p>
                  {!invitation.senderFingerprint && <p className="text-xs text-red-400">Sender key unavailable</p>}
                </div>
                <div className="flex gap-2">
                  <button type="button" onClick={() => handleReject(invitation)} className={secondaryButton}>
                    Decline
                  </button>
                  <button
                    type="button"
                    onClick={() => handleAccept(invitation)}
                    disabled={!invitation.senderFingerprint}
                    className={primaryButton}
                  >
                    Review
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-sm font-semibold text-[rgb(var(--foreground))]">Shared</h3>
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => void refreshAll()} disabled={loadingInvites} className={secondaryButton}>
              <RefreshCcw className="h-3.5 w-3.5" aria-hidden="true" />
              Refresh
            </button>
            {!nothingShared && shareButton}
          </div>
        </div>
        {renderGroups(sharedRows)}
        {loadingAccess && (
          <p className="text-xs text-[rgb(var(--muted))]" aria-busy="true">Checking who has access…</p>
        )}
        {nothingShared && !loadingAccess && (
          <div className="flex flex-col items-start gap-3 rounded-lg border border-dashed border-[rgb(var(--border))] p-4">
            <p className="text-sm text-[rgb(var(--muted))]">Nothing shared yet.</p>
            {shareButton}
          </div>
        )}
      </section>

      {notSharedRows.length > 0 && (
        <section className="space-y-3">
          <button
            type="button"
            aria-expanded={notSharedOpen}
            onClick={() => setNotSharedOpen((open) => !open)}
            className="max-md:min-h-[44px] inline-flex items-center gap-1.5 text-sm font-semibold text-[rgb(var(--foreground))]"
          >
            {notSharedOpen
              ? <ChevronDown className="h-4 w-4" aria-hidden="true" />
              : <ChevronRight className="h-4 w-4" aria-hidden="true" />}
            Not shared ({notSharedRows.length})
          </button>
          {notSharedOpen && renderGroups(notSharedRows)}
        </section>
      )}

      {!isAndroidBundle && <ExternalSharingLink />}

      {shareOpen && (
        <ShareDialog
          cards={adminCards}
          alreadyShared={alreadyShared}
          form={shareForm}
          status={status}
          canClose={!submitting}
          canContinue={shareRecipient.length > 0 && shareTargets.length > 0}
          onChange={setShareForm}
          onContinue={() => void startShare('share', shareTargets, shareForm.username, shareForm.accessLevel)}
          onClose={closeShare}
        />
      )}

      {openCard && (
        <CollectionDialog
          card={openCard}
          otherMembers={otherMembers(openCard.uid)}
          onRetryMembers={() => void loadMembers([openCard])}
          pendingInvites={pendingByCollection.get(openCard.uid) ?? []}
          accessOverrides={accessOverrides}
          inviteUsername={addForm.username}
          inviteAccess={addForm.accessLevel}
          status={status}
          canClose={!submitting}
          onClose={closeCollection}
          onInviteUsernameChange={(username) => setAddForm((form) => ({ ...form, username }))}
          onInviteAccessChange={(accessLevel) => setAddForm((form) => ({ ...form, accessLevel }))}
          onInvite={() => void startShare('collection', [openCard], addForm.username, addForm.accessLevel)}
          onChangeAccess={(member, accessLevel) => void handleChangeMemberAccess(openCard, member, accessLevel)}
          onRemove={(member) => void handleRemoveMember(openCard, member)}
          onCancelInvite={(invitation) => void handleCancelOutgoing(openCard, invitation)}
          onLeave={() => void handleLeave(openCard)}
        />
      )}

      {pendingShare && (
        <FingerprintConfirmDialog
          title="Verify security fingerprint"
          fingerprint={pendingShare.items[0].pending.fingerprint}
          confirmLabel={pendingShare.items.length === 1 ? 'Fingerprint matches, send invitation' : 'Fingerprint matches, send invitations'}
          submitting={submitting}
          onConfirm={handleConfirmShare}
          onCancel={dismissPendingShare}
        >
          <p>
            Sharing {pendingShare.items.length === 1 ? pendingShare.items[0].card.name : `${pendingShare.items.length} collections`} with{' '}
            {pendingShare.username} as {ACCESS_LEVEL_LABELS[pendingShare.accessLevel]}.
          </p>
          {pendingShare.items.length > 1 && (
            <p className="text-[rgb(var(--foreground))]">{joinNames(pendingShare.items.map((item) => item.card.name))}</p>
          )}
          <p>
            Ask {pendingShare.username} to open Settings → Security → Account fingerprint and read it to you over a
            channel other than SilentSuite, such as in person or on a call. Continue only if every character matches.
          </p>
          <p>
            The username is supplied by the server and is not verified. Confirming without comparing gives no assurance
            that the right person receives access.
          </p>
        </FingerprintConfirmDialog>
      )}

      {pendingAccept?.senderFingerprint && (
        <FingerprintConfirmDialog
          title="Verify sender fingerprint"
          fingerprint={pendingAccept.senderFingerprint}
          confirmLabel="Fingerprint matches, accept"
          submitting={submitting}
          onConfirm={handleConfirmAccept}
          onCancel={() => setPendingAccept(null)}
        >
          <p>
            From {invitationTitle(pendingAccept)} · {accessLevelLabel(pendingAccept.accessLevel)} access.
          </p>
          <p>
            The sender name is supplied by the server and is not verified. Ask the sender to open Settings → Security →
            Account fingerprint and read it to you over a channel other than SilentSuite, such as in person or on a call.
            Accept only if every character matches.
          </p>
        </FingerprintConfirmDialog>
      )}
    </div>
  )
}
