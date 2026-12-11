'use client'

import { useEffect } from 'react'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import type { Poller, PublisherStatus } from './poll'
import { ControlError } from './control'
import { openOwnerScope, useCanShare, useExternalSharingEnabled, useOutboundSession, useOutboundStatusStore } from './session'

// Calendar edits arrive in bursts (optimistic update, upload, queue flush); republish once they settle.
const WRITE_SETTLE_MS = 2_000

/** Republish covered shares after calendar changes in this session, including queued writes once they flush. */
function watchCalendarWrites(poller: Poller) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let unsubscribeEvents: (() => void) | undefined
  let closed = false
  const changed = () => {
    clearTimeout(timer)
    timer = setTimeout(() => poller.wake(), WRITE_SETTLE_MS)
  }
  const unsubscribeQueue = useSyncStore.subscribe((s, prior) => {
    if (s.pendingQueueCount < prior.pendingQueueCount) changed()
  })
  void import('@/app/stores/use-calendar-store').then(({ useCalendarStore }) => {
    if (!closed) unsubscribeEvents = useCalendarStore.subscribe((s, prior) => { if (s.events !== prior.events) changed() })
  }).catch(() => undefined)
  return () => {
    closed = true
    clearTimeout(timer)
    unsubscribeQueue()
    unsubscribeEvents?.()
  }
}

export function ExternalSharingPublisher() {
  const session = useOutboundSession()
  const enabled = useExternalSharingEnabled(session)
  const canShare = useCanShare(enabled)
  // Every signed-in session that can write keeps existing scheduling shares current, opted in or not.
  const canWrite = useAuthStore((s) => s.isAuthenticated && s.canWrite())
  const online = useSyncStore((s) => s.isOnline)
  const passive = !enabled && canWrite

  useEffect(() => {
    if (!session || !online || (!enabled && !passive)) return
    const scope = openOwnerScope(session, passive ? 'passive' : canShare ? 'write' : 'enabled')
    const saveStatus = (status: PublisherStatus) => {
      if (!passive && !scope.signal.aborted) useOutboundStatusStore.setState({ current: { session, status } })
    }
    let stop: (() => void) | undefined
    if (canShare || passive) {
      void Promise.all([import('./poll'), import('./projection')]).then(([{ startPolling }, projection]) => {
        scope.assertCurrent()
        const poller = startPolling({ ...scope, projection }, scope.signal, saveStatus, passive)
        const unwatch = watchCalendarWrites(poller)
        stop = () => { unwatch(); poller.stop() }
      }).catch(() => saveStatus({ availability: 'unavailable' }))
    } else {
      void scope.control.capability().then(() => saveStatus({ availability: 'ready' })).catch((error) => {
        saveStatus({ availability: error instanceof ControlError && error.status === 404 ? 'disabled' : 'unavailable' })
      })
    }
    return () => {
      scope.close()
      stop?.()
      if (useOutboundStatusStore.getState().current?.session === session) useOutboundStatusStore.setState({ current: null })
    }
  }, [session, enabled, online, canShare, passive])

  return null
}
