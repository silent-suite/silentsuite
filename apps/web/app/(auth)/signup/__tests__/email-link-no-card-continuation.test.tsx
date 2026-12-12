import { emailOwnershipToken as signedEmailProof, checkoutIntentToken as signedCheckoutIntent, signedAuthorityFixture } from '@/src/__tests__/fixtures/annual-authority'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { BillingResponseError, type AnnualDisclosure } from '@/app/lib/billing-v2'
import { referralsAvailable } from '@/app/lib/hosted-referrals'
import SignupPage from '../page'
import VerificationCallbackPage from '../verify-email/page'
import { StrictMode } from 'react'

vi.hoisted(() => {
  process.env.NEXT_PUBLIC_BTCPAY_CHECKOUT_ENABLED = 'true'
})

const requestId = 'e91a6d70-0d4e-4352-9bdc-426d1f76d771'
const ownershipToken = signedEmailProof
const offer = {
  contractVersion: 2,
  requestId,
  offer: {
    planId: 'early_annual', customerClass: 'early', billingInterval: 'annual', annualAmountMinor: 3600,
    monthlyEquivalentMinor: 300, currency: 'EUR', providers: ['stripe', 'btcpay'], offerRevision: 1,
    offerToken: 'signed-offer', expiresAt: '2026-08-11T12:10:00Z',
  },
}
const noCardDisclosure = {
  kind: 'no_auto_charge', annualAmountMinor: 3600, firstChargeAmountMinor: 0, renewalAmountMinor: null,
  monthlyEquivalentMinor: 300, currency: 'EUR', trialEndsAt: '2026-08-18T12:00:00Z', firstChargeAt: null,
  cancelBy: null, cancelByInclusive: false, autoRenew: false, prepaid: false, refundWindowDays: null,
  bonusDays: 0, periodEndRule: 'activation_plus_trial', renewalAt: null, entitlementEndsAt: '2026-08-18T12:00:00Z',
}
const authState = {
  prepareSignupDraft: vi.fn(), createEtebaseAccount: vi.fn(), signup: vi.fn(), provisionAnnualNoCard: vi.fn(),
  startAnnualSignupPayment: vi.fn(), finalizePaidSignup: vi.fn(), completeSignup: vi.fn(),
  // Inline pending-payment continuation dependencies (refresh recovery renders it in place).
  pendingSignup: null as null | Record<string, unknown>,
  saveSignupStateForRedirect: vi.fn(), restoreSignupStateFromRedirect: vi.fn(() => null),
  recoverCompletedSignupSession: vi.fn(), clearPendingSignupPaymentRecovery: vi.fn(),
}
// The imperative store view the Back modal reads and releases through.
const storeState: { pendingSignup: Record<string, unknown> | null } = { pendingSignup: { paymentSessionRequestKey: requestId } }

vi.mock('@/app/lib/hosted-referrals', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/hosted-referrals')>(),
  referralsAvailable: vi.fn(async () => false),
}))
vi.mock('@/app/stores/use-auth-store', () => {
  function useAuthStore<T>(selector: (state: typeof authState) => T): T { return selector(authState) }
  useAuthStore.getState = () => ({
    ...storeState,
    clearPendingSignupPaymentRecovery: () => { storeState.pendingSignup = { ...storeState.pendingSignup, paymentSessionToken: undefined, paymentSessionRequestKey: undefined } },
  })
  useAuthStore.setState = vi.fn()
  return { useAuthStore }
})

/** Model the real store after a payment start: the modal must find the exact owned capability. */
function ownPayment(provider: 'stripe' | 'btcpay') {
  storeState.pendingSignup = { email: 'expiry@example.test', paymentMethod: provider, paymentSessionToken: 'r'.repeat(43), paymentSessionRequestKey: requestId }
}
// Fixed Back-modal copy (C1 W1/W2), asserted literally.
const UNCONFIRMED = 'Cancellation is not confirmed yet. Retry cancellation or stay with this payment. Do not start another payment.'
const COOLDOWN_2 = 'Too many attempts. Wait 2 minutes, then retry cancellation. This payment is still active; do not start another payment.'
const FINE_429 = { type: 'https://api.silentsuite.io/errors/rate-limit-exceeded', title: 'Too Many Requests', status: 429, detail: 'Rate limit exceeded for recovery:secret-session' }
const COARSE_429 = { statusCode: 429, error: 'Too Many Requests', message: 'Rate limit exceeded, retry in 1 minute' }
function dialogAlert() {
  return screen.getByRole('dialog').querySelector('[role="alert"]')?.textContent ?? null
}
function cancelControl() {
  return screen.getByRole('button', { name: /^(Retry cancellation|Cancel and go back)$/ })
}
function tooManyCancels(body: unknown, retryAfter: string) {
  return new Response(JSON.stringify(body), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': retryAfter } })
}
vi.mock('@/app/stores/use-etebase-store', () => ({ normalizeServerUrl: (value: string) => value }))
vi.mock('@/app/lib/config', () => ({ BILLING_API_URL: 'https://billing.test' }))
const selfHosted = vi.hoisted(() => ({ value: false }))
vi.mock('@/app/lib/self-hosted', () => ({ get isSelfHosted() { return selfHosted.value }, isCustomServer: (url?: string) => url === 'https://sync.example.test' }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/app/components/stripe-payment-form', () => ({ default: ({ submitLabel, mode, onSuccess }: { submitLabel: string; mode: string; onSuccess: () => void }) => <button data-testid="card-submit" data-mode={mode} onClick={onSuccess}>{submitLabel}</button> }))
const trackInPageCheckoutReturned = vi.hoisted(() => vi.fn())
vi.mock('../commercial-funnel-analytics', async (importOriginal) => ({ ...await importOriginal<typeof import('../commercial-funnel-analytics')>(), trackInPageCheckoutReturned }))
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <>{children}</> }))

describe('email-link seven-day no-card continuation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    authState.provisionAnnualNoCard.mockReset()
    authState.startAnnualSignupPayment.mockReset()
    vi.stubGlobal('scrollTo', vi.fn())
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })))
    sessionStorage.clear()
    localStorage.clear()
    storeState.pendingSignup = { paymentSessionRequestKey: requestId }
    selfHosted.value = false
    window.history.replaceState({}, '', '/signup')
  })

  it.each(['link', 'typed'] as const)('sends a %s invitation only in the verification body and clears it on Back', async source => {
    const code = 'ABCDEFGHIJKLMNOP'
    if (source === 'link') sessionStorage.setItem('silentsuite-signup-invite', JSON.stringify({ code, expiresAt: Date.now() + 60_000 }))
    vi.mocked(referralsAvailable).mockResolvedValueOnce(true)
    const send = vi.fn(async () => new Response('{}', { status: 202 }))
    vi.stubGlobal('fetch', send)
    render(<StrictMode><SignupPage /></StrictMode>)
    const field = await screen.findByLabelText('Invitation code (optional)')
    if (source === 'typed') {
      fireEvent.change(field, { target: { value: 'bad' } })
      expect(field).toHaveAttribute('aria-invalid', 'true')
      fireEvent.change(field, { target: { value: code.toLowerCase() } })
    }
    expect(field).toHaveValue(code)
    fireEvent.change(screen.getByLabelText(/^email$/i), { target: { value: 'invited@example.test' } })
    const next = screen.getByRole('button', { name: /^continue$/i })
    await waitFor(() => expect(next).toBeEnabled())
    fireEvent.click(next)
    await screen.findByText(/Check your email and open/)
    expect(send.mock.calls).toHaveLength(1)
    expect(send).toHaveBeenCalledWith('https://billing.test/auth/signup-email-verifications/v2', expect.objectContaining({
      method: 'POST', redirect: 'error', body: expect.stringContaining(`"referralCode":"${code}"`),
    }))
    expect(JSON.stringify([localStorage, sessionStorage, window.history.state, window.location.href])).not.toContain(code)
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByLabelText('Invitation code (optional)')).toHaveValue('')
  })

  it('keeps a linked invitation through a temporary availability failure', async () => {
    sessionStorage.setItem('silentsuite-signup-invite', JSON.stringify({ code: 'ABCDEFGHIJKLMNOP', expiresAt: Date.now() + 60_000 }))
    vi.mocked(referralsAvailable).mockResolvedValueOnce(null).mockResolvedValueOnce(true)
    render(<SignupPage />)
    const retry = await screen.findByRole('button', { name: 'Retry invitation' })
    fireEvent.change(screen.getByLabelText(/^email$/i), { target: { value: 'friend@example.test' } })
    expect(screen.getByRole('button', { name: /^continue$/i })).toBeDisabled()
    fireEvent.click(retry)
    expect(await screen.findByLabelText('Invitation code (optional)')).toHaveValue('ABCDEFGHIJKLMNOP')
    expect(screen.getByRole('button', { name: /^continue$/i })).toBeEnabled()
  })

  it('resends a referred signup from a replacement tab without the invitation or a new request ID', async () => {
    localStorage.setItem('silentsuite-signup-email-proof', JSON.stringify({
      [requestId]: { requestId, email: 'buyer@example.test', hasReferral: true, wantsProductUpdates: false,
        rememberDevice: false, returnTo: null, expiresAt: Date.now() + 60_000 },
    }))
    vi.stubGlobal('fetch', vi.fn(async input => String(input).endsWith('/consume')
      ? Response.json({}, { status: 400 }) : new Response('{}', { status: 202 })))
    window.history.replaceState({}, '', `/signup?token=expired-token&request_id=${requestId}`)
    render(<SignupPage />)
    fireEvent.click(await screen.findByRole('button', { name: /^Send a new link to/ }))
    await screen.findByText(/Check your email and open/)
    const send = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith('/auth/signup-email-verifications/v2'))!
    expect(JSON.parse(String(send[1]?.body))).toEqual({ contractVersion: 2, email: 'buyer@example.test', requestId })
    expect(JSON.parse(localStorage.getItem('silentsuite-signup-email-proof')!)[requestId].hasReferral).toBe(true)
  })

  it('lets a verified buyer continue when Billing declines the submitted code', async () => {
    localStorage.setItem('silentsuite-signup-email-proof', JSON.stringify({
      [requestId]: { requestId, email: 'buyer@example.test', hasReferral: true, wantsProductUpdates: false,
        rememberDevice: false, returnTo: null, expiresAt: Date.now() + 60_000 },
    }))
    vi.stubGlobal('fetch', vi.fn(async input => String(input).endsWith('/consume')
      ? Response.json({ contractVersion: 2, emailOwnershipToken: signedEmailProof, expiresAt: '2099-01-01T00:00:00Z', referralDays: 0 })
      : Response.json({ ...offer, referralDays: 0 })))
    window.history.replaceState({}, '', `/signup?token=test-token&request_id=${requestId}`)
    render(<SignupPage />)
    expect(await screen.findByText(/Billing did not apply the invitation/)).toBeVisible()
    expect(screen.getByLabelText(/^password$/i)).toBeVisible()
    expect(screen.getByRole('link', { name: /start again with another code/ })).toHaveAttribute('href', '/signup')
  })

  it('lets the buyer clear an unaccepted invitation and submit a fresh signup', async () => {
    vi.mocked(referralsAvailable).mockResolvedValueOnce(true)
    const send = vi.fn().mockResolvedValueOnce(Response.json({}, { status: 409 }))
      .mockResolvedValueOnce(new Response('{}', { status: 202 }))
    vi.stubGlobal('fetch', send)
    render(<SignupPage />)
    const field = await screen.findByLabelText('Invitation code (optional)')
    fireEvent.change(field, { target: { value: 'ABCDEFGHIJKLMNOP' } })
    fireEvent.change(screen.getByLabelText(/^email$/i), { target: { value: 'retry@example.test' } })
    const next = screen.getByRole('button', { name: /^continue$/i })
    await waitFor(() => expect(next).toBeEnabled())
    fireEvent.click(next)
    expect(await screen.findByRole('alert')).toHaveTextContent('Check the code or clear it')
    fireEvent.change(await screen.findByLabelText('Invitation code (optional)'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: /^continue$/i }))
    await screen.findByText(/Check your email and open/)
    expect(JSON.parse(send.mock.calls[1][1].body)).not.toHaveProperty('referralCode')
  })

  it('shows a single email field and retires sent-link context on Back', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 202 })))
    render(<SignupPage />)
    expect(screen.queryByLabelText(/confirm email/i)).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText(/^email$/i), { target: { value: 'first@example.test' } })
    const next = screen.getByRole('button', { name: /^continue$/i })
    await waitFor(() => expect(next).toBeEnabled())
    fireEvent.click(next)
    const message = await screen.findByText('Check your email and open the link within 15 minutes. Then choose your password.')
    const panel = screen.getByRole('region', { name: 'Email verification' })
    expect(panel).toContainElement(message)
    expect(panel).toContainElement(screen.getByRole('button', { name: /^back$/i }))
    expect(panel).toHaveClass('flex', 'flex-col', 'items-center', 'justify-center')
    expect(screen.queryByText('Account setup')).not.toBeInTheDocument()
    expect(screen.getAllByText('Finish')).toHaveLength(2)
    expect(screen.queryByLabelText(/^email$/i)).not.toBeInTheDocument()
    expect(localStorage.getItem('silentsuite-signup-email-proof')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
    expect(screen.getByLabelText(/^email$/i)).toBeInTheDocument()
    expect(localStorage.getItem('silentsuite-signup-email-proof')).toBeNull()
  })

  it('updates only the matching waiting tab without granting signup authority', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 202 })))
    render(<SignupPage />)
    fireEvent.change(screen.getByLabelText(/^email$/i), { target: { value: 'first@example.test' } })
    const next = screen.getByRole('button', { name: /^continue$/i })
    await waitFor(() => expect(next).toBeEnabled())
    fireEvent.click(next)
    await screen.findByText(/Check your email and open/)
    const [currentRequest] = Object.keys(JSON.parse(localStorage.getItem('silentsuite-signup-email-proof')!))
    const preparedBeforeMarker = authState.prepareSignupDraft.mock.calls.length
    const warnsOnLeave = () => {
      const event = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    }
    // The waiting panel can commit before the passive effect that registers the
    // leave warning has flushed; wait for that effect instead of racing it.
    await waitFor(() => expect(warnsOnLeave()).toBe(true))
    const publish = (id: string, expiresAt = Date.now() + 60_000) => act(() => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'silentsuite-signup-email-verified', storageArea: localStorage,
        newValue: JSON.stringify({ requestId: id, verifiedAt: Date.now(), expiresAt }),
      }))
    })
    publish(requestId)
    publish(currentRequest, Date.now() - 1)
    expect(screen.queryByText(/Email confirmed/)).not.toBeInTheDocument()
    expect(warnsOnLeave()).toBe(true)
    publish(currentRequest)
    expect(screen.getByText('Email confirmed. Continue in the other tab. This tab is safe to close.')).toBeVisible()
    expect(warnsOnLeave()).toBe(false)
    expect(screen.queryByLabelText(/^password$/i)).not.toBeInTheDocument()
    expect(authState.prepareSignupDraft).toHaveBeenCalledTimes(preparedBeforeMarker)
    expect(authState.createEtebaseAccount).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
    publish(currentRequest)
    expect(screen.getByLabelText(/^email$/i)).toBeVisible()
    expect(screen.queryByText(/Email confirmed/)).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText(/^email$/i), { target: { value: 'second@example.test' } })
    const again = screen.getByRole('button', { name: /^continue$/i })
    await waitFor(() => expect(again).toBeEnabled())
    fireEvent.click(again)
    await screen.findByText(/Check your email and open/)
    await waitFor(() => expect(warnsOnLeave()).toBe(true))
    publish(currentRequest)
    expect(screen.queryByText(/Email confirmed/)).not.toBeInTheDocument()
    const [replacement] = Object.keys(JSON.parse(localStorage.getItem('silentsuite-signup-email-proof')!))
    publish(replacement)
    expect(screen.getByText(/Email confirmed/)).toBeVisible()
  })

  it('requires the password acknowledgement before no-card creation, then does not ask twice', async () => {
    await reachPlanScreen()
    fireEvent.click(screen.getByRole('button', { name: /7-day free trial/i }))
    fireEvent.click(screen.getByRole('button', { name: /^continue$/i }))
    const complete = await screen.findByRole('button', { name: /continue to your workspace/i })
    expect(complete).toBeDisabled()
    fireEvent.click(complete)
    expect(authState.createEtebaseAccount).not.toHaveBeenCalled()
    expect(authState.provisionAnnualNoCard).not.toHaveBeenCalled()
    expect(screen.queryByText(/Free until|Start your free trial/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('checkbox', { name: /cannot recover my password/i }))
    fireEvent.click(complete)
    await waitFor(() => expect(authState.provisionAnnualNoCard).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(authState.completeSignup).toHaveBeenCalledTimes(1), { timeout: 4000 })
    expect(authState.createEtebaseAccount).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('checkbox', { name: /cannot recover my password/i })).not.toBeInTheDocument()
  })

  it('ignores a delayed email response after Back and retires the link at Billing', async () => {
    let deliver!: (response: Response) => void
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => String(input).endsWith('/retire')
      ? Promise.resolve(new Response('{"contractVersion":2}', { status: 202 }))
      : new Promise<Response>((resolve) => { deliver = resolve })))
    render(<SignupPage />)
    fireEvent.change(screen.getByLabelText(/^email$/i), { target: { value: 'late@example.test' } })
    const next = screen.getByRole('button', { name: /^continue$/i })
    await waitFor(() => expect(next).toBeEnabled())
    fireEvent.click(next)
    await screen.findByText('Sending verification email...')
    const context = JSON.parse(localStorage.getItem('silentsuite-signup-email-proof')!)
    const retiredRequest = Object.keys(context)[0]
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
    // Retirement waits for the in-flight request, so it cannot overtake the issue.
    const retireUrl = 'https://billing.test/auth/signup-email-verifications/v2/retire'
    expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input) === retireUrl)).toBe(false)
    await act(async () => deliver(new Response('{}', { status: 202 })))
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(retireUrl, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ contractVersion: 2, email: 'late@example.test', requestId: retiredRequest }),
    })))
    expect(screen.getByLabelText(/^email$/i)).toBeInTheDocument()
    expect(screen.queryByText(/Check your email and open/)).not.toBeInTheDocument()
    cleanup()
    // This browser no longer knows the signup, so the link asks for the address
    // and spends nothing on load; Billing has retired it.
    window.history.replaceState({}, '', `/signup?token=old-token&request_id=${retiredRequest}`)
    vi.stubGlobal('fetch', vi.fn())
    render(<SignupPage />)
    expect(await screen.findByRole('heading', { name: 'Confirm your email address' })).toBeInTheDocument()
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(['review', 'setup', 'payment'])('recovers a refreshed %s checkpoint without replay or secrets', async (phase) => {
    vi.stubGlobal('fetch', vi.fn())
    window.history.replaceState({ silentsuiteSignup: { version: 1, journey: 'test-journey', phase, step: 'plan', view: 'confirm' } }, '', '/signup')
    render(<SignupPage />)
    // A payment checkpoint continues the owned payment inline; without a
    // capability in this browser it can only point back to the original tab.
    expect(await screen.findByRole('heading', { name: phase === 'payment' ? /recovery details unavailable/i : 'Continue your signup safely' })).toBeInTheDocument()
    expect(fetch).not.toHaveBeenCalled()
    expect(authState.createEtebaseAccount).not.toHaveBeenCalled()
    expect(authState.provisionAnnualNoCard).not.toHaveBeenCalled()
    expect(authState.startAnnualSignupPayment).not.toHaveBeenCalled()
    expect(screen.queryByLabelText(/^password$/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /recover existing payment/i })).not.toBeInTheDocument()
    if (phase === 'review') {
      fireEvent.click(screen.getByRole('button', { name: 'Verify email again' }))
      expect(screen.getByLabelText(/^email$/i)).toBeInTheDocument()
      expect(fetch).not.toHaveBeenCalled()
    } else {
      expect(screen.queryByRole('button', { name: 'Verify email again' })).not.toBeInTheDocument()
    }
  })

  it('keeps setup recovery after Back to a pre-mutation history entry and refresh', async () => {
    vi.stubGlobal('fetch', vi.fn())
    window.history.replaceState({ silentsuiteSignup: { version: 1, journey: 'test-journey', phase: 'review', step: 'plan', view: 'cards' } }, '', '/signup')
    sessionStorage.setItem('silentsuiteSignup:test-journey', 'setup')
    render(<SignupPage />)
    await screen.findByRole('heading', { name: 'Continue your signup safely' })
    expect(screen.queryByRole('button', { name: 'Verify email again' })).not.toBeInTheDocument()
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(['app', 'browser'] as const)('releases Etebase-only failure using %s Back, requiring fresh consent and rejecting stale Forward', async (back) => {
    const confirm = await openConfirmation()
    const prior = vi.mocked(fetch).getMockImplementation()!
    authState.createEtebaseAccount.mockRejectedValueOnce(new Error('Encrypted account connection failed'))
    fireEvent.click(confirm)
    expect(await screen.findByRole('alert')).toHaveTextContent('Encrypted account connection failed')
    expect(authState.provisionAnnualNoCard).not.toHaveBeenCalled()
    const oldCheckpoint = window.history.state
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/cancel')) return new Response(JSON.stringify({ contractVersion: 2, requestId,
        checkoutIntentJti: 'a2c4f872-01b7-4176-8325-522486b20cae', state: 'released' }))
      return prior(input, init)
    }))
    if (back === 'app') fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
    else await pressBrowserHistory('back', { step: 'plan', view: 'confirm' })
    await screen.findByRole('heading', { name: /choose your free trial/i })
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/cancel'))).toHaveLength(1)
    act(() => window.dispatchEvent(new PopStateEvent('popstate', { state: oldCheckpoint })))
    expect(screen.queryByRole('button', { name: /continue to your workspace/i })).not.toBeInTheDocument()
    expect(authState.provisionAnnualNoCard).not.toHaveBeenCalled()
    await chooseFreeTrial()
    expect(authState.createEtebaseAccount).toHaveBeenCalledTimes(1)
    expect(authState.prepareSignupDraft).toHaveBeenCalledTimes(1)
  })

  it('keeps the exact selection when Back cancellation is not confirmed', async () => {
    await openConfirmation()
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Cancellation is not confirmed')
    expect(screen.queryByRole('button', { name: /30-day free trial/i })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Continue current selection' }))
    // Returning to the same reservation asks for the acknowledgement afresh; nothing was created.
    expect(await acknowledgePasswordKey()).toBeEnabled()
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/activate'))).toHaveLength(1)
    expect(authState.createEtebaseAccount).not.toHaveBeenCalled()
  })

  it('locks original credentials after encrypted creation, Billing failure and release while allowing fresh plans', async () => {
    const confirm = await openConfirmation()
    authState.provisionAnnualNoCard.mockRejectedValueOnce(new Error('Billing proof unavailable'))
    fireEvent.click(confirm)
    expect(await screen.findByRole('alert')).toHaveTextContent('Billing proof unavailable')
    const prior = vi.mocked(fetch).getMockImplementation()!
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/cancel')) return new Response(JSON.stringify({ contractVersion: 2, requestId,
        checkoutIntentJti: 'a2c4f872-01b7-4176-8325-522486b20cae', state: 'released' }))
      return prior(input, init)
    }))
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
    await screen.findByRole('heading', { name: /choose your free trial/i })
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
    expect(screen.queryByLabelText(/^password$/i)).not.toBeInTheDocument()
    expect(screen.getByText(/original password remains unchanged/i)).toBeVisible()
    fireEvent.click(await chooseFreeTrial())
    await waitFor(() => expect(authState.createEtebaseAccount).toHaveBeenCalledTimes(2))
    expect(authState.createEtebaseAccount.mock.calls.every((call) => call[1] === 'ValidPass1')).toBe(true)
  })

  it.each(['acknowledged', 'inflight'] as const)('retires a %s resend on Back and ignores old responses and links', async (mode) => {
    localStorage.setItem('silentsuite-signup-email-proof', JSON.stringify({
      [requestId]: { email: 'retry@example.test', requestId, wantsProductUpdates: false, rememberDevice: false, returnTo: null, expiresAt: Date.now() + 60_000 },
    }))
    let deliver!: (response: Response) => void
    let replacement = ''
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/consume')) return new Response('{}', { status: 400 })
      if (String(input).endsWith('/retire')) return new Response('{"contractVersion":2}', { status: 202 })
      replacement = JSON.parse(String(init?.body)).requestId
      if (mode === 'inflight') return new Promise<Response>((resolve) => { deliver = resolve })
      return new Response('{}', { status: 202 })
    }))
    window.history.replaceState({}, '', `/signup?token=old&request_id=${requestId}`)
    render(<SignupPage />)
    fireEvent.click(await screen.findByRole('button', { name: /^Send a new link to/ }))
    if (mode === 'acknowledged') await screen.findByText(/Check your email and open/)
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
    if (mode === 'inflight') await act(async () => deliver(new Response('{}', { status: 202 })))
    expect(screen.getByLabelText(/^email$/i)).toBeVisible()
    expect(localStorage.getItem('silentsuite-signup-email-proof') ?? '').not.toContain(replacement)
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input).endsWith('/retire'))).toBe(true))
    cleanup()
    window.history.replaceState({}, '', `/signup?token=abandoned&request_id=${replacement}`)
    vi.stubGlobal('fetch', vi.fn())
    render(<SignupPage />)
    expect(await screen.findByRole('heading', { name: 'Confirm your email address' })).toBeInTheDocument()
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(['timeout', 'expired', 'invalid'] as const)('checks the existing cryptocurrency invoice after %s and continues on late settlement', async reason => {
    await reachPlanScreen()
    authState.startAnnualSignupPayment.mockResolvedValue({ cryptoCheckoutUrl: 'https://btcpay.silentsuite.io/i/retained', cryptoInvoiceId: 'retained', cryptoInvoiceLookupToken: 'lookup' })
    const prior = vi.mocked(fetch).getMockImplementation()!
    let settled = false
    let reads = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/payment-methods')) return new Response(JSON.stringify({ paymentMethods: [{ id: 'BTC', address: 'test-address', qrValue: 'bitcoin:test-address' }] }))
      if (String(input).endsWith('/invoice/retained')) { reads++; expect(new Headers(init?.headers).get('X-Invoice-Lookup-Token')).toBe('lookup'); return new Response(JSON.stringify({ status: settled ? 'settled' : reason === 'timeout' ? 'processing' : reason })) }
      return prior(input, init)
    }))
    let poll: (() => void) | undefined
    const realTimeout = window.setTimeout.bind(window)
    const scheduling = vi.spyOn(window, 'setTimeout').mockImplementation((callback, delay, ...args) => {
      if (delay === 10_000 || delay === 15_000) { poll = callback as () => void; return 98765 }
      return realTimeout(callback, delay, ...args)
    })
    await choosePaymentMethod('btcpay')
    await waitFor(() => expect(reads).toBe(1))
    try {
      if (reason === 'timeout') for (let attempt = 0; attempt < 180; attempt++) await act(async () => { const next = poll; poll = undefined; next?.() })
      const stopped = reads
      expect(poll).toBeUndefined()
      expect(reads).toBe(stopped)
      settled = true
      fireEvent.click(screen.getByRole('button', { name: 'Check payment status' }))
      await act(async () => {})
      expect(reads).toBe(stopped + 1)
      expect(screen.getByText(/Payment confirmed for your/)).toBeVisible()
      expect(authState.startAnnualSignupPayment).toHaveBeenCalledTimes(1)
    } finally { scheduling.mockRestore() }
  })

  it.each(['card', 'pending', 'error', 'expired'] as const)('shows retained payment Back recovery on the actual %s panel', async (state) => {
    await reachPlanScreen()
    authState.startAnnualSignupPayment.mockResolvedValue(state === 'card' ? { clientSecret: 'seti_retained_secret' } : {
      cryptoCheckoutUrl: 'https://btcpay.silentsuite.io/i/retained', cryptoInvoiceId: 'retained', cryptoInvoiceLookupToken: 'lookup',
    })
    const prior = vi.mocked(fetch).getMockImplementation()!
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/payment-methods')) return new Response(JSON.stringify({ paymentMethods: state === 'error' ? [] : [{ id: 'BTC', address: 'test-address', qrValue: 'bitcoin:test-address' }] }))
      if (String(input).endsWith('/invoice/retained')) return new Response(JSON.stringify({ status: state === 'expired' ? 'expired' : 'new' }))
      return prior(input, init)
    }))
    await choosePaymentMethod(state === 'card' ? 'stripe' : 'btcpay')
    // Dynamic Stripe loading can replace its Suspense subtree. Wait for the
    // actual form before acquiring its live Back control, not a detached node.
    if (state === 'card') await screen.findByTestId('card-submit')
    if (state === 'expired') await screen.findByText(/This cryptocurrency invoice expired/)
    if (state === 'error') await screen.findByText('Could not load cryptocurrency payment details.')
    // Exactly one Back, one quiet support link, and no recovery section on the payable panel.
    const backs = await screen.findAllByRole('button', { name: /^back$/i })
    expect(backs).toHaveLength(1)
    expect(screen.getByRole('link', { name: 'Problems with payment?' })).toHaveAttribute('href', 'mailto:support@silentsuite.io')
    expect(screen.queryByText(/Recover pending payment|Resume pending payment|Recover existing payment|Check this payment|Keep this payment|Cancel .* payment and choose/i)).not.toBeInTheDocument()
    await waitFor(() => expect(backs[0]).toBeEnabled())
    fireEvent.click(backs[0])
    const dialog = await screen.findByRole('dialog', { name: state === 'card' ? 'Leave card checkout?' : 'Cancel this cryptocurrency payment?' })
    expect(dialog).toBeVisible()
    expect(screen.getByRole('button', { name: 'Stay' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Cancel and go back' })).toBeEnabled()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(screen.queryByText(/Go back and start a new cryptocurrency invoice/)).not.toBeInTheDocument()
    expect(authState.startAnnualSignupPayment).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('heading', { name: /choose your free trial/i })).not.toBeInTheDocument()
    // Dismissing resumes the same payable panel.
    fireEvent.click(screen.getByRole('button', { name: 'Stay' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    if (state === 'card') expect(screen.getByTestId('card-submit')).toBeVisible()
    expect(authState.startAnnualSignupPayment).toHaveBeenCalledTimes(1)
  })

  it.each(['btcpay', 'stripe'] as const)('Back confirmation releases the %s payment only on an exact receipt and returns to the method choices', async (provider) => {
    await reachPlanScreen()
    ownPayment(provider)
    authState.startAnnualSignupPayment.mockResolvedValue(provider === 'stripe' ? { clientSecret: 'seti_release_secret' } : {
      cryptoCheckoutUrl: 'https://btcpay.silentsuite.io/i/release', cryptoInvoiceId: 'release', cryptoInvoiceLookupToken: 'lookup',
    })
    const cancelBodies: Record<string, unknown>[] = []
    const prior = vi.mocked(fetch).getMockImplementation()!
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/payment-methods')) return new Response(JSON.stringify({ paymentMethods: [{ id: 'BTC', address: 'test-address', qrValue: 'bitcoin:test-address' }] }))
      if (String(input).endsWith('/invoice/release')) return new Response(JSON.stringify({ status: 'new' }))
      if (String(input).endsWith('/cancel')) {
        cancelBodies.push(JSON.parse(String(init?.body)))
        return new Response(JSON.stringify({ contractVersion: 2, state: 'released', flow: { provider, status: 'reconciliation_required' }, release: { requestKey: requestId, provider, providerObjectId: 'exact' } }))
      }
      return prior(input, init)
    }))
    await choosePaymentMethod(provider)
    if (provider === 'stripe') await screen.findByTestId('card-submit')
    else await screen.findByText('Copy payment details')
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel and go back' }))
    expect(await screen.findByRole('heading', { name: 'Choose how to pay' })).toBeVisible()
    expect(cancelBodies).toEqual([{ contractVersion: 2, email: 'expiry@example.test', requestKey: requestId, recoverySecret: 'r'.repeat(43), switchingProfile: 'v1', ...(provider === 'btcpay' ? { confirmNoBitcoinSent: true } : {}) }])
    // Both methods are offered again; nothing was started for the other provider.
    expect(screen.getByRole('button', { name: /^pay by card for/i })).toBeEnabled()
    expect(screen.getByRole('button', { name: /^pay .* with bitcoin, lightning and monero for/i })).toBeEnabled()
    expect(screen.queryByTestId('card-submit')).not.toBeInTheDocument()
    expect(screen.queryByText('Copy payment details')).not.toBeInTheDocument()
    expect(authState.startAnnualSignupPayment).toHaveBeenCalledTimes(1)
  })

  // C1 W1 (requested): "Back without cancelling" is removed. An unconfirmed
  // cancellation offers only Retry or Stay with the same owned payment.
  it('unconfirmed Bitcoin cancellation offers only Retry or Stay with the same payment, never a way back without cancelling', async () => {
    await reachPlanScreen()
    ownPayment('btcpay')
    authState.startAnnualSignupPayment.mockResolvedValue({ cryptoCheckoutUrl: 'https://btcpay.silentsuite.io/i/retained', cryptoInvoiceId: 'retained', cryptoInvoiceLookupToken: 'lookup' })
    let cancels = 0
    const prior = vi.mocked(fetch).getMockImplementation()!
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/payment-methods')) return new Response(JSON.stringify({ paymentMethods: [{ id: 'BTC', address: 'test-address', qrValue: 'bitcoin:test-address' }] }))
      if (String(input).endsWith('/invoice/retained')) return new Response(JSON.stringify({ status: 'new' }))
      if (String(input).endsWith('/cancel')) { cancels++; return new Response(JSON.stringify({ contractVersion: 2, state: 'open', flow: { provider: 'btcpay', status: 'provider_pending' } })) }
      return prior(input, init)
    }))
    await choosePaymentMethod('btcpay')
    await screen.findByText('Copy payment details')
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
    await screen.findByRole('dialog', { name: 'Cancel this cryptocurrency payment?' })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel and go back' }))
    await waitFor(() => expect(dialogAlert()).toBe(UNCONFIRMED))
    expect(cancels).toBe(1)
    expect(screen.queryByRole('button', { name: /without cancelling/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/without cancelling/i)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry cancellation' }))
    await waitFor(() => expect(cancels).toBe(2))
    expect(dialogAlert()).toBe(UNCONFIRMED)
    expect(screen.queryByText(/without cancelling/i)).not.toBeInTheDocument()
    expect(storeState.pendingSignup).toMatchObject({ paymentSessionToken: 'r'.repeat(43), paymentSessionRequestKey: requestId })
    // Stay resumes the same invoice; the method choices are not reachable while it is owned.
    fireEvent.click(screen.getByRole('button', { name: 'Stay' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByText('Copy payment details')).toBeVisible()
    expect(screen.queryByRole('heading', { name: 'Choose how to pay' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^pay by card for/i })).not.toBeInTheDocument()
    expect(screen.queryByTestId('card-submit')).not.toBeInTheDocument()
    expect(authState.startAnnualSignupPayment).toHaveBeenCalledTimes(1)
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/activate'))).toHaveLength(1)
  })

  // C1 W2, plan-step mount site: the deadline lives in SignupPage, so Stay →
  // Back → reopen during the cooldown sends nothing; expiry re-enables Retry
  // without a request; an exact release clears the deadline.
  it.each([['fine Problem', FINE_429], ['coarse plugin Error', COARSE_429]] as const)('a %s 429 cooldown survives Stay and reopen on the plan step, expires without a request and clears on release', async (_label, body) => {
    await reachPlanScreen()
    ownPayment('btcpay')
    authState.startAnnualSignupPayment.mockResolvedValue({ cryptoCheckoutUrl: 'https://btcpay.silentsuite.io/i/retained', cryptoInvoiceId: 'retained', cryptoInvoiceLookupToken: 'lookup' })
    let cancels = 0
    let cancelReply: () => Response = () => new Response(JSON.stringify(body), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '120' } })
    const prior = vi.mocked(fetch).getMockImplementation()!
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/payment-methods')) return new Response(JSON.stringify({ paymentMethods: [{ id: 'BTC', address: 'test-address', qrValue: 'bitcoin:test-address' }] }))
      if (String(input).endsWith('/invoice/retained')) return new Response(JSON.stringify({ status: 'new' }))
      if (String(input).endsWith('/cancel')) { cancels++; return cancelReply() }
      return prior(input, init)
    }))
    await choosePaymentMethod('btcpay')
    await screen.findByText('Copy payment details')
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
    await screen.findByRole('dialog', { name: 'Cancel this cryptocurrency payment?' })
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Cancel and go back' }))
      await waitFor(() => expect(dialogAlert()).toBe(COOLDOWN_2))
      expect(cancels).toBe(1)
      expect(cancelControl()).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Stay' })).toBeEnabled()
      expect(document.body).not.toHaveTextContent(/Rate limit exceeded|Too Many Requests|secret-session/)
      expect(storeState.pendingSignup).toMatchObject({ paymentSessionToken: 'r'.repeat(43), paymentSessionRequestKey: requestId })
      // B3: Stay → Back → reopen keeps the same capability's deadline.
      fireEvent.click(screen.getByRole('button', { name: 'Stay' }))
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(screen.getByText('Copy payment details')).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
      await screen.findByRole('dialog', { name: 'Cancel this cryptocurrency payment?' })
      await waitFor(() => expect(dialogAlert()).toBe(COOLDOWN_2))
      expect(cancelControl()).toBeDisabled()
      fireEvent.click(cancelControl())
      expect(cancels).toBe(1)
      // B4: expiry with the modal open re-enables the control and sends nothing.
      await act(async () => { await vi.advanceTimersByTimeAsync(121_000) })
      await waitFor(() => expect(cancelControl()).toBeEnabled())
      expect(dialogAlert()).not.toBe(COOLDOWN_2)
      expect(cancels).toBe(1)
      // B7: an exact release clears the deadline with the existing release handling.
      cancelReply = () => new Response(JSON.stringify({ contractVersion: 2, state: 'released', flow: { provider: 'btcpay', status: 'reconciliation_required' }, release: { requestKey: requestId, provider: 'btcpay', providerObjectId: 'exact' } }))
      fireEvent.click(cancelControl())
      expect(await screen.findByRole('heading', { name: 'Choose how to pay' })).toBeVisible()
      expect(cancels).toBe(2)
      expect(authState.startAnnualSignupPayment).toHaveBeenCalledTimes(1)
      // A release returns to the method choices (not the trial step), so the
      // same method is chosen directly there, as in the exact-release test above.
      ownPayment('btcpay')
      fireEvent.click(screen.getByRole('button', { name: /^pay .* with bitcoin, lightning and monero for/i }))
      await screen.findByText('Copy payment details')
      expect(authState.startAnnualSignupPayment).toHaveBeenCalledTimes(2)
      fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
      await screen.findByRole('dialog', { name: 'Cancel this cryptocurrency payment?' })
      expect(screen.getByRole('button', { name: 'Cancel and go back' })).toBeEnabled()
      expect(dialogAlert()).toBeNull()
      expect(cancels).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  // C1 review CR-2, plan-step parent: a refusal belongs to the capability that
  // sent it. A late 429 for an earlier capability must not replace the current
  // capability's own live deadline (single-flight locks the dialog while a
  // request is open, so the late reply arrives with the same dialog open).
  it('keeps the current capability deadline when a late 429 for another capability arrives on the plan step', async () => {
    const otherKey = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
    await reachPlanScreen()
    ownPayment('btcpay')
    authState.startAnnualSignupPayment.mockResolvedValue({ cryptoCheckoutUrl: 'https://btcpay.silentsuite.io/i/retained', cryptoInvoiceId: 'retained', cryptoInvoiceLookupToken: 'lookup' })
    const cancelKeys: string[] = []
    let releaseOther!: (response: Response) => void
    const otherReply = new Promise<Response>(resolve => { releaseOther = resolve })
    const prior = vi.mocked(fetch).getMockImplementation()!
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/payment-methods')) return new Response(JSON.stringify({ paymentMethods: [{ id: 'BTC', address: 'test-address', qrValue: 'bitcoin:test-address' }] }))
      if (String(input).endsWith('/invoice/retained')) return new Response(JSON.stringify({ status: 'new' }))
      if (String(input).endsWith('/cancel')) {
        const { requestKey } = JSON.parse(String(init?.body)) as { requestKey: string }
        cancelKeys.push(requestKey)
        return requestKey === otherKey ? otherReply : tooManyCancels(FINE_429, '120')
      }
      return prior(input, init)
    }))
    await choosePaymentMethod('btcpay')
    await screen.findByText('Copy payment details')
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
    await screen.findByRole('dialog', { name: 'Cancel this cryptocurrency payment?' })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel and go back' }))
    await waitFor(() => expect(dialogAlert()).toBe(COOLDOWN_2))
    // The browser's capability changes; the other capability is not blocked by this deadline.
    fireEvent.click(screen.getByRole('button', { name: 'Stay' }))
    storeState.pendingSignup = { ...storeState.pendingSignup, paymentSessionRequestKey: otherKey, paymentSessionToken: 's'.repeat(43) }
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
    await screen.findByRole('dialog', { name: 'Cancel this cryptocurrency payment?' })
    expect(screen.getByRole('button', { name: 'Cancel and go back' })).toBeEnabled()
    expect(dialogAlert()).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel and go back' }))
    await waitFor(() => expect(cancelKeys).toEqual([requestId, otherKey]))
    // While that request is unresolved, the capability returns to the first one,
    // whose deadline is still live; the other capability's refusal arrives late.
    storeState.pendingSignup = { ...storeState.pendingSignup, paymentSessionRequestKey: requestId, paymentSessionToken: 'r'.repeat(43) }
    await act(async () => { releaseOther(tooManyCancels(COARSE_429, '600')) })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Stay' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Stay' }))
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
    await screen.findByRole('dialog', { name: 'Cancel this cryptocurrency payment?' })
    await waitFor(() => expect(dialogAlert()).toBe(COOLDOWN_2))
    expect(cancelControl()).toBeDisabled()
    fireEvent.click(cancelControl())
    expect(cancelKeys).toHaveLength(2)
    expect(document.body).not.toHaveTextContent(/Wait 10 minutes/)
  })

  // C1 W3 (requested): the product-updates opt-in is removed; a new draft
  // records an explicit false. Stored historical `true` contexts are covered by
  // the existing redirect/new-tab tests below, which must stay unchanged.
  it('offers no product-updates opt-in and records an explicit false for a new signup', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 202 })))
    render(<SignupPage />)
    // Positive control: the same form's remaining device preference is rendered.
    expect(screen.getByRole('checkbox', { name: /keep me signed in on this device/i })).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: /product updates/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/product updates and feature announcements/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/Unsubscribe anytime/i)).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText(/^email$/i), { target: { value: 'first@example.test' } })
    const next = screen.getByRole('button', { name: /^continue$/i })
    await waitFor(() => expect(next).toBeEnabled())
    fireEvent.click(next)
    await screen.findByText(/Check your email and open/)
    const contexts = Object.values(JSON.parse(localStorage.getItem('silentsuite-signup-email-proof')!)) as Array<Record<string, unknown>>
    expect(contexts).toHaveLength(1)
    expect(contexts[0]!.wantsProductUpdates).toBe(false)
  })

  it('states each method\'s terms on the choice screen, opens the invoice directly and keeps terms beside it', async () => {
    await reachPlanScreen()
    fireEvent.click(screen.getByRole('button', { name: /30-day free trial/i }))
    fireEvent.click(screen.getByRole('button', { name: /^continue$/i }))
    const bitcoin = await screen.findByRole('button', { name: /^pay .* with bitcoin, lightning and monero for/i })
    expect(bitcoin).toHaveTextContent('Bitcoin, Lightning and Monero')
    expect(bitcoin).toHaveTextContent('Pay now, no free trial. You get a 30-day, no-questions-asked money-back guarantee.')
    expect(bitcoin).toHaveAccessibleName(/paid now with no free trial and a 30-day money-back guarantee/)
    expect(bitcoin).toHaveTextContent('€36.00 for one year, paid now. No automatic renewal.')
    const card = screen.getByRole('button', { name: /^pay by card for/i })
    expect(card).toHaveTextContent('Pay by Card (Powered by Stripe)')
    expect(card).toHaveTextContent('Card gets billed after the 30-day trial. You can cancel anytime.')
    // The yearly price and renewal are visible before the card is entered, not only in the accessible name.
    expect(card).toHaveTextContent('€36.00 per year after the trial, renews yearly until you cancel.')
    expect(card).toHaveAccessibleName(/€36\.00\/year, billed after the 30-day trial, renews yearly until you cancel/)
    // The repeated plan/price bar is gone; each method states its own terms once.
    expect(screen.queryByText('€36.00/year')).not.toBeInTheDocument()
    expect(screen.queryByText(/Choose a payment method to review|Annual only|Card with Stripe|Bitcoin with BTCPay|billed annually/i)).not.toBeInTheDocument()
    expect(screen.queryByText('Copy payment details')).not.toBeInTheDocument()
    expect(authState.startAnnualSignupPayment).not.toHaveBeenCalled()
    authState.startAnnualSignupPayment.mockResolvedValue({ cryptoCheckoutUrl: 'https://btcpay.silentsuite.io/i/terms', cryptoInvoiceId: 'terms', cryptoInvoiceLookupToken: 'lookup' })
    const prior = vi.mocked(fetch).getMockImplementation()!
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/payment-methods')) return new Response(JSON.stringify({ paymentMethods: [{ id: 'XMR-CHAIN', label: 'Monero', address: 'monero-fixture', amountDue: '0.250000000001', cryptoCode: 'XMR', qrValue: 'monero:monero-fixture?tx_amount=0.250000000001' }, { id: 'BTC-LN', label: 'Bitcoin Lightning', address: 'lnbc-test' }, { id: 'BTC-CHAIN', label: 'Bitcoin on-chain', address: 'test-address' }] }))
      if (String(input).endsWith('/invoice/terms')) return new Response(JSON.stringify({ status: 'new' }))
      return prior(input, init)
    }))
    fireEvent.click(bitcoin)
    await screen.findByText('Copy payment details')
    expect(screen.queryByText(/Review your cryptocurrency payment|Continue to cryptocurrency payment|Refund window|Access through/)).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /pay €36\.00 with bitcoin/i })).toBeVisible()
    expect(screen.getByText(/Scan the QR code/)).toHaveTextContent('Scan the QR code or copy the payment details for your Early Adopter Plan. 30-day full refund, no questions asked.')
    // The heading states the amount once; the old amount/no-renewal/refund paragraphs and the settlement sentence are not repeated here.
    expect(screen.queryByText(/€36.00 now for one year|No automatic renewal|settlement confirms|refund window/)).not.toBeInTheDocument()
    expect(screen.getAllByText(/30-day full refund, no questions asked/)).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Bitcoin Lightning' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Bitcoin on-chain' })).toBeEnabled()
    const monero = screen.getByRole('button', { name: 'Monero' })
    expect(monero).toBeEnabled()
    fireEvent.click(monero)
    expect(monero).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText('0.250000000001 XMR')).toBeVisible()
    expect(screen.getByText('monero-fixture')).toBeVisible()
    expect(screen.queryByText('Monero (soon)')).not.toBeInTheDocument()
    expect(authState.startAnnualSignupPayment).toHaveBeenCalledTimes(1)
    expect(authState.startAnnualSignupPayment).toHaveBeenCalledWith(signedCheckoutIntent, 'btcpay', 'http://localhost:3000/signup/pending-payment', 'annual')
  })

  it('opens an explicit Bitcoin switching decision on browser Back and keeps cancellation errors visible', async () => {
    await reachPlanScreen()
    authState.startAnnualSignupPayment.mockResolvedValue({ clientSecret: null, cryptoCheckoutUrl: 'https://btcpay.silentsuite.io/i/invoice', cryptoInvoiceId: 'invoice', cryptoInvoiceLookupToken: 'r'.repeat(43), paymentSessionToken: 'r'.repeat(43) })
    const prior = vi.mocked(fetch).getMockImplementation()!
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/payment-methods')) return new Response(JSON.stringify({ paymentMethods: [{ id: 'BTC-CHAIN', label: 'Bitcoin on-chain', address: 'test-address' }] }))
      if (String(input).endsWith('/invoice/invoice')) return new Response(JSON.stringify({ status: 'new' }))
      return prior(input, init)
    }))
    await choosePaymentMethod('btcpay')
    await screen.findByText('Copy payment details')
    expect(screen.queryByText(/copied Bitcoin address cannot be revoked/)).not.toBeInTheDocument()
    window.dispatchEvent(new Event('pagehide'))
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/cancel'))).toHaveLength(0)
    await pressBrowserHistory('back', { step: 'plan', view: 'crypto' })
    const dialog = await screen.findByRole('dialog', { name: 'Cancel this cryptocurrency payment?' })
    expect(dialog).toHaveTextContent('Only continue if you haven’t sent cryptocurrency for this payment. This checkout will be cancelled. Do not send Bitcoin, Lightning or Monero to its old payment details.')
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    // This store never owns the capability, so cancellation cannot be confirmed and nothing is released.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel and go back' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Cancellation is not confirmed yet')
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/cancel'))).toHaveLength(0)
    expect(screen.queryByRole('heading', { name: 'Choose how to pay' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Stay' }))
    expect(await screen.findByText('Copy payment details')).toBeVisible()
    expect(authState.startAnnualSignupPayment).toHaveBeenCalledTimes(1)
  })

  it('retains a usable same-attempt retry after failed Bitcoin start and browser Back/Forward', async () => {
    await reachPlanScreen()
    authState.startAnnualSignupPayment.mockRejectedValue(new BillingResponseError('Payment provider confirmation is pending. Retry with the same recovery secret.', 503, 'https://api.silentsuite.io/errors/provider-unavailable'))
    await choosePaymentMethod('btcpay')
    await screen.findByText(/Payment creation is not yet confirmed/)
    expect(screen.queryByText(/webhook|secret/i)).not.toBeInTheDocument()
    expect(screen.queryByText('Copy payment details')).not.toBeInTheDocument()
    expect(screen.getByText(/€36.00 now for one year/)).toBeVisible()
    await pressBrowserHistory('back', { step: 'plan', view: 'confirm' })
    expect(screen.queryByLabelText(/^email$/i)).not.toBeInTheDocument()
    await pressBrowserHistory('forward', { step: 'plan', view: 'confirm' })
    const retry = await screen.findByRole('button', { name: /^retry cryptocurrency payment$/i })
    fireEvent.click(retry)
    await waitFor(() => expect(authState.startAnnualSignupPayment).toHaveBeenCalledTimes(2))
    expect(authState.startAnnualSignupPayment.mock.calls[0]).toEqual(authState.startAnnualSignupPayment.mock.calls[1])
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/activate'))).toHaveLength(1)
  })

  describe('one account step before every payment (hosted signup pass)', () => {
    const phase = () => window.history.state?.silentsuiteSignup?.phase
    const unconfirmed = () => new BillingResponseError('Payment provider confirmation is pending. Retry with the same recovery secret.', 503, 'https://api.silentsuite.io/errors/provider-unavailable')

    it.each(['stripe', 'btcpay'] as const)('creates the account with the intent before the first %s start, and a retry after dispatch keeps the payment phase', async (provider) => {
      const order: string[] = []
      authState.createEtebaseAccount.mockImplementation(async () => { order.push(`account:${phase()}`) })
      authState.startAnnualSignupPayment.mockImplementation(async () => { order.push(`payment:${phase()}`); throw unconfirmed() })
      await reachPlanScreen()
      await choosePaymentMethod(provider)
      await screen.findByText(/Payment creation is not yet confirmed/)
      expect(authState.createEtebaseAccount).toHaveBeenCalledWith('expiry@example.test', 'ValidPass1', undefined, undefined, { kind: 'intent', checkoutIntentToken: signedCheckoutIntent })
      fireEvent.click(await screen.findByRole('button', { name: provider === 'stripe' ? /^retry card (setup|payment)$/i : /^retry cryptocurrency payment$/i }))
      await waitFor(() => expect(authState.startAnnualSignupPayment).toHaveBeenCalledTimes(2))
      // The confirm/retry path goes through the same account step (the store logs in), and never re-marks setup.
      expect(order).toEqual(['account:setup', 'payment:payment', 'account:payment', 'payment:payment'])
      expect(phase()).toBe('payment')
      authState.createEtebaseAccount.mockReset()
    })

    it('a failed account step starts no payment; refresh shows setup recovery, not "Verify your email again"', async () => {
      authState.createEtebaseAccount.mockRejectedValueOnce(new Error('Unable to reach the server. Please check your connection and try again.'))
      await reachPlanScreen()
      await choosePaymentMethod('btcpay')
      expect(await screen.findByRole('alert')).toHaveTextContent('Unable to reach the server')
      expect(authState.startAnnualSignupPayment).not.toHaveBeenCalled()
      expect(phase()).toBe('setup')
      cleanup()
      window.history.replaceState(window.history.state, '', '/signup')
      render(<SignupPage />)
      expect(await screen.findByText(/Setup may already have started/)).toBeVisible()
      expect(screen.queryByRole('button', { name: 'Verify email again' })).not.toBeInTheDocument()
      expect(authState.startAnnualSignupPayment).not.toHaveBeenCalled()
    })

    it('after a lost account response, release and Back never reopen the password chooser', async () => {
      authState.createEtebaseAccount.mockRejectedValueOnce(new Error('Encrypted account connection failed'))
      await reachPlanScreen()
      await choosePaymentMethod('stripe')
      expect(await screen.findByRole('alert')).toHaveTextContent('Encrypted account connection failed')
      expect(authState.startAnnualSignupPayment).not.toHaveBeenCalled()
      const prior = vi.mocked(fetch).getMockImplementation()!
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith('/cancel')) return new Response(JSON.stringify({ contractVersion: 2, requestId,
          checkoutIntentJti: 'a2c4f872-01b7-4176-8325-522486b20cae', state: 'released' }))
        return prior(input, init)
      }))
      // The unattempted claim is released; then Back from the plans keeps the original password.
      fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
      await screen.findByRole('heading', { name: /choose your free trial/i })
      fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
      expect(await screen.findByRole('alert')).toHaveTextContent('Your original password remains unchanged')
      expect(screen.queryByRole('heading', { name: 'Choose your password' })).not.toBeInTheDocument()
      expect(authState.startAnnualSignupPayment).not.toHaveBeenCalled()
    })

    const refusal = () => Object.assign(new Error('refused'), { name: 'HostedSignupRefusedError' })

    it('a hosted signup refusal shows the re-verify screen, starts no payment and keeps no password', async () => {
      authState.createEtebaseAccount.mockRejectedValueOnce(refusal())
      await reachPlanScreen()
      await choosePaymentMethod('btcpay')
      expect(await screen.findByRole('heading', { name: 'Verify your email again' })).toBeVisible()
      expect(screen.getByText(/so no account was created and no payment was started/)).toBeVisible()
      expect(authState.startAnnualSignupPayment).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'Verify email again' }))
      expect(await screen.findByLabelText(/^email$/i)).toHaveValue('expiry@example.test')
      // Only this refused attempt ran, so nothing needs recovery.
      expect(phase()).not.toBe('setup')
      // A custom server chosen now starts from empty password fields.
      fireEvent.change(screen.getByPlaceholderText('https://sync.example.com'), { target: { value: 'https://sync.example.test' } })
      expect(await screen.findByLabelText(/^password$/i)).toHaveValue('')
      expect(screen.getByLabelText(/^confirm password$/i)).toHaveValue('')
    })

    it('a refusal after a lost account response offers only setup recovery (sign in or support), never a new email link', async () => {
      authState.createEtebaseAccount
        .mockRejectedValueOnce(new Error('Unable to reach the server. Please check your connection and try again.'))
        .mockRejectedValueOnce(refusal())
      await reachPlanScreen()
      await choosePaymentMethod('btcpay')
      expect(await screen.findByRole('alert')).toHaveTextContent('Unable to reach the server')
      fireEvent.click(await screen.findByRole('button', { name: /^retry cryptocurrency payment$/i }))
      // The account may exist: the screen offers signing in or support and nothing that re-verifies or picks a password.
      expect(await screen.findByRole('heading', { name: 'Continue your signup safely' })).toBeVisible()
      expect(screen.getByText(/Setup may already have started/)).toBeVisible()
      expect(screen.getByText('Sign in to your account')).toBeVisible()
      expect(screen.getByRole('link', { name: 'Contact support' })).toHaveAttribute('href', 'mailto:support@silentsuite.io')
      expect(screen.queryByRole('button')).not.toBeInTheDocument()
      expect(screen.queryByText(/no account was created/)).not.toBeInTheDocument()
      expect(screen.queryByLabelText(/password/i)).not.toBeInTheDocument()
      // The setup marker stays, so a refresh lands on the same recovery.
      expect(phase()).toBe('setup')
      expect(authState.createEtebaseAccount).toHaveBeenCalledTimes(2)
      expect(authState.startAnnualSignupPayment).not.toHaveBeenCalled()
    })

    it('the no-card path refused by the server shows the same re-verify screen', async () => {
      const confirm = await openConfirmation()
      authState.createEtebaseAccount.mockRejectedValueOnce(Object.assign(new Error('refused'), { name: 'HostedSignupRefusedError' }))
      fireEvent.click(confirm)
      expect(await screen.findByRole('heading', { name: 'Verify your email again' })).toBeVisible()
      expect(authState.provisionAnnualNoCard).not.toHaveBeenCalled()
    })
  })

  it('describes Bitcoin settlement separately from unfinished account and vault setup', async () => {
    await reachPlanScreen()
    authState.startAnnualSignupPayment.mockResolvedValue({ cryptoCheckoutUrl: 'https://btcpay.silentsuite.io/i/settled', cryptoInvoiceId: 'settled', cryptoInvoiceLookupToken: 'lookup' })
    const prior = vi.mocked(fetch).getMockImplementation()!
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/payment-methods')) return new Response(JSON.stringify({ paymentMethods: [{ id: 'BTC', address: 'test-address' }] }))
      if (String(input).endsWith('/invoice/settled')) return new Response(JSON.stringify({ status: 'settled' }))
      return prior(input, init)
    }))
    await choosePaymentMethod('btcpay')
    expect(await screen.findByText(/Payment confirmed for your Early Adopter Plan/)).toHaveTextContent('Account and vault setup still need to finish')
    // Recorded when settlement is seen, before the delayed hand-off to account setup.
    expect(trackInPageCheckoutReturned).toHaveBeenCalledWith('btcpay')
    expect(screen.queryByText(/access is active|early_annual|Plan ID/)).not.toBeInTheDocument()
    expect(authState.finalizePaidSignup).not.toHaveBeenCalled()
    expect(authState.completeSignup).not.toHaveBeenCalled()
    // The hand-off to account finalization reports the same method again; the tracker sends once per document.
    await waitFor(() => expect(trackInPageCheckoutReturned).toHaveBeenCalledTimes(2), { timeout: 3000 })
    expect(new Set(trackInPageCheckoutReturned.mock.calls.map(([method]) => method))).toEqual(new Set(['btcpay']))
  })

  async function traverseHistory(direction: 'back' | 'forward') {
    // Bounded like Testing Library's ordinary waits: a traversal that never emits popstate rejects, which settles
    // and exits the act scope instead of leaving it open for every later render. Cleaned up on every outcome.
    let onPopState: (() => void) | undefined
    let deadline: ReturnType<typeof setTimeout> | undefined
    const pushState = window.history.pushState
    const pushes = vi.spyOn(window.history, 'pushState')
    const observed = new Promise<void>((resolve, reject) => {
      onPopState = () => resolve()
      window.addEventListener('popstate', onPopState, { once: true })
      // jsdom runs the traversal on a later timer tick and silently drops it when the page pushes an entry first,
      // so a push before popstate fails now with its cause instead of waiting out the bound below.
      pushes.mockImplementation(function (this: History, ...args: Parameters<History['pushState']>) {
        pushState.apply(this, args)
        reject(new Error(`the page called history.pushState() before popstate for history.${direction}() arrived; jsdom drops a queued traversal on pushState()`))
      })
      deadline = setTimeout(() => reject(new Error(`popstate for history.${direction}() never arrived`)), 1000)
    })
    try {
      await act(async () => { window.history[direction](); await observed })
    } finally {
      pushes.mockRestore()
      clearTimeout(deadline)
      if (onPopState) window.removeEventListener('popstate', onPopState)
    }
  }

  /** Waits until the page's history checkpoint names the screen on display. */
  async function waitForCheckpoint(shown: { step: string; view: string }) {
    // The page records each screen with history.pushState() or replaceState() from a passive effect, which React can
    // still hold after the screen renders. Reading the checkpoint, or pressing Back, before that write lands races it.
    await waitFor(() => expect(window.history.state?.silentsuiteSignup, 'history checkpoint of the screen on display').toMatchObject(shown))
  }

  /** Browser Back or Forward from a screen whose history checkpoint the page has already recorded. */
  async function pressBrowserHistory(direction: 'back' | 'forward', leaving: { step: string; view: string }) {
    await waitForCheckpoint(leaving)
    await traverseHistory(direction)
  }

  /** Mount through a verified email link, choose the password once and reach plan selection. */
  async function reachPlanScreen(checkoutToken = signedCheckoutIntent, selectedDisclosure?: AnnualDisclosure, referred = false) {
    const benefit = referred ? { referralDays: 30 } : {}
    localStorage.setItem('silentsuite-signup-email-proof', JSON.stringify({
      [requestId]: { email: 'expiry@example.test', requestId, wantsProductUpdates: false, rememberDevice: false, returnTo: null, expiresAt: Date.now() + 60_000 },
    }))
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const requestedProvider = init?.body ? JSON.parse(String(init.body)).provider : undefined
      if (String(input).endsWith('/consume')) return new Response(JSON.stringify({ ...benefit, contractVersion: 2, emailOwnershipToken: ownershipToken, expiresAt: '2099-01-01T00:00:00Z' }))
      if (String(input).endsWith('/activate')) return new Response(JSON.stringify({ ...benefit, ...(referred && requestedProvider === 'stripe' ? { referralEntitlementEndsAt: '2099-10-10T12:00:00Z' } : {}), contractVersion: 2, checkoutIntentToken: checkoutToken, expiresAt: '2099-01-01T00:00:00Z', disclosure: selectedDisclosure ?? (requestedProvider === 'none' ? noCardDisclosure : requestedProvider === 'btcpay' ? { ...noCardDisclosure, kind: 'prepaid', firstChargeAmountMinor: 3600, trialEndsAt: null, prepaid: true, refundWindowDays: 30, periodEndRule: 'confirmation_plus_1_utc_calendar_year', entitlementEndsAt: null } : { ...noCardDisclosure, kind: 'card_trial', firstChargeAmountMinor: 3600, renewalAmountMinor: 3600, firstChargeAt: noCardDisclosure.trialEndsAt, cancelBy: noCardDisclosure.trialEndsAt, autoRenew: true, refundWindowDays: 30, periodEndRule: 'first_charge_plus_1_utc_calendar_year', renewalAt: '2099-09-10T12:00:00Z', entitlementEndsAt: '2099-09-10T12:00:00Z' }) }))
      return Response.json({ ...offer, ...benefit })
    }))
    window.history.replaceState({}, '', `/signup?token=link-token&request_id=${requestId}`)
    render(<SignupPage />)
    await screen.findByRole('heading', { name: 'Choose your password' })
    fireEvent.change(screen.getByLabelText(/^password$/i), { target: { value: 'ValidPass1' } })
    const next = screen.getByRole('button', { name: /continue to trial options/i })
    await waitFor(() => expect(next).toBeEnabled())
    fireEvent.click(next)
    await screen.findByRole('heading', { name: /choose your free trial/i })
    expect(screen.queryByText('Annual access only. Exact price and renewal terms are confirmed by Billing before checkout.')).not.toBeInTheDocument()
    // The first choice screen carries no price or annual wording; each card only says whether it needs a card.
    expect(screen.queryByText(/before day 30|no charge until|billed annually|annual plan|€36|€48|\/year/i)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /30-day free trial/i })).toHaveTextContent('Full access to all features')
    // Each trial card says up front whether it needs a card.
    expect(screen.getByRole('button', { name: /30-day free trial/i })).toHaveTextContent('Card required. No charge for 30 days.')
    expect(screen.getByRole('button', { name: /7-day free trial/i })).toHaveTextContent('No card needed.')
  }

  it('binds the referred offer to signed verification and displays Billing’s extended card-trial date once', async () => {
    await reachPlanScreen(signedCheckoutIntent, undefined, true)
    const read = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith('/auth/offers/v2'))!
    expect(JSON.parse(String(read[1]?.body))).toEqual({ contractVersion: 2, email: 'expiry@example.test', requestId, emailOwnershipToken: signedEmailProof })
    expect(screen.getByText(/invitation adds 30 days/i)).toBeVisible()
    authState.startAnnualSignupPayment.mockResolvedValue({ clientSecret: 'seti_fixture' })
    await choosePaymentMethod('stripe')
    expect(await screen.findByText(/paid term ends on 10 October 2099/)).toBeVisible()
    expect(screen.getByText(/€36.00 per year after the trial, renews yearly/)).toBeVisible()
    expect(JSON.stringify([localStorage, sessionStorage])).not.toContain(signedEmailProof)
  })

  /** Tick the password-loss acknowledgement and return its enabled action. */
  async function acknowledgePasswordKey() {
    const action = await screen.findByRole('button', { name: /continue to your workspace/i })
    expect(action).toBeDisabled()
    fireEvent.click(screen.getByRole('checkbox', { name: /cannot recover my password/i }))
    expect(action).toBeEnabled()
    return action
  }

  /** 7-day + Continue reserves the trial and lands on the acknowledgement without any review screen. */
  async function chooseFreeTrial() {
    fireEvent.click(await screen.findByRole('button', { name: /7-day free trial/i }))
    fireEvent.click(screen.getByRole('button', { name: /^continue$/i }))
    const action = await acknowledgePasswordKey()
    expect(screen.queryByText(/Start your free trial|Free until|Create account and start free trial/)).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Your password is your only key' })).toBeVisible()
    return action
  }

  /** 30-day + Continue, then the method click; payment start mocks must already be in place. */
  async function choosePaymentMethod(provider: 'stripe' | 'btcpay') {
    fireEvent.click(await screen.findByRole('button', { name: /30-day free trial/i }))
    fireEvent.click(screen.getByRole('button', { name: /^continue$/i }))
    if (provider === 'stripe') fireEvent.click(await screen.findByRole('button', { name: /^pay by card for/i }))
    else fireEvent.click(await screen.findByRole('button', { name: /^pay .* with bitcoin, lightning and monero for/i }))
  }

  async function openConfirmation(checkoutToken = signedCheckoutIntent, selectedDisclosure?: AnnualDisclosure) {
    await reachPlanScreen(checkoutToken, selectedDisclosure)
    return chooseFreeTrial()
  }

  it('records a card checkout that finishes on the signup page once', async () => {
    await reachPlanScreen()
    authState.startAnnualSignupPayment.mockResolvedValue({ clientSecret: 'seti_fixture' })
    await choosePaymentMethod('stripe')
    const submit = await screen.findByTestId('card-submit')
    expect(trackInPageCheckoutReturned).not.toHaveBeenCalled()
    fireEvent.click(submit)
    await waitFor(() => expect(trackInPageCheckoutReturned).toHaveBeenCalledWith('stripe'))
    expect(trackInPageCheckoutReturned.mock.calls).toEqual([['stripe']])
  })

  it.each(['charge_now', 'card_trial'] as const)('keeps the validated %s disclosure through card confirmation', async (kind) => {
    const disclosure: AnnualDisclosure = {
      kind, annualAmountMinor: 3600, firstChargeAmountMinor: 3600, renewalAmountMinor: 3600,
      monthlyEquivalentMinor: 300, currency: 'EUR', trialEndsAt: null, firstChargeAt: null,
      cancelBy: null, cancelByInclusive: false, autoRenew: true, prepaid: false, refundWindowDays: 30,
      bonusDays: 0, periodEndRule: 'confirmation_plus_1_utc_calendar_year', renewalAt: null, entitlementEndsAt: null,
      ...(kind === 'card_trial' ? { trialEndsAt: '2099-09-10T12:00:00Z', firstChargeAt: '2099-09-10T12:00:00Z', cancelBy: '2099-09-10T12:00:00Z', periodEndRule: 'first_charge_plus_1_utc_calendar_year', renewalAt: '2100-09-10T12:00:00Z', entitlementEndsAt: '2100-09-10T12:00:00Z' } : {}),
    }
    await reachPlanScreen(signedCheckoutIntent, disclosure)
    authState.startAnnualSignupPayment.mockResolvedValue({ clientSecret: kind === 'card_trial' ? 'seti_fixture' : 'pi_fixture' })
    await choosePaymentMethod('stripe')
    const submit = await screen.findByTestId('card-submit')
    expect(screen.queryByText(/early_annual|Plan ID|Confirm annual terms|Review your|Continue to card setup/)).not.toBeInTheDocument()
    expect(submit).toHaveAttribute('data-mode', kind === 'card_trial' ? 'setup' : 'payment')
    expect(submit).toHaveTextContent(kind === 'card_trial' ? 'Start free trial — no charge today' : 'Pay €36.00 now')
    // The plan/price bar is not repeated; the validated disclosure below is the one commitment statement.
    expect(screen.queryByText('€36.00/year')).not.toBeInTheDocument()
    expect(screen.getAllByText(/Secured by Stripe/)).toHaveLength(1)
    expect(screen.getByRole('link', { name: 'Problems with payment?' })).toHaveAttribute('href', 'mailto:support@silentsuite.io')
    if (kind === 'charge_now') {
      // The method screen's requested card trial is never repeated once Billing discloses an immediate charge.
      expect(screen.queryByText(/€0 today|No charge today|after.*trial|30-day trial|Start.*free trial/i)).not.toBeInTheDocument()
      expect(screen.getByText(/€36\.00 now by card/)).toHaveTextContent('one year of access')
    } else {
      expect(screen.getByText(/Add your card information/)).toHaveTextContent('After that the 30 days free trial starts and you only get billed on 10.09.2099, if not cancelled before.')
      expect(screen.queryByText(/€0 today|UTC/)).not.toBeInTheDocument()
      expect(screen.getByText(/Add your card information/)).toHaveTextContent('€36.00 per year after the trial, renews yearly until you cancel.')
      // Only the card-trial sentence remains; the old auto-renew / cancel-anytime / refund-window line is not shown.
      expect(screen.queryByText(/Auto-renews|Cancel anytime|refund window/)).not.toBeInTheDocument()
    }
    expect(authState.startAnnualSignupPayment).toHaveBeenCalledWith(signedCheckoutIntent, 'stripe', 'http://localhost:3000/signup', offer.offer.billingInterval)
  })

  it.each(['stripe', 'btcpay'] as const)('cancels a reserved %s selection whose payment start never dispatched', async (provider) => {
    await reachPlanScreen()
    const original = Storage.prototype.setItem
    const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key.startsWith('silentsuiteSignup:')) throw new DOMException('Full', 'QuotaExceededError')
      original.call(this, key, value)
    })
    try {
      await choosePaymentMethod(provider)
      expect(await screen.findByRole('alert')).toHaveTextContent(/free.*storage.*retry/i)
    } finally { storage.mockRestore() }
    expect(authState.startAnnualSignupPayment).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: provider === 'stripe' ? /^retry card setup$/i : /^retry cryptocurrency payment$/i })).toBeEnabled()
    const prior = vi.mocked(fetch).getMockImplementation()!
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/cancel')) return new Response(JSON.stringify({ contractVersion: 2, requestId,
        checkoutIntentJti: 'a2c4f872-01b7-4176-8325-522486b20cae', state: 'released' }))
      return prior(input, init)
    }))
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
    await screen.findByRole('heading', { name: /choose your free trial/i })
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/cancel'))).toHaveLength(1)
    expect(authState.startAnnualSignupPayment).not.toHaveBeenCalled()
    expect(authState.createEtebaseAccount).not.toHaveBeenCalled()
  })

  it('explicitly cancels the no-card acknowledgement with single-flight response-loss retry and fresh consent', async () => {
    await openConfirmation()
    const previousFetch = vi.mocked(fetch).getMockImplementation()!
    const successorToken = signedAuthorityFixture('checkout-intent', {}, { jti: '885a9c19-3e5e-4462-b4c1-1c32fc7ac612' })
    let release: ((response: Response) => void) | undefined
    let cancels = 0
    const payloads: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/cancel')) {
        payloads.push(JSON.parse(String(init?.body)))
        cancels++
        if (cancels === 1) throw new Error('response lost')
        return new Promise<Response>((resolve) => { release = resolve })
      }
      if (String(input).endsWith('/activate')) {
        expect(JSON.parse(String(init?.body)).requestId).toBe(requestId)
        return new Response(JSON.stringify({ contractVersion: 2, checkoutIntentToken: successorToken,
          expiresAt: '2099-01-01T00:00:00Z', disclosure: noCardDisclosure }))
      }
      return previousFetch(input, init)
    }))
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
    expect(cancels).toBe(1)
    expect(await screen.findByRole('alert')).toHaveTextContent('Cancellation is not confirmed')
    expect(screen.queryByRole('button', { name: 'Return to current selection' })).not.toBeInTheDocument()
    const retry = screen.getByRole('button', { name: 'Retry cancellation' })
    fireEvent.click(retry)
    fireEvent.click(retry)
    expect(cancels).toBe(2)
    expect(payloads[0]).toEqual(payloads[1])
    expect(screen.queryByRole('button', { name: /^back$/i })).not.toBeInTheDocument()
    await act(async () => { window.dispatchEvent(new PopStateEvent('popstate', { state: { silentsuiteSignup: { version: 1, journey: 'other', phase: 'review', step: 'verifiedAccount', view: 'cards' } } })) })
    expect(screen.getByRole('heading', { name: 'Cancel this selection?' })).toBeInTheDocument()
    expect(screen.queryByLabelText(/^password$/i)).not.toBeInTheDocument()
    await act(async () => { release!(new Response(JSON.stringify({ contractVersion: 2, requestId,
      checkoutIntentJti: 'a2c4f872-01b7-4176-8325-522486b20cae', state: 'released' }))) })
    expect(screen.queryByRole('button', { name: 'Return to current selection' })).not.toBeInTheDocument()
    expect(authState.createEtebaseAccount).not.toHaveBeenCalled()
    expect(authState.provisionAnnualNoCard).not.toHaveBeenCalled()
    expect(authState.startAnnualSignupPayment).not.toHaveBeenCalled()
    const consent = await chooseFreeTrial()
    expect(authState.createEtebaseAccount).not.toHaveBeenCalled()
    expect(authState.prepareSignupDraft).toHaveBeenCalledTimes(1)
    fireEvent.click(consent)
    await waitFor(() => expect(authState.provisionAnnualNoCard).toHaveBeenCalledWith(successorToken))
    expect(authState.createEtebaseAccount).toHaveBeenCalledWith('expiry@example.test', 'ValidPass1', undefined, undefined, { kind: 'intent', checkoutIntentToken: expect.any(String) })
  })

  it('ignores an independently delayed cancellation response from an unmounted predecessor', async () => {
    await openConfirmation()
    let deliverOldResponse!: (response: Response) => void
    const oldFetch = vi.fn(() => new Promise<Response>((resolve) => { deliverOldResponse = resolve }))
    vi.stubGlobal('fetch', oldFetch)
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
    expect(oldFetch).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Checking selection...' })).toBeDisabled()
    cleanup()

    // A separate mounted continuation has acquired a successor. The old request
    // is still unresolved, not a second resolve() on an already-settled promise.
    const successorToken = signedAuthorityFixture('checkout-intent', {}, { jti: '885a9c19-3e5e-4462-b4c1-1c32fc7ac612' })
    const consent = await openConfirmation(successorToken)
    await act(async () => { deliverOldResponse(new Response(JSON.stringify({ contractVersion: 2, requestId,
      checkoutIntentJti: 'a2c4f872-01b7-4176-8325-522486b20cae', state: 'released' }))) })
    expect(consent).toBeEnabled()
    expect(authState.createEtebaseAccount).not.toHaveBeenCalled()
    fireEvent.click(consent)
    await waitFor(() => expect(authState.provisionAnnualNoCard).toHaveBeenCalledExactlyOnceWith(successorToken))
  })

  it('continues cancellation with renewed same-request proof through a mocked email-link remount', async () => {
    await openConfirmation()
    const originalFetch = vi.mocked(fetch).getMockImplementation()!
    const renewedProof = signedAuthorityFixture('email-ownership', {}, { jti: '885a9c19-3e5e-4462-b4c1-1c32fc7ac612' })
    let proofRenewed = false
    const cancellationPayloads: Record<string, unknown>[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/cancel')) {
        const payload = JSON.parse(String(init?.body))
        cancellationPayloads.push(payload)
        if (payload.emailOwnershipToken !== renewedProof) return new Response(JSON.stringify({
          type: 'https://api.silentsuite.io/errors/invalid-request',
        }), { status: 400 })
        return new Response(JSON.stringify({ contractVersion: 2, requestId,
          checkoutIntentJti: 'a2c4f872-01b7-4176-8325-522486b20cae', state: 'released' }))
      }
      if (String(input).endsWith('/signup-email-verifications/v2')) {
        expect(JSON.parse(String(init?.body)).requestId).toBe(requestId)
        return new Response('{}', { status: 202 })
      }
      if (String(input).endsWith('/consume') && proofRenewed) return new Response(JSON.stringify({
        contractVersion: 2, emailOwnershipToken: renewedProof, expiresAt: '2099-01-01T00:00:00Z',
      }))
      if (String(input).endsWith('/activate') && proofRenewed) {
        expect(JSON.parse(String(init?.body)).emailOwnershipToken).toBe(renewedProof)
        expect(JSON.parse(String(init?.body)).requestId).toBe(requestId)
      }
      return originalFetch(input, init)
    }))
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
    fireEvent.click(await screen.findByRole('button', { name: 'Verify email again' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('same signup'))
    const saved = JSON.parse(localStorage.getItem('silentsuite-signup-email-proof')!)
    expect(Object.keys(saved)).toEqual([requestId])
    expect(saved[requestId]).not.toHaveProperty('password')
    expect(saved[requestId]).not.toHaveProperty('checkoutIntentToken')
    // Model following a NEW link; no real email delivery or server release is
    // exercised. No in-memory password or reservation is persisted across mounts.
    cleanup()
    proofRenewed = true
    window.history.replaceState({}, '', `/signup?token=renewed-link-fixture&request_id=${requestId}`)
    render(<SignupPage />)
    await screen.findByRole('heading', { name: 'Choose your password' })
    fireEvent.change(screen.getByLabelText(/^password$/i), { target: { value: 'ValidPass1' } })
    const next = screen.getByRole('button', { name: /continue to trial options/i })
    await waitFor(() => expect(next).toBeEnabled())
    fireEvent.click(next)
    await chooseFreeTrial()
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
    await screen.findByRole('button', { name: /7-day free trial/i })
    expect(cancellationPayloads).toHaveLength(2)
    expect(cancellationPayloads[1]).toEqual({ ...cancellationPayloads[0], emailOwnershipToken: renewedProof })
    expect(authState.createEtebaseAccount).not.toHaveBeenCalled()
    expect(authState.provisionAnnualNoCard).not.toHaveBeenCalled()
    expect(authState.startAnnualSignupPayment).not.toHaveBeenCalled()
  })

  it.each([400, 409, 503, 'wrong-receipt'] as const)('retains the exact selection on cancellation %s without account/password reset', async (failure) => {
    await openConfirmation()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(failure === 'wrong-receipt'
      ? { contractVersion: 2, requestId, checkoutIntentJti: requestId, state: 'released' }
      : { type: `https://api.silentsuite.io/errors/${failure === 409 ? 'authority-in-progress' : failure === 400 ? 'invalid-request' : 'recovery-unavailable'}` }), { status: typeof failure === 'number' ? failure : 200 })))
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
    await screen.findByRole('alert')
    expect(screen.queryByLabelText(/^password$/i)).not.toBeInTheDocument()
    expect(authState.createEtebaseAccount).not.toHaveBeenCalled()
    expect(authState.prepareSignupDraft).toHaveBeenCalledTimes(1)
    expect(authState.provisionAnnualNoCard).not.toHaveBeenCalled()
    if (failure === 409) {
      fireEvent.click(screen.getByRole('button', { name: 'Continue current selection' }))
      expect(screen.getByRole('button', { name: /continue to your workspace/i })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Cancel this selection and choose again' })).not.toBeInTheDocument()
    } else if (failure === 400) {
      vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 202 })))
      fireEvent.click(screen.getByRole('button', { name: 'Verify email again' }))
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('same signup'))
      expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body)).requestId).toBe(requestId)
      expect(screen.getByRole('button', { name: 'Retry cancellation' })).toBeInTheDocument()
    }
  })

  it.each(['none', 'stripe'] as const)('never exposes reservation cancellation after uncertain %s account/payment creation', async (provider) => {
    authState.provisionAnnualNoCard.mockRejectedValue(new Error('Unknown outcome'))
    authState.startAnnualSignupPayment.mockRejectedValue(new Error('Unknown outcome'))
    if (provider === 'none') fireEvent.click(await openConfirmation())
    else { await reachPlanScreen(); await choosePaymentMethod('stripe') }
    await screen.findByRole('alert')
    expect(screen.queryByRole('button', { name: 'Cancel this selection and choose again' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
    expect(screen.queryByRole('button', { name: 'Cancel this selection and choose again' })).not.toBeInTheDocument()
    expect(screen.queryByLabelText(/^password$/i)).not.toBeInTheDocument()
  })

  it.each(['none', 'stripe'] as const)('renews expired unattempted %s confirmation before any mutation and requires consent again', async (provider) => {
    const rejection = new BillingResponseError('Invalid request', 400, 'https://api.silentsuite.io/errors/invalid-request')
    authState.provisionAnnualNoCard.mockRejectedValue(rejection)
    authState.startAnnualSignupPayment.mockRejectedValue(rejection)
    const confirm = provider === 'none' ? await openConfirmation() : (await reachPlanScreen(), null)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2100-01-01T00:00:00Z'))
    try {
      if (confirm) fireEvent.click(confirm)
      else await choosePaymentMethod('stripe')
      expect(await screen.findByRole('alert')).toHaveTextContent(/review.*choose.*again/i)
      expect(authState.createEtebaseAccount).not.toHaveBeenCalled()
      expect(authState.provisionAnnualNoCard).not.toHaveBeenCalled()
      expect(authState.startAnnualSignupPayment).not.toHaveBeenCalled()
      clock.mockRestore()
      await chooseFreeTrial()
      expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/activate'))).toHaveLength(2)
      expect(authState.createEtebaseAccount).not.toHaveBeenCalled()
    } finally { clock.mockRestore() }
  })

  it.each(['none', 'stripe'] as const)('retains ambiguous 400 after a %s attempt even when its terms expire', async (provider) => {
    const rejection = new BillingResponseError('Invalid request', 400, 'https://api.silentsuite.io/errors/invalid-request')
    authState.provisionAnnualNoCard.mockRejectedValue(rejection)
    authState.startAnnualSignupPayment.mockRejectedValue(rejection)
    if (provider === 'none') fireEvent.click(await openConfirmation())
    else { await reachPlanScreen(); await choosePaymentMethod('stripe') }
    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid request')
    // Paid starts now create the account first, like the no-card path.
    expect(authState.createEtebaseAccount).toHaveBeenCalledTimes(1)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2100-01-01T00:00:00Z'))
    try {
      fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
      expect(await screen.findByRole('alert')).toHaveTextContent(provider === 'none'
        ? 'Cancellation is not confirmed'
        : 'Payment creation is not yet confirmed')
      expect(screen.queryByRole('button', { name: /7-day free trial/i })).not.toBeInTheDocument()
      expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/activate'))).toHaveLength(1)
    } finally { clock.mockRestore() }
  })

  it('fails navigation-marker quota before mutation, permits account edits, and retries after storage recovery', async () => {
    const confirm = await openConfirmation()
    const original = Storage.prototype.setItem
    const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key.startsWith('silentsuiteSignup:')) throw new DOMException('Full', 'QuotaExceededError')
      original.call(this, key, value)
    })
    try {
      fireEvent.click(confirm)
      expect(await screen.findByRole('alert')).toHaveTextContent(/free.*storage.*retry/i)
      expect(authState.createEtebaseAccount).not.toHaveBeenCalled()
      expect(authState.provisionAnnualNoCard).not.toHaveBeenCalled()
      expect(window.history.state.silentsuiteSignup.phase).toBe('review')
      storage.mockRestore()
      // The acknowledgement stays ticked on the same panel, so the retry is one click.
      fireEvent.click(await screen.findByRole('button', { name: /continue to your workspace/i }))
      await waitFor(() => expect(authState.provisionAnnualNoCard).toHaveBeenCalledTimes(1))
      expect(authState.createEtebaseAccount).toHaveBeenCalledTimes(1)
    } finally { storage.mockRestore() }
  })

  it('requests hosted email verification before asking for a password', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 202 })))
    render(<SignupPage />)
    expect(screen.queryByLabelText(/^password$/i)).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText(/^email$/i), { target: { value: 'fresh@example.test' } })
    const next = screen.getByRole('button', { name: /^continue$/i })
    await waitFor(() => expect(next).toBeEnabled())
    act(() => { fireEvent.click(next); fireEvent.click(next) })
    expect(await screen.findByRole('status')).toHaveTextContent('Check your email')
    expect(authState.createEtebaseAccount).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledWith('https://billing.test/auth/signup-email-verifications/v2', expect.objectContaining({ body: expect.not.stringContaining('password') }))
  })

  it('shows a failed no-card setup on confirmation and retries without hiding the failure', async () => {
    localStorage.setItem('silentsuite-signup-email-proof', JSON.stringify({
      [requestId]: { email: 'retry@example.test', requestId, wantsProductUpdates: false, rememberDevice: false, returnTo: null, expiresAt: Date.now() + 60_000 },
    }))
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/consume')) return new Response(JSON.stringify({ contractVersion: 2, emailOwnershipToken: ownershipToken, expiresAt: '2099-01-01T00:00:00Z' }))
      if (String(input).endsWith('/activate')) return new Response(JSON.stringify({ contractVersion: 2, checkoutIntentToken: signedCheckoutIntent, expiresAt: '2099-01-01T00:00:00Z', disclosure: noCardDisclosure }))
      return new Response(JSON.stringify(offer))
    }))
    authState.provisionAnnualNoCard.mockRejectedValueOnce(new Error('Could not start your trial. Please retry.')).mockResolvedValue(undefined)
    window.history.replaceState({}, '', `/signup?token=link-token&request_id=${requestId}`)
    render(<SignupPage />)
    await screen.findByRole('heading', { name: 'Choose your password' })
    fireEvent.change(screen.getByLabelText(/^password$/i), { target: { value: 'ValidPass1' } })
    expect(screen.queryByLabelText(/confirm password/i)).not.toBeInTheDocument()
    const next = screen.getByRole('button', { name: /continue to trial options/i })
    await waitFor(() => expect(next).toBeEnabled())
    fireEvent.click(next)
    await screen.findByRole('heading', { name: /choose your free trial/i })
    await pressBrowserHistory('back', { step: 'plan', view: 'cards' })
    await screen.findByRole('heading', { name: 'Choose your password' })
    await pressBrowserHistory('forward', { step: 'verifiedAccount', view: 'cards' })
    await screen.findByRole('heading', { name: /choose your free trial/i })
    expect(authState.createEtebaseAccount).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /back/i }))
    expect(await screen.findByRole('heading', { name: 'Choose your password' })).toBeInTheDocument()
    expect(screen.getByLabelText(/^password$/i)).toHaveValue('ValidPass1')
    fireEvent.click(screen.getByRole('button', { name: /continue to trial options/i }))
    await chooseFreeTrial()
    expect(authState.createEtebaseAccount).not.toHaveBeenCalled()
    await pressBrowserHistory('back', { step: 'plan', view: 'confirm' })
    expect(await screen.findByRole('alert')).toHaveTextContent('Cancellation is not confirmed')
    fireEvent.click(screen.getByRole('button', { name: 'Continue current selection' }))
    fireEvent.click(await acknowledgePasswordKey())
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not start your trial. Please retry.')
    expect(screen.queryByText('Not applicable')).not.toBeInTheDocument()
    expect(screen.getByText(/No card required. No automatic charge or renewal/)).toBeInTheDocument()
    // The failed attempt stays on the same acknowledgement panel with the box still ticked.
    expect(screen.getByRole('checkbox', { name: /cannot recover my password/i })).toBeChecked()
    expect(screen.getByRole('heading', { name: 'Your password is your only key' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Cancellation is not confirmed')
    fireEvent.click(screen.getByRole('button', { name: 'Continue current selection' }))
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/activate'))).toHaveLength(1)
    const leave = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(leave)
    expect(leave.defaultPrevented).toBe(true)
    act(() => window.dispatchEvent(new PopStateEvent('popstate')))
    expect(screen.getByRole('status')).toHaveTextContent('Finish or recover your current setup')
    await screen.findByRole('button', { name: 'Continue current selection' })
    fireEvent.click(screen.getByRole('button', { name: 'Continue current selection' }))
    expect(authState.provisionAnnualNoCard).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(window.history.state)).not.toContain('ValidPass1')
    expect(JSON.stringify(sessionStorage)).not.toContain('ValidPass1')
    let finish!: () => void
    authState.provisionAnnualNoCard.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve }))
    const retry = await acknowledgePasswordKey()
    act(() => { fireEvent.click(retry); fireEvent.click(retry) })
    await waitFor(() => expect(authState.provisionAnnualNoCard).toHaveBeenCalledTimes(2))
    expect(screen.getByRole('button', { name: /^back$/i })).toBeDisabled()
    await act(async () => finish())
    const completedLeave = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(completedLeave)
    expect(completedLeave.defaultPrevented).toBe(false)
  })

  it('retries an offer failure without consuming the email link again', async () => {
    localStorage.setItem('silentsuite-signup-email-proof', JSON.stringify({
      [requestId]: { email: 'retry@example.test', requestId, wantsProductUpdates: false, rememberDevice: false,
        returnTo: null, expiresAt: Date.now() + 60_000 },
    }))
    let consumptions = 0
    let offers = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/consume')) {
        consumptions += 1
        if (consumptions > 1) return new Response('{}', { status: 400 })
        return new Response(JSON.stringify({ contractVersion: 2, emailOwnershipToken: ownershipToken,
          expiresAt: new Date(Date.now() + 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z') }))
      }
      if (String(input).endsWith('/auth/offers/v2')) {
        offers += 1
        return offers === 1 ? new Response('{}', { status: 503 }) : new Response(JSON.stringify(offer))
      }
      throw new Error('Unexpected request')
    }))
    window.history.replaceState({}, '', `/signup?token=link-token&request_id=${requestId}`)
    render(<StrictMode><SignupPage /></StrictMode>)

    fireEvent.click(await screen.findByRole('button', { name: 'Retry loading trial options' }))
    expect(await screen.findByRole('heading', { name: 'Choose your password' })).toBeInTheDocument()
    expect(consumptions).toBe(1)
    expect(offers).toBe(2)
    expect(window.location.search).not.toContain('link-token')
    expect(JSON.stringify(localStorage)).not.toContain(ownershipToken)
    expect(JSON.stringify(sessionStorage)).not.toContain(ownershipToken)
  })

  it.each(['expired', 'lost-response'])('requests a fresh lineage after %s without consuming the old link again', async (failure) => {
    localStorage.setItem('silentsuite-signup-email-proof', JSON.stringify({
      [requestId]: { email: 'retry@example.test', requestId, wantsProductUpdates: true, rememberDevice: false,
        returnTo: 'silentsuite://signup-complete', expiresAt: Date.now() + 60_000 },
    }))
    let consumptions = 0
    const requests: { email: string; requestId: string }[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/consume')) {
        consumptions += 1
        if (failure === 'lost-response') throw new TypeError('Network failed after commit')
        return new Response('{}', { status: 400 })
      }
      if (String(input).endsWith('/auth/signup-email-verifications/v2')) {
        requests.push(JSON.parse(String(init?.body)))
        return new Response(JSON.stringify({ accepted: true }), { status: 202 })
      }
      throw new Error('Unexpected request')
    }))
    window.history.replaceState({}, '', `/signup?token=link-token&request_id=${requestId}`)
    render(<StrictMode><SignupPage /></StrictMode>)
    fireEvent.click(await screen.findByRole('button', { name: /^Send a new link to/ }))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Check your email'))
    expect(consumptions).toBe(1)
    expect(requests).toHaveLength(1)
    expect(requests[0].email).toBe('retry@example.test')
    expect(requests[0].requestId).not.toBe(requestId)
    const stored = JSON.parse(localStorage.getItem('silentsuite-signup-email-proof') ?? '{}')
    expect(stored).not.toHaveProperty(requestId)
    expect(stored[requests[0].requestId]).toMatchObject({ wantsProductUpdates: true, rememberDevice: false, returnTo: 'silentsuite://signup-complete' })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(window.location.search).not.toContain('link-token')
    expect(authState.createEtebaseAccount).not.toHaveBeenCalled()
    expect(authState.startAnnualSignupPayment).not.toHaveBeenCalled()
  })

  it('does not publish a continuation after the page unmounts', async () => {
    localStorage.setItem('silentsuite-signup-email-proof', JSON.stringify({
      [requestId]: { email: 'retry@example.test', requestId, wantsProductUpdates: false, rememberDevice: false,
        returnTo: null, expiresAt: Date.now() + 60_000 },
    }))
    let resolveOffer!: (value: Response) => void
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/consume')) return new Response(JSON.stringify({
        contractVersion: 2, emailOwnershipToken: ownershipToken, expiresAt: '2099-01-01T00:00:00Z',
      }))
      return new Promise<Response>((resolve) => { resolveOffer = resolve })
    }))
    window.history.replaceState({}, '', `/signup?token=link-token&request_id=${requestId}`)
    const view = render(<SignupPage />)
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    expect(screen.queryByLabelText(/^password$/i)).not.toBeInTheDocument()
    view.unmount()
    await act(async () => { resolveOffer(new Response(JSON.stringify(offer))) })
    expect(authState.prepareSignupDraft).not.toHaveBeenCalled()
    expect(localStorage.getItem('silentsuite-signup-email-proof')).toContain(requestId)
    expect(localStorage.getItem('silentsuite-signup-email-verified')).toBeNull()
  })

  it('preserves the new non-secret lineage when a resend acknowledgement is lost', async () => {
    localStorage.setItem('silentsuite-signup-email-proof', JSON.stringify({
      [requestId]: { email: 'retry@example.test', requestId, wantsProductUpdates: false, rememberDevice: false,
        returnTo: null, expiresAt: Date.now() + 60_000 },
    }))
    let nextId = ''
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/consume')) return new Response('{}', { status: 400 })
      nextId = JSON.parse(String(init?.body)).requestId
      // The emailed link may arrive even though this response never does.
      expect(localStorage.getItem('silentsuite-signup-email-proof')).toContain(nextId)
      throw new TypeError('Acknowledgement lost')
    }))
    window.history.replaceState({}, '', `/signup?token=link-token&request_id=${requestId}`)
    render(<SignupPage />)
    fireEvent.click(await screen.findByRole('button', { name: /^Send a new link to/ }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Check your inbox'))
    expect(nextId).not.toBe(requestId)
    expect(localStorage.getItem('silentsuite-signup-email-proof')).toContain(nextId)
    expect(screen.getByRole('button', { name: 'Request a new verification email' })).toBeEnabled()
    expect(authState.createEtebaseAccount).not.toHaveBeenCalled()
  })

  it.each(['/signup', '/signup/verify-email'])('completes the verified lineage through %s without persisting a password', async (callbackPath) => {
    localStorage.setItem('silentsuite-signup-email-proof', JSON.stringify({
      [requestId]: { email: 'customer@example.test', requestId, wantsProductUpdates: true, rememberDevice: false,
        returnTo: 'silentsuite://signup-complete', expiresAt: Date.now() + 60_000 },
    }))
    expect(localStorage.getItem('silentsuite-signup-email-proof')).not.toContain('password')
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/auth/signup-email-verifications/v2/consume')) {
        return new Response(JSON.stringify({ contractVersion: 2, emailOwnershipToken: ownershipToken, expiresAt: '2026-08-11T12:05:00Z' }))
      }
      if (url.endsWith('/auth/offers/v2')) return new Response(JSON.stringify(offer))
      if (url.endsWith('/auth/offers/v2/activate')) {
        return new Response(JSON.stringify({ contractVersion: 2, checkoutIntentToken: signedCheckoutIntent, expiresAt: new Date(Date.now() + 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z'), disclosure: noCardDisclosure }))
      }
      return new Response('{}', { status: 404 })
    }))

    const firstMount = render(<SignupPage />)
    firstMount.unmount()
    window.history.replaceState({}, '', `${callbackPath}?token=link-token&request_id=${requestId}`)
    const Page = callbackPath === '/signup' ? SignupPage : VerificationCallbackPage
    render(<Page />)

    expect(await screen.findByRole('heading', { name: 'Choose your password' })).toBeInTheDocument()
    const marker = JSON.parse(localStorage.getItem('silentsuite-signup-email-verified')!)
    expect(marker).toEqual({ requestId, verifiedAt: expect.any(Number), expiresAt: expect.any(Number) })
    expect(JSON.stringify(marker)).not.toMatch(/customer@example|link-token|password|emailOwnershipToken/i)
    expect(screen.queryByText(/Email confirmed/)).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText(/^password$/i), { target: { value: 'ValidPass1' } })
    expect(screen.queryByLabelText(/confirm password/i)).not.toBeInTheDocument()
    const continuation = screen.getByRole('button', { name: /continue to trial options/i })
    await waitFor(() => expect(continuation).toBeEnabled())
    fireEvent.click(continuation)
    expect(await screen.findByRole('heading', { name: /choose your free trial/i })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /7-day free trial/i }))
    fireEvent.click(screen.getByRole('button', { name: /^continue$/i }))
    fireEvent.click(await acknowledgePasswordKey())

    await waitFor(() => expect(authState.provisionAnnualNoCard).toHaveBeenCalledWith(signedCheckoutIntent))
    expect(authState.createEtebaseAccount).toHaveBeenCalledWith('customer@example.test', 'ValidPass1', undefined, undefined, { kind: 'intent', checkoutIntentToken: expect.any(String) })
    expect(window.location.search).toContain('return_to=silentsuite')
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(localStorage.getItem('silentsuite-signup-email-proof') ?? '').not.toContain('ValidPass1')
  })

  it('continues in a browsing context that never held the signup tab, without a prior mount', async () => {
    // A link clicked in a mail client opens a fresh browsing context: no
    // sessionStorage, and no earlier mount of this page to have written any.
    localStorage.setItem('silentsuite-signup-email-proof', JSON.stringify({
      email: 'newtab@example.test', requestId, wantsProductUpdates: true, rememberDevice: false, returnTo: null, expiresAt: Date.now() + 60_000,
    }))
    sessionStorage.clear()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/auth/signup-email-verifications/v2/consume')) {
        return new Response(JSON.stringify({ contractVersion: 2, emailOwnershipToken: ownershipToken, expiresAt: '2026-08-11T12:05:00Z' }))
      }
      if (url.endsWith('/auth/offers/v2')) return new Response(JSON.stringify(offer))
      if (url.endsWith('/auth/offers/v2/activate')) {
        return new Response(JSON.stringify({ contractVersion: 2, checkoutIntentToken: signedCheckoutIntent, expiresAt: new Date(Date.now() + 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z'), disclosure: noCardDisclosure }))
      }
      return new Response('{}', { status: 404 })
    }))

    window.history.replaceState({}, '', '/signup?email_verification_token=link-token')
    render(<SignupPage />)

    expect(await screen.findByRole('heading', { name: 'Choose your password' })).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText(/^password$/i), { target: { value: 'ValidPass1' } })
    expect(screen.queryByLabelText(/confirm password/i)).not.toBeInTheDocument()
    const continuation = screen.getByRole('button', { name: /continue to trial options/i })
    await waitFor(() => expect(continuation).toBeEnabled())
    fireEvent.click(continuation)
    expect(await screen.findByRole('heading', { name: /choose your free trial/i })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /7-day free trial/i }))
    fireEvent.click(screen.getByRole('button', { name: /^continue$/i }))
    fireEvent.click(await acknowledgePasswordKey())

    await waitFor(() => expect(authState.provisionAnnualNoCard).toHaveBeenCalledWith(signedCheckoutIntent))
    expect(authState.createEtebaseAccount).toHaveBeenCalledWith('newtab@example.test', 'ValidPass1', undefined, undefined, { kind: 'intent', checkoutIntentToken: expect.any(String) })
    // The consumed continuation must not outlive the funnel it authorized.
    expect(localStorage.getItem('silentsuite-signup-email-proof')).toBeNull()
  })

  it('leaves all continuation lineages intact when a verification URL lacks a request id', async () => {
    const otherRequestId = '7823121e-8f4a-45ac-a217-82ba93209ca2'
    localStorage.setItem('silentsuite-signup-email-proof', JSON.stringify({
      [requestId]: { email: 'first@example.test', requestId, wantsProductUpdates: true, rememberDevice: false, returnTo: null, expiresAt: Date.now() + 60_000 },
      [otherRequestId]: { email: 'other@example.test', requestId: otherRequestId, wantsProductUpdates: false, rememberDevice: false, returnTo: null, expiresAt: Date.now() + 60_000 },
    }))
    vi.stubGlobal('fetch', vi.fn())
    window.history.replaceState({}, '', '/signup?email_verification_token=link-token')

    render(<SignupPage />)

    expect(await screen.findByRole('alert')).toHaveTextContent("This link can't be used.")
    expect(fetch).not.toHaveBeenCalled()
    expect(Object.keys(JSON.parse(localStorage.getItem('silentsuite-signup-email-proof') ?? '{}'))).toEqual(expect.arrayContaining([requestId, otherRequestId]))
  })

  it('rejects a non-expiring continuation without deleting another request lineage', async () => {
    const otherRequestId = '7823121e-8f4a-45ac-a217-82ba93209ca2'
    localStorage.setItem('silentsuite-signup-email-proof', JSON.stringify({
      [requestId]: { email: 'newtab@example.test', requestId, wantsProductUpdates: true, rememberDevice: false, returnTo: null },
      [otherRequestId]: { email: 'other@example.test', requestId: otherRequestId, wantsProductUpdates: false, rememberDevice: false, returnTo: null, expiresAt: Date.now() + 60_000 },
    }))
    vi.stubGlobal('fetch', vi.fn())
    window.history.replaceState({}, '', `/signup?email_verification_token=link-token&request_id=${requestId}`)

    render(<SignupPage />)

    expect(await screen.findByRole('heading', { name: 'Confirm your email address' })).toBeInTheDocument()
    expect(fetch).not.toHaveBeenCalled()
    const remainingContexts = JSON.parse(localStorage.getItem('silentsuite-signup-email-proof') ?? '{}')
    expect(remainingContexts).not.toHaveProperty(requestId)
    expect(remainingContexts).toHaveProperty(otherRequestId)
  })

  it('surfaces a recovery path instead of dead-ending when no signup draft backs the link', async () => {
    localStorage.clear()
    sessionStorage.clear()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })))

    window.history.replaceState({}, '', '/signup?email_verification_token=link-token')
    render(<SignupPage />)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent("This link can't be used.")
    expect(alert).toHaveTextContent(/get a new link/i)
    // No email is known here, so the token must not be spent guessing one.
    expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input).includes('/consume'))).toBe(false)
    // The account form stays available as the recovery path.
    expect(screen.queryByLabelText(/^password$/i)).not.toBeInTheDocument()
    // A spent-looking token must not linger in the address bar or in history.
    expect(window.location.search).not.toContain('link-token')
  })

  it('presents a standard signed offer as €48/year (€4/month) and only starts Stripe', async () => {
    const standardOffer = {
      ...offer,
      offer: {
        ...offer.offer,
        planId: 'standard_annual',
        customerClass: 'standard',
        annualAmountMinor: 4800,
        monthlyEquivalentMinor: 400,
        providers: ['stripe'],
      },
    }
    const standardDisclosure = {
      ...noCardDisclosure,
      annualAmountMinor: 4800,
      monthlyEquivalentMinor: 400,
    }
    authState.startAnnualSignupPayment.mockResolvedValue({ clientSecret: 'seti_standard' })
    localStorage.setItem('silentsuite-signup-email-proof', JSON.stringify({
      email: 'standard@example.test', requestId, wantsProductUpdates: false, rememberDevice: false, returnTo: null, expiresAt: Date.now() + 60_000,
    }))
    window.history.replaceState({}, '', '/signup')
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/auth/signup-email-verifications/v2/consume')) {
        return new Response(JSON.stringify({ contractVersion: 2, emailOwnershipToken: ownershipToken, expiresAt: '2026-08-11T12:05:00Z' }))
      }
      if (url.endsWith('/auth/offers/v2')) return new Response(JSON.stringify(standardOffer))
      if (url.endsWith('/auth/offers/v2/activate')) {
        return new Response(JSON.stringify({
          contractVersion: 2, checkoutIntentToken: signedCheckoutIntent, expiresAt: new Date(Date.now() + 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
          disclosure: { ...standardDisclosure, kind: 'card_trial', firstChargeAmountMinor: 4800, renewalAmountMinor: 4800, trialEndsAt: '2026-09-10T12:00:00Z', firstChargeAt: '2026-09-10T12:00:00Z', cancelBy: '2026-09-10T12:00:00Z', autoRenew: true, refundWindowDays: 30, periodEndRule: 'first_charge_plus_1_utc_calendar_year', renewalAt: '2027-09-10T12:00:00Z', entitlementEndsAt: '2027-09-10T12:00:00Z' },
        }))
      }
      return new Response('{}', { status: 404 })
    }))

    const firstMount = render(<SignupPage />)
    firstMount.unmount()
    window.history.replaceState({}, '', '/signup?email_verification_token=link-token')
    render(<SignupPage />)
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(
      'https://billing.test/auth/offers/v2',
      expect.objectContaining({ method: 'POST' }),
    ))
    expect(await screen.findByRole('heading', { name: 'Choose your password' })).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText(/^password$/i), { target: { value: 'ValidPass1' } })
    expect(screen.queryByLabelText(/confirm password/i)).not.toBeInTheDocument()
    const continuation = await screen.findByRole('button', { name: /continue to trial options/i })
    await waitFor(() => expect(continuation).toBeEnabled())
    fireEvent.click(continuation)

    expect(await screen.findByText('Standard Plan')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /30-day free trial/i })).toBeInTheDocument()
    expect(screen.queryByText(/€48|\/year|\/month/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Early Adopter/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/€36/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^continue$/i }))

    await screen.findByRole('heading', { name: 'Choose how to pay' })
    // No repeated plan/price bar; the signed plan and price remain on the choice itself.
    expect(screen.queryByText('Standard Plan')).not.toBeInTheDocument()
    expect(screen.queryByText(/BTCPay/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /bitcoin/i })).not.toBeInTheDocument()
    expect(screen.queryByText('€48.00/year')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /pay by card for standard plan, €48\.00\/year/i }))

    await waitFor(() => expect(fetch).toHaveBeenCalledWith(
      'https://billing.test/auth/offers/v2/activate',
      expect.objectContaining({ body: expect.stringContaining('"provider":"stripe"') }),
    ))
    expect(vi.mocked(fetch).mock.calls.some(([, init]) => String((init as RequestInit | undefined)?.body).includes('"provider":"btcpay"'))).toBe(false)
    await waitFor(() => expect(authState.startAnnualSignupPayment).toHaveBeenCalledWith(
      signedCheckoutIntent,
      'stripe',
      'http://localhost:3000/signup',
      'annual',
    ))
    expect(await screen.findByText('Add your payment method')).toBeInTheDocument()
    expect(screen.queryByText('Review your free trial')).not.toBeInTheDocument()
    expect(screen.getByText(/Add your card information/)).toHaveTextContent('billed on 10.09.2026, if not cancelled before.')
    // The card-trial sentence is the only disclosure beside the card form; no auto-renew price, plan bar or refund line is repeated.
    expect(screen.queryByText(/Auto-renews|Cancel anytime|refund window|€48\.00\/year/)).not.toBeInTheDocument()
    expect(screen.queryByText('Standard Plan')).not.toBeInTheDocument()
  })

  it('replaces an expired no-card offer with renewed Standard terms and requires consent again', async () => {
    const standardOffer = {
      ...offer,
      offer: {
        ...offer.offer,
        planId: 'standard_annual',
        customerClass: 'standard',
        annualAmountMinor: 4800,
        monthlyEquivalentMinor: 400,
        providers: ['stripe'],
        offerRevision: 2,
        offerToken: 'renewed-standard-offer',
      },
    }
    let offerReads = 0
    let activations = 0
    localStorage.setItem('silentsuite-signup-email-proof', JSON.stringify({
      email: 'renew@example.test', requestId, wantsProductUpdates: false, rememberDevice: false, returnTo: null, expiresAt: Date.now() + 60_000,
    }))
    window.history.replaceState({}, '', '/signup?email_verification_token=link-token')
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/auth/signup-email-verifications/v2/consume')) {
        return new Response(JSON.stringify({ contractVersion: 2, emailOwnershipToken: ownershipToken, expiresAt: '2026-08-11T12:05:00Z' }))
      }
      if (url.endsWith('/auth/offers/v2')) {
        offerReads += 1
        return new Response(JSON.stringify(offerReads === 1 ? offer : standardOffer))
      }
      if (url.endsWith('/auth/offers/v2/activate')) {
        activations += 1
        if (activations === 1) {
          return new Response(JSON.stringify({
            type: 'https://api.silentsuite.io/errors/plan-not-purchasable',
            detail: 'The selected annual checkout is unavailable.',
          }), { status: 409 })
        }
        return new Response(JSON.stringify({ contractVersion: 2, checkoutIntentToken: signedCheckoutIntent, expiresAt: new Date(Date.now() + 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z'), disclosure: { ...noCardDisclosure, annualAmountMinor: 4800, monthlyEquivalentMinor: 400 } }))
      }
      return new Response('{}', { status: 404 })
    }))

    window.history.replaceState({}, '', '/signup')
    const initialMount = render(<SignupPage />)
    initialMount.unmount()
    window.history.replaceState({}, '', '/signup?email_verification_token=link-token')
    render(<SignupPage />)
    expect(await screen.findByRole('heading', { name: 'Choose your password' })).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText(/^password$/i), { target: { value: 'ValidPass1' } })
    expect(screen.queryByLabelText(/confirm password/i)).not.toBeInTheDocument()
    const continuation = await screen.findByRole('button', { name: /continue to trial options/i })
    await waitFor(() => expect(continuation).toBeEnabled())
    fireEvent.click(continuation)
    fireEvent.click(await screen.findByRole('button', { name: /7-day free trial/i }))
    fireEvent.click(screen.getByRole('button', { name: /^continue$/i }))

    expect(await screen.findByText(/annual terms changed/i)).toBeInTheDocument()
    expect(screen.getByText('Standard Plan')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /30-day free trial/i })).toBeInTheDocument()
    expect(screen.queryByText(/€48|€36/)).not.toBeInTheDocument()
    expect(authState.createEtebaseAccount).not.toHaveBeenCalled()
    expect(authState.provisionAnnualNoCard).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: /7-day free trial/i }))
    fireEvent.click(screen.getByRole('button', { name: /^continue$/i }))
    fireEvent.click(await acknowledgePasswordKey())
    await waitFor(() => expect(authState.provisionAnnualNoCard).toHaveBeenCalledWith(signedCheckoutIntent))
    expect(authState.createEtebaseAccount).toHaveBeenCalledWith('renew@example.test', 'ValidPass1', undefined, undefined, { kind: 'intent', checkoutIntentToken: expect.any(String) })
  })

  it.each([
    ['card', /pay by card for early adopter plan, €36\.00\/year/i],
    ['bitcoin', /pay €36\.00 with bitcoin, lightning and monero for early adopter plan/i],
  ] as const)('returns expired signup %s selection to renewed consent without starting payment', async (_kind, paymentAction) => {
    const standardOffer = {
      ...offer,
      offer: {
        ...offer.offer,
        planId: 'standard_annual',
        customerClass: 'standard',
        annualAmountMinor: 4800,
        monthlyEquivalentMinor: 400,
        providers: ['stripe'],
        offerRevision: 2,
        offerToken: 'renewed-standard-offer',
      },
    }
    let offerReads = 0
    localStorage.setItem('silentsuite-signup-email-proof', JSON.stringify({
      email: 'paid-renew@example.test', requestId, wantsProductUpdates: false, rememberDevice: false, returnTo: null, expiresAt: Date.now() + 60_000,
    }))
    window.history.replaceState({}, '', '/signup')
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/auth/signup-email-verifications/v2/consume')) {
        return new Response(JSON.stringify({ contractVersion: 2, emailOwnershipToken: ownershipToken, expiresAt: '2026-08-11T12:05:00Z' }))
      }
      if (url.endsWith('/auth/offers/v2')) {
        offerReads += 1
        return new Response(JSON.stringify(offerReads === 1 ? offer : standardOffer))
      }
      if (url.endsWith('/auth/offers/v2/activate')) {
        return new Response(JSON.stringify({
          type: 'https://api.silentsuite.io/errors/plan-not-purchasable',
          detail: 'The selected annual checkout is unavailable.',
        }), { status: 409 })
      }
      return new Response('{}', { status: 404 })
    }))

    const initialMount = render(<SignupPage />)
    initialMount.unmount()
    window.history.replaceState({}, '', '/signup?email_verification_token=link-token')
    render(<SignupPage />)
    expect(await screen.findByRole('heading', { name: 'Choose your password' })).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText(/^password$/i), { target: { value: 'ValidPass1' } })
    expect(screen.queryByLabelText(/confirm password/i)).not.toBeInTheDocument()
    const continuation = screen.getByRole('button', { name: /continue to trial options/i })
    await waitFor(() => expect(continuation).toBeEnabled())
    fireEvent.click(continuation)
    await screen.findByRole('heading', { name: /choose your free trial/i })
    fireEvent.click(screen.getByRole('button', { name: /^continue$/i }))
    fireEvent.click(await screen.findByRole('button', { name: paymentAction }))

    expect(await screen.findByText(/annual terms changed/i)).toBeInTheDocument()
    expect(screen.getByText('Standard Plan')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /bitcoin/i })).not.toBeInTheDocument()
    expect(authState.startAnnualSignupPayment).not.toHaveBeenCalled()
  })

  // HISTORY_ISOLATION_PROBE: fixture-isolation probes of the traverseHistory helper only. They are not product
  // Back-navigation tests and do not reproduce a historical trigger. Kept last so a hang cannot reach older cases.
  it('HISTORY_ISOLATION_PROBE rejects a traversal that emits no popstate with a bounded labeled error', async ({ onTestFinished }) => {
    // Deterministic no-popstate condition: only this method is stubbed, and it neither traverses nor dispatches.
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {})
    // Runs after the test finishes on every outcome, including its ordinary timeout.
    onTestFinished(() => back.mockRestore())
    const traversal = traverseHistory('back')
    expect(back).toHaveBeenCalledTimes(1)
    await expect(traversal).rejects.toThrow('popstate for history.back() never arrived')
  })

  it('HISTORY_ISOLATION_PROBE rejects a traversal cancelled by a pushState() at once, naming the push', async ({ onTestFinished }) => {
    // Deterministic drop: the stubbed method queues no traversal and pushes an entry, as a checkpoint effect that
    // lands after Back would. The helper must name the push; without the spy it would reject "never arrived" at 1 s.
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => window.history.pushState(window.history.state, ''))
    onTestFinished(() => back.mockRestore())
    const traversal = traverseHistory('back')
    expect(back).toHaveBeenCalledTimes(1)
    await expect(traversal).rejects.toThrow('the page called history.pushState() before popstate for history.back() arrived')
  })

  it('HISTORY_ISOLATION_PROBE commits an ordinary render after the preceding traversal probe', () => {
    render(<p>HISTORY_ISOLATION_PROBE render committed</p>)
    expect(screen.getByText('HISTORY_ISOLATION_PROBE render committed')).toBeInTheDocument()
  })

  describe('check your email screen (SIGNUP-12)', () => {
    async function submitEmail(fetchMock: ReturnType<typeof vi.fn>) {
      vi.stubGlobal('fetch', fetchMock)
      render(<SignupPage />)
      fireEvent.change(screen.getByLabelText(/^email$/i), { target: { value: 'first@example.test' } })
      const next = screen.getByRole('button', { name: /^continue$/i })
      await waitFor(() => expect(next).toBeEnabled())
      fireEvent.click(next)
      await screen.findByText(/Check your email and open/)
      await waitForCheckpoint({ step: 'account', view: 'sent' })
    }
    const sentRequests = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls
      .filter(([input]) => String(input).endsWith('/auth/signup-email-verifications/v2'))
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as { email: string; requestId: string })

    it('names the address, gives the spam and expiry hint, and resends after the cooldown', async () => {
      const fetchMock = vi.fn(async () => new Response('{}', { status: 202 }))
      const start = Date.now()
      const now = vi.spyOn(Date, 'now').mockReturnValue(start)
      try {
        await submitEmail(fetchMock)
        const panel = screen.getByRole('region', { name: 'Email verification' })
        expect(panel).toHaveTextContent('We sent a link to first@example.test.')
        expect(panel).toHaveTextContent('Check your email and open the link within 15 minutes. Then choose your password.')
        expect(panel).toHaveTextContent("If you open it on another device, you'll finish signing up there and can log in here afterwards.")
        expect(panel).toHaveTextContent('Not there? Check your spam folder.')
        const resend = screen.getByRole('button', { name: 'Resend email in 3:00' })
        expect(resend).toBeDisabled()
        fireEvent.click(resend)
        expect(sentRequests(fetchMock)).toHaveLength(1)

        now.mockReturnValue(start + 3 * 60_000)
        const ready = await screen.findByRole('button', { name: 'Resend email' }, { timeout: 2000 })
        expect(ready).toBeEnabled()
        fireEvent.click(ready)
        await waitFor(() => expect(sentRequests(fetchMock)).toHaveLength(2))
        const [first, second] = sentRequests(fetchMock)
        expect(second.email).toBe('first@example.test')
        expect(second.requestId).not.toBe(first.requestId)
        expect(await screen.findByRole('button', { name: 'Resend email in 3:00' })).toBeDisabled()
        expect(screen.getByRole('region', { name: 'Email verification' })).toHaveTextContent('We sent a link to first@example.test.')
        // The replacement link supersedes the first one in this browser.
        expect(Object.keys(JSON.parse(localStorage.getItem('silentsuite-signup-email-proof')!))).toEqual([second.requestId])
      } finally {
        now.mockRestore()
      }
    })

    it('retires the delivered link and the refused replacement on Back, retrying a failed retirement', async () => {
      let sends = 0
      let retireFailures = 1
      const retireUrl = 'https://billing.test/auth/signup-email-verifications/v2/retire'
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === retireUrl) {
          if (retireFailures-- > 0) throw new TypeError('offline')
          return new Response('{"contractVersion":2}', { status: 202 })
        }
        sends += 1
        return sends === 1
          ? new Response('{}', { status: 202 })
          : new Response(JSON.stringify(COARSE_429), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '600' } })
      })
      const start = Date.now()
      const now = vi.spyOn(Date, 'now').mockReturnValue(start)
      try {
        await submitEmail(fetchMock)
        now.mockReturnValue(start + 3 * 60_000)
        fireEvent.click(await screen.findByRole('button', { name: 'Resend email' }, { timeout: 2000 }))
        await screen.findByText(/A new verification email could not be confirmed/)
      } finally {
        now.mockRestore()
      }
      const [first, second] = sentRequests(fetchMock)
      fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
      const retired = () => fetchMock.mock.calls.filter(([input]) => String(input) === retireUrl)
        .map(([, init]) => JSON.parse(String((init as RequestInit).body)).requestId as string)
      await waitFor(() => expect(new Set(retired())).toEqual(new Set([first.requestId, second.requestId])))
      // One of the two attempts failed; it is retried until Billing acknowledges it.
      await waitFor(() => expect(retired()).toHaveLength(3), { timeout: 5000 })
    })

    it('finishes a retirement left unacknowledged by an offline Back after a reload', async () => {
      const retireUrl = 'https://billing.test/auth/signup-email-verifications/v2/retire'
      await submitEmail(vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === retireUrl) throw new TypeError('offline')
        return new Response('{}', { status: 202 })
      }))
      const [sent] = sentRequests(vi.mocked(fetch))
      fireEvent.click(screen.getByRole('button', { name: /^back$/i }))
      await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input) === retireUrl)).toBe(true))
      cleanup()
      const online = vi.fn(async () => new Response('{"contractVersion":2}', { status: 202 }))
      vi.stubGlobal('fetch', online)
      render(<SignupPage />)
      await waitFor(() => expect(online).toHaveBeenCalledWith(retireUrl, expect.objectContaining({
        body: JSON.stringify({ contractVersion: 2, email: 'first@example.test', requestId: sent.requestId }),
      })))
      await waitFor(() => expect(Object.keys(localStorage).filter(key => key.startsWith('silentsuite-signup-link-retirement:'))).toEqual([]))
    })

    it('keeps another tab\'s pending retirement when one is acknowledged, and drops expired or malformed ones unsent', async () => {
      const other = '7823121e-8f4a-45ac-a217-82ba93209ca2'
      const expired = '2b1f0c9e-3d4a-4e5b-8c6d-7e8f9a0b1c2d'
      localStorage.setItem(`silentsuite-signup-link-retirement:${requestId}`, JSON.stringify({ email: 'a@example.test', requestId, expiresAt: Date.now() + 60_000 }))
      localStorage.setItem(`silentsuite-signup-link-retirement:${expired}`, JSON.stringify({ email: 'old@example.test', requestId: expired, expiresAt: Date.now() - 1 }))
      const malformed = ['5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f', '6d7e8f9a-0b1c-4d2e-9f3a-4b5c6d7e8f9a']
      localStorage.setItem(`silentsuite-signup-link-retirement:${malformed[0]}`, `{"email":"x@example.test","requestId":"${malformed[0]}","expiresAt":1e400}`)
      localStorage.setItem(`silentsuite-signup-link-retirement:${malformed[1]}`, JSON.stringify({ email: '', requestId: malformed[1], expiresAt: Date.now() + 60_000 }))
      const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body))
        if (body.requestId === requestId) {
          // Another tab records its own pending retirement meanwhile.
          localStorage.setItem(`silentsuite-signup-link-retirement:${other}`, JSON.stringify({ email: 'b@example.test', requestId: other, expiresAt: Date.now() + 60_000 }))
        }
        return new Response('{"contractVersion":2}', { status: 202 })
      })
      vi.stubGlobal('fetch', fetchMock)
      render(<SignupPage />)
      await waitFor(() => expect(localStorage.getItem(`silentsuite-signup-link-retirement:${requestId}`)).toBeNull())
      expect(localStorage.getItem(`silentsuite-signup-link-retirement:${other}`)).not.toBeNull()
      expect(localStorage.getItem(`silentsuite-signup-link-retirement:${expired}`)).toBeNull()
      const retired = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).requestId)
      for (const id of [expired, ...malformed]) {
        expect(retired).not.toContain(id)
        expect(localStorage.getItem(`silentsuite-signup-link-retirement:${id}`)).toBeNull()
      }
    })

    it('keeps a live pending retirement when its last attempt fails after the page closes', async () => {
      const key = `silentsuite-signup-link-retirement:${requestId}`
      // A fixed clock keeps the link one second from expiry however slow the runner is.
      const start = Date.now()
      const now = vi.spyOn(Date, 'now').mockReturnValue(start)
      try {
        localStorage.setItem(key, JSON.stringify({ email: 'a@example.test', requestId, expiresAt: start + 1_000 }))
        let reject!: (error: Error) => void
        vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((_resolve, fail) => { reject = fail })))
        const { unmount } = render(<SignupPage />)
        await waitFor(() => expect(fetch).toHaveBeenCalled())
        unmount()
        await act(async () => reject(new TypeError('offline')))
        expect(localStorage.getItem(key)).not.toBeNull()
      } finally {
        now.mockRestore()
      }
    })

    it('waits as long as billing asks after a refused resend', async () => {
      let sends = 0
      const fetchMock = vi.fn(async () => {
        sends += 1
        return sends === 1
          ? new Response('{}', { status: 202 })
          : new Response(JSON.stringify(COARSE_429), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '600' } })
      })
      const start = Date.now()
      const now = vi.spyOn(Date, 'now').mockReturnValue(start)
      try {
        await submitEmail(fetchMock)
        now.mockReturnValue(start + 3 * 60_000)
        fireEvent.click(await screen.findByRole('button', { name: 'Resend email' }, { timeout: 2000 }))
        expect(await screen.findByText(/A new verification email could not be confirmed/)).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Resend email in 10:00' })).toBeDisabled()
        expect(sentRequests(fetchMock)).toHaveLength(2)
        // A reload after the refusal must not claim a link was sent or shorten the wait.
        await waitFor(() => expect(window.history.state.silentsuiteSignup.request).toBeUndefined())
        cleanup()
        render(<SignupPage />)
        expect(await screen.findByRole('heading', { name: 'Continue your signup safely' })).toBeInTheDocument()
        expect(screen.queryByRole('region', { name: 'Email verification' })).not.toBeInTheDocument()
        expect(sentRequests(fetchMock)).toHaveLength(2)
      } finally {
        now.mockRestore()
      }
    })

    it('keeps the waiting screen after a reload while the same request is unexpired, and resumes the cooldown', async () => {
      const fetchMock = vi.fn(async () => new Response('{}', { status: 202 }))
      const start = Date.now()
      const now = vi.spyOn(Date, 'now').mockReturnValue(start)
      try {
        await submitEmail(fetchMock)
        now.mockReturnValue(start + 60_000)
        cleanup()
        render(<SignupPage />)
        const panel = await screen.findByRole('region', { name: 'Email verification' })
        expect(panel).toHaveTextContent('We sent a link to first@example.test.')
        expect(screen.getByRole('button', { name: 'Resend email in 2:00' })).toBeDisabled()
        expect(screen.queryByRole('heading', { name: 'Continue your signup safely' })).not.toBeInTheDocument()
        expect(screen.queryByText(/Your password and email verification were not saved/)).not.toBeInTheDocument()
        // A reload sends nothing; the original link stays the only one.
        expect(sentRequests(fetchMock)).toHaveLength(1)

        now.mockReturnValue(start + 3 * 60_000)
        fireEvent.click(await screen.findByRole('button', { name: 'Resend email' }, { timeout: 2000 }))
        await waitFor(() => expect(sentRequests(fetchMock)).toHaveLength(2))
        await screen.findByRole('button', { name: 'Resend email in 3:00' })
        // A reload after a resend names the replacement request.
        cleanup()
        render(<SignupPage />)
        expect(await screen.findByRole('region', { name: 'Email verification' })).toHaveTextContent('We sent a link to first@example.test.')
        expect(window.history.state.silentsuiteSignup.request).toBe(sentRequests(fetchMock)[1].requestId)
        expect(sentRequests(fetchMock)).toHaveLength(2)
      } finally {
        now.mockRestore()
      }
    })

    it.each([
      ['expired', () => vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000)],
      ['started setup', () => { sessionStorage.setItem(`silentsuiteSignup:${window.history.state.silentsuiteSignup.journey}`, 'setup'); return null }],
    ] as const)('shows recovery after a reload when the waiting request is %s', async (_case, change) => {
      const fetchMock = vi.fn(async () => new Response('{}', { status: 202 }))
      let clock: { mockRestore: () => void } | null = null
      try {
        await submitEmail(fetchMock)
        clock = change()
        cleanup()
        render(<SignupPage />)
        expect(await screen.findByRole('heading', { name: 'Continue your signup safely' })).toBeInTheDocument()
        expect(screen.queryByRole('region', { name: 'Email verification' })).not.toBeInTheDocument()
        expect(sentRequests(fetchMock)).toHaveLength(1)
      } finally {
        clock?.mockRestore()
      }
    })
  })

  describe('a link opened where this browser does not know the signup', () => {
    const consumeUrl = 'https://billing.test/auth/signup-email-verifications/v2/consume'
    const consumeCalls = () => vi.mocked(fetch).mock.calls
      .filter(([input]) => String(input) === consumeUrl)
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as { email: string; token: string })
    const verified = () => new Response(JSON.stringify({ contractVersion: 2, emailOwnershipToken: ownershipToken, expiresAt: '2026-08-11T12:05:00Z' }))
    function stubBilling(consume: (body: { email: string }) => Response | Promise<Response>) {
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === consumeUrl) return consume(JSON.parse(String(init?.body)))
        if (url.endsWith('/auth/offers/v2')) return new Response(JSON.stringify(offer))
        if (url.endsWith('/auth/signup-email-verifications/v2')) return new Response('{}', { status: 202 })
        return new Response('{}', { status: 404 })
      }))
    }
    async function typeAddress(email: string) {
      fireEvent.change(await screen.findByLabelText(/^email$/i), { target: { value: email } })
      fireEvent.click(screen.getByRole('button', { name: /^continue$/i }))
    }

    it('spends nothing on load, then continues with the address the person types', async () => {
      stubBilling(() => verified())
      window.history.replaceState({}, '', `/signup?token=link-token&request_id=${requestId}`)
      render(<StrictMode><SignupPage /></StrictMode>)
      expect(await screen.findByRole('heading', { name: 'Confirm your email address' })).toBeInTheDocument()
      expect(screen.getByText("Didn't start signing up for SilentSuite? Close this page. Nothing has been created.")).toBeInTheDocument()
      expect(fetch).not.toHaveBeenCalled()
      expect(window.location.search).not.toContain('link-token')
      expect(JSON.stringify([localStorage, sessionStorage, window.history.state])).not.toContain('link-token')
      fireEvent.click(screen.getByRole('checkbox', { name: 'Keep me signed in on this device' }))
      await typeAddress(' Phone@Example.test ')
      expect(await screen.findByRole('heading', { name: 'Choose your password' })).toBeInTheDocument()
      expect(consumeCalls()).toEqual([{ contractVersion: 2, email: 'phone@example.test', token: 'link-token' }])
      const offerCall = vi.mocked(fetch).mock.calls.find(([input]) => String(input).endsWith('/auth/offers/v2'))!
      expect(JSON.parse(String(offerCall[1]?.body))).toMatchObject({ email: 'phone@example.test', requestId })
      expect(authState.prepareSignupDraft).toHaveBeenCalledWith('phone@example.test', false, true)
    })

    it('refuses without saying why, lets the person try another address, and spends nothing on a mismatch', async () => {
      stubBilling(({ email }) => email === 'right@example.test' ? verified() : new Response('{}', { status: 400 }))
      window.history.replaceState({}, '', `/signup?token=link-token&request_id=${requestId}`)
      render(<SignupPage />)
      await typeAddress('wrong@example.test')
      expect(await screen.findByRole('heading', { name: "This link can't be used" })).toBeInTheDocument()
      expect(screen.getByRole('alert')).toHaveTextContent("Either the address doesn't match the one this link was sent to, or the link has run out. A link works for 15 minutes, only once, and only the newest link you asked for works.")
      expect(screen.getByRole('button', { name: 'Send a new link to wrong@example.test' })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Try another address' }))
      await typeAddress('right@example.test')
      expect(await screen.findByRole('heading', { name: 'Choose your password' })).toBeInTheDocument()
      expect(consumeCalls().map(call => call.email)).toEqual(['wrong@example.test', 'right@example.test'])
    })

    it('sends a new link to the typed address and waits for it in this browser', async () => {
      stubBilling(() => new Response('{}', { status: 400 }))
      window.history.replaceState({}, '', `/signup?token=link-token&request_id=${requestId}`)
      render(<SignupPage />)
      await typeAddress('late@example.test')
      fireEvent.click(await screen.findByRole('button', { name: 'Send a new link to late@example.test' }))
      await screen.findByText(/Check your email and open/)
      const send = vi.mocked(fetch).mock.calls.find(([input]) => String(input).endsWith('/auth/signup-email-verifications/v2'))!
      const body = JSON.parse(String(send[1]?.body))
      // The link's request may carry an invitation this browser cannot see; Billing decides.
      expect(body).toEqual({ contractVersion: 2, email: 'late@example.test', requestId })
    })

    it('stays on the restart path on a self-hosted installation', async () => {
      selfHosted.value = true
      vi.stubGlobal('fetch', vi.fn())
      window.history.replaceState({}, '', `/signup?token=link-token&request_id=${requestId}`)
      render(<SignupPage />)
      expect(await screen.findByRole('alert')).toHaveTextContent("This link can't be used.")
      expect(screen.queryByRole('heading', { name: 'Confirm your email address' })).not.toBeInTheDocument()
      expect(fetch).not.toHaveBeenCalled()
    })

    it('retries after a connection failure with the same address and link', async () => {
      let attempts = 0
      stubBilling(() => { attempts += 1; if (attempts === 1) throw new TypeError('offline'); return verified() })
      window.history.replaceState({}, '', `/signup?token=link-token&request_id=${requestId}`)
      render(<SignupPage />)
      await typeAddress('flaky@example.test')
      expect(await screen.findByText("Couldn't reach SilentSuite. Check your connection and try again.")).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
      expect(await screen.findByRole('heading', { name: 'Choose your password' })).toBeInTheDocument()
      expect(consumeCalls()).toEqual([
        { contractVersion: 2, email: 'flaky@example.test', token: 'link-token' },
        { contractVersion: 2, email: 'flaky@example.test', token: 'link-token' },
      ])
    })

    it('uses the address this browser saved even when its own clock calls the link expired, and says the link ran out', async () => {
      localStorage.setItem('silentsuite-signup-email-proof', JSON.stringify({
        [requestId]: { email: 'saved@example.test', requestId, wantsProductUpdates: false, rememberDevice: false, returnTo: null, expiresAt: Date.now() - 1_000 },
      }))
      stubBilling(() => new Response('{}', { status: 400 }))
      window.history.replaceState({}, '', `/signup?token=link-token&request_id=${requestId}`)
      render(<SignupPage />)
      expect(await screen.findByRole('heading', { name: 'This link has run out' })).toBeInTheDocument()
      expect(screen.getByRole('alert')).toHaveTextContent('A link works for 15 minutes, only once, and only the newest link you asked for works. Send yourself a new one to carry on.')
      expect(screen.queryByRole('button', { name: 'Try another address' })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Send a new link to saved@example.test' })).toBeInTheDocument()
      expect(consumeCalls()).toEqual([{ contractVersion: 2, email: 'saved@example.test', token: 'link-token' }])
    })
  })
})
