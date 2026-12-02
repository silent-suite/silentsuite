'use client'

import { useEffect } from 'react'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { contactsMapModeFor, useExperimentalStore, type ContactsMapMode } from '@/app/stores/use-experimental-store'

/** This account's contacts map choice in this browser; 'off' until settings have loaded. */
export function useContactsMapMode(): ContactsMapMode {
  const fingerprint = useEtebaseStore((state) => state.accountFingerprint)
  const mode = useExperimentalStore((state) => contactsMapModeFor(state, fingerprint))
  useEffect(() => {
    useExperimentalStore.getState().hydrate()
  }, [])
  return mode
}
