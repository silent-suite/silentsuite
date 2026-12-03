import { createHash } from 'node:crypto'
import { runInNewContext } from 'node:vm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { GET } from '../../invite/route'
import { fetchReferralSummary, referralsAvailable, takeSignupInvite } from '../hosted-referrals'
import { referralBenefitCopy } from '../annual-offer-presentation'

const code = 'ABCDEFGHIJKLMNOP'
const storageKey = 'silentsuite-signup-invite'

describe('hosted customer invitations', () => {
  beforeEach(() => sessionStorage.clear())

  it('runs only the pinned inline script, strips the URL first and hands the code off once', async () => {
    const response = GET()
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    const html = await response.text()
    const script = html.match(/<script>([\s\S]+?)<\/script>/)![1]
    expect(html).not.toMatch(/\bsrc=|https?:|<form/i)
    expect(response.headers.get('content-security-policy')).toContain(`default-src 'none'; script-src 'sha256-${createHash('sha256').update(script).digest('base64')}'`)
    const order: string[] = []
    const location = { hash: '#' + code, replace: (target: string) => order.push(target) }
    const history = { replaceState: (_state: unknown, _title: string, target: string) => order.push(target) }
    runInNewContext(script, {
      location, history, sessionStorage: {
        removeItem: (key: string) => sessionStorage.removeItem(key),
        setItem: (key: string, val: string) => { expect(order).toEqual(['/invite']); sessionStorage.setItem(key, val) },
      },
    })
    expect(order).toEqual(['/invite', '/signup'])
    expect(takeSignupInvite()).toBe(code)
    expect(takeSignupInvite()).toBe('')
    sessionStorage.setItem(storageKey, JSON.stringify({ code, expiresAt: Date.now() - 1 }))
    expect(takeSignupInvite()).toBe('')
    sessionStorage.setItem(storageKey, JSON.stringify({ code, expiresAt: Date.now() + 30_000 }))
    runInNewContext(script, { history, location: { ...location, hash: '#invalid' }, sessionStorage })
    expect(takeSignupInvite()).toBe('')
  })

  it('requires explicit public admission and reads it without account credentials', async () => {
    const fetcher = vi.fn(async () => Response.json({ enabled: true }))
    vi.stubGlobal('fetch', fetcher)
    try {
      expect(await referralsAvailable()).toBe(true)
      expect(fetcher).toHaveBeenCalledWith(expect.stringMatching(/\/referrals\/availability$/),
        expect.objectContaining({ cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' }))
      fetcher.mockResolvedValueOnce(Response.json({ enabled: 'true' }))
      expect(await referralsAvailable()).toBe(false)
      fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }))
      expect(await referralsAvailable()).toBe(false)
    } finally { vi.unstubAllGlobals() }
  })

  it('rejects invalid eligibility, codes and counts before display', async () => {
    const summary = { eligible: true, code, cap: 6, pendingCount: 2, earnedCount: 1 }
    for (const change of [{ eligible: false }, { code: 'invalid' }, { pendingCount: -1 }, { earnedCount: 0.1 }, { cap: 7 }]) {
      expect(await fetchReferralSummary(async () => Response.json({ ...summary, ...change }), false)).toBeNull()
    }
    const fetcher = vi.fn(async () => Response.json(summary))
    expect(await fetchReferralSummary(fetcher, true)).toEqual(summary)
    expect(fetcher).toHaveBeenCalledWith(expect.stringMatching(/\/subscription\/referrals\/code$/),
      expect.objectContaining({ method: 'POST', credentials: 'include', cache: 'no-store' }))
  })

  it('shows only the referral and paid-through date supplied by Billing', () => {
    expect(referralBenefitCopy({})).toBeNull()
    expect(referralBenefitCopy({ referralDays: 0 })).toBeNull()
    expect(referralBenefitCopy({ referralDays: 30, referralEntitlementEndsAt: '2028-03-01T00:00:00.000Z' }))
      .toContain('1 March 2028')
  })
})
