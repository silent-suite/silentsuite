'use client'

import type { ReactNode } from 'react'
import type { CollectionAccessLevel } from '@silentsuite/core'
import { SheetDialog } from './sharing-dialogs'
import {
  ACCESS_LEVEL_LABELS,
  ACCESS_LEVEL_OPTIONS,
  GROUP_LABELS,
  groupCards,
  type CollectionCard,
} from './sharing-model'

export type ShareForm = {
  username: string
  accessLevel: CollectionAccessLevel
  selected: readonly string[]
}

const fieldClass = 'max-md:min-h-[44px] w-full rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--background))] px-3 py-2 text-sm text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))]'

export function ShareDialog({
  cards,
  alreadyShared,
  form,
  status,
  canClose,
  canContinue,
  onChange,
  onContinue,
  onClose,
}: {
  /** Every collection you are admin of, shared or not. */
  cards: CollectionCard[]
  /** Collections the typed recipient already has, as a member or with a pending invite. */
  alreadyShared: ReadonlySet<string>
  form: ShareForm
  status: ReactNode
  canClose: boolean
  canContinue: boolean
  onChange: (form: ShareForm) => void
  onContinue: () => void
  onClose: () => void
}) {
  const selected = new Set(form.selected)
  const groups = groupCards(cards.map((card) => ({ card })))

  function setSelected(uids: Iterable<string>) {
    onChange({ ...form, selected: Array.from(new Set(uids)) })
  }

  return (
    <SheetDialog
      title="Share"
      canClose={canClose}
      onClose={onClose}
      footer={(
        <>
          <button
            type="button"
            onClick={onClose}
            disabled={!canClose}
            className="max-md:min-h-[44px] rounded-lg border border-[rgb(var(--border))] px-3 py-2 text-xs font-medium text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onContinue}
            disabled={!canContinue}
            className="max-md:min-h-[44px] rounded-lg bg-[rgb(var(--primary-strong))] px-3 py-2 text-xs font-medium text-white enabled:hover:bg-[rgb(var(--primary-strong-hover))] disabled:cursor-not-allowed disabled:opacity-50"
          >
            Continue
          </button>
        </>
      )}
    >
      {status}
      <div className="space-y-1">
        <label htmlFor="share-with" className="block text-xs font-semibold text-[rgb(var(--foreground))]">Share with</label>
        <input
          id="share-with"
          value={form.username}
          onChange={(event) => onChange({ ...form, username: event.target.value })}
          placeholder="e.g. friend@example.com"
          autoComplete="off"
          className={fieldClass}
        />
      </div>

      <div className="space-y-1">
        <label htmlFor="share-access" className="block text-xs font-semibold text-[rgb(var(--foreground))]">Access</label>
        <select
          id="share-access"
          value={form.accessLevel}
          onChange={(event) => onChange({ ...form, accessLevel: event.target.value as CollectionAccessLevel })}
          className={fieldClass}
        >
          {ACCESS_LEVEL_OPTIONS.map((value) => (
            <option key={value} value={value}>{ACCESS_LEVEL_LABELS[value]}</option>
          ))}
        </select>
      </div>

      <fieldset className="space-y-3">
        <legend className="text-xs font-semibold text-[rgb(var(--foreground))]">Collections</legend>
        {groups.length === 0 && (
          <p className="text-sm text-[rgb(var(--muted))]">You don’t have any collections you can share.</p>
        )}
        {groups.map((group) => {
          const selectable = group.rows.map((row) => row.card.uid).filter((uid) => !alreadyShared.has(uid))
          const allSelected = selectable.length > 0 && selectable.every((uid) => selected.has(uid))
          const groupLabel = GROUP_LABELS[group.type]
          return (
            <div key={group.type} className="space-y-1">
              <div className="flex items-center justify-between gap-3">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-[rgb(var(--muted))]">{groupLabel}</p>
                <label className="max-md:min-h-[44px] inline-flex items-center gap-2 text-xs text-[rgb(var(--foreground))]">
                  <input
                    type="checkbox"
                    aria-label={`Select all ${groupLabel.toLowerCase()}`}
                    checked={allSelected}
                    disabled={selectable.length === 0}
                    onChange={() => {
                      if (allSelected) setSelected(form.selected.filter((uid) => !selectable.includes(uid)))
                      else setSelected([...form.selected, ...selectable])
                    }}
                  />
                  Select all
                </label>
              </div>
              <ul className="space-y-1">
                {group.rows.map(({ card }) => {
                  const shared = alreadyShared.has(card.uid)
                  return (
                    <li key={card.uid}>
                      <label className="max-md:min-h-[44px] flex items-center gap-2 text-sm text-[rgb(var(--foreground))]">
                        <input
                          type="checkbox"
                          checked={shared || selected.has(card.uid)}
                          disabled={shared}
                          onChange={(event) => {
                            const checked = event.target.checked
                            setSelected(checked ? [...form.selected, card.uid] : form.selected.filter((uid) => uid !== card.uid))
                          }}
                        />
                        <span className="min-w-0 truncate">{card.name}</span>
                        {shared && <span className="text-xs text-[rgb(var(--muted))]">already shared</span>}
                      </label>
                    </li>
                  )
                })}
              </ul>
            </div>
          )
        })}
      </fieldset>
    </SheetDialog>
  )
}
