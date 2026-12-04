// Logout / invalid-session cleanup with the real auth store, the real Etebase
// store destroy(), real account epochs and real secure-storage, offline-queue
// and data-cache on fake-indexeddb. Network calls, the build-mode flag and the
// toast module are stubbed; persistence functions are wrapped
// to observe or inject account switches after the real call completes. All
// data is synthetic.
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Each hook runs while the real call it is attached to is still pending.
const hooks = vi.hoisted(() => ({
  duringCacheClear: null as null | (() => Promise<void>),
  duringQueueClear: null as null | (() => Promise<void>),
  duringSecureClear: null as null | (() => Promise<void>),
  duringMigration: null as null | (() => Promise<void>),
}))
const buildMode = vi.hoisted(() => ({ selfHosted: false }))

async function withHook(clear: Promise<void>, hook: Promise<void> | undefined) {
  const outcomes = await Promise.allSettled([clear, hook])
  for (const result of outcomes) if (result.status === 'rejected') throw result.reason
}

vi.mock('@/app/lib/self-hosted', async importOriginal => {
  const real = await importOriginal<typeof import('@/app/lib/self-hosted')>()
  return { ...real, get isSelfHosted() { return buildMode.selfHosted } }
})

vi.mock('@/app/stores/use-toast-store', () => ({ showErrorToast: vi.fn() }))
vi.mock('@/app/lib/data-cache', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/app/lib/data-cache')>()
  return { ...real, clearAll: (...args: Parameters<typeof real.clearAll>) => withHook(real.clearAll(...args), hooks.duringCacheClear?.()) }
})
vi.mock('@/app/lib/offline-queue', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/app/lib/offline-queue')>()
  return { ...real, clearAll: (...args: Parameters<typeof real.clearAll>) => withHook(real.clearAll(...args), hooks.duringQueueClear?.()) }
})
vi.mock('@/app/lib/secure-storage', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/app/lib/secure-storage')>()
  return {
    ...real,
    secureClear: (...args: Parameters<typeof real.secureClear>) => withHook(real.secureClear(...args), hooks.duringSecureClear?.()),
    migrateFromLocalStorage: async (...args: Parameters<typeof real.migrateFromLocalStorage>) => {
      const pending = real.migrateFromLocalStorage(...args)
      await hooks.duringMigration?.()
      await pending
    },
  }
})

import { useAuthStore } from '../use-auth-store'
import { EtebaseTeardownError, useEtebaseStore } from '../use-etebase-store'
import { getMountedNoteEditor, getNoteObligation, markNoteObligation, registerNoteEditor, resetNoteLifecycle, useNoteStore } from '../use-note-store'
import { getContactOwner, hasContactFieldDraft, registerContactOwner, resetContactLifecycle, setContactFieldDraft } from '../use-contact-store'
import { useCalendarStore } from '../use-calendar-store'
import { usePreferencesStore } from '../use-preferences-store'
import { bumpAccountEpoch, establishLogoutGeneration, getAccountEpoch, LOGOUT_GENERATION_KEY, releaseLogoutGeneration } from '@/app/lib/account-epoch'
import { secureClear, secureGet, secureSet } from '@/app/lib/secure-storage'
import { clearAll as clearQueue, enqueue, getAll, _resetForTests as resetQueue } from '@/app/lib/offline-queue'
import { clearAll as clearCache, ensureEncryptedEnvelope, getMeta, putMeta } from '@/app/lib/data-cache'

const SESSION_A = 'SYNTHETIC-ETEBASE-SESSION-A'
const SESSION_B = 'SYNTHETIC-ETEBASE-SESSION-B'
const FP_A = 'synthetic-fingerprint-A'
const FP_B = 'synthetic-fingerprint-B'
const CUSTOM = 'https://synthetic-selfhost.invalid'
const INVALIDATED = 'silentsuite-hosted-auth-invalidated'
const pendingKey = (generation: string | null) => `silentsuite-device-signout-pending/${generation}`
const userA = { id: 'synthetic-user-A', email: 'a@synthetic.invalid', planId: 'pro', isAdmin: false, onboardedAt: null }
const userB = { ...userA, id: 'synthetic-user-B', email: 'b@synthetic.invalid' }

const fetchMock = vi.fn()
const syncLogoutMock = vi.fn()
const etebaseLogIn = vi.hoisted(() => vi.fn())
const etebaseSignUp = vi.hoisted(() => vi.fn())
vi.mock('@/app/lib/etebase-auth', async importOriginal => ({
  ...await importOriginal<typeof import('@/app/lib/etebase-auth')>(),
  etebaseLogIn,
  etebaseSignUp,
  issueBillingLinkProof: vi.fn().mockResolvedValue('synthetic-proof'),
}))
const realFetch = globalThis.fetch
// Module/WASM loading keeps the real loader; only explicit network routes are stubbed.
vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input)
  if (url.endsWith('/api/v1/authentication/logout/')) return syncLogoutMock(input, init)
  return url.includes('/auth/') || url.endsWith('/subscription') ? fetchMock(input, init) : realFetch(input, init)
})
vi.stubGlobal('BroadcastChannel', undefined)

async function seed(session: string, fingerprint: string, itemUid: string) {
  await secureSet('etebase_session', session, { persist: true, owner: session === SESSION_B ? userB.id : userA.id })
  // A delete mutation carries no plaintext content, so the real queue accepts it.
  await enqueue({ type: 'delete', collectionType: 'notes', collectionUid: 'nb-1', itemUid }, { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
  await putMeta({ accountFingerprint: fingerprint, cacheSchemaVersion: 1, lastInvalidatedAt: null })
}

async function persisted() {
  return {
    session: await rawSession(),
    queue: (await getAll()).map(entry => entry.itemUid),
    meta: (await getMeta())?.accountFingerprint ?? null,
  }
}

const RETAINED_A = { session: SESSION_A, queue: ['note-a'], meta: FP_A }
const CLEARED = { session: null, queue: [], meta: null }

/** Synthetic account B establishing itself in login order: invalidate, publish, clear queue, persist. */
async function establishB() {
  // These teardown fixtures inject an already admitted replacement. Tests of
  // actual admission call login instead of publishing a user from the fixture.
  localStorage.removeItem(pendingKey(localStorage.getItem(LOGOUT_GENERATION_KEY)))
  localStorage.removeItem(INVALIDATED)
  bumpAccountEpoch()
  useAuthStore.setState({ user: userB, isAuthenticated: true })
  await clearQueue()
  await seed(SESSION_B, FP_B, 'note-b')
}

const B_PERSISTED = { session: SESSION_B, queue: ['note-b'], meta: FP_B }

function signInA() {
  useAuthStore.setState({ user: userA, isAuthenticated: true })
  useEtebaseStore.setState({ accountFingerprint: FP_A })
}

beforeEach(async () => {
  buildMode.selfHosted = false
  releaseLogoutGeneration()
  document.cookie = 'is_admin=; path=/; max-age=0'
  fetchMock.mockReset()
  etebaseLogIn.mockReset().mockResolvedValue({ savedSession: SESSION_B, accountFingerprint: FP_B })
  etebaseSignUp.mockReset().mockResolvedValue({ savedSession: SESSION_B, accountFingerprint: FP_B })
  syncLogoutMock.mockReset().mockResolvedValue(new Response(null, { status: 204 }))
  hooks.duringCacheClear = null
  hooks.duringQueueClear = null
  hooks.duringSecureClear = null
  hooks.duringMigration = null
  vi.restoreAllMocks()
  resetNoteLifecycle()
  resetContactLifecycle()
  localStorage.clear()
  sessionStorage.clear()
  await resetQueue()
  await clearQueue()
  await clearCache()
  await secureClear()
  useEtebaseStore.setState({ syncEngine: null, account: null })
  useNoteStore.setState({ notes: [] })
  expect(await persisted()).toEqual(CLEARED)
  // S2b: also clear the not-yet-declared hostedAccess field (test-local cast; no app stub).
  useAuthStore.setState({ user: null, isAuthenticated: false, isLoading: false, error: null, pendingSignup: null, subscriptionStatus: null, ...{ hostedAccess: null } } as Partial<ReturnType<typeof useAuthStore.getState>>)
  await seed(SESSION_A, FP_A, 'note-a')
  expect(await persisted()).toEqual(RETAINED_A)
})

describe('sync server sign-out', () => {
  const accountA = () => ({ serverUrl: 'https://sync.synthetic.invalid/base/', authToken: 'synthetic-token-A' })

  beforeEach(() => {
    signInA()
    useEtebaseStore.setState({ account: accountA() })
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))
  })

  afterEach(() => vi.useRealTimers())

  it.each(['https://sync.synthetic.invalid/base', 'https://sync.synthetic.invalid/base/'])(
    'revokes the departing token once at its server before teardown: %s', async serverUrl => {
      const departing = { ...accountA(), serverUrl }
      useEtebaseStore.setState({ account: departing })
      syncLogoutMock.mockImplementation(async (_input, init) => {
        expect(useAuthStore.getState().isAuthenticated).toBe(false)
        expect(useEtebaseStore.getState().account).toBe(departing)
        expect(new Headers(init.headers).get('Authorization')).toBe('Token synthetic-token-A')
        expect(init.method).toBe('POST')
        expect(init.credentials).toBe('omit')
        return new Response(null, { status: 204 })
      })

      await useAuthStore.getState().logout()

      expect(syncLogoutMock).toHaveBeenCalledTimes(1)
      expect(String(syncLogoutMock.mock.calls[0][0])).toBe('https://sync.synthetic.invalid/base/api/v1/authentication/logout/')
      expect(await persisted()).toEqual(CLEARED)
    },
  )

  it.each(['reject', 'throw'] as const)('still clears local material when revocation fails: %s', async failure => {
    syncLogoutMock.mockImplementation(() => {
      if (failure === 'throw') throw new TypeError('synthetic offline failure')
      return Promise.reject(new TypeError('synthetic offline failure'))
    })
    await useAuthStore.getState().logout()
    expect(syncLogoutMock).toHaveBeenCalledTimes(1)
    expect(await persisted()).toEqual(CLEARED)
  })

  it('revokes a self-hosted build session without contacting billing', async () => {
    buildMode.selfHosted = true
    await useAuthStore.getState().logout()
    expect(syncLogoutMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await persisted()).toEqual(CLEARED)
  })

  it('bounds a hanging revocation, handles its late rejection and invalidates hosted restore', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let rejectRequest!: (reason: Error) => void
    syncLogoutMock.mockImplementation(() => new Promise((_resolve, reject) => { rejectRequest = reject }))
    const logout = useAuthStore.getState().logout()
    await vi.waitFor(() => expect(syncLogoutMock).toHaveBeenCalledTimes(1))
    const signal = syncLogoutMock.mock.calls[0][1].signal as AbortSignal
    await vi.advanceTimersByTimeAsync(2000)
    await logout
    expect(signal.aborted).toBe(true)
    expect(await persisted()).toEqual(CLEARED)
    expect(localStorage.getItem(INVALIDATED)).not.toBeNull()
    rejectRequest(new Error('synthetic late failure'))
    await Promise.resolve()
    fetchMock.mockClear()
    await useAuthStore.getState().restoreSession()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
  })

  it('bounds an aborted hosted DELETE and still blocks reuse of its server session', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    fetchMock.mockImplementation(() => new Promise(() => {}))
    const logout = useAuthStore.getState().logout()
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const signal = fetchMock.mock.calls[0][1].signal as AbortSignal
    await vi.advanceTimersByTimeAsync(2000)
    await logout
    expect(signal.aborted).toBe(true)
    expect(await persisted()).toEqual(CLEARED)
    expect(localStorage.getItem(INVALIDATED)).not.toBeNull()
    fetchMock.mockReset().mockResolvedValue(new Response(JSON.stringify({ ...userA, rememberDevice: true })))
    await useAuthStore.getState().restoreSession()
    expect(await useAuthStore.getState().refreshSession()).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('keeps the newer account while the departing token request is pending', async () => {
    let finish!: (value: Response) => void
    syncLogoutMock.mockImplementation(() => new Promise<Response>(resolve => { finish = resolve }))
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => String(input).endsWith('/auth/token-exchange')
      ? Response.json({ ...userB, rememberDevice: true })
      : new Response(null, { status: 204 }))
    const logout = useAuthStore.getState().logout()
    await vi.waitFor(() => expect(syncLogoutMock).toHaveBeenCalledTimes(1))
    await useAuthStore.getState().login(userB.email, 'synthetic-password', undefined, true)
    expect(useAuthStore.getState().user?.id).toBe(userB.id)
    await enqueue({ type: 'delete', collectionType: 'notes', collectionUid: 'nb-1', itemUid: 'note-b' }, { accountEpoch: getAccountEpoch(), accountFingerprint: FP_B })
    await putMeta({ accountFingerprint: FP_B, cacheSchemaVersion: 1, lastInvalidatedAt: null })
    const accountB = { serverUrl: 'https://other.synthetic.invalid', authToken: 'synthetic-token-B' }
    useEtebaseStore.setState({ account: accountB })
    finish(new Response(null, { status: 204 }))
    await logout
    expect(syncLogoutMock).toHaveBeenCalledTimes(1)
    expect(new Headers(syncLogoutMock.mock.calls[0][1].headers).get('Authorization')).toBe('Token synthetic-token-A')
    expect(useEtebaseStore.getState().account).toBe(accountB)
    expect(accountB.authToken).toBe('synthetic-token-B')
    expect(await persisted()).toEqual(B_PERSISTED)
    expect(localStorage.getItem(INVALIDATED)).toBeNull()
  })

  it('does not revoke a replacement account published by a signed-out subscriber', async () => {
    const accountB = { serverUrl: 'https://other.synthetic.invalid', authToken: 'synthetic-token-B' }
    const unsubscribe = useAuthStore.subscribe(state => {
      if (state.user !== null) return
      unsubscribe()
      bumpAccountEpoch()
      useEtebaseStore.setState({ account: accountB })
      useAuthStore.setState({ user: userB, isAuthenticated: true })
    })
    try {
      await useAuthStore.getState().logout()
      expect(syncLogoutMock).not.toHaveBeenCalled()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(useEtebaseStore.getState().account).toBe(accountB)
      expect(useAuthStore.getState().user).toBe(userB)
    } finally { unsubscribe() }
  })

  it.each(['account', 'token'] as const)('skips revocation when the departing %s is missing and still clears locally', async missing => {
    useEtebaseStore.setState({ account: missing === 'account' ? null : { ...accountA(), authToken: null } })
    await useAuthStore.getState().logout()
    expect(syncLogoutMock).not.toHaveBeenCalled()
    expect(await persisted()).toEqual(CLEARED)
  })

  it('does not revoke from a tab whose logout generation was superseded', async () => {
    establishLogoutGeneration(localStorage.getItem(LOGOUT_GENERATION_KEY))
    localStorage.setItem(LOGOUT_GENERATION_KEY, 'synthetic-newer-logout-generation')
    await useAuthStore.getState().logout()
    await vi.waitFor(() => expect(useEtebaseStore.getState().account).toBeNull())
    expect(syncLogoutMock).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await persisted()).toEqual(RETAINED_A)
  })

  it('does not revoke the sync token during invalid-hosted-auth cleanup', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 401 }))
    expect(await useAuthStore.getState().refreshSession()).toBe(false)
    expect(syncLogoutMock).not.toHaveBeenCalled()
    expect(await persisted()).toEqual(CLEARED)
  })
})

describe('logout cleanup with real Etebase teardown', () => {
  it('custom-server logout clears session, queue and cache, and restore stays signed out', async () => {
    localStorage.setItem('silentsuite-server-url', CUSTOM)
    signInA()
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))

    await useAuthStore.getState().logout()

    expect(useEtebaseStore.getState().accountFingerprint).toBeNull()
    expect(await persisted()).toEqual(CLEARED)
    expect(localStorage.getItem('silentsuite-server-url')).toBeNull()

    await useAuthStore.getState().restoreSession()
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
    expect(useAuthStore.getState().user).toBeNull()
  })

  it('hosted logout clears local material and marks hosted auth invalidated', async () => {
    signInA()
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))

    await useAuthStore.getState().logout()

    expect(await persisted()).toEqual(CLEARED)
    expect(localStorage.getItem(INVALIDATED)).not.toBeNull()
  })

  it('hosted logout still clears when the server-session DELETE fails, and restore does not re-sign in', async () => {
    signInA()
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))

    await useAuthStore.getState().logout()

    expect(await persisted()).toEqual(CLEARED)
    expect(localStorage.getItem(INVALIDATED)).not.toBeNull()

    // A still-valid server cookie would answer 200; restore must not ask.
    fetchMock.mockReset()
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ id: userA.id, email: userA.email, rememberDevice: true })))
    await useAuthStore.getState().restoreSession()
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('logout after a reset store failure past teardown still clears persistent material', async () => {
    signInA()
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))
    vi.spyOn(useNoteStore, 'setState').mockImplementationOnce(() => { throw new Error('synthetic reset failure') })

    await useAuthStore.getState().logout()

    expect(await persisted()).toEqual(CLEARED)
  })

  it('logout after a reset failure before teardown falls back to destroy and still clears', async () => {
    signInA()
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))
    const getState = useEtebaseStore.getState
    vi.spyOn(useEtebaseStore, 'getState').mockImplementationOnce(() => { throw new Error('synthetic teardown lookup failure') })

    await useAuthStore.getState().logout()

    expect(getState().accountFingerprint).toBeNull()
    expect(await persisted()).toEqual(CLEARED)
  })
})

describe('refreshSession cleanup and publication with real Etebase teardown', () => {
  it('401 clears persistent material', async () => {
    signInA()
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)
    expect(useAuthStore.getState().user).toBeNull()
    expect(await persisted()).toEqual(CLEARED)
  })

  it('unremembered device without a live tab clears persistent material', async () => {
    signInA()
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id: userA.id, email: userA.email, rememberDevice: false })))
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)
    expect(useAuthStore.getState().user).toBeNull()
    expect(await persisted()).toEqual(CLEARED)
  })

  it('a different hosted user resets departing state and publishes the new user', async () => {
    signInA()
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id: userB.id, email: userB.email, rememberDevice: true })))

    expect(await useAuthStore.getState().refreshSession()).toBe(true)
    expect(useEtebaseStore.getState().accountFingerprint).toBeNull()
    expect(useAuthStore.getState().user?.id).toBe(userB.id)
    expect(useAuthStore.getState().isAuthenticated).toBe(true)
  })

  it('the same hosted user publishes without a reset', async () => {
    signInA()
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id: userA.id, email: userA.email, rememberDevice: true })))
    const before = getAccountEpoch()

    expect(await useAuthStore.getState().refreshSession()).toBe(true)
    expect(getAccountEpoch()).toBe(before)
    expect(useEtebaseStore.getState().accountFingerprint).toBe(FP_A)
  })

  it('a different-user refresh does not publish over account C established in a microtask queued by the last reset', async () => {
    signInA()
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id: userB.id, email: userB.email, rememberDevice: true })))
    const userC = { ...userA, id: 'synthetic-user-C', email: 'c@synthetic.invalid' }
    const realReset = usePreferencesStore.getState().resetSyncedPreferences
    let cPublished = false
    usePreferencesStore.setState({ resetSyncedPreferences: () => {
      realReset()
      queueMicrotask(() => {
        bumpAccountEpoch()
        useAuthStore.setState({ user: userC, isAuthenticated: true })
        cPublished = true
      })
    } })
    try {
      expect(await useAuthStore.getState().refreshSession()).toBe(false)
      expect(cPublished).toBe(true)
      expect(useAuthStore.getState().user?.id).toBe(userC.id)
    } finally {
      usePreferencesStore.setState({ resetSyncedPreferences: realReset })
    }
  })

  it('a different-user refresh does not publish after a login reentrantly invalidates the boundary during teardown', async () => {
    signInA()
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id: userB.id, email: userB.email, rememberDevice: true })))
    // A login that has bumped the epoch but not yet published its user.
    const unsubscribe = useEtebaseStore.subscribe(() => { unsubscribe(); bumpAccountEpoch() })

    expect(await useAuthStore.getState().refreshSession()).toBe(false)
    expect(useAuthStore.getState().user?.id).toBe(userA.id)
  })
})

describe('departing cleanup never removes a newly established account', () => {
  it('account B established during the server-session DELETE keeps everything', async () => {
    signInA()
    let finishDelete!: (response: Response) => void
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { finishDelete = resolve }))

    const logout = useAuthStore.getState().logout()
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    await secureClear()
    await clearQueue()
    await establishB()
    finishDelete(new Response(null, { status: 204 }))
    await logout

    expect(useAuthStore.getState().user?.id).toBe(userB.id)
    expect(await persisted()).toEqual({ session: SESSION_B, queue: ['note-b'], meta: FP_B })
  })

  it('a login reentrantly invalidating the boundary inside the departing teardown is not adopted as the owner', async () => {
    signInA()
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))
    // A login that has bumped the epoch but not yet published its user.
    const unsubscribe = useEtebaseStore.subscribe(() => { unsubscribe(); bumpAccountEpoch() })

    await useAuthStore.getState().logout()

    // Nothing persistent may be cleared once another operation owns the boundary.
    expect(await persisted()).toEqual(RETAINED_A)
    expect(localStorage.getItem(INVALIDATED)).toBeNull()
  })

  it.each(['duringCacheClear', 'duringQueueClear', 'duringSecureClear'] as const)(
    'account B established while the departing %s is pending keeps its user and new persistent material',
    async (hook) => {
      signInA()
      fetchMock.mockResolvedValue(new Response(null, { status: 204 }))
      hooks[hook] = async () => {
        hooks[hook] = null
        await establishB()
      }

      await useAuthStore.getState().logout()

      expect(hooks[hook]).toBeNull() // the injection really ran
      expect(useAuthStore.getState().user?.id).toBe(userB.id)
      expect(await persisted()).toEqual(B_PERSISTED)
      expect(localStorage.getItem(INVALIDATED)).toBeNull()
    },
  )

  it('account C established in a microtask queued by the last reset stops the departing persistent cleanup', async () => {
    signInA()
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))
    const userC = { ...userA, id: 'synthetic-user-C', email: 'c@synthetic.invalid' }
    const realReset = usePreferencesStore.getState().resetSyncedPreferences
    let cPublished = false
    usePreferencesStore.setState({ resetSyncedPreferences: () => {
      realReset()
      if (cPublished) return
      queueMicrotask(() => {
        bumpAccountEpoch()
        useAuthStore.setState({ user: userC, isAuthenticated: true })
        cPublished = true
      })
    } })
    try {
      await useAuthStore.getState().logout()
      expect(cPublished).toBe(true)
      expect(useAuthStore.getState().user?.id).toBe(userC.id)
      expect(await persisted()).toEqual(RETAINED_A)
      expect(localStorage.getItem(INVALIDATED)).toBeNull()
    } finally {
      usePreferencesStore.setState({ resetSyncedPreferences: realReset })
    }
  })

  it('a syncEngine.stop() that re-enters account setup stops every later old-account reset and removal', async () => {
    signInA()
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))
    const noteB = [{ id: 'synthetic-note-b' }] as never
    useEtebaseStore.setState({ syncEngine: { stop: () => {
      bumpAccountEpoch()
      useAuthStore.setState({ user: userB, isAuthenticated: true })
      useNoteStore.setState({ notes: noteB })
    } } as never })

    await useAuthStore.getState().logout()

    expect(useAuthStore.getState().user?.id).toBe(userB.id)
    expect(useEtebaseStore.getState().accountFingerprint).toBe(FP_A) // teardown did not clear the new owner's store
    expect(useNoteStore.getState().notes).toBe(noteB)
    expect(await persisted()).toEqual(RETAINED_A)
  })

  it('a store subscriber that re-enters account setup stops every later old-account reset and removal', async () => {
    signInA()
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))
    const noteB = [{ id: 'synthetic-note-b' }] as never
    const unsubscribe = useCalendarStore.subscribe(() => {
      unsubscribe()
      bumpAccountEpoch()
      useAuthStore.setState({ user: userB, isAuthenticated: true })
      useNoteStore.setState({ notes: noteB })
    })

    await useAuthStore.getState().logout()

    expect(useAuthStore.getState().user?.id).toBe(userB.id)
    expect(useNoteStore.getState().notes).toBe(noteB)
    expect(await persisted()).toEqual(RETAINED_A)
  })
})

describe('teardown token contract', () => {
  it('a syncEngine.stop() failure after invalidation exposes the token and cleanup continues', async () => {
    signInA()
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))
    useEtebaseStore.setState({ syncEngine: { stop: () => { throw new Error('synthetic stop failure') } } as never })
    const before = getAccountEpoch()

    let thrown: unknown
    try { useEtebaseStore.getState().destroy() } catch (err) { thrown = err }
    expect(thrown).toBeInstanceOf(EtebaseTeardownError)
    expect((thrown as EtebaseTeardownError).epoch).toBe(before + 1)

    await useAuthStore.getState().logout()
    expect(await persisted()).toEqual(CLEARED)
  })

  it('a teardown subscriber that throws without a new account boundary does not stop logout cleanup', async () => {
    signInA()
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))
    let throws = 0
    const unsubscribe = useEtebaseStore.subscribe(() => {
      throws += 1
      throw new Error('synthetic subscriber failure')
    })
    try {
      await useAuthStore.getState().logout()
      expect(throws).toBeGreaterThan(0)
      expect(await persisted()).toEqual(CLEARED)
      expect(localStorage.getItem(INVALIDATED)).not.toBeNull()

      const before = getAccountEpoch()
      let thrown: unknown
      try { useEtebaseStore.getState().destroy() } catch (err) { thrown = err }
      expect(thrown).toBeInstanceOf(EtebaseTeardownError)
      expect((thrown as EtebaseTeardownError).epoch).toBe(before + 1)
    } finally {
      unsubscribe()
    }
  })

  it('a teardown subscriber that establishes another account and then throws stops the departing cleanup', async () => {
    signInA()
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))
    const userC = { ...userA, id: 'synthetic-user-C', email: 'c@synthetic.invalid' }
    const unsubscribe = useEtebaseStore.subscribe(() => {
      unsubscribe()
      bumpAccountEpoch()
      useAuthStore.setState({ user: userC, isAuthenticated: true })
      throw new Error('synthetic subscriber failure after account switch')
    })

    await useAuthStore.getState().logout()

    expect(useAuthStore.getState().user?.id).toBe(userC.id)
    expect(await persisted()).toEqual(RETAINED_A)
    expect(localStorage.getItem(INVALIDATED)).toBeNull()
  })

  it('a nested typed teardown failure inside a subscriber is stamped with the outer token, not adopted', async () => {
    signInA()
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))
    // Logout gives up its user before teardown, so the epoch token is the only ownership signal here.
    const unsubscribe = useEtebaseStore.subscribe(() => {
      unsubscribe()
      useEtebaseStore.setState({ syncEngine: { stop: () => { throw new Error('synthetic nested stop failure') } } as never })
      useEtebaseStore.getState().destroy()
    })
    const before = getAccountEpoch()
    let thrown: unknown
    try { useEtebaseStore.getState().destroy() } catch (err) { thrown = err }
    expect(thrown).toBeInstanceOf(EtebaseTeardownError)
    expect((thrown as EtebaseTeardownError).epoch).toBe(before + 1)
    expect(getAccountEpoch()).toBe(before + 2)
    useEtebaseStore.setState({ syncEngine: null })
  })

  it.each([0, 1, 2])('cleanup and different-user publication hold when teardown bumps %i time(s)', async (bumps) => {
    const realDestroy = useEtebaseStore.getState().destroy
    useEtebaseStore.setState({ destroy: () => {
      let token = getAccountEpoch()
      for (let i = 0; i < bumps; i += 1) token = bumpAccountEpoch()
      useEtebaseStore.setState({ accountFingerprint: null })
      return token
    } })
    try {
      signInA()
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id: userB.id, email: userB.email, rememberDevice: true })))
      expect(await useAuthStore.getState().refreshSession()).toBe(true)
      expect(useAuthStore.getState().user?.id).toBe(userB.id)

      fetchMock.mockResolvedValue(new Response(null, { status: 204 }))
      await useAuthStore.getState().logout()
      expect(await persisted()).toEqual(CLEARED)
    } finally {
      useEtebaseStore.setState({ destroy: realDestroy })
    }
  })
})

const USER_C = { ...userA, id: 'synthetic-user-C', email: 'c@synthetic.invalid' }
const CALLERS = ['restoreSession', 'retryBillingConnection'] as const
type Caller = typeof CALLERS[number]

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function abortClears(database: string, remaining = Infinity) {
  const clear = IDBObjectStore.prototype.clear
  const aborting = new WeakSet<IDBTransaction>()
  return vi.spyOn(IDBObjectStore.prototype, 'clear').mockImplementation(function (this: IDBObjectStore) {
    const request = clear.call(this)
    if (this.transaction.db.name === database && remaining > 0 && !aborting.has(this.transaction)) {
      remaining -= 1
      aborting.add(this.transaction)
      // Abort after the requests are queued but before the transaction commits.
      request.addEventListener('success', () => this.transaction.abort(), { once: true })
    }
    return request
  })
}

async function openAlarms(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('silentsuite-alarms', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('alarms', { keyPath: 'id' })
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function alarmKeys(): Promise<IDBValidKey[]> {
  const db = await openAlarms()
  return new Promise((resolve, reject) => {
    const tx = db.transaction('alarms', 'readonly')
    const request = tx.objectStore('alarms').getAllKeys()
    tx.oncomplete = () => { db.close(); resolve(request.result) }
    tx.onabort = () => { db.close(); reject(tx.error) }
  })
}

function rawSecureKeys(): Promise<IDBValidKey[]> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('silentsuite-secure')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction('keyval', 'readonly')
      const keys = tx.objectStore('keyval').getAllKeys()
      tx.oncomplete = () => { db.close(); resolve(keys.result) }
      tx.onabort = () => { db.close(); reject(tx.error) }
    }
  })
}

function rawCacheEnvelope(): Promise<CryptoKey | undefined> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('silentsuite-data-cache')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction('crypto', 'readonly')
      const request = tx.objectStore('crypto').get('envelope-key')
      tx.oncomplete = () => { db.close(); resolve(request.result) }
      tx.onabort = () => { db.close(); reject(tx.error) }
    }
  })
}

async function rawSession(): Promise<string | null> {
  const { record, key } = await new Promise<{ record: { iv: Uint8Array<ArrayBuffer>; ct: ArrayBuffer } | string | undefined; key: CryptoKey }>((resolve, reject) => {
    const open = indexedDB.open('silentsuite-secure')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction('keyval', 'readonly')
      const store = tx.objectStore('keyval')
      const record = store.get('etebase_session')
      const key = store.get('etebase_session_key')
      tx.oncomplete = () => { db.close(); resolve({ record: record.result, key: key.result }) }
      tx.onabort = () => { db.close(); reject(tx.error) }
    }
  })
  if (record === undefined) return null
  if (typeof record === 'string') return record
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: record.iv }, key, record.ct)
  return new TextDecoder().decode(plaintext)
}

describe('remembered sessions after a browser restart', () => {
  it.each(['self-hosted', 'custom', 'hosted', 'hosted offline'])('restores an existing %s session with a historical generation', async mode => {
    localStorage.setItem(LOGOUT_GENERATION_KEY, 'historical-sign-out')
    buildMode.selfHosted = mode === 'self-hosted'
    if (mode === 'custom') localStorage.setItem('silentsuite-server-url', CUSTOM)
    if (mode === 'custom' || mode === 'self-hosted') localStorage.setItem(INVALIDATED, 'historical')
    if (mode === 'hosted') routeBilling(() => Response.json({ ...userA, rememberDevice: true }))
    if (mode === 'hosted offline') {
      localStorage.setItem('silentsuite-hosted-validation-remembered', JSON.stringify({ userId: userA.id, rememberDevice: true, validatedAt: Date.now() }))
      routeBilling(() => Promise.reject(new TypeError('offline')))
    }
    await useAuthStore.getState().restoreSession()
    expect(useAuthStore.getState().isAuthenticated).toBe(true)
    expect(await persisted()).toEqual(RETAINED_A)
  })

  it('finishes local sign-out while the server request is still pending', async () => {
    signInA()
    const request = deferred<Response>()
    routeBilling(() => Response.json({ ...userA, rememberDevice: true }), () => request.promise)
    const logout = useAuthStore.getState().logout()
    try {
      await vi.waitFor(async () => expect(await persisted()).toEqual(CLEARED), { timeout: 500 })
      expect(useAuthStore.getState().isAuthenticated).toBe(false)
    } finally {
      request.resolve(new Response(null, { status: 204 }))
      await logout
    }
  })

  it.each([false, true])('restarts pending cleanup and preserves a paid signup checkpoint (same tab: %s)', async sameTab => {
    const generation = 'pending-sign-out'
    localStorage.setItem(LOGOUT_GENERATION_KEY, generation)
    localStorage.setItem(pendingKey(generation), '1')
    if (sameTab) establishLogoutGeneration(generation)
    useAuthStore.getState().prepareSignupDraft(userB.email, false, true)
    sessionStorage.setItem('silentsuite-pending-crypto-invoice', 'synthetic-checkpoint')
    const pending = useAuthStore.getState().pendingSignup
    await useAuthStore.getState().restoreSession()
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
    expect(useAuthStore.getState().pendingSignup).toBe(pending)
    expect(sessionStorage.getItem('silentsuite-signup-in-progress')).toBe('true')
    expect(sessionStorage.getItem('silentsuite-pending-crypto-invoice')).toBe('synthetic-checkpoint')
    expect(localStorage.getItem(pendingKey(generation))).toBeNull()
    expect(await persisted()).toEqual(CLEARED)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each((['restoreSession', 'refreshSession', 'retryBillingConnection'] as const).flatMap(caller => [
    [caller, 'pending'] as const, [caller, 'finished'] as const,
  ]))('%s discards work started before another tab signed out (%s)', async (caller, status) => {
    const response = deferred<Response>()
    routeBilling(() => response.promise)
    const published: unknown[] = []
    const unsubscribe = useAuthStore.subscribe(state => { if (state.user) published.push(state.user) })
    try {
      const auth = useAuthStore.getState()[caller]()
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
      localStorage.setItem(LOGOUT_GENERATION_KEY, 'other-tab-signed-out')
      if (status === 'pending') localStorage.setItem(pendingKey('other-tab-signed-out'), '1')
      localStorage.setItem(INVALIDATED, 'sign-out')
      response.resolve(Response.json({ ...userA, rememberDevice: true, isAdmin: true }))
      await auth
      expect(published).toEqual([])
      expect(document.cookie).not.toContain('is_admin=true')
      expect(localStorage.getItem(INVALIDATED)).toBe('sign-out')
      expect(localStorage.getItem(pendingKey('other-tab-signed-out'))).toBe(status === 'pending' ? '1' : null)
    } finally {
      unsubscribe()
    }
  })

  it('cleans up locally when the logout generation write leaves its previous value', async () => {
    const prior = 'previous-sign-out'
    localStorage.setItem(LOGOUT_GENERATION_KEY, prior)
    const setItem = Storage.prototype.setItem
    const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === LOGOUT_GENERATION_KEY) return
      return setItem.call(this, key, value)
    })
    signInA()
    const server = deferred<Response>()
    routeBilling(() => Response.json({ ...userA, rememberDevice: true }), () => server.promise)
    const logout = useAuthStore.getState().logout()
    try {
      expect(localStorage.getItem(LOGOUT_GENERATION_KEY)).toBe(prior)
      expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
      await vi.waitFor(async () => expect(await rawSecureKeys()).toEqual([]))
      expect(await useAuthStore.getState().refreshSession()).toBe(false)
    } finally {
      server.resolve(new Response(null, { status: 204 }))
      await logout
      storage.mockRestore()
    }
    expect(await persisted()).toEqual(CLEARED)
  })
})

describe('a verified replacement during pending sign-out', () => {
  it('preserves a replacement login and its queue after a departing cache clear aborts', async () => {
    buildMode.selfHosted = true
    expect(await ensureEncryptedEnvelope()).toBe(true)
    expect(await rawCacheEnvelope()).toBeDefined()
    const abort = abortClears('silentsuite-data-cache', 1)
    signInA()
    await useAuthStore.getState().logout()
    const pending = pendingKey(localStorage.getItem(LOGOUT_GENERATION_KEY))
    expect(await rawSecureKeys()).toEqual([])
    expect(localStorage.getItem(pending)).toBe('1')
    await enqueue({ type: 'delete', collectionType: 'notes', collectionUid: 'nb-1', itemUid: 'foreign-note' }, { accountEpoch: getAccountEpoch(), accountFingerprint: FP_A })
    await enqueue({ type: 'delete', collectionType: 'notes', collectionUid: 'nb-1', itemUid: 'existing-note-b' }, { accountEpoch: getAccountEpoch(), accountFingerprint: FP_B })
    await useAuthStore.getState().login(userB.email, 'synthetic-password')
    expect(useAuthStore.getState().isAuthenticated).toBe(true)
    expect(localStorage.getItem(pending)).toBeNull()
    expect((await getMeta())?.accountFingerprint).toBe(FP_B)
    expect(await rawCacheEnvelope()).toBeUndefined()
    expect((await getAll()).map(entry => entry.itemUid)).toEqual(['existing-note-b'])
    await enqueue({ type: 'delete', collectionType: 'notes', collectionUid: 'nb-1', itemUid: 'note-b' }, { accountEpoch: getAccountEpoch(), accountFingerprint: FP_B })
    const queue = await getAll()
    useAuthStore.setState({ user: null, isAuthenticated: false })
    await useAuthStore.getState().restoreSession()
    expect(await secureGet('etebase_session')).toBe(SESSION_B)
    expect(await getAll()).toEqual(queue)
    abort.mockRestore()
  })

  it('keeps the marker through failures to clear reminders and then allows replacement', async () => {
    const db = await openAlarms()
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('alarms', 'readwrite')
      tx.objectStore('alarms').put({ id: 'synthetic-alarm-A' })
      tx.oncomplete = () => { db.close(); resolve() }
      tx.onabort = () => { db.close(); reject(tx.error) }
    })
    localStorage.setItem('silentsuite-notebooks', 'synthetic-names-A')
    buildMode.selfHosted = true
    const abort = abortClears('silentsuite-alarms', 2)
    signInA()
    await useAuthStore.getState().logout()
    const pending = pendingKey(localStorage.getItem(LOGOUT_GENERATION_KEY))
    expect(await alarmKeys()).toEqual(['synthetic-alarm-A'])
    expect(localStorage.getItem(pending)).toBe('1')
    await useAuthStore.getState().login(userB.email, 'synthetic-password')
    expect(useAuthStore.getState()).toMatchObject({ user: null, error: 'Login failed. Please try again.' })
    expect(localStorage.getItem(pending)).toBe('1')
    expect(await rawSecureKeys()).toEqual([])
    await useAuthStore.getState().login(userB.email, 'synthetic-password')
    expect(await alarmKeys()).toEqual([])
    expect(localStorage.getItem('silentsuite-notebooks')).toBeNull()
    expect(localStorage.getItem(pending)).toBeNull()
    expect(useAuthStore.getState().isAuthenticated).toBe(true)
    abort.mockRestore()
  })

  it('refuses login when the raw credential check fails even if regular reads return null', async () => {
    buildMode.selfHosted = true
    const abort = abortClears('silentsuite-data-cache', 1)
    signInA()
    await useAuthStore.getState().logout()
    const pending = pendingKey(localStorage.getItem(LOGOUT_GENERATION_KEY))
    const transaction = IDBDatabase.prototype.transaction
    const rawFailure = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
      this: IDBDatabase, names: string | string[], mode?: IDBTransactionMode, options?: IDBTransactionOptions,
    ) {
      if (this.name === 'silentsuite-secure' && mode === 'readonly') throw new Error('synthetic network-named storage failure')
      return transaction.call(this, names, mode, options)
    })
    await useAuthStore.getState().login(userB.email, 'synthetic-password')
    expect(useAuthStore.getState()).toMatchObject({ user: null, error: 'Login failed. Please try again.' })
    expect(localStorage.getItem(pending)).toBe('1')
    rawFailure.mockRestore()
    abort.mockRestore()
    expect(await rawSecureKeys()).toEqual([])
    await useAuthStore.getState().restoreSession()
    expect(localStorage.getItem(pending)).toBeNull()
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
  })

  it.each([false, true])('withholds a replacement while the departing credential cannot be removed (remember: %s)', async remember => {
    const abort = abortClears('silentsuite-secure')
    signInA()
    routeBilling(() => Response.json({ ...userA, rememberDevice: true }))
    await useAuthStore.getState().logout()
    const pending = pendingKey(localStorage.getItem(LOGOUT_GENERATION_KEY))
    expect(localStorage.getItem(pending)).toBe('1')
    await useAuthStore.getState().login(userB.email, 'synthetic-password', undefined, remember)
    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false, error: 'Login failed. Please try again.' })
    expect(sessionStorage.getItem('silentsuite-tab-etebase-session')).toBeNull()
    expect(await rawSecureKeys()).toContain('etebase_session_key')
    expect(localStorage.getItem(pending)).toBe('1')
    await useAuthStore.getState().restoreSession()
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
    abort.mockRestore()
    await useAuthStore.getState().restoreSession()
    expect(await rawSecureKeys()).toEqual([])
    expect(localStorage.getItem(pending)).toBeNull()
  })

  it('refuses account creation before contacting the signup server while the cache clear still fails', async () => {
    buildMode.selfHosted = true
    const abort = abortClears('silentsuite-data-cache')
    signInA()
    await useAuthStore.getState().logout()
    useAuthStore.getState().prepareSignupDraft(userB.email)
    await expect(useAuthStore.getState().createEtebaseAccount(userB.email, 'synthetic-password')).rejects.toThrow('Failed to create account')
    expect(etebaseSignUp).not.toHaveBeenCalled()
    abort.mockRestore()
    await useAuthStore.getState().createEtebaseAccount(userB.email, 'synthetic-password')
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(SESSION_B)
    await useAuthStore.getState().signup('self-hosted', '')
    useAuthStore.getState().completeSignup()
    await enqueue({ type: 'delete', collectionType: 'notes', collectionUid: 'nb-1', itemUid: 'signup-note' }, { accountEpoch: getAccountEpoch(), accountFingerprint: FP_B })
    const queue = await getAll()
    useAuthStore.setState({ user: null, isAuthenticated: false })
    await useAuthStore.getState().restoreSession()
    expect(await secureGet('etebase_session')).toBe(SESSION_B)
    expect(await getAll()).toEqual(queue)
  })
})

describe('hosted signup after pending sign-out', () => {
  function preparePaidRecovery(sameTab: boolean) {
    const generation = 'signup-sign-out'
    localStorage.setItem(LOGOUT_GENERATION_KEY, generation)
    localStorage.setItem(pendingKey(generation), '1')
    if (sameTab) establishLogoutGeneration(generation)
    useAuthStore.getState().prepareSignupDraft(userB.email, false, true)
    const checkpoint = { paymentSessionToken: 'synthetic-completed-payment', paymentMethod: 'stripe' as const }
    const context = new Map([
      ['silentsuite-signup-in-progress', 'true'],
      ['silentsuite-pending-crypto-token', 'synthetic-token'],
      ['silentsuite-pending-crypto-invoice', 'synthetic-invoice'],
      ['silentsuite-pending-crypto-recovery-context', 'synthetic-crypto-context'],
      ['silentsuite-pending-crypto-return-to', '/signup'],
      ['silentsuite-paid-signup-recovery', JSON.stringify({ version: 1, identities: {} })],
    ])
    useAuthStore.setState({ pendingSignup: { ...useAuthStore.getState().pendingSignup!, ...checkpoint } })
    useAuthStore.getState().saveSignupStateForRedirect('annual')
    for (const [key, value] of context) sessionStorage.setItem(key, value)
    return { checkpoint, context, pending: pendingKey(generation) }
  }

  function routeSignup(exchange = () => Response.json({ ...userB, rememberDevice: true })) {
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.endsWith('/auth/token-exchange')) return exchange()
      if (url.endsWith('/auth/signup/finalize-payment')) return Response.json({ ...userB, provisioningStatus: 'active', rememberDevice: true })
      if (url.endsWith('/auth/session') && init?.method === 'GET') return Response.json(userB)
      if (url.endsWith('/auth/session') && init?.method === 'DELETE') return new Response(null, { status: 204 })
      throw new Error('unexpected synthetic signup request')
    })
  }

  it.each([false, true])('promotes a remembered signup after Billing confirms it (same tab: %s)', async sameTab => {
    const { checkpoint, context, pending } = preparePaidRecovery(sameTab)
    const exchange = deferred<Response>()
    routeSignup(() => exchange.promise)
    await useAuthStore.getState().createEtebaseAccount(userB.email, 'synthetic-password')
    expect(useAuthStore.getState().pendingSignup).toMatchObject(checkpoint)
    expect(sessionStorage.getItem('silentsuite-signup-redirect-state')).toContain(checkpoint.paymentSessionToken)
    for (const [key, value] of context) expect(sessionStorage.getItem(key)).toBe(value)
    expect(localStorage.getItem(pending)).toBeNull()
    expect(await rawSecureKeys()).toEqual([])
    expect(await secureGet('etebase_session')).toBe(SESSION_B)
    const finish = useAuthStore.getState().finalizePaidSignup()
    try {
      await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/auth/token-exchange'))).toBe(true))
      expect(await rawSecureKeys()).toEqual([])
    } finally {
      exchange.resolve(Response.json({ ...userB, rememberDevice: true }))
      await finish
    }
    expect(await secureGet('etebase_session_owner')).toBe(userB.id)
    useAuthStore.getState().completeSignup()
    await enqueue({ type: 'delete', collectionType: 'notes', collectionUid: 'nb-1', itemUid: 'hosted-signup-note' }, { accountEpoch: getAccountEpoch(), accountFingerprint: FP_B })
    const queue = await getAll()
    useAuthStore.setState({ user: null, isAuthenticated: false })
    routeBilling(() => Response.json({ ...userB, rememberDevice: true }))
    await useAuthStore.getState().restoreSession()
    expect(useAuthStore.getState().user?.id).toBe(userB.id)
    expect(await secureGet('etebase_session')).toBe(SESSION_B)
    expect(await getAll()).toEqual(queue)
  })

  it('keeps paid recovery available when password sign-in cannot clear storage', async () => {
    const { checkpoint, context, pending } = preparePaidRecovery(false)
    useAuthStore.setState({ pendingSignup: { ...useAuthStore.getState().pendingSignup!, provisionedUser: userB } })
    routeSignup()
    const abort = abortClears('silentsuite-data-cache')
    await expect(useAuthStore.getState().recoverCompletedSignupSession('synthetic-password')).rejects.toThrow(
      'Could not sign in. Check your existing account password and try again. Your payment will not be submitted again.',
    )
    expect(localStorage.getItem(pending)).toBe('1')
    expect(useAuthStore.getState().pendingSignup).toMatchObject(checkpoint)
    expect(sessionStorage.getItem('silentsuite-signup-redirect-state')).toContain(checkpoint.paymentSessionToken)
    for (const [key, value] of context) expect(sessionStorage.getItem(key)).toBe(value)
    expect(sessionStorage.getItem('silentsuite-tab-etebase-session')).toBeNull()
    expect(await rawSecureKeys()).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
    abort.mockRestore()
    await useAuthStore.getState().recoverCompletedSignupSession('synthetic-password')
    expect(localStorage.getItem(pending)).toBeNull()
    expect(await secureGet('etebase_session_owner')).toBe(userB.id)
    expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/auth/token-exchange', '/auth/session'])
  })

  it('discards confirmed signup promotion superseded by another sign-out', async () => {
    preparePaidRecovery(false)
    const exchange = deferred<Response>()
    routeSignup(() => exchange.promise)
    await useAuthStore.getState().createEtebaseAccount(userB.email, 'synthetic-password')
    const complete = useAuthStore.getState().finalizePaidSignup()
    const rejected = expect(complete).rejects.toThrow('could not confirm the Billing session')
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/auth/token-exchange'))).toBe(true))
    localStorage.setItem(LOGOUT_GENERATION_KEY, 'newer-sign-out')
    localStorage.setItem(pendingKey('newer-sign-out'), '1')
    exchange.resolve(Response.json({ ...userB, rememberDevice: true }))
    await rejected
    expect(await rawSecureKeys()).toEqual([])
    expect(useAuthStore.getState().user).toBeNull()
    expect(localStorage.getItem(pendingKey('newer-sign-out'))).toBe('1')
  })
})

/** restoreSession starts signed out at page load; retry starts as degraded account A. */
function startCaller(caller: Caller) {
  if (caller === 'retryBillingConnection') {
    signInA()
    useAuthStore.setState({ subscriptionStatus: 'billing_unavailable' })
  }
  return useAuthStore.getState()[caller]()
}

/** Routes this caller's billing requests; anything else is an unexpected request. */
function routeBilling(refresh: () => Response | Promise<Response>, remove: () => Response | Promise<Response> = () => new Response(null, { status: 204 })) {
  fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.endsWith('/auth/refresh')) return refresh()
    if (url.endsWith('/subscription')) return new Response(JSON.stringify({ status: 'active' }))
    if (url.endsWith('/auth/session') && init?.method === 'DELETE') return remove()
    throw new Error(`synthetic unexpected billing request ${url}`)
  })
}

const REFRESH = {
  rejected: () => new Response(null, { status: 401 }),
  unremembered: () => new Response(JSON.stringify({ id: userA.id, email: userA.email, rememberDevice: false })),
  'different-user': () => new Response(JSON.stringify({ id: USER_C.id, email: USER_C.email, rememberDevice: true })),
}

/** Account B's private #744 state, made synchronously in B's epoch. */
function registerBPrivateState() {
  const notes = [{ id: 'synthetic-note-b' }] as never
  useNoteStore.setState({ notes })
  useEtebaseStore.setState({ accountFingerprint: FP_B })
  const editor = { periodGen: () => 1, isClean: () => false, chainIdle: () => true, base: () => ({}) as never, flushAndWait: async () => {} }
  registerNoteEditor('note-b', editor)
  const obligation = markNoteObligation('note-b')
  const contactOwner = registerContactOwner('contact-b')
  setContactFieldDraft('contact-b', contactOwner, true)
  return { epoch: getAccountEpoch(), notes, editor, obligation, contactOwner }
}

async function establishBWithPrivateState() {
  await establishB()
  return registerBPrivateState()
}

function expectBPrivateStateIntact(b: ReturnType<typeof registerBPrivateState>) {
  expect(useAuthStore.getState().user?.id).toBe(userB.id)
  expect(useAuthStore.getState().isAuthenticated).toBe(true)
  expect(getAccountEpoch()).toBe(b.epoch)
  expect(useEtebaseStore.getState().accountFingerprint).toBe(FP_B)
  expect(useNoteStore.getState().notes).toBe(b.notes)
  expect(getMountedNoteEditor('note-b')).toBe(b.editor)
  expect(getNoteObligation('note-b')).toBe(b.obligation)
  expect(getContactOwner('contact-b')).toBe(b.contactOwner)
  expect(hasContactFieldDraft('contact-b')).toBe(true)
}

describe('restoreSession and retryBillingConnection never clear a newly established account', () => {
  it.each(CALLERS.flatMap((caller) => (['rejected', 'unremembered'] as const).map((kind) => [caller, kind] as const)))(
    '%s: account B established while the %s session DELETE is pending keeps its user, private state and persistence',
    async (caller, kind) => {
      const deleting = deferred<void>()
      const remove = deferred<Response>()
      routeBilling(REFRESH[kind], () => { deleting.resolve(); return remove.promise })

      const run = startCaller(caller)
      await deleting.promise
      const b = await establishBWithPrivateState()
      remove.resolve(new Response(null, { status: 204 }))
      await run

      expectBPrivateStateIntact(b)
      expect(await persisted()).toEqual(B_PERSISTED)
      expect(localStorage.getItem(INVALIDATED)).toBeNull()
    },
  )

  it.each(CALLERS.flatMap((caller) => (['rejected', 'different-user'] as const).map((kind) => [caller, kind] as const)))(
    '%s: a late %s refresh response after account B was established changes nothing of B',
    async (caller, kind) => {
      const refreshing = deferred<void>()
      const response = deferred<Response>()
      routeBilling(() => { refreshing.resolve(); return response.promise })

      const run = startCaller(caller)
      await refreshing.promise
      const b = await establishBWithPrivateState()
      response.resolve(REFRESH[kind]())
      await run

      expectBPrivateStateIntact(b)
      expect(await persisted()).toEqual(B_PERSISTED)
      expect(localStorage.getItem(INVALIDATED)).toBeNull()
    },
  )

  it.each(CALLERS)('%s: late refresh JSON for another user after account B was established changes nothing of B', async (caller) => {
    const reading = deferred<void>()
    const body = deferred<unknown>()
    routeBilling(() => ({ ok: true, status: 200, json: () => { reading.resolve(); return body.promise } }) as unknown as Response)

    const run = startCaller(caller)
    await reading.promise
    const b = await establishBWithPrivateState()
    body.resolve({ id: USER_C.id, email: USER_C.email, rememberDevice: true })
    await run

    expectBPrivateStateIntact(b)
    expect(await persisted()).toEqual(B_PERSISTED)
  })

  it.each(CALLERS)('%s: a store subscriber that establishes account B inside the caller\'s own reset stops every later reset and publication', async (caller) => {
    routeBilling(REFRESH['different-user'])
    let b: ReturnType<typeof registerBPrivateState> | undefined
    const unsubscribe = useCalendarStore.subscribe(() => {
      unsubscribe()
      bumpAccountEpoch()
      useAuthStore.setState({ user: userB, isAuthenticated: true })
      b = registerBPrivateState()
    })

    await startCaller(caller)

    expect(b).toBeDefined() // the re-entry really ran
    expectBPrivateStateIntact(b!)
  })

  it('restoreSession: account B established during the local-storage migration keeps everything when the refresh is rejected', async () => {
    routeBilling(REFRESH.rejected)
    let b: ReturnType<typeof registerBPrivateState> | undefined
    hooks.duringMigration = async () => {
      hooks.duringMigration = null
      b = await establishBWithPrivateState()
    }

    await useAuthStore.getState().restoreSession()

    expect(b).toBeDefined() // the injection really ran
    expectBPrivateStateIntact(b!)
    expect(await persisted()).toEqual(B_PERSISTED)
    expect(localStorage.getItem(INVALIDATED)).toBeNull()
  })
})

const REMEMBERED_MARKER = 'silentsuite-hosted-validation-remembered'

/** The remembered-device marker exactly as markHostedValidation writes it. */
function markRememberedA() {
  localStorage.setItem(REMEMBERED_MARKER, JSON.stringify({ userId: userA.id, rememberDevice: true, validatedAt: Date.now() }))
}

/** Routes billing with a refresh that rejects as a network failure when `fail` is called. */
function routeFailingRefresh(remove?: () => Promise<Response>) {
  const refreshing = deferred<void>()
  let fail!: () => void
  const reply = new Promise<Response>((_, reject) => { fail = () => reject(new TypeError('synthetic Failed to fetch')) })
  routeBilling(() => { refreshing.resolve(); return reply }, remove)
  return { refreshing: refreshing.promise, fail: () => fail() }
}

describe('restoreSession network fallback acts only for its own boundary', () => {
  it('restoreSession: a network rejection while logout awaits its DELETE does not undo the logout', async () => {
    signInA()
    markRememberedA()
    const deleting = deferred<void>()
    const remove = deferred<Response>()
    const refresh = routeFailingRefresh(() => { deleting.resolve(); return remove.promise })

    const restore = useAuthStore.getState().restoreSession()
    await refresh.refreshing
    const logout = useAuthStore.getState().logout()
    await deleting.promise
    refresh.fail()
    await restore
    remove.resolve(new Response(null, { status: 204 }))
    await logout

    expect(useAuthStore.getState().user).toBeNull()
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
    expect(useEtebaseStore.getState().accountFingerprint).toBeNull()
    expect(await persisted()).toEqual(CLEARED)
    expect(localStorage.getItem(INVALIDATED)).not.toBeNull()
  })

  it('restoreSession: account B established by the markerless fallback\'s signed-out publication suffers no later invalidation or cleanup', async () => {
    const refresh = routeFailingRefresh()
    const restore = useAuthStore.getState().restoreSession()
    await refresh.refreshing
    // The fallback's signed-out publication is the next Auth notification.
    let b: ReturnType<typeof registerBPrivateState> | undefined
    const unsubscribe = useAuthStore.subscribe(() => {
      unsubscribe()
      bumpAccountEpoch()
      useAuthStore.setState({ user: userB, isAuthenticated: true })
      b = registerBPrivateState()
    })
    refresh.fail()
    await restore

    expect(b).toBeDefined() // the re-entry really ran
    expectBPrivateStateIntact(b!)
    expect(await persisted()).toEqual(RETAINED_A)
    expect(localStorage.getItem(INVALIDATED)).toBeNull()
  })

  it('restoreSession: a network rejection with a retained session and marker still enters its own degraded mode', async () => {
    markRememberedA()
    const refresh = routeFailingRefresh()
    const restore = useAuthStore.getState().restoreSession()
    await refresh.refreshing
    refresh.fail()
    await restore

    expect(useAuthStore.getState().user?.id).toBe(userA.id)
    expect(useAuthStore.getState().isAuthenticated).toBe(true)
    expect(useAuthStore.getState().subscriptionStatus).toBe('billing_unavailable')
    expect(await persisted()).toEqual(RETAINED_A)
  })

  it('restoreSession: a markerless network fallback without a takeover still clears its own material', async () => {
    const refresh = routeFailingRefresh()
    const restore = useAuthStore.getState().restoreSession()
    await refresh.refreshing
    refresh.fail()
    await restore

    expect(useAuthStore.getState().user).toBeNull()
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
    expect(await persisted()).toEqual(CLEARED)
    expect(localStorage.getItem(INVALIDATED)).not.toBeNull()
  })
})

describe('restoreSession and retryBillingConnection keep their own cleanup and publication', () => {
  it('restoreSession hosted 401 still clears its own material', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))
    await useAuthStore.getState().restoreSession()
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
    expect(await persisted()).toEqual(CLEARED)
  })

  it('restoreSession publishes a hosted user after its own reset', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id: userA.id, email: userA.email, rememberDevice: true })))
    await useAuthStore.getState().restoreSession()
    expect(useAuthStore.getState().user?.id).toBe(userA.id)
    expect(await persisted()).toEqual(RETAINED_A)
  })

  it.each(CALLERS.flatMap((caller) => (['rejected', 'unremembered'] as const).map((kind) => [caller, kind] as const)))(
    '%s: a %s session without a takeover clears its own material and invalidates hosted auth',
    async (caller, kind) => {
      routeBilling(REFRESH[kind])

      await startCaller(caller)

      expect(useAuthStore.getState().user).toBeNull()
      expect(useAuthStore.getState().isAuthenticated).toBe(false)
      expect(useEtebaseStore.getState().accountFingerprint).toBeNull()
      expect(await persisted()).toEqual(CLEARED)
      expect(localStorage.getItem(INVALIDATED)).not.toBeNull()
    },
  )

  it('retryBillingConnection resets departing account A and publishes a different hosted user', async () => {
    routeBilling(REFRESH['different-user'])

    expect(await startCaller('retryBillingConnection')).toBe(true)

    expect(useAuthStore.getState().user?.id).toBe(USER_C.id)
    expect(useAuthStore.getState().subscriptionStatus).toBe('active')
    expect(useEtebaseStore.getState().accountFingerprint).toBeNull()
    // A's stored session was saved for A, so a remembered device confirmed for C
    // refuses it (C unlocks with C's password); A's queue and cache metadata stay.
    expect(await persisted()).toEqual({ ...RETAINED_A, session: null })
  })
})

// --- S2b hostedAccess account ownership (FINISH-PLAN-v2 §2 + v3; tests only) ---
// [RED] expects behaviour the current store lacks; [CTRL] already holds today.
// hostedAccess is not declared on the store yet: test-local casts only seed/read it.

type AuthState = ReturnType<typeof useAuthStore.getState>
const seedAuth = (state: Partial<AuthState> & { hostedAccess?: unknown }) => useAuthStore.setState(state as Partial<AuthState>)
const tuple = () => [useAuthStore.getState().subscriptionStatus, (useAuthStore.getState() as AuthState & { hostedAccess?: unknown }).hostedAccess]

/** Records every Auth notification as (status, hostedAccess, user id). */
function recordAuthTuples() {
  const seen: Array<[unknown, unknown, unknown]> = []
  const unsubscribe = useAuthStore.subscribe((state) => {
    seen.push([state.subscriptionStatus, (state as AuthState & { hostedAccess?: unknown }).hostedAccess, state.user?.id ?? null])
  })
  return { seen, unsubscribe }
}

/** Endpoint/method routing with an ordered queue of /subscription replies and a call log. */
function routeTupleBilling(input: {
  refresh?: () => Response | Promise<Response>
  subscriptions?: Array<() => Response | Promise<Response>>
}) {
  const log: string[] = []
  const subscriptions = [...(input.subscriptions ?? [])]
  fetchMock.mockImplementation(async (request: RequestInfo | URL, init?: RequestInit) => {
    const url = String(request instanceof Request ? request.url : request)
    const method = init?.method ?? 'GET'
    if (url.endsWith('/auth/refresh') && method === 'POST' && input.refresh) { log.push('refresh'); return input.refresh() }
    if (url.endsWith('/subscription') && method === 'GET') {
      log.push('subscription')
      const next = subscriptions.shift()
      if (!next) throw new Error('synthetic unexpected subscription request')
      return next()
    }
    if (url.endsWith('/auth/session') && method === 'DELETE') { log.push('delete'); return new Response(null, { status: 204 }) }
    throw new Error(`synthetic unexpected billing request ${method} ${url}`)
  })
  return log
}

const json = (body: unknown) => () => new Response(JSON.stringify(body))
const SAME_A_REFRESH = () => new Response(JSON.stringify({ id: userA.id, email: userA.email, rememberDevice: true }))

/** A response whose JSON body the test releases; `requested` resolves when fetch is called. */
function heldSubscription() {
  const requested = deferred<void>()
  const body = deferred<unknown>()
  return {
    requested: requested.promise,
    release: (value: unknown) => body.resolve(value),
    reply: () => { requested.resolve(); return { ok: true, status: 200, json: () => body.promise } as unknown as Response },
  }
}

describe('S2b hostedAccess: identity-establishing publications', () => {
  it('[RED] restoreSession establishing a different user clears the previous tuple with the new user', async () => {
    signInA()
    seedAuth({ subscriptionStatus: 'trialing', hostedAccess: 'trial_ended' })
    routeTupleBilling({ refresh: REFRESH['different-user'] })
    const recorder = recordAuthTuples()
    try {
      await useAuthStore.getState().restoreSession()
    } finally {
      recorder.unsubscribe()
    }
    expect(useAuthStore.getState().user?.id).toBe(USER_C.id)
    expect(recorder.seen.find(([, , id]) => id === USER_C.id)).toEqual([null, null, USER_C.id])
  })

  it('[CTRL] restoreSession refreshing the same user keeps the tuple', async () => {
    signInA()
    seedAuth({ subscriptionStatus: 'trialing', hostedAccess: 'trial_ended' })
    routeTupleBilling({ refresh: SAME_A_REFRESH })
    await useAuthStore.getState().restoreSession()
    expect(useAuthStore.getState().user?.id).toBe(userA.id)
    expect(tuple()).toEqual(['trialing', 'trial_ended'])
  })

  it('[RED] completeSignup publishes its provisioned status with hostedAccess null', () => {
    seedAuth({
      hostedAccess: 'trial_ended',
      pendingSignup: {
        email: 'n@synthetic.invalid',
        provisionedUser: { id: 'synthetic-user-N', planId: null, isAdmin: false },
        billingSessionUserId: 'synthetic-user-N',
        provisionedSubscriptionStatus: 'trialing_no_card',
      } as never,
    })
    useAuthStore.getState().completeSignup()
    expect(useAuthStore.getState().user?.id).toBe('synthetic-user-N')
    expect(tuple()).toEqual(['trialing_no_card', null])
  })

  it('[RED] setUser with a different id clears the tuple', () => {
    signInA()
    seedAuth({ subscriptionStatus: 'trialing', hostedAccess: 'trial_ended' })
    useAuthStore.getState().setUser(userB)
    expect(tuple()).toEqual([null, null])
  })

  it('[CTRL] setUser with the same id keeps the tuple', () => {
    signInA()
    seedAuth({ subscriptionStatus: 'trialing', hostedAccess: 'trial_ended' })
    useAuthStore.getState().setUser({ ...userA })
    expect(tuple()).toEqual(['trialing', 'trial_ended'])
  })

  it('[RED] logout clears hostedAccess together with the status', async () => {
    signInA()
    seedAuth({ subscriptionStatus: 'trialing', hostedAccess: 'trial_ended' })
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))
    await useAuthStore.getState().logout()
    expect(tuple()).toEqual([null, null])
  })
})

describe('S2b hostedAccess: delayed subscription responses for a departed account', () => {
  it('[RED] a delayed fetchSubscription success for A is discarded after B is established', async () => {
    signInA()
    const held = heldSubscription()
    routeTupleBilling({ subscriptions: [held.reply] })
    const run = useAuthStore.getState().fetchSubscription()
    await held.requested
    await establishB()
    held.release({ status: 'cancelled', hostedAccess: 'trial_ended' })
    await run
    expect(useAuthStore.getState().user?.id).toBe(userB.id)
    expect(tuple()).toEqual([null, null])
  })

  it('[RED] a delayed fetchSubscription success for A is discarded after logout', async () => {
    signInA()
    const held = heldSubscription()
    routeTupleBilling({ subscriptions: [held.reply] })
    const run = useAuthStore.getState().fetchSubscription()
    await held.requested
    await useAuthStore.getState().logout()
    held.release({ status: 'cancelled', hostedAccess: 'trial_ended' })
    await run
    expect(useAuthStore.getState().user).toBeNull()
    expect(tuple()).toEqual([null, null])
  })

  it('[RED] a delayed fetchSubscription success is discarded after an epoch bump for the same user', async () => {
    signInA()
    const held = heldSubscription()
    routeTupleBilling({ subscriptions: [held.reply] })
    const run = useAuthStore.getState().fetchSubscription()
    await held.requested
    bumpAccountEpoch()
    held.release({ status: 'cancelled', hostedAccess: 'trial_ended' })
    await run
    expect(tuple()).toEqual([null, null])
  })
})

describe('S2b hostedAccess: retryBillingConnection ownership', () => {
  it('[RED] retry requests /subscription only after the refresh response is read', async () => {
    signInA()
    seedAuth({ subscriptionStatus: 'billing_unavailable' })
    const refreshing = deferred<void>()
    const refresh = deferred<Response>()
    const log = routeTupleBilling({
      refresh: () => { refreshing.resolve(); return refresh.promise },
      subscriptions: [json({ status: 'active', hostedAccess: 'entitled' })],
    })
    const run = useAuthStore.getState().retryBillingConnection()
    await refreshing.promise
    expect(log).toEqual(['refresh'])
    refresh.resolve(SAME_A_REFRESH())
    expect(await run).toBe(true)
    expect(log).toEqual(['refresh', 'subscription'])
  })

  it('[RED] retry refreshing to a different user commits that user with its own fresh tuple in one notification', async () => {
    signInA()
    seedAuth({ subscriptionStatus: 'billing_unavailable', hostedAccess: 'entitled' })
    routeTupleBilling({ refresh: REFRESH['different-user'], subscriptions: [json({ status: 'trialing', hostedAccess: 'unknown' })] })
    const recorder = recordAuthTuples()
    let result: boolean
    try {
      result = await useAuthStore.getState().retryBillingConnection()
    } finally {
      recorder.unsubscribe()
    }
    expect(result).toBe(true)
    expect(recorder.seen.find(([, , id]) => id === USER_C.id)).toEqual(['trialing', 'unknown', USER_C.id])
  })

  it('[RED] retry refreshing the same user with a fresh user object commits its tuple', async () => {
    signInA()
    seedAuth({ subscriptionStatus: 'billing_unavailable' })
    routeTupleBilling({ refresh: SAME_A_REFRESH, subscriptions: [json({ status: 'active', hostedAccess: 'entitled' })] })
    expect(await useAuthStore.getState().retryBillingConnection()).toBe(true)
    expect(useAuthStore.getState().user?.id).toBe(userA.id)
    expect(tuple()).toEqual(['active', 'entitled'])
  })

  it('[CTRL] a failed subscription read after a different-user refresh publishes no user and tears down nothing', async () => {
    signInA()
    seedAuth({ subscriptionStatus: 'billing_unavailable' })
    routeTupleBilling({ refresh: REFRESH['different-user'], subscriptions: [() => new Response(null, { status: 500 })] })
    expect(await useAuthStore.getState().retryBillingConnection()).toBe(false)
    expect(useAuthStore.getState().user?.id).toBe(userA.id)
    expect(useAuthStore.getState().subscriptionStatus).toBe('billing_unavailable')
    expect(useEtebaseStore.getState().accountFingerprint).toBe(FP_A)
    expect(await persisted()).toEqual(RETAINED_A)
  })

  it('[RED] retry first, then a newer fetchSubscription: only the newest-started publishes (delayed retry JSON)', async () => {
    signInA()
    seedAuth({ subscriptionStatus: 'billing_unavailable' })
    const retryReply = heldSubscription()
    routeTupleBilling({ refresh: SAME_A_REFRESH, subscriptions: [retryReply.reply, json({ status: 'active', hostedAccess: 'entitled' })] })
    const retry = useAuthStore.getState().retryBillingConnection()
    await retryReply.requested
    await useAuthStore.getState().fetchSubscription()
    retryReply.release({ status: 'cancelled', hostedAccess: 'unknown' })
    await retry
    expect(tuple()).toEqual(['active', 'entitled'])
  })

  it('[RED] fetchSubscription first, then a newer retry: only the newest-started publishes (delayed fetch JSON)', async () => {
    signInA()
    seedAuth({ subscriptionStatus: 'billing_unavailable' })
    const fetchReply = heldSubscription()
    routeTupleBilling({ refresh: SAME_A_REFRESH, subscriptions: [fetchReply.reply, json({ status: 'active', hostedAccess: 'entitled' })] })
    const fetchRun = useAuthStore.getState().fetchSubscription()
    await fetchReply.requested
    expect(await useAuthStore.getState().retryBillingConnection()).toBe(true)
    fetchReply.release({ status: 'cancelled', hostedAccess: 'unknown' })
    await fetchRun
    expect(tuple()).toEqual(['active', 'entitled'])
  })

  // Final-review correction (C): request ownership spans the reset's own checkpoints.
  it('[RED] a newer subscription read started during the retry\'s different-account reset prevents the old retry\'s teardown', async () => {
    signInA()
    seedAuth({ subscriptionStatus: 'billing_unavailable' })
    const retryReply = heldSubscription()
    routeTupleBilling({ refresh: REFRESH['different-user'], subscriptions: [retryReply.reply, json({ status: 'active', hostedAccess: 'entitled' })] })
    const retry = useAuthStore.getState().retryBillingConnection()
    await retryReply.requested
    const before = getAccountEpoch()
    retryReply.release({ status: 'trialing', hostedAccess: 'unknown' })
    // The reset bumps the epoch synchronously, then awaits its store imports.
    for (let tick = 0; tick < 50 && getAccountEpoch() === before; tick += 1) await Promise.resolve()
    expect(getAccountEpoch()).toBe(before + 1)
    const newer = useAuthStore.getState().fetchSubscription()

    expect(await retry).toBe(false)
    await newer
    expect(useAuthStore.getState().user?.id).toBe(userA.id)
    expect(useEtebaseStore.getState().accountFingerprint).toBe(FP_A)
    expect(await persisted()).toEqual(RETAINED_A)
  })
})
