'use client'

import type { ReactNode } from 'react'
import type { CollectionAccessLevel } from '@silentsuite/core'
import { SheetDialog } from './sharing-dialogs'
import {
  ACCESS_LEVEL_LABELS,
  ACCESS_LEVEL_OPTIONS,
  COLLECTION_LABELS,
  MANAGED_BIRTHDAYS_MESSAGE,
  accessLevelLabel,
  accessLevelValue,
  outgoingInvitationTitle,
  type CollectionCard,
  type Member,
} from './sharing-model'

const smallButton = 'max-md:min-h-[44px] rounded-lg border border-[rgb(var(--border))] px-3 py-1.5 text-xs font-medium text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] disabled:opacity-50'
const selectClass = 'max-md:min-h-[44px] rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--background))] px-2 py-1.5 text-xs text-[rgb(var(--foreground))] disabled:opacity-50'

export function CollectionDialog({
  card,
  otherMembers,
  pendingInvites,
  accessOverrides,
  inviteUsername,
  inviteAccess,
  status,
  canClose,
  onClose,
  onInviteUsernameChange,
  onInviteAccessChange,
  onInvite,
  onChangeAccess,
  onRemove,
  onCancelInvite,
  onLeave,
  onRetry,
}: {
  card: CollectionCard
  /** Undefined while loading, null when the member list could not be read. */
  otherMembers: Member[] | null | undefined
  /** Invites you sent for this collection; null when they could not be read. */
  pendingInvites: any[] | null
  accessOverrides: Record<string, CollectionAccessLevel>
  inviteUsername: string
  inviteAccess: CollectionAccessLevel
  status: ReactNode
  canClose: boolean
  onClose: () => void
  onInviteUsernameChange: (value: string) => void
  onInviteAccessChange: (value: CollectionAccessLevel) => void
  onInvite: () => void
  onChangeAccess: (member: Member, accessLevel: CollectionAccessLevel) => void
  onRemove: (member: Member) => void
  onCancelInvite: (invitation: any) => void
  onLeave: () => void
  onRetry: () => void
}) {
  const title = `${card.name} · ${COLLECTION_LABELS[card.type]}`

  const pendingRows = (pendingInvites ?? []).map((invitation, index) => {
    const name = outgoingInvitationTitle(invitation)
    return (
      <li key={invitation?.uid || `invite-${index}`} className="flex items-center justify-between gap-3 px-3 py-2">
        <span className="min-w-0 truncate text-[rgb(var(--foreground))]">
          {name} <span className="text-xs text-[rgb(var(--muted))]">· Invited · {accessLevelLabel(invitation?.accessLevel)}</span>
        </span>
        <button type="button" aria-label={`Cancel invite for ${name}`} onClick={() => onCancelInvite(invitation)} className={smallButton}>
          Cancel
        </button>
      </li>
    )
  })

  if (card.managed) {
    return (
      <SheetDialog title={title} canClose={canClose} onClose={onClose}>
        {status}
        <p className="text-sm text-[rgb(var(--muted))]">{MANAGED_BIRTHDAYS_MESSAGE}</p>
      </SheetDialog>
    )
  }

  if (card.accessLevel !== 1) {
    return (
      <SheetDialog title={title} canClose={canClose} onClose={onClose}>
        {status}
        <p className="text-sm text-[rgb(var(--muted))]">
          Shared with you · {accessLevelLabel(card.accessLevel)}. Only its admins can change who has access.
        </p>
        {/* Invites you sent before losing admin access stay yours to cancel. */}
        {pendingRows.length > 0 && (
          <section className="space-y-2">
            <h4 className="text-xs font-semibold text-[rgb(var(--foreground))]">Invites you sent</h4>
            <ul className="divide-y divide-[rgb(var(--border))] rounded-lg border border-[rgb(var(--border))] text-sm">{pendingRows}</ul>
          </section>
        )}
        <button type="button" onClick={onLeave} className={smallButton}>Leave</button>
      </SheetDialog>
    )
  }

  return (
    <SheetDialog title={title} canClose={canClose} onClose={onClose}>
      {status}
      <section className="space-y-2">
        <h4 className="text-xs font-semibold text-[rgb(var(--foreground))]">People with access</h4>
        <ul className="divide-y divide-[rgb(var(--border))] rounded-lg border border-[rgb(var(--border))] text-sm">
          <li className="flex items-center justify-between gap-3 px-3 py-2">
            <span className="font-medium text-[rgb(var(--foreground))]">You</span>
            <span className="text-xs text-[rgb(var(--muted))]">Admin</span>
          </li>
          {otherMembers === undefined && (
            <li className="px-3 py-2 text-xs text-[rgb(var(--muted))]" aria-busy="true">Loading…</li>
          )}
          {(otherMembers === null || pendingInvites === null) && (
            <li className="flex items-center justify-between gap-3 px-3 py-2">
              <span className="text-xs text-[rgb(var(--muted))]">Couldn’t check who else has access.</span>
              <button type="button" onClick={onRetry} className={smallButton}>Retry</button>
            </li>
          )}
          {otherMembers?.map((member) => {
            const key = `${card.uid}:${member.username}`
            const override = accessOverrides[key]
            return (
              <li key={member.username} className="flex flex-col gap-2 px-3 py-2 sm:flex-row sm:items-center sm:justify-between">
                <span className="min-w-0 truncate font-medium text-[rgb(var(--foreground))]">{member.username}</span>
                <div className="flex items-center gap-2">
                  <select
                    aria-label={`Access for ${member.username}`}
                    value={override ?? accessLevelValue(member.accessLevel)}
                    disabled={override !== undefined}
                    onChange={(event) => onChangeAccess(member, event.target.value as CollectionAccessLevel)}
                    className={selectClass}
                  >
                    {ACCESS_LEVEL_OPTIONS.map((value) => (
                      <option key={value} value={value}>{ACCESS_LEVEL_LABELS[value]}</option>
                    ))}
                  </select>
                  <button type="button" aria-label={`Remove ${member.username}`} onClick={() => onRemove(member)} className={smallButton}>
                    Remove
                  </button>
                </div>
              </li>
            )
          })}
          {pendingRows}
        </ul>
      </section>

      <section className="space-y-2">
        <h4 className="text-xs font-semibold text-[rgb(var(--foreground))]">Add someone</h4>
        <div className="flex flex-col gap-2 sm:flex-row">
          <label htmlFor={`invite-recipient-${card.uid}`} className="sr-only">Username or email</label>
          <input
            id={`invite-recipient-${card.uid}`}
            value={inviteUsername}
            // Read the value now; an updater can run after React has restored the controlled DOM value.
            onChange={(event) => onInviteUsernameChange(event.target.value)}
            placeholder="e.g. friend@example.com"
            autoComplete="off"
            className="max-md:min-h-[44px] min-w-0 flex-1 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--background))] px-3 py-2 text-sm text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))]"
          />
          <select
            aria-label="Access"
            value={inviteAccess}
            onChange={(event) => onInviteAccessChange(event.target.value as CollectionAccessLevel)}
            className={`${selectClass} py-2 text-sm`}
          >
            {ACCESS_LEVEL_OPTIONS.map((value) => (
              <option key={value} value={value}>{ACCESS_LEVEL_LABELS[value]}</option>
            ))}
          </select>
          <button
            type="button"
            onClick={onInvite}
            disabled={!inviteUsername.trim()}
            className="max-md:min-h-[44px] rounded-lg bg-[rgb(var(--primary-strong))] px-3 py-2 text-xs font-medium text-white enabled:hover:bg-[rgb(var(--primary-strong-hover))] disabled:cursor-not-allowed disabled:opacity-50"
          >
            Invite
          </button>
        </div>
        <p className="text-xs text-[rgb(var(--muted))]">You’ll compare security fingerprints before the invite is sent.</p>
      </section>
    </SheetDialog>
  )
}
