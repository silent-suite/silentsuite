/**
 * A 401 from the sync server outside sign-in means the session token was
 * revoked or expired. The session then ends, keeping the account's local
 * changes sealed with its own key (#1267). The auth store is loaded lazily:
 * the stores that see such errors are imported by it.
 */
import { getAccountEpoch } from './account-epoch'

/** The SDK's answer to a refused session token: a 401 from the sync server. */
export function isSyncSessionRefusal(err: unknown): boolean {
  return (err as { name?: unknown } | null)?.name === 'UnauthorizedError'
}

/** Ends the session after a refusal; false for any other error, or where it does not apply. */
export async function endSessionOnSyncRefusal(err: unknown): Promise<boolean> {
  if (!isSyncSessionRefusal(err)) return false
  // The account the refused request was made for, read before the store loads: a sign-in
  // that lands meanwhile is not ended by this refusal.
  const accountEpoch = getAccountEpoch()
  const { endSessionAfterSyncRefusal, refusedSessionWasReplaced } = await import('@/app/stores/use-auth-store')
  if (await refusedSessionWasReplaced(accountEpoch)) return false
  return endSessionAfterSyncRefusal(accountEpoch)
}
