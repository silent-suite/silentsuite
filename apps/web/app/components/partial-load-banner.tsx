'use client'

import { isAndroidBundle } from '@/app/lib/android-bundle'
import { ACTIVITY_DOMAINS, type ActivityDomain } from '@/app/lib/activity-log'
import { ReportFailureLink } from './report-failure-link'
import { TriangleAlert } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'

type SyncText = ReturnType<typeof useTranslations<'SharedSync'>>

/** Names what failed, e.g. "Your calendar and contacts couldn't be loaded just now." */
export function partialLoadMessage(failedDomains: readonly ActivityDomain[], t: SyncText): string {
  if (failedDomains.length === 0) return t('partialLoadSome')
  const nouns = failedDomains.map(domain => t(`partialLoadLists.${domain}`))
  const lists = nouns.length === 1
    ? nouns[0]
    : t('partialLoadListJoin', { head: nouns.slice(0, -1).join(', '), last: nouns[nouns.length - 1] })
  return t('partialLoadNamed', { lists })
}

export function PartialLoadBanner() {
  const t = useTranslations('SharedSync')
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const restoreBlocked = useEtebaseStore((s) => s.restoreBlocked)
  const domainLoadState = useEtebaseStore(s => s.domainLoadState)
  const failedDomains = ACTIVITY_DOMAINS.filter(domain => domainLoadState[domain] === 'failed')
  const partialLoad = useSyncStore((s) => s.partialLoad)
  const syncStatus = useSyncStore((s) => s.syncStatus)
  const simulateSyncCycle = useSyncStore((s) => s.simulateSyncCycle)

  if (!partialLoad || restoreBlocked || !isAuthenticated) return null

  const disabled = syncStatus === 'syncing' || syncStatus === 'offline'

  return (
    <div className="mx-3 mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm md:mx-4">
      <TriangleAlert className="h-4 w-4 flex-none text-amber-600 dark:text-amber-300" aria-hidden="true" />
      <p className="min-w-0 flex-1 text-amber-800 dark:text-amber-100">
        {partialLoadMessage(failedDomains, t)}
      </p>
      {!isAndroidBundle && failedDomains.length > 0 && <ReportFailureLink reason="domain" domains={failedDomains} />}
      <button
        type="button"
        onClick={() => simulateSyncCycle()}
        disabled={disabled}
        className="rounded-md border border-amber-600/40 px-2.5 py-1 text-xs font-medium text-amber-800 transition-colors hover:border-amber-700 disabled:cursor-not-allowed disabled:opacity-50 dark:border-amber-300/40 dark:text-amber-100 dark:hover:border-amber-200 dark:hover:text-white"
      >
        {t('retrySync')}
      </button>
    </div>
  )
}
