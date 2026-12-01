'use client'

import { useEffect } from 'react'
import { useSyncStore } from '@/app/stores/use-sync-store'
import type { PublisherStatus } from './poll'
import { ControlError } from './control'
import { openOwnerScope, useCanShare, useExternalSharingEnabled, useOutboundSession, useOutboundStatusStore } from './session'

export function ExternalSharingPublisher() {
  const session = useOutboundSession()
  const enabled = useExternalSharingEnabled(session)
  const canShare = useCanShare(enabled)
  const online = useSyncStore((s) => s.isOnline)

  useEffect(() => {
    if (!session || !enabled || !online) return
    const scope = openOwnerScope(session, canShare ? 'write' : 'enabled')
    const saveStatus = (status: PublisherStatus) => {
      if (!scope.signal.aborted) useOutboundStatusStore.setState({ current: { session, status } })
    }
    let stop: (() => void) | undefined
    if (canShare) {
      void Promise.all([import('./poll'), import('./projection')]).then(([{ startPolling }, projection]) => {
        scope.assertCurrent()
        stop = startPolling({ ...scope, projection }, scope.signal, saveStatus)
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
  }, [session, enabled, online, canShare])

  return null
}
