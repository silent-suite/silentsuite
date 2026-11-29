'use client'

import { useEffect, useRef } from 'react'
import { recordActivity, recordSyncOutcome } from '@/app/lib/sync-activity'
import * as Sentry from '@sentry/nextjs'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { logger } from '@/app/lib/logger'
import { parseRemoteItems } from '@/app/lib/parse-remote-items'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useTaskStore } from '@/app/stores/use-task-store'
import { useContactStore } from '@/app/stores/use-contact-store'
import { requestBirthdayReconcile } from '@/app/lib/birthday-calendar/trigger'
import { useCalendarStore } from '@/app/stores/use-calendar-store'
import { useDomainSnapshotStore } from '@/app/stores/use-domain-snapshot-store'
import { useNoteStore } from '@/app/stores/use-note-store'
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

function countVisiblePartialDomains() {
  const state = useEtebaseStore.getState().domainLoadState
  return (['tasks', 'contacts', 'calendar', 'notes'] as const).filter((type) => state[type] === 'failed').length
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
  const etebaseFetchAllItems = useEtebaseStore((s) => s.fetchAllItems)
  const etebaseOnSyncChange = useEtebaseStore((s) => s.onSyncChange)
  const etebaseOnStatusChange = useEtebaseStore((s) => s.onStatusChange)
  const etebaseIsInitialized = useEtebaseStore((s) => s.isInitialized)

  const didInit = useRef(false)
  const engineWiring = useRef<{ disposed: boolean; dispose: () => void } | null>(null)

  // 1. Online/offline listeners (existing)
  useEffect(() => {
    const cleanup = initializeSync()
    return cleanup
  }, [initializeSync])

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
    // Once disposed, no SyncEngine handler or engine watcher may be attached.
    const wiring = {
      disposed: false,
      dispose: () => {
        wiring.disposed = true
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
        // domain reaches a terminal state, so calendar deserializes and paints
        // before slower tasks/contacts finish. This replaces the old
        // post-initialize all-domain load, so no domain is replaced twice.
        const etebaseStartedAt = nowMs()
        await etebaseInitialize({
          onDomainLoaded: async (event) => {
            await loadDomainIntoStore(event.type)
            assertCurrentAccountEpoch(accountEpoch)
            updatePartialLoadFlag()
          },
        })
        assertCurrentAccountEpoch(accountEpoch)
        recordActivity(accountEpoch) // Prune the previous session's entries after the cache owner is bound.
        safeLogSyncTiming('etebase-initialize', etebaseStartedAt)

        // Wire SyncEngine change events
        const changeHandlerStartedAt = nowMs()
        if (!wiring.disposed) unsubChange = wireChangeHandler()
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
        if (!wiring.disposed) unsubStatus = wireStatusHandler()
        safeLogSyncTiming('wire-status-handler', statusHandlerStartedAt, { status: unsubStatus ? 'ok' : 'skipped' })
        if (!wiring.disposed && (!unsubChange || !unsubStatus)) watchForRecoveredSyncEngine()

        // Drain mutations queued before this reload now that the session, item
        // maps, and change handlers are live (initializeSync runs before the
        // session is restored, so it cannot). A non-empty replay is followed
        // by a sync cycle so the stores show the replayed state.
        let replayed = 0
        try {
          replayed = await useSyncStore.getState().replayOfflineQueue()
        } catch (err) {
          if (err instanceof AccountBoundaryChangedError) throw err
          logger.warn('[sync-provider] Startup offline queue replay failed', getSafeErrorDetails(err))
        }
        assertCurrentAccountEpoch(accountEpoch)

        const initialized = useEtebaseStore.getState()
        if (initialized.accountFingerprint && !initialized.syncEngine) {
          recordSyncOutcome(accountEpoch, 'sync_init_failed')
        }
        setSyncStatus('synced')
        setLastSynced(new Date())
        safeLogSyncTiming('initial-sync-complete', initStartedAt)
        if (replayed > 0) useSyncStore.getState().simulateSyncCycle()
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
    async function loadDomainIntoStore(type: 'calendar' | 'tasks' | 'contacts' | 'notes') {
      const startedAt = nowMs()
      try {
        const items = await useEtebaseStore.getState().fetchAllItems(type, accountEpoch)
        assertCurrentAccountEpoch(accountEpoch)
        let domainItemCount = 0
        if (useEtebaseStore.getState().domainLoadState[type] === 'loaded') {
          const core = await import('@silentsuite/core')
          assertCurrentAccountEpoch(accountEpoch)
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
              return { ...event, id: item.uid, calendarId: item.collectionUid }
            })
            domainItemCount = events.length
            useCalendarStore.getState().syncFromRemote(events)
            useDomainSnapshotStore.getState().markApplied('calendar', accountEpoch)
            logger.log(`[sync-provider] Loaded ${events.length} calendar events from server`)
          }
        }
        const countField = type === 'tasks' ? 'taskCount' : type === 'contacts' ? 'contactCount' : type === 'notes' ? 'noteCount' : 'eventCount'
        safeLogSyncTiming(TIMING_PHASE_BY_TYPE[type], startedAt, {
          source: 'server',
          itemCount: items.length,
          [countField]: domainItemCount,
        })
      } catch (err) {
        if (err instanceof AccountBoundaryChangedError) return
        safeLogSyncTiming(TIMING_PHASE_BY_TYPE[type], startedAt, { source: 'server', status: 'failed', errorCategory: 'deserialize' })
        reportSyncError(`load ${type}`, err)
      }
    }

    function wireChangeHandler(): (() => void) | null {
      const etebase = useEtebaseStore.getState()
      return etebase.onSyncChange(async (event) => {
        if (!isCurrentAccountEpoch(accountEpoch)) return
        logger.log('[sync-provider] Sync change:', event.changeType, event.collectionType, event.itemUids.length, 'items')

        // Re-fetch ALL items from the Etebase server for the changed collection.
        // refreshCollection() bypasses the stale local cache and goes to the server.
        const collectionType = event.collectionType
        const refresher = useEtebaseStore.getState().refreshCollection
        const core = await import('@silentsuite/core')
        if (!isCurrentAccountEpoch(accountEpoch)) return

        if (collectionType === 'etebase.vtodo') {
          try {
            await refresher('tasks', event.collectionUid)
            assertCurrentAccountEpoch(accountEpoch)
            updatePartialLoadFlag()
            if (useEtebaseStore.getState().domainLoadState.tasks === 'loaded') {
              const taskItems = await useEtebaseStore.getState().fetchAllItems('tasks', accountEpoch)
              assertCurrentAccountEpoch(accountEpoch)
              const tasks = parseRemoteItems('tasks', taskItems, (item) => {
                const task = core.deserializeTask(item.content)
                return { ...task, id: item.uid, listId: item.collectionUid }
              })
              assertCurrentAccountEpoch(accountEpoch)
              useTaskStore.getState().syncFromRemote(tasks)
            }
          } catch (err) {
            if (err instanceof AccountBoundaryChangedError) return
            reportSyncError('sync tasks', err)
          }
        } else if (collectionType === 'etebase.vcard') {
          try {
            await refresher('contacts', event.collectionUid)
            assertCurrentAccountEpoch(accountEpoch)
            updatePartialLoadFlag()
            if (useEtebaseStore.getState().domainLoadState.contacts === 'loaded') {
              const contactItems = await useEtebaseStore.getState().fetchAllItems('contacts', accountEpoch)
              assertCurrentAccountEpoch(accountEpoch)
              const contacts = contactItems.map((item) => {
                const contact = core.deserializeContact(item.content)
                return { ...contact, id: item.uid, listId: item.collectionUid, revision: item.revision }
              })
              assertCurrentAccountEpoch(accountEpoch)
              useContactStore.getState().syncFromRemote(contacts)
              requestBirthdayReconcile(accountEpoch)
            }
          } catch (err) {
            if (err instanceof AccountBoundaryChangedError) return
            reportSyncError('sync contacts', err)
          }
        } else if (collectionType === 'etebase.vevent') {
          try {
            await refresher('calendar', event.collectionUid)
            assertCurrentAccountEpoch(accountEpoch)
            updatePartialLoadFlag()
            if (useEtebaseStore.getState().domainLoadState.calendar === 'loaded') {
              const eventItems = await useEtebaseStore.getState().fetchAllItems('calendar', accountEpoch)
              assertCurrentAccountEpoch(accountEpoch)
              const events = parseRemoteItems('calendar', eventItems, (item) => {
                const event = core.deserializeCalendarEvent(item.content)
                return { ...event, id: item.uid, calendarId: item.collectionUid }
              })
              assertCurrentAccountEpoch(accountEpoch)
              useCalendarStore.getState().syncFromRemote(events)
            }
          } catch (err) {
            if (err instanceof AccountBoundaryChangedError) return
            reportSyncError('sync calendar events', err)
          }
        } else if (collectionType === 'etebase.md.note') {
          try {
            await refresher('notes', event.collectionUid)
            assertCurrentAccountEpoch(accountEpoch)
            updatePartialLoadFlag()
            if (useEtebaseStore.getState().domainLoadState.notes === 'loaded') {
              const noteItems = await useEtebaseStore.getState().fetchAllItems('notes', accountEpoch)
              assertCurrentAccountEpoch(accountEpoch)
              const notes = noteItems.map((item) => ({ ...core.noteFromEtebaseItem(item.uid, item.content, item.meta, item.collectionUid), revision: item.revision }))
              assertCurrentAccountEpoch(accountEpoch)
              useNoteStore.getState().syncFromRemote(notes)
            }
          } catch (err) {
            if (err instanceof AccountBoundaryChangedError) return
            reportSyncError('sync notes', err)
          }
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
          try {
            const preferenceItems = await refresher('preferences', event.collectionUid)
            assertCurrentAccountEpoch(accountEpoch)
            await preferenceStore.loadFromRemote(preferenceItems, accountEpoch, preferenceGeneration, preferenceReadGeneration)
            assertCurrentAccountEpoch(accountEpoch)
          } catch (err) {
            if (err instanceof AccountBoundaryChangedError) return
            preferenceStore.recordRemoteReadFailure(accountEpoch, preferenceGeneration, preferenceReadGeneration)
            logger.warn('[sync-provider] Preferences refresh failed', getSafeErrorDetails(err))
          }
        }

        assertCurrentAccountEpoch(accountEpoch)
        setLastSynced(new Date())
      })
    }

    function wireStatusHandler(): (() => void) | null {
      const etebase = useEtebaseStore.getState()
      return etebase.onStatusChange((status: string) => {
        if (!isCurrentAccountEpoch(accountEpoch)) return
        setSyncStatus(status as any)
        if (status === 'synced') {
          setLastSynced(new Date())
          setError(null)
        } else if (status === 'error') {
          setError('Sync error occurred')
        }
      })
    }

    /**
     * Initial collection discovery can fail before the SyncEngine starts; a
     * later successful Retry starts it. Wire the missing handlers once then.
     */
    function watchForRecoveredSyncEngine() {
      unwatchEngine = useEtebaseStore.subscribe((state) => {
        if (!state.syncEngine) return
        unwatchEngine?.()
        unwatchEngine = null
        if (wiring.disposed || !isCurrentAccountEpoch(accountEpoch)) return
        if (!unsubChange) unsubChange = wireChangeHandler()
        if (!unsubStatus) unsubStatus = wireStatusHandler()
      })
    }

    init()

    return wiring.dispose
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  return <>{children}</>
}
