'use client'

import { useState, useCallback, useEffect, useRef } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import {
  Shield, Lock, Check, KeyRound, ChevronRight, Crown,
  ShieldCheck,
  Users, Settings, Activity, ExternalLink, CreditCard,
  Gift, ArrowLeft, Bitcoin,
} from 'lucide-react'
import { Button } from '@silentsuite/ui'
import { Input } from '@silentsuite/ui'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { normalizeServerUrl } from '@/app/lib/server-url'
import { isSelfHosted, isCustomServer } from '@/app/lib/self-hosted'
import { BILLING_API_URL } from '@/app/lib/config'
import { DISPLAY_VERSION } from '@/app/lib/constants'
import { findCommonEmailDomainTypo, normalizeEmailForComparison, signupEmailSchema } from '@/app/lib/email-recovery'
import { normalizeSignupReturnTo } from '@/app/lib/signup-return'
import dynamic from 'next/dynamic'
import { AnnualTermsSummary, annualRetryAction, annualCardSubmitLabel, noCardTrialConsequence } from './components/annual-confirmation-summary'
import PendingPaymentPage from './pending-payment/payment-recovery'
import { PaymentBackModal } from './components/payment-back-modal'
import { PaymentProblemsLink } from './components/payment-problems-link'
import { useSignupNavigation } from './use-signup-navigation'
import { useSignupReferral } from './use-signup-referral'
import { isReferralCode } from '@/app/lib/hosted-referrals'
import { SignupRecoveryWarning } from './components/signup-recovery-warning'
import { PasswordKeyAcknowledgement, StepCreateVault } from './components/step-create-vault'
import { StepCreatePaidAccount, type PaidAccountFormData } from './components/step-create-paid-account'
import { QRCodeSVG } from 'qrcode.react'
import { createEmailLinkContinuation } from '@/app/lib/signup-email-continuation'
import { createSignupStepRecorder, signupStepFor, trackCheckoutInitiated, trackInPageCheckoutReturned, trackPlanSelected } from './commercial-funnel-analytics'
import {
  activateAnnualCheckout,
  AccountTermsUnavailableError,
  consumeSignupEmailOwnership,
  fetchAnonymousAnnualOffer,
  cancelUnclaimedAnnualSelection,
  BillingResponseError,
  inspectUnfinishedSignupCheckout,
  isBillingProblem,
  isRenewableAnnualOfferError,
  releaseUnfinishedSignupCheckout,
  requestSignupEmailOwnership,
  retireSignupEmailOwnership,
  type AnnualCheckoutActivation,
  type AnnualOfferResponse,
  type UnfinishedSignupCheckout,
} from '@/app/lib/billing-v2'
import {
  annualOfferAnnualLabel,
  annualOfferPlanLabel,
  referralBenefitCopy,
  formatAnnualOfferAmount,
  isAnnualOfferProviderAvailable,
} from '@/app/lib/annual-offer-presentation'

const CRYPTO_CHECKOUT_ENABLED = process.env.NEXT_PUBLIC_BTCPAY_CHECKOUT_ENABLED === 'true'
const BTCPAY_CHECKOUT_ORIGIN = process.env.NEXT_PUBLIC_BTCPAY_CHECKOUT_ORIGIN ?? 'https://btcpay.silentsuite.io'
const EMAIL_PROOF_CONTEXT_KEY = 'silentsuite-signup-email-proof'
const EMAIL_VERIFIED_MARKER_KEY = 'silentsuite-signup-email-verified'
/** Billing keeps a signup email link valid for 15 minutes. */
const EMAIL_LINK_LIFETIME_MINUTES = 15
/**
 * Billing accepts 5 signup verification emails per 15 minutes per client
 * address. One send every 3 minutes stays inside that budget.
 */
const EMAIL_RESEND_COOLDOWN_MS = 3 * 60_000

const methodOrder = (id: string) => ((({ 'BTC-CHAIN': 0, BTC: 0, 'BTC-LN': 1, 'XMR-CHAIN': 2 }) as Record<string, number>)[id] ?? 3)

type EmailProofContext = {
  hasReferral?: true
  // The address was typed after opening a link in a browser without the saved
  // signup. That request may carry an invitation this browser cannot see, so a
  // replacement link reuses its id and Billing re-applies the invitation only
  // if one exists. Nothing about the invitation is revealed here.
  keepsRequestId?: true
  email: string
  requestId: string
  wantsProductUpdates: boolean
  rememberDevice: boolean
  returnTo: string | null
  expiresAt: number
}

/**
 * The email-link continuation is stored in localStorage, not sessionStorage.
 * A link opened from a mail client lands in a fresh browsing context with its
 * own empty sessionStorage, which would strand the only route into plan
 * selection. The payload is an email, a request id and two booleans — no
 * password and no bearer capability — so browser-profile scope is the correct
 * lifetime for it.
 */
function readEmailProofContext(requestId: string | null, options: { allowExpired?: boolean } = {}): EmailProofContext | null {
  try {
    const raw = localStorage.getItem(EMAIL_PROOF_CONTEXT_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<EmailProofContext> | Record<string, Partial<EmailProofContext>>
    const candidate = requestId && typeof parsed === 'object' && parsed !== null && requestId in parsed
      ? (parsed as Record<string, Partial<EmailProofContext>>)[requestId]
      : parsed as Partial<EmailProofContext>
    if (typeof candidate.email === 'string' && isUuid(candidate.requestId)
      && (!requestId || candidate.requestId === requestId)
      && typeof candidate.wantsProductUpdates === 'boolean' && typeof candidate.rememberDevice === 'boolean'
      && typeof candidate.expiresAt === 'number' && (options.allowExpired || candidate.expiresAt > Date.now())) {
      return candidate as EmailProofContext
    }
    return null
  } catch {
    return null
  }
}

function clearEmailProofContext(requestId?: string | null) {
  try {
    if (!isUuid(requestId)) return
    const raw = localStorage.getItem(EMAIL_PROOF_CONTEXT_KEY)
    const contexts = raw ? JSON.parse(raw) as Record<string, unknown> : {}
    // Legacy storage held one flat context rather than a request-keyed map.
    // Remove it only when it names this exact validated request.
    if (contexts.requestId === requestId && typeof contexts.email === 'string') {
      localStorage.removeItem(EMAIL_PROOF_CONTEXT_KEY)
      return
    }
    delete contexts[requestId]
    if (Object.keys(contexts).length) localStorage.setItem(EMAIL_PROOF_CONTEXT_KEY, JSON.stringify(contexts))
    else localStorage.removeItem(EMAIL_PROOF_CONTEXT_KEY)
  } catch {
    // A storage failure must not break the funnel it was only annotating.
  }
}

function saveEmailProofContext(context: EmailProofContext) {
  const existing = (() => {
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(EMAIL_PROOF_CONTEXT_KEY) ?? '{}')
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {}
    } catch { return {} }
  })()
  localStorage.setItem(EMAIL_PROOF_CONTEXT_KEY, JSON.stringify({ ...existing, [context.requestId]: context }))
}

/**
 * Cross-tab presentation hint only. The tab that follows the emailed link
 * records which verification request it completed so that the original
 * "check your email" tab can say so. It carries no proof, token, password or
 * offer, grants nothing, and is matched strictly against the request this tab
 * is still waiting on.
 */
type EmailVerifiedMarker = { requestId: string; verifiedAt: number; expiresAt: number }

function publishEmailVerifiedMarker(requestId: string) {
  try {
    const marker: EmailVerifiedMarker = { requestId, verifiedAt: Date.now(), expiresAt: Date.now() + 15 * 60_000 }
    localStorage.setItem(EMAIL_VERIFIED_MARKER_KEY, JSON.stringify(marker))
  } catch {
    // The hint is optional; the callback tab continues regardless.
  }
}

function readEmailVerifiedMarker(raw: string | null): EmailVerifiedMarker | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<EmailVerifiedMarker>
    if (isUuid(parsed.requestId) && typeof parsed.verifiedAt === 'number'
      && typeof parsed.expiresAt === 'number' && parsed.expiresAt > Date.now()) {
      return parsed as EmailVerifiedMarker
    }
    return null
  } catch {
    return null
  }
}

/**
 * Links Back asked Billing to retire that Billing has not yet acknowledged.
 * Kept in browser-profile storage (address and request id only, like the
 * signup context above) so a reload after an offline Back still retires them.
 * One key per request: tabs add and remove their own entries without
 * overwriting each other's.
 */
const PENDING_RETIREMENT_PREFIX = 'silentsuite-signup-link-retirement:'
type PendingRetirement = { email: string; requestId: string; expiresAt: number }

/** Reads unexpired entries and deletes expired or malformed ones. */
function readPendingRetirements(): PendingRetirement[] {
  const pending: PendingRetirement[] = []
  try {
    const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
      .filter((key): key is string => key?.startsWith(PENDING_RETIREMENT_PREFIX) === true)
    for (const key of keys) {
      let item: Partial<PendingRetirement> | null = null
      try { item = JSON.parse(localStorage.getItem(key) ?? 'null') } catch { item = null }
      // A link lives 15 minutes, so a usable entry expires within that window.
      if (item && typeof item.email === 'string' && item.email.includes('@') && isUuid(item.requestId)
        && key === PENDING_RETIREMENT_PREFIX + item.requestId && typeof item.expiresAt === 'number' && Number.isFinite(item.expiresAt)
        && item.expiresAt > Date.now() && item.expiresAt <= Date.now() + EMAIL_LINK_LIFETIME_MINUTES * 60_000) pending.push(item as PendingRetirement)
      else localStorage.removeItem(key)
    }
  } catch {
    // Storage is optional; the in-page retries still run.
  }
  return pending
}

function savePendingRetirement(item: PendingRetirement) {
  try { localStorage.setItem(PENDING_RETIREMENT_PREFIX + item.requestId, JSON.stringify(item)) } catch { /* in-page retries still run */ }
}

function clearPendingRetirement(requestId: string) {
  try { localStorage.removeItem(PENDING_RETIREMENT_PREFIX + requestId) } catch { /* nothing to clear */ }
}

/** One consume-then-offer lineage for a link token and the address it is checked against. */
function emailLinkContinuation(context: EmailProofContext, token: string) {
  return createEmailLinkContinuation(
    () => consumeSignupEmailOwnership({ fetcher: fetch, billingApiUrl: BILLING_API_URL, email: context.email, token }),
    proof => fetchAnonymousAnnualOffer({
      fetcher: fetch, billingApiUrl: BILLING_API_URL, email: context.email, requestId: context.requestId,
      emailOwnershipToken: proof.referralDays !== undefined ? proof.emailOwnershipToken : undefined,
    }),
  )
}

/** Drops the single-use verification token from the address bar and history. */
function stripEmailVerificationTokenFromUrl() {
  const cleaned = new URL(window.location.href)
  cleaned.searchParams.delete('email_verification_token')
  cleaned.searchParams.delete('token')
  cleaned.searchParams.delete('request_id')
  window.history.replaceState({}, '', `${cleaned.pathname}${cleaned.search}${cleaned.hash}`)
}

/**
 * Installation-owner registration (default off). Only a self-host build that also sets
 * NEXT_PUBLIC_OWNER_REGISTRATION=true asks for the installation password at signup.
 */
const OWNER_REGISTRATION_ENABLED = isSelfHosted && process.env.NEXT_PUBLIC_OWNER_REGISTRATION === 'true'

const StripePaymentForm = dynamic(() => import('@/app/components/stripe-payment-form'), {
  loading: () => (
    <div className="flex flex-col items-center justify-center py-8">
      <div className="h-8 w-8 animate-spin rounded-full border-2 border-emerald-500 border-t-transparent" />
      <p className="mt-3 text-sm text-[rgb(var(--muted))]">Loading payment form...</p>
    </div>
  ),
  ssr: false,
})

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type TrialPath = '7day' | '30day'

type CryptoPaymentMethod = {
  id: string
  label: string
  qrValue: string | null
  address: string | null
  paymentLink: string | null
  amountDue: string | null
  cryptoCode: string | null
}

type CryptoPaymentSession = {
  disclosure: AnnualCheckoutActivation['disclosure']
  invoiceId: string
  lookupToken: string
  checkoutUrl: string
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const signupSchema = signupEmailSchema
  .and(z.object({
    password: z
      .string()
      .min(8, 'Password must be at least 8 characters')
      .regex(/[A-Z]/, 'Must contain an uppercase letter')
      .regex(/[a-z]/, 'Must contain a lowercase letter')
      .regex(/[0-9]/, 'Must contain a number'),
    confirmPassword: z.string(),
  }))
  .refine((data) => data.password === data.confirmPassword, {
    message: 'Passwords do not match',
    path: ['confirmPassword'],
  })

type SignupFormData = z.infer<typeof signupSchema>

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
}

/** Customer-facing message for a payment start that did not complete; never a fresh-start hint. */
/** The store's HostedSignupRefusedError, matched by name like the SDK errors. */
function isHostedSignupRefusal(err: unknown): boolean {
  return err instanceof Error && err.name === 'HostedSignupRefusedError'
}

/** The store's ExistingAccountPasswordError: the earlier account's password is needed. */
function isExistingAccountPasswordError(err: unknown): err is Error {
  return err instanceof Error && err.name === 'ExistingAccountPasswordError'
}

/** An earlier checkout that holds this email: support-only, or one named predecessor that may be cancelled. */
type UnfinishedCheckoutPanel = {
  result: Exclude<UnfinishedSignupCheckout, { state: 'none' }>
  /** Where the person returns when the panel closes. */
  returnView: PlanView
}
const UNFINISHED_NEEDS_SUPPORT = { contractVersion: 2, state: 'needs-support' } as const

function describePaymentStartError(err: unknown): string {
  return err instanceof BillingResponseError
    && err.billingProblemType === 'https://api.silentsuite.io/errors/provider-unavailable'
    ? 'Payment creation is not yet confirmed. Retry this same payment, or recover its status. Do not start another payment.'
    : err instanceof Error ? err.message : 'Failed to start checkout'
}

// ---------------------------------------------------------------------------
// Password strength indicator
// ---------------------------------------------------------------------------

function PasswordStrength({ password }: { password: string }) {
  const checks = [
    { label: 'At least 8 characters', met: password.length >= 8 },
    { label: 'Uppercase letter', met: /[A-Z]/.test(password) },
    { label: 'Lowercase letter', met: /[a-z]/.test(password) },
    { label: 'Number', met: /[0-9]/.test(password) },
  ]
  const metCount = checks.filter((c) => c.met).length

  if (!password) return null

  return (
    <div className="mt-2 space-y-2">
      <div className="flex gap-1">
        {[1, 2, 3, 4].map((i) => (
          <div
            key={i}
            className={`h-1 flex-1 rounded-full transition-colors ${
              i <= metCount
                ? metCount <= 2
                  ? 'bg-red-500'
                  : metCount === 3
                    ? 'bg-yellow-500'
                    : 'bg-[rgb(var(--success))]'
                : 'bg-[rgb(var(--border))]'
            }`}
          />
        ))}
      </div>
      <ul className="space-y-1">
        {checks.map((check) => (
          <li
            key={check.label}
            className={`flex items-center gap-1.5 text-xs ${
              check.met ? 'text-[rgb(var(--success-text))]' : 'text-[rgb(var(--muted))]'
            }`}
          >
            {check.met ? (
              <Check className="h-3 w-3" />
            ) : (
              <div className="h-3 w-3 rounded-full border border-[rgb(var(--border))]" />
            )}
            {check.label}
          </li>
        ))}
      </ul>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Step 1: Create Account
// ---------------------------------------------------------------------------

/**
 * Shown when a verification link opens in a browser without the saved signup
 * (another browser, a mail app's built-in browser, another device). Billing
 * keeps no address for an unfinished signup, so the person supplies it; the
 * token is only spent when it matches. Nothing is consumed before Continue,
 * so a mail scanner that opens the link cannot use it up.
 */
function StepConfirmLinkEmail({
  onNext,
  rememberDevice,
  onRememberDeviceChange,
}: {
  onNext: (email: string) => void
  rememberDevice: boolean
  onRememberDeviceChange: (value: boolean) => void
}) {
  const [email, setEmail] = useState('')
  const [error, setError] = useState<string | null>(null)
  return (
    <div className="space-y-4 sm:space-y-6">
      <div className="space-y-1.5 sm:space-y-2 text-center">
        <h2 className="text-lg sm:text-xl font-semibold text-[rgb(var(--foreground))]">Confirm your email address</h2>
        <p className="text-sm text-[rgb(var(--muted))]">Enter the address this link was sent to. You&apos;ll choose your password next.</p>
      </div>
      <form className="space-y-4" noValidate onSubmit={(event) => {
        event.preventDefault()
        const parsed = signupEmailSchema.shape.email.safeParse(email)
        if (!parsed.success) {
          setError(parsed.error.issues[0]?.message ?? 'Enter a valid email address')
          return
        }
        onNext(normalizeEmailForComparison(email))
      }}>
        <div className="space-y-2">
          <label htmlFor="link-email" className="block text-sm font-medium text-[rgb(var(--foreground))]/80">Email</label>
          <Input
            id="link-email"
            type="email"
            autoComplete="email"
            autoFocus
            value={email}
            aria-invalid={!!error}
            aria-describedby={error ? 'link-email-error' : undefined}
            onChange={(event) => { setEmail(event.target.value); setError(null) }}
            className="bg-[rgb(var(--surface))] text-[rgb(var(--foreground))] border-[rgb(var(--border))]"
          />
          {error && <p id="link-email-error" role="alert" className="text-xs text-red-600 dark:text-red-400">{error}</p>}
        </div>
        <label className="flex items-start gap-2.5 cursor-pointer">
          <input
            type="checkbox"
            checked={rememberDevice}
            onChange={(e) => onRememberDeviceChange(e.target.checked)}
            className="mt-0.5 h-4 w-4 rounded border-[rgb(var(--border))] bg-[rgb(var(--surface))] text-[rgb(var(--primary-text))] focus:ring-[rgb(var(--focus-ring))] focus:ring-offset-0"
          />
          <span className="text-xs text-[rgb(var(--muted))] leading-relaxed">Keep me signed in on this device</span>
        </label>
        <Button type="submit" className="w-full">Continue</Button>
      </form>
      <p className="text-center text-xs text-[rgb(var(--muted))]">Didn&apos;t start signing up for SilentSuite? Close this page. Nothing has been created.</p>
    </div>
  )
}

function StepCreateAccount({
  referral,
  onNext,
  serverUrl,
  setServerUrl,
  initialData,
  rememberDevice,
  onRememberDeviceChange,
}: {
  referral: ReturnType<typeof useSignupReferral>
  onNext: (data: SignupFormData, ownerPassword?: string) => Promise<void>
  serverUrl: string
  setServerUrl: (url: string) => void
  initialData?: SignupFormData | null
  rememberDevice: boolean
  onRememberDeviceChange: (value: boolean) => void
}) {
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const submittingRef = useRef(false)
  const needsPassword = isSelfHosted || isCustomServer(serverUrl.trim() ? normalizeServerUrl(serverUrl) : undefined)
  // Operation-only installation password: kept out of the form data and cleared after each attempt.
  const [ownerPassword, setOwnerPassword] = useState('')
  useEffect(() => { setOwnerPassword('') }, [serverUrl])

  const {
    register,
    handleSubmit,
    watch,
    formState: { errors, isValid },
  } = useForm<SignupFormData>({
    // CQ-25: @hookform/resolvers v5 expects zod v3 types internally.
    // Zod v4 changed its type exports (ZodType → ZodTypeAny, different generics),
    // causing a type mismatch. The runtime works fine — only the types clash.
    // Remove this cast once @hookform/resolvers ships native zod v4 support.
    // Tracking: https://github.com/react-hook-form/resolvers/issues
    resolver: zodResolver(needsPassword ? signupSchema : z.object({ email: signupEmailSchema.shape.email })) as any,
    // SIGNUP-17: show a field error only after the user leaves the field, then update it live.
    // isValid (the Continue button) still updates on every change.
    mode: 'onTouched',
    defaultValues: initialData ?? undefined,
  })

  const password = watch('password', '')
  const emailTypoWarning = findCommonEmailDomainTypo(watch('email', ''))
  const invalidCode = referral.enabled && !!referral.code && !isReferralCode(referral.code)

  return (
    <div className="space-y-4 sm:space-y-6">
      <div className="space-y-1.5 sm:space-y-2 text-center">
        <h2 className="text-lg sm:text-xl font-semibold text-[rgb(var(--foreground))]">Create your account</h2>
        <p className="text-sm text-[rgb(var(--muted))]">
          Start your encrypted workspace in seconds
        </p>
      </div>

      <form onSubmit={handleSubmit(async (data) => {
        if (submittingRef.current || invalidCode || referral.waitingForInvite) return
        submittingRef.current = true
        setSubmitError(null)
        setIsSubmitting(true)
        const owner = OWNER_REGISTRATION_ENABLED ? ownerPassword : undefined
        setOwnerPassword('')
        try {
          await onNext(needsPassword ? data : { email: data.email, confirmEmail: data.email, password: '', confirmPassword: '' }, owner)
        } catch (err: unknown) {
          if ((err as { name?: unknown } | null)?.name === 'AbortError') return
          const message = err instanceof Error ? err.message : 'Account creation failed. Please try again.'
          setSubmitError(message)
        } finally {
          submittingRef.current = false
          setIsSubmitting(false)
        }
      })} className="space-y-4">
        <div className="space-y-2">
          <label
            htmlFor="email"
            className="block text-sm font-medium text-[rgb(var(--foreground))]/80"
          >
            Email
          </label>
          <Input
            id="email"
            type="email"
            autoFocus
            aria-invalid={!!errors.email}
            aria-describedby={errors.email ? 'signup-email-error' : emailTypoWarning ? 'signup-email-warning' : undefined}
            {...register('email', { onChange: event => {
              if (initialData?.email && normalizeEmailForComparison(event.target.value) !== normalizeEmailForComparison(initialData.email)) {
                referral.setCode('')
              }
            } })}
            className="bg-[rgb(var(--surface))] text-[rgb(var(--foreground))] border-[rgb(var(--border))]"
          />
          {errors.email && (
            <p id="signup-email-error" role="alert" className="text-xs text-red-600 dark:text-red-400">{errors.email.message}</p>
          )}
          {!errors.email && emailTypoWarning && (
            <p id="signup-email-warning" className="text-xs text-amber-600 dark:text-amber-300">{emailTypoWarning.message}</p>
          )}
        </div>

        {needsPassword && <div className="space-y-2">
          <label
            htmlFor="confirmEmail"
            className="block text-sm font-medium text-[rgb(var(--foreground))]/80"
          >
            Confirm email
          </label>
          <Input
            id="confirmEmail"
            type="email"
            aria-invalid={!!errors.confirmEmail}
            aria-describedby={errors.confirmEmail ? 'signup-confirm-email-error' : undefined}
            {...register('confirmEmail')}
            className="bg-[rgb(var(--surface))] text-[rgb(var(--foreground))] border-[rgb(var(--border))]"
          />
          {errors.confirmEmail && (
            <p id="signup-confirm-email-error" role="alert" className="text-xs text-red-600 dark:text-red-400">
              {errors.confirmEmail.message}
            </p>
          )}
        </div>}

        {needsPassword && <><div className="space-y-2">
          <label
            htmlFor="password"
            className="block text-sm font-medium text-[rgb(var(--foreground))]/80"
          >
            Password
          </label>
          <Input
            id="password"
            type="password"
            aria-invalid={!!errors.password}
            aria-describedby={errors.password ? 'signup-password-error' : undefined}
            {...register('password')}
            className="bg-[rgb(var(--surface))] text-[rgb(var(--foreground))] border-[rgb(var(--border))]"
          />
          {errors.password && (
            <p id="signup-password-error" role="alert" className="text-xs text-red-600 dark:text-red-400">{errors.password.message}</p>
          )}
          <PasswordStrength password={password} />
        </div>

        <div className="space-y-2">
          <label
            htmlFor="confirmPassword"
            className="block text-sm font-medium text-[rgb(var(--foreground))]/80"
          >
            Confirm password
          </label>
          <Input
            id="confirmPassword"
            type="password"
            aria-invalid={!!errors.confirmPassword}
            aria-describedby={errors.confirmPassword ? 'signup-confirm-password-error' : undefined}
            {...register('confirmPassword')}
            className="bg-[rgb(var(--surface))] text-[rgb(var(--foreground))] border-[rgb(var(--border))]"
          />
          {errors.confirmPassword && (
            <p id="signup-confirm-password-error" role="alert" className="text-xs text-red-600 dark:text-red-400">
              {errors.confirmPassword.message}
            </p>
          )}
        </div>

        {OWNER_REGISTRATION_ENABLED && <div className="space-y-2">
          <label
            htmlFor="ownerPassword"
            className="block text-sm font-medium text-[rgb(var(--foreground))]/80"
          >
            Installation password
          </label>
          <Input
            id="ownerPassword"
            type="password"
            autoComplete="off"
            aria-describedby="signup-owner-password-hint"
            value={ownerPassword}
            onChange={(e) => setOwnerPassword(e.target.value)}
            className="bg-[rgb(var(--surface))] text-[rgb(var(--foreground))] border-[rgb(var(--border))]"
          />
          <p id="signup-owner-password-hint" className="text-xs text-[rgb(var(--muted))]">
            The password for this SilentSuite installation. It is separate from your account password.
          </p>
        </div>}

        </>}

        {!serverUrl.trim() && (
          <label className="flex items-start gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              checked={rememberDevice}
              onChange={(e) => onRememberDeviceChange(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-[rgb(var(--border))] bg-[rgb(var(--surface))] text-[rgb(var(--primary-text))] focus:ring-[rgb(var(--focus-ring))] focus:ring-offset-0"
            />
            <span className="text-xs text-[rgb(var(--muted))] leading-relaxed">Keep me signed in on this device</span>
          </label>
        )}

        {referral.readFailed && !needsPassword && <div role="status" className="space-y-2 text-sm">
          <p>Could not check your invitation.</p>
          <div className="flex flex-wrap gap-3">
            <button type="button" className="underline" onClick={referral.retry}>Retry invitation</button>
            <button type="button" className="underline" onClick={() => referral.setCode('')}>Continue without the invitation</button>
          </div>
        </div>}
        {referral.enabled && !needsPassword && <div className="space-y-2">
          <label htmlFor="signup-invite" className="text-sm">Invitation code (optional)</label>
          <Input id="signup-invite" autoComplete="off" autoCapitalize="characters" spellCheck={false}
            value={referral.code} onChange={(event) => referral.setCode(event.target.value.trim().toUpperCase())}
            aria-invalid={invalidCode} aria-describedby="signup-invite-help" />
          <p id="signup-invite-help" className="text-xs text-[rgb(var(--muted))]">
            {invalidCode ? 'Enter all 16 characters, using letters A–Z and digits 2–7, or clear the field.'
              : 'Use a friend’s code to get 30 extra days after your first annual payment.'}
          </p>
        </div>}

        {/* Advanced Settings */}
        <details className="group">
          <summary className="flex cursor-pointer items-center gap-2 text-xs text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] transition-colors">
            <ChevronRight className="h-3 w-3 transition-transform group-open:rotate-90" />
            Advanced Settings
          </summary>
          <div className="mt-3 space-y-2">
            <label className="block text-xs text-[rgb(var(--muted))]">
              Server URL
            </label>
            <Input
              type="url"
              placeholder="https://sync.example.com"
              value={serverUrl}
              onChange={(e) => setServerUrl(e.target.value)}
              className="bg-[rgb(var(--surface))] text-[rgb(var(--foreground))] border-[rgb(var(--border))] text-xs"
            />
            <p className="text-[10px] text-[rgb(var(--muted))]">
              Leave empty to use the default silentsuite.io server. Self-hosters: enter your own server URL.
            </p>
          </div>
        </details>

        {submitError && (
          <div role="alert" className="rounded-lg border border-red-500/20 bg-red-500/5 p-3">
            <p className="text-sm text-red-600 dark:text-red-400">{submitError}</p>
          </div>
        )}

        <Button type="submit" disabled={!isValid || isSubmitting || invalidCode || referral.waitingForInvite || (OWNER_REGISTRATION_ENABLED && !ownerPassword)} className="w-full">
          {isSubmitting ? (
            <span className="flex items-center justify-center gap-2">
              <span className="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent" />
              Continuing...
            </span>
          ) : (
            'Continue'
          )}
        </Button>

        <p className="flex items-center justify-center gap-1.5 text-xs text-[rgb(var(--muted))]">
          <KeyRound className="h-3 w-3 text-emerald-500" />
          {needsPassword ? 'No phone number required. Just email and password.' : 'First verify your email. You will choose a password next.'}
        </p>
      </form>

      <p className="text-center text-sm text-[rgb(var(--muted))]">
        Already have an account?{' '}
        <Link href="/login" className="text-emerald-500 hover:underline">
          Log in
        </Link>
      </p>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Step 2: Choose your free trial (2-card selection + inline payment sub-step)
// ---------------------------------------------------------------------------

type PlanView = 'cards' | 'method' | 'confirm' | 'payment' | 'crypto'
type PendingAnnualClaim = {
  activation: AnnualCheckoutActivation
  provider: 'none' | 'stripe' | 'btcpay'
}

function CryptoPaymentPanel({
  annualOffer,
  session,
  onBack,
  disclosure,
  onConfirm,
  onRecover,
  provisioning = false,
  provisionError,
  onPaymentComplete,
}: {
  annualOffer: AnnualOfferResponse['offer']
  session: CryptoPaymentSession | null
  disclosure: AnnualCheckoutActivation['disclosure']
  onConfirm?: () => void
  onRecover?: () => void
  provisioning?: boolean
  provisionError?: string | null
  onBack: () => void
  onPaymentComplete: () => void
}) {
  const saveSignupStateForRedirect = useAuthStore((s) => s.saveSignupStateForRedirect)
  const [paymentMethods, setPaymentMethods] = useState<CryptoPaymentMethod[]>([])
  const [selectedMethodId, setSelectedMethodId] = useState<string | null>(null)
  const [status, setStatus] = useState<'loading' | 'pending' | 'processing' | 'settled' | 'expired' | 'error'>('loading')
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [detailsAttempt, setDetailsAttempt] = useState(0)
  const [statusAttempt, setStatusAttempt] = useState(0)
  const [pollStopped, setPollStopped] = useState(false)

  useEffect(() => {
    let cancelled = false

    async function loadPaymentMethods() {
      if (!session) return
      try {
        const res = await fetch(`${BILLING_API_URL}/subscription/crypto/invoice/${session.invoiceId}/payment-methods`, {
          credentials: 'include',
          headers: { 'X-Requested-With': 'XMLHttpRequest', 'X-Invoice-Lookup-Token': session.lookupToken },
        })
        if (!res.ok) throw new Error('Could not load cryptocurrency payment details.')
        const data = await res.json()
        if (cancelled) return
        const methods = Array.isArray(data.paymentMethods) ? data.paymentMethods as CryptoPaymentMethod[] : []
        if (!methods.some((method) => method.qrValue || method.paymentLink || method.address)) {
          throw new Error('Could not load cryptocurrency payment details.')
        }
        const usable = methods.filter(method => (method.id === 'BTC-CHAIN' || method.id === 'BTC-LN' || method.id === 'XMR-CHAIN' || method.id === 'BTC') && (method.qrValue || method.paymentLink || method.address))
        if (!usable.length) throw new Error('Could not load cryptocurrency payment details.')
        usable.sort((a, b) => methodOrder(a.id) - methodOrder(b.id))
        setPaymentMethods(usable)
        setSelectedMethodId(usable[0].id)
        setStatus(current => ['settled', 'expired', 'processing'].includes(current) ? current : 'pending')
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Could not load cryptocurrency payment details.')
          setStatus(current => ['settled', 'expired', 'processing'].includes(current) ? current : 'error')
        }
      }
    }

    loadPaymentMethods()
    return () => { cancelled = true }
  }, [session, detailsAttempt])

  useEffect(() => {
    let cancelled = false
    let timer: number | undefined
    let attempts = 0

    async function poll() {
      if (!session) return
      if (++attempts > 180) { setStatus('processing'); setPollStopped(true); return }
      try {
        const res = await fetch(`${BILLING_API_URL}/subscription/crypto/invoice/${session.invoiceId}`, {
          credentials: 'include',
          headers: { 'X-Requested-With': 'XMLHttpRequest', 'X-Invoice-Lookup-Token': session.lookupToken },
        })
        if (!res.ok) throw new Error('Could not check cryptocurrency payment status.')
        const data = await res.json()
        if (cancelled) return
        if (data.status === 'settled') {
          setStatus('settled')
          sessionStorage.removeItem('silentsuite-pending-crypto-invoice')
          sessionStorage.removeItem('silentsuite-pending-crypto-token')
          sessionStorage.removeItem('silentsuite-pending-crypto-return-to')
          trackInPageCheckoutReturned('btcpay')
          timer = window.setTimeout(onPaymentComplete, 1200)
          return
        }
        if (data.status === 'processing') setStatus('processing')
        if (data.status === 'expired' || data.status === 'invalid') {
          setStatus('expired')
          setPollStopped(true)
          return
        }
        timer = window.setTimeout(poll, 10_000)
      } catch {
        if (!cancelled) timer = window.setTimeout(poll, 15_000)
      }
    }

    poll()
    return () => {
      cancelled = true
      if (timer) window.clearTimeout(timer)
    }
  }, [onPaymentComplete, session, statusAttempt])

  const selectedMethod = paymentMethods.find((method) => method.id === selectedMethodId) ?? paymentMethods[0]
  const qrValue = selectedMethod?.qrValue ?? selectedMethod?.paymentLink ?? selectedMethod?.address ?? ''
  const handleExternalCheckout = () => saveSignupStateForRedirect(annualOffer.billingInterval)

  async function handleCopyPaymentDetails() {
    try {
      await navigator.clipboard.writeText(qrValue)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2500)
    } catch {
      setError('Could not copy payment details. Please copy them manually.')
    }
  }

  function handleBack() {
    // Display/poll status is not an exact release receipt. Retain payment recovery.
    onBack()
  }

  return (
    <div className="space-y-5 animate-in fade-in slide-in-from-right-4 duration-300 motion-reduce:animate-none">
      <div className="space-y-2 text-center">
        <h2 className="text-lg sm:text-xl font-semibold text-[rgb(var(--foreground))]">Pay {formatAnnualOfferAmount(annualOffer)} with Bitcoin, Lightning and Monero</h2>
        <p className="text-sm text-[rgb(var(--muted))]">
          {session
            ? <>Scan the QR code or copy the payment details for your {annualOfferPlanLabel(annualOffer)}.{disclosure.refundWindowDays === 30 ? ' 30-day full refund, no questions asked.' : ''}</>
            : 'Your cryptocurrency invoice could not be created yet. Retry the same payment below; a second invoice is never started here.'}
        </p>
      </div>

      {pollStopped && <button type="button" onClick={() => { setPollStopped(false); setStatusAttempt(value => value + 1) }} className="text-sm underline">Check payment status</button>}
      {/* With a live invoice the heading and intro already state amount and refund; repeat the terms only on the retry state. */}
      {!session && <AnnualTermsSummary disclosure={disclosure} />}
      {provisionError && <div role="alert" className="rounded-lg border border-red-500/20 bg-red-500/5 p-3 text-sm text-red-600 dark:text-red-400">{provisionError}</div>}
      {!session ? (
        <>
          <Button type="button" className="w-full" disabled={provisioning} onClick={onConfirm}>
            {provisioning ? 'Starting…' : annualRetryAction(disclosure)}
          </Button>
          {/* A dispatched start may already own an invoice; its existing recovery reads the current state. */}
          {onRecover && <button type="button" disabled={provisioning} onClick={onRecover} className="block w-full text-center text-sm underline disabled:opacity-60">
            Check this payment&apos;s status
          </button>}
        </>
      ) : status === 'settled' ? (
        <div className="space-y-4 text-center">
          <div className="rounded-lg border border-success-500/30 bg-success-500/10 p-4 text-sm text-success-700 dark:text-success-300">
            Payment confirmed for your {annualOfferPlanLabel(annualOffer)}. Account and vault setup still need to finish.
          </div>
        </div>
      ) : status === 'processing' ? (
        <div className="space-y-3 text-sm"><p>{pollStopped ? 'Payment is still unconfirmed. Check its status again to continue when it is confirmed.' : 'Payment is processing or still unconfirmed. Your account continues automatically once it is confirmed.'}</p></div>
      ) : status === 'expired' ? (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-amber-700 dark:text-amber-200">
          This cryptocurrency invoice expired or became invalid. Its payment remains owned until cancellation is confirmed. Check for a late payment below, or contact support if you sent funds.
        </div>
      ) : status === 'error' ? (
        <div className="space-y-3 rounded-lg border border-red-500/20 bg-red-500/5 p-3 text-sm text-red-600 dark:text-red-400">
          <p>{error ?? 'Could not load cryptocurrency payment details.'}</p>
          <button type="button" onClick={() => { setError(null); setStatus('loading'); setDetailsAttempt(value => value + 1) }} className="underline">Retry cryptocurrency payment details</button>
          <Link href={session.checkoutUrl} onClick={handleExternalCheckout} className="inline-flex h-9 w-full items-center justify-center rounded-md border border-red-500/30 bg-transparent px-4 py-2 text-sm font-medium text-red-700 shadow-sm transition-colors hover:bg-red-500/10 dark:text-red-200">
            Open in BTCPay instead
          </Link>
        </div>
      ) : selectedMethod && qrValue ? (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {paymentMethods.map((method) => (
              <button
                key={method.id}
                type="button"
                aria-pressed={selectedMethod.id === method.id}
                onClick={() => { setCopied(false); setSelectedMethodId(method.id) }}
                className={`rounded-lg border px-3 py-2 text-sm transition-colors ${
                  selectedMethod.id === method.id
                    ? 'border-amber-500 bg-amber-500/10 text-amber-700 dark:text-amber-200'
                    : 'border-[rgb(var(--border))] bg-[rgb(var(--surface))] text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))]'
                }`}
              >
                {method.label}
              </button>
            ))}
          </div>

          <div className="rounded-xl border border-[rgb(var(--border))] bg-white p-4">
            <QRCodeSVG value={qrValue} size={240} className="mx-auto h-auto max-w-full" />
          </div>

          <div className="space-y-2 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-3 text-left">
            {selectedMethod.amountDue && (
              <p className="text-sm text-[rgb(var(--foreground))]">
                Amount due: <span className="font-medium">{selectedMethod.amountDue} {selectedMethod.cryptoCode ?? (selectedMethod.id === 'XMR-CHAIN' ? 'XMR' : ['BTC', 'BTC-CHAIN', 'BTC-LN'].includes(selectedMethod.id) ? 'BTC' : '')}</span>
              </p>
            )}
            <p className="break-all text-xs text-[rgb(var(--muted))]">{selectedMethod.address ?? qrValue}</p>
            <button
              type="button"
              onClick={handleCopyPaymentDetails}
              className="text-xs font-medium text-emerald-600 hover:text-emerald-700 dark:text-emerald-400 dark:hover:text-emerald-300"
            >
              {copied ? 'Copied to clipboard' : 'Copy payment details'}
            </button>
          </div>

          <Link href={session.checkoutUrl} onClick={handleExternalCheckout} className="inline-flex h-9 w-full items-center justify-center rounded-md border border-navy-300 bg-transparent px-4 py-2 text-sm font-medium shadow-sm transition-colors hover:bg-navy-100">
            Open in BTCPay instead
          </Link>
        </div>
      ) : (
        <div className="flex flex-col items-center justify-center py-8">
          <div className="h-8 w-8 animate-spin rounded-full border-2 border-[rgb(var(--primary))] border-t-transparent" />
          <p className="mt-3 text-sm text-[rgb(var(--muted))]">Loading cryptocurrency payment details...</p>
        </div>
      )}

      <button
        onClick={handleBack}
        disabled={provisioning}
        className="flex items-center gap-1.5 text-sm text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] transition-colors"
      >
        <ArrowLeft className="h-4 w-4" />
        Back
      </button>
      {session && <PaymentProblemsLink />}
    </div>
  )
}

function StepChoosePlan({
  annualOffer,
  onSelectFree,
  onChoosePaymentMethod,
  onSelectPaid,
  onSelectCrypto,
  planView,
  onBack,
  clientSecret,
  cardDisclosure,
  provisioning,
  provisionError,
  onClearError,
  onClearCryptoPaymentSession,
  onPaymentComplete,
  cryptoPaymentSession,
  pendingAnnualClaim,
  onConfirmAnnualClaim,
  onRecoverPayment,
}: {
  annualOffer: AnnualOfferResponse
  onSelectFree: () => void
  onChoosePaymentMethod: () => void
  onSelectPaid: () => void
  onSelectCrypto: (useAnnual?: boolean) => void
  planView: PlanView
  onBack: () => void
  clientSecret: string | null
  cardDisclosure: AnnualCheckoutActivation['disclosure'] | null
  provisioning: boolean
  provisionError: string | null
  onClearError: () => void
  onClearCryptoPaymentSession: () => void
  onPaymentComplete: () => void
  cryptoPaymentSession: CryptoPaymentSession | null
  pendingAnnualClaim: PendingAnnualClaim | null
  onConfirmAnnualClaim: () => void
  onRecoverPayment?: () => void
}) {
  const contentRef = useRef<HTMLDivElement>(null)
  const [selectedTrial, setSelectedTrial] = useState<TrialPath>('30day')
  const [paymentMethodError, setPaymentMethodError] = useState<string | null>(null)
  const [startingMethod, setStartingMethod] = useState<'stripe' | 'btcpay' | null>(null)
  const annualOfferDetails = annualOffer.offer
  const stripeAvailable = isAnnualOfferProviderAvailable(annualOfferDetails, 'stripe')
  const bitcoinAvailable = isAnnualOfferProviderAvailable(annualOfferDetails, 'btcpay', CRYPTO_CHECKOUT_ENABLED)

  const handleContinue = useCallback(() => {
    if (selectedTrial === '7day') {
      trackPlanSelected(annualOfferDetails)
      onSelectFree()
    } else {
      setPaymentMethodError(null)
      onClearError()
      onChoosePaymentMethod()
      window.scrollTo({ top: 0, behavior: 'smooth' })
    }
  }, [annualOfferDetails, selectedTrial, onSelectFree, onChoosePaymentMethod, onClearError])

  // Choosing a method with its price and charge timing visible is the
  // affirmative step; the parent reserves the offer and opens the provider's
  // own payment surface. No funds move until the customer confirms there.
  const handleSelectCard = useCallback(() => {
    if (!stripeAvailable) {
      setPaymentMethodError('Card checkout is not available for this annual offer.')
      return
    }
    setPaymentMethodError(null)
    setStartingMethod('stripe')
    trackPlanSelected(annualOfferDetails)
    onSelectPaid()
  }, [annualOfferDetails, onSelectPaid, stripeAvailable])

  const handleSelectBitcoin = useCallback(() => {
    if (!bitcoinAvailable) {
      setPaymentMethodError('Cryptocurrency checkout is not available for this annual offer.')
      return
    }
    setPaymentMethodError(null)
    setStartingMethod('btcpay')
    trackPlanSelected(annualOfferDetails)
    onSelectCrypto()
  }, [annualOfferDetails, bitcoinAvailable, onSelectCrypto])


  useEffect(() => {
    // Scroll to top of page on step transitions, not just the element
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }, [planView])

  useEffect(() => {
    if (!provisioning) setStartingMethod(null)
  }, [provisioning])

  // --- Payment sub-step ---
  if (planView === 'confirm' && pendingAnnualClaim) {
    const disclosure = pendingAnnualClaim.activation.disclosure
    if (pendingAnnualClaim.provider === 'btcpay') return <CryptoPaymentPanel
      annualOffer={annualOfferDetails} session={null} disclosure={disclosure}
      onConfirm={onConfirmAnnualClaim} onRecover={onRecoverPayment} provisioning={provisioning} provisionError={provisionError}
      onBack={onBack} onPaymentComplete={onPaymentComplete} />
    if (pendingAnnualClaim.provider === 'none') {
      // The password-loss acknowledgement is the only gate before the no-card
      // account is created; nothing is provisioned until it is ticked.
      return (
        <div ref={contentRef} className="animate-in fade-in slide-in-from-right-4 duration-300 motion-reduce:animate-none">
          <PasswordKeyAcknowledgement
            onContinue={onConfirmAnnualClaim}
            busy={provisioning}
            error={provisionError}
            consequence={noCardTrialConsequence(disclosure)}
          >
            <button type="button" disabled={provisioning} onClick={onBack} className="flex items-center gap-1.5 text-sm text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] transition-colors">
              <ArrowLeft className="h-4 w-4" /> Back
            </button>
          </PasswordKeyAcknowledgement>
        </div>
      )
    }
    // A reserved card claim whose payment session did not start. Retry the
    // same claim here; the card form itself opens once Stripe returns a secret.
    return (
      <div ref={contentRef} className="space-y-5 animate-in fade-in slide-in-from-right-4 duration-300 motion-reduce:animate-none">
        <div className="space-y-2 text-center">
          <h2 className="text-lg sm:text-xl font-semibold text-[rgb(var(--foreground))]">Add your payment method</h2>
          <p className="text-sm text-[rgb(var(--muted))]">The card form could not be opened yet. Retry below; your selection is kept and nothing has been charged.</p>
        </div>
        <AnnualTermsSummary disclosure={disclosure} />
        {provisionError && <div role="alert" className="rounded-lg border border-red-500/20 bg-red-500/5 p-3 text-sm text-red-600 dark:text-red-400">{provisionError}</div>}
        <Button type="button" className="w-full" disabled={provisioning} onClick={onConfirmAnnualClaim}>
          {provisioning ? 'Starting…' : annualRetryAction(disclosure)}
        </Button>
        <button type="button" disabled={provisioning} onClick={onBack} className="flex items-center gap-1.5 text-sm text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] transition-colors">
          <ArrowLeft className="h-4 w-4" /> Back
        </button>
      </div>
    )
  }

  if (planView === 'crypto' && cryptoPaymentSession) {
    if (!bitcoinAvailable) {
      return (
        <div className="space-y-4" role="alert">
          <p className="text-sm text-red-600 dark:text-red-400">Cryptocurrency checkout is not available for this annual offer.</p>
          <Button type="button" variant="outline" onClick={onBack}>Back to payment methods</Button>
        </div>
      )
    }
    return (
      <CryptoPaymentPanel
        annualOffer={annualOfferDetails}
        session={cryptoPaymentSession}
        provisionError={provisionError}
        provisioning={provisioning}
        onBack={onBack}
        disclosure={cryptoPaymentSession.disclosure}
        onPaymentComplete={onPaymentComplete}
      />
    )
  }

  if (planView === 'method') {
    return (
      <div ref={contentRef} className="space-y-5 animate-in fade-in slide-in-from-right-4 duration-300 motion-reduce:animate-none">
        <div className="space-y-2 text-center">
          <h2 className="text-lg sm:text-xl font-semibold text-[rgb(var(--foreground))]">Choose how to pay</h2>
        </div>

        <div className="grid gap-3">
          {stripeAvailable && (
            <button
              type="button"
              onClick={handleSelectCard}
              disabled={provisioning}
              aria-label={`Pay by card for ${annualOfferPlanLabel(annualOfferDetails)}, ${annualOfferAnnualLabel(annualOfferDetails)}, billed after the 30-day trial, renews yearly until you cancel`}
              className="group w-full rounded-xl border-2 border-slate-700/50 bg-[rgb(var(--surface))] p-4 text-left transition-all hover:border-emerald-500/70 hover:bg-emerald-500/5 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <div className="flex items-start gap-3">
                <div className="rounded-lg bg-emerald-500/10 p-2.5 shrink-0">
                  <CreditCard className="h-5 w-5 text-emerald-400" />
                </div>
                <div className="flex-1">
                  <h3 className="font-semibold text-[rgb(var(--foreground))]">Pay by Card (Powered by Stripe)</h3>
                  <p className="mt-1 text-sm text-[rgb(var(--muted))]">
                    Card gets billed after the 30-day trial. You can cancel anytime.
                  </p>
                  <p className="mt-1 text-sm text-[rgb(var(--muted))]">
                    {formatAnnualOfferAmount(annualOfferDetails)} per year after the trial, renews yearly until you cancel.
                  </p>
                </div>
              </div>
            </button>
          )}

          {bitcoinAvailable && (
            <button
              type="button"
              onClick={handleSelectBitcoin}
              disabled={provisioning}
              aria-label={`Pay ${formatAnnualOfferAmount(annualOfferDetails)} with Bitcoin, Lightning and Monero for ${annualOfferPlanLabel(annualOfferDetails)}, paid now with no free trial and a 30-day money-back guarantee`}
              className="group w-full rounded-xl border-2 border-slate-700/50 bg-[rgb(var(--surface))] p-4 text-left transition-all hover:border-amber-500/70 hover:bg-amber-500/5 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <div className="flex items-start gap-3">
                <div className="rounded-lg bg-amber-500/10 p-2.5 shrink-0">
                  <Bitcoin className="h-5 w-5 text-amber-600 dark:text-amber-400" />
                </div>
                <div className="flex-1">
                  <h3 className="font-semibold text-[rgb(var(--foreground))]">Bitcoin, Lightning and Monero</h3>
                  <p className="mt-1 text-sm text-[rgb(var(--muted))]">
                    Pay now, no free trial. You get a 30-day, no-questions-asked money-back guarantee.
                  </p>
                  <p className="mt-1 text-sm text-[rgb(var(--muted))]">
                    {formatAnnualOfferAmount(annualOfferDetails)} for one year, paid now. No automatic renewal.
                  </p>
                </div>
              </div>
            </button>
          )}

          {!stripeAvailable && !bitcoinAvailable && (
            <p role="alert" className="rounded-lg border border-red-500/20 bg-red-500/5 p-3 text-sm text-red-600 dark:text-red-400">
              No payment method is authorized for this annual offer.
            </p>
          )}
        </div>

        {provisioning && startingMethod && (
          <p role="status" className="text-center text-sm text-[rgb(var(--muted))]">
            {startingMethod === 'stripe' ? 'Opening the card form...' : 'Preparing your cryptocurrency invoice...'}
          </p>
        )}

        {(paymentMethodError || provisionError) && (
          <div role="alert" className="rounded-lg border border-red-500/20 bg-red-500/5 p-3">
            <p className="text-sm text-red-600 dark:text-red-400">{paymentMethodError ?? provisionError}</p>
          </div>
        )}

        <button
          onClick={onBack}
          className="flex items-center gap-1.5 text-sm text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] transition-colors"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to plan selection
        </button>
      </div>
    )
  }

  if (planView === 'payment') {
    return (
      <div ref={contentRef} className="space-y-6 animate-in fade-in slide-in-from-right-4 duration-300 motion-reduce:animate-none">
        <div className="space-y-2 text-center">
          <h2 className="text-lg sm:text-xl font-semibold text-[rgb(var(--foreground))]">Add your payment method</h2>
        </div>

        {/* The validated disclosure states charge amount, timing and renewal once, beside the card form it governs. */}
        {cardDisclosure && <AnnualTermsSummary disclosure={cardDisclosure} />}
        {provisionError && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{provisionError}</p>}
        {/* Stripe payment form */}
        {provisioning ? (
          <div className="flex flex-col items-center justify-center py-8">
            <div className="h-8 w-8 animate-spin rounded-full border-2 border-[rgb(var(--primary))] border-t-transparent" />
            <p className="mt-3 text-sm text-[rgb(var(--muted))]">Preparing payment form...</p>
          </div>
        ) : clientSecret && cardDisclosure ? (
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <CreditCard className="h-4 w-4 text-[rgb(var(--muted))]" />
              <h3 className="text-sm font-medium text-[rgb(var(--foreground))]">Card <span className="text-[rgb(var(--muted))] font-normal">(powered by Stripe)</span></h3>
            </div>
            <StripePaymentForm
              clientSecret={clientSecret}
              onSuccess={onPaymentComplete}
              submitLabel={annualCardSubmitLabel(cardDisclosure)}
              mode={cardDisclosure.kind === 'card_trial' ? 'setup' : 'payment'}
              selectedInterval={annualOfferDetails.billingInterval}
            />
            <p className="flex items-center justify-center gap-1.5 text-[10px] text-[rgb(var(--muted))]">
              <Lock className="h-3 w-3 text-emerald-500" />
              Secured by Stripe
            </p>
          </div>
        ) : provisionError ? (
          <div className="space-y-4 text-center">
            <p className="text-sm text-red-600 dark:text-red-400">{provisionError}</p>
            <button
              onClick={onBack}
              className="text-sm text-emerald-600 hover:text-emerald-700 dark:text-emerald-400 dark:hover:text-emerald-300 transition-colors"
            >
              Go back and try again
            </button>
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center py-8">
            <div className="h-8 w-8 animate-spin rounded-full border-2 border-[rgb(var(--primary))] border-t-transparent" />
            <p className="mt-3 text-sm text-[rgb(var(--muted))]">Setting up payment...</p>
          </div>
        )}

        {/* Back button — bottom-left */}
        <button
          onClick={onBack}
          disabled={provisioning}
          className="flex items-center gap-1.5 text-sm text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] transition-colors"
        >
          <ArrowLeft className="h-4 w-4" />
          Back
        </button>
        {clientSecret && <PaymentProblemsLink />}
      </div>
    )
  }

  // --- Cards view (plan selection) ---
  return (
    <div ref={contentRef} className="space-y-4 sm:space-y-6 animate-in fade-in slide-in-from-left-4 duration-300 motion-reduce:animate-none">
      <div className="space-y-2 text-center">
        <h2 className="text-lg sm:text-xl font-semibold text-[rgb(var(--foreground))]">Choose your free trial</h2>
        <p className="text-sm text-[rgb(var(--muted))]">
          {annualOfferPlanLabel(annualOfferDetails)}
        </p>
      </div>

      <div className="space-y-3 sm:space-y-4">
        {/* Card A: 7-day free trial — no card */}
        <button
          onClick={() => setSelectedTrial('7day')}
          aria-label="7-day free trial — no card needed, full access to all features"
          className={`group w-full rounded-xl border-2 p-4 sm:p-5 text-left transition-all ${
            selectedTrial === '7day'
              ? 'border-emerald-500 bg-emerald-500/5'
              : 'border-slate-700/50 bg-[rgb(var(--surface))] hover:border-slate-600/50 hover:bg-[rgb(var(--surface))]/80'
          }`}
        >
          <div className="flex items-start gap-3">
            <div className="rounded-lg bg-[rgb(var(--border))] p-2.5 shrink-0">
              <Gift className="h-5 w-5 text-[rgb(var(--muted))]" />
            </div>
            <div className="flex-1">
              <h3 className="font-semibold text-[rgb(var(--foreground))]">7-day free trial</h3>
              <p className="mt-1 text-sm text-[rgb(var(--foreground))]">No card needed.</p>
              <ul className="mt-2 space-y-1.5">
                <li className="flex items-center gap-2 text-sm text-[rgb(var(--muted))]">
                  <Check className="h-3.5 w-3.5 text-emerald-500 shrink-0" />
                  Full access to all features
                </li>
              </ul>
            </div>
          </div>
        </button>

        {/* Card B: 30-day free trial. It states that a card is needed before the
            choice; price and payment-method terms are stated on the next screen. */}
        <button
          onClick={() => setSelectedTrial('30day')}
          aria-label="30-day free trial — card required, no charge for 30 days, full access to all features"
          className={`group w-full rounded-xl border-2 p-4 sm:p-6 text-left transition-all ${
            selectedTrial === '30day'
              ? 'border-emerald-500 bg-emerald-500/5'
              : 'border-slate-700/50 bg-[rgb(var(--surface))] hover:border-slate-600/50 hover:bg-[rgb(var(--surface))]/80'
          }`}
        >
          <div className="flex items-start gap-3 sm:gap-4">
            <div className="rounded-xl bg-emerald-500/15 p-2.5 sm:p-3 shrink-0">
              <Crown className="h-5 w-5 sm:h-6 sm:w-6 text-emerald-400" />
            </div>
            <div className="flex-1">
              <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                <h3 className="text-xl sm:text-2xl font-bold text-[rgb(var(--foreground))] leading-tight">30-day free trial</h3>
                <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400 uppercase tracking-wide">
                  Recommended
                </span>
              </div>
              <p className="mt-1 text-sm text-[rgb(var(--foreground))]">Card required. No charge for 30 days.</p>
              <ul className="mt-2 space-y-1.5">
                <li className="flex items-center gap-2 text-sm text-[rgb(var(--muted))]">
                  <Check className="h-3.5 w-3.5 text-emerald-500 shrink-0" />
                  Full access to all features
                </li>
              </ul>
            </div>
          </div>
        </button>

      </div>

      {/* Continue button */}
      <Button
        onClick={handleContinue}
        disabled={provisioning}
        className="w-full"
      >
        {provisioning ? (
          <span className="flex items-center justify-center gap-2">
            <span className="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent" />
            Setting up...
          </span>
        ) : (
          'Continue'
        )}
      </Button>

      {/* Error display */}
      {provisionError && (
        <div role="alert" className="rounded-lg border border-red-500/20 bg-red-500/5 p-3">
          <p className="text-sm text-red-600 dark:text-red-400">{provisionError}</p>
          <button
            onClick={onClearError}
            className="mt-2 text-xs text-red-600 dark:text-red-400 hover:text-red-700 dark:hover:text-red-300 underline"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Trust signals */}
      <div className="flex items-center justify-center gap-1.5 text-xs text-[rgb(var(--muted))]">
        <ShieldCheck className="h-3.5 w-3.5 text-emerald-500 shrink-0" />
        <span className="text-center">Your data stays encrypted · Export anytime</span>
      </div>

      {/* Back button — bottom-left */}
      <button
        onClick={onBack}
        className="flex items-center gap-1.5 text-sm text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] transition-colors"
      >
        <ArrowLeft className="h-4 w-4" />
        Back
      </button>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Step 2b: Self-Host Support Choice
// ---------------------------------------------------------------------------

function StepSelfHostSupport({ onNext }: { onNext: () => void }) {
  return (
    <div className="space-y-6">
      <div className="space-y-2 text-center">
        <h2 className="text-xl font-semibold text-[rgb(var(--foreground))]">You&apos;re self-hosting</h2>
        <p className="text-sm text-[rgb(var(--muted))]">
          Your account was created on your own server. All features are unlocked.
        </p>
      </div>

      {/* Free option */}
      <div className="rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-5 flex flex-col">
        <div className="flex items-center gap-3 mb-3">
          <div className="rounded-lg bg-emerald-500/10 p-2.5">
            <Shield className="h-5 w-5 text-emerald-500" />
          </div>
          <h3 className="text-lg font-semibold text-[rgb(var(--foreground))]">Free forever</h3>
        </div>
        <p className="text-sm leading-relaxed text-[rgb(var(--muted))]">
          Self-hosting is completely free. No limits, no feature gates, no expiry.
          You run the server, you own the data.
        </p>
        <div className="mt-4">
          <Button
            onClick={onNext}
            variant="outline"
            className="w-full py-2.5 text-sm"
          >
            Continue for free
          </Button>
        </div>
      </div>

    </div>
  )
}

// ---------------------------------------------------------------------------
// Step 2c: Admin Info (self-hosters only)
// ---------------------------------------------------------------------------

function StepAdminInfo({ serverUrl, onNext }: { serverUrl: string; onNext: () => void }) {
  const adminUrl = serverUrl ? `${serverUrl.replace(/\/+$/, '')}/admin/` : ''

  return (
    <div className="space-y-6">
      <div className="space-y-2 text-center">
        <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl border border-emerald-500/30 bg-emerald-500/10">
          <Shield className="h-7 w-7 text-emerald-500" />
        </div>
        <h2 className="text-xl font-semibold text-[rgb(var(--foreground))]">You&apos;re the admin</h2>
        <p className="text-sm text-[rgb(var(--muted))]">
          As the first user on this server, you have admin privileges.
        </p>
      </div>

      <div className="space-y-3">
        <div className="rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4 flex items-start gap-3">
          <Users className="h-5 w-5 text-emerald-500 mt-0.5 shrink-0" />
          <div>
            <p className="text-sm font-medium text-[rgb(var(--foreground))]">User management</p>
            <p className="text-xs text-[rgb(var(--muted))] mt-0.5">
              View, create, and manage all user accounts on your server via the admin panel.
            </p>
          </div>
        </div>

        <div className="rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4 flex items-start gap-3">
          <Activity className="h-5 w-5 text-emerald-500 mt-0.5 shrink-0" />
          <div>
            <p className="text-sm font-medium text-[rgb(var(--foreground))]">Server monitoring</p>
            <p className="text-xs text-[rgb(var(--muted))] mt-0.5">
              Monitor collections, check database state, and review server health.
            </p>
          </div>
        </div>

        <div className="rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4 flex items-start gap-3">
          <Settings className="h-5 w-5 text-emerald-500 mt-0.5 shrink-0" />
          <div>
            <p className="text-sm font-medium text-[rgb(var(--foreground))]">Full control</p>
            <p className="text-xs text-[rgb(var(--muted))] mt-0.5">
              All features are unlocked for every user. No subscription tiers or feature gates.
            </p>
          </div>
        </div>
      </div>

      {adminUrl && (
        <div className="rounded-lg border border-amber-500/20 bg-amber-500/5 p-4">
          <p className="text-xs text-[rgb(var(--muted))] mb-2">Your admin panel:</p>
          <a
            href={adminUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-2 text-sm font-medium text-emerald-600 hover:text-emerald-700 dark:text-emerald-500 dark:hover:text-emerald-400 transition-colors"
          >
            {adminUrl}
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
          <p className="text-[10px] text-[rgb(var(--muted))] mt-2">
            Log in with the admin credentials from your .env file.
          </p>
        </div>
      )}

      <Button onClick={onNext} className="w-full">
        Continue
      </Button>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Progress Stepper
// ---------------------------------------------------------------------------

type Step = 'account' | 'verifiedAccount' | 'plan' | 'selfhost' | 'admin' | 'paidAccount' | 'vault'

const STEPS_HOSTED = [
  { key: 'account' as const, label: 'Email', number: 1 },
  { key: 'verifiedAccount' as const, label: 'Password', number: 2 },
  { key: 'plan' as const, label: 'Plan', number: 3 },
  { key: 'vault' as const, label: 'Finish', number: 4 },
]

const STEPS_SELFHOST = [
  { key: 'account' as const, label: 'Account', number: 1 },
  { key: 'selfhost' as const, label: 'Self-Hosting', number: 2 },
  { key: 'admin' as const, label: 'Admin Setup', number: 3 },
  { key: 'vault' as const, label: 'Setup', number: 4 },
]

function ProgressStepper({ currentStep, steps }: { currentStep: Step; steps: readonly { key: string; label: string; number: number }[] }) {
  const currentIndex = steps.findIndex((s) => s.key === currentStep)

  return (
    <>
      {/* Desktop: vertical stepper on the left */}
      <div className="hidden md:flex flex-col gap-0 mr-8">
        {steps.map((step, i) => (
          <div key={step.key} className="flex items-start gap-3">
            <div className="flex flex-col items-center">
              <div
                className={`flex h-8 w-8 items-center justify-center rounded-full border-2 text-sm font-semibold transition-colors ${
                  i < currentIndex
                    ? 'border-emerald-700 bg-emerald-700 text-white'
                    : i === currentIndex
                      ? 'border-emerald-500 text-emerald-500'
                      : 'border-[rgb(var(--border))] text-[rgb(var(--muted))]'
                }`}
              >
                {i < currentIndex ? (
                  <Check className="h-4 w-4" />
                ) : (
                  step.number
                )}
              </div>
              {i < steps.length - 1 && (
                <div
                  className={`w-0.5 h-12 transition-colors ${
                    i < currentIndex ? 'bg-emerald-500' : 'bg-[rgb(var(--border))]'
                  }`}
                />
              )}
            </div>
            <span
              className={`mt-1.5 text-sm ${
                i <= currentIndex
                  ? 'text-[rgb(var(--foreground))] font-medium'
                  : 'text-[rgb(var(--muted))]'
              }`}
            >
              {step.label}
            </span>
          </div>
        ))}
      </div>

      {/* Mobile: horizontal stepper on top */}
      <div className="flex w-full md:hidden flex-col items-center mb-4 sm:mb-6">
      <div className="flex items-center justify-center gap-1 sm:gap-2">
        {steps.map((step, i) => (
          <div key={step.key} className="flex items-center gap-1.5">
            <div className="flex items-center gap-1">
              <div
                className={`flex h-6 w-6 items-center justify-center rounded-full border-2 text-xs font-semibold transition-colors ${
                  i < currentIndex
                    ? 'border-emerald-700 bg-emerald-700 text-white'
                    : i === currentIndex
                      ? 'border-emerald-500 text-emerald-500'
                      : 'border-[rgb(var(--border))] text-[rgb(var(--muted))]'
                }`}
              >
                {i < currentIndex ? (
                  <Check className="h-3 w-3" />
                ) : (
                  step.number
                )}
              </div>
              <span
                className={`text-xs hidden sm:inline ${
                  i <= currentIndex
                    ? 'text-[rgb(var(--foreground))] font-medium'
                    : 'text-[rgb(var(--muted))]'
                }`}
              >
                {step.label}
              </span>
            </div>
            {i < steps.length - 1 && (
              <div
                className={`w-3 sm:w-4 h-0.5 transition-colors ${
                  i < currentIndex ? 'bg-emerald-500' : 'bg-[rgb(var(--border))]'
                }`}
              />
            )}
          </div>
        ))}
      </div>
      {/* Phones hide the per-step labels above, so name the current step here. */}
      {currentIndex >= 0 && (
        <p data-testid="signup-mobile-step-label" className="sm:hidden mt-2 text-xs text-[rgb(var(--muted))]">
          Step {steps[currentIndex].number} of {steps.length}: {steps[currentIndex].label}
        </p>
      )}
      </div>
    </>
  )
}

// ---------------------------------------------------------------------------
// Main Signup Page
// ---------------------------------------------------------------------------

export default function SignupPage() {
  const [paymentRecovery, setPaymentRecovery] = useState<boolean | null>(null)
  useEffect(() => {
    // This nonsecret route hint selects a recovery screen, never payment authority.
    setPaymentRecovery(new URLSearchParams(window.location.search).get('recovery') === 'payment')
  }, [])
  if (paymentRecovery === null) return <p role="status" className="py-12 text-center text-sm text-[rgb(var(--muted))]">Loading signup…</p>
  return <SignupJourney initialPaymentRecovery={paymentRecovery} />
}

function SignupJourney({ initialPaymentRecovery = false }: { initialPaymentRecovery?: boolean }) {
  const router = useRouter()
  const prepareSignupDraft = useAuthStore((s) => s.prepareSignupDraft)
  const createEtebaseAccount = useAuthStore((s) => s.createEtebaseAccount)
  const signup = useAuthStore((s) => s.signup)
  const provisionAnnualNoCard = useAuthStore((s) => s.provisionAnnualNoCard)
  const startAnnualSignupPayment = useAuthStore((s) => s.startAnnualSignupPayment)
  const finalizePaidSignup = useAuthStore((s) => s.finalizePaidSignup)
  const completeSignup = useAuthStore((s) => s.completeSignup)
  const retirePaidSignupRecoveryIdentity = useAuthStore((s) => s.retirePaidSignupRecoveryIdentity)
  // Read once from memory (login's "Continue signup"), then forgotten; never from the URL.
  const [prefillEmail] = useState(() => useAuthStore.getState().signupPrefillEmail)
  useEffect(() => { if (useAuthStore.getState().signupPrefillEmail) useAuthStore.setState({ signupPrefillEmail: null }) }, [])
  const [step, setStep] = useState<Step>('account')
  const [recordSignupStep] = useState(createSignupStepRecorder)
  const [serverUrl, setServerUrl] = useState('')

  // Scroll to top on main step changes
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }, [step])
  const [clientSecret, setClientSecret] = useState<string | null>(null)
  const [referralDeclined, setReferralDeclined] = useState(false)
  const [paymentReferral, setPaymentReferral] = useState<string | null>(null)
  const [cardDisclosure, setCardDisclosure] = useState<AnnualCheckoutActivation['disclosure'] | null>(null)
  const [cryptoPaymentSession, setCryptoPaymentSession] = useState<CryptoPaymentSession | null>(null)
  const [provisionError, setProvisionError] = useState<string | null>(null)
  const [provisioning, setProvisioning] = useState(false)
  const operationRef = useRef(false)
  const [usingSelfHostedServer, setUsingSelfHostedServer] = useState(false)
  const [planView, setPlanView] = useState<PlanView>('cards')
  const [wantsProductUpdates, setWantsProductUpdates] = useState(false)
  const [rememberDevice, setRememberDevice] = useState(false)
  const [returnTo, setReturnTo] = useState<string | null>(null)
  const [showReturnFallback, setShowReturnFallback] = useState(false)
  const claimAttemptedRef = useRef(false)
  const [referralOfferRead, setReferralOfferRead] = useState(false)
  const [emailOwnershipToken, setEmailOwnershipToken] = useState<string | null>(null)
  const [annualOffer, setAnnualOffer] = useState<AnnualOfferResponse | null>(null)
  const [annualOfferRequestId, setAnnualOfferRequestId] = useState<string | null>(null)
  const [pendingAnnualClaim, setPendingAnnualClaim] = useState<PendingAnnualClaim | null>(null)
  // Reservation cancellation never resolves Etebase/account or provider authority.
  // Keep this bounded UI pre-claim; partial/uncertain creation keeps its continuation.
  const paymentBackOpener = useRef<HTMLElement | null>(null)
  const [paymentReceiptReceived, setPaymentReceiptReceived] = useState(false)
  // Selects the existing in-document payment recovery; it grants no authority.
  const [paymentRecoveryRequested, setPaymentRecoveryRequested] = useState(false)
  const [paymentNeedsVerification, setPaymentNeedsVerification] = useState(false)
  // The hosted server refused account creation; no account or payment exists for this attempt.
  const [signupNeedsVerification, setSignupNeedsVerification] = useState(false)
  // An earlier account write in this journey ended without a known outcome (e.g. a lost response).
  const accountOutcomeUncertainRef = useRef(false)
  const etebaseAccountReady = useAuthStore((s) => s.pendingSignup?.etebaseAccountReady === true)
  const [emailOwnershipExpiresAt, setEmailOwnershipExpiresAt] = useState<string | null>(null)
  const [paymentSwitch, setPaymentSwitch] = useState<'stripe' | 'btcpay' | null>(null)
  // A refused (429) Back cancellation's deadline, held here so it survives the
  // modal closing and reopening. It applies only to the same capability that
  // sent the refused request; memory only.
  const [cancelCooldown, setCancelCooldown] = useState<{ identity: string; until: number } | null>(null)
  const [selectionCancellation, setSelectionCancellation] = useState<'confirm' | 'unknown' | 'refused' | 'verify' | null>(null)
  const [unfinishedCheckout, setUnfinishedCheckout] = useState<UnfinishedCheckoutPanel | null>(null)
  const [unfinishedAcknowledged, setUnfinishedAcknowledged] = useState(false)
  const [unfinishedError, setUnfinishedError] = useState<string | null>(null)
  // Neutral, non-error line above the plan choices.
  const [planNotice, setPlanNotice] = useState<string | null>(null)
  const pendingAnnualClaimRef = useRef(pendingAnnualClaim)
  pendingAnnualClaimRef.current = pendingAnnualClaim
  const [recoveredSignupEmail, setRecoveredSignupEmail] = useState<string | null>(null)
  const [awaitingEmailProof, setAwaitingEmailProof] = useState(false)
  const sentRequestRef = useRef<string | null>(null)
  const unconfirmedInvite = useRef<{ email: string; code: string; requestId: string } | null>(null)
  // Account creation and reservation ownership have independent lifetimes.
  const encryptedAccountAttemptedRef = useRef(false)
  const [sendingEmail, setSendingEmail] = useState(false)
  // Presentation only: another tab completed this exact verification request.
  const [emailConfirmedElsewhere, setEmailConfirmedElsewhere] = useState(false)
  // The no-card path collects the password-loss acknowledgement before creation.
  const [noCardAcknowledged, setNoCardAcknowledged] = useState(false)
  const backRef = useRef<() => void>(() => {})
  const [selectionGeneration, setSelectionGeneration] = useState(0)
  const [emailProofUnavailable, setEmailProofUnavailable] = useState(false)
  const [emailProofError, setEmailProofError] = useState<string | null>(null)
  const [emailProofBusy, setEmailProofBusy] = useState(false)
  const [requestingEmailProof, setRequestingEmailProof] = useState(false)
  const resendBusyRef = useRef(false)
  // The request the waiting screen names and can resend. Non-secret.
  const [sentEmailContext, setSentEmailContext] = useState<EmailProofContext | null>(null)
  const sentEmailContextRef = useRef(sentEmailContext)
  sentEmailContextRef.current = sentEmailContext
  const [resendAvailableAt, setResendAvailableAt] = useState(0)
  const [resendNow, setResendNow] = useState(() => Date.now())
  const resendWaitMs = Math.max(0, resendAvailableAt - resendNow)
  // Ticks once a second only while a cooldown runs; expiry sends nothing.
  useEffect(() => {
    if (resendWaitMs <= 0) return
    const timer = window.setTimeout(() => setResendNow(Date.now()), Math.min(1000, resendWaitMs))
    return () => window.clearTimeout(timer)
  }, [resendWaitMs])
  const resendWaitSeconds = Math.ceil(resendWaitMs / 1000)
  const startResendCooldown = useCallback((ms: number) => {
    const now = Date.now()
    setResendNow(now)
    setResendAvailableAt((current) => Math.max(current, now + ms))
  }, [])
  const mountedRef = useRef(false)
  const ownerAbortRef = useRef<AbortController | null>(null)
  // Navigation away or an endpoint change cancels a pending installation-owner request.
  useEffect(() => () => { ownerAbortRef.current?.abort() }, [])
  useEffect(() => { ownerAbortRef.current?.abort() }, [serverUrl])
  const [emailProofAttempt, setEmailProofAttempt] = useState(0)
  const emailContinuationRef = useRef<{
    context: EmailProofContext
    continuation: ReturnType<typeof createEmailLinkContinuation>
    // The address was typed on this page rather than known from this browser.
    typed?: true
  } | null>(null)
  // A link opened where this browser holds no usable signup. The bearer token
  // stays in memory only, until the person enters the address it was sent to.
  const linkEntryRef = useRef<{ token: string; requestId: string } | null>(null)
  const [linkNeedsEmail, setLinkNeedsEmail] = useState(false)
  const [linkRefusal, setLinkRefusal] = useState<null | 'refused' | 'unreachable' | 'rate-limited'>(null)
  const formDataRef = useRef<SignupFormData | null>(null)

  const navigation = useSignupNavigation({
    enabled: !usingSelfHostedServer && (!!emailOwnershipToken || awaitingEmailProof || sendingEmail) && step !== 'vault',
    warnOnLeave: !(awaitingEmailProof && emailConfirmedElsewhere),
    step,
    view: awaitingEmailProof ? 'sent' : sendingEmail ? 'sending' : planView,
    // A resend that failed or was refused names no request, so a reload shows
    // recovery instead of claiming a link was sent with a too-short cooldown.
    request: awaitingEmailProof && !emailProofError ? sentEmailContext?.requestId : null,
    intercept: () => {
      if (operationRef.current || selectionCancellation || paymentSwitch) return true
      if (awaitingEmailProof || sendingEmail || pendingAnnualClaim || clientSecret || cryptoPaymentSession || claimAttemptedRef.current) {
        backRef.current()
        return true
      }
      return false
    },
    restore: (checkpoint) => {
      if (checkpoint.step === 'verifiedAccount' && !claimAttemptedRef.current && !encryptedAccountAttemptedRef.current) {
        setStep('verifiedAccount')
        return true
      }
      if (checkpoint.step !== 'plan' || !annualOffer || !formDataRef.current?.password) return false
      const view = checkpoint.view
      if (view === 'cards' || view === 'method'
        || (view === 'confirm' && pendingAnnualClaim)
        || (view === 'payment' && clientSecret)
        || (view === 'crypto' && cryptoPaymentSession)) {
        setPlanView(view as PlanView)
        setStep('plan')
        return true
      }
      return false
    },
    // An ordinary reload while waiting for the email keeps that screen when this
    // browser still holds the same unexpired, unspent request. Nothing was written yet.
    resume: (checkpoint) => {
      if (initialPaymentRecovery || checkpoint.step !== 'account' || checkpoint.view !== 'sent' || !checkpoint.request) return false
      const context = readEmailProofContext(checkpoint.request)
      if (!context) return false
      sentRequestRef.current = context.requestId
      setSentEmailContext(context)
      // The resend cooldown keeps counting from the original send.
      startResendCooldown(context.expiresAt - EMAIL_LINK_LIFETIME_MINUTES * 60_000 + EMAIL_RESEND_COOLDOWN_MS - Date.now())
      setAwaitingEmailProof(true)
      return true
    },
  })

  const [verificationEntry] = useState(() => {
    if (typeof window === 'undefined') return false
    const params = new URLSearchParams(window.location.search)
    return params.has('email_verification_token') || params.has('token')
  })
  const referral = useSignupReferral(step === 'account' && !initialPaymentRecovery && !navigation.recovery
    && !paymentNeedsVerification && !signupNeedsVerification && !paymentRecoveryRequested
    && (!verificationEntry || emailProofUnavailable) && !isSelfHosted && !isCustomServer(serverUrl))
  const { setCode: setReferralCode } = referral

  useEffect(() => {
    if (unconfirmedInvite.current?.code !== referral.code || !referral.enabled) unconfirmedInvite.current = null
  }, [referral.code, referral.enabled])

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    recordSignupStep(signupStepFor({ step, awaitingEmailProof, usingSelfHostedServer }))
  }, [awaitingEmailProof, recordSignupStep, step, usingSelfHostedServer])

  useEffect(() => {
    setReturnTo(normalizeSignupReturnTo(new URLSearchParams(window.location.search).get('return_to')))
  }, [])

  useEffect(() => {
    if (!awaitingEmailProof) {
      setEmailConfirmedElsewhere(false)
      return
    }
    // Only the request this tab is still waiting on counts. Back retires it,
    // resend replaces it, and an old link names a different request, so none
    // of those can mark this attempt confirmed. The marker grants nothing.
    const matchesCurrentRequest = (raw: string | null) => {
      const marker = readEmailVerifiedMarker(raw)
      return marker !== null && sentRequestRef.current !== null && marker.requestId === sentRequestRef.current
    }
    try {
      if (matchesCurrentRequest(localStorage.getItem(EMAIL_VERIFIED_MARKER_KEY))) setEmailConfirmedElsewhere(true)
    } catch {
      // Storage is optional for this hint.
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key === EMAIL_VERIFIED_MARKER_KEY && matchesCurrentRequest(event.newValue)) setEmailConfirmedElsewhere(true)
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [awaitingEmailProof])

  useEffect(() => {
    if (!emailContinuationRef.current) {
      const params = new URLSearchParams(window.location.search)
      const token = params.get('email_verification_token') ?? params.get('token')
      if (!token) return
      const requestId = params.get('request_id')
      // This browser's saved signup for exactly this request, even if it looks
      // expired here: the client stamp runs slightly ahead of Billing's, so
      // Billing decides, and a refusal offers a new link to the known address.
      const context = readEmailProofContext(requestId)
        ?? (isUuid(requestId) ? readEmailProofContext(requestId, { allowExpired: true }) : null)
      // Capture once, then remove the bearer URL before any fallible request.
      // Strict Mode replay joins the captured continuation, not a second consume.
      stripEmailVerificationTokenFromUrl()
      if (!context) {
        clearEmailProofContext(requestId)
        setAwaitingEmailProof(false)
        // Every current link names its request. Ask for the address instead of
        // guessing it; a link without a request id can only be replaced.
        // Self-hosted installations have no Billing to check the address with.
        if (isUuid(requestId) && !isSelfHosted) {
          linkEntryRef.current = { token, requestId }
          setLinkNeedsEmail(true)
        } else setEmailProofUnavailable(true)
        return
      }
      linkEntryRef.current = { token, requestId: context.requestId }
      emailContinuationRef.current = { context, continuation: emailLinkContinuation(context, token) }
    }
    const { context, continuation } = emailContinuationRef.current
    let cancelled = false
    setEmailProofBusy(true)
    setEmailProofError(null)
    void (async () => {
      const { ownership, offer } = await continuation.load()
      if (cancelled) return
      prepareSignupDraft(context.email, context.wantsProductUpdates, context.rememberDevice)
      setReferralOfferRead(ownership.referralDays !== undefined)
      setReferralDeclined(context.hasReferral === true && offer.referralDays !== 30)
      setEmailOwnershipToken(ownership.emailOwnershipToken)
      setEmailOwnershipExpiresAt(ownership.expiresAt)
      setAnnualOffer(offer)
      setAnnualOfferRequestId(offer.requestId)
      setRecoveredSignupEmail(context.email)
      setWantsProductUpdates(context.wantsProductUpdates)
      setRememberDevice(context.rememberDevice)
      setReturnTo(context.returnTo ?? null)
      if (context.returnTo) {
        const current = new URL(window.location.href)
        current.searchParams.set('return_to', context.returnTo)
        window.history.replaceState({}, '', `${current.pathname}${current.search}${current.hash}`)
      }
      setAwaitingEmailProof(false)
      setEmailProofUnavailable(false)
      linkEntryRef.current = null
      setProvisionError(null)
      setPlanView('cards')
      // Passwords are intentionally never part of the email-link context.
      setStep('verifiedAccount')
      // The continuation has been spent; it must not outlive this funnel in
      // browser-profile storage. Other concurrently requested lineages remain.
      clearEmailProofContext(context.requestId)
      stripEmailVerificationTokenFromUrl()
      // Tell the original waiting tab, if any, that this request is done.
      publishEmailVerifiedMarker(context.requestId)
    })().catch((error: unknown) => {
      if (cancelled) return
      if (continuation.hasProof()) {
        setEmailProofError('Your email was verified, but trial options could not be loaded. Retry, or request a new link if verification has expired.')
        return
      }
      // Billing gives one refusal for a wrong address, an expired, used or
      // replaced link, so the page cannot and does not say which applied.
      const status = error instanceof BillingResponseError ? error.billingStatus : null
      setLinkRefusal(status === 429 ? 'rate-limited' : status !== null && status >= 400 && status < 500 ? 'refused' : 'unreachable')
    }).finally(() => {
      if (!cancelled) setEmailProofBusy(false)
    })
    return () => { cancelled = true }
  }, [prepareSignupDraft, emailProofAttempt])

  // Every link this tab asked for since the last Back. A refused or unanswered
  // request may still have produced a link, and a retirement that overtakes
  // its issue would miss the row, so Back retires each one after its request
  // has settled, and keeps retrying while the link could still be used.
  const issuedLinksRef = useRef(new Map<string, { email: string; expiresAt: number; settled: Promise<void> }>())
  const trackIssuedLink = useCallback((context: EmailProofContext, request: Promise<void>) => {
    issuedLinksRef.current.set(context.requestId, { email: context.email, expiresAt: context.expiresAt, settled: request.then(() => {}, () => {}) })
    return request
  }, [])
  const retireLink = useCallback((link: PendingRetirement) => {
    const attempt = (delay: number) => {
      // An expired link has nothing left to retire.
      if (Date.now() >= link.expiresAt) {
        clearPendingRetirement(link.requestId)
        return
      }
      retireSignupEmailOwnership({ fetcher: fetch, billingApiUrl: BILLING_API_URL, email: link.email, requestId: link.requestId }).then(
        () => clearPendingRetirement(link.requestId),
        () => {
          if (Date.now() >= link.expiresAt) {
            clearPendingRetirement(link.requestId)
            return
          }
          // A live entry stays stored for the next page load to finish.
          if (!mountedRef.current) return
          // The last retry runs at expiry at the latest, where the check above clears it.
          window.setTimeout(() => attempt(Math.min(delay * 2, 60_000)), Math.min(delay, link.expiresAt - Date.now()))
        })
    }
    attempt(2_000)
  }, [])
  // Finish retirements an earlier page left unacknowledged (offline Back, then reload).
  useEffect(() => { for (const link of readPendingRetirements()) retireLink(link) }, [retireLink])
  const retireIssuedLinks = useCallback(() => {
    const links = new Map(issuedLinksRef.current)
    issuedLinksRef.current = new Map()
    // A reload restores the waiting screen from storage without a request in this tab.
    const sent = sentEmailContextRef.current
    if (sent && !links.has(sent.requestId)) links.set(sent.requestId, { email: sent.email, expiresAt: sent.expiresAt, settled: Promise.resolve() })
    const pending = [...links].map(([requestId, link]) => ({ email: link.email, requestId, expiresAt: link.expiresAt }))
    for (const item of pending) savePendingRetirement(item)
    for (const item of pending) void links.get(item.requestId)!.settled.then(() => retireLink(item))
  }, [retireLink])

  const submitLinkEmail = (email: string) => {
    const entry = linkEntryRef.current
    if (!entry) return
    const context: EmailProofContext = {
      keepsRequestId: true, email, requestId: entry.requestId, wantsProductUpdates: false, rememberDevice, returnTo, expiresAt: Date.now() + 15 * 60_000,
    }
    emailContinuationRef.current = { context, typed: true, continuation: emailLinkContinuation(context, entry.token) }
    setLinkNeedsEmail(false)
    setLinkRefusal(null)
    setEmailProofAttempt((attempt) => attempt + 1)
  }

  const retryEmailLink = () => {
    const current = emailContinuationRef.current
    const token = linkEntryRef.current?.token
    if (!current || !token) return
    // A failed consume is cached by its continuation; a retry needs a fresh one.
    emailContinuationRef.current = { ...current, continuation: emailLinkContinuation(current.context, token) }
    setLinkRefusal(null)
    setEmailProofAttempt((attempt) => attempt + 1)
  }

  const requestNewVerificationEmail = useCallback(async () => {
    const previous = emailContinuationRef.current?.context ?? sentEmailContextRef.current
    if (!previous || resendBusyRef.current) return
    setLinkRefusal(null)
    setLinkNeedsEmail(false)
    linkEntryRef.current = null
    // The link being replaced stays Back's to retire: a reload may have
    // restored it without a tracked request, and the replacement may be refused.
    if (!issuedLinksRef.current.has(previous.requestId)) {
      issuedLinksRef.current.set(previous.requestId, { email: previous.email, expiresAt: previous.expiresAt, settled: Promise.resolve() })
    }
    resendBusyRef.current = true
    setRequestingEmailProof(true)
    setSendingEmail(true)
    setEmailProofBusy(true)
    const context = { ...previous, requestId: previous.hasReferral || previous.keepsRequestId ? previous.requestId : crypto.randomUUID(), expiresAt: Date.now() + 15 * 60_000 }
    sentRequestRef.current = context.requestId
    setSentEmailContext(context)
    startResendCooldown(EMAIL_RESEND_COOLDOWN_MS)
    setEmailConfirmedElsewhere(false)
    try {
      // Persist the non-secret lineage before sending: a lost acknowledgement
      // must not make a successfully delivered replacement link unusable.
      saveEmailProofContext(context)
      await trackIssuedLink(context, requestSignupEmailOwnership({ fetcher: fetch, billingApiUrl: BILLING_API_URL, email: context.email, requestId: context.requestId }))
      if (!mountedRef.current || sentRequestRef.current !== context.requestId) return
      if (previous.requestId !== context.requestId) clearEmailProofContext(previous.requestId)
      emailContinuationRef.current = null
      setEmailOwnershipToken(null)
      setAnnualOffer(null)
      setAnnualOfferRequestId(null)
      setRecoveredSignupEmail(null)
      setEmailProofError(null)
      setEmailProofUnavailable(false)
      setAwaitingEmailProof(true)
    } catch (error) {
      if (mountedRef.current && sentRequestRef.current === context.requestId) {
        setEmailProofError('A new verification email could not be confirmed. Check your inbox, or try requesting another link shortly.')
        if (error instanceof BillingResponseError && error.billingStatus === 429 && error.retryAfterMs !== null) startResendCooldown(error.retryAfterMs)
      }
    } finally {
      resendBusyRef.current = false
      if (mountedRef.current && sentRequestRef.current === context.requestId) {
        setSendingEmail(false)
        setRequestingEmailProof(false)
        setEmailProofBusy(false)
      }
    }
  }, [startResendCooldown, trackIssuedLink])

  const handleAccountComplete = useCallback(async (data: SignupFormData, ownerPassword?: string) => {
    emailContinuationRef.current = null
    setEmailProofError(null)
    setEmailOwnershipToken(null)
    setAnnualOffer(null)
    formDataRef.current = data
    setReferralDeclined(false)
    // The store saves this server selection once the account exists on it, so a
    // failed or abandoned signup keeps the previous setting.
    const normalizedUrl = serverUrl.trim() ? normalizeServerUrl(serverUrl) : undefined

    const identifier = normalizeEmailForComparison(data.email || '')
    const selfHosted = isSelfHosted || isCustomServer(normalizedUrl)

    if (selfHosted) {
      // A fresh attempt supersedes any pending installation-owner request.
      ownerAbortRef.current?.abort()
      const controller = ownerPassword === undefined ? null : new AbortController()
      ownerAbortRef.current = controller
      try {
        if (controller && ownerPassword !== undefined) {
          await createEtebaseAccount(identifier, data.password, normalizedUrl, { ownerPassword, signal: controller.signal })
        } else {
          await createEtebaseAccount(identifier, data.password, normalizedUrl)
        }
      } finally {
        if (ownerAbortRef.current === controller) ownerAbortRef.current = null
      }

      const pending = useAuthStore.getState().pendingSignup
      if (!pending) console.error('pendingSignup not set after createEtebaseAccount')
      if (pending) {
        useAuthStore.setState({
          pendingSignup: { ...pending, wantsProductUpdates: false },
        })
      }
      setWantsProductUpdates(false)
      setUsingSelfHostedServer(true)
      setStep('selfhost')
      return
    }

    // The form offers no product-updates opt-in, so a submission is always an
    // explicit false. A restored historical preference stays on its own
    // lineage and never carries into this fresh signup.
    setWantsProductUpdates(false)
    prepareSignupDraft(identifier, false, rememberDevice)
    setClientSecret(null)
    setCardDisclosure(null)
    setCryptoPaymentSession(null)
    setProvisionError(null)
    setPlanView('cards')
    setUsingSelfHostedServer(false)
    const referralCode = referral.enabled && isReferralCode(referral.code) ? referral.code : undefined
    const previous = unconfirmedInvite.current
    const requestId = previous && previous.email === identifier && previous.code === referralCode ? previous.requestId : crypto.randomUUID()
    unconfirmedInvite.current = referralCode ? { email: identifier, code: referralCode, requestId } : null
    const context: EmailProofContext = {
      ...(referralCode && { hasReferral: true as const }),
      email: identifier,
      requestId,
      wantsProductUpdates: false,
      rememberDevice,
      returnTo,
      expiresAt: Date.now() + 15 * 60_000,
    }
    // This full-navigation continuation intentionally contains no password, and
    // is browser-profile scoped so the emailed link works from a new tab.
    sentRequestRef.current = requestId
    setSentEmailContext(context)
    startResendCooldown(EMAIL_RESEND_COOLDOWN_MS)
    setEmailConfirmedElsewhere(false)
    setSendingEmail(true)
    try {
      saveEmailProofContext(context)
      await trackIssuedLink(context, requestSignupEmailOwnership({ fetcher: fetch, billingApiUrl: BILLING_API_URL, email: identifier, requestId, referralCode }))
      if (!mountedRef.current || sentRequestRef.current !== requestId) return
      unconfirmedInvite.current = null
      setReferralCode('')
      setEmailProofUnavailable(false)
      setAwaitingEmailProof(true)
    } catch (error) {
      if (mountedRef.current && sentRequestRef.current === requestId) {
        const refused = referralCode && error instanceof BillingResponseError && [400, 409, 422].includes(error.billingStatus)
        setEmailProofError(refused ? 'Billing could not accept this invitation. Check the code or clear it to sign up without it.'
          : 'The verification email could not be confirmed. Check your inbox or try again.')
      }
    } finally {
      if (mountedRef.current && sentRequestRef.current === requestId) setSendingEmail(false)
    }
  }, [setReferralCode, createEtebaseAccount, prepareSignupDraft, referral.code, referral.enabled, rememberDevice, returnTo, serverUrl, startResendCooldown, trackIssuedLink])

  const handleSelfHostChoice = useCallback(async () => {
    try {
      await signup('self-hosted', 'immediate')
    } catch {
      // Error displayed by store
    }
    setStep('admin')
  }, [signup])

  const handleAdminInfoComplete = useCallback(() => {
    setStep('vault')
  }, [])

  const handleVerifiedAccountComplete = useCallback(async (data: PaidAccountFormData) => {
    if (!annualOffer || !emailOwnershipToken || !recoveredSignupEmail) {
      throw new Error('Your trial options are no longer available. Request a new email link.')
    }
    const email = normalizeEmailForComparison(recoveredSignupEmail)
    if (!email) throw new Error('Your verified email is unavailable. Request a new email link.')
    if (encryptedAccountAttemptedRef.current) throw new Error('Account setup has started. Your original password remains unchanged. Sign in or recover the existing account.')
    // This is the only password lifetime after the full email-link navigation:
    // an in-memory ref consumed by the selected annual authority path.
    formDataRef.current = { email, confirmEmail: email, password: data.password, confirmPassword: data.confirmPassword }
    setProvisionError(null)
    setPlanView('cards')
    setStep('plan')
  }, [annualOffer, emailOwnershipToken, recoveredSignupEmail])

  const renewAnnualOfferAndRequireConsent = useCallback(async (staleOffer: AnnualOfferResponse | null) => {
    const email = normalizeEmailForComparison(recoveredSignupEmail ?? '')
    const requestId = staleOffer?.requestId ?? annualOfferRequestId
    // Provider choice, card secret, and cryptocurrency checkout data are consent
    // derived from the rejected offer, so none may survive a refresh.
    setClientSecret(null)
    setCardDisclosure(null)
    setCryptoPaymentSession(null)
    setPendingAnnualClaim(null)
    setPlanView('cards')
    setAnnualOffer(null)
    setProvisionError(null)
    setStep('plan')
    if (!email || !requestId) {
      setProvisionError('The annual terms changed. Verify your email again to request the current offer.')
      return
    }
    try {
      const renewedOffer = await fetchAnonymousAnnualOffer({
        fetcher: fetch,
        billingApiUrl: BILLING_API_URL,
        email,
        requestId,
        emailOwnershipToken: referralOfferRead ? emailOwnershipToken ?? undefined : undefined,
      })
      setAnnualOffer(renewedOffer)
      setAnnualOfferRequestId(renewedOffer.requestId)
      setProvisionError('The annual terms changed. Review the updated offer and choose a trial or payment method again.')
    } catch {
      // Never fall back to stale signed terms if the authoritative refetch
      // fails. The visible retry only renews terms; it cannot start payment.
      setAnnualOffer(null)
      setProvisionError('The annual terms changed, but the current offer could not be loaded. Retry to review current terms before continuing.')
    }
  }, [annualOfferRequestId, emailOwnershipToken, recoveredSignupEmail, referralOfferRead])

  /**
   * Activation was refused because an earlier checkout still holds this email.
   * Read-only: ask Billing which one, and show what can be done. Starts nothing.
   */
  const showUnfinishedCheckout = useCallback(async (returnView: PlanView) => {
    setUnfinishedAcknowledged(false)
    setUnfinishedError(null)
    if (!annualOffer || !emailOwnershipToken || !recoveredSignupEmail) {
      setUnfinishedCheckout({ result: UNFINISHED_NEEDS_SUPPORT, returnView })
      return
    }
    try {
      const result = await inspectUnfinishedSignupCheckout({
        fetcher: fetch, billingApiUrl: BILLING_API_URL,
        email: recoveredSignupEmail, requestId: annualOffer.requestId, emailOwnershipToken,
      })
      if (!mountedRef.current) return
      if (result.state === 'none') {
        setUnfinishedCheckout(null)
        setPlanNotice('Something was still finishing. Try again.')
        setPlanView(returnView)
        return
      }
      setUnfinishedCheckout({ result, returnView })
    } catch (err) {
      if (!mountedRef.current) return
      // A Billing without this route cannot release anything: support only.
      if (err instanceof BillingResponseError && err.billingStatus === 404) {
        setUnfinishedCheckout({ result: UNFINISHED_NEEDS_SUPPORT, returnView })
        return
      }
      setUnfinishedCheckout(null)
      setProvisionError('The earlier payment could not be checked. Try again in a moment.')
      setPlanView(returnView)
    }
  }, [annualOffer, emailOwnershipToken, recoveredSignupEmail])

  /** Cancel exactly the predecessor inspect named, after the person confirmed no cryptocurrency was sent. */
  const handleReleaseUnfinishedCheckout = useCallback(async () => {
    const current = unfinishedCheckout
    if (!current || current.result.state !== 'restartable' || !unfinishedAcknowledged || operationRef.current) return
    if (!annualOffer || !emailOwnershipToken || !recoveredSignupEmail) return
    const { predecessor } = current.result
    operationRef.current = true
    setProvisioning(true)
    setUnfinishedError(null)
    try {
      await releaseUnfinishedSignupCheckout({
        fetcher: fetch, billingApiUrl: BILLING_API_URL,
        email: recoveredSignupEmail, requestId: annualOffer.requestId, emailOwnershipToken,
        authorityId: predecessor.authorityId, invoiceId: predecessor.invoiceId,
      })
      if (!mountedRef.current) return
      // Only the released predecessor's local capability; the next start mints a fresh one.
      retirePaidSignupRecoveryIdentity(predecessor.requestKey)
      setUnfinishedCheckout(null)
      setPlanNotice('The earlier payment is cancelled. Choose how to pay.')
      setPlanView(current.returnView)
    } catch (err) {
      if (!mountedRef.current) return
      if (isBillingProblem(err, 409, 'checkout-changed')) {
        await showUnfinishedCheckout(current.returnView)
      } else if (isBillingProblem(err, 409, 'unfinished-checkout-needs-support')
        || (err instanceof BillingResponseError && err.billingStatus === 404)) {
        setUnfinishedCheckout({ result: UNFINISHED_NEEDS_SUPPORT, returnView: current.returnView })
      } else {
        // Only a typed Billing refusal proves nothing was released. A lost or
        // unreadable reply may hide a release: keep the predecessor so a retry
        // replays the same idempotent release.
        const refused = err instanceof BillingResponseError && err.billingProblemType !== null
          && (err.billingStatus < 500 || isBillingProblem(err, 503, 'provider-unavailable'))
        setUnfinishedError(refused
          ? 'The earlier payment was not cancelled. Try again in a moment.'
          : "Couldn't confirm whether the earlier payment was cancelled. Try again.")
      }
    } finally {
      operationRef.current = false
      if (mountedRef.current) setProvisioning(false)
    }
  }, [annualOffer, emailOwnershipToken, recoveredSignupEmail, retirePaidSignupRecoveryIdentity, showUnfinishedCheckout, unfinishedAcknowledged, unfinishedCheckout])

  /** The earlier account's password is needed: nothing was written, so let the person correct it. */
  const returnToPasswordStep = useCallback((message: string) => {
    const data = formDataRef.current
    if (data) formDataRef.current = { ...data, password: '', confirmPassword: '' }
    setProvisionError(message)
    setStep('verifiedAccount')
  }, [])

  /**
   * One encrypted-account step for a checkout intent. A wrong password for an
   * earlier signup's account is definitive: no attempt in this tab wrote it, so
   * the account markers are cleared and the password stays editable.
   */
  const createAccountForIntent = useCallback(async (password: string, normalizedUrl: string | undefined, checkoutIntentToken: string) => {
    const accountEmail = formDataRef.current?.email
    if (!accountEmail) throw new Error('Please enter your account details again.')
    if (encryptedAccountAttemptedRef.current) accountOutcomeUncertainRef.current = true
    encryptedAccountAttemptedRef.current = true
    try {
      await createEtebaseAccount(accountEmail, password, normalizedUrl, undefined, { kind: 'intent', checkoutIntentToken })
    } catch (err) {
      // The existing account rejects this tab's password, so no attempt in this
      // tab (passwords cannot change mid-journey) created it: nothing to recover.
      if (isExistingAccountPasswordError(err)) {
        encryptedAccountAttemptedRef.current = false
        accountOutcomeUncertainRef.current = false
      }
      throw err
    }
  }, [createEtebaseAccount])

  const handleSelectFree = useCallback(async () => {
    if (operationRef.current) return
    if (clientSecret || cryptoPaymentSession) {
      setProvisionError(`Your ${cryptoPaymentSession ? 'cryptocurrency' : 'card'} payment is still pending. Resume it, or use Back to cancel it before choosing again.`)
      return
    }
    if (pendingAnnualClaim && (claimAttemptedRef.current || Date.parse(pendingAnnualClaim.activation.expiresAt) > Date.now())) {
      if (pendingAnnualClaim.provider === 'none') setPlanView('confirm')
      else setProvisionError(claimAttemptedRef.current
        ? 'Setup may have started. Return to your current selection below to finish or retry safely.'
        : `Your current option is held until ${new Date(pendingAnnualClaim.activation.expiresAt).toUTCString()}. After that time, choose a different option and continue. Or return to your current selection below.`)
      return
    }
    operationRef.current = true
    setProvisioning(true)
    setProvisionError(null)
    setPlanNotice(null)
    try {
      const data = formDataRef.current
      if (!data) throw new Error('Please enter your account details again.')
      if (!annualOffer || !emailOwnershipToken || !recoveredSignupEmail) throw new Error('Verify your email before selecting a trial.')
      const authority = await activateAnnualCheckout({
        fetcher: fetch,
        billingApiUrl: BILLING_API_URL,
        offer: annualOffer,
        email: recoveredSignupEmail,
        emailOwnershipToken,
        trialPath: 'trial_7day_no_card',
        provider: 'none',
        behavior: 'no_card_trial',
      })
      setPendingAnnualClaim({ activation: authority, provider: 'none' })
      setPlanView('confirm')
    } catch (err: unknown) {
      if (err instanceof AccountTermsUnavailableError || isRenewableAnnualOfferError(err)) {
        await renewAnnualOfferAndRequireConsent(annualOffer)
        return
      }
      if (isBillingProblem(err, 409, 'authority-in-progress')) {
        await showUnfinishedCheckout('cards')
        return
      }
      const message = err instanceof Error ? err.message : 'Failed to set up your account'
      setProvisionError(message)
    } finally {
      operationRef.current = false
      setProvisioning(false)
    }
  }, [annualOffer, clientSecret, cryptoPaymentSession, emailOwnershipToken, pendingAnnualClaim, recoveredSignupEmail, renewAnnualOfferAndRequireConsent, showUnfinishedCheckout])

  /**
   * Starts the provider payment for a reserved paid claim. The caller owns
   * `operationRef`/`provisioning` and its own error surface. The same expiry,
   * mutation-marker and single-attempt rules apply on first start and on
   * retry, so a failed start is always retried with the same claim, the same
   * checkout token and the same recovery secret — never a second invoice.
   */
  const startAnnualPayment = useCallback(async (pending: PendingAnnualClaim) => {
    if (pending.provider === 'none' || !annualOffer) throw new Error('Verify your email before selecting a payment method.')
    // Only unattempted authority can be discarded. An expired token after a
    // dispatched request may still own a payment with an unknown outcome.
    if (!claimAttemptedRef.current && Date.parse(pending.activation.expiresAt) <= Date.now()) {
      setPendingAnnualClaim(null)
      setPlanView('cards')
      setProvisionError('Your selected terms expired. Review the options and choose again before continuing.')
      return
    }
    // One account step before every payment: a failed step starts no payment
    // and leaves the claim unattempted. A retry after dispatch keeps `payment`.
    const data = formDataRef.current
    if (!data) throw new Error('Please enter your account details again.')
    const normalizedUrl = serverUrl.trim() ? normalizeServerUrl(serverUrl) : undefined
    if (navigation.currentPhase() !== 'payment') navigation.markMutation('setup')
    await createAccountForIntent(data.password, normalizedUrl, pending.activation.checkoutIntentToken)
    navigation.markMutation('payment')
    claimAttemptedRef.current = true
    const returnPath = pending.provider === 'stripe' ? '/signup' : '/signup/pending-payment'
    const result = await startAnnualSignupPayment(pending.activation.checkoutIntentToken, pending.provider, new URL(returnPath, window.location.origin).toString(), annualOffer.offer.billingInterval)
    setPaymentReferral(referralBenefitCopy(pending.activation))
    if (pending.provider === 'stripe') {
      if (result.clientSecret) {
        trackCheckoutInitiated(annualOffer.offer, 'stripe')
        setCardDisclosure(pending.activation.disclosure)
        setClientSecret(result.clientSecret)
      }
      setPendingAnnualClaim(null)
      setPlanView('payment')
      return
    }
    if (!result.cryptoCheckoutUrl) {
      throw new Error('Crypto checkout did not return a payment URL.')
    }
    const checkoutUrl = new URL(result.cryptoCheckoutUrl)
    if (checkoutUrl.origin !== BTCPAY_CHECKOUT_ORIGIN || checkoutUrl.protocol !== 'https:') {
      throw new Error('Crypto checkout returned an unexpected payment URL.')
    }
    if (result.cryptoInvoiceId) {
      sessionStorage.setItem('silentsuite-pending-crypto-invoice', result.cryptoInvoiceId)
    }
    if (!result.cryptoInvoiceId || !result.cryptoInvoiceLookupToken) {
      throw new Error('Crypto checkout did not return a complete payment session.')
    }
    const requestKey = useAuthStore.getState().pendingSignup?.paymentSessionRequestKey
    if (!isUuid(requestKey)) throw new Error('Billing did not retain the payment recovery lineage.')
    sessionStorage.setItem('silentsuite-pending-crypto-recovery-context', JSON.stringify({ email: recoveredSignupEmail, requestKey }))
    if (returnTo) {
      sessionStorage.setItem('silentsuite-pending-crypto-return-to', returnTo)
    } else {
      sessionStorage.removeItem('silentsuite-pending-crypto-return-to')
    }
    setCryptoPaymentSession({
      disclosure: pending.activation.disclosure,
      invoiceId: result.cryptoInvoiceId,
      lookupToken: result.cryptoInvoiceLookupToken,
      checkoutUrl: checkoutUrl.toString(),
    })
    setPendingAnnualClaim(null)
    trackCheckoutInitiated(annualOffer.offer, 'btcpay')
    setPlanView('crypto')
  }, [annualOffer, createAccountForIntent, navigation, recoveredSignupEmail, returnTo, serverUrl, startAnnualSignupPayment])

  const handleSelectPaid = useCallback(async () => {
    if (operationRef.current) return
    if (clientSecret) { setPlanView('payment'); return }
    if (cryptoPaymentSession) {
      // Never a second payable provider: the cryptocurrency payment must be cancelled first.
      setProvisionError('Your cryptocurrency payment is still pending. Resume it, or use Back to cancel it before choosing card.')
      return
    }
    if (pendingAnnualClaim && (claimAttemptedRef.current || Date.parse(pendingAnnualClaim.activation.expiresAt) > Date.now())) {
      if (pendingAnnualClaim.provider === 'stripe') setPlanView('confirm')
      else setProvisionError(claimAttemptedRef.current
        ? 'Setup may have started. Return to your current selection below to finish or retry safely.'
        : `Your current option is held until ${new Date(pendingAnnualClaim.activation.expiresAt).toUTCString()}. After that time, choose a different option and continue. Or return to your current selection below.`)
      return
    }
    operationRef.current = true
    setProvisionError(null)
    setPlanNotice(null)
    setProvisioning(true)
    let claim: PendingAnnualClaim | null = null
    try {
      if (!annualOffer || !emailOwnershipToken || !recoveredSignupEmail) throw new Error('Verify your email before selecting a trial.')
      if (!isAnnualOfferProviderAvailable(annualOffer.offer, 'stripe')) throw new Error('Card checkout is not available for this annual offer.')
      const authority = await activateAnnualCheckout({
        fetcher: fetch,
        billingApiUrl: BILLING_API_URL,
        offer: annualOffer,
        email: recoveredSignupEmail,
        emailOwnershipToken,
        trialPath: 'trial_30day_card',
        provider: 'stripe',
        behavior: 'card_trial',
      })
      claim = { activation: authority, provider: 'stripe' }
      setPendingAnnualClaim(claim)
      // The card choice was made with price and charge timing visible; open
      // the card form directly. Nothing is charged until it is confirmed there.
      await startAnnualPayment(claim)
    } catch (err: unknown) {
      if (err instanceof AccountTermsUnavailableError || isRenewableAnnualOfferError(err)) {
        await renewAnnualOfferAndRequireConsent(annualOffer)
        return
      }
      if (!claim && isBillingProblem(err, 409, 'authority-in-progress')) {
        await showUnfinishedCheckout('method')
        return
      }
      if (isHostedSignupRefusal(err)) { setSignupNeedsVerification(true); return }
      if (isExistingAccountPasswordError(err)) { returnToPasswordStep(err.message); return }
      setProvisionError(claim ? describePaymentStartError(err) : err instanceof Error ? err.message : 'Failed to set up your account')
      // A reserved claim keeps its retry surface; a failed reservation returns to the methods.
      setPlanView(claim ? 'confirm' : 'method')
    } finally {
      operationRef.current = false
      setProvisioning(false)
    }
  }, [annualOffer, clientSecret, cryptoPaymentSession, emailOwnershipToken, pendingAnnualClaim, recoveredSignupEmail, renewAnnualOfferAndRequireConsent, returnToPasswordStep, showUnfinishedCheckout, startAnnualPayment])

  const handleSelectCrypto = useCallback(async () => {
    if (operationRef.current) return
    if (cryptoPaymentSession) { setPlanView('crypto'); return }
    if (clientSecret) {
      // Never a second payable provider: the card checkout must be cancelled first.
      setProvisionError('Your card checkout is still open. Resume it, or use Back to cancel it before choosing cryptocurrency.')
      return
    }
    if (pendingAnnualClaim && (claimAttemptedRef.current || Date.parse(pendingAnnualClaim.activation.expiresAt) > Date.now())) {
      if (pendingAnnualClaim.provider === 'btcpay') setPlanView('confirm')
      else setProvisionError(claimAttemptedRef.current
        ? 'Setup may have started. Return to your current selection below to finish or retry safely.'
        : `Your current option is held until ${new Date(pendingAnnualClaim.activation.expiresAt).toUTCString()}. After that time, choose a different option and continue. Or return to your current selection below.`)
      return
    }
    operationRef.current = true
    setProvisionError(null)
    setPlanNotice(null)
    setProvisioning(true)
    let claim: PendingAnnualClaim | null = null
    try {
      if (!annualOffer || !emailOwnershipToken || !recoveredSignupEmail) throw new Error('Verify your email before selecting a payment method.')
      if (!isAnnualOfferProviderAvailable(annualOffer.offer, 'btcpay', CRYPTO_CHECKOUT_ENABLED)) throw new Error('Cryptocurrency checkout is not available for this annual offer.')
      if (cryptoPaymentSession) {
        setPlanView('crypto')
        return
      }
      const authority = await activateAnnualCheckout({
        fetcher: fetch,
        billingApiUrl: BILLING_API_URL,
        offer: annualOffer,
        email: recoveredSignupEmail,
        emailOwnershipToken,
        trialPath: 'immediate',
        provider: 'btcpay',
        behavior: 'prepaid_bitcoin',
      })
      claim = { activation: authority, provider: 'btcpay' }
      setPendingAnnualClaim(claim)
      // The Bitcoin choice was made with price, upfront payment and refund
      // terms visible; create the invoice and show it. Paying is still the
      // customer's own action against the displayed address.
      await startAnnualPayment(claim)
    } catch (err: unknown) {
      if (err instanceof AccountTermsUnavailableError || isRenewableAnnualOfferError(err)) {
        await renewAnnualOfferAndRequireConsent(annualOffer)
        return
      }
      if (!claim && isBillingProblem(err, 409, 'authority-in-progress')) {
        await showUnfinishedCheckout('method')
        return
      }
      if (isHostedSignupRefusal(err)) { setSignupNeedsVerification(true); return }
      if (isExistingAccountPasswordError(err)) { returnToPasswordStep(err.message); return }
      setProvisionError(claim ? describePaymentStartError(err) : err instanceof Error ? err.message : 'Failed to start crypto checkout')
      if (claim) setPlanView('confirm')
    } finally {
      operationRef.current = false
      setProvisioning(false)
    }
  }, [annualOffer, clientSecret, cryptoPaymentSession, emailOwnershipToken, pendingAnnualClaim, recoveredSignupEmail, renewAnnualOfferAndRequireConsent, returnToPasswordStep, showUnfinishedCheckout, startAnnualPayment])

  const handleConfirmAnnualClaim = useCallback(async () => {
    const pending = pendingAnnualClaim
    if (!pending || !annualOffer || operationRef.current) return
    // Only unattempted authority can be discarded. An expired token after a
    // dispatched request may still own an account or payment with an unknown outcome.
    if (!claimAttemptedRef.current && Date.parse(pending.activation.expiresAt) <= Date.now()) {
      setPendingAnnualClaim(null)
      setPlanView('cards')
      setProvisionError('Your selected terms expired. Review the options and choose again before continuing.')
      return
    }
    operationRef.current = true
    setProvisioning(true)
    setProvisionError(null)
    try {
      if (pending.provider === 'none') {
        // Reached only through the ticked password-loss acknowledgement.
        navigation.markMutation('setup')
        const priorClaimAttempted = claimAttemptedRef.current
        claimAttemptedRef.current = true
        const data = formDataRef.current
        if (!data) throw new Error('Please enter your account details again.')
        const normalizedUrl = serverUrl.trim() ? normalizeServerUrl(serverUrl) : undefined
        try {
          await createAccountForIntent(data.password, normalizedUrl, pending.activation.checkoutIntentToken)
        } catch (err) {
          // Nothing was written for this claim: it stays unattempted.
          if (isExistingAccountPasswordError(err)) claimAttemptedRef.current = priorClaimAttempted
          throw err
        }
        await provisionAnnualNoCard(pending.activation.checkoutIntentToken)
        setPendingAnnualClaim(null)
        setNoCardAcknowledged(true)
        setStep('vault')
        return
      }
      await startAnnualPayment(pending)
    } catch (err: unknown) {
      if (isRenewableAnnualOfferError(err)) {
        await renewAnnualOfferAndRequireConsent(annualOffer)
        return
      }
      if (isHostedSignupRefusal(err)) { setSignupNeedsVerification(true); return }
      if (isExistingAccountPasswordError(err)) { returnToPasswordStep(err.message); return }
      setProvisionError(describePaymentStartError(err))
    } finally {
      operationRef.current = false
      setProvisioning(false)
    }
  }, [annualOffer, createAccountForIntent, navigation, pendingAnnualClaim, provisionAnnualNoCard, renewAnnualOfferAndRequireConsent, returnToPasswordStep, serverUrl, startAnnualPayment])

  const handleCancelSelection = useCallback(async () => {
    const pending = pendingAnnualClaim
    if (useAuthStore.getState().pendingSignup?.provisionedUser) {
      setProvisionError('Your account is already created. Continue setup to establish your session; no new trial or payment is needed.')
      return
    }
    if (!pending || !annualOfferRequestId || !recoveredSignupEmail || !emailOwnershipToken
      || operationRef.current || clientSecret || cryptoPaymentSession) return
    operationRef.current = true
    setProvisioning(true)
    setProvisionError(null)
    setSelectionCancellation('confirm')
    const ownsSelection = () => mountedRef.current && pendingAnnualClaimRef.current === pending
    try {
      await cancelUnclaimedAnnualSelection({
        fetcher: fetch, billingApiUrl: BILLING_API_URL,
        email: recoveredSignupEmail, requestId: annualOfferRequestId,
        checkoutIntentToken: pending.activation.checkoutIntentToken, emailOwnershipToken,
      })
      if (!ownsSelection()) return
      // Only this exact reservation is released. Never reset pendingSignup,
      // credentials, session attestation, or a payment recovery capability.
      pendingAnnualClaimRef.current = null
      setPendingAnnualClaim(null)
      claimAttemptedRef.current = false
      setSelectionCancellation(null)
      setSelectionGeneration((generation) => generation + 1)
      navigation.retireCheckpoints()
      setPlanView('cards')
    } catch (error) {
      if (!ownsSelection()) return
      if (error instanceof BillingResponseError && error.billingStatus === 409
        && error.billingProblemType === 'https://api.silentsuite.io/errors/authority-in-progress') {
        claimAttemptedRef.current = true
        setSelectionCancellation('refused')
        setProvisionError('Setup or payment has already started. Your selection was not cancelled. Continue or recover the existing setup; do not start another payment.')
      } else if (error instanceof BillingResponseError && error.billingStatus === 400) {
        setSelectionCancellation('verify')
        setProvisionError('Cancellation could not be checked. Your selection is kept. Verify your email again, then retry.')
      } else {
        setSelectionCancellation('unknown')
        setProvisionError('Cancellation is not confirmed. Your selection is retained. Retry cancellation to check this exact selection before choosing again.')
      }
    } finally {
      operationRef.current = false
      if (mountedRef.current) setProvisioning(false)
    }
  }, [annualOfferRequestId, clientSecret, cryptoPaymentSession, emailOwnershipToken, navigation, pendingAnnualClaim, recoveredSignupEmail])

  const handlePlanBack = useCallback(() => {
    if (operationRef.current) return
    setPlanNotice(null)
    if (useAuthStore.getState().pendingSignup?.provisionedUser) {
      setProvisionError('Your account is already created. Continue setup to establish your session; no new trial or payment is needed.')
      return
    }
    if (clientSecret || cryptoPaymentSession) {
      setProvisionError(null)
      paymentBackOpener.current = document.activeElement as HTMLElement | null
      setPaymentSwitch(cryptoPaymentSession ? 'btcpay' : 'stripe')
      return
    }
    if (pendingAnnualClaim && pendingAnnualClaim.provider !== 'none' && claimAttemptedRef.current) {
      setSelectionCancellation(null)
      setPlanView('confirm')
      setProvisionError('Payment creation is not yet confirmed. Retry this same payment below, or recover its status. Back cannot confirm cancellation.')
      return
    }
    if (pendingAnnualClaim) { void handleCancelSelection(); return }
    if (claimAttemptedRef.current || clientSecret || cryptoPaymentSession
      || useAuthStore.getState().pendingSignup?.provisionedUser) {
      setProvisionError('Setup or payment has already started. Continue or recover the existing setup; do not start another payment.')
      return
    }
    if (planView === 'method') setPlanView('cards')
    else if (encryptedAccountAttemptedRef.current) {
      setProvisionError('Account setup has started. Your original password remains unchanged. Choose a plan below, or sign in to recover the existing account.')
    } else setStep('verifiedAccount')
  }, [clientSecret, cryptoPaymentSession, handleCancelSelection, pendingAnnualClaim, planView])

  const handleEmailBack = () => {
    // Back retires the sent links at Billing too: a link opened in another
    // browser asks for the address, so clearing this browser alone no longer stops it.
    retireIssuedLinks()
    unconfirmedInvite.current = null
    setReferralCode('')
    linkEntryRef.current = null
    clearEmailProofContext(sentRequestRef.current)
    sentRequestRef.current = null
    setSentEmailContext(null)
    clearEmailProofContext(emailContinuationRef.current?.context.requestId ?? null)
    setRequestingEmailProof(false)
    setEmailProofBusy(false)
    setSendingEmail(false)
    emailContinuationRef.current = null
    setAwaitingEmailProof(false)
    setEmailConfirmedElsewhere(false)
    setEmailProofError(null)
    navigation.clear()
  }
  backRef.current = awaitingEmailProof || sendingEmail ? handleEmailBack : handlePlanBack

  const handleVerifySelectionOwnership = useCallback(async () => {
    if (operationRef.current || !annualOfferRequestId || !recoveredSignupEmail) return
    operationRef.current = true
    setProvisioning(true)
    try {
      saveEmailProofContext({ email: recoveredSignupEmail, requestId: annualOfferRequestId,
        ...(annualOffer?.referralDays === 30 && { hasReferral: true }),
        wantsProductUpdates, rememberDevice, returnTo, expiresAt: Date.now() + 15 * 60_000 })
      await requestSignupEmailOwnership({ fetcher: fetch, billingApiUrl: BILLING_API_URL,
        email: recoveredSignupEmail, requestId: annualOfferRequestId })
      if (mountedRef.current) setProvisionError('Check your email for a verification link for this same signup. Your selection has not been cleared or replaced.')
    } catch {
      if (mountedRef.current) setProvisionError('A verification email could not be confirmed. Your selection is retained; retry verification.')
    } finally {
      operationRef.current = false
      if (mountedRef.current) setProvisioning(false)
    }
  }, [annualOffer?.referralDays, annualOfferRequestId, recoveredSignupEmail, rememberDevice, returnTo, wantsProductUpdates])

  const createAndFinalizePaidAccount = useCallback(async (password?: string) => {
    const data = formDataRef.current
    if (!data?.email) throw new Error('Please enter your account details again.')
    const normalizedUrl = serverUrl.trim() ? normalizeServerUrl(serverUrl) : undefined
    encryptedAccountAttemptedRef.current = true
    await createEtebaseAccount(data.email, password ?? data.password, normalizedUrl)
    await finalizePaidSignup()
  }, [createEtebaseAccount, finalizePaidSignup, serverUrl])

  const handlePaymentComplete = useCallback(async () => {
    if (operationRef.current) return
    operationRef.current = true
    trackInPageCheckoutReturned(cryptoPaymentSession ? 'btcpay' : 'stripe')
    setProvisioning(true)
    setProvisionError(null)
    try {
      await createAndFinalizePaidAccount()
      setCryptoPaymentSession(null)
      setStep('vault')
    } catch (err) {
      setProvisionError(err instanceof Error ? err.message : 'Payment succeeded, but account creation needs one more step.')
      setStep('paidAccount')
    } finally {
      operationRef.current = false
      setProvisioning(false)
    }
  }, [createAndFinalizePaidAccount, cryptoPaymentSession])

  const handlePaidAccountComplete = useCallback(async (data: PaidAccountFormData) => {
    await createAndFinalizePaidAccount(data.password)
    setStep('vault')
  }, [createAndFinalizePaidAccount])

  const handleVaultComplete = useCallback(() => {
    if (!usingSelfHostedServer) recordSignupStep('completed')
    // Finalize authentication — only NOW does the user become authenticated.
    completeSignup()
    navigation.clear()
    if (returnTo) {
      setShowReturnFallback(false)
      window.location.href = returnTo
      window.setTimeout(() => {
        if (document.visibilityState === 'visible') setShowReturnFallback(true)
      }, 2000)
      return
    }
    router.push('/')
  }, [completeSignup, navigation, recordSignupStep, returnTo, router, usingSelfHostedServer])

  const email = formDataRef.current?.email || ''

  const activeSteps = usingSelfHostedServer
    ? STEPS_SELFHOST
    : STEPS_HOSTED

  // A refresh during payment continues the same owned payment inline: the
  // pending-payment continuation restores its capability and controls itself.
  const handleRecoveredPaymentRelease = () => {
    setPaymentReceiptReceived(true)
    setPaymentRecoveryRequested(false)
    navigation.clear({ retirePayment: true })
    setClientSecret(null)
    setCardDisclosure(null)
    setCryptoPaymentSession(null)
    pendingAnnualClaimRef.current = null
    setPendingAnnualClaim(null)
    claimAttemptedRef.current = false
    if (annualOffer && Date.parse(annualOffer.offer.expiresAt) > Date.now()
      && emailOwnershipToken && emailOwnershipExpiresAt && Date.parse(emailOwnershipExpiresAt) > Date.now()
      && recoveredSignupEmail) {
      setStep('plan')
      setPlanView('method')
    } else setPaymentNeedsVerification(true)
  }
  const referralTerms = planView === 'payment' || planView === 'crypto' ? paymentReferral
    : referralBenefitCopy(planView === 'confirm' ? pendingAnnualClaim?.activation : annualOffer)

  if (paymentRecoveryRequested || (!paymentReceiptReceived && (initialPaymentRecovery || navigation.recovery === 'payment'))) return <PendingPaymentPage onReleased={handleRecoveredPaymentRelease} />
  if (paymentNeedsVerification) return <div className="space-y-4">
    <h1 className="text-xl font-semibold">Verify email to choose a payment method</h1>
    <p>Payment cancelled. Please verify your email again to continue.</p>
    <Button onClick={() => { setPaymentNeedsVerification(false); setStep('account') }}>Verify email again</Button>
  </div>
  // A refusal after an earlier account write with an unknown outcome: the account
  // may exist, so offer the setup recovery (sign in or support), never a new email link.
  const refusedAfterUncertainWrite = signupNeedsVerification && accountOutcomeUncertainRef.current
  if (signupNeedsVerification && !refusedAfterUncertainWrite) return <div className="space-y-4">
    <h1 className="text-xl font-semibold">Verify your email again</h1>
    <p role="status">We could not confirm this signup, so no account was created and no payment was started. Verify your email again to continue.</p>
    <Button onClick={() => {
      // Only this refused attempt ran, and the server created nothing for it.
      setSignupNeedsVerification(false)
      pendingAnnualClaimRef.current = null
      setPendingAnnualClaim(null)
      claimAttemptedRef.current = false
      encryptedAccountAttemptedRef.current = false
      // Re-verification needs only the email; no password reaches another server's form.
      const data = formDataRef.current
      formDataRef.current = data ? { email: data.email, confirmEmail: data.email, password: '', confirmPassword: '' } : null
      navigation.clear()
      setStep('account')
    }}>Verify email again</Button>
  </div>
  if (navigation.recovery || refusedAfterUncertainWrite) {
    return <div className="mx-auto w-full max-w-md space-y-4">
      <SignupRecoveryWarning />
      <h1 className="text-xl font-semibold">Continue your signup safely</h1>
      <p role="status">Your password and email verification were not saved. Refreshing did not create a second account or start another payment.</p>
      {navigation.recovery === 'review' ? <>
        <p>Verify your email again to continue. If you already chose a trial, it may remain reserved briefly; we will not replace a pending payment.</p>
        <Button onClick={() => navigation.clear()}>Verify email again</Button>
      </> : <>
        <p>Setup may already have started. Do not start a second signup or payment. Try signing in with the password you chose. If setup is incomplete, contact support to recover it.</p>
        <Link href="/login" className="block underline">Sign in to your account</Link>
        <a href="mailto:support@silentsuite.io" className="block underline">Contact support</a>
      </>}
    </div>
  }

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col items-stretch justify-center md:flex-row">
      <ProgressStepper currentStep={!usingSelfHostedServer && (step === 'paidAccount' || (provisioning && step === 'plan' && claimAttemptedRef.current)) ? 'vault' : step} steps={activeSteps} />
      <div className={`mx-auto w-full max-w-md min-w-0 md:mx-0 md:flex-1 ${step === 'account' && (awaitingEmailProof || sendingEmail) ? 'flex flex-col justify-center' : ''}`}>
        <SignupRecoveryWarning />
        {navigation.notice && <p role="status" className="mb-4 text-sm text-[rgb(var(--muted))]">Finish or recover your current setup before changing account details. Your password has not been saved.</p>}
        {step === 'plan' && selectionCancellation && <section className="space-y-4" aria-label="Cancel selection">
          <h2 className="text-xl font-semibold">Cancel this selection?</h2>
          <p>This releases only your trial or payment selection. It does not cancel a payment or subscription, delete an account, or start another trial. You will choose again and review new terms before continuing.</p>
          {provisionError && <p role="alert">{provisionError}</p>}
          {selectionCancellation !== 'refused' && <Button disabled={provisioning} onClick={handleCancelSelection}>
            {provisioning ? 'Checking selection...' : selectionCancellation === 'confirm' ? 'Confirm cancellation' : 'Retry cancellation'}
          </Button>}
          {selectionCancellation === 'confirm' && <Button variant="outline" disabled={provisioning} onClick={() => {
            if (!operationRef.current) setSelectionCancellation(null)
          }}>Keep current selection</Button>}
          {selectionCancellation === 'verify' && <Button variant="outline" disabled={provisioning} onClick={handleVerifySelectionOwnership}>Verify email again</Button>}
          {selectionCancellation !== 'confirm' && <Button onClick={() => { setSelectionCancellation(null); setPlanView('confirm') }}>Continue current selection</Button>}
        </section>}
        {step === 'plan' && unfinishedCheckout && <section className="space-y-4" aria-label="Earlier payment">
          {unfinishedCheckout.result.state === 'restartable' ? <>
            <h2 className="text-xl font-semibold">An earlier payment for this email wasn&apos;t finished.</h2>
            <p className="text-sm">Sent cryptocurrency for it, or not sure? Don&apos;t start again: email <a href="mailto:support@silentsuite.io" className="underline">support@silentsuite.io</a>.</p>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" checked={unfinishedAcknowledged} disabled={provisioning}
                onChange={(event) => setUnfinishedAcknowledged(event.target.checked)} className="mt-0.5 h-4 w-4 shrink-0" />
              <span>I have not sent cryptocurrency for this payment.</span>
            </label>
            {unfinishedError && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{unfinishedError}</p>}
            <Button className="w-full" disabled={!unfinishedAcknowledged || provisioning} onClick={() => { void handleReleaseUnfinishedCheckout() }}>
              {provisioning ? 'Cancelling...' : 'Cancel it and start again'}
            </Button>
          </> : <p role="alert" className="text-sm">An earlier payment for this email needs a manual check before you can start again. Email <a href="mailto:support@silentsuite.io" className="underline">support@silentsuite.io</a>.</p>}
          <Button variant="outline" className="w-full" disabled={provisioning} onClick={() => {
            if (operationRef.current) return
            setPlanView(unfinishedCheckout.returnView)
            setUnfinishedCheckout(null)
          }}>Back</Button>
        </section>}
        {step === 'plan' && !selectionCancellation && !unfinishedCheckout && planNotice && <p role="status" className="mb-4 text-sm text-[rgb(var(--muted))]">{planNotice}</p>}
        {step === 'plan' && !selectionCancellation && !unfinishedCheckout && planView !== 'confirm' && pendingAnnualClaim && <Button variant="outline" disabled={provisioning} className="mb-4 w-full" onClick={() => { setProvisionError(null); setPlanView('confirm') }}>Return to current selection</Button>}
        {step === 'account' && (
          <>
            {emailProofBusy && <p role="status" className="mb-4 text-sm text-[rgb(var(--muted))]">{requestingEmailProof ? 'Requesting a new verification email...' : 'Verifying your email and loading trial options...'}</p>}
            {emailProofError && (
              <div role="alert" className="mb-4 rounded-lg border border-red-500/20 bg-red-500/5 p-3 text-sm text-red-600 dark:text-red-400">
                <p>{emailProofError}</p>
                {emailContinuationRef.current?.continuation.hasProof() && (
                  <Button className="mt-3" disabled={emailProofBusy} onClick={() => setEmailProofAttempt((attempt) => attempt + 1)}>
                    Retry loading trial options
                  </Button>
                )}
                {emailContinuationRef.current && (
                  <Button className="mt-3" variant="outline" disabled={emailProofBusy} onClick={requestNewVerificationEmail}>
                    Request a new verification email
                  </Button>
                )}
              </div>
            )}
            {emailProofUnavailable && (
              <div role="alert" className="mb-4 rounded-lg border border-red-500/20 bg-red-500/5 p-3 text-sm text-red-600 dark:text-red-400">
                <p className="font-medium">This link can&apos;t be used.</p>
                <p className="mt-1">Enter your email below to get a new link. A link works for {EMAIL_LINK_LIFETIME_MINUTES} minutes.</p>
              </div>
            )}
            {linkRefusal && !emailProofBusy && !sendingEmail && !awaitingEmailProof && emailContinuationRef.current && (() => {
              const { context, typed } = emailContinuationRef.current
              return <section aria-label="Verification link" className="space-y-4">
                {linkRefusal === 'refused' ? <div role="alert" className="space-y-2">
                  <h2 className="text-lg sm:text-xl font-semibold text-[rgb(var(--foreground))]">{typed ? "This link can't be used" : 'This link has run out'}</h2>
                  <p className="text-sm text-[rgb(var(--muted))]">{typed
                    ? `Either the address doesn't match the one this link was sent to, or the link has run out. A link works for ${EMAIL_LINK_LIFETIME_MINUTES} minutes, only once, and only the newest link you asked for works.`
                    : `A link works for ${EMAIL_LINK_LIFETIME_MINUTES} minutes, only once, and only the newest link you asked for works. Send yourself a new one to carry on.`}</p>
                </div> : <p role="alert" className="text-sm text-red-600 dark:text-red-400">{linkRefusal === 'rate-limited'
                  ? 'Too many attempts. Wait a few minutes, then try again.'
                  : "Couldn't reach SilentSuite. Check your connection and try again."}</p>}
                <div className="flex flex-col gap-3">
                  {linkRefusal !== 'refused' && <Button onClick={retryEmailLink}>Try again</Button>}
                  {linkRefusal === 'refused' && typed && <Button variant="outline" onClick={() => {
                    emailContinuationRef.current = null
                    setLinkRefusal(null)
                    setLinkNeedsEmail(true)
                  }}>Try another address</Button>}
                  {/* After a lost response the link may already be spent, so a new one is offered here too. */}
                  <Button variant={linkRefusal === 'refused' ? 'default' : 'outline'} onClick={requestNewVerificationEmail}>
                    Send a new link to <span className="ml-1 break-all">{context.email}</span>
                  </Button>
                </div>
              </section>
            })()}
            {linkNeedsEmail && !emailProofBusy && !sendingEmail && !awaitingEmailProof && <StepConfirmLinkEmail
              onNext={submitLinkEmail}
              rememberDevice={rememberDevice}
              onRememberDeviceChange={setRememberDevice}
            />}
            {!emailProofBusy && !awaitingEmailProof && !sendingEmail && !linkNeedsEmail && !linkRefusal && <StepCreateAccount
              referral={referral}
              onNext={handleAccountComplete}
              serverUrl={serverUrl}
              setServerUrl={setServerUrl}
              initialData={formDataRef.current ?? (prefillEmail ? { email: prefillEmail, confirmEmail: prefillEmail, password: '', confirmPassword: '' } : null)}
              rememberDevice={rememberDevice}
              onRememberDeviceChange={setRememberDevice}
            />}
            {(sendingEmail || awaitingEmailProof) && <section aria-label="Email verification" className="flex flex-col items-center justify-center gap-5 py-8 text-center">
              {!sendingEmail && !emailConfirmedElsewhere && sentEmailContext && <p className="text-sm">We sent a link to <strong className="break-all">{sentEmailContext.email}</strong>.</p>}
              <p role="status" className="text-sm text-[rgb(var(--muted))]">{sendingEmail
                ? 'Sending verification email...'
                : emailConfirmedElsewhere
                  ? 'Email confirmed. Continue in the other tab. This tab is safe to close.'
                  : `Check your email and open the link within ${EMAIL_LINK_LIFETIME_MINUTES} minutes. Then choose your password.`}</p>
              {!sendingEmail && !emailConfirmedElsewhere && sentEmailContext && <>
                <p className="text-sm text-[rgb(var(--muted))]">If you open it on another device, you&apos;ll finish signing up there and can log in here afterwards.</p>
                <p className="text-sm text-[rgb(var(--muted))]">Not there? Check your spam folder.</p>
                <Button variant="outline" disabled={emailProofBusy || resendWaitSeconds > 0} onClick={requestNewVerificationEmail}>
                  {resendWaitSeconds > 0 ? `Resend email in ${Math.floor(resendWaitSeconds / 60)}:${String(resendWaitSeconds % 60).padStart(2, '0')}` : 'Resend email'}
                </Button>
              </>}
              <Button variant="outline" onClick={handleEmailBack}>Back</Button>
            </section>}
          </>
        )}
        {step === 'verifiedAccount' && referralDeclined && <p role="status" className="mb-4 text-sm">
          Billing did not apply the invitation. You can continue at the regular terms or <a href="/signup" className="underline">start again with another code</a>.
        </p>}
        {step === 'verifiedAccount' && (
          <StepCreatePaidAccount
            email={recoveredSignupEmail ?? ''}
            onNext={handleVerifiedAccountComplete}
            initialError={provisionError}
            continuation="verified-no-card"
            initialData={formDataRef.current ?? undefined}
          />
        )}
        {step === 'selfhost' && (
          <StepSelfHostSupport onNext={handleSelfHostChoice} />
        )}
        {step === 'admin' && (
          <StepAdminInfo serverUrl={serverUrl.trim()} onNext={handleAdminInfoComplete} />
        )}
        {step === 'plan' && paymentSwitch && <PaymentBackModal provider={paymentSwitch} restoreFocusTo={paymentBackOpener.current}
          cooldownUntil={cancelCooldown && cancelCooldown.identity === useAuthStore.getState().pendingSignup?.paymentSessionRequestKey ? cancelCooldown.until : undefined}
          onRateLimited={(until, identity) => {
            // A late reply for a capability that is no longer current neither
            // applies to nor replaces the current capability's deadline.
            if (identity === useAuthStore.getState().pendingSignup?.paymentSessionRequestKey) setCancelCooldown({ identity, until })
          }}
          onStay={() => setPaymentSwitch(null)}
          onReleased={() => {
            setCancelCooldown(null)
            setPaymentSwitch(null)
            setClientSecret(null)
            setCardDisclosure(null)
            setCryptoPaymentSession(null)
            pendingAnnualClaimRef.current = null
            setPendingAnnualClaim(null)
            claimAttemptedRef.current = false
            setProvisionError(null)
            navigation.clear({ retirePayment: true })
            setPlanView('method')
          }} />}
        <div aria-hidden={paymentSwitch ? true : undefined} inert={Boolean(paymentSwitch)}>
        {step === 'plan' && !selectionCancellation && !unfinishedCheckout && referralTerms && <p className="mb-4 text-sm">{referralTerms}</p>}
        {step === 'plan' && !selectionCancellation && !unfinishedCheckout && (
          annualOffer ? <StepChoosePlan
            key={`${annualOffer.requestId}:${annualOffer.offer.offerToken}:${selectionGeneration}`}
            annualOffer={annualOffer}
            onSelectFree={handleSelectFree}
            onChoosePaymentMethod={() => setPlanView('method')}
            onSelectPaid={handleSelectPaid}
            onSelectCrypto={handleSelectCrypto}
            planView={planView}
            onBack={handlePlanBack}
            clientSecret={clientSecret}
            cardDisclosure={cardDisclosure}
            provisioning={provisioning}
            provisionError={provisionError}
            onClearError={() => setProvisionError(null)}
            onClearCryptoPaymentSession={() => setCryptoPaymentSession(null)}
            onPaymentComplete={handlePaymentComplete}
            cryptoPaymentSession={cryptoPaymentSession}
            pendingAnnualClaim={pendingAnnualClaim}
            onConfirmAnnualClaim={handleConfirmAnnualClaim}
            onRecoverPayment={claimAttemptedRef.current ? () => { if (!operationRef.current) setPaymentRecoveryRequested(true) } : undefined}
          /> : <div role="alert" className="rounded-lg border border-red-500/20 bg-red-500/5 p-3 text-sm text-red-600 dark:text-red-400">
            <p>{provisionError ?? 'Your annual offer is unavailable. Verify your email to request a new offer.'}</p>
            {annualOfferRequestId && recoveredSignupEmail && (
              <button
                type="button"
                onClick={() => { void renewAnnualOfferAndRequireConsent(null) }}
                disabled={provisioning}
                className="mt-3 text-sm font-medium underline disabled:opacity-60"
              >
                Retry current annual offer
              </button>
            )}
          </div>
        )}
        </div>
        {step === 'paidAccount' && (
          <StepCreatePaidAccount
            email={formDataRef.current?.email ?? ''}
            onNext={handlePaidAccountComplete}
            initialError={provisionError}
            accountReady={etebaseAccountReady}
          />
        )}
        {step === 'vault' && (
          <>
            <StepCreateVault email={email} onComplete={handleVaultComplete} acknowledged={noCardAcknowledged} />
            {showReturnFallback && returnTo && (
              <div className="mt-4 rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-[rgb(var(--foreground))]">
                <p className="font-medium">Browser did not reopen the Android app automatically.</p>
                <a href={returnTo} className="mt-2 inline-flex font-medium text-[rgb(var(--primary-text))] underline">
                  Tap here to return to Android
                </a>
              </div>
            )}
          </>
        )}
      </div>
      {/* Build version indicator */}
      <div className="fixed bottom-2 left-2 text-[10px] text-slate-600 font-mono select-none pointer-events-none">
        v{DISPLAY_VERSION}
      </div>
    </div>
  )
}
