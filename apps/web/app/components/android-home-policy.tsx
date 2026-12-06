'use client'

import { useTranslations } from 'next-intl'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { connectAndroidSettings } from '@/app/lib/android-settings-channel'
import { androidNotesPresentationVersion, androidPageDomain, androidPresentationRevision, changeAndroidIntegration, firstAndroidPage, publishAndroidNotesOwner, publishAndroidPresentation, setAndroidNotesUnverified, useAndroidNotesOwned, useAndroidNotesVisible, useAndroidPresentation } from '@/app/lib/android-presentation'
import { allowsAndroidQueueReplay, androidBoundAccount, checkAndroidSession } from '@/app/lib/android-bundle'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { countNoteTextOnlyInPage, settleNoteTextForCount } from '@/app/stores/use-note-store'
import { logger } from '@/app/lib/logger'
import { getSafeErrorDetails } from '@/app/lib/privacy-safe-errors'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'

export function AndroidHomePolicy({ children }: { children: ReactNode }) {
  const t = useTranslations('AndroidSettings')
  const [ready, setReady] = useState(false)
  const [retry, setRetry] = useState(0)
  const [failed, setFailed] = useState(false)
  const visible = useAndroidPresentation()
  const notesVisible = useAndroidNotesVisible()
  const previousNotesVisible = useRef(false)
  const previous = useRef<typeof visible | null>(null)
  const refreshAfterInitialization = useRef(false)
  const initialized = useEtebaseStore(state => state.isInitialized)
  const fingerprint = useEtebaseStore(state => state.accountFingerprint)
  const accountEpoch = getAccountEpoch()

  useEffect(() => {
    const client = connectAndroidSettings()
    const boundAccount = androidBoundAccount()
    let admittedFingerprint: string | null = null
    let profileChanged = false
    const readFingerprint = () => {
      const { isAuthenticated, user } = useAuthStore.getState()
      const state = useEtebaseStore.getState()
      if (profileChanged || !isCurrentAccountEpoch(accountEpoch) || !isAuthenticated || !boundAccount ||
          androidBoundAccount() !== boundAccount || checkAndroidSession(user?.email, boundAccount) !== 'allowed' ||
          (admittedFingerprint !== null && state.accountFingerprint !== admittedFingerprint)) {
        profileChanged = true
        return null
      }
      if (!state.account || !state.accountFingerprint || !allowsAndroidQueueReplay(accountEpoch, state.accountFingerprint)) return null
      admittedFingerprint = state.accountFingerprint
      return admittedFingerprint
    }
    const revokeNotes = () => publishAndroidNotesOwner('native', readFingerprint)
    if (!client) {
      // The debug asset-only entry intentionally has no native channel.
      revokeNotes()
      publishAndroidPresentation({ calendar: true, tasks: true, contacts: true })
      setReady(true)
      return
    }
    let active = true
    let read = 0
    const refresh = async () => {
      const reading = ++read
      const revision = androidPresentationRevision()
      const notesVersion = androidNotesPresentationVersion()
      const currentRead = () => active && reading === read && isCurrentAccountEpoch(accountEpoch)
        && notesVersion === androidNotesPresentationVersion()
      const drainNotes = async () => {
        setAndroidNotesUnverified(true)
        await changeAndroidIntegration('notes', settleNoteTextForCount)
        return currentRead() && countNoteTextOnlyInPage() === 0
      }
      readFingerprint()
      try {
        const presentation = await client.request({ operation: 'readPresentation', args: {} })
        if (!currentRead()) return
        if (presentation.notesEditor === 'web') {
          setAndroidNotesUnverified(false)
          publishAndroidNotesOwner('web', readFingerprint, notesVersion)
        } else if (countNoteTextOnlyInPage() === 0 || await drainNotes()) {
          publishAndroidNotesOwner(presentation.notesEditor, readFingerprint, notesVersion)
        }
        if (!currentRead()) return
        publishAndroidPresentation(presentation, revision)
        setReady(true)
        setFailed(false)
      } catch {
        if (!currentRead()) return
        setFailed(true)
        try {
          if (await drainNotes()) publishAndroidNotesOwner('native', readFingerprint, notesVersion)
        } catch {
          // A draft may still be held in this page. Keep the editor mounted with writes paused.
        }
      }
    }
    void refresh()
    window.addEventListener('focus', refresh)
    const pauseNotes = () => setAndroidNotesUnverified(true)
    window.addEventListener('pagehide', pauseNotes)
    window.addEventListener('pageshow', refresh)
    return () => {
      active = false
      revokeNotes()
      client.close()
      window.removeEventListener('focus', refresh)
      window.removeEventListener('pagehide', pauseNotes)
      window.removeEventListener('pageshow', refresh)
    }
  }, [retry, accountEpoch])

  useEffect(() => {
    if (!ready) return
    const before = previous.current
    previous.current = visible
    if ((before && (Object.keys(visible) as (keyof typeof visible)[]).some(type => !before[type] && visible[type]))
      || (initialized && !previousNotesVisible.current && notesVisible)) {
      refreshAfterInitialization.current = true
    }
    previousNotesVisible.current = notesVisible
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
  }, [ready, visible, initialized, notesVisible, fingerprint])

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
  const notesOwned = useAndroidNotesOwned()
  const domain = androidPageDomain(usePathname())
  const hidden = domain !== undefined && !visible[domain]

  useEffect(() => {
    if (hidden) router.replace(firstAndroidPage(visible, notesOwned))
  }, [hidden, visible, notesOwned, router])

  return hidden ? null : children
}
