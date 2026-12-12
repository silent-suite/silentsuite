'use client'

import { useCallback, useState, useEffect } from 'react'
import { useTranslations } from 'next-intl'
import { AlertTriangle, CloudOff, RefreshCw, Trash2 } from 'lucide-react'
import { useSyncStore } from '@/app/stores/use-sync-store'
import {
  casStub,
  clearFailed,
  dismissLegacy,
  getAll,
  getStaleEntries,
  isLegacyEntry,
  MAX_QUEUE_SIZE,
  onCountChange,
  retryFailed,
  type OfflineQueueAccountGuard,
  type QueueEntry,
} from '@/app/lib/offline-queue'
import { isNotebookKnownDeleted, useEtebaseStore } from '@/app/stores/use-etebase-store'
import { heldNoteRecordDiscarded, useNoteStore } from '@/app/stores/use-note-store'
import { useContactStore } from '@/app/stores/use-contact-store'
import { AccountBoundaryChangedError, assertCurrentAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { captureAndroidNotesAccess, useAndroidNotesVisible } from '@/app/lib/android-presentation'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { discardChangedKeptChanges, discardUnreadableKeptChanges, useKeptChangesStore } from '@/app/lib/kept-changes'

type HeldReason = NonNullable<QueueEntry['held']>

/** #744 §12: each text states only the present fact about the kept record. */
const HELD_TEXT: Record<HeldReason, string> = {
  // A send that kept failing may or may not have reached the server.
  'retry-exhausted': 'heldRetryExhausted',
  'target-missing': 'heldTargetMissing',
  unreadable: 'heldUnreadable',
  // Also refused note text kept on this device (#1113 D1), which was not an offline edit.
  'base-changed': 'heldBaseChanged',
}

/** The label of a row whose item no current store names; nothing is read from the kept record. */
const FALLBACK_LABEL: Partial<Record<QueueEntry['collectionType'], string>> = { notes: 'fallbackNote', contacts: 'fallbackContact' }

/** A held sealed record or a legacy entry, as last read from the queue. No body is ever read. */
interface QueueNotice {
  id: string
  rev: number | undefined
  itemUid?: string
  collectionType: QueueEntry['collectionType']
  collectionUid?: string
  held?: HeldReason
  legacy: boolean
}

export function PendingSyncBanner() {
  const t = useTranslations('SharedSync')
  const pendingCount = useSyncStore((s) => s.pendingQueueCount)
  const failedCount = useSyncStore((s) => s.failedQueueCount)
  const isOnline = useSyncStore((s) => s.isOnline)
  const replayOfflineQueue = useSyncStore((s) => s.replayOfflineQueue)
  const simulateSyncCycle = useSyncStore((s) => s.simulateSyncCycle)
  const account = useEtebaseStore((s) => s.account)
  const accountFingerprint = useEtebaseStore((s) => s.accountFingerprint)
  const notes = useNoteStore((s) => s.notes)
  const notebooks = useEtebaseStore((s) => s.collections.notes)
  const notesLoaded = useEtebaseStore((s) => s.domainLoadState.notes === 'loaded')
  const contacts = useContactStore((s) => s.contacts)
  const notesVisible = useAndroidNotesVisible()
  // This account's changes kept at a session end that did not open after sign-in (#1267).
  const keptUnreadable = useKeptChangesStore((s) => s.unreadable)
  const unreadableKept = keptUnreadable && keptUnreadable.accountFingerprint === accountFingerprint ? keptUnreadable : null
  // Those not sent because their item changed on the server since they were kept.
  const keptChanged = useKeptChangesStore((s) => s.changed)
  const changedKept = keptChanged && keptChanged.accountFingerprint === accountFingerprint ? keptChanged : null

  const [hasStaleEntries, setHasStaleEntries] = useState(false)
  const [allNotices, setNotices] = useState<QueueNotice[]>([])
  const notices = isAndroidBundle && !notesVisible ? allNotices.filter(notice => notice.collectionType !== 'notes') : allNotices
  const [noticeReads, setNoticeReads] = useState(0)
  const rereadNotices = useCallback(() => setNoticeReads((count) => count + 1), [])

  // Held and legacy records of this account, read again on every queue change.
  useEffect(() => {
    if (!account || !accountFingerprint) {
      setNotices([])
      return
    }
    let cancelled = false
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint }
    const read = () => {
      getAll(guard).then((entries) => {
        if (cancelled) return
        setNotices(entries
          .filter((entry) => (entry.sealed && entry.held) || isLegacyEntry(entry))
          .map((entry) => ({
            id: entry.id,
            rev: entry.rev,
            itemUid: entry.itemUid,
            collectionType: entry.collectionType,
            collectionUid: entry.collectionUid,
            held: entry.sealed ? entry.held : undefined,
            legacy: isLegacyEntry(entry),
          })))
      }).catch(() => {
        if (!cancelled) setNotices([])
      })
    }
    read()
    const unsubscribe = onCountChange(read)
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [account, accountFingerprint, noticeReads])

  // Check for stale entries periodically
  useEffect(() => {
    if (pendingCount === 0) {
      setHasStaleEntries(false)
      return
    }

    let cancelled = false
    const check = () => {
      if (!account || !accountFingerprint) return
      const guard = { accountEpoch: getAccountEpoch(), accountFingerprint }
      getStaleEntries(guard).then((stale) => {
        if (!cancelled) setHasStaleEntries(stale.length > 0)
      }).catch(() => {})
    }
    check()
    const interval = setInterval(check, 60_000) // re-check every minute
    return () => {
      cancelled = true
      clearInterval(interval)
    }
  }, [pendingCount, account, accountFingerprint])

  // A held or legacy record is listed even when nothing is pending or failed.
  if (pendingCount === 0 && failedCount === 0 && notices.length === 0 && !unreadableKept && !changedKept) return null

  const isQueueNearLimit = pendingCount >= MAX_QUEUE_SIZE
  // Row actions are bound to the account as rendered; a later account makes them no-ops.
  const renderGuard: OfflineQueueAccountGuard | null = account && accountFingerprint
    ? { accountEpoch: getAccountEpoch(), accountFingerprint }
    : null

  // Titles come from the current stores at render; nothing about the record body is shown.
  const titleOf = (notice: QueueNotice): string | undefined => {
    let title: string | undefined
    if (notice.collectionType === 'notes') title = notes.find((note) => note.id === notice.itemUid)?.title
    if (notice.collectionType === 'contacts') title = contacts.find((contact) => contact.id === notice.itemUid)?.displayName
    const fallback = FALLBACK_LABEL[notice.collectionType]
    return title || (fallback && t(fallback))
  }

  /** Asserts the captured account, runs one queue action, then always reads the list again. */
  const runNoticeAction = async (guard: OfflineQueueAccountGuard, action: () => Promise<void>) => {
    try {
      assertCurrentAccountEpoch(guard.accountEpoch)
      await action()
    } catch (err) {
      if (!(err instanceof AccountBoundaryChangedError)) throw err
    } finally {
      rereadNotices()
    }
  }

  // Retry never forces a write: it only makes the record eligible, and replay proves it again.
  const handleRetryHeld = (guard: OfflineQueueAccountGuard, notice: QueueNotice) => runNoticeAction(guard, async () => {
    const notesAccess = captureAndroidNotesAccess(notice.collectionType, guard.accountFingerprint)
    if (!notesAccess()) return
    if (!await casStub(notice.id, notice.rev, { held: undefined, retryCount: 0 }, { ...guard, notesAccess })) return
    await replayOfflineQueue()
    simulateSyncCycle()
  })

  const handleDiscardHeld = (guard: OfflineQueueAccountGuard, notice: QueueNotice) => runNoticeAction(guard, async () => {
    const notesAccess = captureAndroidNotesAccess(notice.collectionType, guard.accountFingerprint)
    if (!notesAccess()) return
    const discarded = await casStub(notice.id, notice.rev, 'delete', { ...guard, notesAccess })
    // Refused note text still open here is then only in this page (#1113 D1).
    if (discarded && notice.collectionType === 'notes' && notice.itemUid) heldNoteRecordDiscarded(notice.itemUid, notice.id)
  })

  const handleDismissLegacy = (guard: OfflineQueueAccountGuard, notice: QueueNotice) => runNoticeAction(guard, async () => {
    const notesAccess = captureAndroidNotesAccess(notice.collectionType, guard.accountFingerprint)
    if (notesAccess()) await dismissLegacy(notice.id, { ...guard, notesAccess })
  })

  const handleRetryFailed = async () => {
    if (!account || !accountFingerprint) return
    try {
      await retryFailed({ accountEpoch: getAccountEpoch(), accountFingerprint })
      if (isOnline) {
        await replayOfflineQueue()
      }
    } catch (err) {
      if (err instanceof AccountBoundaryChangedError) return
      throw err
    }
  }

  // Only the kept changes listed go; they never opened, so nothing was read from them.
  const handleDiscardKept = (fingerprint: string) => discardUnreadableKeptChanges(fingerprint)

  const handleDiscardFailed = async () => {
    if (!account || !accountFingerprint) return
    try {
      await clearFailed({ accountEpoch: getAccountEpoch(), accountFingerprint })
    } catch (err) {
      if (err instanceof AccountBoundaryChangedError) return
      throw err
    }
  }

  const heldText = (notice: QueueNotice): string => {
    const notebookGone = notice.collectionType === 'notes' && notice.collectionUid !== undefined
      && (isNotebookKnownDeleted(notice.collectionUid) || (notesLoaded && !notebooks.some((notebook) => notebook.uid === notice.collectionUid)))
    return notice.held === 'retry-exhausted' && notebookGone ? HELD_TEXT['target-missing'] : HELD_TEXT[notice.held!]
  }

  return (
    <div className="mx-3 mt-2 space-y-2 md:mx-4">
      {/* Main pending/failed banner */}
      {(pendingCount > 0 || failedCount > 0) && (
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-800 dark:text-amber-200">
        <CloudOff className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />

        <span className="flex-1">
          {pendingCount > 0 && (
            <span>
              {t('pendingChanges', { count: pendingCount })}
            </span>
          )}
          {pendingCount > 0 && failedCount > 0 && <span className="mx-1">&middot;</span>}
          {failedCount > 0 && (
            <span className="text-red-700 dark:text-red-400">
              {t('failedChanges', { count: failedCount })}
            </span>
          )}
        </span>

        {failedCount > 0 && (
          <div className="flex items-center gap-1">
            <button
              onClick={handleRetryFailed}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-amber-800 transition-colors hover:bg-amber-500/20 dark:text-amber-300"
            >
              <RefreshCw className="h-3 w-3" />
              {t('retry')}
            </button>
            <button
              onClick={handleDiscardFailed}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-red-800 transition-colors hover:bg-red-500/20 dark:text-red-400"
            >
              <Trash2 className="h-3 w-3" />
              {t('discard')}
            </button>
          </div>
        )}
      </div>
      )}

      {/* Held and legacy records (#744 §12): each action is bound to its record and the rendered account. */}
      {/* Note text kept because its notebook was deleted elsewhere or left this account (a refused save is
          kept as 'retry-exhausted') says that, the present fact, rather than that the server did not confirm it. */}
      {renderGuard && notices.map((notice) => {
        const title = titleOf(notice)
        return (
          <div
            key={notice.id}
            className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-800 dark:text-amber-200"
          >
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <span className="flex-1">
              {/* translate="no": a browser's page translation would send the note title to its service. */}
              {title && <span className="font-medium" translate="no">{title}</span>}
              {title && <span className="mx-1">&middot;</span>}
              <span>{notice.legacy ? t('legacyPaused') : t(heldText(notice))}</span>
            </span>
            <div className="flex items-center gap-1">
              {notice.legacy ? (
                <button
                  onClick={() => void handleDismissLegacy(renderGuard, notice)}
                  className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-amber-800 transition-colors hover:bg-amber-500/20 dark:text-amber-300"
                >
                  {t('dismiss')}
                </button>
              ) : (
                <>
                  <button
                    onClick={() => void handleRetryHeld(renderGuard, notice)}
                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-amber-800 transition-colors hover:bg-amber-500/20 dark:text-amber-300"
                  >
                    <RefreshCw className="h-3 w-3" />
                    {t('retry')}
                  </button>
                  <button
                    onClick={() => void handleDiscardHeld(renderGuard, notice)}
                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-red-800 transition-colors hover:bg-red-500/20 dark:text-red-400"
                  >
                    <Trash2 className="h-3 w-3" />
                    {t('discard')}
                  </button>
                </>
              )}
            </div>
          </div>
        )
      })}

      {unreadableKept && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-800 dark:text-amber-200">
          <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <span className="flex-1">{t('keptUnreadable', { count: unreadableKept.summary.count })}</span>
          <button
            onClick={() => void handleDiscardKept(unreadableKept.accountFingerprint)}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-red-800 transition-colors hover:bg-red-500/20 dark:text-red-400"
          >
            <Trash2 className="h-3 w-3" />
            {t('discard')}
          </button>
        </div>
      )}

      {changedKept && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-800 dark:text-amber-200">
          <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <span className="flex-1">{t('keptChanged', { count: changedKept.summary.count })}</span>
          <button
            onClick={() => void discardChangedKeptChanges(changedKept.accountFingerprint)}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-red-800 transition-colors hover:bg-red-500/20 dark:text-red-400"
          >
            <Trash2 className="h-3 w-3" />
            {t('discard')}
          </button>
        </div>
      )}

      {/* Stale queue warning */}
      {hasStaleEntries && (
        <div className="flex items-center gap-2 rounded-lg border border-orange-500/30 bg-orange-500/10 px-3 py-2 text-sm text-orange-800 dark:text-orange-200">
          <AlertTriangle className="h-4 w-4 shrink-0 text-orange-600 dark:text-orange-400" />
          <span>{t('staleQueue')}</span>
        </div>
      )}

      {/* Queue size limit warning */}
      {isQueueNearLimit && (
        <div className="flex items-center gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-800 dark:text-red-200">
          <AlertTriangle className="h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
          <span>{t('queueFull', { count: MAX_QUEUE_SIZE })}</span>
        </div>
      )}
    </div>
  )
}
