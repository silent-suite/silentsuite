'use client'

import { create } from 'zustand'
import { resetNoteContactLinks } from '@/app/lib/note-contact-links/trigger'
import { flushSync } from 'react-dom'
import { isSelfHosted, isCustomServer } from '@/app/lib/self-hosted'
import { classifyEndedHistory, parseAccountNotice, type AccountNotice, type EndedHistory } from '@/app/lib/account-notice'
import { logger } from '@/app/lib/logger'
import { BILLING_API_URL, ETEBASE_SERVER_URL } from '@/app/lib/config'
import { COOKIE_MAX_AGE_SELF_HOSTED, COOKIE_MAX_AGE_HOSTED } from '@/app/lib/constants'
import { secureGet, secureSet, secureRemove, secureRemoveIfEqual, secureClear, isStoredSessionRemoved, migrateFromLocalStorage, SESSION_OWNER_KEY } from '@/app/lib/secure-storage'
import { bindTabSession, NAME_STORE_KEYS, TAB_SESSION_KEY, readTabSessionOwner, removePersistentNames, removeTabMaterial, setSessionScope, getSessionScope, readTabSession } from '@/app/lib/session-scope'
import { clearAll as clearLocalDataCache, ensureFingerprint, readMeta as readLocalDataCacheMeta } from '@/app/lib/data-cache'
import { clearAccount as clearAccountOfflineQueue, clearAll as clearOfflineQueue, clearExpiredSessionEnded, clearOtherAccounts as clearOtherAccountsOfflineQueue, getAll as getQueuedRecords, holdQueueForSessionEnd, REPLAY_LOCK_WAIT_MS, type SessionEndHold } from '@/app/lib/offline-queue'
import { deleteExpiredKeptChanges, deleteKeptChanges, KEPT_CHANGES_MS, keepChanges, refreshKeptChanges, reportNotKept, type KeepingAccount } from '@/app/lib/kept-changes'
import type { PageNoteText } from '@/app/stores/use-note-store'
import { showErrorToast } from '@/app/stores/use-toast-store'
import { androidBoundAccount, checkAndroidSession, isAndroidBundle, rememberAndroidLoginFingerprint } from '@/app/lib/android-bundle'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import {
  clearDesktopAdmission, DESKTOP_CHECK_INTERVAL_MS, desktopServerBase, markDesktopAdmission,
  readDesktopAdmission, readDesktopSubscription, verifyDesktopPrincipal,
  type DesktopAdmission, type DesktopPrincipal, type DesktopSubscription,
} from '@/app/lib/desktop-auth'
import { clearScheduledAlarms } from '@/app/lib/notification-alarms'
import { createLoginSessionPersistenceDiagnostics } from '@/app/lib/sync-restore-diagnostics'
import { getSafeErrorDetails } from '@/app/lib/privacy-safe-errors'
import {
  LOGOUT_GENERATION_KEY,
  beginPendingSignOut,
  boundLogoutGeneration,
  captureSessionBoundary,
  ownsPendingSignOut,
  readPendingSignOut,
  retirePendingSignOut,
  readLogoutGeneration,
  writeLogoutGeneration,
  bumpAccountEpoch,
  establishLogoutGeneration,
  getAccountEpoch,
  hasLostLogoutGeneration,
  isCurrentAccountEpoch,
  AccountBoundaryChangedError,
  onLogoutElsewhere,
  releaseLogoutGeneration,
  type PendingSignOut,
} from '@/app/lib/account-epoch'
import type * as EtebaseStoreModule from '@/app/stores/use-etebase-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { BillingResponseError, isBillingProblem, requestSignupPass, startSignupAnnualPayment, type AnnualOffer, type SignupPassAuthority } from '@/app/lib/billing-v2'
import type { OwnerSignupOptions } from '@/app/lib/etebase-auth'

export interface User {
  isAdmin?: boolean
  id: string
  email: string
  planId: string | null
  emailVerified?: boolean
  rememberDevice?: boolean
  /**
   * The Etebase server account id Billing has bound this user to (hosted
   * only), as a canonical decimal string; null or absent while Billing has
   * none recorded; 'malformed' when Billing sent something else (unlock then
   * fails closed).
   */
  etebasePrincipal?: string | null | 'malformed'
  /**
   * Legacy account metadata from the old first-run onboarding flow. The web app
   * no longer shows an onboarding window at startup, but we still hydrate the
   * field for backward compatibility with existing billing API responses.
   */
  onboardedAt?: string | null
}

interface PendingSignup {
  email: string
  serverUrl?: string
  paymentSessionToken?: string
  /** Non-secret request lineage retained only for payment-session recovery. */
  paymentSessionRequestKey?: string
  paymentMethod?: 'stripe' | 'btcpay'
  earlyAdopter?: boolean
  wantsProductUpdates?: boolean
  rememberDevice?: boolean
  paidSignupAttemptId?: string
  noCardProvisionAttemptId?: string
  /** In-memory only; redirect storage must never attest a live session. */
  billingSessionUserId?: string
  sessionBoundary?: () => boolean
  etebaseAccountReady?: boolean
  /** v1 remains readable only for a persisted historical redirect/retry. */
  billingContractVersion?: 1 | 2
  /** Provisioned user data — stored here until the entire signup flow completes. */
  provisionedUser?: {
    id: string
    planId: string | null
    isAdmin: boolean
  }
  /** Subscription status determined during provisioning. */
  provisionedSubscriptionStatus?: string
}

interface SignupResult {
  clientSecret: string | null
  cryptoCheckoutUrl: string | null
  cryptoInvoiceId: string | null
  cryptoInvoiceLookupToken: string | null
  paymentSessionToken: string | null
}

/**
 * Full-navigation continuation data. Deliberately allowlisted: redirect
 * storage must never become a second persistence channel for credentials or
 * provider secrets.
 */
type RedirectPendingSignup = Pick<PendingSignup,
  | 'email'
  | 'serverUrl'
  | 'paymentSessionToken'
  | 'paymentSessionRequestKey'
  | 'paymentMethod'
  | 'earlyAdopter'
  | 'wantsProductUpdates'
  | 'rememberDevice'
  | 'billingContractVersion'
  | 'provisionedUser'
  | 'provisionedSubscriptionStatus'
  | 'etebaseAccountReady'
>

/** Shape of the data persisted to sessionStorage for surviving full-page redirects. */
export interface RedirectSignupState {
  pendingSignup: RedirectPendingSignup
  selectedInterval: 'monthly' | 'annual'
  savedAt: number
}

/** Billing's hosted access evidence on GET /subscription. */
export type HostedAccess = 'entitled' | 'trial_ended' | 'unknown'

/** Closed parser: an absent or unrecognized value is null and never restricts. */
function parseHostedAccess(value: unknown): HostedAccess | null {
  return value === 'entitled' || value === 'trial_ended' || value === 'unknown' ? value : null
}

/** Latest-started account subscription read, shared by fetchSubscription and retryBillingConnection. */
let subscriptionRequestSequence = 0

/** Publishing a different identity clears the previous account's tuple in the same update. */
/**
 * Billing's `etebasePrincipal` (a decimal string; a positive integer is also
 * accepted) as a canonical decimal string. Absent or null: none recorded.
 * Anything else: 'malformed', never treated as none.
 */
export function parseEtebasePrincipal(value: unknown): string | null | 'malformed' {
  if (value === undefined || value === null) return null
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : 'malformed'
  if (typeof value !== 'string' || !/^[0-9]{1,30}$/.test(value)) return 'malformed'
  const canonical = BigInt(value).toString()
  return canonical === '0' ? 'malformed' : canonical
}

function tupleForIdentity(previous: User | null, nextId: string | undefined) {
  return previous?.id === nextId ? {} : { subscriptionStatus: null, hostedAccess: null, ...clearedAccountNotice }
}

/** The informational notice, its expiry claim and the ended wording belong to one account generation. */
const clearedAccountNotice = { accountNotice: null, accountNoticeCheckedAt: null, trialExpiryRefreshClaim: null, endedHistory: null }

/**
 * One expiry refresh for an account generation and trial-end instant. `readSequence` is the
 * subscription read the claim started; `response` is the newest owned GET /subscription body
 * from that read or a later one, so every consumer, however late, can adopt the same result.
 */
export interface TrialExpiryRefreshClaim {
  epoch: number
  userId: string
  trialEndsAt: string
  readSequence: number
  response: unknown
  /** The read meant to settle this claim failed while still owned; an explicit trigger may claim again. */
  failed: boolean
}

/** A visible countdown older than this is re-read when the tab becomes visible again. */
const ACCOUNT_NOTICE_MAX_AGE_MS = 15 * 60 * 1000

interface AuthState {
  user: User | null
  isAuthenticated: boolean
  isLoading: boolean
  error: string | null
  /** Login found a valid encrypted account whose paid signup was never finished. */
  signupUnfinished: boolean
  desktopAuthIssue: DesktopAuthIssue | null
  desktopReadOnly: boolean
  desktopCheckAt: number | null
  checkDesktopAccount: () => Promise<boolean>
  /** Memory only, never a URL: the email typed at login, read once by the signup page. */
  signupPrefillEmail: string | null
  pendingSignup: PendingSignup | null
  /** Checkpoint durability only, never payment or authenticated-session authority. */
  signupRecoveryDurability: 'none' | 'memory-only' | 'persisted'
  /** Published together with hostedAccess as one tuple. */
  subscriptionStatus: string | null
  hostedAccess: HostedAccess | null
  /** Informational only; published by an owned read and cleared on every reset or owned failure. */
  accountNotice: AccountNotice | null
  /** When the current account's notice was last read or a refresh was claimed. */
  accountNoticeCheckedAt: number | null
  /** One expiry refresh per account generation and trial-end instant, shared by every countdown. */
  trialExpiryRefreshClaim: TrialExpiryRefreshClaim | null
  /** Wording only, from the same read as subscriptionStatus: which history the read-only banner names. */
  endedHistory: EndedHistory | null
  isDegraded: () => boolean
  isReadOnly: () => boolean
  canWrite: () => boolean
  prepareSignupDraft: (email: string, wantsProductUpdates?: boolean, rememberDevice?: boolean) => void
  /** Hosted callers pass the live Billing authority used to fetch a signup pass; restored pages have none. */
  createEtebaseAccount: (email: string, password: string, serverUrl?: string, owner?: OwnerSignupOptions, signupAuthority?: SignupPassAuthority) => Promise<void>
  /** Historical signature retained for callers; fresh hosted v1 creation rejects. */
  signup: (planId: string, trialPath: string) => Promise<SignupResult>
  provisionAnnualNoCard: (checkoutIntentToken: string) => Promise<void>
  startAnnualSignupPayment: (checkoutIntentToken: string, provider: 'stripe' | 'btcpay', returnUrl: string, selectedInterval: AnnualOffer['billingInterval']) => Promise<SignupResult>
  /** Clear only this exact authority after Billing proved it terminal/cancelled. */
  clearPendingSignupPaymentRecovery: (identity: PaidSignupRecoveryRelease) => void
  /** Billing released this exact earlier checkout: forget only its local recovery capability. */
  retirePaidSignupRecoveryIdentity: (requestKey: string) => void
  finalizePaidSignup: () => Promise<SignupResult>
  /** Restore only session authority for an already completed signup receipt. */
  recoverCompletedSignupSession: (password?: string) => Promise<void>
  /** Call after the entire signup flow (including payment + vault) to finalize authentication. */
  completeSignup: () => void
  login: (email: string, password: string, serverUrl?: string, rememberDevice?: boolean) => Promise<void>
  unlockEtebaseSession: (email: string, password: string, serverUrl?: string) => Promise<void>
  logout: () => Promise<void>
  invalidateAndroidSession: () => Promise<void>
  refreshSession: () => Promise<boolean>
  restoreSession: () => Promise<void>
  fetchSubscription: () => Promise<void>
  /** Starts the shared refresh once the trial-end instant passes; false if already claimed. */
  claimTrialExpiryRefresh: (trialEndsAt: string) => boolean
  /** Re-reads the notice when the last check is older than 15 minutes. */
  refreshStaleAccountNotice: () => void
  retryBillingConnection: () => Promise<boolean>
  /**
   * Mark the current user as onboarded in legacy account metadata. Kept for
   * compatibility with existing billing API state; the web app no longer uses
   * this as a startup UI gate.
   */
  markOnboarded: () => Promise<boolean>
  setUser: (user: User | null) => void
  clearError: () => void
  /**
   * Persist pendingSignup + billing interval to sessionStorage so the signup
   * flow survives a full-page Stripe 3DS redirect. sessionStorage is scoped to
   * the tab and cleared on close, which is a tighter blast radius than
   * localStorage. The data is also
   * cleared on first read and rejected if older than 2 hours.
   */
  saveSignupStateForRedirect: (selectedInterval: 'monthly' | 'annual') => void
  /**
   * Restore signup state saved before a Stripe 3DS redirect.
   * Returns the saved data and consumes it by default. Pending recovery may
   * retain the sanitized snapshot at its original expiry across document loads.
   * Returns null if no data exists or if it is older than 2 hours.
   */
  restoreSignupStateFromRedirect: (options?: { retainForRecovery: boolean }) => RedirectSignupState | null
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const UTC_TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/
// Runtime-only binding; never serialized into redirect or browser storage.

const REDIRECT_SIGNUP_STATE_KEY = 'silentsuite-signup-redirect-state'
const REDIRECT_SIGNUP_STATE_TTL_MS = 2 * 60 * 60 * 1000

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Keep exactly one authoritative payment-session capability in the redirect
 * snapshot. In particular, never spread `pendingSignup`: future runtime-only
 * fields must not silently become persisted data.
 */
function makeRedirectPendingSignup(pending: PendingSignup): RedirectPendingSignup {
  const redirect: RedirectPendingSignup = { email: pending.email }
  if (typeof pending.serverUrl === 'string') redirect.serverUrl = pending.serverUrl
  if (isNonEmptyString(pending.paymentSessionToken)) redirect.paymentSessionToken = pending.paymentSessionToken
  if (isNonEmptyString(pending.paymentSessionRequestKey)) redirect.paymentSessionRequestKey = pending.paymentSessionRequestKey
  if (pending.paymentMethod === 'stripe' || pending.paymentMethod === 'btcpay') redirect.paymentMethod = pending.paymentMethod
  if (typeof pending.earlyAdopter === 'boolean') redirect.earlyAdopter = pending.earlyAdopter
  if (typeof pending.wantsProductUpdates === 'boolean') redirect.wantsProductUpdates = pending.wantsProductUpdates
  if (typeof pending.rememberDevice === 'boolean') redirect.rememberDevice = pending.rememberDevice
  if (pending.billingContractVersion === 1 || pending.billingContractVersion === 2) redirect.billingContractVersion = pending.billingContractVersion
  const user = pending.provisionedUser
  if (user && isNonEmptyString(user.id) && (typeof user.planId === 'string' || user.planId === null) && typeof user.isAdmin === 'boolean') {
    redirect.provisionedUser = { id: user.id, planId: user.planId, isAdmin: user.isAdmin }
  }
  if (typeof pending.provisionedSubscriptionStatus === 'string') redirect.provisionedSubscriptionStatus = pending.provisionedSubscriptionStatus
  // Not a secret: it only says this browser already created the encrypted account, so a restored page logs in.
  if (pending.etebaseAccountReady === true) redirect.etebaseAccountReady = true
  return redirect
}

function parseRedirectPendingSignup(value: unknown): RedirectPendingSignup | null {
  if (!isRecord(value) || !isNonEmptyString(value.email) || !isNonEmptyString(value.paymentSessionToken)) return null
  const redirect: RedirectPendingSignup = { email: value.email, paymentSessionToken: value.paymentSessionToken }
  if (typeof value.serverUrl === 'string') redirect.serverUrl = value.serverUrl
  if (isNonEmptyString(value.paymentSessionRequestKey)) redirect.paymentSessionRequestKey = value.paymentSessionRequestKey
  if (value.paymentMethod === 'stripe' || value.paymentMethod === 'btcpay') redirect.paymentMethod = value.paymentMethod
  if (typeof value.earlyAdopter === 'boolean') redirect.earlyAdopter = value.earlyAdopter
  if (typeof value.wantsProductUpdates === 'boolean') redirect.wantsProductUpdates = value.wantsProductUpdates
  if (typeof value.rememberDevice === 'boolean') redirect.rememberDevice = value.rememberDevice
  if (value.billingContractVersion === 1 || value.billingContractVersion === 2) redirect.billingContractVersion = value.billingContractVersion
  const user = value.provisionedUser
  if (isRecord(user) && isNonEmptyString(user.id) && (typeof user.planId === 'string' || user.planId === null) && typeof user.isAdmin === 'boolean') {
    redirect.provisionedUser = { id: user.id, planId: user.planId, isAdmin: user.isAdmin }
  }
  if (typeof value.provisionedSubscriptionStatus === 'string') redirect.provisionedSubscriptionStatus = value.provisionedSubscriptionStatus
  if (value.etebaseAccountReady === true) redirect.etebaseAccountReady = true
  return redirect
}

/** One tab-local checkpoint lifecycle, independent of React mount ordering.
 * savedAt is the immutable issuance time (expiry = savedAt + TTL), not a last-write time.
 * A receipt is continuation data only: no passwords or session attestation enter storage.
 */
class SignupRedirectCheckpoint {
  private current: RedirectSignupState | null = null

  private same(a: RedirectPendingSignup, b: RedirectPendingSignup) {
    return a.email === b.email && a.serverUrl === b.serverUrl
      && a.paymentSessionToken === b.paymentSessionToken
      && a.paymentSessionRequestKey === b.paymentSessionRequestKey
      && a.billingContractVersion === b.billingContractVersion
  }

  private read(): RedirectSignupState | null {
    try {
      const raw = sessionStorage.getItem(REDIRECT_SIGNUP_STATE_KEY)
      if (!raw) return null
      const value: unknown = JSON.parse(raw)
      if (!isRecord(value) || (value.selectedInterval !== 'monthly' && value.selectedInterval !== 'annual')
        || typeof value.savedAt !== 'number' || !Number.isFinite(value.savedAt)) return null
      const pendingSignup = parseRedirectPendingSignup(value.pendingSignup)
      return pendingSignup ? { pendingSignup, selectedInterval: value.selectedInterval, savedAt: value.savedAt } : null
    } catch { return null }
  }

  private live(data: RedirectSignupState) {
    const age = Date.now() - data.savedAt
    return age >= 0 && age < REDIRECT_SIGNUP_STATE_TTL_MS
  }

  private publishDurability(status: AuthState['signupRecoveryDurability']) {
    if (useAuthStore.getState().signupRecoveryDurability !== status) {
      useAuthStore.setState({ signupRecoveryDurability: status })
    }
  }

  resetMemory() {
    this.current = null
    this.publishDurability('none')
  }

  clear(publishDurability = true) {
    this.current = null
    if (publishDurability) this.publishDurability('none')
    try { sessionStorage.removeItem(REDIRECT_SIGNUP_STATE_KEY) } catch { /* Unavailable storage cannot block logout/completion. */ }
  }

  save(pending: PendingSignup, selectedInterval?: 'monthly' | 'annual') {
    if (pending === this.current?.pendingSignup) {
      if (!this.live(this.current)) this.publishDurability('memory-only')
      return
    }
    const stored = this.read()
    const previous = this.current && this.same(this.current.pendingSignup, pending) ? this.current
      : stored && this.same(stored.pendingSignup, pending) ? stored : null
    // Store publication only updates an existing matching checkpoint. Explicit
    // redirect preparation may create one for a genuinely different attempt.
    if (!previous && !selectedInterval) {
      this.publishDurability('none')
      return
    }
    const next = makeRedirectPendingSignup(pending)
    if (previous?.pendingSignup.provisionedUser
      && (!next.provisionedUser || next.provisionedUser.id !== previous.pendingSignup.provisionedUser.id)) {
      // Never downgrade or cross-bind a completed receipt on a stale publication.
      next.provisionedUser = previous.pendingSignup.provisionedUser
      next.provisionedSubscriptionStatus = previous.pendingSignup.provisionedSubscriptionStatus
    }
    // An account once created stays created for this attempt.
    if (previous?.pendingSignup.etebaseAccountReady) next.etebaseAccountReady = true
    const data: RedirectSignupState = {
      pendingSignup: next,
      selectedInterval: previous?.selectedInterval ?? selectedInterval ?? 'annual',
      savedAt: previous?.savedAt ?? Date.now(),
    }
    this.current = data
    if (!this.live(data)) {
      // Expired runtime state must not mint a fresh lifetime or claim durability.
      this.publishDurability('memory-only')
      return
    }
    let durability: AuthState['signupRecoveryDurability'] = 'persisted'
    try {
      sessionStorage.setItem(REDIRECT_SIGNUP_STATE_KEY, JSON.stringify(data))
    } catch {
      // Do not leave a known stale pre-completion capability promising safe Back.
      // The latest receipt and original lifetime remain in memory for a later retry.
      durability = 'memory-only'
      try { sessionStorage.removeItem(REDIRECT_SIGNUP_STATE_KEY) } catch { /* best effort */ }
    }
    // Publish outside the storage exception boundary and before finalization
    // continues to its fallible session exchange, independent of React effects.
    this.publishDurability(durability)
  }

  /** Clear only a checkpoint that carries this exact payment recovery key. */
  clearIfRequestKey(requestKey: string) {
    const stored = this.read()
    if (this.current?.pendingSignup.paymentSessionRequestKey === requestKey
      || stored?.pendingSignup.paymentSessionRequestKey === requestKey) this.clear()
  }

  restore(retain: boolean): RedirectSignupState | null {
    const data = this.read()
    if (!data || !this.live(data)) {
      // Discard persistence without erasing an in-memory attempt's original lifetime.
      this.current ??= data
      try { sessionStorage.removeItem(REDIRECT_SIGNUP_STATE_KEY) } catch { /* best effort */ }
      return null
    }
    this.current = data
    // Retention needs no rewrite: quota failures must not destroy a readable receipt.
    if (!retain) {
      try { sessionStorage.removeItem(REDIRECT_SIGNUP_STATE_KEY) } catch { /* best effort */ }
    }
    return data
  }
}

const signupRedirectCheckpoint = new SignupRedirectCheckpoint()

function isUtcTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !UTC_TIMESTAMP.test(value)) return false
  const parsed = new Date(value)
  // Date parsing alone normalizes impossible dates (February 30, hour 24).
  // Accept exactly the two forms emitted by Billing's Date.toISOString serializer.
  if (!Number.isFinite(parsed.getTime())) return false
  return parsed.toISOString() === (value.includes('.') ? value : value.replace('Z', '.000Z'))
}

function isExactNoCardProvision(value: unknown, email: string): value is {
  contractVersion: 2
  id: string
  email: string
  provisioningStatus: 'trialing_no_card'
  emailVerified: true
  earlyAdopter: boolean
  rememberDevice: boolean
  clientSecret: null
  cryptoCheckoutUrl: null
  cryptoInvoiceId: null
  cryptoInvoiceLookupToken: null
  createdAt: string
} {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const data = value as Record<string, unknown>
  const expected = ['clientSecret', 'contractVersion', 'createdAt', 'cryptoCheckoutUrl', 'cryptoInvoiceId', 'cryptoInvoiceLookupToken', 'earlyAdopter', 'email', 'emailVerified', 'id', 'provisioningStatus', 'rememberDevice']
  const keys = Object.keys(data).sort()
  return keys.length === expected.length
    && keys.every((key, index) => key === expected[index])
    && data.contractVersion === 2
    && typeof data.id === 'string' && UUID.test(data.id)
    && data.email === email
    && data.provisioningStatus === 'trialing_no_card'
    && data.emailVerified === true
    && typeof data.earlyAdopter === 'boolean'
    && typeof data.rememberDevice === 'boolean'
    && data.clientSecret === null
    && data.cryptoCheckoutUrl === null
    && data.cryptoInvoiceId === null
    && data.cryptoInvoiceLookupToken === null
    && isUtcTimestamp(data.createdAt)
}

function isExactV2PaidFinalization(value: unknown, email: string): value is {
  contractVersion: 2
  id: string
  email: string
  planId: 'early_annual' | 'standard_annual'
  provisioningStatus: string
  emailVerified: true
  isAdmin: boolean
  earlyAdopter: boolean
  rememberDevice: boolean
  createdAt: string
  clientSecret: null
  cryptoCheckoutUrl: null
  cryptoInvoiceId: null
  cryptoInvoiceLookupToken: null
} {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const data = value as Record<string, unknown>
  const expected = ['clientSecret', 'contractVersion', 'createdAt', 'cryptoCheckoutUrl', 'cryptoInvoiceId', 'cryptoInvoiceLookupToken', 'earlyAdopter', 'email', 'emailVerified', 'id', 'isAdmin', 'planId', 'provisioningStatus', 'rememberDevice']
  const keys = Object.keys(data).sort()
  return keys.length === expected.length
    && keys.every((key, index) => key === expected[index])
    && data.contractVersion === 2
    && typeof data.id === 'string' && UUID.test(data.id)
    && data.email === email
    && (data.planId === 'early_annual' || data.planId === 'standard_annual')
    && typeof data.provisioningStatus === 'string'
    && data.emailVerified === true
    && typeof data.isAdmin === 'boolean'
    && typeof data.earlyAdopter === 'boolean'
    && typeof data.rememberDevice === 'boolean'
    && isUtcTimestamp(data.createdAt)
    && data.clientSecret === null
    && data.cryptoCheckoutUrl === null
    && data.cryptoInvoiceId === null
    && data.cryptoInvoiceLookupToken === null
}


const HOSTED_VALIDATION_SESSION_KEY = 'silentsuite-hosted-validation-session'
const HOSTED_VALIDATION_REMEMBERED_KEY = 'silentsuite-hosted-validation-remembered'
const HOSTED_REMEMBERED_MARKER_TTL_MS = 7 * 24 * 60 * 60 * 1000
const HOSTED_ACTIVE_TABS_KEY = 'silentsuite-hosted-validation-active-tabs'
const HOSTED_TAB_ID_KEY = 'silentsuite-hosted-tab-id'
const HOSTED_VALIDATION_INITIALIZED_KEY = 'silentsuite-hosted-validation-initialized'
const HOSTED_AUTH_INVALIDATED_KEY = 'silentsuite-hosted-auth-invalidated'
const HOSTED_ACTIVE_TAB_TTL_MS = 15_000
const HOSTED_ACTIVE_TAB_HEARTBEAT_MS = 5_000
const HOSTED_ACTIVE_TAB_BROADCAST = 'silentsuite-hosted-session-tabs'
const HOSTED_ACTIVE_TAB_PING_TIMEOUT_MS = 1000

const SIGNUP_UNFINISHED_MESSAGE = "Your signup isn't finished, so there's no active account for this email yet. Continue signup to choose how to pay."
const SIGNUP_NEEDS_SUPPORT_MESSAGE = 'This account needs a manual check before it can open. Email support@silentsuite.io.'
const AUTH_RATE_LIMIT_MESSAGE =
  'Too many sign-in attempts. Please wait a few minutes before trying again. Your encrypted data is safe.'
const AUTH_TEMPORARY_UNAVAILABLE_MESSAGE =
  'Sign-in is temporarily unavailable. Please wait a minute and try again. Your encrypted data is safe.'

export const AUTH_REFRESH_RETRY_MESSAGE =
  'Your session could not be confirmed. Please retry restoring your session. Your encrypted data is safe.'

function refreshRetryDelayMs(value: string | null): number {
  const fallback = 1_000
  if (!value) return fallback
  const raw = value.trim()
  if (!raw) return fallback

  let delay: number
  if (/^\d+$/.test(raw)) {
    delay = Number(raw) * 1_000
  } else {
    // Reject signed/fractional numeric values rather than Date.parse's
    // permissive interpretation of them as calendar dates.
    if (/^[+-]?\d/.test(raw)) return fallback
    const deadline = Date.parse(raw)
    if (!Number.isFinite(deadline)) return fallback
    delay = deadline - Date.now()
  }

  if (!Number.isFinite(delay)) return fallback
  return Math.min(2_000, Math.max(250, delay))
}

// How long one session refresh or subscription read may take, body read
// included, in hosted restore, subscription reads and the billing-unavailable
// retry. A network that accepts a request and never answers would otherwise
// keep the caller, and the startup spinner, waiting forever. The abort makes
// fetch, or the body read, reject as a dropped connection does, and the caller
// handles it as one, except that restore skips its sign-out cleanup after a
// timeout; a server answer within the limit is unchanged.
const BILLING_REQUEST_TIMEOUT_MS = 5_000

/** Aborts `signal` after BILLING_REQUEST_TIMEOUT_MS unless `end()` runs first. `end()` is idempotent. */
function billingRequestDeadline(): { signal: AbortSignal; end: () => void } {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new DOMException('Billing did not answer in time', 'TimeoutError'))
  }, BILLING_REQUEST_TIMEOUT_MS)
  return { signal: controller.signal, end: () => clearTimeout(timer) }
}

const PAID_SIGNUP_RECOVERY_KEY = 'silentsuite-paid-signup-recovery'
const RECOVERY_SECRET_BYTES = 32

interface PaidSignupRecoveryIdentity {
  scope: string
  requestKey: string
  recoverySecret: string
}

/**
 * An explicit released receipt is proof for exactly one capability.
 * Carry all of its bindings into the store so a stale tab can never erase a
 * same-email replacement that has since been created.
 */
interface PaidSignupRecoveryRelease {
  email: string
  requestKey: string
  recoverySecret: string
  wantsProductUpdates?: boolean
  rememberDevice?: boolean
}

interface PaidSignupRecoveryRegistry {
  version: 1
  identities: Record<string, PaidSignupRecoveryIdentity>
}

let inMemoryPaidSignupRecoveryRegistry: PaidSignupRecoveryRegistry = { version: 1, identities: {} }
let paidSignupStorageWriteUnavailable = false

function paidSignupRecoveryScope(
  email: string,
  wantsProductUpdates?: boolean,
  rememberDevice?: boolean,
): string {
  return JSON.stringify({
    email: email.trim().toLowerCase(),
    contractVersion: 2,
    wantsProductUpdates: wantsProductUpdates !== false,
    rememberDevice: rememberDevice === true,
  })
}

function isPaidSignupRecoveryIdentity(
  value: unknown,
  scope: string,
): value is PaidSignupRecoveryIdentity {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<PaidSignupRecoveryIdentity>
  return candidate.scope === scope
    && typeof candidate.requestKey === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(candidate.requestKey)
    && typeof candidate.recoverySecret === 'string'
    && /^[A-Za-z0-9_-]{43}$/.test(candidate.recoverySecret)
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index])
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function readPaidSignupRecoveryRegistry(): PaidSignupRecoveryRegistry {
  if (typeof window === 'undefined') return inMemoryPaidSignupRecoveryRegistry
  try {
    const raw = sessionStorage.getItem(PAID_SIGNUP_RECOVERY_KEY)
    if (!raw) {
      if (paidSignupStorageWriteUnavailable) return inMemoryPaidSignupRecoveryRegistry
      inMemoryPaidSignupRecoveryRegistry = { version: 1, identities: {} }
      return inMemoryPaidSignupRecoveryRegistry
    }
    // A failed write means persisted data may be stale in either direction:
    // it may lack a newly created capability or retain one that was cleared.
    // The complete desired in-memory registry is authoritative until a later
    // write succeeds.
    if (paidSignupStorageWriteUnavailable) return inMemoryPaidSignupRecoveryRegistry
    const parsed = JSON.parse(raw) as Partial<PaidSignupRecoveryRegistry>
    if (parsed.version !== 1 || !parsed.identities || typeof parsed.identities !== 'object') {
      sessionStorage.removeItem(PAID_SIGNUP_RECOVERY_KEY)
      return { version: 1, identities: {} }
    }
    const persistedIdentities = Object.fromEntries(
      Object.entries(parsed.identities).filter(([scope, identity]) => isPaidSignupRecoveryIdentity(identity, scope)),
    )
    const identities = persistedIdentities
    return { version: 1, identities }
  } catch {
    return inMemoryPaidSignupRecoveryRegistry
  }
}

function writePaidSignupRecoveryRegistry(registry: PaidSignupRecoveryRegistry) {
  inMemoryPaidSignupRecoveryRegistry = registry
  if (typeof window === 'undefined') return
  try {
    if (Object.keys(registry.identities).length === 0) {
      sessionStorage.removeItem(PAID_SIGNUP_RECOVERY_KEY)
    } else {
      sessionStorage.setItem(PAID_SIGNUP_RECOVERY_KEY, JSON.stringify(registry))
    }
    paidSignupStorageWriteUnavailable = false
  } catch {
    paidSignupStorageWriteUnavailable = true
    // The in-memory registry still coordinates retries during this page load.
  }
}

function getOrCreatePaidSignupRecoveryIdentity(scope: string): PaidSignupRecoveryIdentity {
  const registry = readPaidSignupRecoveryRegistry()
  const stored = registry.identities[scope]
  if (isPaidSignupRecoveryIdentity(stored, scope)) return stored

  const randomBytes = new Uint8Array(RECOVERY_SECRET_BYTES)
  crypto.getRandomValues(randomBytes)
  const identity: PaidSignupRecoveryIdentity = {
    scope,
    requestKey: crypto.randomUUID(),
    recoverySecret: encodeBase64Url(randomBytes),
  }
  registry.identities[scope] = identity
  // Capabilities survive same-tab reloads and scope changes after response
  // loss, but never receive localStorage's cross-tab or long-lived persistence.
  writePaidSignupRecoveryRegistry(registry)
  return identity
}

function releaseExactPaidSignupRecoveryIdentity(release: PaidSignupRecoveryRelease): boolean {
  const scope = paidSignupRecoveryScope(release.email, release.wantsProductUpdates, release.rememberDevice)
  if (!isPaidSignupRecoveryIdentity({ scope, requestKey: release.requestKey, recoverySecret: release.recoverySecret }, scope)) {
    return false
  }
  const registry = readPaidSignupRecoveryRegistry()
  const stored = registry.identities[scope]
  // Absence is safe to release: the caller still holds the same visible
  // capability. A different valid identity means a newer checkout has won.
  if (stored && (stored.requestKey !== release.requestKey || stored.recoverySecret !== release.recoverySecret)) return false
  if (stored) {
    delete registry.identities[scope]
    writePaidSignupRecoveryRegistry(registry)
  }
  return true
}

/** Remove the scope's identity only while it is still exactly this pair. */
function retireExactPaidSignupRecoveryIdentity(scope: string, identity: PaidSignupRecoveryIdentity): boolean {
  const registry = readPaidSignupRecoveryRegistry()
  const stored = registry.identities[scope]
  if (!stored || stored.requestKey !== identity.requestKey || stored.recoverySecret !== identity.recoverySecret) return false
  delete registry.identities[scope]
  writePaidSignupRecoveryRegistry(registry)
  return true
}

function clearPaidSignupRecoveryIdentity(expectedRequestKey?: string) {
  if (!expectedRequestKey) {
    writePaidSignupRecoveryRegistry({ version: 1, identities: {} })
    return
  }
  const registry = readPaidSignupRecoveryRegistry()
  for (const [scope, identity] of Object.entries(registry.identities)) {
    if (identity.requestKey === expectedRequestKey) delete registry.identities[scope]
  }
  writePaidSignupRecoveryRegistry(registry)
}

const DEFINITIVE_PAID_SIGNUP_CONFLICTS = new Set([
  'account-exists',
  'payment-intent-conflict',
  'payment-already-confirmed',
])

function paidSignupProblemCode(problem: unknown): string | null {
  if (!problem || typeof problem !== 'object') return null
  const candidate = problem as { code?: unknown, type?: unknown }
  if (typeof candidate.code === 'string') return candidate.code
  if (typeof candidate.type !== 'string') return null
  return candidate.type.split('/').filter(Boolean).at(-1) ?? null
}

function isDefinitivePaidSignupFailure(status: number, problem: unknown): boolean {
  if (status === 408 || status === 429 || status >= 500) return false
  if (status === 409) {
    const code = paidSignupProblemCode(problem)
    return code !== null && DEFINITIVE_PAID_SIGNUP_CONFLICTS.has(code)
  }
  return status >= 400 && status < 500
}

let hostedActiveTabHeartbeat: number | null = null
let hostedActiveTabUnloadHooked = false

interface HostedValidationMarker {
  userId: string
  rememberDevice: boolean
  validatedAt: number
}

interface HostedActiveTabMarker {
  userId: string
  validatedAt: number
}

function getHostedTabId(): string | null {
  if (typeof window === 'undefined') return null
  try {
    let tabId = sessionStorage.getItem(HOSTED_TAB_ID_KEY)
    if (!tabId) {
      tabId = `tab-${Date.now()}-${Math.random().toString(36).slice(2)}`
      sessionStorage.setItem(HOSTED_TAB_ID_KEY, tabId)
    }
    return tabId
  } catch {
    return null
  }
}

function readHostedActiveTabs(): Record<string, HostedActiveTabMarker> {
  if (typeof window === 'undefined') return {}
  try {
    const raw = localStorage.getItem(HOSTED_ACTIVE_TABS_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, HostedActiveTabMarker>
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeHostedActiveTabs(tabs: Record<string, HostedActiveTabMarker>) {
  if (typeof window === 'undefined') return
  try {
    localStorage.setItem(HOSTED_ACTIVE_TABS_KEY, JSON.stringify(tabs))
  } catch (err) {
    logger.warn('[auth-store] Failed to write hosted active-tab marker:', err)
  }
}

function pruneHostedActiveTabs(now = Date.now()): Record<string, HostedActiveTabMarker> {
  const tabs = readHostedActiveTabs()
  let changed = false
  for (const [tabId, marker] of Object.entries(tabs)) {
    if (!marker?.userId || now - marker.validatedAt > HOSTED_ACTIVE_TAB_TTL_MS) {
      delete tabs[tabId]
      changed = true
    }
  }
  if (changed) writeHostedActiveTabs(tabs)
  return tabs
}

function markHostedActiveTab(userId: string) {
  const tabId = getHostedTabId()
  if (!tabId || !userId) return
  const tabs = pruneHostedActiveTabs()
  tabs[tabId] = { userId, validatedAt: Date.now() }
  writeHostedActiveTabs(tabs)
}

function readOtherActiveHostedSessionTab(userId?: string): HostedActiveTabMarker | null {
  const tabId = getHostedTabId()
  if (!tabId) return null
  const tabs = pruneHostedActiveTabs()
  const match = Object.entries(tabs).find(([id, marker]) => {
    return id !== tabId && (!userId || marker.userId === userId)
  })
  return match?.[1] ?? null
}

function hasOtherActiveHostedSessionTab(userId: string): boolean {
  return !!readOtherActiveHostedSessionTab(userId)
}

async function hasLiveOtherHostedSessionTab(userId: string): Promise<boolean> {
  if (typeof window === 'undefined') return false
  if (typeof window.BroadcastChannel !== 'function') return hasOtherActiveHostedSessionTab(userId)

  try {
    return await new Promise<boolean>((resolve) => {
      const channel = new window.BroadcastChannel(HOSTED_ACTIVE_TAB_BROADCAST)
      const timer = window.setTimeout(() => {
        channel.close()
        resolve(hasOtherActiveHostedSessionTab(userId))
      }, HOSTED_ACTIVE_TAB_PING_TIMEOUT_MS)
      channel.addEventListener('message', (event) => {
        if (event.data?.type !== 'pong' || event.data?.userId !== userId) return
        window.clearTimeout(timer)
        channel.close()
        resolve(true)
      })
      channel.postMessage({ type: 'ping', userId, tabId: getHostedTabId() })
    })
  } catch {
    return hasOtherActiveHostedSessionTab(userId)
  }
}

function stopHostedActiveTabHeartbeat() {
  if (hostedActiveTabHeartbeat) {
    clearInterval(hostedActiveTabHeartbeat)
    hostedActiveTabHeartbeat = null
  }
}

function startHostedActiveTabHeartbeat(userId: string) {
  if (typeof window === 'undefined' || !userId) return
  markHostedActiveTab(userId)
  stopHostedActiveTabHeartbeat()
  hostedActiveTabHeartbeat = window.setInterval(() => markHostedActiveTab(userId), HOSTED_ACTIVE_TAB_HEARTBEAT_MS)
  if (!hostedActiveTabUnloadHooked) {
    hostedActiveTabUnloadHooked = true
    window.addEventListener('pagehide', clearCurrentHostedActiveTab)
    window.addEventListener('beforeunload', clearCurrentHostedActiveTab)
    if (typeof window.BroadcastChannel === 'function') {
      try {
        const channel = new window.BroadcastChannel(HOSTED_ACTIVE_TAB_BROADCAST)
        channel.addEventListener('message', (event) => {
          const current = readHostedValidationMarker()
          if (!current || current.rememberDevice !== false) return
          if (event.data?.type !== 'ping' || event.data?.userId !== current.userId) return
          channel.postMessage({ type: 'pong', userId: current.userId, tabId: getHostedTabId() })
        })
      } catch {
        // Fall back to the local active-tab TTL marker when BroadcastChannel is unavailable.
      }
    }
  }
}

function clearCurrentHostedActiveTab() {
  const tabId = getHostedTabId()
  if (!tabId) return
  const tabs = readHostedActiveTabs()
  if (tabs[tabId]) {
    delete tabs[tabId]
    writeHostedActiveTabs(tabs)
  }
}

/**
 * Whether the Etebase session may be stored on this device before Billing has
 * answered. Self-hosted and custom servers offer no choice and keep it; a hosted
 * session stays in the tab until Billing confirms the device as remembered.
 */
function keepsSessionOnDevice(serverUrl: string | undefined, confirmedRememberDevice: boolean | undefined): boolean {
  return isSelfHosted || isCustomServer(serverUrl) || confirmedRememberDevice === true
}

type SessionOutcome =
  // owner: the Billing user a hosted stored session must belong to; absent for self-hosted.
  | { kind: 'device'; owner?: string }
  | { kind: 'tab'; owner: string }
  | { kind: 'untrusted-tab' }
  | { kind: 'signed-out' }

/**
 * Decides this tab's session scope before an identity is published, so every
 * later read comes only from the permitted place (session-scope.ts):
 * - 'device': self-hosted or a Billing-confirmed remembered device. Any tab
 *   copy belongs to an earlier sign-in and is removed.
 * - 'tab': hosted, not remembered, and this tab's own marker matches `owner`.
 *   The copy is kept only if it was confirmed for that same user; any logout
 *   since it was written has already voided it.
 * - 'untrusted-tab': not remembered, but this tab has no matching marker; its
 *   copy is removed and the unlock banner asks for the password.
 * - 'signed-out': nothing may be read.
 * Synchronous: it only changes this tab's own material.
 */
function settleSessionMaterial(outcome: SessionOutcome): void {
  if (outcome.kind === 'tab') {
    if (readTabSessionOwner() !== outcome.owner) removeTabMaterial()
    setSessionScope('tab')
    return
  }
  removeTabMaterial()
  if (outcome.kind === 'device') setSessionScope('device', outcome.owner ?? null)
  else setSessionScope(outcome.kind === 'signed-out' ? null : 'tab')
}

/**
 * A hosted, remembered restore may read only a durable copy saved for the user
 * Billing just confirmed. A copy saved for someone else, or by an older version
 * that recorded no owner, is deleted (only while unchanged), so the unlock
 * banner asks for the password instead of opening another account.
 */
async function dropForeignStoredSession(ownerId: string, current: () => boolean): Promise<void> {
  try {
    const stored = await secureGet('etebase_session', { storedOnly: true })
    if (!current() || !stored) return
    if (await secureGet(SESSION_OWNER_KEY) === ownerId || !current()) return
    await secureRemoveIfEqual('etebase_session', stored, { storedOnly: true, current })
  } catch (err) {
    logger.warn('[auth-store] Failed to check the stored session owner:', getSafeErrorDetails(err))
  }
}

/**
 * Cleanup authority, separate from the read scope: only after Billing has just
 * confirmed that this browser's hosted session is not remembered may older
 * durable material go. Older versions kept a copy of such sessions, and a
 * previous account's names may still be in localStorage. The session copy is
 * deleted only if still equal to the value read here, so a write that lands
 * after this read survives; reads never use it either way (secureGet).
 */
async function dropDurableMaterialAfterConfirmedTabOnly(current: () => boolean): Promise<void> {
  if (!current()) return
  removePersistentNames()
  try {
    const stored = await secureGet('etebase_session', { storedOnly: true })
    if (stored && current()) await secureRemoveIfEqual('etebase_session', stored, { storedOnly: true, current })
  } catch (err) {
    // Best effort: reads never use the durable copy here, and the next
    // confirmed restore tries again. A failed cleanup never blocks sign-in.
    logger.warn('[auth-store] Failed to remove an older stored session:', getSafeErrorDetails(err))
  }
}

function clearHostedValidationMarkers() {
  if (typeof window === 'undefined') return
  try {
    sessionStorage.removeItem(HOSTED_VALIDATION_SESSION_KEY)
    localStorage.removeItem(HOSTED_VALIDATION_REMEMBERED_KEY)
    localStorage.removeItem(HOSTED_ACTIVE_TABS_KEY)
    localStorage.removeItem(HOSTED_VALIDATION_INITIALIZED_KEY)
    stopHostedActiveTabHeartbeat()
  } catch (err) {
    logger.warn('[auth-store] Failed to clear hosted validation markers:', err)
  }
}

/**
 * Etebase rejects an unknown user ("User not found") and a wrong password
 * ("Wrong password for user.") with the same UnauthorizedError (HTTP 401).
 * Both get one message, so the form never says which accounts exist.
 */
function isWrongCredentials(err: Error, raw: string): boolean {
  return err.name === 'UnauthorizedError'
    || raw.includes('unauthorized') || raw.includes('401')
    || raw.includes('wrong password') || raw.includes('user not found')
}

function authErrorMessage(err: unknown): string {
  if (!(err instanceof Error)) return 'Login failed'
  const raw = err.message.toLowerCase()
  if (isWrongCredentials(err, raw)) return 'Invalid email or password. Please try again.'
  if (raw.includes('not found') || raw.includes('404')) return 'No account found with this email. Please sign up first.'
  if (raw.includes('429') || raw.includes('too many') || raw.includes('rate limit') || raw.includes('throttl')) {
    return AUTH_RATE_LIMIT_MESSAGE
  }
  if (raw.includes('fetch') || raw.includes('network') || raw.includes('timeout') || raw.includes('timed out')) {
    return AUTH_TEMPORARY_UNAVAILABLE_MESSAGE
  }
  return 'Login failed. Please try again.'
}

function markHostedValidation(userId: string, rememberDevice: boolean) {
  if (typeof window === 'undefined' || !userId) return
  const marker: HostedValidationMarker = { userId, rememberDevice, validatedAt: Date.now() }
  try {
    if (rememberDevice) {
      localStorage.removeItem(HOSTED_AUTH_INVALIDATED_KEY)
      localStorage.setItem(HOSTED_VALIDATION_REMEMBERED_KEY, JSON.stringify(marker))
      sessionStorage.removeItem(HOSTED_VALIDATION_SESSION_KEY)
      clearCurrentHostedActiveTab()
      stopHostedActiveTabHeartbeat()
    } else {
      localStorage.removeItem(HOSTED_AUTH_INVALIDATED_KEY)
      sessionStorage.setItem(HOSTED_VALIDATION_SESSION_KEY, JSON.stringify(marker))
      localStorage.removeItem(HOSTED_VALIDATION_REMEMBERED_KEY)
      startHostedActiveTabHeartbeat(userId)
    }
    localStorage.setItem(HOSTED_VALIDATION_INITIALIZED_KEY, 'true')
  } catch (err) {
    logger.warn('[auth-store] Failed to write hosted validation marker:', err)
  }
}

function readHostedValidationMarker(): HostedValidationMarker | null {
  if (typeof window === 'undefined') return null
  try {
    const sessionRaw = sessionStorage.getItem(HOSTED_VALIDATION_SESSION_KEY)
    if (sessionRaw) {
      const marker = JSON.parse(sessionRaw) as HostedValidationMarker
      if (marker.userId && marker.rememberDevice === false) return marker
    }
    const rememberedRaw = localStorage.getItem(HOSTED_VALIDATION_REMEMBERED_KEY)
    if (!rememberedRaw) return null
    const marker = JSON.parse(rememberedRaw) as HostedValidationMarker
    if (!marker.userId || marker.rememberDevice !== true) return null
    if (Date.now() - marker.validatedAt > HOSTED_REMEMBERED_MARKER_TTL_MS) {
      localStorage.removeItem(HOSTED_VALIDATION_REMEMBERED_KEY)
      return null
    }
    return marker
  } catch (err) {
    logger.warn('[auth-store] Failed to read hosted validation marker:', err)
    clearHostedValidationMarkers()
    return null
  }
}

/** Invalidation held by one account-boundary operation. `epoch` is only ever a
 * token this operation's own bump produced, never an epoch observed later. */
interface AccountBoundaryOwner {
  epoch: number
  etebaseDestroyed: boolean
}

function destroyEtebaseFor(owner: AccountBoundaryOwner, etebase: typeof EtebaseStoreModule) {
  try {
    owner.epoch = etebase.useEtebaseStore.getState().destroy()
    owner.etebaseDestroyed = true
  } catch (err) {
    if (err instanceof etebase.EtebaseTeardownError) owner.epoch = err.epoch
    throw err
  }
}

/** Resolves false when `current` reports another operation now owns the boundary. */
async function resetInMemoryAccountState(
  reason: 'login' | 'logout' | 'invalid-hosted-auth',
  current: () => boolean = () => true,
  owner: AccountBoundaryOwner = { epoch: 0, etebaseDestroyed: false },
): Promise<boolean> {
  // Invalidate every account-scoped async publisher before clearing snapshots.
  owner.epoch = bumpAccountEpoch()
  // What a session end could not keep is told on the sign-in page until the next sign-in or Log out.
  if (reason !== 'invalid-hosted-auth') reportNotKept(null)
  resetNoteContactLinks()
  owner.etebaseDestroyed = false
  try {
    const [
      { useCalendarStore },
      { useTaskStore },
      { useContactStore, resetContactLifecycle },
      { useCalendarListStore },
      { useTaskListStore },
      { useContactListStore },
      { useNoteStore, resetNoteLifecycle },
      { useNotebookStore },
      { useLabelSuggestionsStore },
      { useLabelColorStore },
      { usePreferencesStore },
      { usePreferencesSyncStore },
      etebase,
    ] = await Promise.all([
      import('@/app/stores/use-calendar-store'),
      import('@/app/stores/use-task-store'),
      import('@/app/stores/use-contact-store'),
      import('@/app/stores/use-calendar-list-store'),
      import('@/app/stores/use-task-list-store'),
      import('@/app/stores/use-contact-list-store'),
      import('@/app/stores/use-note-store'),
      import('@/app/stores/use-notebook-store'),
      import('@/app/stores/use-label-suggestions-store'),
      import('@/app/stores/use-label-color-store'),
      import('@/app/stores/use-preferences-store'),
      import('@/app/stores/use-preferences-sync-store'),
      import('@/app/stores/use-etebase-store'),
    ])

    if (!current()) return false
    destroyEtebaseFor(owner, etebase)
    // Store subscribers run synchronously and may re-enter account setup, so
    // ownership is rechecked after every reset that can notify listeners.
    const resets = [
      () => useCalendarStore.setState({
        events: [],
        syncStatus: 'synced',
        selectedEventId: null,
        searchQuery: '',
      }),
      () => useTaskStore.setState({ tasks: [], syncStatus: 'synced' }),
      () => useContactStore.setState({ contacts: [], syncStatus: 'synced', searchQuery: '', contactSaveStates: {}, fileImport: null }),
      // Contact draft ledgers and save chains hold draft vCards (#744).
      () => resetContactLifecycle(),
      () => useNoteStore.setState({ notes: [], syncStatus: 'synced' }),
      // Note obligations and editor registrations hold callbacks over draft text (#744).
      () => resetNoteLifecycle(),
      () => useCalendarListStore.setState({
        calendars: [{ id: 'default', name: 'Personal', color: '#10b981', visible: true }],
        defaultCalendarId: 'default',
      }),
      () => useTaskListStore.setState({
        lists: [{ id: 'default', name: 'My Tasks', color: '#3b82f6', visible: true }],
        activeListId: 'all',
      }),
      () => useContactListStore.setState({
        lists: [{ id: 'default', name: 'My Contacts', color: '#8b5cf6', visible: true }],
        activeListId: 'all',
      }),
      () => useNotebookStore.setState({
        lists: [{ id: 'default', name: 'Personal Notes', color: '#f59e0b', visible: true }],
        activeListId: 'all',
      }),
      () => useLabelSuggestionsStore.getState().reset(),
      () => useLabelColorStore.setState({ colors: {} }),
      () => usePreferencesSyncStore.getState().destroy(),
      () => usePreferencesStore.getState().resetSyncedPreferences(),
    ]
    for (const reset of resets) {
      if (!current()) return false
      reset()
    }
    return current()
  } catch (err) {
    logger.error(`[auth-store] Failed to reset decrypted account state during ${reason}:`, err)
    throw err
  }
}

// A signup started earlier in this tab sets this marker, and restoreSession
// stays signed out while it is present. A verified login to an existing
// account ends that signup, so the marker must not outlive it.
function clearSignupInProgressMarker() {
  if (typeof window === 'undefined') return
  try {
    sessionStorage.removeItem('silentsuite-signup-in-progress')
  } catch {
    // Unavailable tab storage cannot hold the marker either.
  }
}

function clearDepartingSignup(publishDurability = true) {
  signupRedirectCheckpoint.clear(publishDurability)
  clearPaidSignupRecoveryIdentity()
  if (typeof window === 'undefined') return
  for (const key of ['silentsuite-signup-in-progress', 'silentsuite-pending-crypto-token',
    'silentsuite-pending-crypto-invoice', 'silentsuite-pending-crypto-recovery-context', 'silentsuite-pending-crypto-return-to']) {
    try { sessionStorage.removeItem(key) } catch { /* the in-memory checkpoint was already cleared */ }
  }
}

const legacyAccountKeys = ['silentsuite-server-url', 'silentsuite-tasks', 'silentsuite-contacts', 'silentsuite-calendar', 'etebase_session']

function clearPersistedAccountState(current: () => boolean, strict: boolean): boolean {
  if (!current()) return false
  let complete = true
  const remove = (storage: 'localStorage' | 'sessionStorage', keys: readonly string[]) => {
    for (const key of keys) {
      if (!current()) return false
      try {
        window[storage].removeItem(key)
        if (strict && window[storage].getItem(key) !== null) complete = false
      } catch { complete = false }
    }
    return current()
  }
  stopHostedActiveTabHeartbeat()
  if (!remove('localStorage', [...legacyAccountKeys, ...NAME_STORE_KEYS, HOSTED_VALIDATION_REMEMBERED_KEY, HOSTED_ACTIVE_TABS_KEY, HOSTED_VALIDATION_INITIALIZED_KEY])
    || !remove('sessionStorage', [...NAME_STORE_KEYS, TAB_SESSION_KEY, HOSTED_VALIDATION_SESSION_KEY])) return false
  try {
    const invalidated = String(Date.now())
    localStorage.setItem(HOSTED_AUTH_INVALIDATED_KEY, invalidated)
    if (strict && localStorage.getItem(HOSTED_AUTH_INVALIDATED_KEY) === null) complete = false
  } catch { complete = false }
  return complete && current()
}

/**
 * The revision of an item the server last gave or confirmed to this page, while it holds the account's
 * items (#1267). Not the item's etag: an edit or delete this page made, saved or not, gives the item a
 * new revision of its own, which the server has only once that save succeeds.
 */
function itemRevisionInPage(accountFingerprint: string, itemUid: string): string | undefined {
  const { accountFingerprint: open, itemCache } = useEtebaseStore.getState()
  if (open !== accountFingerprint) return undefined
  const saved = (itemCache.get(itemUid) as { encryptedItem?: { lastEtag?: unknown } } | undefined)?.encryptedItem?.lastEtag
  return typeof saved === 'string' && saved.length > 0 ? saved : undefined
}

/** The account to seal kept changes with: the open one, else one restored from the stored session. */
async function keepingAccount(current: () => boolean): Promise<{ account: KeepingAccount; accountFingerprint: string } | null> {
  const { account, accountFingerprint } = useEtebaseStore.getState()
  if (account && accountFingerprint) return { account: account as KeepingAccount, accountFingerprint }
  // Signed out here, so only existence matters: this tab's copy, else the stored one.
  const saved = await secureGet('etebase_session') ?? await secureGet('etebase_session', { storedOnly: true })
  if (!saved || !current()) return null
  // Account.restore only decodes the saved session; it makes no request.
  const core = await import('@silentsuite/core')
  const restored = await core.restoreSession('', saved)
  if (!current()) return null
  return { account: restored as unknown as KeepingAccount, accountFingerprint: core.getAccountFingerprint(restored) }
}

/**
 * The account whose kept changes a session still stored here would open: its
 * fingerprint, null when no session is stored, undefined when that cannot be
 * told (then every kept change counts as opened by it).
 */
async function accountOfStoredSession(): Promise<string | null | undefined> {
  try {
    const saved = await secureGet('etebase_session') ?? await secureGet('etebase_session', { storedOnly: true })
    if (!saved) return null
    const core = await import('@silentsuite/core')
    return core.getAccountFingerprint(await core.restoreSession('', saved))
  } catch {
    return undefined
  }
}

/** What a session end's keep left: every queued change kept, some not, or the account boundary moved on. */
type KeepOutcome = 'kept' | 'not-kept' | 'stale'

let keepingAtSessionEnd: { epoch: number; kept: Promise<KeepOutcome> } | null = null

/**
 * What a sign-in in another tab changes on this device: the stored session, then the local data
 * cache's owner, which its page binds next (#1267). The session as a digest only, to see that it
 * changed. The owner is undefined when the cache cannot be read; null when the stored session cannot.
 */
type SignInState = { owner: string | null | undefined; stored: string | null } | null

async function readSignInState(): Promise<SignInState> {
  let owner: string | null | undefined
  try {
    owner = (await readLocalDataCacheMeta())?.accountFingerprint ?? null
  } catch {
    owner = undefined
  }
  try {
    let stored = await secureGet('etebase_session', { storedOnly: true })
    // That read gives null for a read that failed too, and for a copy that cannot be unwrapped. This
    // check throws on a failed read; when it finds a copy, the first read may have failed: read again.
    if (!stored && !(await isStoredSessionRemoved(() => true))) stored = await secureGet('etebase_session', { storedOnly: true })
    return { owner, stored: stored ? digestOf(stored) : null }
  } catch {
    return null
  }
}

/** A short digest of `text` (FNV-1a), to compare without keeping a copy. Not for secrecy. */
function digestOf(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0
  return `${text.length}:${hash.toString(16)}`
}

/** The device's sign-in state as the session end keeping for `epoch` began, before it held the queue. */
type SignInAtKeep = { epoch: number; departing: string | null; state: Promise<SignInState> }
let signInAtKeep: SignInAtKeep | null = null

/** Reads the device's sign-in state as the session end of `epoch` begins, with the account it ends. */
function readSignInAtKeep(epoch: number): SignInAtKeep {
  const departing = useEtebaseStore.getState().accountFingerprint ?? null
  signInAtKeep = { epoch, departing, state: isDesktopBundle ? Promise.resolve(null) : readSignInState() }
  return signInAtKeep
}

/**
 * The snapshot each keep began with: an end compares with the one of the keep it waited for, even
 * after a 401 that stayed let a later keep read the device again.
 */
const signInOfKeep = new WeakMap<Promise<KeepOutcome>, SignInAtKeep>()

/** Each session end's hold on the queue, by the account boundary it keeps for (#1267). */
const sessionEndHolds = new Map<number, SessionEndHold>()

/** Lets go of the queue a session end held from keeping its changes until it cleared them (#1267). */
function releaseSessionEndHold(epoch: number): void {
  sessionEndHolds.get(epoch)?.release()
  sessionEndHolds.delete(epoch)
}

/** How many steps of a session end run for each account boundary (#1267). */
const sessionEndSteps = new Map<number, number>()

/**
 * Runs one step of a session end of the boundary `epoch`. Two ends of one session can run at once
 * (a 401 and a Billing rejection) and join one keep: its hold on the queue goes only once the last
 * step that could still clear the queue has finished.
 */
async function asSessionEndStep<T>(epoch: number, step: () => Promise<T>): Promise<T> {
  sessionEndSteps.set(epoch, (sessionEndSteps.get(epoch) ?? 0) + 1)
  try {
    return await step()
  } finally {
    const left = (sessionEndSteps.get(epoch) ?? 1) - 1
    if (left > 0) sessionEndSteps.set(epoch, left)
    else {
      sessionEndSteps.delete(epoch)
      releaseSessionEndHold(epoch)
    }
  }
}

/** The session stays after all (#1267): writes may add to the queue again. */
async function reopenSessionEndHold(epoch: number): Promise<void> {
  const hold = sessionEndHolds.get(epoch)
  if (!hold) return
  try {
    await hold.reopen()
  } catch (err) {
    logger.warn('[auth-store] The queue could not reopen after a session end that did not end', getSafeErrorDetails(err))
  } finally {
    releaseSessionEndHold(epoch)
  }
}

/** Shown when a refused session stays because note text only in the page could not be stored (#1267). */
export const NOTE_TEXT_NOT_STORED_MESSAGE = 'The server refused this session, and this device could not store unsaved note text. You are still signed in: copy that text before you log out.'

/** Shown when a refused session stays because its changes could not be kept for the next sign-in (#1267). */
export const CHANGES_NOT_KEPT_MESSAGE = 'The server refused this session, and this device could not keep unsynced changes for your next sign-in, so you are still signed in. Logging out deletes them.'

/**
 * How long a session end that must end (Billing refused it, or a cleanup ends it) waits for a
 * replay in another tab to let go of the queue before it gives up keeping (#1267): past this, its
 * changes are deleted with the rest. A sync-server 401 stays signed in when it cannot keep, so it
 * waits REPLAY_LOCK_WAIT_MS.
 */
export const SESSION_END_LOCK_WAIT_MS = 60_000

/**
 * Keeps this account's local changes before a session end without Log out
 * clears them (#1267): note text only in the page goes to held records, then
 * every queue record is sealed with the account's own Etebase key
 * (kept-changes.ts). Runs once per account boundary; a later caller in the same
 * boundary joins it, with the wait for the queue the first caller chose.
 * Resolves 'not-kept' when a queued change could not be kept (no key on this
 * device, the queue not held within `lockWaitMs`, or an error), 'stale' when
 * the boundary moved on.
 */
function keepChangesAtSessionEnd(current: () => boolean, pageText: readonly PageNoteText[] = [], lockWaitMs = SESSION_END_LOCK_WAIT_MS): Promise<KeepOutcome> {
  const epoch = getAccountEpoch()
  if (keepingAtSessionEnd?.epoch === epoch) return keepingAtSessionEnd.kept
  // Read first, unless a 401 already read it before the note text it holds: a sign-in in another tab
  // from then on is seen before this end deletes what that sign-in owns.
  const snapshot = signInAtKeep?.epoch === epoch ? signInAtKeep : readSignInAtKeep(epoch)
  const kept = (async (): Promise<KeepOutcome> => {
    await snapshot.state
    try {
      const notes = await import('@/app/stores/use-note-store')
      if (!current()) return 'stale'
      const held = await notes.holdNoteTextOnlyInPage(pageText)
      if (!current()) return 'stale'
      // Text storage did not take is not kept, and the sign-in page does not count it: it says so.
      if (!held) reportNotKept('note-text')
      const keeping = await keepingAccount(current)
      if (!current()) return 'stale'
      // Before an account opened in this page (a restore), the account ending is the one this keep seals with.
      if (keeping && !snapshot.departing) snapshot.departing = keeping.accountFingerprint
      // No key to seal with: only an empty queue loses nothing.
      if (!keeping) return (await getQueuedRecords()).length > 0 ? 'not-kept' : 'kept'
      // Held until the queue is cleared: no write from any tab lands between the keep and the clear,
      // and none after it while the account is signed out here. Callers let go of it when they finish.
      const hold = await holdQueueForSessionEnd(keeping.accountFingerprint, lockWaitMs)
      if (!hold) {
        // The lock was not granted in time, or this browser has no Web Locks: nothing is kept.
        logger.warn('[auth-store] The queue could not be held to keep local changes at the session end')
        return (await getQueuedRecords()).length > 0 ? 'not-kept' : 'kept'
      }
      sessionEndHolds.set(epoch, hold)
      if (!current()) return 'stale'
      await keepChanges({ ...keeping, current, hold, etagOf: (itemUid) => itemRevisionInPage(keeping.accountFingerprint, itemUid) })
      return 'kept'
    } catch (err) {
      // An account change ends this keep. The same error while this boundary still holds is a write
      // that threw, which aborts its transaction with no error: the changes were not kept.
      if (!current()) return 'stale'
      logger.warn('[auth-store] Local changes could not be kept at the session end', getSafeErrorDetails(err))
      return 'not-kept'
    }
  })()
  keepingAtSessionEnd = { epoch, kept }
  signInOfKeep.set(kept, snapshot)
  return kept
}

/**
 * Reads the note text only in this page before a session end publishes the
 * signed-out state, which closes every editor (#1267).
 */
async function readPageTextAtSessionEnd(): Promise<PageNoteText[]> {
  try {
    return (await import('@/app/stores/use-note-store')).readNoteTextOnlyInPage()
  } catch {
    return []
  }
}

/**
 * How long a session end without Log out waits for the hosted server to delete its session (#1267):
 * it holds the queue of every tab until its clear, so a server that never answers is not waited for.
 */
export const SERVER_SESSION_DELETE_WAIT_MS = 5_000

/**
 * A session end without Log out (#1267): keeps the account's local changes
 * first, then removes the hosted server session and clears this device's
 * account material. Each step runs only while `signedOut(epoch)` holds.
 */
async function endSessionKeepingChanges(
  context: string,
  signedOut: (epoch: number) => boolean,
  epoch: number,
  pageText: readonly PageNoteText[] = [],
  deleteServerSession = true,
): Promise<void> {
  // Another sign-in here since this end's keep began owns the server session, stored session, queue
  // and cache now, or one is not ruled out when they cannot be read: this tab then ends in this tab
  // only, and what it kept stays kept for its next sign-in. The session it ends still goes when it
  // is stored as it was then.
  let keep: SignInAtKeep | null = null
  const replacedHere = async () => {
    if (isDesktopBundle) return false
    const atStart = keep ? await keep.state : null
    const now = await readSignInState()
    const ownerRead = now?.owner !== undefined && atStart?.owner !== undefined
    if (now && atStart && ownerRead && (!now.owner || now.owner === atStart.owner) && (!now.stored || now.stored === atStart.stored)) return false
    if (!signedOut(epoch)) return true
    endInThisTabOnly()
    if (now?.stored && now.stored === atStart?.stored) await removeEndedStoredSession(keep?.departing ?? null, now.stored)
    return true
  }
  await asSessionEndStep(epoch, async () => {
    // The page shows the sign-in page already: nothing more is downloaded or decrypted for it while
    // its changes are kept. The account and the item revisions the keep reads stay until it ends.
    if (signedOut(epoch)) useEtebaseStore.getState().syncEngine?.stop()
    const keeping = keepChangesAtSessionEnd(() => signedOut(epoch), pageText)
    keep = signInOfKeep.get(keeping) ?? null
    await keeping
    if (!signedOut(epoch) || await replacedHere()) return
    if (deleteServerSession) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), SERVER_SESSION_DELETE_WAIT_MS)
      try {
        await deleteHostedServerSession(context, controller.signal)
      } finally {
        clearTimeout(timer)
      }
    }
    if (!signedOut(epoch) || await replacedHere()) return
    await clearLocalAuthMaterial('invalid-hosted-auth', signedOut)
  })
}

async function clearLocalAuthMaterial(
  reason: 'logout' | 'invalid-hosted-auth',
  ownerCurrent?: (epoch: number) => boolean,
  options: { owner?: AccountBoundaryOwner; departingFingerprint?: string | null; keepLocalChanges?: boolean } = {},
): Promise<boolean> {
  // The boundary whose session end's keep, joined below, holds the queue until its clear (#1267).
  return asSessionEndStep(getAccountEpoch(), () => clearLocalAuthMaterialNow(reason, ownerCurrent, options))
}

async function clearLocalAuthMaterialNow(
  reason: 'logout' | 'invalid-hosted-auth',
  ownerCurrent?: (epoch: number) => boolean,
  { owner = { epoch: getAccountEpoch(), etebaseDestroyed: false }, departingFingerprint = null, keepLocalChanges = true }:
    { owner?: AccountBoundaryOwner; departingFingerprint?: string | null; keepLocalChanges?: boolean } = {},
): Promise<boolean> {
  // The reset assigns this cleanup's own invalidation token before yielding;
  // later teardown may only replace it with the token that teardown produced.
  const current = () => !ownerCurrent || ownerCurrent(owner.epoch)
  const strict = reason === 'logout'
  // The account whose session ends, read before its state is reset.
  const departing = departingFingerprint ?? useEtebaseStore.getState().accountFingerprint
  let complete = true
  const clear = async (what: string, fn: () => Promise<void>): Promise<boolean> => {
    if (!current()) return false
    try {
      await fn()
      return true
    } catch (err) {
      complete = false
      logger.warn(`[auth-store] Failed to clear ${what} during ${reason}:`, getSafeErrorDetails(err))
      return false
    }
  }
  // A session end without Log out keeps the account's changes, sealed with its
  // own key, before any of them is cleared (#1267). Joins a seal already begun.
  if (!strict && keepLocalChanges) {
    // What it could not keep is deleted below with the rest: the sign-in page says so. The Android
    // app's bundle leaves those records queued, but the key and item copies they need go with the data
    // cache, so they are lost there too.
    if (await keepChangesAtSessionEnd(current) === 'not-kept' && current()) reportNotKept('changes')
    if (!current()) return false
  }
  // Start removing the durable credential as soon as explicit sign-out takes
  // ownership. The transaction rechecks even if another tab gets there first.
  const credential = strict ? clear('secure storage', () => secureClear(current)) : null
  if (!current()) { await credential; return false }
  // Clear decrypted account-scoped state before persistent cleanup. This is
  // required even when the next account's restore is only partially successful.
  // Continue clearing persistent credentials if a store module fails to load;
  // callers keep the protected UI unauthenticated in that failure mode.
  try {
    await resetInMemoryAccountState(reason, current, owner)
  } catch {
    // resetInMemoryAccountState already emitted a reason-scoped error.
  }
  if (!current()) { await credential; return false }

  if (!owner.etebaseDestroyed) {
    try {
      const etebase = await import('@/app/stores/use-etebase-store')
      if (!current()) { await credential; return false }
      destroyEtebaseFor(owner, etebase)
    } catch (err) {
      logger.warn(`[auth-store] Failed to destroy Etebase store during ${reason}:`, err)
    }
  }

  await credential
  await clear('local data cache', () => clearLocalDataCache(current))
  // A session end without Log out keeps the record that the session ended, which refuses later writes.
  if (!isAndroidBundle) await clear('offline queue', () => clearOfflineQueue(current, !strict))
  else if (strict) await clear('offline queue', () => clearAccountOfflineQueue(departingFingerprint, current))
  await clear('scheduled reminders', () => clearScheduledAlarms(current))
  // Log out deletes changes kept from an earlier session end, after its own count and confirmation.
  if (strict) await clear('kept changes', () => deleteKeptChanges(current))
  if (!current()) return false
  if (!strict) {
    clearDepartingSignup()
    // A stored session that stays would open its account's kept changes, so they go with it:
    // the departing account's, and those of the account the stored session names. When neither
    // is known, every kept change goes.
    if (!await clear('secure storage', () => secureClear(current))) {
      await clear('kept changes', async () => {
        const opens = await accountOfStoredSession()
        if (opens === undefined || (opens === null && !departing)) {
          await deleteKeptChanges(current)
          return
        }
        for (const fingerprint of new Set([departing, opens])) {
          if (fingerprint) await deleteKeptChanges(current, fingerprint)
        }
      })
    }
    void refreshKeptChanges()
  }
  if (!clearPersistedAccountState(current, strict)) complete = false

  try {
    const { usePreferencesStore } = await import('@/app/stores/use-preferences-store')
    if (!current()) return false
    usePreferencesStore.getState().resetSyncedPreferences()
  } catch (err) {
    logger.warn(`[auth-store] Failed to reset synced preferences during ${reason}:`, err)
  }
  return complete && current()
}

const pendingCleanups = new Map<string, Promise<boolean>>()
let lastIncompleteSignOut: string | null = null
let departingAndroidQueue: { signOutId: string; fingerprint: string } | null = null
let loginAttempt = 0

function finishSignOutMarker(operation: PendingSignOut): boolean {
  if (!retirePendingSignOut(operation)) return false
  if (departingAndroidQueue?.signOutId === operation.id) departingAndroidQueue = null
  return true
}

function androidFingerprintForSignOut(operation: PendingSignOut): string | null {
  // After restart the retired account's fingerprint is unknown. Keep the
  // Android queue unless the departing session proved which entries it owned.
  return departingAndroidQueue?.signOutId === operation.id ? departingAndroidQueue.fingerprint : null
}

function finishPendingSignOut(operation: PendingSignOut): Promise<boolean> {
  const inFlight = pendingCleanups.get(operation.id)
  if (inFlight) return inFlight
  const current = (epoch: number) => ownsPendingSignOut(operation) && useAuthStore.getState().user === null && getAccountEpoch() === epoch
  const startingEpoch = getAccountEpoch()
  // Register before teardown can notify subscribers. The first microtask still
  // starts local cleanup independently of the departing server request.
  const cleanup = Promise.resolve().then(async () => {
    if (!current(startingEpoch)) return false
    const departingFingerprint = androidFingerprintForSignOut(operation)
    const complete = await clearLocalAuthMaterial('logout', current, { departingFingerprint }) && finishSignOutMarker(operation)
    if (!complete && ownsPendingSignOut(operation)) lastIncompleteSignOut = operation.id
    else if (lastIncompleteSignOut === operation.id) lastIncompleteSignOut = null
    return complete
  }).finally(() => { pendingCleanups.delete(operation.id) })
  pendingCleanups.set(operation.id, cleanup)
  return cleanup
}

/** Settle any departing sign-out before a replacement can save its session. */
async function admitReplacement(boundary: () => boolean, stillAttempting: () => boolean, login?: { fingerprint: string | undefined }): Promise<void> {
  const operation = readPendingSignOut()
  const refused = () => new Error('Device cleanup incomplete')
  if (operation === undefined || !stillAttempting()) throw refused()
  if (operation && useAuthStore.getState().user !== null) {
    syncAdminCookie(false)
    const epoch = getAccountEpoch()
    useAuthStore.setState({ user: null, isAuthenticated: false, subscriptionStatus: null, hostedAccess: null, ...clearedAccountNotice })
    if (!stillAttempting() || getAccountEpoch() !== epoch || useAuthStore.getState().user !== null) throw refused()
  }
  // An earlier attempt in this tab may have cleared credentials and then
  // failed. Go straight to the verified takeover in that case, so the full
  // departing queue wipe is not repeated ahead of the login owner's filter.
  const joined = operation && (pendingCleanups.get(operation.id)
    ?? (lastIncompleteSignOut === operation.id ? false : finishPendingSignOut(operation)))
  if (operation && !await joined) {
    const user = useAuthStore.getState().user
    const epoch = getAccountEpoch()
    const current = () => stillAttempting() && useAuthStore.getState().user === user && getAccountEpoch() === epoch && ownsPendingSignOut(operation)
    if (!await isStoredSessionRemoved(current)) throw refused()
    if (isAndroidBundle) await clearAccountOfflineQueue(androidFingerprintForSignOut(operation), current)
    else if (login?.fingerprint) await clearOtherAccountsOfflineQueue(login.fingerprint, undefined, current)
    else await clearOfflineQueue(current)
    if (login?.fingerprint) await ensureFingerprint(login.fingerprint, undefined, current)
    else await clearLocalDataCache(current)
    await clearScheduledAlarms(current)
    // That Log out deletes changes kept from an earlier session end, as it said it would.
    await deleteKeptChanges(current)
    if (!clearPersistedAccountState(current, true) || !finishSignOutMarker(operation)) throw refused()
    if (lastIncompleteSignOut === operation.id) lastIncompleteSignOut = null
  }
  if (!stillAttempting() || !boundary()) throw refused()
}

/** Sync the is_admin cookie so Next.js middleware can guard /admin routes server-side. */
function syncAdminCookie(isAdmin: boolean, rememberDevice = false) {
  if (typeof document === 'undefined') return
  const secure = window.location.protocol === 'https:' ? '; Secure' : ''
  if (isAdmin) {
    const isSH = typeof localStorage !== 'undefined' && !!localStorage.getItem('silentsuite-server-url')
    const maxAge = (isSelfHosted || isSH) ? COOKIE_MAX_AGE_SELF_HOSTED : (rememberDevice ? COOKIE_MAX_AGE_HOSTED : null)
    const maxAgePart = maxAge == null ? '' : `; max-age=${maxAge}`
    document.cookie = `is_admin=true; path=/${maxAgePart}; SameSite=Strict${secure}`
  } else {
    document.cookie = `is_admin=; path=/; max-age=0; SameSite=Strict${secure}`
  }
}

async function deleteHostedServerSession(context: string, signal?: AbortSignal) {
  try {
    await fetch(`${BILLING_API_URL}/auth/session`, { method: 'DELETE', credentials: 'include', headers: { 'X-Requested-With': 'XMLHttpRequest' }, ...(signal ? { signal } : {}) })
  } catch (err) {
    logger.warn(`[auth-store] Failed to delete server session during ${context}:`, err)
  }
}

interface DepartingSyncSession {
  serverUrl: string
  token: string
}

async function revokeSyncSession(session: DepartingSyncSession, signal: AbortSignal): Promise<void> {
  try {
    const endpoint = new URL(session.serverUrl)
    endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, '')}/api/v1/authentication/logout/`
    endpoint.search = ''
    endpoint.hash = ''
    // Account.logout in the pinned SDK drops the network promise. Use the same
    // endpoint with an immutable token snapshot, without mutating an SDK account.
    await fetch(endpoint.toString(), {
      method: 'POST', credentials: 'omit', signal,
      ...(isDesktopBundle ? { redirect: 'error' } : {}),
      headers: { Accept: 'application/msgpack', 'Content-Type': 'application/msgpack', Authorization: `Token ${session.token}` },
    })
  } catch {
    // Never log the captured token, server URL or an error carrying request data.
    logger.warn('[auth-store] Could not end the departing sync server session')
  }
}

async function endExplicitServerSessions(session: DepartingSyncSession | null): Promise<void> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<void>(resolve => {
    timer = setTimeout(() => { controller.abort(); resolve() }, 2000)
  })
  try {
    await Promise.race([
      Promise.allSettled([
        session ? revokeSyncSession(session, controller.signal) : Promise.resolve(),
        (isSelfHosted || isDesktopBundle) ? Promise.resolve() : deleteHostedServerSession('logout', controller.signal),
      ]),
      deadline,
    ])
  } finally {
    clearTimeout(timer)
  }
}

const SIGNUP_SESSION_ERROR = 'Your account is set up, but we could not confirm the Billing session. Retry to finish signing in; your account and payment are retained.'

/** Publish the promise before entering async work so duplicate clicks share it. */
/** Typed owner-authorization failure or a cancelled owner operation. */
function isOwnerOperationFailure(err: unknown): err is Error {
  const name = (err as { name?: unknown } | null)?.name
  return name === 'OwnerAuthError' || name === 'AbortError'
}

const ACCOUNT_EXISTS_MESSAGE = 'An account with this email already exists. Please log in instead.'

/**
 * The hosted server refused account creation (403) even after one fresh pass.
 * Fixed text for payment-return and recovery pages; the main signup flow
 * shows its own re-verify screen for this class.
 */
export class HostedSignupRefusedError extends Error {
  constructor() {
    super('We could not create your account here. No new payment was started. Contact support@silentsuite.io and we will finish your setup.')
    this.name = 'HostedSignupRefusedError'
  }
}

/**
 * Signup reached an Etebase account made by an earlier signup for this email,
 * and the typed password does not open it. Nothing was written: the person
 * can correct the password and continue the same signup.
 */
export class ExistingAccountPasswordError extends Error {
  constructor() {
    super('This email has an account from your earlier signup. Enter the password you chose then.')
    this.name = 'ExistingAccountPasswordError'
  }
}

/** Patched-SDK errors carry no status or server text we rely on; branch on the class name only. */
function isSdkError(err: unknown, name: 'ConflictError' | 'PermissionDeniedError' | 'UnauthorizedError' | 'NotFoundError'): boolean {
  return err instanceof Error && err.name === name
}

/**
 * Hosted signup: fetch a Billing pass right before signup and send it as the
 * registration token. 409 name-taken or an SDK ConflictError logs in instead.
 * Any other pass outcome signs up without a pass and lets the server decide.
 * A server 403 gets one fresh pass and one retry, then a generic refusal.
 */
async function hostedEtebaseSignUp(email: string, password: string, serverUrl: string | undefined, authority: SignupPassAuthority | undefined, current: () => boolean) {
  const { etebaseSignUp, etebaseLogIn } = await import('@/app/lib/etebase-auth')
  const logInExisting = async () => {
    if (!current()) throw new Error('Signup was superseded.')
    try {
      return await etebaseLogIn(email, password, serverUrl)
    } catch (err) {
      // Wrong password for the earlier account: definitive, nothing written.
      if (isSdkError(err, 'UnauthorizedError')) throw new ExistingAccountPasswordError()
      // The SDK's own signup fallback refused (409/403): never a new account.
      if (isSdkError(err, 'ConflictError')
        || isSdkError(err, 'PermissionDeniedError') || isSdkError(err, 'NotFoundError')) throw new Error(ACCOUNT_EXISTS_MESSAGE)
      throw err
    }
  }
  for (let attempt = 0; ; attempt += 1) {
    const outcome = authority
      ? await requestSignupPass({ fetcher: fetch, billingApiUrl: BILLING_API_URL, email, authority })
      : { kind: 'unavailable' as const }
    if (!current()) throw new Error('Signup was superseded.')
    if (outcome.kind === 'name-taken') return logInExisting()
    try {
      return outcome.kind === 'pass'
        ? await etebaseSignUp(email, password, serverUrl, undefined, outcome.signupPass)
        : await etebaseSignUp(email, password, serverUrl)
    } catch (err) {
      if (isSdkError(err, 'ConflictError')) return logInExisting()
      if (isSdkError(err, 'PermissionDeniedError')) {
        if (attempt === 0 && authority) continue
        throw new HostedSignupRefusedError()
      }
      throw err
    }
  }
}

function signupSingleFlight<A extends unknown[], R>(operation: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  let active: { args: A; promise: Promise<R> } | undefined
  return (...args) => {
    if (active) {
      if (args.length === active.args.length && args.every((arg, index) => arg === active!.args[index])) return active.promise
      return Promise.reject(new Error('Another signup operation is in progress.'))
    }
    const promise = Promise.resolve().then(() => operation(...args))
    active = { args, promise }
    void promise.then(() => { active = undefined }, () => { active = undefined })
    return promise
  }
}

/** Completion JSON is not a cookie: exchange a fresh proof and verify the protected identity. */
async function establishSignupBillingSession(
  pending: PendingSignup,
  get: () => AuthState,
  set: (state: Partial<AuthState>) => void,
): Promise<void> {
  if (get().pendingSignup !== pending) throw new Error('Signup was superseded.')
  const expected = pending.provisionedUser
  if (!expected?.id) throw new Error(SIGNUP_SESSION_ERROR)
  const boundary = pending.sessionBoundary ?? captureSessionBoundary()
  pending = { ...pending, billingSessionUserId: undefined }
  set({ pendingSignup: pending, isLoading: true, error: null })
  const assertCurrent = () => {
    if (get().pendingSignup !== pending) throw new Error('Signup was superseded.')
    if (!boundary()) throw new Error(SIGNUP_SESSION_ERROR)
  }
  const current = () => get().pendingSignup === pending && boundary()
  const matchesIdentity = (value: unknown): value is Record<string, unknown> => isRecord(value)
    && value.id === expected.id && typeof value.email === 'string'
    && value.email.trim().toLowerCase() === pending.email.trim().toLowerCase()
  try {
    const savedSession = await secureGet('etebase_session')
    assertCurrent()
    if (!savedSession) throw new Error(SIGNUP_SESSION_ERROR)
    const { issueBillingLinkProof } = await import('@/app/lib/etebase-auth')
    const etebaseLinkProof = await issueBillingLinkProof(savedSession, pending.serverUrl)
    assertCurrent()
    const exchange = await fetch(`${BILLING_API_URL}/auth/token-exchange`, {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
      body: JSON.stringify({ etebaseLinkProof, rememberDevice: pending.rememberDevice === true }),
    })
    const profile: unknown = await exchange.json().catch(() => null)
    assertCurrent()
    if (!exchange.ok || !matchesIdentity(profile)
      || profile.isAdmin !== expected.isAdmin
      || profile.rememberDevice !== (pending.rememberDevice === true)) throw new Error(SIGNUP_SESSION_ERROR)
    const session = await fetch(`${BILLING_API_URL}/auth/session`, { method: 'GET', credentials: 'include', cache: 'no-store' })
    const identity: unknown = await session.json().catch(() => null)
    assertCurrent()
    if (!session.ok || !matchesIdentity(identity)
      || (pending.billingContractVersion === 2 && identity.emailVerified !== true)
      || await secureGet('etebase_session') !== savedSession) throw new Error(SIGNUP_SESSION_ERROR)
    assertCurrent()
    // Billing confirmed the device choice: keep the session on this device only
    // now, and finish the write before completion can navigate away.
    if (profile.rememberDevice === true) {
      await secureSet('etebase_session', savedSession, { persist: true, owner: expected.id, current })
    } else {
      bindTabSession(expected.id, savedSession)
      await dropDurableMaterialAfterConfirmedTabOnly(current)
    }
    assertCurrent()
    set({ pendingSignup: { ...pending, sessionBoundary: boundary, billingSessionUserId: expected.id }, isLoading: false, error: null })
  } catch (error) {
    if (get().pendingSignup === pending) set({ error: SIGNUP_SESSION_ERROR, isLoading: false })
    // Never turn session failure into a renewable checkout Problem or clear recovery.
    throw new Error(get().pendingSignup === pending ? SIGNUP_SESSION_ERROR : 'Signup was superseded.')
  }
}

/**
 * Settlement for an owned, latest-started GET /subscription publication. Both sequenced
 * publishers (readSubscription and retryBillingConnection) pass the account, boundary and read
 * sequence they verified; only a matching claim whose own read started at or before this one
 * takes this server body. Merge the result into the same `set` as the tuple.
 */
function settleExpiryClaim(
  claim: TrialExpiryRefreshClaim | null,
  userId: string | undefined,
  epoch: number,
  sequence: number,
  body: unknown,
): { trialExpiryRefreshClaim: TrialExpiryRefreshClaim } | Record<string, never> {
  return claim && userId && claim.userId === userId && claim.epoch === epoch && sequence >= claim.readSequence
    ? { trialExpiryRefreshClaim: { ...claim, response: body, failed: false } }
    : {}
}

/**
 * An owned failure of a read that would have settled the matching claim. The failure is not
 * expiry: the claim stays unsettled and is marked failed, so a later explicit trigger (a
 * returning tab, a newly mounted consumer, the page's Try again) can claim once more. Nothing
 * retries on its own.
 */
function failExpiryClaim(
  claim: TrialExpiryRefreshClaim | null,
  userId: string | undefined,
  epoch: number,
  sequence: number,
): { trialExpiryRefreshClaim: TrialExpiryRefreshClaim } | Record<string, never> {
  return claim && userId && claim.userId === userId && claim.epoch === epoch && sequence >= claim.readSequence && claim.response === null
    ? { trialExpiryRefreshClaim: { ...claim, failed: true } }
    : {}
}

type SubscriptionReadOutcome = 'published' | 'same-account-replaced' | 'not-published'

/**
 * GET /subscription for the store. Only the latest-started read, for the same live user object
 * and account boundary, publishes. It reports a discard caused solely by a fresh user object
 * for the same account and boundary, so the expiry claim can make its single continuation.
 */
async function readSubscription(
  set: (partial: Partial<AuthState>) => void,
  get: () => AuthState,
): Promise<SubscriptionReadOutcome> {
  const sequence = ++subscriptionRequestSequence
  const originalUser = get().user
  const epoch = getAccountEpoch()
  const owned = () => sequence === subscriptionRequestSequence && get().user === originalUser && isCurrentAccountEpoch(epoch)
  const discarded = (): SubscriptionReadOutcome => {
    const user = get().user
    return sequence === subscriptionRequestSequence && isCurrentAccountEpoch(epoch)
      && !!originalUser && !!user && user !== originalUser && user.id === originalUser.id
      ? 'same-account-replaced'
      : 'not-published'
  }
  const storedServerUrl = typeof window !== 'undefined' ? localStorage.getItem('silentsuite-server-url') : null
  if (isSelfHosted || isCustomServer(storedServerUrl ?? undefined)) {
    set({ subscriptionStatus: 'active', hostedAccess: null, ...clearedAccountNotice })
    return 'not-published'
  }

  const deadline = billingRequestDeadline()
  try {
    const res = await fetch(`${BILLING_API_URL}/subscription`, { credentials: 'include', signal: deadline.signal })
    if (!owned()) return discarded()
    if (res.ok) {
      const data = await res.json()
      if (!owned()) return discarded()
      // A read started at or after the expiry claim's own read carries the claim's result.
      set({
        subscriptionStatus: data.status,
        hostedAccess: parseHostedAccess(data.hostedAccess),
        accountNotice: parseAccountNotice(data.accountNotice),
        accountNoticeCheckedAt: Date.now(),
        endedHistory: classifyEndedHistory(data),
        ...settleExpiryClaim(get().trialExpiryRefreshClaim, originalUser?.id, epoch, sequence, data),
      })
      return 'published'
    }
    // An owned failure hides the notice only; status and hostedAccess behave as before.
    set({ accountNotice: null, ...failExpiryClaim(get().trialExpiryRefreshClaim, originalUser?.id, epoch, sequence) })
  } catch (err) {
    // Network error — only enter degraded mode if there's no existing good status
    logger.warn('[auth-store] fetchSubscription failed (network):', err)
    if (!owned()) return discarded()
    const current = get().subscriptionStatus
    if (!current) {
      set({ subscriptionStatus: 'billing_unavailable', hostedAccess: null, ...clearedAccountNotice })
    } else {
      set({ accountNotice: null, ...failExpiryClaim(get().trialExpiryRefreshClaim, originalUser?.id, epoch, sequence) })
    }
  } finally {
    deadline.end()
  }
  return 'not-published'
}

type DesktopAuthIssue = 'unfinished' | 'billingUnavailable' | 'serverUnreachable' | 'accountMismatch' | 'unlockRequired'
type AuthGet = () => AuthState
type AuthSet = (partial: Partial<AuthState>) => void
type DesktopAttempt = { principal: DesktopPrincipal; rememberDevice: boolean; previous: DesktopAdmission | null }
type DesktopOperation = { signal: AbortSignal; owner: AccountBoundaryOwner; current: () => boolean }

let desktopPending: DesktopAttempt | null = null
let desktopActive: (DesktopAttempt & { marker: DesktopAdmission; epoch: number }) | null = null
let desktopOperation: { controller: AbortController; result: Promise<boolean> } | null = null
let desktopLogoutInProgress = false
let desktopRetryAt = 0

function runDesktopOperation(run: (op: DesktopOperation) => Promise<boolean>): Promise<boolean> {
  if (desktopLogoutInProgress) return Promise.resolve(false)
  if (desktopOperation) return desktopOperation.result
  const controller = new AbortController()
  const owner = { epoch: getAccountEpoch(), etebaseDestroyed: false }
  const generation = readLogoutGeneration()
  const current = () => !controller.signal.aborted && isCurrentAccountEpoch(owner.epoch)
    && readLogoutGeneration() === generation
  const result = Promise.resolve().then(() => current()
    ? run({ signal: controller.signal, owner, current })
    : false).finally(() => {
    if (desktopOperation?.controller === controller) desktopOperation = null
  })
  desktopOperation = { controller, result }
  return result
}

function desktopOwnerId(server: string, accountId: string): string {
  return JSON.stringify([server, accountId])
}

function matchesDesktopAdmission(principal: DesktopPrincipal, marker: Pick<DesktopAdmission, 'server' | 'accountId'>): boolean {
  return principal.server === marker.server && String(principal.identity.id) === marker.accountId
}

/** The sync engine restores exactly the session whose server and whoami were checked. */
export function getAdmittedDesktopSession(): DesktopPrincipal | null {
  const active = desktopActive
  return active && useAuthStore.getState().isAuthenticated && isCurrentAccountEpoch(active.epoch)
    ? active.principal
    : null
}

async function checkDesktopSubscription(principal: DesktopPrincipal, op: DesktopOperation): Promise<DesktopSubscription> {
  if (isSelfHosted || isCustomServer(principal.server)) {
    return { kind: 'complete', status: 'active', hostedAccess: null, readOnly: false, notice: null }
  }
  if (Date.now() < desktopRetryAt) return { kind: 'rateLimited', retryAt: desktopRetryAt }
  const result = await readDesktopSubscription(principal, op.signal, op.current)
  if (op.current() && result.kind === 'rateLimited') desktopRetryAt = result.retryAt
  return result
}

function desktopSubscriptionState(status: Extract<DesktopSubscription, { kind: 'complete' }>) {
  return {
    subscriptionStatus: status.status,
    hostedAccess: status.hostedAccess,
    accountNotice: status.notice,
    accountNoticeCheckedAt: Date.now(),
    desktopReadOnly: status.readOnly,
  }
}

async function admitDesktopAttempt(
  attempt: DesktopAttempt,
  op: DesktopOperation,
  set: AuthSet,
  restoreStoredSession = false,
): Promise<boolean> {
  const { principal, previous } = attempt
  const { server, savedSession, identity, fingerprint } = principal
  const accountId = String(identity.id)
  const owner = desktopOwnerId(server, accountId)
  const status = await checkDesktopSubscription(principal, op)
  if (!op.current()) return false
  const degraded = previous && (status.kind === 'unavailable' || status.kind === 'rateLimited')
  if (status.kind !== 'complete' && !degraded) {
    desktopPending = attempt
    if (status.kind === 'unfinished' || status.kind === 'refused') {
      clearDesktopAdmission()
      // A definitive refusal voids prior admission, including on the next Check again.
      desktopPending = { ...attempt, previous: null }
    }
    set({
      isLoading: false,
      desktopAuthIssue: status.kind === 'unfinished' || status.kind === 'serverUnreachable'
        ? status.kind
        : 'billingUnavailable',
    })
    return false
  }

  let { rememberDevice } = attempt
  if (restoreStoredSession) {
    settleSessionMaterial(rememberDevice ? { kind: 'device', owner } : { kind: 'tab', owner })
    if (!op.current()) return false
  } else {
    if (!getAdmittedDesktopSession()) {
      if (!(await resetInMemoryAccountState('login', op.current, op.owner)) || !op.current()) return false
      await clearOtherAccountsOfflineQueue(fingerprint, { accountEpoch: op.owner.epoch, accountFingerprint: fingerprint }, op.current)
      if (!op.current()) return false
    }
    await secureSet('etebase_session', savedSession, { persist: rememberDevice, owner, identity, current: op.current })
    if (!op.current()) return false
    rememberDevice = getSessionScope() === 'device'
    if (!rememberDevice) {
      await dropDurableMaterialAfterConfirmedTabOnly(op.current)
      if (!op.current()) return false
    }
  }

  const selfHosted = isSelfHosted || isCustomServer(server)
  const marker = { server, accountId, rememberDevice, validatedAt: status.kind === 'complete' ? Date.now() : previous!.validatedAt }
  markDesktopAdmission(marker)
  if (selfHosted) localStorage.setItem('silentsuite-server-url', server)
  else localStorage.removeItem('silentsuite-server-url')
  desktopPending = null
  desktopActive = { ...attempt, rememberDevice, marker, epoch: op.owner.epoch }
  establishLogoutGeneration(readLogoutGeneration())
  set({
    user: {
      id: selfHosted ? 'self-hosted' : owner,
      email: identity.username,
      planId: selfHosted ? 'self-hosted' : null,
      etebasePrincipal: accountId,
      rememberDevice,
    },
    isAuthenticated: true, isLoading: false, error: null, desktopAuthIssue: null,
    ...clearedAccountNotice,
    ...(status.kind === 'complete' ? desktopSubscriptionState(status) : {
      subscriptionStatus: 'billing_unavailable', hostedAccess: null, desktopReadOnly: false,
    }),
    desktopCheckAt: selfHosted ? null : status.kind === 'rateLimited' ? status.retryAt : Date.now() + DESKTOP_CHECK_INTERVAL_MS,
  })
  return true
}

function desktopLogin(set: AuthSet, email: string, password: string, serverUrl?: string, rememberDevice = false) {
  return runDesktopOperation(async op => {
    const active = desktopActive
    const previous = active?.marker ?? readDesktopAdmission()
    const hadPending = desktopPending?.principal
    desktopPending = null
    set({ isLoading: true, error: null, desktopAuthIssue: null })
    let fresh: DepartingSyncSession | null = null
    let retained = false
    try {
      const server = desktopServerBase(serverUrl || previous?.server || ETEBASE_SERVER_URL)
      if (previous && previous.server !== server) {
        set({ isLoading: false, desktopAuthIssue: 'accountMismatch' })
        return false
      }
      const { etebaseLogIn } = await import('@/app/lib/etebase-auth')
      if (!op.current()) return false
      const { savedSession, authToken } = await etebaseLogIn(email, password, server)
      fresh = { serverUrl: server, token: authToken }
      if (!op.current()) return false
      const principal = await verifyDesktopPrincipal(server, savedSession, op.signal)
      if (!op.current()) return false
      if (!principal || (previous && !matchesDesktopAdmission(principal, previous))) {
        set({ isLoading: false, desktopAuthIssue: principal ? 'accountMismatch' : 'serverUnreachable' })
        return false
      }
      const admitted = await admitDesktopAttempt({
        principal,
        rememberDevice: previous?.rememberDevice ?? (isSelfHosted || isCustomServer(server) || rememberDevice),
        previous,
      }, op, set)
      retained = admitted || op.current()
      return admitted
    } catch (error) {
      if (op.current()) {
        const message = authErrorMessage(error)
        if (fresh || message === AUTH_TEMPORARY_UNAVAILABLE_MESSAGE) set({ isLoading: false, desktopAuthIssue: 'serverUnreachable' })
        else set({ isLoading: false, error: message })
      }
      return false
    } finally {
      if (fresh && !retained) void endExplicitServerSessions(fresh)
      if (hadPending && hadPending !== desktopActive?.principal) {
        void endExplicitServerSessions({ serverUrl: hadPending.server, token: hadPending.token })
      }
    }
  })
}

function restoreDesktopSession(set: AuthSet) {
  return runDesktopOperation(async op => {
    if (getAdmittedDesktopSession()) return true
    const pending = desktopPending
    const marker = pending?.previous ?? (pending ? null : readDesktopAdmission())
    const expected = pending ? {
      server: pending.principal.server,
      accountId: String(pending.principal.identity.id),
      rememberDevice: pending.rememberDevice,
    } : marker
    if (!expected) return false
    set({ isLoading: true, error: null, desktopAuthIssue: null })
    try {
      const restoreStored = !pending
      const savedSession = pending?.principal.savedSession ?? (marker?.rememberDevice
        ? await secureGet('etebase_session', { storedOnly: true })
        : readTabSession())
      if (!op.current()) return false
      if (!savedSession) {
        set({ isLoading: false, desktopAuthIssue: 'unlockRequired' })
        return false
      }
      const principal = await verifyDesktopPrincipal(expected.server, savedSession, op.signal)
      if (!op.current()) return false
      if (!principal || !matchesDesktopAdmission(principal, expected)) {
        set({ isLoading: false, desktopAuthIssue: principal ? 'accountMismatch' : 'serverUnreachable' })
        return false
      }
      return await admitDesktopAttempt({
        principal, rememberDevice: expected.rememberDevice, previous: marker,
      }, op, set, restoreStored)
    } catch {
      if (op.current()) set({ isLoading: false, desktopAuthIssue: 'serverUnreachable' })
      return false
    }
  })
}

function refreshDesktopSubscription(set: AuthSet, get: AuthGet, manual = false) {
  const active = desktopActive
  if (!active && manual) return restoreDesktopSession(set)
  return runDesktopOperation(async op => {
    if (!active || getAdmittedDesktopSession() !== active.principal) return false
    const { desktopCheckAt } = get()
    if (desktopCheckAt === null) return true
    if (!manual && Date.now() < desktopCheckAt) return false
    const status = await checkDesktopSubscription(active.principal, op)
    if (!op.current() || getAdmittedDesktopSession() !== active.principal) return false
    if (status.kind === 'complete') {
      active.marker = { ...active.marker, validatedAt: Date.now() }
      markDesktopAdmission(active.marker)
      set({ ...desktopSubscriptionState(status), desktopCheckAt: Date.now() + DESKTOP_CHECK_INTERVAL_MS })
      return true
    }
    if (status.kind === 'unfinished' || status.kind === 'refused') {
      clearDesktopAdmission()
      desktopActive = null
      desktopPending = { ...active, previous: null }
      setSessionScope(null)
      set({
        user: null, isAuthenticated: false, subscriptionStatus: null, hostedAccess: null,
        ...clearedAccountNotice, desktopReadOnly: true, desktopCheckAt: null,
        desktopAuthIssue: status.kind === 'unfinished' ? 'unfinished' : 'billingUnavailable',
      })
      await resetInMemoryAccountState('invalid-hosted-auth', op.current, op.owner).catch(() => undefined)
      return false
    }
    set({ desktopCheckAt: status.kind === 'rateLimited' ? status.retryAt : Date.now() + DESKTOP_CHECK_INTERVAL_MS })
    return false
  })
}

function cancelDesktopOperations() {
  desktopOperation?.controller.abort()
  desktopOperation = null
  desktopPending = null
  desktopActive = null
}

async function desktopLogout(set: AuthSet) {
  if (desktopLogoutInProgress) return
  desktopLogoutInProgress = true
  const departing = desktopActive?.principal ?? desktopPending?.principal
  cancelDesktopOperations()
  clearDesktopAdmission()
  const generation = writeLogoutGeneration()
  establishLogoutGeneration(generation)
  setSessionScope(null)
  clearDepartingSignup(false)
  set({
    user: null, isAuthenticated: false, isLoading: true, pendingSignup: null, signupRecoveryDurability: 'none', error: null,
    subscriptionStatus: null, hostedAccess: null, ...clearedAccountNotice,
    desktopReadOnly: true, desktopCheckAt: null, desktopAuthIssue: null,
  })
  try {
    await Promise.all([
      endExplicitServerSessions(departing ? { serverUrl: departing.server, token: departing.token } : null),
      clearLocalAuthMaterial('logout', epoch => isCurrentAccountEpoch(epoch) && readLogoutGeneration() === generation),
    ])
  } finally {
    desktopLogoutInProgress = false
    if (readLogoutGeneration() === generation) set({ isLoading: false })
  }
}

export const useAuthStore = create<AuthState>((set, get) => ({
  user: null,
  isAuthenticated: false,
  isLoading: false,
  error: null,
  signupUnfinished: false,
  desktopAuthIssue: null,
  desktopReadOnly: true,
  desktopCheckAt: null,
  checkDesktopAccount: () => isDesktopBundle ? refreshDesktopSubscription(set, get, true) : Promise.resolve(false),
  signupPrefillEmail: null,
  pendingSignup: null,
  signupRecoveryDurability: 'none',
  subscriptionStatus: null,
  hostedAccess: null, ...clearedAccountNotice,

  isDegraded: () => get().subscriptionStatus === 'billing_unavailable',

  isReadOnly: () => {
    if (isDesktopBundle) return !getAdmittedDesktopSession() || get().desktopReadOnly
    if (isSelfHosted) return false
    if (get().user?.isAdmin) return false
    const status = get().subscriptionStatus
    // billing_unavailable = degraded mode → full access (our infra problem, not theirs)
    if (status === 'billing_unavailable') return false
    // Only Billing's explicit trial_ended evidence restricts a trialing account.
    if (status === 'trialing') return get().hostedAccess === 'trial_ended'
    return status === 'cancelled' || status === 'expired' || status === 'none'
  },
  canWrite: () => !get().isReadOnly(),

  prepareSignupDraft: (email: string, wantsProductUpdates?: boolean, rememberDevice?: boolean) => {
    const pending = get().pendingSignup
    const reusablePending = pending?.email.toLowerCase() === email.toLowerCase() ? pending : null
    if (typeof window !== 'undefined') {
      sessionStorage.setItem('silentsuite-signup-in-progress', 'true')
    }
    set({
      pendingSignup: {
        ...(reusablePending ?? {}),
        email,
        wantsProductUpdates,
        rememberDevice: rememberDevice === true,
        billingContractVersion: undefined,
        paymentSessionToken: undefined,
        paymentMethod: undefined,
        paidSignupAttemptId: undefined,
        provisionedUser: undefined,
        provisionedSubscriptionStatus: undefined,
        billingSessionUserId: undefined,
        sessionBoundary: undefined,
        noCardProvisionAttemptId: undefined,
      },
      error: null,
    })
  },

  createEtebaseAccount: signupSingleFlight(async (email: string, password: string, serverUrl?: string, owner?: OwnerSignupOptions, signupAuthority?: SignupPassAuthority) => {
    const existing = get().pendingSignup
    const generation = captureSessionBoundary(false)
    const boundary = captureSessionBoundary()
    const current = () => get().pendingSignup === existing && !owner?.signal.aborted && boundary()
    if ((existing?.provisionedUser || existing?.etebaseAccountReady) && (existing.email !== email || existing.serverUrl !== serverUrl)) {
      throw new Error('Your account is already set up. Sign in with its original account details.')
    }
    set({ isLoading: true, error: null })
    const hosted = !owner && !isSelfHosted && !isCustomServer(serverUrl)
    try {
      try {
        await admitReplacement(boundary, () => get().pendingSignup === existing && !owner?.signal.aborted && generation())
      } catch {
        if (owner?.signal.aborted) throw new DOMException('Signup was cancelled.', 'AbortError')
        throw new Error('Failed to create account')
      }
      const { etebaseSignUp, etebaseLogIn } = await import('@/app/lib/etebase-auth')
      if (!current()) throw new Error('Signup was superseded.')
      let authResult: { authToken: string; savedSession: string }
      try {
        authResult = existing?.provisionedUser || existing?.etebaseAccountReady
          ? await etebaseLogIn(email, password, serverUrl)
          : owner
            ? await etebaseSignUp(email, password, serverUrl, owner)
            : hosted
              ? await hostedEtebaseSignUp(email, password, serverUrl, signupAuthority, current)
              : await etebaseSignUp(email, password, serverUrl)
      } catch (signupErr) {
        // Owner-authorization failures and cancellations never fall back to login.
        if (isOwnerOperationFailure(signupErr)) throw signupErr
        // Hosted signup already branched on the SDK error class; the text match below is self-host/custom only.
        if (hosted) throw signupErr
        const raw = signupErr instanceof Error ? signupErr.message.toLowerCase() : ''
        if (!raw.includes('conflict') && !raw.includes('409') && !raw.includes('already')) {
          throw signupErr
        }
        // Recover legacy abandoned signups where Etebase was created before payment.
        if (!current()) throw new Error('Signup was superseded.')
        authResult = await etebaseLogIn(email, password, serverUrl)
      }
      const { savedSession } = authResult
      if (owner?.signal.aborted) throw new DOMException('Signup was cancelled.', 'AbortError')
      if (!current()) throw new Error('Signup was superseded.')
      if (!isSelfHosted && !isCustomServer(serverUrl)) clearHostedValidationMarkers()
      // Hosted: tab only until Billing confirms the device choice (establishSignupBillingSession).
      await secureSet('etebase_session', savedSession, { persist: keepsSessionOnDevice(serverUrl, false), current })
      if (owner?.signal.aborted) {
        // Undo only this operation's own write; a session saved by a newer operation stays.
        await secureRemoveIfEqual('etebase_session', savedSession, { current: boundary })
        throw new DOMException('Signup was cancelled.', 'AbortError')
      }
      if (!current()) throw new Error('Signup was superseded.')
      // Save the server selection only now that the account exists on it.
      if (typeof localStorage !== 'undefined') {
        if (serverUrl && (isSelfHosted || isCustomServer(serverUrl))) localStorage.setItem('silentsuite-server-url', serverUrl)
        else localStorage.removeItem('silentsuite-server-url')
      }


      // Mark signup as in progress so restoreSession won't authenticate mid-flow
      if (typeof window !== 'undefined') {
        sessionStorage.setItem('silentsuite-signup-in-progress', 'true')
      }

      const pending = get().pendingSignup
      const reusablePending = pending?.email.toLowerCase() === email.toLowerCase() ? pending : null
      set({
        // Hosted annual-v2 eligibility is server-authoritative and is returned only
        // by the closed provision/finalization responses. Do not infer it locally.
        pendingSignup: { ...(reusablePending ?? {}), email, serverUrl, etebaseAccountReady: true, billingSessionUserId: undefined, sessionBoundary: boundary },
        isLoading: false,
      })
    } catch (err) {
      if (isOwnerOperationFailure(err) || err instanceof HostedSignupRefusedError || err instanceof ExistingAccountPasswordError) {
        // Keep the typed error and its fixed message; never remap it as an account conflict.
        if (get().pendingSignup === existing) set({ error: err.message, isLoading: false })
        throw err
      }
      let message = 'Failed to create account'
      if (err instanceof Error) {
        const raw = err.message.toLowerCase()
        if (raw.includes('conflict') || raw.includes('409') || raw.includes('already')) {
          message = 'An account with this email already exists. Please log in instead.'
        } else if (raw.includes('fetch') || raw.includes('network')) {
          message = 'Unable to reach the server. Please check your connection and try again.'
        } else {
          message = err.message
        }
      }
      if (get().pendingSignup === existing) set({ error: message, isLoading: false })
      throw new Error(message)
    }
  }),

  provisionAnnualNoCard: signupSingleFlight(async (checkoutIntentToken: string) => {
    const pending = get().pendingSignup
    if (!pending || isSelfHosted || isCustomServer(pending.serverUrl)) throw new Error('No hosted annual signup is ready to provision.')
    if (pending.provisionedUser) return establishSignupBillingSession(pending, get, set)
    const savedEtebaseSession = await secureGet('etebase_session')
    if (!savedEtebaseSession) throw new Error('Create your account before starting the no-card trial.')
    if (get().pendingSignup !== pending) throw new Error('Signup was superseded.')
    const attemptId = crypto.randomUUID()
    set({ pendingSignup: { ...pending, noCardProvisionAttemptId: attemptId }, isLoading: true, error: null })
    try {
      const { issueBillingLinkProof } = await import('@/app/lib/etebase-auth')
      const etebaseLinkProof = await issueBillingLinkProof(savedEtebaseSession)
      const response = await fetch(`${BILLING_API_URL}/auth/provision/v2`, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: JSON.stringify({ contractVersion: 2, checkoutIntentToken, etebaseLinkProof, wantsProductUpdates: pending.wantsProductUpdates === true, rememberDevice: pending.rememberDevice === true }) })
      const data = await response.json().catch(() => null)
      if (!response.ok) throw new BillingResponseError(
        typeof (data as { detail?: unknown } | null)?.detail === 'string' ? (data as { detail: string }).detail : 'Billing did not confirm the no-card annual trial.',
        response.status,
        typeof (data as { type?: unknown } | null)?.type === 'string' ? (data as { type: string }).type : null,
      )
      if (!isExactNoCardProvision(data, pending.email)) throw new Error('Billing did not confirm the no-card annual trial.')
      const current = get().pendingSignup
      if (!current || current.noCardProvisionAttemptId !== attemptId || current.email.trim().toLowerCase() !== pending.email.trim().toLowerCase()) throw new Error('Signup was superseded.')
      const completed: PendingSignup = { ...current, noCardProvisionAttemptId: undefined, billingContractVersion: 2, earlyAdopter: data.earlyAdopter, provisionedUser: { id: data.id, planId: null, isAdmin: false }, provisionedSubscriptionStatus: data.provisioningStatus, rememberDevice: data.rememberDevice }
      // Retain completion even if the separate cookie boundary fails.
      set({ pendingSignup: completed })
      await establishSignupBillingSession(completed, get, set)
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not start the no-card annual trial.'
      if (get().pendingSignup?.noCardProvisionAttemptId === attemptId) set({ error: message, isLoading: false }); throw err
    }
  }),

  startAnnualSignupPayment: async (checkoutIntentToken: string, provider: 'stripe' | 'btcpay', returnUrl: string, selectedInterval: AnnualOffer['billingInterval']) => {
    if (selectedInterval !== 'annual') throw new Error('A validated annual offer is required.')
    const pending = get().pendingSignup
    if (!pending || isSelfHosted || isCustomServer(pending.serverUrl)) throw new Error('No hosted annual checkout is ready.')
    const recoveryScope = paidSignupRecoveryScope(pending.email, pending.wantsProductUpdates, pending.rememberDevice)
    // Checkout can begin while local sign-out cleanup is pending. A later
    // sign-out still supersedes this attempt and its recovery writes.
    const generation = captureSessionBoundary(false)
    let recovery = getOrCreatePaidSignupRecoveryIdentity(recoveryScope)
    const attemptId = crypto.randomUUID()
    const stillAttempting = () => generation() && get().pendingSignup?.paidSignupAttemptId === attemptId
    set({ pendingSignup: { ...pending, paidSignupAttemptId: attemptId }, isLoading: true, error: null })
    try {
      const parsedReturnUrl = new URL(returnUrl, window.location.origin)
      if (parsedReturnUrl.origin !== window.location.origin) throw new Error('Annual signup return URL must stay on this origin.')
      const absoluteReturnUrl = parsedReturnUrl.toString()
      const dispatch = (identity: PaidSignupRecoveryIdentity) => {
        if (!stillAttempting()) throw new Error('Signup was superseded.')
        // A lost start response is not evidence no payment authority exists.
        // Attach the exact existing recovery identity before dispatch so the
        // pending route can reconcile it without minting a replacement.
        // Initialize before dispatch, even when this tab has never redirected.
        // Flush the warning into the rendered UI before the next fallible operation.
        flushSync(() => {
          set({ pendingSignup: { ...pending, paidSignupAttemptId: attemptId,
            billingContractVersion: 2, paymentSessionToken: identity.recoverySecret,
            paymentSessionRequestKey: identity.requestKey, paymentMethod: provider } })
          const current = get().pendingSignup
          if (!current || !stillAttempting()) throw new Error('Signup was superseded.')
          signupRedirectCheckpoint.save(current, selectedInterval)
        })
        if (!stillAttempting()) throw new Error('Signup was superseded.')
        return startSignupAnnualPayment({ fetcher: fetch, billingApiUrl: BILLING_API_URL, checkoutIntentToken, email: pending.email, requestKey: identity.requestKey, recoverySecret: identity.recoverySecret, wantsProductUpdates: pending.wantsProductUpdates === true, rememberDevice: pending.rememberDevice === true, returnUrl: absoluteReturnUrl })
      }
      let payment: Awaited<ReturnType<typeof startSignupAnnualPayment>>
      try {
        payment = await dispatch(recovery)
      } catch (err) {
        // Billing names only the key just presented: its session was released by
        // email proof. Retire exactly that pair, then start once with a fresh one.
        if (!isBillingProblem(err, 409, 'payment-identity-retired')
          || !stillAttempting()
          || !retireExactPaidSignupRecoveryIdentity(recoveryScope, recovery)) throw err
        signupRedirectCheckpoint.clearIfRequestKey(recovery.requestKey)
        if (!stillAttempting()) throw new Error('Signup was superseded.')
        recovery = getOrCreatePaidSignupRecoveryIdentity(recoveryScope)
        payment = await dispatch(recovery)
      }
      if (payment.kind !== provider) throw new Error('Billing returned the wrong payment provider.')
      const current = get().pendingSignup
      if (!current || !stillAttempting() || paidSignupRecoveryScope(current.email, current.wantsProductUpdates, current.rememberDevice) !== recoveryScope) throw new Error('Signup was superseded.')
      set({
        pendingSignup: {
          ...current,
          billingContractVersion: 2,
          paymentSessionToken: payment.paymentSessionToken,
          paymentSessionRequestKey: recovery.requestKey,
          paymentMethod: payment.kind,
          paidSignupAttemptId: undefined,
        },
        isLoading: false,
      })
      return { clientSecret: payment.kind === 'stripe' ? payment.clientSecret : null, cryptoCheckoutUrl: payment.kind === 'btcpay' ? payment.cryptoCheckoutUrl : null, cryptoInvoiceId: payment.kind === 'btcpay' ? payment.cryptoInvoiceId : null, cryptoInvoiceLookupToken: payment.kind === 'btcpay' ? payment.cryptoInvoiceLookupToken : null, paymentSessionToken: payment.paymentSessionToken }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not start annual payment.'
      if (get().pendingSignup?.paidSignupAttemptId === attemptId) set({ error: message, isLoading: false }); throw err
    }
  },

  clearPendingSignupPaymentRecovery: (release) => {
    const pending = get().pendingSignup
    if (!pending || pending.provisionedUser) return
    // A terminal response must be bound to the currently visible recovery
    // capability before either storage or UI state is released. This compare
    // guards stale/reloaded tabs and async recovery races from deleting a
    // replacement invoice for the same email scope.
    if (pending.email.trim().toLowerCase() !== release.email.trim().toLowerCase()
      || pending.paymentSessionRequestKey !== release.requestKey
      || pending.paymentSessionToken !== release.recoverySecret) return
    const exactRelease: PaidSignupRecoveryRelease = {
      ...release,
      wantsProductUpdates: release.wantsProductUpdates ?? pending.wantsProductUpdates,
      rememberDevice: release.rememberDevice ?? pending.rememberDevice,
    }
    if (!releaseExactPaidSignupRecoveryIdentity(exactRelease)) return
    signupRedirectCheckpoint.clear()
    for (const key of ['silentsuite-pending-crypto-invoice', 'silentsuite-pending-crypto-token', 'silentsuite-pending-crypto-recovery-context', 'silentsuite-pending-crypto-return-to']) {
      try { sessionStorage.removeItem(key) } catch { /* Exact release remains authoritative in memory. */ }
    }
    set({
      pendingSignup: {
        ...pending,
        paymentSessionToken: undefined,
        paymentSessionRequestKey: undefined,
        paymentMethod: undefined,
        paidSignupAttemptId: undefined,
      },
    })
  },

  retirePaidSignupRecoveryIdentity: (requestKey) => {
    // An empty key would clear every identity; only an exact key is retired.
    if (!requestKey) return
    clearPaidSignupRecoveryIdentity(requestKey)
    signupRedirectCheckpoint.clearIfRequestKey(requestKey)
    try {
      const context = JSON.parse(sessionStorage.getItem('silentsuite-pending-crypto-recovery-context') ?? 'null') as { requestKey?: unknown } | null
      if (context?.requestKey === requestKey) {
        for (const key of ['silentsuite-pending-crypto-invoice', 'silentsuite-pending-crypto-token', 'silentsuite-pending-crypto-recovery-context', 'silentsuite-pending-crypto-return-to']) sessionStorage.removeItem(key)
      }
    } catch { /* Unreadable storage holds no usable capability. */ }
    const pending = get().pendingSignup
    if (pending?.paymentSessionRequestKey === requestKey && !pending.provisionedUser) {
      set({ pendingSignup: { ...pending, paymentSessionToken: undefined, paymentSessionRequestKey: undefined, paymentMethod: undefined } })
    }
  },

  signup: async (planId: string, trialPath: string) => {
    const pending = get().pendingSignup
    if (!pending) throw new Error('No pending signup')
    const isLocalServerSignup = isSelfHosted || isCustomServer(pending.serverUrl) || planId === 'self-hosted'
    if (isLocalServerSignup) {

      // Self-hosted: if user opted in, subscribe to newsletter on the SilentSuite API
      if (isSelfHosted && pending.wantsProductUpdates) {
        try {
          const res = await fetch(`${BILLING_API_URL}/newsletter/subscribe`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: pending.email, source: 'self_hosted' }),
          })
          if (!res.ok) logger.warn('Newsletter subscribe failed:', res.status)
        } catch (err) {
          logger.warn('Newsletter subscribe failed:', err)
        }
      }

      // Self-hosted: store provisioned data but do NOT authenticate yet.
      // completeSignup() will finalize after vault creation.
      set({
        pendingSignup: {
          ...pending,
          provisionedUser: { id: 'self-hosted', planId: 'self-hosted', isAdmin: true },
          provisionedSubscriptionStatus: 'active',
        },
        isLoading: false,
      })
      return { clientSecret: null, cryptoCheckoutUrl: null, cryptoInvoiceId: null, cryptoInvoiceLookupToken: null, paymentSessionToken: null }
    }

    throw new Error('Hosted signup requires a fresh annual offer and checkout authority.')
  },

  finalizePaidSignup: signupSingleFlight(async () => {
    const pending = get().pendingSignup
    if (isCustomServer(pending?.serverUrl)) {
      throw new Error('Paid signup is not available for custom servers.')
    }
    const savedEtebaseSession = await secureGet('etebase_session')
    if (!pending || !savedEtebaseSession || !pending.paymentSessionToken) {
      throw new Error('No completed payment session. Please start signup again.')
    }
    if (pending.provisionedUser) {
      await establishSignupBillingSession(pending, get, set)
      return { clientSecret: null, cryptoCheckoutUrl: null, cryptoInvoiceId: null, cryptoInvoiceLookupToken: null, paymentSessionToken: null }
    }
    if (get().pendingSignup !== pending) throw new Error('Signup was superseded.')
    const expectedPaymentSessionToken = pending.paymentSessionToken
    const expectedRequestKey = pending.paymentSessionRequestKey
    const attemptId = crypto.randomUUID()
    set({ pendingSignup: { ...pending, paidSignupAttemptId: attemptId }, isLoading: true, error: null })
    try {
      const { issueBillingLinkProof } = await import('@/app/lib/etebase-auth')
      const etebaseLinkProof = await issueBillingLinkProof(savedEtebaseSession)
      const v2 = pending.billingContractVersion === 2
      const res = await fetch(`${BILLING_API_URL}${v2 ? '/auth/signup/finalize-payment/v2' : '/auth/signup/finalize-payment'}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
        body: JSON.stringify(v2 ? { contractVersion: 2, etebaseLinkProof, paymentSessionToken: pending.paymentSessionToken } : { etebaseLinkProof, paymentSessionToken: pending.paymentSessionToken }),
        credentials: 'include',
      })
      if (!res.ok) {
        const errData = await res.json().catch(() => null)
        throw new Error(errData?.detail ?? 'Could not finish signup')
      }
      const data: unknown = await res.json().catch(() => null)
      if (v2 && !isExactV2PaidFinalization(data, pending.email)) throw new Error('Billing did not confirm an annual signup.')
      if (!data || typeof data !== 'object') throw new Error('Billing did not return signup completion.')
      const completion = data as {
        id?: unknown
        planId?: unknown
        isAdmin?: unknown
        earlyAdopter?: unknown
        provisioningStatus?: unknown
        rememberDevice?: unknown
      }
      const isAdmin = completion.isAdmin === true
      const current = get().pendingSignup
      if (!current || current.paidSignupAttemptId !== attemptId || current.paymentSessionToken !== expectedPaymentSessionToken || current.paymentSessionRequestKey !== expectedRequestKey) throw new Error('Signup was superseded.')
      const completed: PendingSignup = {
          ...current,
          paidSignupAttemptId: undefined,
          provisionedUser: { id: typeof completion.id === 'string' ? completion.id : '', planId: typeof completion.planId === 'string' ? completion.planId : null, isAdmin },
          provisionedSubscriptionStatus: typeof completion.provisioningStatus === 'string' ? completion.provisioningStatus : 'active',
          earlyAdopter: completion.earlyAdopter === true,
          rememberDevice: completion.rememberDevice === true,
      }
      set({ pendingSignup: completed })
      await establishSignupBillingSession(completed, get, set)
      return {
        clientSecret: null,
        cryptoCheckoutUrl: null,
        cryptoInvoiceId: null,
        cryptoInvoiceLookupToken: null,
        paymentSessionToken: null,
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not finish signup'
      if (get().pendingSignup?.paidSignupAttemptId === attemptId) set({ error: message, isLoading: false })
      throw err
    }
  }),

  recoverCompletedSignupSession: signupSingleFlight(async (password?: string) => {
    let pending = get().pendingSignup
    if (!pending?.provisionedUser) throw new Error('No completed signup is available to recover.')
    // Local-server completion never requires a hosted Billing session.
    if (isSelfHosted || isCustomServer(pending.serverUrl)) return
    const generation = captureSessionBoundary(false)
    const boundary = captureSessionBoundary()
    pending = { ...pending, billingSessionUserId: undefined, sessionBoundary: password ? boundary : pending.sessionBoundary }
    set({ pendingSignup: pending, isLoading: true, error: null })
    try {
      if (password) {
        // Recover the existing account, never sign up or re-submit payment.
        const { etebaseLogIn } = await import('@/app/lib/etebase-auth')
        const { savedSession } = await etebaseLogIn(pending.email, password, pending.serverUrl)
        const stillAttempting = () => get().pendingSignup === pending && generation()
        const current = () => stillAttempting() && boundary()
        await admitReplacement(boundary, stillAttempting)
        if (!current()) throw new Error('Signup was superseded.')
        // Tab only; establishSignupBillingSession keeps it on the device once Billing confirms.
        await secureSet('etebase_session', savedSession, { persist: false, current })
        if (!current()) throw new Error('Signup was superseded.')
      }
      if (get().pendingSignup !== pending) throw new Error('Signup was superseded.')
      if (!await secureGet('etebase_session')) {
        throw new Error('Enter your existing account password to finish signing in. Your payment will not be submitted again.')
      }
      await establishSignupBillingSession(pending, get, set)
    } catch (error) {
      if (get().pendingSignup === pending) {
        const message = password
          ? 'Could not sign in. Check your existing account password and try again. Your payment will not be submitted again.'
          : error instanceof Error ? error.message : SIGNUP_SESSION_ERROR
        set({ error: message, isLoading: false })
        throw new Error(message)
      }
      throw error
    }
  }),

  completeSignup: () => {
    const pending = get().pendingSignup
    if (!pending?.provisionedUser) {
      logger.warn('completeSignup called without provisioned data')
      return
    }
    if (readPendingSignOut() !== null || (pending.sessionBoundary && !pending.sessionBoundary())) throw new Error('Signup was superseded.')
    if (!isSelfHosted && !isCustomServer(pending.serverUrl)
      && pending.billingSessionUserId !== pending.provisionedUser.id) {
      throw new Error('Your account is set up, but the Billing session is not confirmed. Retry to finish signing in.')
    }
    signupRedirectCheckpoint.clear()
    // Clear the signup-in-progress flag so restoreSession works normally
    clearPaidSignupRecoveryIdentity()
    if (typeof window !== 'undefined') {
      try {
        sessionStorage.removeItem('silentsuite-signup-in-progress')
      } catch {
        // Signup completion must not be interrupted by unavailable tab storage.
      }
    }
    // Sync admin cookie so middleware allows /admin access
    syncAdminCookie(pending.provisionedUser.isAdmin, pending.rememberDevice === true)
    if (!isSelfHosted && !isCustomServer(pending.serverUrl)) {
      markHostedValidation(pending.provisionedUser.id, pending.rememberDevice === true)
    }
    set({
      user: {
        id: pending.provisionedUser.id,
        email: pending.email,
        planId: pending.provisionedUser.planId,
        isAdmin: pending.provisionedUser.isAdmin,
        rememberDevice: pending.rememberDevice === true,
        // A brand-new account has no legacy onboarding timestamp yet. The web
        // app no longer uses this field to show a startup modal.
        onboardedAt: null,
      },
      isAuthenticated: true,
      isLoading: false,
      pendingSignup: null,
      subscriptionStatus: pending.provisionedSubscriptionStatus ?? null,
      hostedAccess: null, ...clearedAccountNotice,
    })
  },

  login: async (email: string, password: string, serverUrl?: string, rememberDevice?: boolean) => {
    if (isDesktopBundle) { await desktopLogin(set, email, password, serverUrl, rememberDevice); return }
    const attempt = ++loginAttempt
    const generation = captureSessionBoundary(false)
    const boundary = captureSessionBoundary()
    const stillAttempting = () => attempt === loginAttempt && generation()
    set({ isLoading: true, error: null, signupUnfinished: false, signupPrefillEmail: null })
    try {
      const { etebaseLogIn } = await import('@/app/lib/etebase-auth')
      const { savedSession, accountFingerprint } = await etebaseLogIn(email, password, serverUrl)
      try {
        await admitReplacement(boundary, stillAttempting, { fingerprint: accountFingerprint })
      } catch {
        throw new Error('Device cleanup incomplete')
      }
      // A successful Etebase login may be an account switch in the same browser
      // profile. The offline queue holds item/collection UIDs and sealed
      // custody. After the credentials are verified but before storing a new
      // Etebase session, drop every record that does not belong to the account
      // that just signed in, so queued work from one account cannot replay into
      // another. The signing-in account keeps its own pending changes (e.g. a
      // re-login after a Billing outage signed this tab out). Without a
      // fingerprint the account is unknown, so the whole queue is cleared.
      // Failed login attempts never reach this point.
      // Reset all decrypted account-scoped stores at the same verified account
      // boundary so a partial restore cannot retain the prior account's data.
      const owner: AccountBoundaryOwner = { epoch: getAccountEpoch(), etebaseDestroyed: false }
      const current = () => stillAttempting() && boundary() && getAccountEpoch() === owner.epoch
      if (!(await resetInMemoryAccountState('login', current, owner)) || !current()) return
      if (!isAndroidBundle) {
        if (accountFingerprint) await clearOtherAccountsOfflineQueue(accountFingerprint, undefined, current)
        else await clearOfflineQueue(current)
      }
      if (!current()) return
      if (!isSelfHosted && !isCustomServer(serverUrl)) clearHostedValidationMarkers()
      // Hosted: tab only until the token exchange confirms "Keep me signed in".
      await secureSet('etebase_session', savedSession, { persist: keepsSessionOnDevice(serverUrl, false), current })
      try {
        const persistedSession = await secureGet('etebase_session')
        createLoginSessionPersistenceDiagnostics({
          etebaseServerUrl: serverUrl ?? ETEBASE_SERVER_URL,
          billingApiUrl: BILLING_API_URL,
          savedSession,
          rereadSession: persistedSession,
        }).persist()
      } catch (diagErr) {
        logger.warn('[auth-store] Session persistence diagnostics failed', getSafeErrorDetails(diagErr))
      }
      if (!current()) return

      if (isSelfHosted || isCustomServer(serverUrl)) {
        if (serverUrl) localStorage.setItem('silentsuite-server-url', serverUrl)
        else localStorage.removeItem('silentsuite-server-url')
        syncAdminCookie(true)
        clearSignupInProgressMarker()
        set({
          user: { id: 'self-hosted', email, planId: 'self-hosted', isAdmin: true, onboardedAt: null },
          isAuthenticated: true,
          isLoading: false,
          subscriptionStatus: 'active',
          hostedAccess: null, ...clearedAccountNotice,
        })
        return
      }

      // Logging in to the default server — clear any stale self-hosted URL
      localStorage.removeItem('silentsuite-server-url')

      const { issueBillingLinkProof } = await import('@/app/lib/etebase-auth')
      const etebaseLinkProof = await issueBillingLinkProof(savedSession, serverUrl)
      if (!current()) return
      const res = await fetch(`${BILLING_API_URL}/auth/token-exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
        body: JSON.stringify({ etebaseLinkProof, rememberDevice: rememberDevice === true }),
        credentials: 'include',
      })
      if (!current()) return

      if (res.status === 429) {
        await clearLocalAuthMaterial('invalid-hosted-auth', epoch => stillAttempting() && boundary() && getAccountEpoch() === epoch)
        set({ isLoading: false, error: AUTH_RATE_LIMIT_MESSAGE }); return
      }
      if (res.status === 404 || res.status === 409) {
        const problem = await Promise.resolve().then(() => res.json()).catch(() => null)
        if (!current()) return
        const type = problem && typeof problem === 'object' ? (problem as { type?: unknown }).type : null
        const isProblem = (code: string) => type === `https://api.silentsuite.io/errors/${code}`
        await clearLocalAuthMaterial('invalid-hosted-auth', epoch => stillAttempting() && boundary() && getAccountEpoch() === epoch, { owner })
        if (!current()) return
        if (res.status === 404 && isProblem('user-not-found')) {
          set({ isLoading: false, error: SIGNUP_UNFINISHED_MESSAGE, signupUnfinished: true, signupPrefillEmail: email }); return
        }
        if (res.status === 409 && isProblem('incomplete-signup')) {
          set({ isLoading: false, error: SIGNUP_NEEDS_SUPPORT_MESSAGE }); return
        }
        set({ isLoading: false, error: 'Account not fully set up. Please complete signup first.' }); return
      }
      if (!res.ok) {
        await clearLocalAuthMaterial('invalid-hosted-auth', epoch => stillAttempting() && boundary() && getAccountEpoch() === epoch)
        set({ isLoading: false, error: 'Login failed. Please check your credentials.' }); return
      }

      const data = await res.json()
      const confirmedRememberDevice = data.rememberDevice === true
      if (!current()) return
      if (confirmedRememberDevice) {
        await secureSet('etebase_session', savedSession, { persist: true, owner: data.id, current })
      } else {
        bindTabSession(data.id, savedSession)
        await dropDurableMaterialAfterConfirmedTabOnly(current)
      }
      // A newer sign-in in this tab may have started while the session was saved.
      if (!current()) return
      const isAdmin = data.isAdmin === true
      syncAdminCookie(isAdmin, confirmedRememberDevice)
      markHostedValidation(data.id, confirmedRememberDevice)
      clearSignupInProgressMarker()
      if (isAndroidBundle) rememberAndroidLoginFingerprint(owner.epoch, accountFingerprint)
      set({
        user: { id: data.id, email: data.email ?? email, planId: data.planId ?? 'free', isAdmin, emailVerified: data.emailVerified ?? false, rememberDevice: data.rememberDevice === true, etebasePrincipal: parseEtebasePrincipal(data.etebasePrincipal), onboardedAt: data.onboardedAt ?? null },
        isAuthenticated: true,
        isLoading: false,
        ...tupleForIdentity(get().user, data.id),
      })
    } catch (err) {
      if (!stillAttempting()) return
      const message = authErrorMessage(err)
      set({ isLoading: false, error: message })
    }
  },

  unlockEtebaseSession: async (email: string, password: string, serverUrl?: string) => {
    if (isDesktopBundle) { await desktopLogin(set, email, password, serverUrl); return }
    set({ isLoading: true, error: null })
    const unlockingUser = get().user
    // A Billing user's session lives on the hosted server only; a custom
    // server could hold an unrelated account under the same name or id.
    const hostedOwner = !isSelfHosted && !!unlockingUser && unlockingUser.id !== 'self-hosted'
    if (hostedOwner && isCustomServer(serverUrl)) {
      set({ isLoading: false, error: 'This account signs in on silentsuite.io. Leave the server field empty and try again.' })
      return
    }
    // With a recorded principal the server proves the account (whoami), so the
    // login name may differ from the Billing contact email. Without one, the
    // typed email must match the signed-in account as before.
    const principal = hostedOwner ? unlockingUser?.etebasePrincipal ?? null : null
    if (principal === 'malformed') {
      // Fail closed before any sign-in: no fresh session exists, nothing is stored.
      set({ isLoading: false, error: 'We could not confirm this account right now. Please try again.' })
      return
    }
    const currentEmail = unlockingUser?.email
    if (hostedOwner && principal === null && !currentEmail) {
      // Neither binding is known (e.g. the outage-recovery profile has no
      // contact email and no principal): nothing ties a sign-in to this
      // Billing owner, so refuse before signing in or storing anything.
      set({ isLoading: false, error: 'We could not confirm which account is signed in here. Please sign in again.' })
      return
    }
    if (principal === null && currentEmail && currentEmail.toLowerCase() !== email.toLowerCase()) {
      set({
        isLoading: false,
        error: 'Please unlock this browser with the email address already signed in on this device.',
      })
      return
    }
    const unlockEpoch = getAccountEpoch()
    const unlockGeneration = readLogoutGeneration()
    const boundary = captureSessionBoundary()
    const current = () => get().user === unlockingUser && getAccountEpoch() === unlockEpoch && readLogoutGeneration() === unlockGeneration && boundary()
    try {
      const { etebaseLogIn } = await import('@/app/lib/etebase-auth')
      const { savedSession } = await etebaseLogIn(email, password, hostedOwner ? undefined : serverUrl)
      let identity: import('@/app/lib/session-scope').SessionIdentity | null = null
      if (principal !== null) {
        const { verifySessionPrincipal } = await import('@/app/lib/login-email-change')
        const verified = await verifySessionPrincipal(savedSession, principal)
        if (!verified.ok) {
          set({
            isLoading: false,
            error: verified.reason === 'mismatch'
              ? 'Please unlock this browser with the email address of the account signed in on this device.'
              : 'We could not confirm this account right now. Please try again.',
          })
          return
        }
        identity = verified.identity
      }
      // The account changed while signing in (logout, another account): this
      // session belongs to nobody here any more.
      if (!current()) {
        set({ isLoading: false })
        return
      }
      // This is same-account recovery, not an account switch. Preserve queued
      // offline work while restoring the missing session blob, stored the way
      // Billing confirmed this device's sign-in.
      await secureSet('etebase_session', savedSession, {
        persist: keepsSessionOnDevice(serverUrl, unlockingUser?.rememberDevice),
        owner: unlockingUser?.id ?? null,
        ...(identity ? { identity } : {}),
        current,
      })
      if (!current()) return
      // Save the server selection only now that it has been verified.
      if (serverUrl) localStorage.setItem('silentsuite-server-url', serverUrl)
      else localStorage.removeItem('silentsuite-server-url')
      set({ isLoading: false })
    } catch (err) {
      const message = authErrorMessage(err)
      set({ isLoading: false, error: message })
    }
  },

  logout: async () => {
    // Another tab already logged this account out, and a newer account may own the shared
    // storage, cookie and server session by now: end only this tab, as its receiver does.
    if (hasLostLogoutGeneration()) {
      signedOutElsewhere()
      return
    }
    if (isDesktopBundle) return desktopLogout(set)
    const logoutEpoch = getAccountEpoch()
    let departingSession: DepartingSyncSession | null = null
    try {
      const account = useEtebaseStore.getState().account
      if (typeof account?.serverUrl === 'string' && typeof account?.authToken === 'string' && account.authToken) {
        departingSession = { serverUrl: account.serverUrl, token: account.authToken }
      }
    } catch {
      // An unavailable store cannot prevent local sign-out.
    }
    if (!isCurrentAccountEpoch(logoutEpoch)) return
    const fingerprint = isAndroidBundle ? useEtebaseStore.getState().accountFingerprint : null
    const operation = beginPendingSignOut()
    departingAndroidQueue = fingerprint ? { signOutId: operation.id, fingerprint } : null
    const departingEpoch = bumpAccountEpoch()
    establishLogoutGeneration(operation.generation)
    // Stop rendering protected account data before any network request or
    // asynchronous storage cleanup can yield.
    syncAdminCookie(false)
    clearDepartingSignup(false)
    set({ user: null, isAuthenticated: false, pendingSignup: null, signupRecoveryDurability: 'none', isLoading: false, error: null, signupUnfinished: false, signupPrefillEmail: null, subscriptionStatus: null, hostedAccess: null, ...clearedAccountNotice })
    // Synchronous subscribers can establish another account during publication.
    if (get().user !== null || getAccountEpoch() !== departingEpoch || !ownsPendingSignOut(operation)) return
    const cleanup = finishPendingSignOut(operation)
    await Promise.all([cleanup, endExplicitServerSessions(departingSession)])
  },

  invalidateAndroidSession: async () => {
    const generation = captureSessionBoundary()
    const { isAuthenticated, user } = get()
    if (!isAndroidBundle || !isAuthenticated || !generation() || checkAndroidSession(user?.email, androidBoundAccount()) !== 'mismatch') return
    const epoch = getAccountEpoch()
    const signedOut = (expectedEpoch: number) => generation() && get().user === null && getAccountEpoch() === expectedEpoch
    syncAdminCookie(false)
    set({ user: null, isAuthenticated: false, isLoading: false, subscriptionStatus: null, hostedAccess: null, ...clearedAccountNotice })
    if (!signedOut(epoch) || !isCurrentAccountEpoch(epoch)) return
    await deleteHostedServerSession('invalid-hosted-auth')
    if (!signedOut(epoch) || !isCurrentAccountEpoch(epoch)) return
    // Another account's session in this account's view: its changes are not kept (#1267).
    await clearLocalAuthMaterial('invalid-hosted-auth', signedOut, { keepLocalChanges: false })
  },

  refreshSession: async () => {
    if (isDesktopBundle) return refreshDesktopSubscription(set, get)
    const originalUser = get().user
    const epoch = getAccountEpoch()
    const generation = captureSessionBoundary()
    const current = () => generation() && getAccountEpoch() === epoch && get().user === originalUser
    const signedOut = (boundary: number) => generation() && get().user === null && getAccountEpoch() === boundary
    if (!current()) return false
    const storedServerUrl = typeof window !== 'undefined' ? localStorage.getItem('silentsuite-server-url') : null
    if (isSelfHosted || isCustomServer(storedServerUrl ?? undefined)) {
      settleSessionMaterial({ kind: 'device' })
      const hasSession = !!(await secureGet('etebase_session'))
      if (!current()) return false
      if (hasSession) {
        syncAdminCookie(true)
        set({ user: { id: 'self-hosted', email: '', planId: 'self-hosted', isAdmin: true, onboardedAt: null }, isAuthenticated: true, subscriptionStatus: 'active', hostedAccess: null, ...clearedAccountNotice })
        return true
      }
      syncAdminCookie(false)
      set({ user: null, isAuthenticated: false, subscriptionStatus: null, hostedAccess: null, ...clearedAccountNotice })
      return false
    }

    if (typeof window !== 'undefined' && localStorage.getItem(HOSTED_AUTH_INVALIDATED_KEY)) {
      // Signed out (here or in another tab): this tab's copy is no longer valid.
      removeTabMaterial()
      syncAdminCookie(false)
      set({ user: null, isAuthenticated: false, subscriptionStatus: null, hostedAccess: null, ...clearedAccountNotice })
      return false
    }

    try {
      const res = await fetch(`${BILLING_API_URL}/auth/refresh`, { method: 'POST', credentials: 'include', headers: { 'X-Requested-With': 'XMLHttpRequest' } })
      if (!current()) return false
      // Only treat the session as invalid on explicit auth failures. A 5xx
      // response or network blip would otherwise log out e.g. an unverified
      // user when the verify-banner re-checks on tab focus (see
      // EmailVerificationBanner).
      if (res.status === 401 || res.status === 403) {
        const pageText = await readPageTextAtSessionEnd()
        if (!current()) return false
        syncAdminCookie(false)
        set({ user: null, isAuthenticated: false, subscriptionStatus: null, hostedAccess: null, ...clearedAccountNotice })
        if (!signedOut(epoch)) return false
        await endSessionKeepingChanges('refresh auth failure', signedOut, epoch, pageText)
        return false
      }
      if (!res.ok) {
        logger.warn('[auth-store] Session refresh got non-OK response, leaving session intact:', res.status)
        return false
      }
      const data = await res.json()
      if (!current()) return false
      const rememberDevice = data.rememberDevice === true
      let refreshUnmarked = false
      if (!rememberDevice) {
        const marker = readHostedValidationMarker()
        refreshUnmarked = !marker || marker.rememberDevice !== false || marker.userId !== data.id
        const otherTab = refreshUnmarked && await hasLiveOtherHostedSessionTab(data.id)
        if (!current()) return false
        if (refreshUnmarked && !otherTab) {
          const pageText = await readPageTextAtSessionEnd()
          if (!current()) return false
          syncAdminCookie(false)
          set({ user: null, isAuthenticated: false, subscriptionStatus: null, hostedAccess: null, ...clearedAccountNotice })
          if (!signedOut(epoch)) return false
          await endSessionKeepingChanges('invalid-hosted-auth', signedOut, epoch, pageText)
          return false
        }
      }
      // Decide where this tab may read its session before anything is published.
      settleSessionMaterial(rememberDevice ? { kind: 'device', owner: data.id } : refreshUnmarked ? { kind: 'untrusted-tab' } : { kind: 'tab', owner: data.id })
      if (rememberDevice) await dropForeignStoredSession(data.id, current)
      else await dropDurableMaterialAfterConfirmedTabOnly(current)
      if (!current()) return false
      const isAdmin = data.isAdmin === true
      if (get().user?.id !== data.id) {
        const owner: AccountBoundaryOwner = { epoch, etebaseDestroyed: false }
        const owned = () => generation() && get().user === originalUser && getAccountEpoch() === owner.epoch
        // Recheck after resuming: microtasks queued by the reset run before this continuation.
        if (!(await resetInMemoryAccountState('login', owned, owner)) || !owned()) return false
      }
      syncAdminCookie(isAdmin, rememberDevice)
      markHostedValidation(data.id, rememberDevice)
      set({ user: { id: data.id, email: data.email ?? '', planId: data.planId ?? 'free', isAdmin, emailVerified: data.emailVerified ?? false, rememberDevice, etebasePrincipal: parseEtebasePrincipal(data.etebasePrincipal), onboardedAt: data.onboardedAt ?? null }, isAuthenticated: true, ...tupleForIdentity(get().user, data.id) })
      // Learn a login name changed elsewhere; never blocks or fails the refresh.
      void import('@/app/lib/login-email-change').then((m) => m.syncLoginIdentity()).catch(() => undefined)
      return true
    } catch (err) {
      logger.warn('[auth-store] Session refresh failed (network), leaving session intact:', err)
      return false
    }
  },

  restoreSession: async () => {
    if (isDesktopBundle) { await restoreDesktopSession(set); return }
    // Changes kept at a session end are deleted 30 days later, at the next start, with the record
    // that the session ended (#1267).
    void deleteExpiredKeptChanges()
    void clearExpiredSessionEnded(KEPT_CHANGES_MS).catch(() => undefined)
    // Every continuation belongs to the boundary this restore began in; only its
    // own reset may replace the token. Another account's arrival ends it silently.
    const originalUser = get().user
    const owner: AccountBoundaryOwner = { epoch: getAccountEpoch(), etebaseDestroyed: false }
    const generation = captureSessionBoundary()
    const current = () => generation() && get().user === originalUser && getAccountEpoch() === owner.epoch
    const signedOut = (epoch = owner.epoch) => generation() && get().user === null && getAccountEpoch() === epoch
    const clearSignedOut = () => clearLocalAuthMaterial('invalid-hosted-auth', signedOut)

    const pending = readPendingSignOut()
    if (pending !== null || !current()) {
      syncAdminCookie(false)
      set({ user: null, isAuthenticated: false, isLoading: false, subscriptionStatus: null, hostedAccess: null, ...clearedAccountNotice })
      if (pending && get().user === null && getAccountEpoch() === owner.epoch) await finishPendingSignOut(pending)
      return
    }

    // Run one-time migration from localStorage to IndexedDB
    await migrateFromLocalStorage()
    if (!current()) return

    // If a signup is in progress (pendingSignup exists or flag in sessionStorage),
    // do NOT restore the session — the user must complete the signup flow first.
    const signupInProgress = typeof window !== 'undefined' && sessionStorage.getItem('silentsuite-signup-in-progress')
    if (signupInProgress) {
      set({ user: null, isAuthenticated: false, isLoading: false, subscriptionStatus: null, hostedAccess: null, ...clearedAccountNotice })
      return
    }

    const storedServerUrl = typeof window !== 'undefined' ? localStorage.getItem('silentsuite-server-url') : null
    if (isSelfHosted || isCustomServer(storedServerUrl ?? undefined)) {
      settleSessionMaterial({ kind: 'device' })
      const hasSession = !!(await secureGet('etebase_session'))
      if (!current()) return
      if (hasSession) {
        syncAdminCookie(true)
        set({ user: { id: 'self-hosted', email: '', planId: 'self-hosted', isAdmin: true, onboardedAt: null }, isAuthenticated: true, isLoading: false, subscriptionStatus: 'active', hostedAccess: null, ...clearedAccountNotice })
      } else {
        syncAdminCookie(false)
        set({ user: null, isAuthenticated: false, isLoading: false, subscriptionStatus: null, hostedAccess: null, ...clearedAccountNotice })
      }
      return
    }

    if (typeof window !== 'undefined' && localStorage.getItem(HOSTED_AUTH_INVALIDATED_KEY)) {
      // Signed out (here or in another tab): this tab's copy is no longer valid.
      removeTabMaterial()
      syncAdminCookie(false)
      set({ user: null, isAuthenticated: false, isLoading: false, subscriptionStatus: null, hostedAccess: null, ...clearedAccountNotice })
      return
    }

    const loginAtStart = loginAttempt
    set({ isLoading: true, error: null })
    let confirmedRefreshRetrySequence = false
    // Each request below, and the body read that follows it, has its own deadline.
    let deadline = billingRequestDeadline()
    try {
      let res = await fetch(`${BILLING_API_URL}/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
        signal: deadline.signal,
      })

      // Three total requests; only this exact transient problem retries.
      for (let attempt = 1; ; attempt += 1) {
        if (!current()) return
        if (res.status !== 503) break

        const problem: unknown = await res.clone().json().catch(error => {
          if (confirmedRefreshRetrySequence) throw error
          return null
        })
        deadline.end()
        if (!current()) return
        if (!isRecord(problem)
          || problem.type !== 'https://api.silentsuite.io/errors/refresh-unconfirmed'
          || problem.status !== 503) {
          break
        }

        // Enter only after parsing confirmed this problem and ownership
        // remained current. Retain this through subsequent response reads.
        confirmedRefreshRetrySequence = true

        if (attempt === 3) {
          set({ isLoading: false, error: AUTH_REFRESH_RETRY_MESSAGE })
          return
        }

        const delay = refreshRetryDelayMs(res.headers.get('retry-after'))
        await new Promise<void>(resolve => setTimeout(resolve, delay))
        if (!current()) return

        try {
          deadline = billingRequestDeadline()
          // Do not capture or replay a Cookie header. The browser attaches
          // whichever cookies it currently owns when each request starts.
          res = await fetch(`${BILLING_API_URL}/auth/refresh`, {
            method: 'POST',
            credentials: 'include',
            headers: { 'X-Requested-With': 'XMLHttpRequest' },
            signal: deadline.signal,
          })
        } catch {
          if (!current()) return
          set({ isLoading: false, error: AUTH_REFRESH_RETRY_MESSAGE })
          return
        }
      }

      if (!current()) return
      if (!res.ok) confirmedRefreshRetrySequence = false
      // The deadline covers the answer only: once it is read, a later error is not a timeout.
      const data = res.ok ? await res.json() : null
      deadline.end()
      if (res.ok) {
        if (!current()) return
        confirmedRefreshRetrySequence = false
        const rememberDevice = data.rememberDevice === true
        let restoreUnmarked = false
        if (!rememberDevice) {
          const marker = readHostedValidationMarker()
          const unmarked = !marker || marker.rememberDevice !== false || marker.userId !== data.id
          restoreUnmarked = unmarked
          const otherTab = unmarked && await hasLiveOtherHostedSessionTab(data.id)
          if (!current()) return
          if (unmarked && !otherTab) {
            syncAdminCookie(false)
            set({ user: null, isAuthenticated: false, isLoading: false, subscriptionStatus: null, hostedAccess: null, ...clearedAccountNotice })
            if (!signedOut()) return
            await endSessionKeepingChanges('invalid-hosted-auth', signedOut, owner.epoch)
            return
          }
        }
        // Decide where this tab may read its session before anything is published.
        settleSessionMaterial(rememberDevice ? { kind: 'device', owner: data.id } : restoreUnmarked ? { kind: 'untrusted-tab' } : { kind: 'tab', owner: data.id })
        if (rememberDevice) await dropForeignStoredSession(data.id, current)
        else await dropDurableMaterialAfterConfirmedTabOnly(current)
        if (!current()) return
        const isAdmin = data.isAdmin === true
        // Recheck after resuming: microtasks queued by the reset run before this continuation.
        if (get().user?.id !== data.id && (!(await resetInMemoryAccountState('login', current, owner)) || !current())) return
        syncAdminCookie(isAdmin, rememberDevice)
        markHostedValidation(data.id, rememberDevice)
        set({
          user: {
            id: data.id,
            email: data.email ?? '',
            planId: data.planId ?? 'free',
            isAdmin,
            emailVerified: data.emailVerified ?? false,
            rememberDevice,
            etebasePrincipal: parseEtebasePrincipal(data.etebasePrincipal),
            onboardedAt: data.onboardedAt ?? null,
          },
          isAuthenticated: true,
          isLoading: false,
          error: null,
          ...tupleForIdentity(get().user, data.id),
        })
      } else if (res.status === 401 || res.status === 403) {
        syncAdminCookie(false)
        set({ user: null, isAuthenticated: false, isLoading: false, subscriptionStatus: null, hostedAccess: null, ...clearedAccountNotice })
        if (!signedOut()) return
        await endSessionKeepingChanges('restore auth failure', signedOut, owner.epoch)
      } else if (res.status === 429) {
        syncAdminCookie(false)
        if (isAndroidBundle && androidBoundAccount() !== null) {
          // A rate limit does not revoke the remembered session in this account's private profile.
          settleSessionMaterial({ kind: 'signed-out' })
          set({ user: null, isAuthenticated: false, isLoading: false, error: AUTH_REFRESH_RETRY_MESSAGE, subscriptionStatus: null, hostedAccess: null, ...clearedAccountNotice })
          return
        }
        set({ user: null, isAuthenticated: false, isLoading: false, subscriptionStatus: null, hostedAccess: null, ...clearedAccountNotice })
        // Signed out here: only existence matters, in this tab or in IndexedDB.
        const hasEtebaseSession = !!(await secureGet('etebase_session'))
          || !!(await secureGet('etebase_session', { storedOnly: true }))
        if (!signedOut()) return
        const marker = readHostedValidationMarker()
        const activeTabMarker = hasEtebaseSession ? readOtherActiveHostedSessionTab() : null
        if (hasEtebaseSession && !marker && !activeTabMarker) await clearSignedOut()
      } else if (res.status >= 400 && res.status < 500) {
        syncAdminCookie(false)
        set({ user: null, isAuthenticated: false, isLoading: false, subscriptionStatus: null, hostedAccess: null, ...clearedAccountNotice })
        if (!signedOut()) return
        await endSessionKeepingChanges('restore auth failure', signedOut, owner.epoch)
      } else {
        syncAdminCookie(false)
        set({ user: null, isAuthenticated: false, isLoading: false, subscriptionStatus: null, hostedAccess: null, ...clearedAccountNotice })
      }
    } catch (err) {
      // Read before any await below: the deadline fired while the request or its body read was pending.
      const timedOut = deadline.signal.aborted
      if (confirmedRefreshRetrySequence) {
        if (!current()) return
        set({ isLoading: false, error: AUTH_REFRESH_RETRY_MESSAGE })
        return
      }
      // Network error — billing API is unreachable.
      logger.warn('[auth-store] Session restore failed (network):', err)
      // Only this restore's unchanged boundary may touch this tab's material.
      if (!current()) return
      // Decide this tab's read scope from its own marker: a non-remembered
      // session is read only from this tab, and an unmarked tab has none.
      // Offline there is no Billing confirmation, so nothing durable is removed
      // here; without marker or live peer the existing cleanup below still
      // finds and clears a durable copy.
      const settleMarker = readHostedValidationMarker()
      const settlePeer = settleMarker ? null : readOtherActiveHostedSessionTab()
      settleSessionMaterial(settleMarker
        ? (settleMarker.rememberDevice ? { kind: 'device', owner: settleMarker.userId } : { kind: 'tab', owner: settleMarker.userId })
        : settlePeer ? { kind: 'untrusted-tab' } : { kind: 'signed-out' })
      if (settleMarker?.rememberDevice) {
        await dropForeignStoredSession(settleMarker.userId, current)
        if (!current()) return
      }
      // If a valid Etebase session exists, enter degraded mode instead of kicking the user out.
      const hasEtebaseSession = !!(await secureGet('etebase_session'))
        || (!settleMarker && !settlePeer && !!(await secureGet('etebase_session', { storedOnly: true })))
      // A signed-out state here may be another operation's (e.g. a logout awaiting
      // its DELETE); only this restore's unchanged boundary may publish or clear.
      if (!current()) return
      const marker = readHostedValidationMarker()
      const activeTabMarker = hasEtebaseSession ? readOtherActiveHostedSessionTab() : null
      if (hasEtebaseSession && marker) {
        // Preserve the legacy onboardedAt metadata shape while billing is down;
        // startup UI no longer depends on this field.
        set({
          user: { id: marker.userId, email: '', planId: 'unknown', isAdmin: false, rememberDevice: marker.rememberDevice, onboardedAt: new Date().toISOString() },
          isAuthenticated: true,
          isLoading: false,
          subscriptionStatus: 'billing_unavailable',
          hostedAccess: null, ...clearedAccountNotice,
        })
      } else if (hasEtebaseSession && activeTabMarker) {
        set({
          user: { id: activeTabMarker.userId, email: '', planId: 'unknown', isAdmin: false, rememberDevice: false, onboardedAt: new Date().toISOString() },
          isAuthenticated: true,
          isLoading: false,
          subscriptionStatus: 'billing_unavailable',
          hostedAccess: null, ...clearedAccountNotice,
        })
      } else {
        syncAdminCookie(false)
        const retryAndroidRestore = isAndroidBundle && androidBoundAccount() !== null
        set({ user: null, isAuthenticated: false, isLoading: false, subscriptionStatus: null, hostedAccess: null, ...clearedAccountNotice })
        if (retryAndroidRestore && signedOut()) {
          // Stay signed out until Billing verifies the profile on a later retry.
          set({ error: AUTH_REFRESH_RETRY_MESSAGE })
          return
        }
        // A request that ran out of time shows only a slow network, so it skips
        // this cleanup: this tab is signed out and keeps its stored session and
        // queued offline edits, as after a 5xx answer. A dropped connection clears.
        // Subscribers of that publication may establish another account; cleanup
        // invalidates the epoch before its own checks, so recheck first.
        if (hasEtebaseSession && !timedOut && signedOut()) await clearSignedOut()
      }
    } finally {
      deadline.end()
      if (!generation() && originalUser === null && get().user === null && getAccountEpoch() === owner.epoch && loginAttempt === loginAtStart && !get().pendingSignup) {
        set({ isLoading: false })
      }
    }
  },

  fetchSubscription: async () => {
    if (isDesktopBundle) { await refreshDesktopSubscription(set, get); return }
    await readSubscription(set, get)
  },

  claimTrialExpiryRefresh: (trialEndsAt: string) => {
    if (isDesktopBundle) { void refreshDesktopSubscription(set, get); return false }
    const user = get().user
    const epoch = getAccountEpoch()
    if (!user || !isCurrentAccountEpoch(epoch)) return false
    const claimed = get().trialExpiryRefreshClaim
    // In-flight and settled claims coalesce; only a claim whose owned read failed is re-admitted.
    if (claimed && claimed.epoch === epoch && claimed.userId === user.id && claimed.trialEndsAt === trialEndsAt && !claimed.failed) return false
    const claim: TrialExpiryRefreshClaim = { epoch, userId: user.id, trialEndsAt, readSequence: subscriptionRequestSequence + 1, response: null, failed: false }
    set({ trialExpiryRefreshClaim: claim, accountNoticeCheckedAt: Date.now() })
    void (async () => {
      if (await readSubscription(set, get) !== 'same-account-replaced') return
      // A fresh user object for the same account and boundary discarded the read: exactly one
      // freshly owned continuation, only if no read has started since. Sign-out, another account,
      // a reset (which clears the claim) and a newer read (which settles the claim itself) get none.
      if (get().trialExpiryRefreshClaim !== claim || subscriptionRequestSequence !== claim.readSequence) return
      await readSubscription(set, get)
    })()
    return true
  },

  refreshStaleAccountNotice: () => {
    if (isDesktopBundle) { void refreshDesktopSubscription(set, get); return }
    const checkedAt = get().accountNoticeCheckedAt
    if (!get().user || (checkedAt !== null && Date.now() - checkedAt <= ACCOUNT_NOTICE_MAX_AGE_MS)) return
    // Marked before the read so every visible countdown shares this one refresh.
    set({ accountNoticeCheckedAt: Date.now() })
    void get().fetchSubscription()
  },

  retryBillingConnection: async () => {
    if (isDesktopBundle) return refreshDesktopSubscription(set, get, true)
    const generation = captureSessionBoundary()
    if (!generation()) return false
    const storedServerUrl = typeof window !== 'undefined' ? localStorage.getItem('silentsuite-server-url') : null
    if (isSelfHosted || isCustomServer(storedServerUrl ?? undefined)) return true

    if (typeof window !== 'undefined' && localStorage.getItem(HOSTED_AUTH_INVALIDATED_KEY)) return false

    // As in restoreSession: only this retry's own reset may replace its boundary token.
    const originalUser = get().user
    const owner: AccountBoundaryOwner = { epoch: getAccountEpoch(), etebaseDestroyed: false }
    // The live owner L is this retry's original user and boundary (generation-aware); the
    // refreshed identity S is only staged until both reads are valid.
    const current = () => generation() && get().user === originalUser && isCurrentAccountEpoch(owner.epoch)
    const signedOut = (epoch = owner.epoch) => generation() && get().user === null && getAccountEpoch() === epoch

    // Each request below, and the body read that follows it, has its own deadline.
    let deadline = billingRequestDeadline()
    try {
      // Sequential: the refresh is validated before the subscription is read, and state is
      // applied only if BOTH succeed.
      const refreshRes = await fetch(`${BILLING_API_URL}/auth/refresh`, { method: 'POST', credentials: 'include', headers: { 'X-Requested-With': 'XMLHttpRequest' }, signal: deadline.signal })
      if (!current()) return false
      if (refreshRes.status === 401 || refreshRes.status === 403 || (refreshRes.status >= 400 && refreshRes.status < 500 && refreshRes.status !== 429)) {
        const pageText = await readPageTextAtSessionEnd()
        if (!current()) return false
        syncAdminCookie(false)
        set({ user: null, isAuthenticated: false, subscriptionStatus: null, hostedAccess: null, ...clearedAccountNotice })
        if (!signedOut()) return false
        await endSessionKeepingChanges('retry auth failure', signedOut, owner.epoch, pageText)
        return false
      }
      if (!refreshRes.ok) return false
      const refreshData = await refreshRes.json()
      deadline.end()
      if (!current()) return false
      const rememberDevice = refreshData.rememberDevice === true
      let retryUnmarked = false
      if (!rememberDevice) {
        const marker = readHostedValidationMarker()
        const unmarked = !marker || marker.rememberDevice !== false || marker.userId !== refreshData.id
        retryUnmarked = unmarked
        const otherTab = unmarked && await hasLiveOtherHostedSessionTab(refreshData.id)
        if (!current()) return false
        if (unmarked && !otherTab) {
          const pageText = await readPageTextAtSessionEnd()
          if (!current()) return false
          syncAdminCookie(false)
          set({ user: null, isAuthenticated: false, subscriptionStatus: null, hostedAccess: null, ...clearedAccountNotice })
          if (!signedOut()) return false
          await endSessionKeepingChanges('invalid-hosted-auth', signedOut, owner.epoch, pageText)
          return false
        }
      }
      const sequence = ++subscriptionRequestSequence
      const latest = () => sequence === subscriptionRequestSequence
      const failOwnedExpiryClaim = () => {
        if (!current() || !latest() || get().user?.id !== refreshData.id) return
        set({ ...failExpiryClaim(get().trialExpiryRefreshClaim, refreshData.id, owner.epoch, sequence) })
      }
      deadline = billingRequestDeadline()
      const subRes = await fetch(`${BILLING_API_URL}/subscription`, { credentials: 'include', signal: deadline.signal }).catch(err => {
        failOwnedExpiryClaim()
        throw err
      })
      if (!current() || !subRes.ok) {
        failOwnedExpiryClaim()
        return false
      }
      const subData = await subRes.json().catch(err => {
        failOwnedExpiryClaim()
        throw err
      })
      if (!current() || !latest()) return false
      const isAdmin = refreshData.isAdmin === true
      // Only now may a different account replace L. The reset adopts its own epoch into
      // `owner` and checks request ownership at every checkpoint, so a newer read stops it
      // before any teardown; recheck after resuming, since microtasks queued by the reset run first.
      const ownedLatest = () => current() && latest()
      if (get().user?.id !== refreshData.id && (!(await resetInMemoryAccountState('login', ownedLatest, owner)) || !ownedLatest())) return false
      settleSessionMaterial(rememberDevice ? { kind: 'device', owner: refreshData.id } : retryUnmarked ? { kind: 'untrusted-tab' } : { kind: 'tab', owner: refreshData.id })
      if (rememberDevice) await dropForeignStoredSession(refreshData.id, ownedLatest)
      else await dropDurableMaterialAfterConfirmedTabOnly(ownedLatest)
      if (!ownedLatest()) return false
      syncAdminCookie(isAdmin, rememberDevice)
      markHostedValidation(refreshData.id, rememberDevice)
      set({
        user: { id: refreshData.id, email: refreshData.email ?? '', planId: refreshData.planId ?? 'free', isAdmin, emailVerified: refreshData.emailVerified ?? false, rememberDevice, etebasePrincipal: parseEtebasePrincipal(refreshData.etebasePrincipal), onboardedAt: refreshData.onboardedAt ?? null },
        isAuthenticated: true,
        subscriptionStatus: subData.status,
        hostedAccess: parseHostedAccess(subData.hostedAccess),
        accountNotice: parseAccountNotice(subData.accountNotice),
        accountNoticeCheckedAt: Date.now(),
        endedHistory: classifyEndedHistory(subData),
        // After every ownership, reset and latest-read check above: this retry's own verified
        // account, current boundary and read sequence. Another account never matches the claim.
        ...settleExpiryClaim(get().trialExpiryRefreshClaim, refreshData.id, owner.epoch, sequence, subData),
      })
      return true
    } catch (err) {
      logger.warn('[auth-store] retryBillingConnection failed:', err)
      return false
    } finally {
      deadline.end()
    }
  },

  markOnboarded: async () => {
    if (isDesktopBundle) return true
    const current = get().user
    if (!current) {
      // Defensive: nothing to update against. Caller should only invoke
      // this from a path that already has an authenticated user, but a
      // race during logout could land us here.
      return false
    }

    // Already onboarded — nothing to do, treat as success for any legacy callers.
    if (current.onboardedAt) return true

    // Self-hosted has no billing API to call. Stamp locally only for legacy
    // callers that still want an onboardedAt timestamp in memory.
    const storedServerUrl = typeof window !== 'undefined' ? localStorage.getItem('silentsuite-server-url') : null
    if (isSelfHosted || isCustomServer(storedServerUrl ?? undefined) || current.id === 'self-hosted') {
      set({ user: { ...current, onboardedAt: new Date().toISOString() } })
      return true
    }

    try {
      const res = await fetch(`${BILLING_API_URL}/account/onboarded`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
      })
      if (!res.ok) {
        // Don't update local legacy metadata on failure.
        logger.warn('[auth-store] markOnboarded failed:', res.status)
        return false
      }
      const data = await res.json()
      // Re-read user inside the success path — it may have changed during
      // the await (logout race). Only patch if the same user is still
      // signed in.
      const after = get().user
      if (!after || after.id !== current.id) return false
      set({ user: { ...after, onboardedAt: data.onboardedAt ?? new Date().toISOString() } })
      return true
    } catch (err) {
      logger.warn('[auth-store] markOnboarded network error:', err)
      return false
    }
  },

  setUser: (user: User | null) => set({ user, isAuthenticated: user !== null, ...tupleForIdentity(get().user, user?.id) }),
  clearError: () => set({ error: null, signupUnfinished: false }),

  saveSignupStateForRedirect: (selectedInterval) => {
    const pending = get().pendingSignup
    if (pending) signupRedirectCheckpoint.save(pending, selectedInterval)
  },

  restoreSignupStateFromRedirect: (options) => {
    const data = signupRedirectCheckpoint.restore(options?.retainForRecovery === true)
    if (!data) return null
    set({ pendingSignup: data.pendingSignup, signupRecoveryDurability: options?.retainForRecovery === true ? 'persisted' : 'memory-only' })
    try { sessionStorage.setItem('silentsuite-signup-in-progress', 'true') } catch { /* best effort */ }
    return data
  },
}))

let signedOutElsewhereInFlight = false

/**
 * Another tab logged out after this tab's account was bound. Only this tab's
 * memory is ended: no shared storage, cookie, list key or server session is
 * touched, since a newer account may own them by now.
 */
function signedOutElsewhere(): void {
  if (signedOutElsewhereInFlight || !hasLostLogoutGeneration()) return
  signedOutElsewhereInFlight = true
  const generation = boundLogoutGeneration()
  // No bump here: the lost generation already refuses this epoch, including work the
  // signed-out publication starts, until destroy() takes the boundary with the account.
  const epoch = getAccountEpoch()
  syncSignedOutElsewhereState()
  void import('@/app/stores/use-etebase-store').then((etebase) => {
    // Only the account bound under the lost generation, and only while no newer boundary began.
    const state = etebase.useEtebaseStore.getState()
    if (boundLogoutGeneration() !== generation || getAccountEpoch() !== epoch) return
    // Without a published account there is nothing to tear down; the binding still ends here.
    if (!state.account) {
      releaseLogoutGeneration()
      return
    }
    try {
      state.destroy()
    } catch (err) {
      logger.warn('[auth-store] Failed to end an account signed out in another tab:', err)
    }
  }).catch((err) => {
    logger.warn('[auth-store] Failed to load the Etebase store after a logout elsewhere:', err)
  }).finally(() => {
    signedOutElsewhereInFlight = false
  })
}

function syncSignedOutElsewhereState() {
  if (isDesktopBundle) {
    cancelDesktopOperations()
    useAuthStore.setState({ desktopCheckAt: null, desktopAuthIssue: null, desktopReadOnly: true, isLoading: false })
  }
  stopHostedActiveTabHeartbeat()
  // This tab's session copy, names and read scope belong to the account that was signed out.
  removeTabMaterial()
  setSessionScope(null)
  useAuthStore.setState({ user: null, isAuthenticated: false, isLoading: false, subscriptionStatus: null, hostedAccess: null, ...clearedAccountNotice })
}

let syncRefusalEpoch: number | null = null
/** The account boundary whose refused session stays: its note text or changes could not be kept. */
let refusedSessionStaysEpoch: number | null = null

/**
 * The sync server answered 401 outside sign-in: the session token was revoked
 * or expired (a password change elsewhere, for example). The session
 * ends here, keeping the account's local changes as other involuntary ends do
 * (#1267); on a hosted server the Billing session goes too, so the sign-in page
 * says what was kept. When the note text or the changes cannot be kept, the
 * session stays, as before. Returns true when that session end, or another session
 * end without Log out, runs or already ran for this account, false when it
 * does not apply (a request made for an earlier account, no account, a Log
 * out under way, the desktop app).
 */
export function endSessionAfterSyncRefusal(accountEpoch = getAccountEpoch()): boolean {
  if (isDesktopBundle || typeof window === 'undefined') return false
  const epoch = getAccountEpoch()
  if (epoch !== accountEpoch || hasLostLogoutGeneration() || readPendingSignOut() !== null) return false
  // Its note text or changes could not be kept, so this refused session stays, as before #1267:
  // each refused write shows its own error, and the text stays in its editor.
  if (refusedSessionStaysEpoch === epoch) return false
  // A session end that keeps this account's changes already runs, and read the note text in this
  // page before any save it refuses: that text goes with what it keeps. If the keep fails and the
  // session stays, its message says the server refused the session; later writes show their own.
  if (keepingAtSessionEnd?.epoch === epoch) return true
  const state = useAuthStore.getState()
  if (!state.user) return false
  if (syncRefusalEpoch === epoch) return true
  syncRefusalEpoch = epoch
  readSignInAtKeep(epoch)
  const generation = captureSessionBoundary()
  const user = state.user
  const signedOut = (boundary: number) => generation() && useAuthStore.getState().user === null && getAccountEpoch() === boundary
  const stillSignedIn = () => generation() && useAuthStore.getState().user === user && getAccountEpoch() === epoch
  const sameBoundary = () => generation() && getAccountEpoch() === epoch
  void (async () => {
    // Notes are read-only from before their text is read until the session ended or stays, so no
    // typing comes after the text it keeps.
    const notes = await import('@/app/stores/use-note-store').catch(() => null)
    notes?.pauseNoteEditing(true)
    try {
      await asSessionEndStep(epoch, endRefusedSession)
    } finally {
      notes?.pauseNoteEditing(false)
    }
  })().catch((err) => {
    logger.warn('[auth-store] Ending the refused session failed:', getSafeErrorDetails(err))
  })
  return true

  async function endRefusedSession(): Promise<void> {
    const pageText = await readPageTextAtSessionEnd()
    // Note text only in this page goes to its sealed held record before the page signs out.
    const stored = stillSignedIn() && await holdPageTextBeforeSignOut(pageText)
    if (!stillSignedIn()) {
      // Not ended after all: the next refusal tries again, with what the device holds then.
      if (syncRefusalEpoch === epoch) syncRefusalEpoch = null
      if (signInAtKeep?.epoch === epoch) signInAtKeep = null
      return
    }
    const stay = (message: string) => {
      refusedSessionStaysEpoch = epoch
      if (syncRefusalEpoch === epoch) syncRefusalEpoch = null
      // A later end of this session compares with what the device holds then.
      if (signInAtKeep?.epoch === epoch) signInAtKeep = null
      showErrorToast(message)
    }
    // Storage did not take that text: signing out would lose it, so the session stays.
    if (!stored) return stay(NOTE_TEXT_NOT_STORED_MESSAGE)
    // Kept while still signed in: from the keep's hold on, a save from any tab is refused rather
    // than queued, and when the changes cannot be kept nothing was signed out or closed meanwhile.
    const kept = await keepChangesAtSessionEnd(sameBoundary, pageText, REPLAY_LOCK_WAIT_MS)
    // Another account boundary began, or another end of this session signed out and finishes it.
    if (!sameBoundary() || kept === 'stale' || useAuthStore.getState().user === null) return
    if (kept === 'not-kept') {
      // Nothing is cleared, so the session stays with every change still on this device: queued,
      // or kept before the keep failed and returned at the next start. Log out still counts and
      // deletes them, and a later session end tries to keep them again.
      await reopenSessionEndHold(epoch)
      keepingAtSessionEnd = null
      reportNotKept(null)
      return stay(CHANGES_NOT_KEPT_MESSAGE)
    }
    useAuthStore.setState({ user: null, isAuthenticated: false, subscriptionStatus: null, hostedAccess: null, ...clearedAccountNotice })
    if (!signedOut(epoch)) return
    syncAdminCookie(false)
    const storedServerUrl = localStorage.getItem('silentsuite-server-url')
    const hosted = !isSelfHosted && !isCustomServer(storedServerUrl ?? undefined)
    await endSessionKeepingChanges('sync refusal', signedOut, epoch, pageText, hosted)
  }
}

/**
 * Whether another sign-in replaced this tab's refused session since. Ending this session would delete
 * the stored one and the device's queue and cache, which that sign-in uses. When the session stored
 * in this browser is another token of the same account, this refused session stays, as before #1267,
 * and each refused write shows its own error. When another account signed in on this device since,
 * in any tab (its session stored, or the local data cache now that account's), this tab signs out in
 * this tab only, as after a Log out in another tab: a write from this tab could replace that account's
 * data (a cache bound to this account erases the other's). Note text only in this page is then not
 * kept, and the sign-in page says so. When the local data cache cannot be read, the session ends, and
 * its end clears nothing another sign-in could own. False when this tab already ends or keeps its
 * session, or when no other sign-in is found.
 */
export async function refusedSessionWasReplaced(accountEpoch: number): Promise<boolean> {
  if (isDesktopBundle || !useAuthStore.getState().user) return false
  if (getAccountEpoch() !== accountEpoch || refusedSessionStaysEpoch === accountEpoch) return false
  if (syncRefusalEpoch === accountEpoch || keepingAtSessionEnd?.epoch === accountEpoch) return false
  const token = (useEtebaseStore.getState().account as { authToken?: unknown } | null)?.authToken
  if (typeof token !== 'string' || !token) return false
  const mine = useEtebaseStore.getState().accountFingerprint
  // The account the local data cache belongs to, which every sign-in on this device sets, whether or
  // not it stores its session. Unread, the session ends, and that end clears nothing another
  // sign-in could own (endSessionKeepingChanges).
  let cacheOwner: string | null | undefined
  try {
    cacheOwner = (await readLocalDataCacheMeta())?.accountFingerprint
  } catch {
    cacheOwner = undefined
  }
  let anotherAccount = Boolean(cacheOwner && mine && cacheOwner !== mine)
  let anotherToken = false
  if (!anotherAccount) {
    try {
      const saved = await secureGet('etebase_session', { storedOnly: true })
      if (saved) {
        // Account.restore only decodes the saved session; it makes no request.
        const core = await import('@silentsuite/core')
        const stored = await core.restoreSession('', saved)
        // Read from the account's public key: no request.
        anotherAccount = core.getAccountFingerprint(stored) !== mine
        anotherToken = stored.authToken !== token
      }
    } catch {
      // A stored session that cannot be decoded is no sign-in.
    }
  }
  if (getAccountEpoch() !== accountEpoch) return false
  // No other sign-in: this session ends.
  if (!anotherAccount && !anotherToken) return false
  if (syncRefusalEpoch === accountEpoch || keepingAtSessionEnd?.epoch === accountEpoch) return false
  if (anotherAccount) {
    syncRefusalEpoch = accountEpoch
    const pageText = await readPageTextAtSessionEnd()
    if (getAccountEpoch() !== accountEpoch || !useAuthStore.getState().user) return true
    if (pageText.length > 0) reportNotKept('note-text')
    endInThisTabOnly()
    return true
  }
  refusedSessionStaysEpoch = accountEpoch
  return true
}

/**
 * Removes the stored session of an end that clears nothing else (#1267): only while it is the same
 * write as when the end began and opens as the account that ended, never one a sign-in since stored.
 */
async function removeEndedStoredSession(departing: string | null, digest: string): Promise<void> {
  if (!departing) return
  try {
    const saved = await secureGet('etebase_session', { storedOnly: true })
    if (!saved || digestOf(saved) !== digest) return
    const core = await import('@silentsuite/core')
    // Account.restore only decodes the saved session; it makes no request.
    if (core.getAccountFingerprint(await core.restoreSession('', saved)) !== departing) return
    await secureRemoveIfEqual('etebase_session', saved, { storedOnly: true })
  } catch (err) {
    logger.warn('[auth-store] Failed to remove an ended session from this device:', getSafeErrorDetails(err))
  }
}

/**
 * Signs this tab out in this tab only, as after a Log out in another tab, when the device's session,
 * queue and cache now belong to another sign-in here since.
 */
function endInThisTabOnly(): void {
  syncSignedOutElsewhereState()
  try {
    useEtebaseStore.getState().destroy()
  } catch (err) {
    logger.warn('[auth-store] Failed to end a session beside another account:', getSafeErrorDetails(err))
  }
}

/** Stores note text only in this page before a 401 signs it out; false when any of it was not stored. */
async function holdPageTextBeforeSignOut(pageText: readonly PageNoteText[]): Promise<boolean> {
  try {
    return await (await import('@/app/stores/use-note-store')).holdNoteTextOnlyInPage(pageText)
  } catch {
    return false
  }
}

/** Ends this tab's account when another tab logs out; the returned function stops watching. */
export function watchSignedOutElsewhere(): () => void {
  if (typeof window === 'undefined') return () => {}
  const onStorage = (event: StorageEvent) => {
    if (event.key === LOGOUT_GENERATION_KEY && event.newValue !== null) signedOutElsewhere()
  }
  const onVisibility = () => {
    if (document.visibilityState === 'visible') signedOutElsewhere()
  }
  window.addEventListener('storage', onStorage)
  window.addEventListener('pageshow', signedOutElsewhere)
  document.addEventListener('visibilitychange', onVisibility)
  const stopHandler = onLogoutElsewhere(signedOutElsewhere)
  return () => {
    window.removeEventListener('storage', onStorage)
    window.removeEventListener('pageshow', signedOutElsewhere)
    document.removeEventListener('visibilitychange', onVisibility)
    stopHandler()
  }
}

useAuthStore.subscribe((state, previous) => {
  if (!state.pendingSignup) { signupRedirectCheckpoint.resetMemory(); return }
  if (state.pendingSignup === previous.pendingSignup) return
  signupRedirectCheckpoint.save(state.pendingSignup)
})
