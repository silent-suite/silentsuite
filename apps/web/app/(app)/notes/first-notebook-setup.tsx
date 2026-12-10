'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { ReportFailureLink } from '@/app/components/report-failure-link'
import { ensureFirstNotebook } from '@/app/lib/first-notebook'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'

export function FirstNotebookSetup({ fingerprint }: { fingerprint: string }) {
  const t = useTranslations('AndroidNotes')
  const needsNotebook = useEtebaseStore(state => state.isInitialized && !state.restoreBlocked &&
    state.domainLoadState.notes === 'loaded' && state.collections.notes.length === 0)
  const canWrite = useAuthStore(state => state.canWrite())
  const online = useSyncStore(state => state.isOnline)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!needsNotebook || !canWrite || !online) return
    let active = true
    void ensureFirstNotebook(fingerprint, false).then(result => {
      if (active) setFailed(result === 'failed')
    })
    return () => { active = false }
  }, [fingerprint, needsNotebook, canWrite, online])

  if (!needsNotebook || !canWrite) return null
  if (!online) return <p role="status">{t('setupOffline')}</p>
  if (!failed) return null
  return (
    <div>
      <p role="alert">{t('setupFailed')}</p>
      <ReportFailureLink code="notebook_setup_failed" />
      <button type="button" className="touch-target underline" onClick={() => {
        setFailed(false)
        void ensureFirstNotebook(fingerprint, true).then(result => setFailed(result === 'failed'))
      }}>{t('retry')}</button>
    </div>
  )
}
