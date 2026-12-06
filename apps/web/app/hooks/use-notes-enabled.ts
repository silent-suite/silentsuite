'use client'

import { useEffect } from 'react'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { useAndroidNotesVisible } from '@/app/lib/android-presentation'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'

export function useNotesEnabled(): boolean {
  const fingerprint = useEtebaseStore((state) => state.accountFingerprint)
  const enabled = useExperimentalStore((state) => (
    state.hydrated && !!fingerprint && state.notesAccounts.includes(fingerprint)
  ))
  const androidNotesVisible = useAndroidNotesVisible()
  useEffect(() => {
    if (!isAndroidBundle) useExperimentalStore.getState().hydrate()
  }, [])
  return isAndroidBundle ? androidNotesVisible : enabled
}
