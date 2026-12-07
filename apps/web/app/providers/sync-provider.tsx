'use client'

import { useEffect, useRef } from 'react'
import { recordActivity, recordSyncOutcome, recordWebHistoryFailure } from '@/app/lib/sync-activity'
import * as Sentry from '@sentry/nextjs'
import type { SyncStatus } from '@silentsuite/core'
import { replayAfterEngineRecovery, runPollRecovery, useSyncStore } from '@/app/stores/use-sync-store'
import { logger } from '@/app/lib/logger'
import { parseRemoteItems } from '@/app/lib/parse-remote-items'
import { androidDomainVisible, captureAndroidNotesAccess } from '@/app/lib/android-presentation'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useNotesEnabled } from '@/app/hooks/use-notes-enabled'
import { useTaskStore } from '@/app/stores/use-task-store'
import { useContactStore } from '@/app/stores/use-contact-store'
import { requestBirthdayReconcile } from '@/app/lib/birthday-calendar/trigger'
import { useCalendarStore } from '@/app/stores/use-calendar-store'
import { useDomainSnapshotStore } from '@/app/stores/use-domain-snapshot-store'
import { useNoteStore } from '@/app/stores/use-note-store'
import { startNoteContactLinkSession } from '@/app/stores/use-note-contact-link-store'
import { useLabelSuggestionsStore } from '@/app/stores/use-label-suggestions-store'
import { usePreferencesSyncStore } from '@/app/stores/use-preferences-sync-store'
import {
  createSafeOperationalError,
  getSafeErrorDetails,
} from '@/app/lib/privacy-safe-errors'
import {
  logSyncTiming,
  markSyncTimingStart,
  nowMs,
  safeTimingErrorCategory,
  type SyncTimingPhase,
  type SyncTimingFields,
} from '@/app/lib/sync-timing'
import {
  AccountBoundaryChangedError,
  assertCurrentAccountEpoch,
  getAccountEpoch,
  isCurrentAccountEpoch,
} from '@/app/lib/account-epoch'

function reportSyncError(operation: string, err: unknown) {
  Sentry.captureException(createSafeOperationalError('sync-provider', operation), {
    tags: { component: 'sync-provider', operation },
    extra: getSafeErrorDetails(err),
  })
  logger.error(`[sync-provider] ${operation} failed`, getSafeErrorDetails(err))
}

function safeLogSyncTiming(phase: SyncTimingPhase, startedAt: number, fields: SyncTimingFields = {}) {
  try {
    logSyncTiming(phase, startedAt, fields)
  } catch {
    // Instrumentation must never affect sync behavior.
  }
}

type VisibleDomain = 'calendar' | 'tasks' | 'contacts' | 'notes'

const visibleDomains = new Map<string, VisibleDomain>([
  ['etebase.vevent', 'calendar'],
  ['etebase.vtodo', 'tasks'],
  ['etebase.vcard', 'contacts'],
  ['etebase.md.note', 'notes'],
])

function countVisiblePartialDomains() {
  const state = useEtebaseStore.getState().domainLoadState
  return (['tasks', 'contacts', 'calendar', 'notes'] as const).filter(type => androidDomainVisible(type) && state[type] === 'failed').length
}

function updatePartialLoadFlag() {
  const failedCount = countVisiblePartialDomains()
  useSyncStore.getState().setPartialLoad(failedCount > 0, failedCount)
}

/**
 * SyncProvider orchestrates:
 * 1. Online/offline listeners (existing behavior)
 * 2. Etebase session restore + collection initialization
 * 3. Loading server data into Zustand stores
 * 4. Wiring SyncEngine change events to update stores
 * 5. Wiring SyncEngine status to the sync store indicator
 */
export function SyncProvider({ children }: { children: React.ReactNode }) {
  const initializeSync = useSyncStore((s) => s.initializeSync)
  const setSyncStatus = useSyncStore((s) => s.setSyncStatus)
  const setLastSynced = useSyncStore((s) => s.setLastSynced)
  const setError = useSyncStore((s) => s.setError)

  const etebaseInitialize = useEtebaseStore((s) => s.initialize)

  const accountFingerprint = useEtebaseStore(s => s.accountFingerprint)
  const etebaseIsInitialized = useEtebaseStore((s) => s.isInitialized)
  const notesEnabled = useNotesEnabled()
  const didInit = useRef(false)
  const engineWiring = useRef<{ disposed: boolean; dispose: () => void } | null>(null)

  // 1. Online/offline listeners (existing)
  useEffect(() => {
    const cleanup = initializeSync()
    return cleanup
  }, [initializeSync])

  useEffect(() => {
    if (!etebaseIsInitialized || !accountFingerprint) return
    const epoch = getAccountEpoch()
    function discover() {
      if (!navigator.onLine || document.visibilityState === 'hidden' || !isCurrentAccountEpoch(epoch)) return
      void import('@/app/stores/connected-calendars').then(({ refreshConnectedCalendars }) => {
        if (isCurrentAccountEpoch(epoch)) return refreshConnectedCalendars()
      }).catch(() => undefined)
    }
    discover()
    document.addEventListener('visibilitychange', discover)
    return () => document.removeEventListener('visibilitychange', discover)
  }, [etebaseIsInitialized, accountFingerprint])

  useEffect(() => {
    if (!isAndroidBundle && notesEnabled) return startNoteContactLinkSession()
  }, [notesEnabled])

  // 2. Initialize Etebase + load data + wire sync
  useEffect(() => {
    if (didInit.current) {
      // StrictMode replays the effect on the same instance: the replay owns
      // the still-running init's handler wiring and its teardown.
      const wiring = engineWiring.current
      if (!wiring) return
      wiring.disposed = false
      return wiring.dispose
    }
    didInit.current = true
    const accountEpoch = getAccountEpoch()

    let unsubChange: (() => void) | null = null
    let unsubStatus: (() => void) | null = null
    let unwatchEngine: (() => void) | null = null
    let discoveryRetryTimer: ReturnType<typeof setTimeout> | null = null
    let startupReplay: Promise<number> | undefined
    const recoveringDomains = new Map<VisibleDomain, Promise<void>>()
    let preferenceChangeReads = 0

    function stopDiscoveryRetry() {
      if (discoveryRetryTimer !== null) clearTimeout(discoveryRetryTimer)
      discoveryRetryTimer = null
    }
    // Once disposed, no SyncEngine handler or engine watcher may be attached.
    const wiring = {
      disposed: false,
      dispose: () => {
        wiring.disposed = true
        stopDiscoveryRetry()
        unwatchEngine?.()
        unwatchEngine = null
        unsubChange?.()
        unsubChange = null
        unsubStatus?.()
        unsubStatus = null
      },
    }
    engineWiring.current = wiring

    async function init() {
      const initStartedAt = markSyncTimingStart()
      try {
        setSyncStatus('syncing')

        // Restore session, create/fetch collections, and enumerate items. The
        // onDomainLoaded hook fires once per visible domain as soon as that
        // domain reaches a terminal state, so the requested domain can paint
        // before slower tasks/contacts finish. This replaces the old
        // post-initialize all-domain load, so no domain is replaced twice.
        const etebaseStartedAt = nowMs()
        const path = window.location.pathname.replace(/\/$/, '')
        const firstDomain = path === '/contacts' ? 'contacts' : path === '/tasks' ? 'tasks' : path === '/notes' ? 'notes' : undefined
        await etebaseInitialize({
          firstDomain,
          isActive: () => !wiring.disposed,
          onEngineReady: (engine) => {
            if (wiring.disposed || !isCurrentAccountEpoch(accountEpoch)) return
            unsubChange?.()
            unsubStatus?.()
            unsubChange = wireChangeHandler(engine)
            unsubStatus = engine.onStatusChange((status: SyncStatus, restored?: boolean) => publishEngineStatus(status, restored))
          },
          onDomainLoaded: async (event) => {
            const applied = await loadDomainIntoStore(event.type)
            assertCurrentAccountEpoch(accountEpoch)
            updatePartialLoadFlag()
            return applied
          },
          onSuccessfulPoll: recoverFailedReads,
        })
        assertCurrentAccountEpoch(accountEpoch)
        recordActivity(accountEpoch) // Prune the previous session's entries after the cache owner is bound.
        safeLogSyncTiming('etebase-initialize', etebaseStartedAt)

        // Wire SyncEngine change events
        const changeHandlerStartedAt = nowMs()
        if (!wiring.disposed && !unsubChange) unsubChange = wireChangeHandler()
        safeLogSyncTiming('wire-change-handler', changeHandlerStartedAt, { status: unsubChange ? 'ok' : 'skipped' })

        // Supporting metadata only: no passive writes and no visible restore blocking.
        void useLabelSuggestionsStore.getState().initialize()
          .then(() => {
            assertCurrentAccountEpoch(accountEpoch)
            useLabelSuggestionsStore.getState().seedFromVisibleItems()
          })
          .catch((err) => logger.warn('[sync-provider] Label suggestions initialization failed', getSafeErrorDetails(err)))
        void usePreferencesSyncStore.getState().initialize()
          .catch((err) => {
            if (err instanceof AccountBoundaryChangedError || !isCurrentAccountEpoch(accountEpoch)) return
            logger.warn('[sync-provider] Preferences sync initialization failed', getSafeErrorDetails(err))
          })

        // Wire SyncEngine status
        const statusHandlerStartedAt = nowMs()
        if (!wiring.disposed && !unsubStatus) unsubStatus = wireStatusHandler()
        safeLogSyncTiming('wire-status-handler', statusHandlerStartedAt, { status: unsubStatus ? 'ok' : 'skipped' })
        if (!wiring.disposed && !useEtebaseStore.getState().syncEngine) watchForRecoveredSyncEngine()

        // Some queued changes can fetch their owning collection by UID even
        // when discovery failed. Retry map-dependent changes once it succeeds.
        if (useSyncStore.getState().isOnline) {
          startupReplay = useSyncStore.getState().replayOfflineQueue().catch((err) => {
            if (!(err instanceof AccountBoundaryChangedError)) {
              logger.warn('[sync-provider] Startup offline queue replay failed', getSafeErrorDetails(err))
            }
            return 0
          })
        }
        const replayed = await startupReplay
        assertCurrentAccountEpoch(accountEpoch)

        const initialized = useEtebaseStore.getState()
        if (initialized.syncEngine) {
          publishEngineStatus(initialized.syncEngine.getStatus())
        } else if (initialized.accountFingerprint) {
          recordSyncOutcome(accountEpoch, 'sync_init_failed')
          publishEngineStatus('error')
          if (!wiring.disposed) scheduleDiscoveryRetry()
        } else {
          // Restore did not yield an account, so leave the indicator idle
          // without recording a successful sync.
          setSyncStatus(useSyncStore.getState().isOnline ? 'synced' : 'offline')
          setError(null)
        }
        safeLogSyncTiming('initial-sync-complete', initStartedAt)
        if (replayed && initialized.syncEngine) useSyncStore.getState().simulateSyncCycle()
      } catch (err) {
        if (!isCurrentAccountEpoch(accountEpoch)) return
        if (err instanceof AccountBoundaryChangedError) return
        safeLogSyncTiming('initial-sync-failed', initStartedAt, { errorCategory: safeTimingErrorCategory('unknown') })
        recordSyncOutcome(accountEpoch, 'sync_init_failed')
        reportSyncError('init', err)
        setSyncStatus('error')
        setError('Sync initialization failed')
      }
    }

    // Explicit per-type phase names keep sync timing off arbitrary strings.
    const TIMING_PHASE_BY_TYPE = {
      tasks: 'tasks-load',
      contacts: 'contacts-load',
      calendar: 'calendar-load',
      notes: 'notes-load',
    } as const

    /**
     * Deserialize one visible domain's server items into its Zustand store.
     * Only replaces the store when that domain is 'loaded' -- a failed/unknown
     * domain (Slice 4) keeps its existing store contents untouched.
     */
    async function loadDomainIntoStore(type: VisibleDomain) {
      const notesAccess = captureAndroidNotesAccess(type)
      const startedAt = nowMs()
      const applyStartedAt = Date.now()
      try {
        const items = await useEtebaseStore.getState().fetchAllItems(type, accountEpoch)
        assertCurrentAccountEpoch(accountEpoch)
        let domainItemCount = 0
        let applied = false
        if (useEtebaseStore.getState().domainLoadState[type] === 'loaded') {
          const core = await import('@silentsuite/core')
          assertCurrentAccountEpoch(accountEpoch)
          if (!notesAccess() || useEtebaseStore.getState().domainLoadState[type] !== 'loaded') return
          if (type === 'tasks') {
            const tasks = parseRemoteItems('tasks', items, (item) => {
              // Use the Etebase item UID only as the local id so updates/deletes
              // can address the item without changing the stable iCalendar UID.
              const task = core.deserializeTask(item.content)
              return { ...task, id: item.uid, listId: item.collectionUid }
            })
            domainItemCount = tasks.length
            useTaskStore.getState().syncFromRemote(tasks)
            useDomainSnapshotStore.getState().markApplied('tasks', accountEpoch)
            logger.log(`[sync-provider] Loaded ${tasks.length} tasks from server`)
          } else if (type === 'contacts') {
            const contacts = items.map((item) => {
              const contact = core.deserializeContact(item.content)
              // Content and revision are paired from the same SDK item (#744).
              return { ...contact, id: item.uid, listId: item.collectionUid, revision: item.revision }
            })
            domainItemCount = contacts.length
            useContactStore.getState().syncFromRemote(contacts)
            useDomainSnapshotStore.getState().markApplied('contacts', accountEpoch)
            logger.log(`[sync-provider] Loaded ${contacts.length} contacts from server`)
            requestBirthdayReconcile(accountEpoch)
          } else if (type === 'notes') {
            const notes = items.map((item) => ({ ...core.noteFromEtebaseItem(item.uid, item.content, item.meta, item.collectionUid), revision: item.revision }))
            domainItemCount = notes.length
            useNoteStore.getState().syncFromRemote(notes)
            logger.log(`[sync-provider] Loaded ${notes.length} notes from server`)
          } else {
            const events = parseRemoteItems('calendar', items, (item) => {
              const event = core.deserializeCalendarEvent(item.content)
              return { ...event, id: item.uid, calendarId: item.collectionUid, ...(item.revision ? { revision: item.revision } : {}) }
            })
            domainItemCount = events.length
            useCalendarStore.getState().syncFromRemote(events)
            useDomainSnapshotStore.getState().markApplied('calendar', accountEpoch)
            logger.log(`[sync-provider] Loaded ${events.length} calendar events from server`)
          }
          applied = true
        }
        const countField = type === 'tasks' ? 'taskCount' : type === 'contacts' ? 'contactCount' : type === 'notes' ? 'noteCount' : 'eventCount'
        safeLogSyncTiming(TIMING_PHASE_BY_TYPE[type], startedAt, {
          source: 'server',
          itemCount: items.length,
          [countField]: domainItemCount,
        })
        return applied
      } catch (err) {
        if (err instanceof AccountBoundaryChangedError) return
        safeLogSyncTiming(TIMING_PHASE_BY_TYPE[type], startedAt, { source: 'server', status: 'failed', errorCategory: 'deserialize' })
        // Report history only: the domain keeps its state and guided reports keep their selection, as
        // before. The error feeds just the fixed cause.
        recordWebHistoryFailure(accountEpoch, 'apply', applyStartedAt, type, err)
        reportSyncError(`load ${type}`, err)
      }
    }

    async function refreshVisibleDomain(domain: VisibleDomain, collectionUid?: string) {
      if (!androidDomainVisible(domain)) return
      try {
        const { refreshCollection } = useEtebaseStore.getState()
        if (collectionUid === undefined) await refreshCollection(domain)
        else await refreshCollection(domain, collectionUid)
        if (wiring.disposed) return
        assertCurrentAccountEpoch(accountEpoch)
        if (useEtebaseStore.getState().domainLoadState[domain] === 'loaded') {
          await loadDomainIntoStore(domain)
        }
        assertCurrentAccountEpoch(accountEpoch)
        updatePartialLoadFlag()
      } catch (err) {
        if (err instanceof AccountBoundaryChangedError || !isCurrentAccountEpoch(accountEpoch)) return
        reportSyncError(`sync ${domain}`, err)
      }
    }

    function recoverVisibleDomain(domain: VisibleDomain) {
      const current = recoveringDomains.get(domain)
      if (current) return current
      const refresh = refreshVisibleDomain(domain).finally(() => recoveringDomains.delete(domain))
      recoveringDomains.set(domain, refresh)
      return refresh
    }

    function recoverFailedReads() {
      if (wiring.disposed || !isCurrentAccountEpoch(accountEpoch)) return
      const state = useEtebaseStore.getState()
      if (!state.syncEngine || state.syncEngine.isPaused?.()) return
      // The page consumer retries incomplete visible snapshots within the poll.
      const failedDomains = state.syncEngine.appliesSnapshots
        ? []
        : [...visibleDomains.values()].filter((domain) => state.domainLoadState[domain] === 'failed')
      const preferences = usePreferencesSyncStore.getState()
      const retryPreferences = preferences.status === 'failed' && preferenceChangeReads === 0
      if (failedDomains.length === 0 && !retryPreferences) return

      runPollRecovery(accountEpoch, async () => {
        await Promise.all([
          ...failedDomains.map(recoverVisibleDomain),
          ...(retryPreferences ? [preferences.loadFromRemote().catch((err) => {
            if (err instanceof AccountBoundaryChangedError || !isCurrentAccountEpoch(accountEpoch)) return
            logger.warn('[sync-provider] Preferences recovery failed', getSafeErrorDetails(err))
          })] : []),
        ])
      })
    }

    function wireChangeHandler(engine?: { onChange: ReturnType<typeof useEtebaseStore.getState>['onSyncChange'] }): (() => void) | null {
      const etebase = useEtebaseStore.getState()
      const subscribe = engine ? engine.onChange.bind(engine) : etebase.onSyncChange
      return subscribe(async (event) => {
        if (!isCurrentAccountEpoch(accountEpoch)) return
        logger.log('[sync-provider] Sync change:', event.changeType, event.collectionType, event.itemUids.length, 'items')

        const collectionType = event.collectionType
        const etebase = useEtebaseStore.getState()
        if (collectionType === 'silentsuite.external.vevent.v1') {
          const { refreshConnectedCalendars } = await import('@/app/stores/connected-calendars')
          if (isCurrentAccountEpoch(accountEpoch)) {
            try { await refreshConnectedCalendars() } catch (error) {
              if (isCurrentAccountEpoch(accountEpoch)) reportSyncError('refresh connected calendars', error)
            }
          }
          return
        }
        const domain = visibleDomains.get(collectionType)
        if (domain) {
          // A single collection read cannot certify a previously failed domain.
          if (etebase.domainLoadState[domain] === 'failed') await recoverVisibleDomain(domain)
          else await refreshVisibleDomain(domain, event.collectionUid)
        } else if (collectionType === 'silentsuite.labelindex') {
          try {
            await useLabelSuggestionsStore.getState().refreshFromRemote()
            assertCurrentAccountEpoch(accountEpoch)
          } catch (err) {
            if (err instanceof AccountBoundaryChangedError) return
            logger.warn('[sync-provider] Label suggestions refresh failed', getSafeErrorDetails(err))
          }
        } else if (collectionType === 'silentsuite.preferences') {
          const preferenceStore = usePreferencesSyncStore.getState()
          const preferenceGeneration = preferenceStore.operationGeneration
          const preferenceReadGeneration = preferenceStore.beginRemoteRead(accountEpoch, preferenceGeneration)
          if (preferenceReadGeneration === null) return
          preferenceChangeReads += 1
          try {
            const preferenceItems = etebase.domainLoadState.preferences === 'failed'
              ? await etebase.refreshCollection('preferences')
              : await etebase.refreshCollection('preferences', event.collectionUid)
            assertCurrentAccountEpoch(accountEpoch)
            if (useEtebaseStore.getState().domainLoadState.preferences === 'failed') {
              preferenceStore.recordRemoteReadFailure(accountEpoch, preferenceGeneration, preferenceReadGeneration)
              return
            }
            await preferenceStore.loadFromRemote(preferenceItems, accountEpoch, preferenceGeneration, preferenceReadGeneration)
            assertCurrentAccountEpoch(accountEpoch)
          } catch (err) {
            if (err instanceof AccountBoundaryChangedError) return
            preferenceStore.recordRemoteReadFailure(accountEpoch, preferenceGeneration, preferenceReadGeneration)
            logger.warn('[sync-provider] Preferences refresh failed', getSafeErrorDetails(err))
          } finally {
            preferenceChangeReads -= 1
          }
        }
      })
    }

    function publishEngineStatus(status: SyncStatus, restored = false) {
      if (!isCurrentAccountEpoch(accountEpoch)) return
      if (!useSyncStore.getState().isOnline) {
        setSyncStatus('offline')
        return
      }
      setSyncStatus(status)
      if (restored) return
      if (status === 'synced') {
        setLastSynced(new Date())
        setError(null)
      } else if (status === 'error') {
        setError('Sync error occurred')
      }
    }

    function wireStatusHandler(): (() => void) | null {
      return useEtebaseStore.getState().onStatusChange((status) => publishEngineStatus(status as SyncStatus))
    }

    /**
     * Initial collection discovery can fail before the SyncEngine starts; a
     * successful discovery starts it. Wire the missing handlers once then.
     */
    function watchForRecoveredSyncEngine() {
      unwatchEngine = useEtebaseStore.subscribe((state) => {
        if (!state.syncEngine) return
        unwatchEngine?.()
        unwatchEngine = null
        if (wiring.disposed || !isCurrentAccountEpoch(accountEpoch)) return
        stopDiscoveryRetry()
        if (!unsubChange) unsubChange = wireChangeHandler()
        if (!unsubStatus) unsubStatus = wireStatusHandler()
        if (state.syncEngine.getStatus() === 'error') publishEngineStatus('error')
        void replayAfterEngineRecovery(state.syncEngine, accountEpoch, startupReplay).then((replayed) => {
          if (replayed > 0 && !wiring.disposed && isCurrentAccountEpoch(accountEpoch)) {
            useSyncStore.getState().simulateSyncCycle()
          }
        })
      })
    }

    function scheduleDiscoveryRetry() {
      // With no engine there is no poll timer. Use the same cadence until
      // discovery succeeds, letting browser reconnect and Retry act sooner.
      discoveryRetryTimer = setTimeout(() => {
        if (wiring.disposed || !isCurrentAccountEpoch(accountEpoch) || useEtebaseStore.getState().syncEngine) return
        useSyncStore.getState().simulateSyncCycle('background-recovery')
        scheduleDiscoveryRetry()
      }, 30_000)
    }

    init()

    return wiring.dispose
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  return <>{children}</>
}
