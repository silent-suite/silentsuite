'use client'

import { useCallback, useEffect, useRef, useState, type SetStateAction } from 'react'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'

export type LinkedItemPage = 'notes' | 'contacts'

type Selection = { page: LinkedItemPage; id: string; fingerprint: string; epoch: number }

// A link opens an item within this app session. Keep its private ID out of the URL.
let nextSelection: (Selection & { unsubscribe: () => void }) | null = null

export function requestLinkedItem(page: LinkedItemPage, id: string, fingerprint: string): boolean {
  const epoch = getAccountEpoch()
  if (!isCurrentAccountEpoch(epoch) || useEtebaseStore.getState().accountFingerprint !== fingerprint) return false
  nextSelection?.unsubscribe()
  const unsubscribe = useEtebaseStore.subscribe((state) => {
    if (state.accountFingerprint !== fingerprint || !isCurrentAccountEpoch(epoch)) discardLinkedItem(page)
  })
  nextSelection = { page, id, fingerprint, epoch, unsubscribe }
  return true
}

export function discardLinkedItem(page: LinkedItemPage): void {
  if (nextSelection?.page !== page) return
  nextSelection.unsubscribe()
  nextSelection = null
}

export function useLinkedItemSelection(
  page: LinkedItemPage,
  fingerprint: string | null,
  items: ReadonlyArray<{ id: string }>,
  initializing: boolean,
  onUnavailable: () => void,
) {
  const [selectedId, setSelection] = useState<string | null>(null)
  const awaitingItem = useRef<Selection | null>(null)

  const setSelectedId = useCallback((action: SetStateAction<string | null>) => {
    // An explicit choice in this page takes priority over a link still resolving.
    awaitingItem.current = null
    setSelection(action)
  }, [])

  useEffect(() => {
    if (nextSelection?.page === page) {
      awaitingItem.current = nextSelection
      discardLinkedItem(page)
    }
    const request = awaitingItem.current
    if (!request) return
    if (request.fingerprint !== fingerprint || !isCurrentAccountEpoch(request.epoch)) {
      awaitingItem.current = null
      return
    }
    if (items.some((item) => item.id === request.id)) {
      setSelection(request.id)
    } else if (initializing) {
      return
    } else {
      onUnavailable()
    }
    awaitingItem.current = null
  }, [fingerprint, initializing, items, onUnavailable, page])

  return [selectedId, setSelectedId] as const
}
