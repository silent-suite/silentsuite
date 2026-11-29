'use client'

import { useLayoutEffect, useRef } from 'react'
import { isAndroidBundle } from '@/app/lib/android-bundle'

const HISTORY_KEY = 'silentsuiteAndroidOverlays'
const openOverlays = new Map<string, () => void>()
let entries: string[] = []
let restoringHistory = false
let updateScheduled = false

function onPopState(event: PopStateEvent) {
  const previous = entries
  entries = event.state?.[HISTORY_KEY] ?? []
  restoringHistory = false
  for (const id of [...previous].reverse()) {
    if (entries.includes(id)) continue
    const close = openOverlays.get(id)
    openOverlays.delete(id)
    close?.()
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
    if (openOverlays.size === 0) window.removeEventListener('popstate', onPopState)
  })
}

/** Give each Android calendar overlay a same-page entry for WebView Back. */
export function useAndroidOverlayBack(open: boolean, onClose: () => void) {
  const onCloseRef = useRef(onClose)
  useLayoutEffect(() => { onCloseRef.current = onClose }, [onClose])
  useLayoutEffect(() => {
    if (!isAndroidBundle || !open) return
    const id = crypto.randomUUID()
    openOverlays.set(id, () => onCloseRef.current())
    window.addEventListener('popstate', onPopState)
    scheduleHistoryUpdate()
    return () => {
      openOverlays.delete(id)
      scheduleHistoryUpdate()
    }
  }, [open])
}
