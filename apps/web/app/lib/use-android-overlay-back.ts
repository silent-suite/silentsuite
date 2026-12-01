'use client'

import { useLayoutEffect, useRef } from 'react'
import { isAndroidBundle } from '@/app/lib/android-bundle'

const HISTORY_KEY = 'silentsuiteAndroidOverlays'
const openOverlays = new Map<string, () => boolean>()
let entries: string[] = []
let restoringHistory = false
let updateScheduled = false

function onPopState(event: PopStateEvent) {
  if (!isAndroidBundle) return
  const previous = entries
  entries = event.state?.[HISTORY_KEY] ?? []
  restoringHistory = false
  const oneOverlayBack = previous.length === entries.length + 1 &&
    entries.every((id, index) => id === previous[index])
  for (const id of [...previous].reverse()) {
    if (entries.includes(id)) continue
    const close = openOverlays.get(id)
    if (!close) continue
    if (close()) {
      openOverlays.delete(id)
    } else if (oneOverlayBack) {
      // Reuse the forward entry. Pushing after system Back can make the
      // underlying entry skippable in Chromium until the next tap.
      restoringHistory = true
      window.history.go(1)
      return
    }
  }
  scheduleHistoryUpdate()
}

function scheduleHistoryUpdate() {
  if (updateScheduled) return
  updateScheduled = true
  // A parent and its nested overlay can close in one render. Rewind both
  // entries together, and wait for popstate before pushing another entry.
  queueMicrotask(() => {
    updateScheduled = false
    if (restoringHistory) return
    entries = window.history.state?.[HISTORY_KEY] ?? []
    let keep = entries.length
    while (keep > 0 && !openOverlays.has(entries[keep - 1]!)) keep -= 1
    if (keep < entries.length) {
      restoringHistory = true
      window.history.go(keep - entries.length)
      return
    }

    for (const id of openOverlays.keys()) {
      if (entries.includes(id)) continue
      entries = [...entries, id]
      window.history.pushState({ ...window.history.state, [HISTORY_KEY]: entries }, '')
    }
  })
}

/** Give each Android overlay a same-page entry for Back. A busy overlay keeps its entry. */
export function useAndroidOverlayBack(open: boolean, onClose: () => void, canClose = true) {
  const closeRef = useRef({ onClose, canClose })
  useLayoutEffect(() => { closeRef.current = { onClose, canClose } }, [onClose, canClose])
  useLayoutEffect(() => {
    if (!isAndroidBundle) return
    // Keep listening after close so Back can skip an unmounted page's overlay entry.
    window.addEventListener('popstate', onPopState)
    if (!open) return
    const id = crypto.randomUUID()
    openOverlays.set(id, () => {
      if (!closeRef.current.canClose) return false
      closeRef.current.onClose()
      return true
    })
    scheduleHistoryUpdate()
    return () => {
      openOverlays.delete(id)
      scheduleHistoryUpdate()
    }
  }, [open])
}
