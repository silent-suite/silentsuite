'use client'

import { useTranslations } from 'next-intl'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { connectAndroidSettings } from '@/app/lib/android-settings-channel'
import { androidPageDomain, androidPresentationRevision, firstAndroidPage, publishAndroidPresentation, useAndroidPresentation } from '@/app/lib/android-presentation'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { logger } from '@/app/lib/logger'
import { getSafeErrorDetails } from '@/app/lib/privacy-safe-errors'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'

export function AndroidHomePolicy({ children }: { children: ReactNode }) {
  const t = useTranslations('AndroidSettings')
  const [ready, setReady] = useState(false)
  const [retry, setRetry] = useState(0)
  const [failed, setFailed] = useState(false)
  const visible = useAndroidPresentation()
  const previous = useRef<typeof visible | null>(null)
  const refreshAfterInitialization = useRef(false)
  const initialized = useEtebaseStore(state => state.isInitialized)

  useEffect(() => {
    const client = connectAndroidSettings()
    if (!client) {
      // The debug asset-only entry intentionally has no native channel.
      publishAndroidPresentation({ calendar: true, tasks: true, contacts: true })
      setReady(true)
      return
    }
    let active = true
    let read = 0
    const refresh = async () => {
      const reading = ++read
      const revision = androidPresentationRevision()
      try {
        const presentation = await client.request({ operation: 'readPresentation', args: {} })
        if (!active || reading !== read) return
        publishAndroidPresentation(presentation, revision)
        setReady(true)
        setFailed(false)
      } catch {
        if (active && reading === read) setFailed(true)
      }
    }
    void refresh()
    window.addEventListener('focus', refresh)
    return () => {
      active = false
      client.close()
      window.removeEventListener('focus', refresh)
    }
  }, [retry])

  useEffect(() => {
    if (!ready) return
    const before = previous.current
    previous.current = visible
    if (before && (Object.keys(visible) as (keyof typeof visible)[]).some(type => !before[type] && visible[type])) {
      refreshAfterInitialization.current = true
    }
    if (!initialized) return
    const restored = useEtebaseStore.getState().updateAndroidDomainTracking()
    if (!refreshAfterInitialization.current && restored.length === 0) return
    refreshAfterInitialization.current = false
    const epoch = getAccountEpoch()
    // Replayed writes stay fenced by the current web account and type visibility.
    void useSyncStore.getState().replayOfflineQueue()
      .catch(error => logger.warn('[android-home] Could not replay pending changes', getSafeErrorDetails(error)))
      .then(() => {
        if (isCurrentAccountEpoch(epoch)) useSyncStore.getState().simulateSyncCycle()
      })
  }, [ready, visible, initialized])

  if (!ready) return (
    <div className="p-6 text-sm text-[rgb(var(--foreground))]">
      <p role="status">{failed ? t('settingsLoadFailed') : t('loadingSettings')}</p>
      {failed && <button type="button" className="mt-3 min-h-11 rounded-lg border px-4" onClick={() => setRetry(value => value + 1)}>{t('retry')}</button>}
    </div>
  )
  return children
}

export function AndroidDomainRoute({ children }: { children: ReactNode }) {
  const visible = useAndroidPresentation()
  const router = useRouter()
  const domain = androidPageDomain(usePathname())
  const hidden = domain !== undefined && !visible[domain]

  useEffect(() => {
    if (hidden) router.replace(firstAndroidPage(visible))
  }, [hidden, visible, router])

  return hidden ? null : children
}
