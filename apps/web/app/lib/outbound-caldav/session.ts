'use client'

import { useMemo, useSyncExternalStore } from 'react'
import { create } from 'zustand'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { getAll } from '@/app/lib/offline-queue'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { createOwnerControl, verifiedNativeOrigin, type ControlScope, type GrantSource, type OwnerControl } from './control'
import { SOURCE_FORMAT } from './kinds'
import type { PublisherStatus } from './poll'
import type { NativeAccount } from './wire'

const PREFERENCE_PREFIX = 'silentsuite-external-calendar-sharing-v1:'
const preferenceListeners = new Set<() => void>()

function optedIn(fingerprint: string) {
  try { return localStorage.getItem(PREFERENCE_PREFIX + fingerprint) === 'on' }
  catch { return false }
}

function subscribePreference(onChange: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(PREFERENCE_PREFIX)) onChange()
  }
  preferenceListeners.add(onChange)
  window.addEventListener('storage', onStorage)
  return () => {
    preferenceListeners.delete(onChange)
    window.removeEventListener('storage', onStorage)
  }
}

export function setSharingPreference(session: Session, enabled: boolean) {
  if (!holdsSession(session)) return
  const key = PREFERENCE_PREFIX + session.fingerprint
  if (enabled) localStorage.setItem(key, 'on')
  else localStorage.removeItem(key)
  for (const change of preferenceListeners) change()
}

interface Session {
  account: NativeAccount
  fingerprint: string
  epoch: number
  origin: string
  userId: string
}

export function useHydratedNativeAccount() {
  return useEtebaseStore((s) => s.isInitialized && !s.restoreBlocked ? s.account as NativeAccount | null : null)
}

export function useOutboundSession() {
  const account = useHydratedNativeAccount()
  const fingerprint = useEtebaseStore((s) => s.accountFingerprint)
  const user = useAuthStore((s) => s.isAuthenticated ? s.user?.id : null)
  const epoch = getAccountEpoch()
  const origin = typeof window !== 'undefined' && window.isSecureContext && account && verifiedNativeOrigin(account.serverUrl)
  return useMemo((): Session | null => account && fingerprint && origin && user
    ? { account, fingerprint, epoch, origin, userId: user }
    : null, [account, fingerprint, epoch, origin, user])
}

export function useExternalSharingEnabled(session: Session | null) {
  return useSyncExternalStore(subscribePreference, () => !!session && optedIn(session.fingerprint), () => false)
}

export function useCanShare(enabled: boolean) {
  // The publisher must wait for the account-scoped opt-in before checking write access.
  const canWrite = useAuthStore((s) => enabled && s.isAuthenticated && s.canWrite())
  const online = useSyncStore((s) => s.isOnline)
  return canWrite && online
}

function holdsSession({ epoch, account, fingerprint, origin, userId }: Session) {
  const auth = useAuthStore.getState()
  const native = useEtebaseStore.getState()
  return window.isSecureContext && isCurrentAccountEpoch(epoch) && native.account === account && native.accountFingerprint === fingerprint
    && native.isInitialized && !native.restoreBlocked && auth.isAuthenticated && auth.user?.id === userId
    && verifiedNativeOrigin(account.serverUrl) === origin
}

/**
 * Owner control that keeps each share's encrypted approval in step with the server: a new share is
 * approved for exactly the sources the server confirmed, or revoked again, and a revoked share's
 * approval is removed.
 */
export function approvingControl(
  scope: ControlScope & { account: NativeAccount }, owner: OwnerControl = createOwnerControl(scope),
): OwnerControl {
  const context = { account: scope.account, assertCurrent: scope.assertCurrent }
  return {
    ...owner,
    async create(input) {
      const created = await owner.create(input)
      try {
        const { writeGrantApproval } = await import('./approval')
        await writeGrantApproval(created.grant, context)
      } catch (error) {
        // Publishers never publish a share without an approval, so do not leave one behind.
        await owner.revoke(created.grant.id).catch(() => undefined)
        throw error
      }
      return created
    },
    async revoke(id) {
      await owner.revoke(id)
      try {
        const { deleteGrantApproval } = await import('./approval')
        await deleteGrantApproval(id, context)
      } catch {
        // Best effort: an approval left for a revoked share approves nothing.
      }
    },
  }
}

// 'passive' keeps existing scheduling shares current in every signed-in session that can write,
// without the per-browser opt-in that the sharing controls and full-access publishing need.
type Permission = 'manual' | 'enabled' | 'write' | 'passive'

export function openOwnerScope(session: Session, permission: Permission) {
  const { account, fingerprint, epoch } = session
  const controller = new AbortController()
  const allowed = () => holdsSession(session) && !!account.authToken && navigator.onLine
    && useSyncStore.getState().isOnline && (permission === 'manual' || permission === 'passive' || optedIn(fingerprint))
    && ((permission !== 'write' && permission !== 'passive') || useAuthStore.getState().canWrite())
  const check = () => { if (!allowed()) controller.abort() }
  const assertCurrent = () => {
    check()
    if (controller.signal.aborted) throw new DOMException('Calendar sharing session ended', 'AbortError')
  }
  const unsubscribe = [useEtebaseStore.subscribe(check), useAuthStore.subscribe(check), useSyncStore.subscribe(check), subscribePreference(check)]
  window.addEventListener('offline', check)
  check()
  return {
    account,
    signal: controller.signal,
    control: approvingControl({ account, signal: controller.signal, assertCurrent }),
    assertCurrent,
    async assertSourcesIdle(sources: readonly GrantSource[]) {
      assertCurrent()
      const queue = await getAll({ accountEpoch: epoch, accountFingerprint: fingerprint })
      assertCurrent()
      if (queue.some((entry) => sources.some(({ uid, kind }) => entry.collectionType === SOURCE_FORMAT[kind].store
        && (!entry.collectionUid || entry.collectionUid === uid || entry.targetCollectionUid === uid)))) {
        throw new Error('Pending collection changes')
      }
    },
    close() {
      controller.abort()
      for (const remove of unsubscribe) remove()
      window.removeEventListener('offline', check)
    },
  }
}

interface StatusEntry { session: Session; status: PublisherStatus }
export const useOutboundStatusStore = create<{ current: StatusEntry | null }>(() => ({ current: null }))

function sameSession(a: Session | undefined, b: Session | null) {
  return !!a && !!b && a.epoch === b.epoch && a.account === b.account && a.fingerprint === b.fingerprint
    && a.origin === b.origin && a.userId === b.userId
}

export function useOutboundStatus(session: Session | null) {
  return useOutboundStatusStore((s) => sameSession(s.current?.session, session) ? s.current?.status : undefined)
}
