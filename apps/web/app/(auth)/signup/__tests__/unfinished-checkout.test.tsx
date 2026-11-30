import { emailOwnershipToken, checkoutIntentToken } from '@/src/__tests__/fixtures/annual-authority'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import SignupPage from '../page'
import { useAuthStore } from '@/app/stores/use-auth-store'

// An abandoned paid signup's checkout still holds this email. Billing (mocked
// here) answers activation with authority-in-progress; the page inspects the
// holder and, for a provably unpaid BTCPay signup, releases exactly it.

vi.hoisted(() => {
  process.env.NEXT_PUBLIC_BTCPAY_CHECKOUT_ENABLED = 'true'
})

const mocks = vi.hoisted(() => ({ session: null as string | null, signUp: vi.fn(), logIn: vi.fn(), proof: vi.fn(), push: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push }) }))
vi.mock('../commercial-funnel-analytics', () => ({ CheckoutReturnAnalytics: () => null, trackInPageCheckoutReturned: vi.fn(), createSignupStepRecorder: () => () => undefined, signupStepFor: () => null, trackCheckoutInitiated: vi.fn(), trackPlanSelected: vi.fn() }))
vi.mock('../components/step-create-vault', () => ({
  StepCreateVault: ({ onComplete }: { onComplete: () => void }) => <button onClick={onComplete}>Complete vault</button>,
  PasswordKeyAcknowledgement: ({ onContinue }: { onContinue: () => void }) => <button onClick={onContinue}>Acknowledge</button>,
}))
vi.mock('@/app/components/stripe-payment-form', () => ({ default: ({ submitLabel, onSuccess }: { submitLabel: string; onSuccess: () => void }) => <button onClick={onSuccess}>{submitLabel}</button> }))
vi.mock('@/app/lib/etebase-auth', () => ({ etebaseSignUp: mocks.signUp, etebaseLogIn: mocks.logIn, issueBillingLinkProof: mocks.proof }))
vi.mock('@/app/lib/secure-storage', () => ({
  secureGet: vi.fn(async () => mocks.session), secureSet: vi.fn(async (_key: string, value: string) => { mocks.session = value }),
  secureRemove: vi.fn(async () => { mocks.session = null }), secureRemoveIfEqual: vi.fn(), secureClear: vi.fn(async () => { mocks.session = null }), migrateFromLocalStorage: vi.fn(),
}))
vi.mock('@/app/lib/offline-queue', () => ({ clearAll: vi.fn(async () => {}), clearOtherAccounts: vi.fn(async () => {}) }))
vi.mock('@/app/lib/data-cache', () => ({ clearAll: vi.fn(async () => {}) }))
vi.mock('@/app/lib/config', async (importOriginal) => ({ ...await importOriginal<object>(), BILLING_API_URL: 'https://billing.test' }))
vi.mock('@/app/lib/self-hosted', () => ({ isSelfHosted: false, isCustomServer: (url?: string) => !!url && url !== 'https://server.silentsuite.io' }))

const email = 'returning@example.test'
const PASSWORD = 'OriginalPass1'
const requestId = 'e91a6d70-0d4e-4352-9bdc-426d1f76d771'
const reloadRequestId = '0b6f3c2e-5d8a-4f1b-9c7e-2a4d6e8f0a1b'
const predecessor = { authorityId: '7c9e6679-7425-40de-944b-e07fc1f90ae7', requestKey: 'a3bb189e-8bf9-4888-9912-ace4e6543002', invoiceId: 'Inv0ldUnpaid42' }
const oldSecret = 'O'.repeat(43)
const userId = '5fd4d86d-34de-4b82-9a66-9598ddf6e02f'
const RECOVERY = 'silentsuite-paid-signup-recovery'
const CHECKPOINT = 'silentsuite-signup-redirect-state'
const scopeFor = (address: string) => JSON.stringify({ email: address, contractVersion: 2, wantsProductUpdates: false, rememberDevice: false })

const offerFor = (id: string) => ({
  contractVersion: 2, requestId: id,
  offer: {
    planId: 'early_annual', customerClass: 'early', billingInterval: 'annual', annualAmountMinor: 3600,
    monthlyEquivalentMinor: 300, currency: 'EUR', providers: ['stripe', 'btcpay'], offerRevision: 1,
    offerToken: 'signed-offer', expiresAt: '2099-08-11T12:10:00Z',
  },
})
const cardTrial = {
  kind: 'card_trial', annualAmountMinor: 3600, firstChargeAmountMinor: 3600, renewalAmountMinor: 3600,
  monthlyEquivalentMinor: 300, currency: 'EUR', trialEndsAt: '2099-09-10T12:00:00Z', firstChargeAt: '2099-09-10T12:00:00Z',
  cancelBy: '2099-09-10T12:00:00Z', cancelByInclusive: false, autoRenew: true, prepaid: false, refundWindowDays: 30,
  bonusDays: 0, periodEndRule: 'first_charge_plus_1_utc_calendar_year', renewalAt: '2100-09-10T12:00:00Z', entitlementEndsAt: '2100-09-10T12:00:00Z',
}
const profile = { id: userId, email, isAdmin: false, emailVerified: true, rememberDevice: false }
const completed = { ...profile, contractVersion: 2, planId: 'early_annual', provisioningStatus: 'active', earlyAdopter: false,
  createdAt: '2026-11-30T00:00:00.000Z', clientSecret: null, cryptoCheckoutUrl: null, cryptoInvoiceId: null, cryptoInvoiceLookupToken: null }

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status })
const problem = (status: number, code: string) => new Response(JSON.stringify({
  type: `https://api.silentsuite.io/errors/${code}`, title: code, status, detail: `Billing says ${code}`,
}), { status, headers: { 'Content-Type': 'application/problem+json' } })
const inUse = () => problem(409, 'authority-in-progress')
const activated = () => json({ contractVersion: 2, checkoutIntentToken, expiresAt: '2099-01-01T00:00:00Z', disclosure: cardTrial })
const restartable = () => json({ contractVersion: 2, state: 'restartable', predecessor })
const released = () => json({ contractVersion: 2, state: 'released' })

type Step = () => Response | Error
type Call = { path: string; body: Record<string, unknown> }
/** One mocked Billing: scripted activation/inspect/release replies, everything else answers as production would. */
function billing(script: { activate?: Step[]; inspect?: Step[]; release?: Step[]; retiredKeys?: Set<string> }) {
  const calls: Call[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
    calls.push({ path, body })
    const next = (queue: Step[] | undefined, fallback: Step) => {
      const value = (queue?.shift() ?? fallback)()
      if (value instanceof Error) throw value
      return value
    }
    switch (path) {
      case '/auth/signup-email-verifications/v2/consume': return json({ contractVersion: 2, emailOwnershipToken, expiresAt: '2099-01-01T00:00:00Z' })
      case '/auth/offers/v2': return json(offerFor(String(body.requestId)))
      case '/auth/offers/v2/activate': return next(script.activate, activated)
      case '/auth/signup/unfinished-checkout/v2': return next(script.inspect, () => json({}, 500))
      case '/auth/signup/unfinished-checkout/v2/release': return next(script.release, () => json({}, 500))
      // The earlier signup already created the encrypted account for this email.
      case '/auth/signup-pass/v2': return json({ code: 'signup-name-taken' }, 409)
      case '/auth/signup/payment-session/v2':
        if (script.retiredKeys?.has(String(body.requestKey))) return problem(409, 'payment-identity-retired')
        return json({ contractVersion: 2, kind: 'stripe', clientSecret: 'seti_secret', paymentSessionToken: body.recoverySecret })
      case '/auth/signup/finalize-payment/v2': return json(completed)
      case '/auth/token-exchange':
      case '/auth/session': return json(profile)
    }
    return json({ detail: 'unexpected' }, 404)
  }))
  return {
    calls,
    to: (route: string) => calls.filter(call => call.path === route),
  }
}

function openEmailLink(id = requestId) {
  localStorage.setItem('silentsuite-signup-email-proof', JSON.stringify({
    [id]: { email, requestId: id, wantsProductUpdates: false, rememberDevice: false, returnTo: null, expiresAt: Date.now() + 60_000 },
  }))
  window.history.replaceState({}, '', `/signup?token=link-token&request_id=${id}`)
  return render(<SignupPage />)
}
async function choosePassword(password: string) {
  await screen.findByRole('heading', { name: 'Choose your password' })
  fireEvent.change(screen.getByLabelText(/^password$/i), { target: { value: password } })
  const next = screen.getByRole('button', { name: /continue to trial options/i })
  await waitFor(() => expect(next).toBeEnabled())
  fireEvent.click(next)
}
async function openMethods() {
  fireEvent.click(await screen.findByRole('button', { name: /30-day free trial/i }))
  fireEvent.click(screen.getByRole('button', { name: /^continue$/i }))
  return screen.findByRole('heading', { name: 'Choose how to pay' })
}
const payByCard = async () => fireEvent.click(await screen.findByRole('button', { name: /^pay by card for/i }))
async function cancelEarlierPayment() {
  fireEvent.click(await screen.findByRole('checkbox', { name: 'I have not sent cryptocurrency for this payment.' }))
  fireEvent.click(screen.getByRole('button', { name: 'Cancel it and start again' }))
}
/** Card form -> finalize -> vault -> completed signup, then an ordinary login with the same password. */
async function finishAndLogIn() {
  fireEvent.click(await screen.findByRole('button', { name: /start free trial/i }))
  fireEvent.click(await screen.findByRole('button', { name: 'Complete vault' }))
  await waitFor(() => expect(useAuthStore.getState().isAuthenticated).toBe(true))
  useAuthStore.setState({ user: null, isAuthenticated: false })
  await act(() => useAuthStore.getState().login(email, PASSWORD))
  expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, error: null, signupUnfinished: false })
  expect(useAuthStore.getState().user?.id).toBe(userId)
}
function seedSameTabPredecessor() {
  const otherScope = scopeFor('someone-else@example.test')
  sessionStorage.setItem(RECOVERY, JSON.stringify({ version: 1, identities: {
    [scopeFor(email)]: { scope: scopeFor(email), requestKey: predecessor.requestKey, recoverySecret: oldSecret },
    [otherScope]: { scope: otherScope, requestKey: 'd9428888-122b-41a2-a2a4-9d9d0c5b8a11', recoverySecret: 'S'.repeat(43) },
  } }))
  sessionStorage.setItem(CHECKPOINT, JSON.stringify({ selectedInterval: 'annual', savedAt: Date.now(), pendingSignup: {
    email, paymentSessionToken: oldSecret, paymentSessionRequestKey: predecessor.requestKey, paymentMethod: 'btcpay', billingContractVersion: 2,
  } }))
}
const identities = () => Object.values((JSON.parse(sessionStorage.getItem(RECOVERY) ?? '{"identities":{}}') as { identities: Record<string, { requestKey: string }> }).identities)

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('scrollTo', vi.fn())
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })))
  vi.stubGlobal('BroadcastChannel', undefined)
  sessionStorage.clear(); localStorage.clear()
  mocks.session = null
  mocks.logIn.mockResolvedValue({ savedSession: 'encrypted-session', authToken: 'unused' })
  mocks.signUp.mockResolvedValue({ savedSession: 'encrypted-session', authToken: 'unused' })
  mocks.proof.mockResolvedValue('fresh-proof')
  useAuthStore.setState({ pendingSignup: null, user: null, isAuthenticated: false, isLoading: false, error: null, signupUnfinished: false, signupPrefillEmail: null })
})

describe('email from login', () => {
  it('prefills the signup email once from memory and keeps it out of the URL', async () => {
    billing({})
    useAuthStore.setState({ signupPrefillEmail: email })
    window.history.replaceState({}, '', '/signup')
    const view = render(<SignupPage />)
    expect(await screen.findByLabelText(/^email$/i)).toHaveValue(email)
    expect(useAuthStore.getState().signupPrefillEmail).toBeNull()
    expect(window.location.href).not.toContain('returning')
    view.unmount()
    render(<SignupPage />)
    expect(await screen.findByLabelText(/^email$/i)).toHaveValue('')
  })
})

describe('activation refused by an earlier checkout', () => {
  it.each([
    ['card', async () => { await openMethods(); await payByCard() }],
    ['Bitcoin', async () => { await openMethods(); fireEvent.click(await screen.findByRole('button', { name: /^pay .* with bitcoin, lightning and monero for/i })) }],
    ['no-card trial', async () => {
      fireEvent.click(await screen.findByRole('button', { name: /7-day free trial/i }))
      fireEvent.click(screen.getByRole('button', { name: /^continue$/i }))
    }],
  ])('%s: inspects with the activation proof and shows support-only copy for needs-support', async (_label, choose) => {
    const api = billing({ activate: [inUse], inspect: [() => json({ contractVersion: 2, state: 'needs-support' })] })
    openEmailLink()
    await choosePassword(PASSWORD)
    await choose()
    expect(await screen.findByText(/needs a manual check before you can start again/)).toHaveTextContent('An earlier payment for this email needs a manual check before you can start again. Email support@silentsuite.io.')
    expect(api.to('/auth/signup/unfinished-checkout/v2').map(call => call.body)).toEqual([{ contractVersion: 2, email, requestId, emailOwnershipToken }])
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Cancel it and start again' })).not.toBeInTheDocument()
    expect(api.to('/auth/signup/unfinished-checkout/v2/release')).toHaveLength(0)
    expect(api.to('/auth/signup/payment-session/v2')).toHaveLength(0)
  })

  it('a Billing without the inspect route (404) means support-only copy', async () => {
    billing({ activate: [inUse], inspect: [() => json({ detail: 'Not Found' }, 404)] })
    openEmailLink()
    await choosePassword(PASSWORD)
    await openMethods()
    await payByCard()
    expect(await screen.findByText(/needs a manual check before you can start again/)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Cancel it and start again' })).not.toBeInTheDocument()
  })

  it('none: neutral "try again" back on the method list, nothing started', async () => {
    const api = billing({ activate: [inUse], inspect: [() => json({ contractVersion: 2, state: 'none' })] })
    openEmailLink()
    await choosePassword(PASSWORD)
    await openMethods()
    await payByCard()
    expect(await screen.findByText('Something was still finishing. Try again.')).toBeVisible()
    expect(screen.getByRole('heading', { name: 'Choose how to pay' })).toBeVisible()
    expect(api.to('/auth/offers/v2/activate')).toHaveLength(1)
    expect(api.to('/auth/signup/payment-session/v2')).toHaveLength(0)
  })

  it('restartable: support line first, the acknowledgement is required, and release names exactly the predecessor', async () => {
    const api = billing({ activate: [inUse], inspect: [restartable], release: [released] })
    openEmailLink()
    await choosePassword(PASSWORD)
    await openMethods()
    await payByCard()
    const heading = await screen.findByRole('heading', { name: "An earlier payment for this email wasn't finished." })
    const support = screen.getByText(/Sent cryptocurrency for it, or not sure\? Don't start again: email/)
    const acknowledgement = screen.getByRole('checkbox', { name: 'I have not sent cryptocurrency for this payment.' })
    expect(heading.compareDocumentPosition(support) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(support.compareDocumentPosition(acknowledgement) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const cancel = screen.getByRole('button', { name: 'Cancel it and start again' })
    expect(cancel).toBeDisabled()
    fireEvent.click(cancel)
    expect(api.to('/auth/signup/unfinished-checkout/v2/release')).toHaveLength(0)

    await cancelEarlierPayment()
    expect(await screen.findByText('The earlier payment is cancelled. Choose how to pay.')).toBeVisible()
    expect(api.to('/auth/signup/unfinished-checkout/v2/release').map(call => call.body)).toEqual([{
      contractVersion: 2, email, requestId, emailOwnershipToken,
      authorityId: predecessor.authorityId, invoiceId: predecessor.invoiceId, confirmNoBitcoinSent: true,
    }])
    // Nothing restarts a payment by itself.
    expect(api.to('/auth/offers/v2/activate')).toHaveLength(1)
    expect(api.to('/auth/signup/payment-session/v2')).toHaveLength(0)
  })

  it('checkout-changed re-inspects once and shows the new state', async () => {
    const api = billing({
      activate: [inUse],
      inspect: [restartable, () => json({ contractVersion: 2, state: 'needs-support' })],
      release: [() => problem(409, 'checkout-changed')],
    })
    openEmailLink()
    await choosePassword(PASSWORD)
    await openMethods()
    await payByCard()
    await cancelEarlierPayment()
    expect(await screen.findByText(/needs a manual check before you can start again/)).toBeVisible()
    expect(api.to('/auth/signup/unfinished-checkout/v2')).toHaveLength(2)
    expect(api.to('/auth/signup/unfinished-checkout/v2/release')).toHaveLength(1)
  })

  it('a re-inspected restartable holder needs a fresh acknowledgement', async () => {
    billing({ activate: [inUse], inspect: [restartable, restartable], release: [() => problem(409, 'checkout-changed')] })
    openEmailLink()
    await choosePassword(PASSWORD)
    await openMethods()
    await payByCard()
    await cancelEarlierPayment()
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'I have not sent cryptocurrency for this payment.' })).not.toBeChecked())
    expect(screen.getByRole('button', { name: 'Cancel it and start again' })).toBeDisabled()
  })

  it.each([
    ['unfinished-checkout-needs-support', () => problem(409, 'unfinished-checkout-needs-support'), /needs a manual check before you can start again/],
    ['provider-unavailable', () => problem(503, 'provider-unavailable'), /The earlier payment was not cancelled\. Try again in a moment\./],
    ['rate limit', () => problem(429, 'rate-limited'), /The earlier payment was not cancelled\. Try again in a moment\./],
  ])('release refused with %s releases nothing locally', async (_label, reply, copy) => {
    seedSameTabPredecessor()
    const api = billing({ activate: [inUse], inspect: [restartable], release: [reply] })
    openEmailLink()
    await choosePassword(PASSWORD)
    await openMethods()
    await payByCard()
    await cancelEarlierPayment()
    expect(await screen.findByText(copy)).toBeVisible()
    expect(identities().map(identity => identity.requestKey)).toContain(predecessor.requestKey)
    expect(api.to('/auth/signup/payment-session/v2')).toHaveLength(0)
  })
})

describe('restart journeys through replacement checkout, finalize and login', () => {
  it('a lost account reply, then a wrong password on Retry, still lets the corrected password through', async () => {
    const api = billing({})
    openEmailLink()
    await choosePassword('WrongGuess1')
    await openMethods()
    // The first existing-account login never answers; the Retry is refused as a wrong password.
    mocks.logIn.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    mocks.logIn.mockRejectedValueOnce(Object.assign(new Error('Wrong password for user.'), { name: 'UnauthorizedError' }))
    await payByCard()
    fireEvent.click(await screen.findByRole('button', { name: 'Retry card setup' }))
    expect(await screen.findByText('This email has an account from your earlier signup. Enter the password you chose then.')).toBeVisible()

    await choosePassword(PASSWORD)
    expect(screen.queryByText(/Account setup has started/)).not.toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: 'Return to current selection' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Retry card setup' }))
    await screen.findByRole('button', { name: /start free trial/i })
    expect(mocks.logIn.mock.calls.map(call => call[1])).toEqual(['WrongGuess1', 'WrongGuess1', PASSWORD])
    expect(mocks.signUp).not.toHaveBeenCalled()
    expect(api.to('/auth/offers/v2/activate')).toHaveLength(1)
    expect(api.to('/auth/signup/payment-session/v2')).toHaveLength(1)
    await finishAndLogIn()
    expect(api.to('/auth/signup/payment-session/v2')).toHaveLength(1)
  })

  it('same tab: retires only the predecessor identity and starts with a fresh one', async () => {
    seedSameTabPredecessor()
    const api = billing({ activate: [inUse], inspect: [restartable], release: [released] })
    openEmailLink()
    await choosePassword(PASSWORD)
    await openMethods()
    await payByCard()
    await cancelEarlierPayment()
    await screen.findByText('The earlier payment is cancelled. Choose how to pay.')
    expect(identities().map(identity => identity.requestKey)).toEqual(['d9428888-122b-41a2-a2a4-9d9d0c5b8a11'])
    expect(sessionStorage.getItem(CHECKPOINT)).toBeNull()

    await payByCard()
    await screen.findByRole('button', { name: /start free trial/i })
    const starts = api.to('/auth/signup/payment-session/v2')
    expect(starts).toHaveLength(1)
    expect(starts[0].body.requestKey).not.toBe(predecessor.requestKey)
    expect(starts[0].body.recoverySecret).not.toBe(oldSecret)
    // Another user's capability on this device is untouched.
    expect(identities().map(identity => identity.requestKey).sort()).toEqual([starts[0].body.requestKey, 'd9428888-122b-41a2-a2a4-9d9d0c5b8a11'].sort())
    // The earlier encrypted account is reused with the same password; nothing is recreated.
    expect(mocks.signUp).not.toHaveBeenCalled()
    await finishAndLogIn()
    expect(api.to('/auth/signup/finalize-payment/v2').map(call => call.body.paymentSessionToken)).toEqual([starts[0].body.recoverySecret])
  })

  it('lost release reply, then reload: the retired identity is replaced once and the signup finishes', async () => {
    seedSameTabPredecessor()
    const api = billing({
      activate: [inUse, activated],
      inspect: [restartable],
      // Billing released the predecessor, but the reply never arrived.
      release: [() => new TypeError('Failed to fetch')],
      retiredKeys: new Set([predecessor.requestKey]),
    })
    const first = openEmailLink()
    await choosePassword(PASSWORD)
    await openMethods()
    await payByCard()
    await cancelEarlierPayment()
    expect(await screen.findByText("Couldn't confirm whether the earlier payment was cancelled. Try again.")).toBeVisible()
    expect(screen.queryByText(/was not cancelled/)).not.toBeInTheDocument()
    expect(identities().map(identity => identity.requestKey)).toContain(predecessor.requestKey)

    first.unmount()
    useAuthStore.setState({ pendingSignup: null })
    openEmailLink(reloadRequestId)
    await choosePassword(PASSWORD)
    await openMethods()
    await payByCard()
    await screen.findByRole('button', { name: /start free trial/i })
    const starts = api.to('/auth/signup/payment-session/v2')
    expect(starts.map(call => call.body.requestKey === predecessor.requestKey)).toEqual([true, false])
    expect(identities().map(identity => identity.requestKey).sort()).toEqual([starts[1].body.requestKey, 'd9428888-122b-41a2-a2a4-9d9d0c5b8a11'].sort())
    await finishAndLogIn()
  })

  it.each([
    ['a lost reply', () => new TypeError('Failed to fetch')],
    ['an unreadable reply', () => new Response('<html>bad gateway</html>', { status: 502 })],
  ])('after %s the outcome is unconfirmed and a second click replays the same release', async (_label, lost) => {
    seedSameTabPredecessor()
    const api = billing({ activate: [inUse], inspect: [restartable], release: [lost, released] })
    openEmailLink()
    await choosePassword(PASSWORD)
    await openMethods()
    await payByCard()
    await cancelEarlierPayment()
    expect(await screen.findByText("Couldn't confirm whether the earlier payment was cancelled. Try again.")).toBeVisible()
    // The exact predecessor stays on screen, acknowledged, for the idempotent retry.
    expect(screen.getByRole('checkbox', { name: 'I have not sent cryptocurrency for this payment.' })).toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel it and start again' }))
    expect(await screen.findByText('The earlier payment is cancelled. Choose how to pay.')).toBeVisible()
    const releases = api.to('/auth/signup/unfinished-checkout/v2/release')
    expect(releases).toHaveLength(2)
    expect(releases[1].body).toEqual(releases[0].body)
    expect(identities().map(identity => identity.requestKey)).not.toContain(predecessor.requestKey)
    expect(api.to('/auth/signup/payment-session/v2')).toHaveLength(0)
  })

  it('fresh browser: restart through a new checkout', async () => {
    const api = billing({ activate: [inUse], inspect: [restartable], release: [released] })
    openEmailLink()
    await choosePassword(PASSWORD)
    await openMethods()
    await payByCard()
    await cancelEarlierPayment()
    await screen.findByText('The earlier payment is cancelled. Choose how to pay.')
    await payByCard()
    await screen.findByRole('button', { name: /start free trial/i })
    expect(api.to('/auth/signup/payment-session/v2')).toHaveLength(1)
    expect(mocks.logIn).toHaveBeenCalledWith(email, PASSWORD, undefined)
    expect(mocks.signUp).not.toHaveBeenCalled()
    await finishAndLogIn()
  })

  it('wrong original password: correct it, the same account opens and exactly one payment starts', async () => {
    const api = billing({ activate: [inUse], inspect: [restartable], release: [released] })
    openEmailLink()
    await choosePassword('WrongGuess1')
    await openMethods()
    await payByCard()
    await cancelEarlierPayment()
    await screen.findByText('The earlier payment is cancelled. Choose how to pay.')
    mocks.logIn.mockRejectedValueOnce(Object.assign(new Error('Wrong password for user.'), { name: 'UnauthorizedError' }))
    await payByCard()

    expect(await screen.findByText('This email has an account from your earlier signup. Enter the password you chose then.')).toBeVisible()
    expect(screen.getByLabelText(/^password$/i)).toHaveValue('')
    expect(api.to('/auth/signup/payment-session/v2')).toHaveLength(0)
    await choosePassword(PASSWORD)
    fireEvent.click(await screen.findByRole('button', { name: 'Return to current selection' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Retry card setup' }))
    await screen.findByRole('button', { name: /start free trial/i })

    expect(mocks.logIn.mock.calls.map(call => call[1])).toEqual(['WrongGuess1', PASSWORD])
    expect(mocks.signUp).not.toHaveBeenCalled()
    expect(api.to('/auth/offers/v2/activate')).toHaveLength(2)
    expect(api.to('/auth/signup/payment-session/v2')).toHaveLength(1)
    await finishAndLogIn()
    expect(api.to('/auth/signup/payment-session/v2')).toHaveLength(1)
  })
})
