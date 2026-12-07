import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { androidDomainCanWrite, captureAndroidNotesAccess } from '@/app/lib/android-presentation'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'

type SetupResult = 'ready' | 'read-only' | 'offline' | 'unavailable' | 'failed'
const inFlight = new Map<string, Promise<SetupResult>>()
const needsRefresh = new Set<string>()

export function ensureFirstNotebook(fingerprint: string, retry: boolean): Promise<SetupResult> {
  const epoch = getAccountEpoch()
  const notesAccess = captureAndroidNotesAccess('notes', fingerprint)
  const current = () => {
    const state = useEtebaseStore.getState()
    return isCurrentAccountEpoch(epoch) && !!state.account && state.accountFingerprint === fingerprint && notesAccess()
  }
  const connection = () => navigator.onLine && useSyncStore.getState().isOnline
  const check = (): SetupResult | undefined => {
    const state = useEtebaseStore.getState()
    if (!current() || !state.isInitialized || state.restoreBlocked || state.domainLoadState.notes !== 'loaded') return 'unavailable'
    if (state.collections.notes.length > 0) return 'ready'
    if (!androidDomainCanWrite('notes')) return 'unavailable'
    if (!useAuthStore.getState().canWrite()) return 'read-only'
    if (!connection()) return 'offline'
  }

  const initial = check()
  if (initial) return Promise.resolve(initial)
  const existing = inFlight.get(fingerprint)
  if (existing) return existing.then(result =>
    result === 'unavailable' && current() && needsRefresh.has(fingerprint) ? 'failed' : result)
  const attempt = (async (): Promise<SetupResult> => {
    try {
      if (needsRefresh.has(fingerprint)) {
        if (!retry) return 'failed'
        // A missing create response can hide a notebook that already exists.
        // Only a successful fresh listing can authorize a second create.
        await useEtebaseStore.getState().reconcileCollections('notes')
        const result = check()
        if (result) {
          if (result === 'ready') needsRefresh.delete(fingerprint)
          return result
        }
      }
      needsRefresh.add(fingerprint)
      const uid = await useEtebaseStore.getState().createCollection('notes', 'Personal Notes', '#f59e0b')
      if (!current()) return 'unavailable'
      if (!uid) return 'failed'
      needsRefresh.delete(fingerprint)
      return 'ready'
    } catch {
      return current() ? 'failed' : 'unavailable'
    }
  })().finally(() => inFlight.delete(fingerprint))
  inFlight.set(fingerprint, attempt)
  return attempt
}
