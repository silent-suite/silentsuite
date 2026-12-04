import { BILLING_API_URL } from '@/app/lib/config'
import { parseAccountNotice, type AccountNotice } from '@/app/lib/account-notice'
import { fetchWhoami } from '@/app/lib/sync-session-identity'
import type { SessionIdentity } from '@/app/lib/session-scope'

const ADMISSION_KEY = 'silentsuite-desktop-admission'
const REQUEST_TIMEOUT_MS = 15_000
// The sync server issues at most one proof per principal per second.
const FRESH_PROOF_DELAY_MS = 1_100
export const DESKTOP_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

export interface DesktopAdmission {
  server: string
  accountId: string
  rememberDevice: boolean
  validatedAt: number
}

export function desktopServerBase(server: string): string {
  const url = new URL(server)
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid sync server URL')
  }
  // Keep the base path for self-hosted installations behind a reverse proxy.
  return url.href.replace(/\/+$/, '')
}

export function readDesktopAdmission(): DesktopAdmission | null {
  for (const rememberDevice of [false, true]) {
    try {
      const storage = rememberDevice ? localStorage : sessionStorage
      const marker = JSON.parse(storage.getItem(ADMISSION_KEY) ?? 'null') as DesktopAdmission | null
      if (marker && marker.rememberDevice === rememberDevice
        && typeof marker.accountId === 'string' && /^[1-9]\d*$/.test(marker.accountId)
        && Number.isFinite(marker.validatedAt) && marker.validatedAt > 0
        && desktopServerBase(marker.server) === marker.server) return marker
    } catch {
      // An unreadable marker has no admission authority.
    }
  }
  return null
}

export function clearDesktopAdmission(): void {
  for (const name of ['sessionStorage', 'localStorage'] as const) {
    try { window[name].removeItem(ADMISSION_KEY) } catch { /* Best effort. */ }
  }
}

export function markDesktopAdmission(marker: DesktopAdmission): void {
  clearDesktopAdmission()
  try {
    const storage = marker.rememberDevice ? localStorage : sessionStorage
    storage.setItem(ADMISSION_KEY, JSON.stringify(marker))
  } catch {
    // The verified account can still be used for this run.
  }
}

export interface DesktopPrincipal {
  server: string
  token: string
  savedSession: string
  identity: SessionIdentity
  fingerprint: string
}

function requestSignal(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
}

export async function verifyDesktopPrincipal(server: string, savedSession: string, signal: AbortSignal): Promise<DesktopPrincipal | null> {
  const core = await import('@silentsuite/core')
  const account = await core.restoreSession(server, savedSession)
  // The SDK restores the URL embedded in the session, regardless of its argument.
  if (!account.authToken || desktopServerBase(account.serverUrl) !== server) return null

  const identity = await fetchWhoami(server, account.authToken, {
    credentials: 'omit', redirect: 'error', signal: requestSignal(signal),
  })
  const fingerprint = core.getAccountFingerprint(account)
  return identity && fingerprint ? { server, savedSession, token: account.authToken, identity, fingerprint } : null
}

const statuses = new Set(['none', 'trialing', 'active', 'past_due', 'cancelled', 'expired'])
const hostedAccessValues = new Set(['entitled', 'trial_ended', 'unknown'])

export type DesktopSubscription =
  | { kind: 'complete'; status: string; hostedAccess: 'entitled' | 'trial_ended' | 'unknown' | null; readOnly: boolean; notice: AccountNotice | null }
  | { kind: 'unfinished' | 'unavailable' | 'refused' | 'serverUnreachable' | 'superseded' }
  | { kind: 'rateLimited'; retryAt: number }

function retryAt(response: Response): number {
  const now = Date.now()
  const retryAfter = response.headers.get('Retry-After')?.trim()
  if (retryAfter && /^\d+$/.test(retryAfter)) {
    const seconds = Number(retryAfter)
    return Number.isFinite(seconds) ? now + Math.max(seconds, 1) * 1000 : now + 60_000
  }
  const date = retryAfter ? Date.parse(retryAfter) : NaN
  return Number.isFinite(date) ? Math.max(date, now + 1000) : now + 60_000
}

function waitForFreshProof(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, FRESH_PROOF_DELAY_MS)
    signal.addEventListener('abort', finish, { once: true })
  })
}

async function issueStatusProof({ server, token }: DesktopPrincipal, signal: AbortSignal): Promise<string | DesktopSubscription> {
  try {
    const response = await fetch(`${server}/api/v1/billing/status-proof/`, {
      method: 'POST', credentials: 'omit', redirect: 'error',
      headers: { Authorization: `Token ${token}` },
      signal: requestSignal(signal),
    })
    if (response.status === 429) return { kind: 'rateLimited', retryAt: retryAt(response) }
    if (!response.ok) return { kind: 'serverUnreachable' }
    const data = await response.json() as { statusProof?: unknown } | null
    if (typeof data?.statusProof === 'string' && data.statusProof) return data.statusProof
  } catch {
    // A renderer network error cannot identify why the sync server is unreachable.
  }
  return { kind: 'serverUnreachable' }
}

export async function readDesktopSubscription(
  principal: DesktopPrincipal,
  signal: AbortSignal,
  current: () => boolean,
): Promise<DesktopSubscription> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!current()) return { kind: 'superseded' }
    const statusProof = await issueStatusProof(principal, signal)
    if (!current()) return { kind: 'superseded' }
    if (typeof statusProof !== 'string') return statusProof

    let response: Response
    try {
      response = await fetch(`${BILLING_API_URL}/subscription/summary`, {
        method: 'POST', credentials: 'omit', redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contractVersion: 2, statusProof }),
        signal: requestSignal(signal),
      })
    } catch {
      return { kind: 'unavailable' }
    }
    if (response.status === 401 && attempt === 0) {
      await waitForFreshProof(signal)
      continue
    }
    if (response.status === 404) return { kind: 'unfinished' }
    if (response.status === 429) return { kind: 'rateLimited', retryAt: retryAt(response) }
    if (response.status >= 500) return { kind: 'unavailable' }
    if (!response.ok) return { kind: 'refused' }

    const data = await response.json().catch(() => null)
    if (data?.contractVersion !== 2) return { kind: 'refused' }
    if (data.signup === 'incomplete') return { kind: 'unfinished' }
    if (data.signup !== 'complete' || !statuses.has(data.status) || typeof data.readOnly !== 'boolean'
      || (data.hostedAccess !== null && !hostedAccessValues.has(data.hostedAccess))) return { kind: 'refused' }
    return {
      kind: 'complete', status: data.status, hostedAccess: data.hostedAccess,
      readOnly: data.readOnly, notice: parseAccountNotice(data.notice),
    }
  }
  return { kind: 'refused' }
}
