import { useEffect, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import PendingPaymentPage from '../page'
// The route wrapper takes no props; the signup funnel mounts this component
// directly with `onReleased`, so the release callback is proven on it.
import PendingPaymentRecovery from '../payment-recovery'

vi.hoisted(() => {
  process.env.NEXT_PUBLIC_BTCPAY_CHECKOUT_ENABLED = 'true'
  process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY = 'pk_test_recovery'
})

const paymentSessionToken = 'A'.repeat(43)
const paymentSessionRequestKey = '5fd4d86d-34de-4b82-9a66-9598ddf6e02f'
const authState = {
  completeSignup: vi.fn(),
  createEtebaseAccount: vi.fn(),
  finalizePaidSignup: vi.fn(),
  prepareSignupDraft: vi.fn(),
  startAnnualSignupPayment: vi.fn(),
  clearPendingSignupPaymentRecovery: vi.fn(),
  saveSignupStateForRedirect: vi.fn(),
  restoreSignupStateFromRedirect: vi.fn(),
  pendingSignup: null as any,
}

vi.mock('@/app/stores/use-auth-store', () => {
  function useAuthStore<T>(selector: (state: typeof authState) => T): T { return selector(authState) }
  useAuthStore.getState = () => authState
  return { useAuthStore }
})
// Render the real StripePaymentForm; replace only the external Stripe SDK.
vi.mock('@stripe/stripe-js/pure', () => {
  const loadStripe = Object.assign(vi.fn(async () => ({})), { setLoadParameters: vi.fn() })
  return { loadStripe }
})
vi.mock('@stripe/react-stripe-js', () => ({
  Elements: ({ children }: { children: ReactNode }) => <div data-testid="stripe-elements">{children}</div>,
  PaymentElement: ({ onReady }: { onReady: () => void }) => {
    useEffect(() => { onReady() }, [])
    return <input aria-label="Card details" defaultValue="" />
  },
  useStripe: () => ({}), useElements: () => ({}),
}))
vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }))
vi.mock('@/app/lib/config', () => ({ BILLING_API_URL: 'https://billing.test', ETEBASE_SERVER_URL: 'https://server.silentsuite.io' }))
vi.mock('@/app/lib/signup-return', () => ({ normalizeSignupReturnTo: (value: string | null) => value }))
vi.mock('next/link', () => ({ default: ({ href, children, ...props }: { href: string; children: ReactNode }) => <a href={href} {...props}>{children}</a> }))
const recordSignupStep = vi.hoisted(() => vi.fn())
const trackInPageCheckoutReturned = vi.hoisted(() => vi.fn())
vi.mock('../../commercial-funnel-analytics', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../commercial-funnel-analytics')>(),
  createSignupStepRecorder: () => recordSignupStep,
  trackInPageCheckoutReturned,
}))
vi.mock('../../components/step-create-vault', () => ({
  StepCreateVault: ({ onComplete }: { onComplete: () => void }) => <button type="button" data-testid="step-create-vault" onClick={onComplete}>Complete vault</button>,
}))
vi.mock('../../components/step-create-paid-account', () => ({
  StepCreatePaidAccount: ({ email, onNext }: { email: string; onNext: (data: { password: string; confirmPassword: string }) => Promise<void> }) => (
    <div data-testid="step-create-paid-account">
      <span>{email}</span>
      <button type="button" onClick={() => { void onNext({ password: 'RestoredPassword1', confirmPassword: 'RestoredPassword1' }) }}>
        Complete restored account
      </button>
    </div>
  ),
}))

function anonymousRecoverySignup(overrides: Record<string, unknown> = {}) {
  return {
    email: 'customer@example.test',
    billingContractVersion: 2,
    paymentMethod: 'btcpay',
    paymentSessionToken,
    paymentSessionRequestKey,
    ...overrides,
  }
}

const recoveryBody = { contractVersion: 2, email: 'customer@example.test', requestKey: paymentSessionRequestKey, recoverySecret: paymentSessionToken, switchingProfile: 'v1' }
const REDIRECT_STATE_KEY = 'silentsuite-signup-redirect-state'
// `current` for a never-dispatched signup: open, no payable continuation. The
// client escalates to `reconcile` for exactly this shape.
const openWithoutContinuation = (provider: 'stripe' | 'btcpay') => ({ contractVersion: 2, state: 'open', flow: { provider, status: 'provider_pending' } })
// T6.2 release receipt: Billing closed the never-dispatched signup at the
// 8-hour deadline. No provider object exists, so `providerObjectId` is null.
const undispatchedRelease = (provider: 'stripe' | 'btcpay') => ({ contractVersion: 2, state: 'released', flow: { provider, status: 'reconciliation_required' }, release: { requestKey: paymentSessionRequestKey, provider, providerObjectId: null } })
// C1 W2 fixed wait copy and both 429 wire bodies (fine Problem, coarse plugin Error).
const COOLDOWN_2 = 'Too many attempts. Wait 2 minutes, then retry cancellation. This payment is still active; do not start another payment.'
const FINE_429 = { type: 'https://api.silentsuite.io/errors/rate-limit-exceeded', title: 'Too Many Requests', status: 429, detail: 'Rate limit exceeded for recovery:secret-session' }
const COARSE_429 = { statusCode: 429, error: 'Too Many Requests', message: 'Rate limit exceeded, retry in 1 minute' }
const tooManyCancels = (body: unknown) => new Response(JSON.stringify(body), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '120' } })
const dialogAlert = () => screen.getByRole('dialog').querySelector('[role="alert"]')?.textContent ?? null
const cancelControl = () => screen.getByRole('button', { name: /^(Retry cancellation|Cancel and go back)$/ })
const UNKNOWN_TITLE = 'Payment release not confirmed'
const RELEASED_TITLE = 'Verify email to choose a payment method'

function persistedRedirectSignup(overrides: Record<string, unknown> = {}) {
  return anonymousRecoverySignup({
    serverUrl: 'https://server.silentsuite.io',
    wantsProductUpdates: true,
    rememberDevice: true,
    ...overrides,
  })
}

function persistRedirectState(pendingSignup = persistedRedirectSignup(), selectedInterval: 'monthly' | 'annual' = 'annual') {
  sessionStorage.setItem(REDIRECT_STATE_KEY, JSON.stringify({ pendingSignup, selectedInterval, savedAt: Date.now() }))
}

function configureFullNavigationStore() {
  authState.pendingSignup = null
  authState.clearPendingSignupPaymentRecovery.mockImplementation(() => {})
  authState.saveSignupStateForRedirect.mockImplementation(() => {})
  authState.restoreSignupStateFromRedirect.mockImplementation(() => {
    const raw = sessionStorage.getItem(REDIRECT_STATE_KEY)
    if (!raw) return null
    sessionStorage.removeItem(REDIRECT_STATE_KEY)
    const restored = JSON.parse(raw) as { pendingSignup: typeof authState.pendingSignup; selectedInterval: 'monthly' | 'annual'; savedAt: number }
    authState.pendingSignup = restored.pendingSignup
    return restored
  })
}

describe('PendingPaymentPage anonymous payment-session recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    configureFullNavigationStore()
    authState.pendingSignup = anonymousRecoverySignup()
    vi.stubGlobal('location', { href: 'https://app.silentsuite.io/signup/pending-payment' })
  })

  it('Stripe recovery must not claim Bitcoin settlement', async () => {
    authState.pendingSignup = anonymousRecoverySignup({ paymentMethod: 'stripe' })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ contractVersion: 2, state: 'confirmed', flow: { provider: 'stripe', status: 'provider_confirmed' } }))))
    render(<PendingPaymentPage />)
    await screen.findByTestId('step-create-paid-account')
    expect(screen.queryByText('cryptocurrency payment settled')).not.toBeInTheDocument()
    // Inline on /signup after a refresh, this confirmation is where the checkout finishes.
    expect(trackInPageCheckoutReturned).toHaveBeenCalledWith('stripe')
  })
  it('stale local invoice must not establish available invoice', async () => {
    sessionStorage.setItem('silentsuite-pending-crypto-invoice', 'stale-unbound-invoice')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ contractVersion: 2, state: 'open', flow: { provider: 'btcpay', status: 'provider_pending' } }))))
    render(<PendingPaymentPage />)
    await screen.findByRole('button', { name: 'Back' })
    expect(screen.queryByText(/Your invoice is available/)).not.toBeInTheDocument()
  })
  it.each([null, 'provider_pending', 'unrecognized'])('never claims settlement without invoice evidence (%s)', async (status) => {
    if (!status) authState.pendingSignup = null
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ contractVersion: 2, state: 'open', flow: { provider: 'btcpay', status } }))))
    render(<PendingPaymentPage />)
    await waitFor(() => expect(screen.queryByText('Checking current payment...')).not.toBeInTheDocument())
    expect(screen.queryByText(/Waiting for BTCPay settlement|webhook activates|check your email to continue/i)).not.toBeInTheDocument()
    // Without a capability Back is a plain link; with one it opens the cancellation decision.
    expect(screen.getByRole(status ? 'button' : 'link', { name: 'Back' })).toBeVisible()
    expect(screen.getByRole('link', { name: 'Problems with payment?' })).toHaveAttribute('href', 'mailto:support@silentsuite.io')
    expect(screen.queryByText(/Recover pending payment|Reload this payment recovery|Check payment status|Keep this payment/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /start a new invoice|cancel and start/i })).not.toBeInTheDocument()
  })

  it('uses only the anonymous current then reconcile recovery siblings with capability-only credentials', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ contractVersion: 2, state: 'open', flow: { provider: 'btcpay', status: 'provider_pending' } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ contractVersion: 2, state: 'open', flow: { provider: 'btcpay', status: 'provider_pending' } }), { status: 200 })))

    render(<PendingPaymentPage />)

    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    expect(fetch).toHaveBeenNthCalledWith(1, 'https://billing.test/auth/signup/payment-session/v2/current', expect.objectContaining({ method: 'POST', credentials: 'omit', body: JSON.stringify(recoveryBody) }))
    expect(fetch).toHaveBeenNthCalledWith(2, 'https://billing.test/auth/signup/payment-session/v2/reconcile', expect.objectContaining({ method: 'POST', credentials: 'omit', body: JSON.stringify(recoveryBody) }))
    expect(String((fetch as ReturnType<typeof vi.fn>).mock.calls[0][0])).not.toContain('/subscription/')
    expect(screen.queryByRole('button', { name: /cancel and start another invoice/i })).not.toBeInTheDocument()
  })

  it('fails closed for 404 and 401 recovery responses without releasing local recovery or calling authenticated subscription endpoints', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'not found', type: 'not-found' }), { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'unauthorized', type: 'authentication-failed' }), { status: 401 })))

    render(<PendingPaymentPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    expect(authState.clearPendingSignupPaymentRecovery).not.toHaveBeenCalled()
    for (const [url] of (fetch as ReturnType<typeof vi.fn>).mock.calls) expect(String(url)).not.toContain('/subscription/')
  })

  it('retains exact recovery after generic closed, which is not a release receipt', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ contractVersion: 2, state: 'closed', flow: null }))))
    render(<PendingPaymentPage />)
    expect(await screen.findByRole('heading', { name: /payment release not confirmed/i })).toBeVisible()
    expect(authState.clearPendingSignupPaymentRecovery).not.toHaveBeenCalled()
    expect(authState.pendingSignup.paymentSessionToken).toBe(paymentSessionToken)
    expect(screen.queryByRole('button', { name: /new invoice/i })).not.toBeInTheDocument()
  })

  it.each(['btcpay', 'stripe'] as const)('a released %s reconcile after open-without-continuation clears recovery, calls onReleased and never renders unknown', async provider => {
    const pending = anonymousRecoverySignup({ paymentMethod: provider })
    authState.pendingSignup = pending
    authState.clearPendingSignupPaymentRecovery.mockImplementation(() => { authState.pendingSignup = { ...pending, paymentSessionToken: undefined, paymentSessionRequestKey: undefined } })
    const onReleased = vi.fn()
    const routes: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const route = String(url).split('/').at(-1)!
      routes.push(route)
      if (route === 'current') return new Response(JSON.stringify(openWithoutContinuation(provider)))
      if (route === 'reconcile') return new Response(JSON.stringify(undispatchedRelease(provider)))
      throw new Error(`unexpected route ${route}`)
    }))
    // Record every heading the page renders between mount and release.
    const headings: string[] = []
    const observer = new MutationObserver(() => { const h = document.querySelector('h1'); if (h) headings.push(h.textContent ?? '') })
    observer.observe(document.body, { childList: true, subtree: true, characterData: true })
    try {
      render(<PendingPaymentRecovery onReleased={onReleased} />)
      expect(await screen.findByRole('heading', { name: RELEASED_TITLE })).toBeVisible()
    } finally { observer.disconnect() }
    expect(routes).toEqual(['current', 'reconcile'])
    expect(headings).toContain(RELEASED_TITLE)
    expect(headings).not.toContain(UNKNOWN_TITLE)
    expect(headings.every(h => h === 'Checking checkout status' || h === RELEASED_TITLE)).toBe(true)
    expect(screen.queryByText(UNKNOWN_TITLE)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /check again|retry/i })).not.toBeInTheDocument()
    expect(authState.clearPendingSignupPaymentRecovery).toHaveBeenCalledTimes(1)
    expect(authState.clearPendingSignupPaymentRecovery).toHaveBeenCalledWith({ email: pending.email, requestKey: paymentSessionRequestKey, recoverySecret: paymentSessionToken })
    expect(authState.pendingSignup.paymentSessionToken).toBeUndefined()
    await waitFor(() => expect(onReleased).toHaveBeenCalledTimes(1))
    // The release ends the capability; nothing restarts a payment on its own.
    expect(authState.startAnnualSignupPayment).not.toHaveBeenCalled()
    expect(authState.prepareSignupDraft).not.toHaveBeenCalled()
    expect(screen.getByRole('link', { name: 'Verify email again' })).toHaveAttribute('href', '/signup')
    // The release can follow an expired offer as well, so the copy names no cause.
    expect(screen.getByText('Payment cancelled. Please verify your email again to continue.')).toBeVisible()
    expect(screen.queryByText(/expired/i)).not.toBeInTheDocument()
  })

  it('a released reconcile for another request key is rejected and does not call onReleased', async () => {
    const pending = anonymousRecoverySignup()
    authState.pendingSignup = pending
    const onReleased = vi.fn()
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(String(url).endsWith('/reconcile')
      ? { ...undispatchedRelease('btcpay'), release: { ...undispatchedRelease('btcpay').release, requestKey: '6fd4d86d-34de-4b82-9a66-9598ddf6e02f' } }
      : openWithoutContinuation('btcpay')))))
    render(<PendingPaymentRecovery onReleased={onReleased} />)
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument()
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(onReleased).not.toHaveBeenCalled()
    expect(authState.clearPendingSignupPaymentRecovery).not.toHaveBeenCalled()
    expect(authState.pendingSignup.paymentSessionToken).toBe(paymentSessionToken)
    expect(screen.queryByRole('heading', { name: RELEASED_TITLE })).not.toBeInTheDocument()
  })

  it.each([
    ['btcpay', null],
    ['stripe', null],
    ['btcpay', 'cancelled'],
    ['stripe', 'expired'],
  ] as const)('a generic closed %s reconcile (flow %s) after open-without-continuation stays conservative and does not call onReleased', async (provider, flowStatus) => {
    const pending = anonymousRecoverySignup({ paymentMethod: provider })
    authState.pendingSignup = pending
    const onReleased = vi.fn()
    const routes: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const route = String(url).split('/').at(-1)!
      routes.push(route)
      return new Response(JSON.stringify(route === 'current'
        ? openWithoutContinuation(provider)
        : { contractVersion: 2, state: 'closed', flow: flowStatus === null ? null : { provider, status: flowStatus } }))
    }))
    render(<PendingPaymentRecovery onReleased={onReleased} />)
    expect(await screen.findByRole('heading', { name: UNKNOWN_TITLE })).toBeVisible()
    expect(routes).toEqual(['current', 'reconcile'])
    expect(onReleased).not.toHaveBeenCalled()
    expect(authState.clearPendingSignupPaymentRecovery).not.toHaveBeenCalled()
    expect(authState.pendingSignup).toBe(pending)
    expect(authState.pendingSignup.paymentSessionToken).toBe(paymentSessionToken)
    expect(screen.queryByRole('heading', { name: RELEASED_TITLE })).not.toBeInTheDocument()
    expect(screen.queryByText(/Payment cancelled/)).not.toBeInTheDocument()
    // The same capability can be re-checked; nothing offers a new payment.
    expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: /new invoice|start another|cancel and start/i })).not.toBeInTheDocument()
    expect(authState.startAnnualSignupPayment).not.toHaveBeenCalled()
    expect(authState.prepareSignupDraft).not.toHaveBeenCalled()
  })


  it('routes an authoritative confirmed recovery into the account continuation without polling invoice or authenticated endpoints', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ contractVersion: 2, state: 'confirmed', flow: { provider: 'btcpay', status: 'provider_confirmed' } }), { status: 200 })))

    render(<PendingPaymentPage />)

    expect(await screen.findByTestId('step-create-paid-account')).toBeInTheDocument()
    expect(authState.clearPendingSignupPaymentRecovery).not.toHaveBeenCalled()
    for (const [url] of (fetch as ReturnType<typeof vi.fn>).mock.calls) {
      expect(String(url)).not.toContain('/subscription/')
      expect(String(url)).not.toContain('/crypto/invoice/')
    }
  })

  it('Back opens the Bitcoin cancellation decision without issuing a cancel request, and Stay resumes', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ contractVersion: 2, state: 'open', flow: { provider: 'btcpay', status: 'provider_pending' } }))))
    render(<PendingPaymentPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Back' }))
    const dialog = screen.getByRole('dialog', { name: 'Cancel this cryptocurrency payment?' })
    expect(dialog).toHaveTextContent('Only continue if you haven’t sent cryptocurrency for this payment. This checkout will be cancelled. Do not send Bitcoin, Lightning or Monero to its old payment details.')
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel and go back' })).toBeEnabled()
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith('/cancel'))).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Stay' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Back' })).toBeVisible()
  })

  it('the Back dialog takes focus, hides the page behind it, and Escape dismisses it without a cancel request', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ contractVersion: 2, state: 'open', flow: { provider: 'btcpay', status: 'provider_pending' } }))))
    render(<PendingPaymentPage />)
    const back = await screen.findByRole('button', { name: 'Back' })
    fireEvent.click(back)
    const dialog = screen.getByRole('dialog', { name: 'Cancel this cryptocurrency payment?' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Stay' })).toHaveFocus())
    expect(dialog).toHaveAttribute('aria-modal', 'true')
    // The page behind the dialog is inert: its Back control is no longer accessible.
    expect(screen.queryByRole('button', { name: 'Back' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Problems with payment?' })).not.toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Back' })).toBeVisible()
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith('/cancel'))).toBe(false)
  })

  it('confirming Back sends the affirmative no-funds acknowledgement and shows cancelled only on an exact release', async () => {
    const pending = anonymousRecoverySignup()
    authState.pendingSignup = pending
    authState.clearPendingSignupPaymentRecovery.mockImplementation(() => { authState.pendingSignup = { ...pending, paymentSessionToken: undefined, paymentSessionRequestKey: undefined } })
    const bodies: Record<string, unknown>[] = []
    let releaseResponse: () => Response = () => new Response(JSON.stringify({ contractVersion: 2, state: 'open', flow: { provider: 'btcpay', status: 'provider_pending' } }))
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/cancel')) { bodies.push(JSON.parse(String(init?.body))); return releaseResponse() }
      return new Response(JSON.stringify({ contractVersion: 2, state: 'open', flow: { provider: 'btcpay', status: 'provider_pending' } }))
    }))
    render(<PendingPaymentPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Back' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel and go back' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Cancellation is not confirmed yet')
    expect(bodies).toEqual([{ contractVersion: 2, email: pending.email, requestKey: paymentSessionRequestKey, recoverySecret: paymentSessionToken, switchingProfile: 'v1', confirmNoBitcoinSent: true }])
    expect(authState.clearPendingSignupPaymentRecovery).not.toHaveBeenCalled()
    expect(screen.queryByText('Payment cancelled')).not.toBeInTheDocument()
    releaseResponse = () => new Response(JSON.stringify({ contractVersion: 2, state: 'released', flow: { provider: 'btcpay', status: 'reconciliation_required' }, release: { requestKey: paymentSessionRequestKey, provider: 'btcpay', providerObjectId: 'invoice_exact' } }))
    fireEvent.click(screen.getByRole('button', { name: 'Retry cancellation' }))
    expect(await screen.findByRole('heading', { name: 'Verify email to choose a payment method' })).toBeVisible()
    expect(bodies).toHaveLength(2)
    expect(bodies[1]).toEqual(bodies[0])
    expect(authState.clearPendingSignupPaymentRecovery).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('link', { name: 'Verify email again' })).toHaveAttribute('href', '/signup')
  })


  // C1 W2, pending-recovery mount site: PaymentRecovery owns the deadline for
  // its in-memory recovery identity, so it survives Stay → Back → reopen.
  it.each([['fine Problem', FINE_429], ['coarse plugin Error', COARSE_429]] as const)('a %s 429 cooldown survives Stay and reopen, then expires without a request', async (_label, body) => {
    const cancels: Record<string, unknown>[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/cancel')) { cancels.push(JSON.parse(String(init?.body))); return tooManyCancels(body) }
      return new Response(JSON.stringify(openWithoutContinuation('btcpay')))
    }))
    render(<PendingPaymentPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Back' }))
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Cancel and go back' }))
      await waitFor(() => expect(dialogAlert()).toBe(COOLDOWN_2))
      expect(cancels).toHaveLength(1)
      expect(cancelControl()).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Stay' })).toBeEnabled()
      expect(screen.queryByText(/without cancelling/i)).not.toBeInTheDocument()
      expect(document.body).not.toHaveTextContent(/Rate limit exceeded|Too Many Requests|secret-session/)
      expect(authState.clearPendingSignupPaymentRecovery).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'Stay' }))
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      const back = await screen.findByRole('button', { name: 'Back' })
      await waitFor(() => expect(back).toBeEnabled())
      fireEvent.click(back)
      await waitFor(() => expect(dialogAlert()).toBe(COOLDOWN_2))
      expect(cancelControl()).toBeDisabled()
      fireEvent.click(cancelControl())
      expect(cancels).toHaveLength(1)
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      expect(cancelControl()).toBeDisabled()
      await act(async () => { await vi.advanceTimersByTimeAsync(61_000) })
      await waitFor(() => expect(cancelControl()).toBeEnabled())
      expect(dialogAlert()).not.toBe(COOLDOWN_2)
      expect(cancels).toHaveLength(1)
      // The next attempt costs one request and its retry-after re-establishes the cooldown.
      fireEvent.click(cancelControl())
      await waitFor(() => expect(dialogAlert()).toBe(COOLDOWN_2))
      expect(cancels).toHaveLength(2)
      expect(cancels[1]).toEqual(cancels[0])
      expect(authState.clearPendingSignupPaymentRecovery).not.toHaveBeenCalled()
      expect(screen.queryByText('Payment cancelled')).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  // B6: a deadline belongs to one recovery capability. A changed identity
  // neither inherits it nor is blocked by it.
  it('does not apply a 429 cooldown to a changed recovery capability', async () => {
    const otherKey = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
    const otherToken = 'B'.repeat(43)
    let cancelReply: () => Response = () => tooManyCancels(FINE_429)
    const cancels: Record<string, unknown>[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/cancel')) { cancels.push(JSON.parse(String(init?.body))); return cancelReply() }
      return new Response(JSON.stringify(openWithoutContinuation('btcpay')))
    }))
    const { rerender } = render(<PendingPaymentPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Back' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel and go back' }))
    await waitFor(() => expect(dialogAlert()).toBe(COOLDOWN_2))
    fireEvent.click(screen.getByRole('button', { name: 'Stay' }))
    // Stay resumes status checking for the old capability. Let that check settle
    // before the capability changes: a check discarded mid-flight by the
    // identity change leaves Back in its checking state until the next poll.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Back' })).toBeEnabled())
    authState.pendingSignup = anonymousRecoverySignup({ paymentSessionRequestKey: otherKey, paymentSessionToken: otherToken })
    rerender(<PendingPaymentPage />)
    const back = await screen.findByRole('button', { name: 'Back' })
    await waitFor(() => expect(back).toBeEnabled())
    fireEvent.click(back)
    expect(screen.getByRole('button', { name: 'Cancel and go back' })).toBeEnabled()
    expect(dialogAlert()).toBeNull()
    cancelReply = () => new Response(JSON.stringify(openWithoutContinuation('btcpay')))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel and go back' }))
    await waitFor(() => expect(cancels).toHaveLength(2))
    expect(cancels[1]).toMatchObject({ requestKey: otherKey, recoverySecret: otherToken, confirmNoBitcoinSent: true })
    await waitFor(() => expect(dialogAlert()).toBe('Cancellation is not confirmed yet. Retry cancellation or stay with this payment. Do not start another payment.'))
  })

  // C1 review CR-2, pending-recovery parent: a refusal is bound to the request
  // capability that sent it. Request A is still unresolved when the capability
  // changes and B's dialog opens; A's late 429 must neither block B nor
  // replace B's own live deadline.
  describe('late refusal for an earlier recovery capability', () => {
    const otherKey = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
    const otherToken = 'B'.repeat(43)
    const UNCONFIRMED = 'Cancellation is not confirmed yet. Retry cancellation or stay with this payment. Do not start another payment.'

    async function openReplacementWhileFirstIsPending(replacementReply: () => Response) {
      let releaseFirst!: (response: Response) => void
      const firstReply = new Promise<Response>(resolve => { releaseFirst = resolve })
      const cancels: Record<string, unknown>[] = []
      vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/cancel')) {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>
          cancels.push(body)
          return body.requestKey === paymentSessionRequestKey ? firstReply : replacementReply()
        }
        return new Response(JSON.stringify(openWithoutContinuation('btcpay')))
      }))
      const { rerender } = render(<PendingPaymentPage />)
      fireEvent.click(await screen.findByRole('button', { name: 'Back' }))
      fireEvent.click(screen.getByRole('button', { name: 'Cancel and go back' }))
      await waitFor(() => expect(cancels).toHaveLength(1))
      authState.pendingSignup = anonymousRecoverySignup({ paymentSessionRequestKey: otherKey, paymentSessionToken: otherToken })
      rerender(<PendingPaymentPage />)
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      const back = await screen.findByRole('button', { name: 'Back' })
      await waitFor(() => expect(back).toBeEnabled())
      fireEvent.click(back)
      expect(screen.getByRole('button', { name: 'Cancel and go back' })).toBeEnabled()
      expect(dialogAlert()).toBeNull()
      // Settles the first request and gives its rejection time to propagate.
      const settleFirst = (response: Response) => act(async () => {
        releaseFirst(response)
        await new Promise(resolve => setTimeout(resolve, 50))
      })
      return { cancels, settleFirst }
    }

    it('does not block the replacement capability with the earlier capability\'s late 429', async () => {
      const { cancels, settleFirst } = await openReplacementWhileFirstIsPending(() => new Response(JSON.stringify(openWithoutContinuation('btcpay'))))
      await settleFirst(tooManyCancels(FINE_429))
      expect(dialogAlert()).toBeNull()
      expect(screen.getByRole('button', { name: 'Cancel and go back' })).toBeEnabled()
      fireEvent.click(screen.getByRole('button', { name: 'Cancel and go back' }))
      await waitFor(() => expect(cancels).toHaveLength(2))
      expect(cancels[1]).toMatchObject({ requestKey: otherKey, recoverySecret: otherToken, confirmNoBitcoinSent: true })
      await waitFor(() => expect(dialogAlert()).toBe(UNCONFIRMED))
      expect(authState.clearPendingSignupPaymentRecovery).not.toHaveBeenCalled()
    })

    it('keeps the replacement capability\'s own deadline when the earlier capability\'s late 429 arrives', async () => {
      const { cancels, settleFirst } = await openReplacementWhileFirstIsPending(() => tooManyCancels(FINE_429))
      fireEvent.click(screen.getByRole('button', { name: 'Cancel and go back' }))
      await waitFor(() => expect(dialogAlert()).toBe(COOLDOWN_2))
      expect(cancels).toHaveLength(2)
      await settleFirst(new Response(JSON.stringify(COARSE_429), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '600' } }))
      expect(dialogAlert()).toBe(COOLDOWN_2)
      expect(cancelControl()).toBeDisabled()
      // The replacement's own deadline also survives Stay → reopen.
      fireEvent.click(screen.getByRole('button', { name: 'Stay' }))
      const back = await screen.findByRole('button', { name: 'Back' })
      await waitFor(() => expect(back).toBeEnabled())
      fireEvent.click(back)
      await waitFor(() => expect(dialogAlert()).toBe(COOLDOWN_2))
      expect(document.body).not.toHaveTextContent(/Wait 10 minutes/)
      expect(cancels).toHaveLength(2)
      expect(authState.clearPendingSignupPaymentRecovery).not.toHaveBeenCalled()
    })
  })

  it('restores the exact payable Bitcoin continuation without creating or reconciling another invoice', async () => {
    const pending = anonymousRecoverySignup()
    authState.pendingSignup = pending
    const disclosure = { kind: 'prepaid', annualAmountMinor: 3600, firstChargeAmountMinor: 3600, renewalAmountMinor: null, monthlyEquivalentMinor: 300, currency: 'EUR', trialEndsAt: null, firstChargeAt: null, cancelBy: null, cancelByInclusive: false, autoRenew: false, prepaid: true, refundWindowDays: 30, bonusDays: 0, periodEndRule: 'confirmation_plus_1_utc_calendar_year', renewalAt: null, entitlementEndsAt: null }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ contractVersion: 2, state: 'open', flow: { provider: 'btcpay', status: 'provider_pending' }, continuation: { referralDays: 30, requestKey: pending.paymentSessionRequestKey, provider: 'btcpay', providerObjectId: 'invoice_exact', checkoutUrl: 'https://btcpay.silentsuite.io/i/exact', disclosure } }))))
    render(<PendingPaymentPage />)
    expect(await screen.findByRole('link', { name: 'Continue this cryptocurrency payment' })).toHaveAttribute('href', 'https://btcpay.silentsuite.io/i/exact')
    expect(screen.getByText(/invitation adds 30 days/i)).toBeVisible()
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toEqual(['https://billing.test/auth/signup/payment-session/v2/current'])
  })

  it('does not contact any recovery or authenticated endpoint when the local capability is absent', async () => {
    authState.pendingSignup = { email: 'customer@example.test', billingContractVersion: 2 }
    vi.stubGlobal('fetch', vi.fn())

    render(<PendingPaymentPage />)

    expect(await screen.findByRole('link', { name: 'Back' })).toHaveAttribute('href', '/signup')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('restores the complete persisted v2 authority before confirmed recovery and finalizes with its original token', async () => {
    configureFullNavigationStore()
    persistRedirectState()
    let finalizedPending: Record<string, unknown> | null = null
    authState.finalizePaidSignup.mockImplementation(async () => {
      finalizedPending = { ...authState.pendingSignup }
    })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ contractVersion: 2, state: 'confirmed', flow: { provider: 'btcpay', status: 'provider_confirmed' } }), { status: 200 })))

    render(<PendingPaymentPage />)

    expect(await screen.findByTestId('step-create-paid-account')).toBeInTheDocument()
    expect(authState.restoreSignupStateFromRedirect).toHaveBeenCalledTimes(1)
    expect(sessionStorage.getItem(REDIRECT_STATE_KEY)).toBeNull()
    expect(fetch).toHaveBeenCalledWith(
      'https://billing.test/auth/signup/payment-session/v2/current',
      expect.objectContaining({ body: JSON.stringify(recoveryBody) }),
    )
    fireEvent.click(screen.getByRole('button', { name: /complete restored account/i }))
    await waitFor(() => expect(authState.finalizePaidSignup).toHaveBeenCalledTimes(1))
    expect(authState.createEtebaseAccount).toHaveBeenCalledWith('customer@example.test', 'RestoredPassword1', authState.pendingSignup?.serverUrl)
    expect(finalizedPending).toMatchObject({
      paymentSessionToken,
      paymentSessionRequestKey,
      billingContractVersion: 2,
      paymentMethod: 'btcpay',
      wantsProductUpdates: true,
      rememberDevice: true,
    })
  })

  it('records the last signup steps when a Bitcoin signup finishes on this page', async () => {
    configureFullNavigationStore()
    persistRedirectState()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ contractVersion: 2, state: 'confirmed', flow: { provider: 'btcpay', status: 'provider_confirmed' } }), { status: 200 })))

    render(<PendingPaymentPage />)

    fireEvent.click(await screen.findByRole('button', { name: /complete restored account/i }))
    await screen.findByTestId('step-create-vault')
    expect(recordSignupStep).toHaveBeenCalledWith('account_created')
    expect(recordSignupStep).not.toHaveBeenCalledWith('completed')
    fireEvent.click(screen.getByTestId('step-create-vault'))
    expect(recordSignupStep).toHaveBeenLastCalledWith('completed')
    expect(authState.completeSignup).toHaveBeenCalledTimes(1)
  })

  it('retains restored v2 authority and invoice on closed or unknown recovery', async () => {
    configureFullNavigationStore()
    persistRedirectState()
    sessionStorage.setItem('silentsuite-pending-crypto-invoice', 'retained-invoice')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ contractVersion: 2, state: 'closed', flow: null }))))
    render(<PendingPaymentPage />)
    await screen.findByRole('heading', { name: /payment release not confirmed/i })
    expect(authState.clearPendingSignupPaymentRecovery).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('silentsuite-pending-crypto-invoice')).toBe('retained-invoice')
    expect(authState.pendingSignup.paymentSessionToken).toBe(paymentSessionToken)
    expect(authState.prepareSignupDraft).not.toHaveBeenCalled()
  })


  it('keeps restored v2 authority intact while anonymous recovery remains open', async () => {
    configureFullNavigationStore()
    persistRedirectState()
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ contractVersion: 2, state: 'open', flow: { provider: 'btcpay', status: 'provider_pending' } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ contractVersion: 2, state: 'open', flow: { provider: 'btcpay', status: 'provider_pending' } }), { status: 200 })))

    render(<PendingPaymentPage />)

    expect(await screen.findByRole('button', { name: 'Back' })).toBeInTheDocument()
    expect(authState.pendingSignup).toMatchObject({
      paymentSessionToken,
      paymentSessionRequestKey,
      billingContractVersion: 2,
      paymentMethod: 'btcpay',
    })
    expect(authState.clearPendingSignupPaymentRecovery).not.toHaveBeenCalled()
    expect(sessionStorage.getItem(REDIRECT_STATE_KEY)).toBeNull()
  })

  it('continues an exact historical v1 redirect without translating it into anonymous v2 recovery', async () => {
    configureFullNavigationStore()
    const historicalToken = 'B'.repeat(43)
    persistRedirectState(persistedRedirectSignup({
      paymentSessionToken: historicalToken,
      paymentSessionRequestKey: undefined,
      paymentMethod: undefined,
      billingContractVersion: 1,
      wantsProductUpdates: false,
      rememberDevice: false,
    }), 'monthly')
    let finalizedPending: Record<string, unknown> | null = null
    authState.finalizePaidSignup.mockImplementation(async () => {
      finalizedPending = { ...authState.pendingSignup }
    })
    vi.stubGlobal('fetch', vi.fn())

    render(<PendingPaymentPage />)

    expect(await screen.findByTestId('step-create-paid-account')).toBeInTheDocument()
    expect(fetch).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /complete restored account/i }))
    await waitFor(() => expect(authState.finalizePaidSignup).toHaveBeenCalledTimes(1))
    expect(finalizedPending).toMatchObject({
      paymentSessionToken: historicalToken,
      billingContractVersion: 1,
      wantsProductUpdates: false,
      rememberDevice: false,
    })
  })
})

describe('PendingPaymentPage legacy restart links fail closed', () => {
  it.each(['link-token', 'malformed'])('does not consume %s or replace an uncertain payment via an email link', async (token) => {
    vi.clearAllMocks()
    sessionStorage.clear()
    configureFullNavigationStore()
    authState.pendingSignup = null
    vi.stubGlobal('location', { href: 'https://app.silentsuite.io/signup/pending-payment', search: `?email_verification_token=${token}` })
    vi.stubGlobal('fetch', vi.fn())
    render(<PendingPaymentPage />)
    expect(await screen.findByText(/verification link could not be matched/i)).toBeVisible()
    expect(screen.getByRole('link', { name: 'Back' })).toBeVisible()
    expect(fetch).not.toHaveBeenCalled()
    expect(authState.prepareSignupDraft).not.toHaveBeenCalled()
    expect(authState.startAnnualSignupPayment).not.toHaveBeenCalled()
  })
})

describe('PendingPaymentPage BTCPay settlement polling', () => {
  const openRecovery = () => new Response(JSON.stringify({ contractVersion: 2, state: 'open', flow: { provider: 'btcpay', status: 'provider_pending' } }), { status: 200 })
  const confirmedRecovery = () => new Response(JSON.stringify({ contractVersion: 2, state: 'confirmed', flow: { provider: 'btcpay', status: 'provider_confirmed' } }), { status: 200 })
  // Each poll issues the `current` sibling and, while open, its `reconcile` sibling.
  const REQUESTS_PER_OPEN_POLL = 2

  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    configureFullNavigationStore()
    authState.pendingSignup = anonymousRecoverySignup()
    vi.stubGlobal('location', { href: 'https://app.silentsuite.io/signup/pending-payment' })
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  async function settle() {
    await act(async () => {})
  }

  async function advance(ms: number) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  }

  it.each(['timeout', 'expired', 'invalid'] as const)('recovers the same authority after %s without restarting or over-polling', async reason => {
    const fetcher = vi.fn(async () => reason === 'timeout' ? openRecovery() : new Response(JSON.stringify({ contractVersion: 2, state: 'closed', flow: { provider: 'btcpay', status: reason } })))
    vi.stubGlobal('fetch', fetcher)
    render(<PendingPaymentPage />)
    await settle()
    if (reason === 'timeout') await advance(4 * 60_000 * 20)
    const stopped = fetcher.mock.calls.length
    await advance(16 * 60_000)
    expect(fetcher).toHaveBeenCalledTimes(stopped)
    expect(stopped).toBe(reason === 'timeout' ? 40 : 1)
    fetcher.mockImplementation(async () => confirmedRecovery())
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await settle()
    expect(screen.getByTestId('step-create-paid-account')).toBeInTheDocument()
    expect(fetcher).toHaveBeenCalledTimes(stopped + 1)
    for (const [url, init] of vi.mocked(fetch).mock.calls) {
      expect(String(url)).toMatch(/payment-session\/v2\/(current|reconcile)$/)
      expect(JSON.parse(String(init?.body))).toEqual(recoveryBody)
    }
    expect(authState.startAnnualSignupPayment).not.toHaveBeenCalled()
  })

  it('re-polls the anonymous recovery sibling while the invoice stays open', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => openRecovery()))
    render(<PendingPaymentPage />)
    await settle()

    expect(fetch).toHaveBeenCalledTimes(REQUESTS_PER_OPEN_POLL)
    expect(screen.getByRole('button', { name: 'Back' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /check|retry/i })).not.toBeInTheDocument()

    await advance(4 * 60_000)
    expect(fetch).toHaveBeenCalledTimes(REQUESTS_PER_OPEN_POLL * 2)

    await advance(4 * 60_000)
    expect(fetch).toHaveBeenCalledTimes(REQUESTS_PER_OPEN_POLL * 3)
  })

  it('stops polling as soon as settlement confirms and routes into the account step', async () => {
    const fetchMock = vi.fn(async () => openRecovery())
    vi.stubGlobal('fetch', fetchMock)
    render(<PendingPaymentPage />)
    await settle()
    await advance(4 * 60_000)

    fetchMock.mockImplementation(async () => confirmedRecovery())
    await advance(4 * 60_000)
    expect(screen.getByTestId('step-create-paid-account')).toBeInTheDocument()

    const callsAtSettlement = fetchMock.mock.calls.length
    await advance(120_000)
    expect(fetchMock).toHaveBeenCalledTimes(callsAtSettlement)
  })

  const disclosure = { kind: 'prepaid', annualAmountMinor: 3600, firstChargeAmountMinor: 3600, renewalAmountMinor: null, monthlyEquivalentMinor: 300, currency: 'EUR', trialEndsAt: null, firstChargeAt: null, cancelBy: null, cancelByInclusive: false, autoRenew: false, prepaid: true, refundWindowDays: 30, bonusDays: 0, periodEndRule: 'confirmation_plus_1_utc_calendar_year', renewalAt: null, entitlementEndsAt: null }
  const payableRecovery = (provider: 'stripe' | 'btcpay') => new Response(JSON.stringify({ contractVersion: 2, state: 'open', flow: { provider, status: 'provider_pending' }, continuation: {
    requestKey: paymentSessionRequestKey, provider, providerObjectId: 'exact_payment',
    ...(provider === 'stripe' ? { clientSecret: 'pi_exact_secret_test', disclosure: { ...disclosure, kind: 'charge_now', autoRenew: true, prepaid: false, renewalAmountMinor: 3600 } }
      : { checkoutUrl: 'https://btcpay.silentsuite.io/i/exact', disclosure }),
  } }))

  it.each(['stripe', 'btcpay'] as const)('keeps the same mounted %s controls through transient reads and honors retry timing', async provider => {
    authState.pendingSignup = anonymousRecoverySignup({ paymentMethod: provider })
    const fetchMock = vi.fn(async () => payableRecovery(provider))
    vi.stubGlobal('fetch', fetchMock)
    render(<PendingPaymentPage />)
    await settle()
    const control = provider === 'stripe' ? screen.getByLabelText('Card details') : screen.getByRole('link', { name: 'Continue this cryptocurrency payment' })
    if (provider === 'stripe') fireEvent.change(control, { target: { value: 'entered card data' } })
    fetchMock.mockImplementation(async () => new Response('{}', { status: 429, headers: { 'Retry-After': '600' } }))
    await advance(4 * 60_000)
    expect(control).toBeInTheDocument()
    if (provider === 'stripe') expect(control).toHaveValue('entered card data')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeDisabled()
    await advance(599_999)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    fetchMock.mockImplementation(async () => { throw new TypeError('Network unavailable') })
    await advance(1)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(control).toBeInTheDocument()
    fetchMock.mockImplementation(async () => new Response('{}', { status: 503 }))
    await advance(4 * 60_000)
    expect(control).toBeInTheDocument()
    fetchMock.mockImplementation(async () => payableRecovery(provider))
    await advance(4 * 60_000)
    expect(control).toBeInTheDocument()
    if (provider === 'stripe') expect(control).toHaveValue('entered card data')
    fetchMock.mockImplementation(async () => confirmedRecovery())
    if (provider === 'stripe') fetchMock.mockImplementation(async () => new Response(JSON.stringify({ contractVersion: 2, state: 'confirmed', flow: { provider, status: 'provider_confirmed' } })))
    await advance(4 * 60_000)
    expect(control).not.toBeInTheDocument()
  })

  it('stays inside both real route budgets for fifteen minutes, including explicit retries', async () => {
    const calls: { route: string; at: number }[] = []
    // Transient failures expose the inline retry; a healthy read has no manual check.
    vi.stubGlobal('fetch', vi.fn(async url => { calls.push({ route: String(url).split('/').at(-1)!, at: Date.now() }); return new Response('{}', { status: 503 }) }))
    render(<PendingPaymentPage />)
    await settle()
    for (let tick = 0; tick < 15; tick++) {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      await advance(60_000)
    }
    for (const call of calls) {
      const inWindow = calls.filter(other => other.at > call.at - 15 * 60_000 && other.at <= call.at && other.route === call.route)
      expect(inWindow.length).toBeLessThanOrEqual(call.route === 'current' ? 10 : 5)
    }
  })

  it.each(['closed', 'proof-expired', 'identity', 'logout'] as const)('clears payable controls after %s', async outcome => {
    vi.stubGlobal('fetch', vi.fn(async () => payableRecovery('btcpay')))
    const view = render(<PendingPaymentPage />)
    await settle()
    const control = screen.getByRole('link', { name: 'Continue this cryptocurrency payment' })
    if (outcome === 'identity' || outcome === 'logout') {
      authState.pendingSignup = outcome === 'logout' ? null : anonymousRecoverySignup({ paymentSessionRequestKey: '6fd4d86d-34de-4b82-9a66-9598ddf6e02f' })
      vi.mocked(fetch).mockImplementation(async () => new Response('{}', { status: 503 }))
      view.rerender(<PendingPaymentPage />)
      await settle()
    } else {
      vi.mocked(fetch).mockImplementation(async () => outcome === 'proof-expired' ? new Response('{}', { status: 401 }) : new Response(JSON.stringify({ contractVersion: 2, state: 'closed', flow: null })))
      await advance(4 * 60_000)
    }
    expect(control).not.toBeInTheDocument()
  })

  it('gives up after the bounded schedule and offers a manual re-check', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => openRecovery()))
    render(<PendingPaymentPage />)
    await settle()

    // 20 bounded attempts, four minutes apart.
    await advance(20 * 4 * 60_000)

    expect(screen.getByRole('heading', { name: /payment status is still unconfirmed/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /check again/i })).toBeInTheDocument()
    expect(sessionStorage.getItem('silentsuite-signup-in-progress')).toBeNull()

    const callsAtTimeout = vi.mocked(fetch).mock.calls.length
    await advance(300_000)
    expect(fetch).toHaveBeenCalledTimes(callsAtTimeout)
  })

  it('computes no client-side expiry: only a server release receipt ends an open payment session, even days past the 8-hour deadline', async () => {
    const pending = anonymousRecoverySignup()
    authState.pendingSignup = pending
    authState.clearPendingSignupPaymentRecovery.mockImplementation(() => { authState.pendingSignup = { ...pending, paymentSessionToken: undefined, paymentSessionRequestKey: undefined } })
    const onReleased = vi.fn()
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => openRecovery())
    vi.stubGlobal('fetch', fetcher)
    render(<PendingPaymentRecovery onReleased={onReleased} />)
    await settle()

    // The bounded schedule ends after 20 attempts (80 minutes). The clock then
    // runs past the 8-hour release deadline and the 48-hour capability expiry.
    await advance(20 * 4 * 60_000)
    const stopped = fetcher.mock.calls.length
    expect(stopped).toBe(20 * REQUESTS_PER_OPEN_POLL)
    await advance(50 * 60 * 60_000)
    expect(fetcher).toHaveBeenCalledTimes(stopped)
    expect(onReleased).not.toHaveBeenCalled()
    expect(authState.clearPendingSignupPaymentRecovery).not.toHaveBeenCalled()
    expect(authState.pendingSignup.paymentSessionToken).toBe(paymentSessionToken)
    expect(authState.pendingSignup.paymentSessionRequestKey).toBe(paymentSessionRequestKey)
    // Only the polling budget is exhausted; nothing was declared expired, cancelled or released locally.
    expect(screen.getByRole('heading', { name: /payment status is still unconfirmed/i })).toBeInTheDocument()
    expect(screen.queryByText(/expired|cancelled/i)).not.toBeInTheDocument()
    expect(screen.queryByText(UNKNOWN_TITLE)).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: RELEASED_TITLE })).not.toBeInTheDocument()
    // The outgoing request carries no client clock or expiry field.
    for (const [, init] of fetcher.mock.calls) expect(JSON.parse(String(init?.body))).toEqual(recoveryBody)

    // A manual re-check sends the same capability. The server's release receipt
    // on `reconcile` is the only thing that ends the session.
    fetcher.mockImplementation(async (url: string) => new Response(JSON.stringify(String(url).endsWith('/reconcile') ? undispatchedRelease('btcpay') : openWithoutContinuation('btcpay'))))
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await settle()
    expect(fetcher).toHaveBeenCalledTimes(stopped + 2)
    expect(fetcher.mock.calls.slice(stopped).map(([url]) => String(url).split('/').at(-1))).toEqual(['current', 'reconcile'])
    expect(screen.getByRole('heading', { name: RELEASED_TITLE })).toBeInTheDocument()
    expect(screen.queryByText(UNKNOWN_TITLE)).not.toBeInTheDocument()
    expect(onReleased).toHaveBeenCalledTimes(1)
    expect(authState.clearPendingSignupPaymentRecovery).toHaveBeenCalledTimes(1)
    expect(authState.startAnnualSignupPayment).not.toHaveBeenCalled()
  })

  it('cancels the scheduled poll when the page unmounts', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => openRecovery()))
    const { unmount } = render(<PendingPaymentPage />)
    await settle()
    const callsBeforeUnmount = vi.mocked(fetch).mock.calls.length

    unmount()
    await advance(300_000)

    expect(fetch).toHaveBeenCalledTimes(callsBeforeUnmount)
  })

  it('does not schedule a settlement poll when no recovery capability exists', async () => {
    authState.pendingSignup = { email: 'customer@example.test', billingContractVersion: 2 }
    vi.stubGlobal('fetch', vi.fn())
    render(<PendingPaymentPage />)
    await settle()
    await advance(300_000)

    expect(fetch).not.toHaveBeenCalled()
  })
})
