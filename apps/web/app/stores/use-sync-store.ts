'use client'

import { recordActivity, recordSyncOutcome } from '@/app/lib/sync-activity'
import { ACTIVITY_DOMAINS, DOMAIN_FAILURES } from '@/app/lib/activity-log'
import { create } from 'zustand'
import type { SyncStatus } from '@silentsuite/core'
import { replay, getHeldCount, getPendingCount, getFailedCount, onCountChange, ReplayNotConfirmedError, type ConfirmedRemoteMutation, type QueueEntry, type OfflineQueueAccountGuard, type ReplayCheckpoint } from '@/app/lib/offline-queue'
import { getSafeErrorDetails } from '@/app/lib/privacy-safe-errors'
import { showErrorToast } from '@/app/stores/use-toast-store'
import { logger } from '@/app/lib/logger'
import { parseRemoteItems } from '@/app/lib/parse-remote-items'
import { requestNoteContactLinkRefresh } from '@/app/lib/note-contact-links/trigger'
import { AccountBoundaryChangedError, assertCurrentAccountEpoch, getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { allowsAndroidQueueReplay, isAndroidBundle } from '@/app/lib/android-bundle'
import { androidDomainVisible, captureAndroidNotesAccess, runAndroidDomainWrite } from '@/app/lib/android-presentation'
import { endSessionOnSyncRefusal } from '@/app/lib/sync-session-refusal'

async function captureQueueGuard(): Promise<OfflineQueueAccountGuard> {
  const accountEpoch = getAccountEpoch()
  const { useEtebaseStore } = await import('@/app/stores/use-etebase-store')
  assertCurrentAccountEpoch(accountEpoch)
  const { account, accountFingerprint } = useEtebaseStore.getState()
  if (!account || !accountFingerprint) throw new AccountBoundaryChangedError()
  return { accountEpoch, accountFingerprint }
}

async function readQueueCounts(guard: OfflineQueueAccountGuard) {
  const [pendingQueueCount, failedQueueCount, heldQueueCount] = await Promise.all([
    getPendingCount(guard), getFailedCount(guard), getHeldCount(guard),
  ])
  assertCurrentAccountEpoch(guard.accountEpoch)
  return { pendingQueueCount, failedQueueCount, heldQueueCount }
}

/** Deletes the kept copy of a returned change; when that fails, the change is not sent this time. */
async function dropKeptCopy(keptId: string): Promise<void> {
  try {
    await (await import('@/app/lib/kept-changes')).dropReturnedKeptChange(keptId)
  } catch {
    throw new ReplayNotConfirmedError('The kept copy of a returned change could not be deleted')
  }
}

let activeManualSyncEpoch: number | null = null
let activePollRecovery: { epoch: number; promise: Promise<void> } | null = null

export function runPollRecovery(epoch: number, recover: () => Promise<void>) {
  if (!useSyncStore.getState().isOnline || activeManualSyncEpoch === epoch || activePollRecovery?.epoch === epoch) return
  const operation = {
    epoch,
    promise: recover().catch((err) => {
      if (!(err instanceof AccountBoundaryChangedError)) {
        logger.warn('[sync-store] Background recovery failed', getSafeErrorDetails(err))
      }
    }),
  }
  activePollRecovery = operation
  void operation.promise.then(() => {
    if (activePollRecovery === operation) activePollRecovery = null
  })
}

const engineRecoveryReplays = new WeakMap<object, Promise<number>>()

/** The recovered-engine watcher and a full refresh share a single queue replay. */
export function replayAfterEngineRecovery(engine: object, accountEpoch: number, startupReplay?: Promise<number>) {
  const existing = engineRecoveryReplays.get(engine)
  if (existing) return existing
  const replay = (async () => {
    try {
      await startupReplay
      assertCurrentAccountEpoch(accountEpoch)
      const store = useSyncStore.getState()
      if (store.isOnline) return await store.replayOfflineQueue()
    } catch (err) {
      if (!(err instanceof AccountBoundaryChangedError)) {
        logger.warn('[sync-store] Offline queue replay after collection recovery failed', getSafeErrorDetails(err))
      }
    }
    return 0
  })()
  engineRecoveryReplays.set(engine, replay)
  return replay
}

interface SyncState {
  syncStatus: SyncStatus
  lastSyncedAt: Date | null
  isOnline: boolean
  error: string | null
  pendingQueueCount: number
  failedQueueCount: number
  /** Held and legacy records (#744): never sent until the user acts, so never "synced". */
  heldQueueCount: number
  partialLoad: boolean
  partialLoadDomainCount: number
}

interface SyncActions {
  setSyncStatus: (status: SyncStatus) => void
  setLastSynced: (date: Date) => void
  setOnline: (online: boolean) => void
  setError: (error: string | null) => void
  setPartialLoad: (partial: boolean, domainCount?: number) => void
  initializeSync: () => () => void
  /**
   * Trigger a real sync cycle via the SyncEngine.
   * Falls back to a brief visual indicator if no SyncEngine is available.
   */
  simulateSyncCycle: (source?: 'background-recovery') => void
  /** Replay queued offline mutations. Resolves to how many were confirmed remotely. */
  replayOfflineQueue: () => Promise<number>
}

export const useSyncStore = create<SyncState & SyncActions>((set, get) => ({
  syncStatus: 'synced',
  lastSyncedAt: null,
  isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
  error: null,
  pendingQueueCount: 0,
  failedQueueCount: 0,
  heldQueueCount: 0,
  partialLoad: false,
  partialLoadDomainCount: 0,

  setSyncStatus: (status) => set({ syncStatus: status }),
  setLastSynced: (date) => set({ lastSyncedAt: date }),
  setOnline: (online) => set({ isOnline: online }),
  setError: (error) => set({ error }),
  setPartialLoad: (partial, domainCount = 0) => set({ partialLoad: partial, partialLoadDomainCount: partial ? domainCount : 0 }),

  initializeSync: () => {
    const handleOnline = async () => {
      set({ isOnline: true })
      // Replay offline queue before regular sync
      await get().replayOfflineQueue()
      get().simulateSyncCycle()
    }

    const handleOffline = () => {
      set({ isOnline: false, syncStatus: 'offline', error: null })
    }

    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)

    let disposed = false

    // Subscribe to queue changes and refresh counts for the active account only.
    const refreshCounts = async () => {
      try {
        const guard = await captureQueueGuard()
        const counts = await readQueueCounts(guard)
        assertCurrentAccountEpoch(guard.accountEpoch)
        if (disposed) return
        set(counts)
      } catch (err) {
        if (!(err instanceof AccountBoundaryChangedError)) logger.warn('[sync-store] Failed to refresh queue counts', getSafeErrorDetails(err))
      }
    }
    const unsubQueue = onCountChange(() => { void refreshCounts() })

    void refreshCounts()

    // The restored account does not exist yet when this runs, so the read above
    // cannot see its queue: read the counts again once an account is published.
    let unsubAccount: (() => void) | null = null
    void import('@/app/stores/use-etebase-store').then(({ useEtebaseStore }) => {
      if (disposed) return
      unsubAccount = useEtebaseStore.subscribe((state, prev) => {
        if (state.domainLoadState !== prev.domainLoadState && state.accountFingerprint) {
          for (const domain of ACTIVITY_DOMAINS) {
            if (state.domainLoadState[domain] === 'failed' && prev.domainLoadState[domain] !== 'failed') {
              recordActivity(getAccountEpoch(), DOMAIN_FAILURES[domain])
            }
          }
        }
        if (state.account && state.accountFingerprint && (state.accountFingerprint !== prev.accountFingerprint || !prev.account)) {
          void refreshCounts()
        }
      })
      void refreshCounts()
    }).catch((err) => logger.warn('[sync-store] Failed to watch the account for queue counts', getSafeErrorDetails(err)))

    // Set initial state. Mutations queued by a previous session are replayed
    // by SyncProvider once the Etebase session has been restored.
    if (navigator.onLine) {
      set({ isOnline: true })
    } else {
      set({ syncStatus: 'offline', isOnline: false })
    }

    return () => {
      disposed = true
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
      unsubQueue()
      unsubAccount?.()
    }
  },

  replayOfflineQueue: async () => {
    try {
    const desktopAuth = isDesktopBundle ? (await import('@/app/stores/use-auth-store')).useAuthStore : null
    if (desktopAuth && !desktopAuth.getState().canWrite()) return 0
    const guard = await captureQueueGuard()
    if (isAndroidBundle && !allowsAndroidQueueReplay(guard.accountEpoch, guard.accountFingerprint)) return 0
    const count = await getPendingCount(guard)
    assertCurrentAccountEpoch(guard.accountEpoch)
    if (count === 0) return 0

    logger.log(`[sync-store] Replaying ${count} queued offline mutations...`)

    const executeMutation = (entry: QueueEntry, checkpoint: ReplayCheckpoint): Promise<ConfirmedRemoteMutation | null> => {
      const notesAccess = captureAndroidNotesAccess(entry.collectionType, guard.accountFingerprint)
      return runAndroidDomainWrite<ConfirmedRemoteMutation | null>(entry.collectionType, null, async () => {
        const { useEtebaseStore } = await import('@/app/stores/use-etebase-store')
        assertCurrentAccountEpoch(guard.accountEpoch)
        if (!notesAccess()) return null
        const etebase = useEtebaseStore.getState()
        if (!etebase.account || etebase.accountFingerprint !== guard.accountFingerprint
          || (desktopAuth && !desktopAuth.getState().canWrite())) throw new AccountBoundaryChangedError()
        // A change returned from being kept is sent only once its kept copy is gone (#1267).
        if (entry.keptId) await dropKeptCopy(entry.keptId)
        try {
          return await etebase.replayQueuedMutation(entry, guard, checkpoint)
        } catch (err) {
          // A refused session token (401) ends the session, keeping the queue (#1267), while it is
          // still the session this request was sent for.
          if (isCurrentAccountEpoch(guard.accountEpoch)) void endSessionOnSyncRefusal(err)
          throw err
        }
      })
    }

    const results = await replay(executeMutation, guard)
    assertCurrentAccountEpoch(guard.accountEpoch)

    // Replace tempIds in domain stores for successful creates, and old item IDs
    // for successful collection moves that recreate the Etebase item.
    for (const result of results) {
      assertCurrentAccountEpoch(guard.accountEpoch)
      if (!result.success || !result.itemUid) continue

      const { collectionType } = result.entry
      const oldId = result.entry.type === 'create' ? result.entry.tempId : result.entry.type === 'move' ? result.entry.itemUid : undefined
      const targetCollectionUid = result.entry.type === 'move' ? result.entry.targetCollectionUid : undefined
      if (!oldId) continue

      if (collectionType === 'tasks') {
        const { useTaskStore } = await import('@/app/stores/use-task-store')
        assertCurrentAccountEpoch(guard.accountEpoch)
        useTaskStore.getState().syncFromRemote(
          useTaskStore.getState().tasks.map((t) =>
            t.id === oldId ? { ...t, id: result.itemUid!, listId: targetCollectionUid ?? t.listId } : t,
          ),
        )
      } else if (collectionType === 'contacts') {
        const { useContactStore } = await import('@/app/stores/use-contact-store')
        assertCurrentAccountEpoch(guard.accountEpoch)
        useContactStore.getState().syncFromRemote(
          useContactStore.getState().contacts.map((c) =>
            c.id === oldId ? { ...c, id: result.itemUid!, listId: targetCollectionUid ?? c.listId } : c,
          ),
        )
      } else if (collectionType === 'calendar') {
        const { useCalendarStore } = await import('@/app/stores/use-calendar-store')
        assertCurrentAccountEpoch(guard.accountEpoch)
        useCalendarStore.getState().syncFromRemote(
          useCalendarStore.getState().events.map((e) =>
            e.id === oldId ? { ...e, id: result.itemUid!, calendarId: targetCollectionUid ?? e.calendarId } : e,
          ),
        )
      }
    }

    assertCurrentAccountEpoch(guard.accountEpoch)
    const succeeded = results.filter((r) => r.success).length
    const failed = results.filter((r) => !r.success).length
    logger.log(`[sync-store] Queue replay done: ${succeeded} succeeded, ${failed} failed`)
    return succeeded
    } catch (err) {
      if (err instanceof AccountBoundaryChangedError) return 0
      throw err
    }
  },

  simulateSyncCycle: (source) => {
    const accountEpoch = getAccountEpoch()
    const { isOnline, syncStatus: previousStatus } = get()
    if (!isOnline || activeManualSyncEpoch === accountEpoch) return
    activeManualSyncEpoch = accountEpoch

    set({ syncStatus: 'syncing' })

    // Full refresh: re-fetch all collections from the server and update stores
    Promise.all([
      import('@/app/stores/use-etebase-store'),
      import('@silentsuite/core'),
    ]).then(async ([{ useEtebaseStore }, core]) => {
      if (activePollRecovery?.epoch === accountEpoch) await activePollRecovery.promise
      assertCurrentAccountEpoch(accountEpoch)
      if (!get().isOnline) return
      const etebase = useEtebaseStore.getState()
      const accountFingerprint = etebase.accountFingerprint
      if (!etebase.account || !accountFingerprint) throw new AccountBoundaryChangedError()
      const guard = { accountEpoch, accountFingerprint }

      // First reconcile collection membership so manual sync notices calendars,
      // task lists, or address books deleted or created on another device.
      const syncEngineBeforeReconcile = etebase.syncEngine
      await etebase.reconcileCollections()
      assertCurrentAccountEpoch(accountEpoch)
      const reconciledEtebase = useEtebaseStore.getState()
      if (reconciledEtebase.accountFingerprint !== accountFingerprint) throw new AccountBoundaryChangedError()

      // If reconciliation recovered the engine, finish its replay before
      // reading domain snapshots. Without a provider, this call owns the replay.
      const engine = reconciledEtebase.syncEngine
      if (engine && (!syncEngineBeforeReconcile || engineRecoveryReplays.has(engine))) {
        await replayAfterEngineRecovery(engine, accountEpoch)
        assertCurrentAccountEpoch(accountEpoch)
        if (useEtebaseStore.getState().accountFingerprint !== accountFingerprint) throw new AccountBoundaryChangedError()
      }

      // Then run the SyncEngine poll to advance stokens for active collections.
      let pollSucceeded: boolean | 'deferred' | undefined
      let pollStatus: SyncStatus | 'rejected' | undefined
      if (engine) {
        try {
          if (engine.appliesSnapshots) pollSucceeded = await engine.refreshSnapshots()
          else await engine.syncNow((success: boolean) => { pollSucceeded = success })
          pollStatus = engine.getStatus()
        } catch (err) {
          assertCurrentAccountEpoch(accountEpoch)
          logger.error('SyncStore', 'SyncEngine.syncNow() failed', err)
          void endSessionOnSyncRefusal(err)
          pollStatus = 'rejected'
        }
        assertCurrentAccountEpoch(accountEpoch)
        if (pollStatus === 'error' || pollStatus === 'rejected') {
          set({ syncStatus: 'error', error: 'Sync error occurred' })
        }
      }

      const { refreshConnectedCalendars } = await import('./connected-calendars')
      await refreshConnectedCalendars()
      assertCurrentAccountEpoch(accountEpoch)

      const { usePreferencesSyncStore } = await import('@/app/stores/use-preferences-sync-store')
      let partialDomainCount = 0
      if (!engine?.appliesSnapshots) {
        const notesAccess = captureAndroidNotesAccess('notes', accountFingerprint)
        // Then refresh every collection of each type from the server
        const [taskItems, contactItems, eventItems, noteItems] = await Promise.all([
          androidDomainVisible('tasks') ? reconciledEtebase.refreshCollection('tasks') : Promise.resolve([]),
          androidDomainVisible('contacts') ? reconciledEtebase.refreshCollection('contacts') : Promise.resolve([]),
          androidDomainVisible('calendar') ? reconciledEtebase.refreshCollection('calendar') : Promise.resolve([]),
          androidDomainVisible('notes') ? reconciledEtebase.refreshCollection('notes') : Promise.resolve([]),
        ])
        assertCurrentAccountEpoch(accountEpoch)

        // Push fresh data into stores
        const { useTaskStore } = await import('@/app/stores/use-task-store')
        const { useContactStore } = await import('@/app/stores/use-contact-store')
        const { useCalendarStore } = await import('@/app/stores/use-calendar-store')
        const { useNoteStore } = await import('@/app/stores/use-note-store')
        const { useDomainSnapshotStore } = await import('@/app/stores/use-domain-snapshot-store')
        assertCurrentAccountEpoch(accountEpoch)

        const refreshedEtebase = useEtebaseStore.getState()
        const domainLoadState = refreshedEtebase.domainLoadState
        const tasks = parseRemoteItems('tasks', taskItems, (item) => {
          const task = core.deserializeTask(item.content)
          return { ...task, id: item.uid, listId: item.collectionUid }
        })
        if (androidDomainVisible('tasks') && domainLoadState.tasks === 'loaded') {
          assertCurrentAccountEpoch(accountEpoch)
          useTaskStore.getState().syncFromRemote(tasks)
          useDomainSnapshotStore.getState().markApplied('tasks', accountEpoch)
        } else if (androidDomainVisible('tasks')) {
          partialDomainCount += 1
        }

        const contacts = contactItems.map((item) => {
          const contact = core.deserializeContact(item.content)
          // Content and revision are paired from the same SDK item (#744).
          return { ...contact, id: item.uid, listId: item.collectionUid, revision: item.revision }
        })
        if (androidDomainVisible('contacts') && domainLoadState.contacts === 'loaded') {
          assertCurrentAccountEpoch(accountEpoch)
          useContactStore.getState().syncFromRemote(contacts)
          useDomainSnapshotStore.getState().markApplied('contacts', accountEpoch)
        } else if (androidDomainVisible('contacts')) {
          partialDomainCount += 1
        }

        const events = parseRemoteItems('calendar', eventItems, (item) => {
          const event = core.deserializeCalendarEvent(item.content)
          return { ...event, id: item.uid, calendarId: item.collectionUid, ...(item.revision ? { revision: item.revision } : {}) }
        })
        if (androidDomainVisible('calendar') && domainLoadState.calendar === 'loaded') {
          assertCurrentAccountEpoch(accountEpoch)
          useCalendarStore.getState().syncFromRemote(events)
          useDomainSnapshotStore.getState().markApplied('calendar', accountEpoch)
        } else if (androidDomainVisible('calendar')) {
          partialDomainCount += 1
        }

        const notes = noteItems.map((item) => ({ ...core.noteFromEtebaseItem(item.uid, item.content, item.meta, item.collectionUid), revision: item.revision }))
        if (notesAccess() && domainLoadState.notes === 'loaded') {
          assertCurrentAccountEpoch(accountEpoch)
          useNoteStore.getState().syncFromRemote(notes)
        } else if (androidDomainVisible('notes')) {
          partialDomainCount += 1
        }

      }

      try {
        await usePreferencesSyncStore.getState().loadFromRemote()
        assertCurrentAccountEpoch(accountEpoch)
      } catch (err) {
        assertCurrentAccountEpoch(accountEpoch)
        logger.warn('[sync-store] Preferences refresh failed during sync cycle', getSafeErrorDetails(err))
      }

      requestNoteContactLinkRefresh(accountEpoch)

      // Refresh counts to ensure UI is accurate after sync
      const { pendingQueueCount: pc, failedQueueCount: fc, heldQueueCount: hc } = await readQueueCounts(guard)
      assertCurrentAccountEpoch(guard.accountEpoch)
      if (engine?.appliesSnapshots) {
        partialDomainCount = Object.entries(useEtebaseStore.getState().domainLoadState)
          .filter(([type, status]) => type !== 'preferences' && androidDomainVisible(type) && status !== 'loaded').length
      }
      if (pollSucceeded === 'deferred') {
        const status = previousStatus === 'syncing' ? engine.getStatus() : previousStatus
        set({ syncStatus: status, pendingQueueCount: pc, failedQueueCount: fc, heldQueueCount: hc,
          partialLoad: partialDomainCount > 0, partialLoadDomainCount: partialDomainCount })
        return
      }
      const currentEngineStatus = engine?.getStatus()
      const engineFailed = (engine?.appliesSnapshots && pollSucceeded === false) || pollStatus === 'rejected' || currentEngineStatus === 'error'
        || (pollStatus === 'error' && currentEngineStatus !== 'synced')
      const refreshFailed = pollSucceeded === false || pollStatus === 'error' || pollStatus === 'rejected'
      recordSyncOutcome(accountEpoch, refreshFailed ? 'sync_failed' : 'success')
      set({
        ...(engineFailed
          ? { syncStatus: 'error', error: 'Sync error occurred' }
          : { syncStatus: 'synced', lastSyncedAt: new Date(), error: null }),
        pendingQueueCount: pc,
        failedQueueCount: fc,
        heldQueueCount: hc,
        partialLoad: partialDomainCount > 0,
        partialLoadDomainCount: partialDomainCount,
      })
    }).catch((err) => {
      if (err instanceof AccountBoundaryChangedError) return
      try { assertCurrentAccountEpoch(accountEpoch) } catch { return }
      recordSyncOutcome(accountEpoch, 'sync_failed')
      console.error('[sync-store] Manual sync failed', getSafeErrorDetails(err))
      // A refused session token (401) ends the session, keeping local changes (#1267).
      void endSessionOnSyncRefusal(err)
      set({ syncStatus: 'error', error: 'Sync failed' })
      const isOnline = get().isOnline
      if (source !== 'background-recovery') {
        showErrorToast(isOnline ? 'Sync failed. Check your connection.' : 'Sync failed. Retrying...')
      }
    }).finally(() => {
      if (activeManualSyncEpoch === accountEpoch) activeManualSyncEpoch = null
    })
  },
}))
