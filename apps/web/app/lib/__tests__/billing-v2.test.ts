import { emailOwnershipToken as signedEmailProof, checkoutIntentToken as signedCheckoutIntent } from '@/src/__tests__/fixtures/annual-authority'
import { describe, expect, it, vi } from 'vitest'
import { BillingResponseError, inspectUnfinishedSignupCheckout, isBillingProblem, releaseUnfinishedSignupCheckout, cancelUnclaimedAnnualSelection, activateAnnualCheckout, activateAuthenticatedAnnualCheckout, buildSameOriginReturnUrl, cancelAnonymousPaymentSessionRecovery, consumeSignupEmailOwnership, fetchAnonymousAnnualOffer, fetchAuthenticatedAnnualOffer, getAnonymousPaymentSessionRecovery, isAnnualOfferAuthenticationError, isRenewableAnnualOfferError, reconcileAnonymousPaymentSessionRecovery, requestSignupEmailOwnership, startAuthenticatedAnnualPayment, startSignupAnnualPayment, type BillingV2Fetch } from '../billing-v2'

const requestId = 'e91a6d70-0d4e-4352-9bdc-426d1f76d771'
const requestKey = '5fd4d86d-34de-4b82-9a66-9598ddf6e02f'
// Billing mints the payment flow id server-side; it never equals the offer requestId.
const authorityId = '6d1f0a94-8c52-4b7e-9f31-2a5d6e8b0c47'
const token = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG'
const offer = { contractVersion: 2, requestId, offer: { planId: 'early_annual', customerClass: 'early', billingInterval: 'annual', annualAmountMinor: 3600, monthlyEquivalentMinor: 300, currency: 'EUR', providers: ['stripe', 'btcpay'], offerRevision: 1, offerToken: 'signed-offer', expiresAt: '2026-08-10T12:10:00Z' } }
const prepaidDisclosure = { kind: 'prepaid', annualAmountMinor: 3600, firstChargeAmountMinor: 3600, renewalAmountMinor: null, monthlyEquivalentMinor: 300, currency: 'EUR', trialEndsAt: null, firstChargeAt: null, cancelBy: null, cancelByInclusive: false, autoRenew: false, prepaid: true, refundWindowDays: 30, bonusDays: 0, periodEndRule: 'confirmation_plus_1_utc_calendar_year', renewalAt: null, entitlementEndsAt: null }
const chargeNowDisclosure = { ...prepaidDisclosure, kind: 'charge_now', renewalAmountMinor: 3600, autoRenew: true, prepaid: false }

describe('billing v2 public authority client', () => {
  it('cancels only an exact bound selection receipt, replaying identical expired authority after response loss', async () => {
    const receipt = { contractVersion: 2, requestId, checkoutIntentJti: 'a2c4f872-01b7-4176-8325-522486b20cae', state: 'released' }
    const fetcher = vi.fn<BillingV2Fetch>(function (this: unknown) {
      expect(this === undefined || this === globalThis).toBe(true)
      return Promise.resolve(new Response(JSON.stringify(receipt)))
    }).mockRejectedValueOnce(new Error('response lost'))
    const params = { fetcher, billingApiUrl: 'https://billing.example.test', email: 'customer@example.test', requestId,
      checkoutIntentToken: signedCheckoutIntent, emailOwnershipToken: signedEmailProof }
    await expect(cancelUnclaimedAnnualSelection(params)).rejects.toThrow('response lost')
    await expect(cancelUnclaimedAnnualSelection(params)).resolves.toEqual(receipt)
    expect(fetcher.mock.calls[0]).toEqual(fetcher.mock.calls[1])
    expect(fetcher.mock.calls[1][0]).toBe('https://billing.example.test/auth/offers/v2/cancel')
    expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toEqual({ contractVersion: 2, email: params.email,
      requestId, checkoutIntentToken: signedCheckoutIntent, emailOwnershipToken: signedEmailProof })
  })

  it.each([
    { status: 201 }, { status: 202 }, { contractVersion: 3 }, { state: 'closed' },
    { requestId: requestKey }, { checkoutIntentJti: requestKey }, { extra: 'not-canonical' },
    { checkoutIntentJti: null },
  ])('rejects nonauthoritative cancellation receipt %j', async ({ status = 200, ...changes }) => {
    const fetcher = vi.fn<BillingV2Fetch>().mockResolvedValue(new Response(JSON.stringify({ contractVersion: 2,
      requestId, checkoutIntentJti: 'a2c4f872-01b7-4176-8325-522486b20cae', state: 'released', ...changes }), { status }))
    await expect(cancelUnclaimedAnnualSelection({ fetcher, billingApiUrl: 'https://billing.example.test',
      email: 'customer@example.test', requestId, checkoutIntentToken: signedCheckoutIntent, emailOwnershipToken: signedEmailProof })).rejects.toThrow('exact selection')
  })

  it.each([400, 409, 429, 503])('retains the cancellation error boundary for HTTP %s', async (status) => {
    const fetcher = vi.fn<BillingV2Fetch>().mockResolvedValue(new Response(JSON.stringify({ type: 'https://api.silentsuite.io/errors/authority-in-progress' }), { status }))
    await expect(cancelUnclaimedAnnualSelection({ fetcher, billingApiUrl: 'https://billing.example.test',
      email: 'customer@example.test', requestId, checkoutIntentToken: signedCheckoutIntent, emailOwnershipToken: signedEmailProof })).rejects.toMatchObject({ billingStatus: status })
  })

  it('builds only absolute same-origin HTTP(S) return URLs', () => {
    expect(buildSameOriginReturnUrl('/signup', 'https://app.example.test')).toBe('https://app.example.test/signup')
    expect(buildSameOriginReturnUrl('/signup/pending-payment', 'https://app.example.test')).toBe('https://app.example.test/signup/pending-payment')
    expect(() => buildSameOriginReturnUrl('//evil.example/path', 'https://app.example.test')).toThrow('same-origin')
    expect(() => buildSameOriginReturnUrl('https://evil.example/path', 'https://app.example.test')).toThrow('same-origin')
  })

  it('rejects relative payment return URLs before fetch', async () => {
    const fetcher = vi.fn<BillingV2Fetch>()
    await expect(startAuthenticatedAnnualPayment({ fetcher, billingApiUrl: 'https://billing.example.test', checkoutIntentToken: signedCheckoutIntent, returnUrl: '/settings/subscription' })).rejects.toThrow('absolute HTTP')
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('renders only a server offer and sends no client-derived price, class or promotion', async () => {
    const fetcher = vi.fn<BillingV2Fetch>().mockResolvedValue(new Response(JSON.stringify(offer), { status: 200 }))
    const returned = await fetchAnonymousAnnualOffer({ fetcher, billingApiUrl: 'https://billing.example.test', email: 'Customer@example.test', requestId })
    expect(returned).toEqual(offer)
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ contractVersion: 2, checkoutIntentToken: signedCheckoutIntent, expiresAt: '2026-08-10T12:05:00Z', disclosure: prepaidDisclosure }), { status: 200 }))
    await activateAnnualCheckout({ fetcher, billingApiUrl: 'https://billing.example.test', offer: returned, email: 'Customer@example.test', emailOwnershipToken: signedEmailProof, trialPath: 'immediate', provider: 'btcpay', behavior: 'prepaid_bitcoin' })
    expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toEqual({ contractVersion: 2, offerToken: 'signed-offer', requestId, email: 'Customer@example.test', emailOwnershipToken: signedEmailProof, trialPath: 'immediate', provider: 'btcpay', behavior: 'prepaid_bitcoin' })
  })

  it('fails closed for malformed offers, terms and provider identifiers', async () => {
    const fetcher = vi.fn<BillingV2Fetch>().mockResolvedValue(new Response(JSON.stringify({ ...offer, offer: { ...offer.offer, planId: 'early_monthly', annualAmountMinor: 3240, monthlyEquivalentMinor: 270 } }), { status: 200 }))
    await expect(fetchAnonymousAnnualOffer({ fetcher, billingApiUrl: 'https://billing.example.test', email: 'customer@example.test', requestId })).rejects.toThrow('annual offer')
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ contractVersion: 2, checkoutIntentToken: signedCheckoutIntent, expiresAt: '2026-08-10T12:05:00Z', disclosure: { kind: 'prepaid' } }), { status: 200 }))
    await expect(activateAnnualCheckout({ fetcher, billingApiUrl: 'https://billing.example.test', offer, email: 'customer@example.test', emailOwnershipToken: signedEmailProof, trialPath: 'immediate', provider: 'btcpay', behavior: 'prepaid_bitcoin' })).rejects.toThrow('terms')
  })

  it('uses the canonical closed email, signup and authenticated payment paths without a caller-selected provider', async () => {
    const fetcher = vi.fn<BillingV2Fetch>()
      .mockResolvedValueOnce(new Response('{}', { status: 202 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ contractVersion: 2, emailOwnershipToken: signedEmailProof, expiresAt: '2026-08-10T12:05:00Z' })))
      .mockResolvedValueOnce(new Response(JSON.stringify(offer)))
      .mockResolvedValueOnce(new Response(JSON.stringify({ contractVersion: 2, checkoutIntentToken: signedCheckoutIntent, expiresAt: '2026-08-10T12:05:00Z', disclosure: chargeNowDisclosure })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ contractVersion: 2, kind: 'stripe', clientSecret: 'pi_secret', paymentSessionToken: token })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ contractVersion: 2, kind: 'stripe', authorityId, clientSecret: 'pi_secret' })))
    await requestSignupEmailOwnership({ fetcher, billingApiUrl: 'https://billing.example.test', email: 'customer@example.test', requestId })
    await consumeSignupEmailOwnership({ fetcher, billingApiUrl: 'https://billing.example.test', email: 'customer@example.test', token })
    const authenticatedOffer = await fetchAuthenticatedAnnualOffer({ fetcher, billingApiUrl: 'https://billing.example.test' })
    await activateAuthenticatedAnnualCheckout({ fetcher, billingApiUrl: 'https://billing.example.test', offer: authenticatedOffer, trialPath: 'immediate', provider: 'stripe', behavior: 'immediate_card' })
    await startSignupAnnualPayment({ fetcher, billingApiUrl: 'https://billing.example.test', checkoutIntentToken: signedCheckoutIntent, email: 'customer@example.test', requestKey, recoverySecret: token, wantsProductUpdates: true, rememberDevice: false, returnUrl: 'https://app.example.test/signup/success' })
    await expect(startAuthenticatedAnnualPayment({ fetcher, billingApiUrl: 'https://billing.example.test', checkoutIntentToken: signedCheckoutIntent, returnUrl: 'https://app.example.test/settings/subscription' }))
      .resolves.toEqual({ contractVersion: 2, kind: 'stripe', authorityId, clientSecret: 'pi_secret' })
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['https://billing.example.test/auth/signup-email-verifications/v2', 'https://billing.example.test/auth/signup-email-verifications/v2/consume', 'https://billing.example.test/subscription/offers/v2', 'https://billing.example.test/subscription/offers/v2/activate', 'https://billing.example.test/auth/signup/payment-session/v2', 'https://billing.example.test/subscription/payment-flows/v2'])
    expect(JSON.parse(String(fetcher.mock.calls[4][1]?.body))).toEqual({ contractVersion: 2, checkoutIntentToken: signedCheckoutIntent, email: 'customer@example.test', requestKey, recoverySecret: token, wantsProductUpdates: true, rememberDevice: false, returnUrl: 'https://app.example.test/signup/success' })
    expect(JSON.parse(String(fetcher.mock.calls[5][1]?.body))).toEqual({ contractVersion: 2, checkoutIntentToken: signedCheckoutIntent, returnUrl: 'https://app.example.test/settings/subscription' })
  })

  const authenticatedStripe = { contractVersion: 2, kind: 'stripe', authorityId, clientSecret: 'pi_secret' }
  const authenticatedBtcpay = { contractVersion: 2, kind: 'btcpay', authorityId, checkoutUrl: 'https://btcpay.example.test/i/invoice', invoiceId: 'invoice', invoiceLookupToken: token }
  const startAuthenticated = (body: unknown) => startAuthenticatedAnnualPayment({
    fetcher: vi.fn<BillingV2Fetch>().mockResolvedValue(new Response(JSON.stringify(body), { status: 201 })),
    billingApiUrl: 'https://billing.example.test',
    checkoutIntentToken: signedCheckoutIntent,
    returnUrl: 'https://app.example.test/settings/subscription',
  })

  it.each([authenticatedStripe, authenticatedBtcpay])('accepts an authenticated $kind response for a server-minted flow id distinct from the offer request', async (body) => {
    expect(body.authorityId).not.toBe(offer.requestId)
    await expect(startAuthenticated(body)).resolves.toEqual(body)
  })

  it.each([
    ['stripe without authorityId', (({ authorityId: _, ...rest }) => rest)(authenticatedStripe)],
    ['stripe without clientSecret', (({ clientSecret: _, ...rest }) => rest)(authenticatedStripe)],
    ['stripe with an extra key', { ...authenticatedStripe, requestId }],
    ['stripe with a non-UUID authorityId', { ...authenticatedStripe, authorityId: 'flow-1' }],
    ['stripe with an empty clientSecret', { ...authenticatedStripe, clientSecret: '' }],
    ['btcpay without authorityId', (({ authorityId: _, ...rest }) => rest)(authenticatedBtcpay)],
    ['btcpay without invoiceLookupToken', (({ invoiceLookupToken: _, ...rest }) => rest)(authenticatedBtcpay)],
    ['btcpay with an extra key', { ...authenticatedBtcpay, clientSecret: 'pi_secret' }],
    ['btcpay with a non-UUID authorityId', { ...authenticatedBtcpay, authorityId: 'flow-1' }],
    ['btcpay with a non-HTTPS checkoutUrl', { ...authenticatedBtcpay, checkoutUrl: 'http://btcpay.example.test/i/invoice' }],
    ['an unknown kind', { ...authenticatedStripe, kind: 'paypal' }],
    ['stripe kind with btcpay fields', { ...authenticatedBtcpay, kind: 'stripe' }],
    ['btcpay kind with stripe fields', { ...authenticatedStripe, kind: 'btcpay' }],
    ['another contract version', { ...authenticatedStripe, contractVersion: 3 }],
  ])('rejects an authenticated payment response with %s', async (_label, body) => {
    await expect(startAuthenticated(body)).rejects.toThrow('valid payment session')
  })

  it('keeps the referral and conversion days separate, and requires renewed consent if eligibility changes', async () => {
    const billingApiUrl = 'https://billing.example.test'
    const email = 'buyer@example.test'
    const quoted = await fetchAnonymousAnnualOffer({ fetcher: async () => Response.json({ ...offer, referralDays: 30 }), billingApiUrl, email, requestId, emailOwnershipToken: signedEmailProof })
    const params = { billingApiUrl, email, emailOwnershipToken: signedEmailProof, offer: quoted,
      trialPath: 'immediate', provider: 'btcpay', behavior: 'prepaid_bitcoin' } as const
    const activation = {
      contractVersion: 2, checkoutIntentToken: signedCheckoutIntent, expiresAt: '2027-01-01T00:00:00Z',
      disclosure: { ...prepaidDisclosure, bonusDays: 14, periodEndRule: 'confirmation_bonus_then_1_utc_calendar_year' },
      referralDays: 30,
    }
    const fetcher = vi.fn<BillingV2Fetch>(async () => Response.json(activation))
    const result = await activateAnnualCheckout({ ...params, fetcher })
    expect(result).toMatchObject({ referralDays: 30, disclosure: { bonusDays: 14, firstChargeAmountMinor: 3600 } })
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).not.toHaveProperty('referralDays')
    fetcher.mockResolvedValueOnce(Response.json({ ...activation, referralDays: 0 }))
    await expect(activateAnnualCheckout({ ...params, fetcher })).rejects.toThrow('invitation terms changed')
  })

  it('rejects malformed or identifying additions to a referral offer', async () => {
    for (const extra of [{ referralDays: 31 }, { referralDays: null }, { referralDays: 30, referralCode: 'ABCDEFGHIJKLMNOP' },
      { referralDays: 30, referralEntitlementEndsAt: '2028-03-01T00:00:00Z' }]) {
      await expect(fetchAnonymousAnnualOffer({ fetcher: async () => Response.json({ ...offer, ...extra }), billingApiUrl: 'https://billing.example.test',
        email: 'buyer@example.test', requestId })).rejects.toThrow('annual offer')
    }
  })

  it('accepts email-proof delivery only at 202', async () => {
    const fetcher = vi.fn<BillingV2Fetch>().mockResolvedValue(new Response('{}', { status: 200 }))
    await expect(requestSignupEmailOwnership({ fetcher, billingApiUrl: 'https://billing.example.test', email: 'customer@example.test', requestId }))
      .rejects.toThrow('acknowledge')
  })

  it('keeps status and problem type for recovery decisions', async () => {
    const fetcher = vi.fn<BillingV2Fetch>().mockResolvedValue(new Response(JSON.stringify({ detail: 'terminal', type: 'payment-already-confirmed' }), { status: 409 }))
    await expect(fetchAnonymousAnnualOffer({ fetcher, billingApiUrl: 'https://billing.example.test', email: 'customer@example.test', requestId }))
      .rejects.toMatchObject<BillingResponseError>({ billingStatus: 409, billingProblemType: 'payment-already-confirmed' })
  })

  it('recognizes only the canonical 409 plan-not-purchasable offer refresh signal', () => {
    expect(isRenewableAnnualOfferError(new BillingResponseError(
      'Offer expired',
      409,
      'https://api.silentsuite.io/errors/plan-not-purchasable',
    ))).toBe(true)
    expect(isRenewableAnnualOfferError(new BillingResponseError(
      'Wrong status',
      400,
      'https://api.silentsuite.io/errors/plan-not-purchasable',
    ))).toBe(false)
    expect(isRenewableAnnualOfferError(new BillingResponseError(
      'Wrong problem',
      409,
      'https://api.silentsuite.io/errors/payment-reconciliation-required',
    ))).toBe(false)
    expect(isRenewableAnnualOfferError(new TypeError('Failed to fetch'))).toBe(false)
    expect(isRenewableAnnualOfferError(new BillingResponseError(
      'Not signed in',
      401,
      'https://api.silentsuite.io/errors/authentication-failed',
    ))).toBe(false)
  })

  it('attributes only a Billing 401 to authentication', () => {
    expect(isAnnualOfferAuthenticationError(new BillingResponseError('auth', 401, 'https://api.silentsuite.io/errors/authentication-failed'))).toBe(true)
    expect(isAnnualOfferAuthenticationError(new BillingResponseError('auth', 401, null))).toBe(true)
    for (const error of [
      new BillingResponseError('refused', 409, 'https://api.silentsuite.io/errors/plan-not-purchasable'),
      new BillingResponseError('forbidden', 403, null),
      new BillingResponseError('down', 503, 'https://api.silentsuite.io/errors/offer-unavailable'),
      new TypeError('Failed to fetch'),
      new Error('Billing returned an invalid annual offer.'),
      { billingStatus: 401 },
    ]) {
      expect(isAnnualOfferAuthenticationError(error)).toBe(false)
    }
  })

  it('rejects a signup payment response with a different recovery authority', async () => {
    const fetcher = vi.fn<BillingV2Fetch>().mockResolvedValue(new Response(JSON.stringify({
      contractVersion: 2,
      kind: 'btcpay',
      cryptoCheckoutUrl: 'https://btcpay.example.test/i/invoice',
      cryptoInvoiceId: 'invoice',
      cryptoInvoiceLookupToken: token,
      paymentSessionToken: 'different-authority-token-that-is-long-enough-123',
    })))
    await expect(startSignupAnnualPayment({
      fetcher,
      billingApiUrl: 'https://billing.example.test',
      checkoutIntentToken: signedCheckoutIntent,
      email: 'customer@example.test',
      requestKey,
      recoverySecret: token,
      wantsProductUpdates: true,
      rememberDevice: false,
      returnUrl: 'https://app.example.test/signup/pending-payment',
    })).rejects.toThrow('another signup')
  })

  it('rejects a Bitcoin lookup authority that differs from the recovery authority', async () => {
    const fetcher = vi.fn<BillingV2Fetch>().mockResolvedValue(new Response(JSON.stringify({
      contractVersion: 2,
      kind: 'btcpay',
      cryptoCheckoutUrl: 'https://btcpay.example.test/i/invoice',
      cryptoInvoiceId: 'invoice',
      cryptoInvoiceLookupToken: 'different-authority-token-that-is-long-enough-123',
      paymentSessionToken: token,
    })))
    await expect(startSignupAnnualPayment({
      fetcher,
      billingApiUrl: 'https://billing.example.test',
      checkoutIntentToken: signedCheckoutIntent,
      email: 'customer@example.test',
      requestKey,
      recoverySecret: token,
      wantsProductUpdates: true,
      rememberDevice: false,
      returnUrl: 'https://app.example.test/signup/pending-payment',
    })).rejects.toThrow('cryptocurrency recovery')
  })

  it('uses the closed payment-session-owned anonymous recovery contract with capability-only credentials and every bound lineage field', async () => {
    const recovery = {
      contractVersion: 2,
      state: 'open',
      flow: { provider: 'btcpay', status: 'provider_pending' },
    }
    const fetcher = vi.fn<BillingV2Fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify(recovery), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ contractVersion: 2, state: 'closed', flow: null }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ contractVersion: 2, state: 'confirmed', flow: { provider: 'stripe', status: 'provider_confirmed' } }), { status: 200 }))
    const params = { fetcher, billingApiUrl: 'https://billing.example.test', paymentSessionToken: token, recoverySecret: token, requestKey, email: 'customer@example.test' }
    await expect(getAnonymousPaymentSessionRecovery(params)).resolves.toEqual(recovery)
    await expect(cancelAnonymousPaymentSessionRecovery(params)).resolves.toEqual({ contractVersion: 2, state: 'closed', flow: null })
    await expect(reconcileAnonymousPaymentSessionRecovery(params)).resolves.toEqual({ contractVersion: 2, state: 'confirmed', flow: { provider: 'stripe', status: 'provider_confirmed' } })
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      'https://billing.example.test/auth/signup/payment-session/v2/current',
      'https://billing.example.test/auth/signup/payment-session/v2/cancel',
      'https://billing.example.test/auth/signup/payment-session/v2/reconcile',
    ])
    for (const [, init] of fetcher.mock.calls) {
      expect(init).toMatchObject({ method: 'POST', credentials: 'omit' })
      expect(JSON.parse(String(init?.body))).toEqual({ contractVersion: 2, email: 'customer@example.test', requestKey, recoverySecret: token, switchingProfile: 'v1' })
    }
  })

  it('fails closed for 404, 401, a non-200 success, response binding mismatch, and an unrecognized recovery state without trying authenticated endpoints', async () => {
    const fetcher = vi.fn<BillingV2Fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'missing', type: 'not-found' }), { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'unauthorized', type: 'authentication-failed' }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ contractVersion: 2, state: 'closed', flow: null }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ contractVersion: 2, state: 'closed', flow: null, email: 'customer@example.test' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ contractVersion: 2, state: 'unknown', flow: null }), { status: 200 }))
    const params = { fetcher, billingApiUrl: 'https://billing.example.test', paymentSessionToken: token, recoverySecret: token, requestKey, email: 'customer@example.test' }

    await expect(getAnonymousPaymentSessionRecovery(params)).rejects.toMatchObject<BillingResponseError>({ billingStatus: 404, billingProblemType: 'not-found' })
    await expect(cancelAnonymousPaymentSessionRecovery(params)).rejects.toMatchObject<BillingResponseError>({ billingStatus: 401, billingProblemType: 'authentication-failed' })
    await expect(reconcileAnonymousPaymentSessionRecovery(params)).rejects.toThrow('recovery response status')
    await expect(getAnonymousPaymentSessionRecovery(params)).rejects.toThrow('valid annual payment recovery')
    await expect(getAnonymousPaymentSessionRecovery(params)).rejects.toThrow('valid annual payment recovery')

    for (const [url, init] of fetcher.mock.calls) {
      expect(String(url)).toMatch(/\/auth\/signup\/payment-session\/v2\/(current|cancel|reconcile)$/)
      expect(init).toMatchObject({ credentials: 'omit' })
      expect(String(url)).not.toContain('/subscription/')
    }
  })

  it('accepts the same generic closed response for unknown and terminal recovery capability proofs, and rejects mismatched local authority before request', async () => {
    const fetcher = vi.fn<BillingV2Fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ contractVersion: 2, state: 'closed', flow: null }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ contractVersion: 2, state: 'closed', flow: null }), { status: 200 }))
    const params = { fetcher, billingApiUrl: 'https://billing.example.test', paymentSessionToken: token, recoverySecret: token, requestKey, email: 'customer@example.test' }

    await expect(getAnonymousPaymentSessionRecovery(params)).resolves.toEqual({ contractVersion: 2, state: 'closed', flow: null })
    await expect(reconcileAnonymousPaymentSessionRecovery(params)).resolves.toEqual({ contractVersion: 2, state: 'closed', flow: null })
    await expect(cancelAnonymousPaymentSessionRecovery({ ...params, paymentSessionToken: 'Z'.repeat(43) })).rejects.toThrow('recovery context')
    expect(fetcher).toHaveBeenCalledTimes(2)
  })
})

describe('unfinished signup checkout client', () => {
  const params = { billingApiUrl: 'https://billing.example.test/', email: 'customer@example.test', requestId, emailOwnershipToken: signedEmailProof }
  const predecessor = { authorityId, requestKey, invoiceId: 'Inv0ld42' }
  const reply = (body: unknown, status = 200) => vi.fn<BillingV2Fetch>(async () => new Response(JSON.stringify(body), { status }))

  it('inspects with the exact closed body and accepts only closed states', async () => {
    const fetcher = reply({ contractVersion: 2, state: 'restartable', predecessor })
    await expect(inspectUnfinishedSignupCheckout({ ...params, fetcher })).resolves.toEqual({ contractVersion: 2, state: 'restartable', predecessor })
    expect(fetcher.mock.calls[0][0]).toBe('https://billing.example.test/auth/signup/unfinished-checkout/v2')
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toEqual({ contractVersion: 2, email: params.email, requestId, emailOwnershipToken: signedEmailProof })
    for (const state of ['none', 'needs-support']) {
      await expect(inspectUnfinishedSignupCheckout({ ...params, fetcher: reply({ contractVersion: 2, state }) })).resolves.toEqual({ contractVersion: 2, state })
    }
  })

  it.each([
    { contractVersion: 2, state: 'restartable' },
    { contractVersion: 2, state: 'needs-support', predecessor },
    { contractVersion: 2, state: 'restartable', predecessor: { ...predecessor, requestKey: 'not-a-uuid' } },
    { contractVersion: 2, state: 'restartable', predecessor: { ...predecessor, extra: true } },
    { contractVersion: 1, state: 'none' },
    { contractVersion: 2, state: 'released' },
  ])('rejects a malformed inspect reply %#', async (body) => {
    await expect(inspectUnfinishedSignupCheckout({ ...params, fetcher: reply(body) })).rejects.toThrow('valid unfinished checkout state')
  })

  it('releases with literal confirmation and surfaces typed refusals', async () => {
    const fetcher = reply({ contractVersion: 2, state: 'released' })
    await releaseUnfinishedSignupCheckout({ ...params, fetcher, authorityId, invoiceId: 'Inv0ld42' })
    expect(fetcher.mock.calls[0][0]).toBe('https://billing.example.test/auth/signup/unfinished-checkout/v2/release')
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toEqual({
      contractVersion: 2, email: params.email, requestId, emailOwnershipToken: signedEmailProof, authorityId, invoiceId: 'Inv0ld42', confirmNoBitcoinSent: true,
    })
    const refused = releaseUnfinishedSignupCheckout({ ...params, authorityId, invoiceId: 'Inv0ld42',
      fetcher: reply({ type: 'https://api.silentsuite.io/errors/checkout-changed', detail: 'changed' }, 409) })
    await expect(refused).rejects.toSatisfy((err: unknown) => isBillingProblem(err, 409, 'checkout-changed'))
    await expect(releaseUnfinishedSignupCheckout({ ...params, authorityId, invoiceId: 'Inv0ld42', fetcher: reply({ contractVersion: 2, state: 'open' }) }))
      .rejects.toThrow('did not confirm')
  })
})
