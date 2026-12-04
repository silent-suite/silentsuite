let accountEpoch = 0

/**
 * Non-secret marker that only an explicit logout writes and nothing removes, so
 * an open tab can tell that a logout happened in another tab even after a newer
 * login there. A session rewrite of the same account never changes it.
 */
export const LOGOUT_GENERATION_KEY = 'silentsuite-logout-generation'
const pendingKey = (generation: string) => `silentsuite-device-signout-pending/${generation}`
type LogoutGeneration = ReturnType<typeof readLogoutGeneration>

export interface PendingSignOut {
  id: string
  generation: LogoutGeneration
  shared: boolean
}

let localSignOut: PendingSignOut | null = null
let localSignOutVersion = 0

/**
 * The generation this tab's account was bound under, for the epoch it was bound
 * in; null while none is bound. Any later boundary ends the binding.
 */
let ownedGeneration: { value: string | null; epoch: number } | null = null
let logoutElsewhereHandler: (() => void) | null = null
let logoutElsewhereScheduled = false

/** The stored generation, or undefined when storage cannot be read (SSR, blocked storage). */
export function readLogoutGeneration(): string | null | undefined {
  try {
    if (typeof localStorage === 'undefined') return undefined
    return localStorage.getItem(LOGOUT_GENERATION_KEY)
  } catch {
    return undefined
  }
}

/** Writes a fresh generation and returns what storage now holds. */
export function writeLogoutGeneration(): string | null | undefined {
  try {
    localStorage.setItem(LOGOUT_GENERATION_KEY, `${Date.now()}-${Math.random().toString(36).slice(2)}`)
  } catch {
    // An unwritable store cannot signal other tabs; the value read back stays authoritative.
  }
  return readLogoutGeneration()
}

/** Start a local sign-out even if this browser cannot record it for a restart. */
export function beginPendingSignOut(): PendingSignOut {
  const id = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
  let marked = false
  try {
    localStorage.setItem(pendingKey(id), '1')
    marked = localStorage.getItem(pendingKey(id)) === '1'
  } catch {
    // Keep this context signed out even when it cannot signal a restart.
  }
  if (marked) {
    try { localStorage.setItem(LOGOUT_GENERATION_KEY, id) } catch { /* verified below */ }
  }
  const generation = readLogoutGeneration()
  localSignOutVersion += 1
  localSignOut = { id, generation, shared: marked && generation === id }
  return localSignOut
}

/** Undefined means the shared state could not be verified. */
export function readPendingSignOut(generation = readLogoutGeneration()): PendingSignOut | null | undefined {
  if (localSignOut && !localSignOut.shared) {
    if (localSignOut.generation === generation) return localSignOut
    // If storage became readable, this tab still cannot prove which operation
    // owns it. Keep the guard until it can record a new explicit sign-out.
    if (localSignOut.generation === undefined) return undefined
  }
  if (generation === undefined) return undefined
  if (generation === null) return null
  try {
    return localStorage.getItem(pendingKey(generation)) === null ? null : { id: generation, generation, shared: true }
  } catch {
    return undefined
  }
}

export function ownsPendingSignOut(operation: PendingSignOut): boolean {
  return readPendingSignOut()?.id === operation.id
}

export function retirePendingSignOut(operation: PendingSignOut): boolean {
  if (!ownsPendingSignOut(operation)) return false
  try {
    localStorage.removeItem(pendingKey(operation.id))
    if (localStorage.getItem(pendingKey(operation.id)) !== null) return false
  } catch {
    return false
  }
  if (localSignOut?.id === operation.id) localSignOut = null
  return readLogoutGeneration() === operation.generation
}

export function canUseSession(generation: LogoutGeneration): boolean {
  return generation !== undefined && generation === readLogoutGeneration() && readPendingSignOut(generation) === null
}

/** Includes local sign-outs that could not publish a different generation. */
export function captureSessionBoundary(requireSettled = true, generation = readLogoutGeneration()): () => boolean {
  const version = localSignOutVersion
  return () => version === localSignOutVersion
    && (requireSettled ? canUseSession(generation) : generation === readLogoutGeneration())
}

/** Binds the current epoch's account to `value`; an unreadable value binds nothing. */
export function establishLogoutGeneration(value: string | null | undefined): void {
  ownedGeneration = value === undefined ? null : { value, epoch: accountEpoch }
  logoutElsewhereScheduled = false
}

export function releaseLogoutGeneration(): void {
  ownedGeneration = null
  logoutElsewhereScheduled = false
}

/** The bound generation, compared by identity so a later binding is never mistaken for it. */
export function boundLogoutGeneration(): Readonly<{ value: string | null; epoch: number }> | null {
  return ownedGeneration
}

/** True only while an account is bound and another tab has since logged out. */
export function hasLostLogoutGeneration(): boolean {
  if (!ownedGeneration || ownedGeneration.epoch !== accountEpoch) return false
  const current = readLogoutGeneration()
  return current !== undefined && current !== ownedGeneration.value
}

/** The one handler told, outside the caller's stack, that the bound generation was lost. */
export function onLogoutElsewhere(handler: () => void): () => void {
  logoutElsewhereHandler = handler
  return () => {
    if (logoutElsewhereHandler === handler) logoutElsewhereHandler = null
  }
}

function generationHeld(): boolean {
  if (!hasLostLogoutGeneration()) return true
  const handler = logoutElsewhereHandler
  if (handler && !logoutElsewhereScheduled) {
    logoutElsewhereScheduled = true
    queueMicrotask(() => {
      if (logoutElsewhereHandler === handler) handler()
    })
  }
  return false
}

export function getAccountEpoch(): number {
  return accountEpoch
}

export function bumpAccountEpoch(): number {
  accountEpoch += 1
  return accountEpoch
}

export function isCurrentAccountEpoch(epoch: number): boolean {
  return epoch === accountEpoch && generationHeld()
}

export class AccountBoundaryChangedError extends Error {
  constructor() {
    super('Account boundary changed while account-scoped work was in flight')
    this.name = 'AccountBoundaryChangedError'
  }
}

export function assertCurrentAccountEpoch(epoch: number): void {
  if (!isCurrentAccountEpoch(epoch)) throw new AccountBoundaryChangedError()
}
