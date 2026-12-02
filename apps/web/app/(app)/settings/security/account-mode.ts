import { useAuthStore, type User } from '@/app/stores/use-auth-store'
import { isSelfHosted, isCustomServer } from '@/app/lib/self-hosted'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'

/** Local includes self-hosted builds and hosted web clients connected to a custom server. */
export type AccountMode = 'hosted' | 'local' | 'unresolved'

const SERVER_URL_KEY = 'silentsuite-server-url'

/** The stored custom server URL; undefined when storage cannot be read. */
export function readStoredServerUrl(): string | null | undefined {
  try {
    if (typeof window === 'undefined') return undefined
    return window.localStorage.getItem(SERVER_URL_KEY)
  } catch {
    return undefined
  }
}

export function classifyAccountMode(user: User | null | undefined): AccountMode {
  if (isSelfHosted) return 'local'
  if (!user) return 'unresolved'
  // Only local-server login, refresh and signup paths set this marker.
  if (user.id === 'self-hosted') return 'local'
  const stored = readStoredServerUrl()
  if (stored === undefined) return 'unresolved'
  return isCustomServer(stored ?? undefined) ? 'local' : 'hosted'
}

/** The account an action started for: the signed-in user object and its epoch. */
export interface AccountOwner {
  user: User | null
  epoch: number
}

export function captureAccountOwner(): AccountOwner {
  return { user: useAuthStore.getState().user, epoch: getAccountEpoch() }
}

/**
 * True while the same signed-in user object is current in the same account
 * epoch, and no other tab has logged out since.
 */
export function isAccountOwner(owner: AccountOwner): boolean {
  return useAuthStore.getState().user === owner.user && isCurrentAccountEpoch(owner.epoch)
}
