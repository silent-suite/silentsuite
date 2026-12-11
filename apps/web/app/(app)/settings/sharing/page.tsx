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
  distinctLabels,
  groupCards,
  joinNames,
  outgoingInvitationTitle,
  sameName,
  shareResultMessage,
  type CollectionCard,
  type Member,
} from './sharing-model'

type MembersByCollection = Record<string, Member[]>

/**
 * One press of Continue or Invite, from the first key lookup until its invites are sent or dropped.
 * Closing or editing the form, an account change or unmount ends it: its tokens are discarded at
 * once, and any lookup that finishes later is discarded without showing anything.
 */
type ShareAttempt = {
  origin: 'share' | 'collection'
  tokens: PendingCollectionInvite[]
  live: boolean
}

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
  attempt: ShareAttempt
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
  // Undefined until this account's first read finishes, null when the last read failed.
  const [outgoingInvitations, setOutgoingInvitations] = useState<any[] | null | undefined>(undefined)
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
  const attemptRef = useRef<ShareAttempt | null>(null)
  const submitInFlight = useRef(false)
  // Only the latest read may publish: per collection for members, and for the invitation lists.
  const memberReadSeq = useRef(new Map<string, number>())
  const inviteReadSeq = useRef(0)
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
        // A hidden (retired) Birthdays calendar never appears; the managed one is listed but never shareable.
        if (type === 'calendar' && hiddenCalendarIds.includes(collection.uid)) return
        cards.push({
          type,
          uid: collection.uid,
          name: collectionName(collection, index === 0 ? COLLECTION_LABELS[type] : `${COLLECTION_LABELS[type]} ${index + 1}`),
          accessLevel: collection.accessLevel,
          managed: type === 'calendar' && managedCalendarIds.includes(collection.uid),
        })
      })
    }
    return cards
  }, [collections, hiddenCalendarIds, managedCalendarIds])

  const adminCards = useMemo(() => collectionCards.filter((card) => card.accessLevel === 1 && !card.managed), [collectionCards])
  const adminCardsKey = adminCards.map((card) => `${card.type}:${card.uid}`).join('|')

  const pendingByCollection = useMemo(() => {
    const map = new Map<string, any[]>()
    for (const invitation of outgoingInvitations ?? []) {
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

  /** Invites you sent for a collection: undefined while loading, null when the read failed. */
  const pendingInvitesFor = (uid: string): any[] | null | undefined =>
    outgoingInvitations ? pendingByCollection.get(uid) ?? [] : outgoingInvitations

  const rows = collectionCards.map((card) => {
    const pending = pendingInvitesFor(card.uid)
    return { card, access: accessSummary(card, otherMembers(card.uid), pending ? pending.map(outgoingInvitationTitle) : pending) }
  })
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

  /** Ends the current share attempt, preparing or awaiting confirmation, and discards all its tokens. */
  function dismissPendingShare() {
    const attempt = attemptRef.current
    attemptRef.current = null
    if (attempt) {
      attempt.live = false
      attempt.tokens.forEach((token) => discardCollectionInvite(token))
    }
    pendingShareRef.current = null
    setPendingShare(null)
  }

  async function refreshInvitations() {
    const generation = requestGeneration.current
    const seq = ++inviteReadSeq.current
    const isLatest = () => generation === requestGeneration.current && seq === inviteReadSeq.current
    setLoadingInvites(true)
    try {
      const [incoming, outgoing] = await Promise.all([
        listIncomingInvitations(),
        listOutgoingInvitations(),
      ])
      if (!isLatest()) return
      setIncomingInvitations(incoming)
      setOutgoingInvitations(outgoing)
    } finally {
      if (isLatest()) setLoadingInvites(false)
    }
  }

  async function loadMembers(cards: CollectionCard[]) {
    const generation = requestGeneration.current
    await Promise.all(cards.map(async (card) => {
      const seq = (memberReadSeq.current.get(card.uid) ?? 0) + 1
      memberReadSeq.current.set(card.uid, seq)
      const list = await listCollectionMembers(card.type, card.uid)
      // An older read finishing late must not overwrite a newer one for the same collection.
      if (generation !== requestGeneration.current || memberReadSeq.current.get(card.uid) !== seq) return
      setMembers((current) => ({ ...current, [card.uid]: list }))
    }))
  }

  async function refreshAll() {
    await Promise.all([refreshInvitations(), loadMembers(adminCards)])
  }

  useEffect(() => {
    requestGeneration.current += 1
    dismissPendingShare()
    // Busy flags belong to the previous account's operations; they no longer block this one.
    submitInFlight.current = false
    setSubmitting(false)
    setLoadingInvites(false)
    setPendingAccept(null)
    setIncomingInvitations([])
    setOutgoingInvitations(undefined)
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
    const currentAttempt = attemptRef
    return () => {
      generationRef.current += 1
      const attempt = currentAttempt.current
      currentAttempt.current = null
      if (attempt) {
        attempt.live = false
        attempt.tokens.forEach((token) => discardCollectionInvite(token))
      }
      pendingRef.current = null
    }
  }, [discardCollectionInvite])

  // Pending invites are only valid for the exact collection objects and form values they were fetched for.
  useEffect(() => {
    if (!pendingShare) return
    const form = pendingShare.origin === 'share'
      ? { open: shareOpen, username: shareForm.username, accessLevel: shareForm.accessLevel, uids: shareTargets.map((card) => card.uid) }
      : { open: openCard !== null && !openCard.managed, username: addForm.username, accessLevel: addForm.accessLevel, uids: openCard ? [openCard.uid] : [] }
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

  // A collection that disappears (left or deleted) closes its dialog and ends any invite started there.
  useEffect(() => {
    if (!openCollectionUid || openCard) return
    if (attemptRef.current?.origin === 'collection') dismissPendingShare()
    setOpenCollectionUid(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openCollectionUid, openCard])

  /**
   * Prepares one invite per collection, all-or-nothing: any failure, a managed Birthdays calendar,
   * or recipient keys that differ between collections discards every token and sends nothing.
   */
  async function startShare(origin: PendingShare['origin'], targets: CollectionCard[], rawUsername: string, accessLevel: CollectionAccessLevel) {
    if (attemptRef.current || targets.length === 0) return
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
    const attempt: ShareAttempt = { origin, tokens: [], live: true }
    const isLive = () => attempt.live && attemptRef.current === attempt && generation === requestGeneration.current
    const items: PendingShareItem[] = []
    attemptRef.current = attempt
    setMessage(null)
    try {
      for (const card of targets) {
        // Silent: a failure is reported below only while this attempt is still live.
        const pending = await prepareCollectionInvite(card.type, card.uid, username, accessLevel, { silent: true })
        if (!isLive()) {
          // Cancelled, edited, or a different account: this lookup must never surface.
          if (pending) discardCollectionInvite(pending)
          return
        }
        if (!pending) {
          dismissPendingShare()
          setMessage(`Nothing was sent. Could not get the security key for ${username} to share ${card.name}. Check the username and try again.`)
          return
        }
        attempt.tokens.push(pending)
        const collection = useEtebaseStore.getState().collections[card.type]?.find((candidate) => candidate.uid === card.uid)
        items.push({ pending, card, collection })
      }
      if (targets.some(isManagedCard)) {
        dismissPendingShare()
        setMessage(MANAGED_BIRTHDAYS_MESSAGE)
        return
      }
      const fingerprint = items[0].pending.fingerprint
      if (items.some((item) => item.pending.fingerprint !== fingerprint)) {
        dismissPendingShare()
        setMessage(`The security key for ${username} changed while preparing. Nothing was sent. Try again.`)
        return
      }
      const next: PendingShare = { origin, attempt, username, accessLevel, items }
      pendingShareRef.current = next
      setPendingShare(next)
    } catch (error) {
      if (attemptRef.current === attempt) dismissPendingShare()
      else attempt.tokens.forEach((token) => discardCollectionInvite(token))
      throw error
    }
  }

  async function handleConfirmShare() {
    const current = pendingShareRef.current
    if (!current || submitInFlight.current) return
    submitInFlight.current = true
    setSubmitting(true)
    const generation = requestGeneration.current
    const labels = distinctLabels(current.items.map((item) => item.card))
    const label = (card: CollectionCard) => labels.get(card.uid) ?? card.name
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
          managed.push(label(item.card))
          continue
        }
        if (await confirmCollectionInvite(item.pending)) sent.push(label(item.card))
        else failed.push(label(item.card))
      }
      if (generation !== requestGeneration.current) return
      if (attemptRef.current === current.attempt) dismissPendingShare()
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
      // A previous account's operation must not clear the busy state of the current one.
      if (generation === requestGeneration.current) {
        submitInFlight.current = false
        setSubmitting(false)
      }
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
      if (generation === requestGeneration.current) {
        submitInFlight.current = false
        setSubmitting(false)
      }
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
    dismissPendingShare()
    setMessage(null)
    setAddForm(EMPTY_ADD_FORM)
    setOpenCollectionUid(card.uid)
  }

  function closeCollection() {
    if (attemptRef.current?.origin === 'collection') dismissPendingShare()
    setOpenCollectionUid(null)
  }

  function openShare() {
    dismissPendingShare()
    setMessage(null)
    setShareForm(EMPTY_SHARE_FORM)
    setShareOpen(true)
  }

  /** Any edit to a form ends a share attempt started from it, even one still looking up keys. */
  function editShareForm(form: ShareForm) {
    if (attemptRef.current?.origin === 'share') dismissPendingShare()
    setShareForm(form)
  }

  function editAddForm(change: Partial<AddForm>) {
    if (attemptRef.current?.origin === 'collection') dismissPendingShare()
    setAddForm((form) => ({ ...form, ...change }))
  }

  function closeShare() {
    if (attemptRef.current?.origin === 'share') dismissPendingShare()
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
          onChange={editShareForm}
          onContinue={() => void startShare('share', shareTargets, shareForm.username, shareForm.accessLevel)}
          onClose={closeShare}
        />
      )}

      {openCard && (
        <CollectionDialog
          card={openCard}
          otherMembers={otherMembers(openCard.uid)}
          onRetry={() => void Promise.all([loadMembers([openCard]), refreshInvitations()])}
          pendingInvites={pendingInvitesFor(openCard.uid) ?? (outgoingInvitations === null ? null : [])}
          accessOverrides={accessOverrides}
          inviteUsername={addForm.username}
          inviteAccess={addForm.accessLevel}
          status={status}
          canClose={!submitting}
          onClose={closeCollection}
          onInviteUsernameChange={(username) => editAddForm({ username })}
          onInviteAccessChange={(accessLevel) => editAddForm({ accessLevel })}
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
            <p className="max-h-24 overflow-y-auto text-[rgb(var(--foreground))]">
              {joinNames(Array.from(distinctLabels(pendingShare.items.map((item) => item.card)).values()))}
            </p>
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
