'use client'

import { useState, useEffect, useRef, useCallback } from 'react'
import { useTranslations } from 'next-intl'
import { useSyncFailures } from '@/app/lib/sync-activity'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { ACTIVITY_DOMAINS } from '@/app/lib/activity-log'
import { ReportFailureLink } from './report-failure-link'
import { RefreshCw } from 'lucide-react'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { formatTimeAgo } from '@/app/lib/format-time-ago'
import type { SyncStatus } from '@silentsuite/core'
import { usePreferencesSyncStore } from '@/app/stores/use-preferences-sync-store'

const dotStyles: Record<SyncStatus, string> = {
  synced: 'bg-success-500 shadow-[0_0_6px_rgba(16,185,129,0.5)]',
  syncing: 'bg-amber-400',
  offline: 'bg-gray-400',
  error: 'bg-red-500 shadow-[0_0_6px_rgba(239,68,68,0.5)]',
}

const ariaLabels: Record<SyncStatus, string> = {
  synced: 'statusSynced',
  syncing: 'statusSyncing',
  offline: 'statusOffline',
  error: 'statusError',
}

// The sync store and provider keep these English values as error codes (problem reports
// match them), so they are translated here, where they are shown. Other text passes through.
const ERROR_KEYS: Record<string, string> = {
  'Sync error occurred': 'errorOccurred',
  'Sync failed': 'errorFailed',
  'Sync initialization failed': 'errorInitFailed',
}

type Translate = ReturnType<typeof useTranslations>

function getTooltipText(t: Translate, status: SyncStatus, lastSyncedAt: Date | null, error: string | null, pendingCount: number, partialLoad = false, heldCount = 0): string {
  const queueSuffix = pendingCount > 0 ? ` ${t('queuedSuffix', { count: pendingCount })}` : ''
  const partialSuffix = partialLoad && status === 'synced' ? ` · ${t('partialSuffix')}` : ''
  // Kept changes wait for the user; whether any reached the server is not always known (#744).
  const heldSuffix = heldCount > 0 ? ` · ${t('heldSuffix', { count: heldCount })}` : ''
  switch (status) {
    case 'synced':
      return (lastSyncedAt ? t('syncedAgo', { time: formatTimeAgo(lastSyncedAt, t) }) : t('synced')) + queueSuffix + partialSuffix + heldSuffix
    case 'syncing':
      return t('syncing') + queueSuffix
    case 'offline':
      return t('offlineSaved') + queueSuffix
    case 'error':
      return (error ? (Object.hasOwn(ERROR_KEYS, error) ? t(ERROR_KEYS[error]) : error) : t('errorRetrying')) + queueSuffix
  }
}

export function SyncIndicator() {
  const t = useTranslations('SharedSync')
  const syncStatus = useSyncStore((s) => s.syncStatus)
  const lastSyncedAt = useSyncStore((s) => s.lastSyncedAt)
  const error = useSyncStore((s) => s.error)
  const simulateSyncCycle = useSyncStore((s) => s.simulateSyncCycle)
  const pendingQueueCount = useSyncStore((s) => s.pendingQueueCount)
  const heldQueueCount = useSyncStore((s) => s.heldQueueCount)
  const partialLoad = useSyncStore((s) => s.partialLoad)
  const preferenceIntegrity = usePreferencesSyncStore((s) => s.integrity)
  const [showTooltip, setShowTooltip] = useState(false)
  const [tooltipText, setTooltipText] = useState('')
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const online = useSyncStore(s => s.isOnline)
  const repeatedFailure = useSyncFailures(s => s.epoch === getAccountEpoch() && s.count >= 2)
  const domainBanner = useEtebaseStore(s => !s.restoreBlocked && ACTIVITY_DOMAINS.some(domain => s.domainLoadState[domain] === 'failed'))
  const isSyncing = syncStatus === 'syncing'
  const isOffline = syncStatus === 'offline'
  const isError = syncStatus === 'error'
  const needsAttention = syncStatus === 'synced' && heldQueueCount > 0
  const syncedWarning = syncStatus === 'synced' && (partialLoad || needsAttention)
  const handleSync = useCallback(() => {
    if (isSyncing || isOffline) return
    simulateSyncCycle()
  }, [isSyncing, isOffline, simulateSyncCycle])

  // Update tooltip text on an interval while visible so relative times stay fresh
  useEffect(() => {
    if (showTooltip) {
      setTooltipText(getTooltipText(t, syncStatus, lastSyncedAt, error, pendingQueueCount, partialLoad, heldQueueCount))
      intervalRef.current = setInterval(() => {
        setTooltipText(getTooltipText(t, syncStatus, lastSyncedAt, error, pendingQueueCount, partialLoad, heldQueueCount))
      }, 1000)
    }
    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current)
    }
  }, [t, showTooltip, syncStatus, lastSyncedAt, error, pendingQueueCount, partialLoad, heldQueueCount])

  return (
    <div
      className="relative flex items-center gap-1.5"
      onMouseEnter={() => setShowTooltip(true)}
      onMouseLeave={() => setShowTooltip(false)}
    >
      {/* Status dot with smooth transition */}
      <div className="relative">
        <div
          className={`h-2 w-2 rounded-full transition-all duration-300 ${syncedWarning ? 'bg-amber-400 shadow-[0_0_6px_rgba(251,191,36,0.45)]' : dotStyles[syncStatus]}`}
          role="status"
          aria-label={needsAttention ? t('statusNeedsAttention') : syncedWarning ? t('statusSyncedWarning') : t(ariaLabels[syncStatus])}
        />
        {pendingQueueCount > 0 && (
          <span className="absolute -top-1.5 -right-1.5 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-amber-500 text-[8px] font-bold leading-none text-white">
            {pendingQueueCount > 9 ? '9+' : pendingQueueCount}
          </span>
        )}
      </div>

      {!isAndroidBundle && repeatedFailure && online && !isOffline && !(partialLoad && domainBanner) && <ReportFailureLink reason="sync" />}
      {/* Error label */}
      {preferenceIntegrity === 'failed' && (
        <span
          role="status"
          aria-label={t('preferencesUnverified')}
          className="text-xs text-amber-400"
        >
          <span aria-hidden="true" className="md:hidden">!</span>
          <span className="sr-only md:not-sr-only">{t('preferencesNeedSync')}</span>
        </span>
      )}
      {isError && (
        <button
          onClick={handleSync}
          className="hidden text-xs text-rose-400 hover:text-rose-300 md:inline"
        >
          {t('syncError')}
        </button>
      )}
      {/* Pending count label */}
      {!isError && pendingQueueCount > 0 && (
        <span className="hidden text-xs text-amber-400 md:inline">
          {t('pendingCount', { count: pendingQueueCount })}
        </span>
      )}

      {!isError && heldQueueCount > 0 && (
        <span className="hidden text-xs text-amber-400 md:inline">
          {t('needAttentionCount', { count: heldQueueCount })}
        </span>
      )}

      {/* Sync button */}
      <button
        onClick={handleSync}
        disabled={isSyncing || isOffline}
        className="rounded-md p-1.5 min-h-[44px] min-w-[44px] md:min-h-0 md:min-w-0 flex items-center justify-center text-[rgb(var(--muted))] transition-colors hover:bg-[rgb(var(--surface))] hover:text-[rgb(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-40 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
        aria-label={t('syncNow')}
        title={t('syncNow')}
      >
        <RefreshCw className={`h-3.5 w-3.5 transition-transform duration-300 ${isSyncing ? 'animate-spin' : ''}`} />
      </button>

      {showTooltip && (
        <div className="absolute top-full right-0 z-50 mt-2 whitespace-nowrap rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--background))] px-2.5 py-1.5 text-xs text-[rgb(var(--foreground))] shadow-md md:left-1/2 md:right-auto md:-translate-x-1/2">
          {tooltipText}
          <div className="absolute bottom-full right-3 md:left-1/2 md:right-auto md:-translate-x-1/2 border-4 border-transparent border-b-[rgb(var(--border))]" />
        </div>
      )}
    </div>
  )
}
