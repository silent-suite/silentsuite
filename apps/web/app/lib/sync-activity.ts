import { create } from 'zustand'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { boundLogoutGeneration, getAccountEpoch, isCurrentAccountEpoch, readLogoutGeneration } from './account-epoch'
import { accessActivityLog, type ActivityOwner } from './data-cache'
import { isAndroidBundle } from './android-bundle'
import type { ActivityCode } from './activity-log'

export function activityOwner(epoch = getAccountEpoch()): ActivityOwner | null {
  if (isAndroidBundle || !isCurrentAccountEpoch(epoch)) return null
  const binding = boundLogoutGeneration()
  const fingerprint = useEtebaseStore.getState().accountFingerprint
  if (!fingerprint || !binding || binding.epoch !== epoch) return null
  const isCurrent = () => useAuthStore.getState().isAuthenticated &&
    useEtebaseStore.getState().accountFingerprint === fingerprint &&
    boundLogoutGeneration() === binding && isCurrentAccountEpoch(epoch) && readLogoutGeneration() === binding.value
  return isCurrent() ? { fingerprint, generation: binding.value, isCurrent } : null
}

export function recordActivity(epoch: number, code?: ActivityCode) {
  const owner = activityOwner(epoch)
  if (owner) void accessActivityLog(owner, code).catch(() => { /* optional device storage */ })
}

export const useSyncFailures = create<{ epoch: number; count: number }>(() => ({ epoch: -1, count: 0 }))

export function recordSyncOutcome(epoch: number, outcome: 'sync_failed' | 'sync_init_failed' | 'success') {
  if (isAndroidBundle || !isCurrentAccountEpoch(epoch) || !useAuthStore.getState().isAuthenticated || !navigator.onLine) return
  const streak = useSyncFailures.getState()
  const previous = epoch === streak.epoch ? streak.count : 0
  if (outcome === 'success') {
    if (!previous) return
    useSyncFailures.setState({ epoch, count: 0 })
    recordActivity(epoch, 'sync_recovered')
  } else {
    useSyncFailures.setState({ epoch, count: Math.min(2, previous + 1) })
    recordActivity(epoch, outcome)
  }
}
