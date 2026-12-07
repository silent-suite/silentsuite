import { create } from 'zustand'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { boundLogoutGeneration, canUseSession, getAccountEpoch, isCurrentAccountEpoch, readLogoutGeneration } from './account-epoch'
import { accessActivityLog, accessReportActivity, type ActivityOwner } from './data-cache'
import { isAndroidBundle } from './android-bundle'
import type { ActivityCode, ActivityDomain } from './activity-log'
import {
  selectedWebSyncRow, webImportObservation, webSyncObservation,
  type ImportOutcome, type ImportService, type Observed, type WebSyncStage,
} from './web-sync-context'

export function activityOwner(epoch = getAccountEpoch()): ActivityOwner | null {
  if (isAndroidBundle || !isCurrentAccountEpoch(epoch)) return null
  const binding = boundLogoutGeneration()
  const fingerprint = useEtebaseStore.getState().accountFingerprint
  if (!fingerprint || !binding || binding.epoch !== epoch) return null
  const isCurrent = () => useAuthStore.getState().isAuthenticated &&
    useEtebaseStore.getState().accountFingerprint === fingerprint &&
    boundLogoutGeneration() === binding && isCurrentAccountEpoch(epoch) && canUseSession(binding.value)
  return isCurrent() ? { fingerprint, generation: binding.value, isCurrent } : null
}

export function recordActivity(epoch: number, code?: ActivityCode) {
  const owner = activityOwner(epoch)
  if (owner) void accessActivityLog(owner, code).catch(() => { /* optional device storage */ })
}

export const useSyncFailures = create<{ epoch: number; count: number }>(() => ({ epoch: -1, count: 0 }))

export function recordSyncOutcome(epoch: number, outcome: 'sync_failed' | 'sync_init_failed' | 'success') {
  if (isAndroidBundle || !isCurrentAccountEpoch(epoch) || !useAuthStore.getState().isAuthenticated || !navigator.onLine) return
  const streak = useSyncFailures.getState()
  const previous = epoch === streak.epoch ? streak.count : 0
  if (outcome === 'success') {
    if (!previous) return
    useSyncFailures.setState({ epoch, count: 0 })
    recordActivity(epoch, 'sync_recovered')
  } else {
    useSyncFailures.setState({ epoch, count: Math.min(2, previous + 1) })
    recordActivity(epoch, outcome)
  }
}

let currentFailures = new Map<ActivityDomain | undefined, Observed>()
let failureEpoch = -1
let pendingSession: { observation: Observed; generation: string | null } | undefined
let selection: { owner: ActivityOwner; failure: Observed; reason: 'domain' | 'sync'; expires: number } | undefined

/** `error` only feeds the fixed cause code (class name and HTTP status); nothing else of it is kept. */
export function recordWebSyncStep(epoch: number, stage: Exclude<WebSyncStage, 'import'>, kind: 'failed' | 'recovered',
  startedAt: number, service?: ActivityDomain, error?: unknown) {
  if (isAndroidBundle || !isCurrentAccountEpoch(epoch) || !navigator.onLine || !useAuthStore.getState().isAuthenticated) return
  if (failureEpoch !== epoch) {
    failureEpoch = epoch
    currentFailures = new Map()
    pendingSession = undefined
  }
  const observation = { ...webSyncObservation(stage, kind, service, error), startedAt, at: Date.now() }
  const owner = activityOwner(epoch)
  if (!owner) {
    const generation = readLogoutGeneration()
    if (stage === 'session' && kind === 'failed' && generation !== undefined) pendingSession = { observation, generation }
    return
  }

  const sessionFailure = stage === 'session' && kind === 'recovered' && pendingSession?.generation === owner.generation
    ? pendingSession.observation : undefined
  if (stage === 'session' && kind === 'recovered') pendingSession = undefined
  if (kind === 'failed') currentFailures.set(service, observation)
  else if (currentFailures.get(service)?.stage === stage) currentFailures.delete(service)
  const previous = sessionFailure ? accessReportActivity(owner, sessionFailure) : Promise.resolve()
  void previous.then(() => accessReportActivity(owner, observation)).catch(() => undefined)
}

/**
 * A failed step for the report history only: it never becomes a guided report's selected failure.
 * Used where the step's list state is left alone, such as a startup parse failure.
 */
export function recordWebHistoryFailure(epoch: number, stage: Exclude<WebSyncStage, 'import'>,
  startedAt: number, service: ActivityDomain, error: unknown) {
  if (isAndroidBundle || !isCurrentAccountEpoch(epoch) || !navigator.onLine || !useAuthStore.getState().isAuthenticated) return
  const owner = activityOwner(epoch)
  if (!owner) return
  const observation = { ...webSyncObservation(stage, 'failed', service, error), startedAt, at: Date.now() }
  void accessReportActivity(owner, observation).catch(() => undefined)
}

/**
 * One finished import, for the report history only: it never becomes the selected failure. Unlike
 * sync steps it is recorded offline too, since an import queued offline is a result the user saw.
 */
export function recordWebImport(epoch: number, service: ImportService, outcome: ImportOutcome, retried: boolean,
  startedAt: number, error?: unknown) {
  if (isAndroidBundle || !isCurrentAccountEpoch(epoch) || !useAuthStore.getState().isAuthenticated) return
  const owner = activityOwner(epoch)
  if (!owner) return
  const observation = { ...webImportObservation(service, outcome, retried, error), startedAt, at: Date.now() }
  void accessReportActivity(owner, observation).catch(() => undefined)
}

export function establishReportSelection(reason: 'domain' | 'sync', domains: readonly ActivityDomain[] = []) {
  selection = undefined
  const owner = activityOwner()
  if (!owner || failureEpoch !== getAccountEpoch()) return
  const failures = reason === 'domain'
    ? [currentFailures.get(undefined), ...domains.map(domain => currentFailures.get(domain))]
    : Array.from(currentFailures.values())
  const failure = failures.filter((entry): entry is Observed => !!entry).sort((a, b) => b.at - a.at)[0]
  if (failure) selection = { owner, failure, reason, expires: Date.now() + 60_000 }
}

export function takeReportSelection(reason: 'domain' | 'sync') {
  const current = selection
  selection = undefined
  return current && current.reason === reason && current.owner.isCurrent() && current.expires >= Date.now() ? current : undefined
}

export function snapshotReportFailure(selected: ReturnType<typeof takeReportSelection>, owner: ActivityOwner, clearedAt: number) {
  if (!selected || !selected.owner.isCurrent() || selected.owner.fingerprint !== owner.fingerprint ||
      selected.owner.generation !== owner.generation) return
  return selectedWebSyncRow(selected.failure, clearedAt, Date.now())
}
