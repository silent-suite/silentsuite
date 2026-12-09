// Session refresh and subscription reads that Billing accepts but never answers:
// each request, body read included, ends after 5 seconds and is handled as a
// dropped connection, except that restore skips its sign-out cleanup after a
// timeout.
// Server answers within the limit keep their branches. Real auth store and
// real secure-storage on fake-indexeddb; Billing is stubbed. All data is synthetic.
import 'fake-indexeddb/auto'
import { render, screen } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/app/lib/self-hosted', () => ({
  isSelfHosted: false,
  isCustomServer: (serverUrl?: string) => Boolean(serverUrl && serverUrl !== 'https://server.silentsuite.io'),
}))
vi.mock('@/app/stores/use-toast-store', () => ({ showErrorToast: vi.fn() }))

// Sign-in and sign-out load every account store; a cold, busy runner needs more than 5 s.
vi.setConfig({ testTimeout: 20_000 })

import { AuthProvider } from '@/app/providers/auth-provider'
import { AUTH_REFRESH_RETRY_MESSAGE, useAuthStore, type User } from '../use-auth-store'
import { secureClear, secureGet, secureSet } from '@/app/lib/secure-storage'
import { setSessionScope } from '@/app/lib/session-scope'

const LIMIT_MS = 5_000
const KEY = 'etebase_session'
const SESSION = 'SYNTHETIC-SESSION-REMEMBERED'
const REMEMBERED_MARKER = 'silentsuite-hosted-validation-remembered'
const SPINNER = 'Decrypting your workspace...'
const REFRESH_UNCONFIRMED = { type: 'https://api.silentsuite.io/errors/refresh-unconfirmed', status: 503 }
const account = { id: 'synthetic-user-A', email: 'a@synthetic.invalid', planId: 'pro', isAdmin: false }

type Kind = 'refresh' | 'subscription'
type Call = { kind: Kind | 'other'; url: string; method: string; signal: AbortSignal | undefined }
type Reply = (signal: AbortSignal | undefined) => Promise<Response>

const calls: Call[] = []
const replies: Record<Kind, Reply[]> = { refresh: [], subscription: [] }
const billingCalls = (kind: Kind) => calls.filter(call => call.kind === kind)

const realFetch = globalThis.fetch
let deleteAfterMs = 0
vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input)
  if (!url.includes('/auth/') && !url.endsWith('/subscription')) return realFetch(input, init)
  const kind: Call['kind'] = url.endsWith('/auth/refresh') ? 'refresh' : url.endsWith('/subscription') ? 'subscription' : 'other'
  const signal = init?.signal ?? undefined
  calls.push({ kind, url, method: init?.method ?? 'GET', signal })
  // The DELETE of a rejected session, answered after `deleteAfterMs` of (fake) time.
  if (kind === 'other') {
    const deleted = () => new Response(null, { status: 204 })
    return deleteAfterMs === 0 ? Promise.resolve(deleted()) : new Promise(resolve => setTimeout(() => resolve(deleted()), deleteAfterMs))
  }
  const reply = replies[kind].shift()
  return reply ? reply(signal) : Promise.reject(new Error(`unexpected ${kind} request`))
})
vi.stubGlobal('BroadcastChannel', undefined)

/** Accepted and never answered. As in a browser, an abort rejects fetch with the signal's reason. */
const hang: Reply = signal => new Promise((_resolve, reject) => {
  signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
})

/** Headers arrive and the body never does. As in a browser, an abort errors the body with the signal's reason. */
function stalledBody(status: number, headers: Record<string, string> = {}): Reply {
  return async signal => new Response(new ReadableStream({
    start(controller) {
      signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true })
    },
  }), { status, headers: { 'Content-Type': 'application/json', ...headers } })
}
const bodyHang = stalledBody(200)

/** The server answers with `status` after `afterMs` of (fake) time. As in a browser, an earlier abort rejects with the signal's reason. */
function answer(status: number, body: unknown = {}, afterMs = 0): Reply {
  const respond = () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  return signal => afterMs === 0 ? Promise.resolve(respond()) : new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(respond()), afterMs)
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(signal.reason)
    }, { once: true })
  })
}

/** 503 refresh-unconfirmed with Retry-After: 1. The problem body is read without stream tasks, as in use-auth-store.test.ts. */
const refreshUnconfirmed: Reply = async () => {
  const response = new Response(JSON.stringify(REFRESH_UNCONFIRMED), { status: 503, headers: { 'Retry-After': '1' } })
  response.clone = () => ({ json: async () => REFRESH_UNCONFIRMED }) as Response
  return response
}

async function seedRememberedDevice() {
  await secureSet(KEY, SESSION, { persist: true, owner: account.id })
  setSessionScope(null)
  localStorage.setItem(REMEMBERED_MARKER, JSON.stringify({ userId: account.id, rememberDevice: true, validatedAt: Date.now() }))
}

function snapshot() {
  const s = useAuthStore.getState()
  return { isLoading: s.isLoading, isAuthenticated: s.isAuthenticated, subscriptionStatus: s.subscriptionStatus, userId: s.user?.id ?? null, error: s.error }
}

/**
 * Lets real tasks (IndexedDB, module loads) run until `check` holds, without moving fake
 * time: vi.waitFor advances fake timers on every poll, which would skew the deadline.
 */
async function until(check: () => boolean, realMs = 10_000) {
  const end = performance.now() + realMs
  while (!check()) {
    if (performance.now() > end) throw new Error('condition not reached')
    await new Promise(resolve => setImmediate(resolve))
  }
}

/** Tracks a promise without awaiting it, so a test can show it is still pending. */
function track<T>(promise: Promise<T>) {
  const state: { settled: boolean; value?: T } = { settled: false }
  void promise.then(value => { state.settled = true; state.value = value })
  return state
}

async function startRestore() {
  const restore = track(useAuthStore.getState().restoreSession())
  // Startup reads IndexedDB on real tasks before the first Billing request.
  await until(() => calls.length >= 1)
  await vi.advanceTimersByTimeAsync(0)
  return restore
}

const signedOut = { isLoading: false, isAuthenticated: false, subscriptionStatus: null, userId: null, error: null }

beforeAll(async () => {
  // Load what sign-in and sign-out import on demand, so no timed test pays for a cold load.
  await Promise.all([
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
}, 60_000)

beforeEach(async () => {
  calls.length = 0
  deleteAfterMs = 0
  replies.refresh = []
  replies.subscription = []
  localStorage.clear()
  sessionStorage.clear()
  await secureClear()
  setSessionScope(null)
  useAuthStore.setState({ user: null, isAuthenticated: false, isLoading: false, error: null, pendingSignup: null, subscriptionStatus: null })
  // IndexedDB (fake-indexeddb) schedules with setImmediate, which stays real.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('hosted restore when the refresh never answers', () => {
  it.each([
    ['the response never arrives', hang],
    ['the headers arrive and the body never does', bodyHang],
  ] as const)('enters billing-unavailable mode on a remembered device 5 seconds in: %s', async (_label, reply) => {
    await seedRememberedDevice()
    replies.refresh.push(reply)
    const restore = await startRestore()
    expect(calls[0]).toMatchObject({ kind: 'refresh', method: 'POST' })

    await vi.advanceTimersByTimeAsync(LIMIT_MS - 1)
    expect(restore.settled).toBe(false)
    expect(snapshot()).toMatchObject({ isLoading: true, isAuthenticated: false, subscriptionStatus: null })
    expect(calls[0].signal?.aborted).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await until(() => restore.settled)
    expect(calls[0].signal?.reason).toMatchObject({ name: 'TimeoutError' })
    expect(snapshot()).toEqual({ isLoading: false, isAuthenticated: true, subscriptionStatus: 'billing_unavailable', userId: account.id, error: null })
    expect(await secureGet(KEY, { storedOnly: true })).toBe(SESSION)
    expect(calls).toHaveLength(1)
  })

  it('shows sign-in 5 seconds in when no session is stored', async () => {
    replies.refresh.push(hang)
    const restore = await startRestore()
    expect(await secureGet(KEY, { storedOnly: true })).toBeNull()

    await vi.advanceTimersByTimeAsync(LIMIT_MS - 1)
    expect(restore.settled).toBe(false)
    expect(snapshot()).toMatchObject({ isLoading: true })
    await vi.advanceTimersByTimeAsync(1)
    await until(() => restore.settled)
    expect(snapshot()).toEqual(signedOut)
    expect(calls).toHaveLength(1)
  })

  it('takes the 503 branch 5 seconds in when a 503 body never arrives', async () => {
    await seedRememberedDevice()
    // A real clone() of a stalled body: the abort must reach the clone the problem is read from.
    replies.refresh.push(stalledBody(503, { 'Retry-After': '1' }))
    const restore = await startRestore()

    await vi.advanceTimersByTimeAsync(LIMIT_MS - 1)
    expect(restore.settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => restore.settled)
    expect(calls[0].signal?.reason).toMatchObject({ name: 'TimeoutError' })
    // As for any 503 that is not refresh-unconfirmed: signed out here, stored session kept, no retry.
    expect(snapshot()).toEqual(signedOut)
    expect(await secureGet(KEY, { storedOnly: true })).toBe(SESSION)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls).toHaveLength(1)
  })

  it('ends a refresh-unconfirmed retry 5 seconds in when its 503 body never arrives', async () => {
    await seedRememberedDevice()
    replies.refresh.push(refreshUnconfirmed, stalledBody(503, { 'Retry-After': '1' }))
    const restore = await startRestore()

    await vi.advanceTimersByTimeAsync(1_000)
    expect(calls).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(LIMIT_MS - 1)
    expect(restore.settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => restore.settled)
    expect(calls[1].signal?.reason).toMatchObject({ name: 'TimeoutError' })
    expect(snapshot()).toEqual({ ...signedOut, error: AUTH_REFRESH_RETRY_MESSAGE })
    expect(await secureGet(KEY, { storedOnly: true })).toBe(SESSION)
    expect(calls).toHaveLength(2)
  })

  it.each([2, 3])('bounds refresh-unconfirmed retry request %i the same way', async hungRequest => {
    await seedRememberedDevice()
    for (let request = 1; request < hungRequest; request += 1) replies.refresh.push(refreshUnconfirmed)
    replies.refresh.push(hang)
    const restore = await startRestore()

    // Each refresh-unconfirmed answer waits Retry-After (1 s) before the next request.
    for (let request = 2; request <= hungRequest; request += 1) {
      await vi.advanceTimersByTimeAsync(1_000)
      expect(calls).toHaveLength(request)
    }
    await vi.advanceTimersByTimeAsync(LIMIT_MS - 1)
    expect(restore.settled).toBe(false)
    expect(snapshot()).toMatchObject({ isLoading: true, error: null })

    await vi.advanceTimersByTimeAsync(1)
    await until(() => restore.settled)
    expect(calls[hungRequest - 1].signal?.reason).toMatchObject({ name: 'TimeoutError' })
    // As when a retry's transport fails: the retry message, and the stored session kept.
    expect(snapshot()).toEqual({ ...signedOut, error: AUTH_REFRESH_RETRY_MESSAGE })
    expect(await secureGet(KEY, { storedOnly: true })).toBe(SESSION)
    expect(calls).toHaveLength(hungRequest)
  })

  it('ends the startup spinner when the refresh and the subscription read both hang', async () => {
    await seedRememberedDevice()
    replies.refresh.push(hang)
    replies.subscription.push(hang)
    render(<AuthProvider><div>workspace</div></AuthProvider>)
    expect(screen.getByText(SPINNER)).toBeInTheDocument()
    await until(() => calls.length === 1)

    await vi.advanceTimersByTimeAsync(LIMIT_MS)
    await until(() => billingCalls('subscription').length === 1)
    expect(snapshot()).toMatchObject({ isLoading: false, isAuthenticated: true, subscriptionStatus: 'billing_unavailable', userId: account.id })
    // The provider also waits for the subscription read.
    await vi.advanceTimersByTimeAsync(LIMIT_MS - 1)
    // A hung read settles only through its abort, so the provider is still waiting.
    expect(billingCalls('subscription')[0].signal?.aborted).toBe(false)
    expect(screen.getByText(SPINNER)).toBeInTheDocument()

    await vi.advanceTimersByTimeAsync(1)
    await until(() => screen.queryByText('workspace') !== null)
    expect(screen.queryByText(SPINNER)).not.toBeInTheDocument()
    expect(billingCalls('subscription')[0].signal?.reason).toMatchObject({ name: 'TimeoutError' })
    expect(snapshot()).toMatchObject({ isAuthenticated: true, subscriptionStatus: 'billing_unavailable', userId: account.id })
  })

  it('counts a 401 that would arrive after 5 seconds as no answer on a remembered device', async () => {
    await seedRememberedDevice()
    replies.refresh.push(answer(401, {}, LIMIT_MS + 1_000))
    const restore = await startRestore()

    await vi.advanceTimersByTimeAsync(LIMIT_MS - 1)
    expect(restore.settled).toBe(false)
    expect(snapshot()).toMatchObject({ isLoading: true, isAuthenticated: false })
    await vi.advanceTimersByTimeAsync(1)
    await until(() => restore.settled)
    expect(snapshot()).toEqual({ isLoading: false, isAuthenticated: true, subscriptionStatus: 'billing_unavailable', userId: account.id, error: null })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(snapshot()).toEqual({ isLoading: false, isAuthenticated: true, subscriptionStatus: 'billing_unavailable', userId: account.id, error: null })
    expect(await secureGet(KEY, { storedOnly: true })).toBe(SESSION)
    expect(calls).toHaveLength(1)
  })
})

describe('hosted restore without a valid remembered marker', () => {
  const INVALIDATED = 'silentsuite-hosted-auth-invalidated'

  async function seedExpiredMarker() {
    await seedRememberedDevice()
    // Past the 7-day limit on a remembered marker, so restore treats this device as unmarked.
    localStorage.setItem(REMEMBERED_MARKER, JSON.stringify({ userId: account.id, rememberDevice: true, validatedAt: Date.now() - 8 * 24 * 60 * 60 * 1000 }))
  }

  it.each([
    ['the refresh never answers', hang],
    ['the refresh would answer 200 after 6 seconds', answer(200, { ...account, rememberDevice: true, onboardedAt: null }, LIMIT_MS + 1_000)],
  ] as const)('signs out 5 seconds in and keeps the stored session when %s', async (_label, reply) => {
    await seedExpiredMarker()
    replies.refresh.push(reply)
    const restore = await startRestore()

    await vi.advanceTimersByTimeAsync(LIMIT_MS - 1)
    expect(restore.settled).toBe(false)
    expect(await secureGet(KEY, { storedOnly: true })).toBe(SESSION)
    expect(localStorage.getItem(INVALIDATED)).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    await until(() => restore.settled)
    expect(calls[0].signal?.reason).toMatchObject({ name: 'TimeoutError' })
    expect(snapshot()).toEqual(signedOut)
    // The cleanup that also empties the offline queue did not run.
    expect(await secureGet(KEY, { storedOnly: true })).toBe(SESSION)
    expect(localStorage.getItem(INVALIDATED)).toBeNull()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(snapshot()).toEqual(signedOut)
    expect(calls).toHaveLength(1)
  })

  it('still clears the stored session when the connection drops', async () => {
    await seedExpiredMarker()
    expect(await secureGet(KEY, { storedOnly: true })).toBe(SESSION)
    expect(localStorage.getItem(INVALIDATED)).toBeNull()
    replies.refresh.push(() => Promise.reject(new TypeError('Failed to fetch')))
    const restore = await startRestore()

    await until(() => restore.settled)
    expect(calls[0].signal?.aborted).toBe(false)
    expect(snapshot()).toEqual(signedOut)
    expect(await secureGet(KEY, { storedOnly: true })).toBeNull()
    expect(localStorage.getItem(INVALIDATED)).not.toBeNull()
    // The failed request's deadline ended with restore.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls[0].signal?.aborted).toBe(false)
  })
})

describe('hosted restore when the server answers', () => {
  const ANSWER_AT = LIMIT_MS - 1_000
  const branches = [
    { status: 200, body: { ...account, rememberDevice: true, emailVerified: true, onboardedAt: null }, expected: { isLoading: false, isAuthenticated: true, subscriptionStatus: null, userId: account.id, error: null }, stored: SESSION, deletes: 0 },
    { status: 401, body: {}, expected: signedOut, stored: null, deletes: 1 },
    { status: 403, body: {}, expected: signedOut, stored: null, deletes: 1 },
    { status: 400, body: {}, expected: signedOut, stored: null, deletes: 1 },
    { status: 429, body: {}, expected: signedOut, stored: SESSION, deletes: 0 },
    { status: 500, body: {}, expected: signedOut, stored: SESSION, deletes: 0 },
    { status: 503, body: { type: 'about:blank', status: 503 }, expected: signedOut, stored: SESSION, deletes: 0 },
  ]

  it.each(branches)('takes the $status branch, and nothing changes after the limit passes', async ({ status, body, expected, stored, deletes }) => {
    await seedRememberedDevice()
    replies.refresh.push(answer(status, body, ANSWER_AT))
    const restore = await startRestore()

    await vi.advanceTimersByTimeAsync(ANSWER_AT - 1)
    expect(restore.settled).toBe(false)
    expect(snapshot()).toMatchObject({ isLoading: true, isAuthenticated: false })
    await vi.advanceTimersByTimeAsync(1)
    await until(() => restore.settled)
    const after = snapshot()
    expect(after).toEqual(expected)
    expect(await secureGet(KEY, { storedOnly: true })).toBe(stored)
    expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(deletes)

    await vi.advanceTimersByTimeAsync(60_000)
    expect(snapshot()).toEqual(after)
    expect(billingCalls('refresh')).toHaveLength(1)
    expect(await secureGet(KEY, { storedOnly: true })).toBe(stored)
  })

  it.each(branches)('ends the $status request deadline once restore is done', async ({ status, body, expected }) => {
    await seedRememberedDevice()
    replies.refresh.push(answer(status, body, ANSWER_AT))
    const restore = await startRestore()

    await vi.advanceTimersByTimeAsync(ANSWER_AT - 1)
    expect(restore.settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => restore.settled)
    expect(snapshot()).toEqual(expected)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls[0].signal).toBeInstanceOf(AbortSignal)
    expect(calls[0].signal?.aborted).toBe(false)
  })

  it('ends each refresh-unconfirmed request deadline before the next request', async () => {
    await seedRememberedDevice()
    replies.refresh.push(refreshUnconfirmed, answer(200, { ...account, rememberDevice: true, onboardedAt: null }))
    const restore = await startRestore()

    await vi.advanceTimersByTimeAsync(1_000)
    await until(() => restore.settled)
    expect(snapshot()).toMatchObject({ isLoading: false, isAuthenticated: true, userId: account.id, error: null })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls.map(call => call.signal?.aborted)).toEqual([false, false])
  })

  it.each([
    ['401', 401, {}],
    ['200 for a session this tab cannot confirm', 200, { ...account, rememberDevice: false, onboardedAt: null }],
  ] as const)('ends the refresh deadline before the follow-up request after a %s answer', async (_label, status, body) => {
    await seedRememberedDevice()
    deleteAfterMs = LIMIT_MS + 1_000
    replies.refresh.push(answer(status, body))
    const restore = await startRestore()
    await until(() => calls.some(call => call.method === 'DELETE'))

    await vi.advanceTimersByTimeAsync(LIMIT_MS + 999)
    expect(restore.settled).toBe(false)
    expect(calls[0].signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => restore.settled)
    expect(snapshot()).toEqual(signedOut)
    expect(calls.map(call => call.method)).toEqual(['POST', 'DELETE'])
    expect(calls[0].signal?.aborted).toBe(false)
  })
})

describe('subscription read', () => {
  const signedIn: User = { ...account, rememberDevice: true, onboardedAt: null }

  it.each([
    [null, 'billing_unavailable', 'the response never arrives', hang],
    ['active', 'active', 'the response never arrives', hang],
    [null, 'billing_unavailable', 'the body never arrives', bodyHang],
    ['active', 'active', 'the body never arrives', bodyHang],
  ] as const)('with status %s, ends up %s 5 seconds in when %s', async (before, after, _label, reply) => {
    const notice = { kind: 'trial_ended', endedAt: '2026-12-01T00:00:00.000Z' } as const
    useAuthStore.setState({ user: signedIn, isAuthenticated: true, subscriptionStatus: before, accountNotice: notice })
    replies.subscription.push(reply)
    const read = track(useAuthStore.getState().fetchSubscription())
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(LIMIT_MS - 1)
    expect(read.settled).toBe(false)
    expect(useAuthStore.getState()).toMatchObject({ subscriptionStatus: before, accountNotice: notice })
    await vi.advanceTimersByTimeAsync(1)
    await until(() => read.settled)
    expect(calls[0].signal?.reason).toMatchObject({ name: 'TimeoutError' })
    // The read's network-error branch: the notice is hidden, an existing status kept.
    expect(useAuthStore.getState()).toMatchObject({ user: signedIn, isAuthenticated: true, subscriptionStatus: after, accountNotice: null })
  })

  it.each([200, 500])('ends the deadline once a %s answer is handled', async status => {
    useAuthStore.setState({ user: signedIn, isAuthenticated: true, subscriptionStatus: null })
    replies.subscription.push(answer(status, { status: 'active' }, LIMIT_MS - 1_000))
    const read = track(useAuthStore.getState().fetchSubscription())

    await vi.advanceTimersByTimeAsync(LIMIT_MS - 1_001)
    expect(read.settled).toBe(false)
    expect(calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => read.settled)
    expect(useAuthStore.getState().subscriptionStatus).toBe(status === 200 ? 'active' : null)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls[0].signal).toBeInstanceOf(AbortSignal)
    expect(calls[0].signal?.aborted).toBe(false)
  })
})

describe('billing-unavailable retry', () => {
  const degraded: User = { id: account.id, email: '', planId: 'unknown', isAdmin: false, rememberDevice: true, onboardedAt: null }
  const refreshed = { ...account, rememberDevice: true, emailVerified: true, onboardedAt: null }

  async function startDegraded() {
    await seedRememberedDevice()
    useAuthStore.setState({ user: degraded, isAuthenticated: true, subscriptionStatus: 'billing_unavailable' })
  }

  it.each([
    ['refresh', 'the response never arrives', hang],
    ['subscription', 'the response never arrives', hang],
    ['refresh', 'the body never arrives', bodyHang],
    ['subscription', 'the body never arrives', bodyHang],
  ] as const)('gives up 5 seconds into a %s request when %s', async (hung, _label, reply) => {
    await startDegraded()
    if (hung === 'refresh') {
      replies.refresh.push(reply)
    } else {
      replies.refresh.push(answer(200, refreshed))
      replies.subscription.push(reply)
    }
    const retry = track(useAuthStore.getState().retryBillingConnection())
    await until(() => billingCalls(hung).length === 1)
    await vi.advanceTimersByTimeAsync(0)

    await vi.advanceTimersByTimeAsync(LIMIT_MS - 1)
    expect(retry.settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => retry.settled)
    expect(retry.value).toBe(false)
    expect(billingCalls(hung)[0].signal?.reason).toMatchObject({ name: 'TimeoutError' })
    expect(useAuthStore.getState()).toMatchObject({ user: degraded, isAuthenticated: true, subscriptionStatus: 'billing_unavailable' })
    expect(await secureGet(KEY, { storedOnly: true })).toBe(SESSION)
  })

  it('ends both request deadlines once the retry succeeds', async () => {
    await startDegraded()
    replies.refresh.push(answer(200, refreshed))
    replies.subscription.push(answer(200, { status: 'active' }))
    const retry = track(useAuthStore.getState().retryBillingConnection())

    await until(() => retry.settled)
    expect(retry.value).toBe(true)
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, subscriptionStatus: 'active' })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls.map(call => [call.kind, call.signal?.aborted])).toEqual([['refresh', false], ['subscription', false]])
  })
})
