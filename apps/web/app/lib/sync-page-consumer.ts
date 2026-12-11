import type { SyncPageConsumer } from '@silentsuite/core'
import type * as Core from '@silentsuite/core'
import { getAll as getQueuedMutations } from './offline-queue'
import { captureOfflineQueueAccountGuard } from './offline-queue-account'
import { assertCurrentAccountEpoch, isCurrentAccountEpoch } from './account-epoch'
import { androidDomainVisible, captureAndroidNotesAccess } from './android-presentation'
import { notebookDeletedOnServer, notebookReadLive, notebookReadStart, useEtebaseStore } from '../stores/use-etebase-store'
import { useContactStore } from '../stores/use-contact-store'
import { useNoteStore } from '../stores/use-note-store'
import { useSyncStore } from '../stores/use-sync-store'
import { isPendingTaskCreate, useTaskStore } from '../stores/use-task-store'
import { isPendingCalendarCreate, useCalendarStore } from '../stores/use-calendar-store'
import { requestBirthdayReconcile } from './birthday-calendar/trigger'
import { recordWebSyncStep } from './sync-activity'
import { useDomainSnapshotStore } from '../stores/use-domain-snapshot-store'
import { endSessionOnSyncRefusal } from './sync-session-refusal'

/** Replace the touched rows in their original positions; append new remote rows. */
function patchRows<T extends { id: string }>(shown: T[], changed: ReadonlyMap<string, T>, removed: Set<string>): T[] {
  const pending = new Map(changed)
  const result: T[] = []
  for (const old of shown) {
    const row = pending.get(old.id)
    if (row) {
      result.push(row)
      pending.delete(old.id)
    } else if (!removed.has(old.id)) result.push(old)
  }
  return result.concat(Array.from(pending.values()))
}

const domains = new Map<string, 'contacts' | 'calendar' | 'tasks' | 'notes'>([
  ['etebase.vevent', 'calendar'], ['etebase.vcard', 'contacts'], ['etebase.vtodo', 'tasks'], ['etebase.md.note', 'notes'],
])
type Domain = NonNullable<ReturnType<typeof domains.get>>
type Item = Parameters<NonNullable<ReturnType<SyncPageConsumer['begin']>>>[0][number]

function projection<T extends { id: string }>(
  parse: (item: Item, text: string) => T,
  publish: (changed: Map<string, T>, removed: Set<string>) => void,
) {
  const rows = new Map<string, T>()
  return {
    parse(item: Item, text: string) { rows.set(item.uid, parse(item, text)) },
    forget(uid: string) { rows.delete(uid) },
    publish(removed: Set<string>) { publish(rows, removed) },
  }
}

function visibleRows(domain: Domain): readonly { id: string }[] {
  switch (domain) {
    case 'contacts': return useContactStore.getState().contacts
    case 'calendar': return useCalendarStore.getState().events
    case 'tasks': return useTaskStore.getState().tasks
    case 'notes': return useNoteStore.getState().notes
  }
}

function shownCollectionIds(domain: Domain, uid: string): string[] {
  switch (domain) {
    case 'contacts': return useContactStore.getState().contacts.filter(row => row.listId === uid).map(row => row.id)
    case 'notes': return useNoteStore.getState().notes.filter(row => row.notebookId === uid).map(row => row.id)
    case 'tasks': return useTaskStore.getState().tasks.filter(row => row.listId === uid && !isPendingTaskCreate(row.id)).map(row => row.id)
    case 'calendar': return useCalendarStore.getState().events.filter(row => row.calendarId === uid && !isPendingCalendarCreate(row.id)).map(row => row.id)
  }
}

function domainProjection(core: typeof Core, domain: Domain, collectionUid: string, epoch: number) {
  if (domain === 'notes') {
    return projection((item, text) => ({
      ...core.noteFromEtebaseItem(item.uid, text, item.getMeta(), collectionUid), revision: core.savedRevisionOf(item),
    }), (changed, removed) => {
      useNoteStore.getState().syncFromRemote(Array.from(changed.values()), new Set([...removed, ...changed.keys()]))
    })
  }
  if (domain === 'tasks') {
    return projection((item, text) => ({
      ...core.deserializeTask(text), id: item.uid, listId: collectionUid,
    }), (changed, removed) => {
      const store = useTaskStore.getState()
      store.syncFromRemote(patchRows(store.tasks, changed, removed))
    })
  }
  if (domain === 'calendar') {
    return projection((item, text) => ({
      ...core.deserializeCalendarEvent(text), id: item.uid, calendarId: collectionUid,
      revision: core.savedRevisionOf(item) ?? undefined,
    }), (changed, removed) => {
      const store = useCalendarStore.getState()
      store.syncFromRemote(patchRows(store.events, changed, removed))
    })
  }
  return projection((item, text) => ({
    ...core.deserializeContact(text), id: item.uid, listId: collectionUid, revision: core.savedRevisionOf(item),
  }), (changed, removed) => {
    const store = useContactStore.getState()
    store.syncFromRemote(patchRows(store.contacts, changed, removed))
    requestBirthdayReconcile(epoch)
  })
}

export function createWebPageConsumer(core: typeof Core, account: unknown, epoch: number, active = () => true): SyncPageConsumer {
  type Witness = { item: Item; revision: string | null }
  // An unchanged poll can reuse this index. Local writes publish a fresh SDK map.
  const indexes = new WeakMap<Map<string, any>, Map<string, Map<string, Witness>>>()
  function capture(collectionUid: string) {
    const initial = useEtebaseStore.getState()
    let index = indexes.get(initial.itemCache)
    if (!index) {
      index = new Map()
      for (const [uid, owner] of initial.itemCollectionMap) {
        const collection = index.get(owner) ?? new Map<string, Witness>()
        const item = initial.itemCache.get(uid)
        collection.set(uid, { item, revision: core.savedRevisionOf(item) })
        index.set(owner, collection)
      }
      indexes.set(initial.itemCache, index)
    }
    return index.get(collectionUid) ?? new Map<string, Witness>()
  }
  // Where the poll's read of each notes notebook began, for `collectionLive`.
  const notebookReadStarts = new Map<string, number>()
  function publishDomainStatus(domain: Domain, status: 'loaded' | 'failed') {
    useEtebaseStore.setState(s => ({ domainLoadState: { ...s.domainLoadState, [domain]: status } }))
    const statuses = useEtebaseStore.getState().domainLoadState
    const failed = Array.from(domains.values()).filter(d => statuses[d] === 'failed').length
    useSyncStore.getState().setPartialLoad(failed > 0, failed)
  }

  return {
    active,
    owns: type => domains.has(type),
    observeStage(type, stage, succeeded, startedAt, error) {
      const domain = domains.get(type)
      if (domain && useEtebaseStore.getState().account === account) {
        recordWebSyncStep(epoch, stage, succeeded ? 'recovered' : 'failed', startedAt, domain, succeeded ? undefined : error)
        // A refused session token (401) ends the session, keeping local changes (#1267).
        if (!succeeded) void endSessionOnSyncRefusal(error)
      }
    },
    needsDomainSnapshot: type => {
      const domain = domains.get(type)
      return !!domain && useEtebaseStore.getState().domainLoadState[domain] !== 'loaded'
    },
    domainSnapshotApplied: type => {
      const domain = domains.get(type)
      if (!domain || (domain === 'notes' && !androidDomainVisible(domain))) return
      assertCurrentAccountEpoch(epoch)
      publishDomainStatus(domain, 'loaded')
      if (domain !== 'notes') useDomainSnapshotStore.getState().markApplied(domain, epoch)
    },
    collectionReadFailed(type, collectionUid) {
      const domain = domains.get(type)
      if (!domain || !active() || !isCurrentAccountEpoch(epoch) || (domain === 'notes' && !androidDomainVisible(domain))) return
      const state = useEtebaseStore.getState()
      if (state.account !== account || !state.collections[domain].some(c => c.uid === collectionUid)) return
      if (state.domainLoadState[domain] !== 'failed') publishDomainStatus(domain, 'failed')
    },
    collectionDeleted(type, collectionUid) {
      // Notes only: the server accepts note writes into a deleted notebook, which then left the
      // list with it at the next Sync now or reload, so the notebook is removed from view now.
      // A notebook the poll could not find (no longer shared) is reconciled the same way: the
      // listing that follows removes it only if it does not show it.
      if (domains.get(type) !== 'notes' || !active() || !isCurrentAccountEpoch(epoch) || !androidDomainVisible('notes')) return
      const state = useEtebaseStore.getState()
      if (state.account !== account || !state.collections.notes.some(c => c.uid === collectionUid)) return
      notebookDeletedOnServer(collectionUid, epoch)
    },
    collectionLive(type, collectionUid) {
      // A one-off 404 marked the notebook, and the listing that followed could not run.
      if (domains.get(type) !== 'notes' || !active() || !isCurrentAccountEpoch(epoch)) return
      const readStart = notebookReadStarts.get(collectionUid)
      if (readStart !== undefined) notebookReadLive(collectionUid, readStart, epoch)
    },
    begin(type, collectionUid) {
      const domain = domains.get(type)
      if (!domain) return
      // Before the poll reads the notebook: its live read drops only marks made before this.
      if (domain === 'notes') notebookReadStarts.set(collectionUid, notebookReadStart())
      const notesAccess = captureAndroidNotesAccess(domain)
      if (!notesAccess()) throw new core.SyncPageDeferred('Notes ownership changed')
      const before = capture(collectionUid)
      const shownBefore = visibleRows(domain)
      return async (items, snapshot, current) => {
        const guard = () => {
          assertCurrentAccountEpoch(epoch)
          const state = useEtebaseStore.getState()
          if (!notesAccess() || !active() || !current() || state.account !== account || !state.collections[domain].some(c => c.uid === collectionUid)) {
            throw new core.SyncPageDeferred('Collection changed during sync')
          }
        }
        guard()
        const removed = new Set(snapshot ? before.keys() : [])
        if (snapshot) for (const uid of shownCollectionIds(domain, collectionUid)) removed.add(uid)
        const changed = new Map<string, (typeof items)[number]>()
        const projection = domainProjection(core, domain, collectionUid, epoch)
        for (const item of items) {
          const uid = item.uid
          changed.delete(uid)
          projection.forget(uid)
          removed.add(uid)
          if (item.isDeleted) continue
          if (domain === 'notes') {
            let meta: ReturnType<typeof item.getMeta>
            try {
              meta = item.getMeta()
            } catch {
              // A note whose metadata does not decode is left out, in a delta page as in a full
              // listing: it is decrypted from the page itself, so reading it again cannot help.
              // A body that cannot be read (it may need a download) still fails a delta page below.
              continue
            }
            if (!core.isMarkdownNoteItem(meta)) continue
          }
          try {
            const content = await item.getContent()
            guard()
            const text = typeof content === 'string' ? content : new TextDecoder().decode(content)
            projection.parse(item, text)
            changed.set(uid, item)
            removed.delete(uid)
          } catch {
            guard()
            if (!snapshot) throw new Error('Unreadable changed item')
          }
        }
        guard()
        // The queue owns optimistic calendar/task rows until replay completes.
        const queue = useSyncStore.getState()
        const owner = captureOfflineQueueAccountGuard(useEtebaseStore.getState())
        const protectedRows = new Set<string>()
        if (owner && (domain === 'tasks' || domain === 'calendar') &&
          (queue.pendingQueueCount || queue.failedQueueCount || queue.heldQueueCount)) {
          for (const entry of await getQueuedMutations(owner)) {
            if (entry.collectionType !== domain || entry.accountFingerprint !== owner.accountFingerprint) continue
            if (entry.itemUid) protectedRows.add(entry.itemUid)
            if (entry.tempId) protectedRows.add(entry.tempId)
          }
          guard()
        }
        const check = () => {
          guard()
          const live = useEtebaseStore.getState()
          const touched = new Set([...removed, ...changed.keys()])
          if (snapshot) {
            for (const [uid, owner] of live.itemCollectionMap) if (owner === collectionUid) touched.add(uid)
          }
          const shown = visibleRows(domain)
          if (shown !== shownBefore) {
            const previous = new Map(shownBefore.filter(row => touched.has(row.id)).map(row => [row.id, row]))
            const now = new Map(shown.filter(row => touched.has(row.id)).map(row => [row.id, row]))
            for (const uid of touched) {
              if (previous.get(uid) !== now.get(uid)) {
                indexes.delete(live.itemCache)
                throw new core.SyncPageDeferred('Local edit during sync')
              }
            }
          }
          for (const uid of touched) {
            const item = live.itemCache.get(uid)
            const old = before.get(uid)
            if (item !== old?.item || core.savedRevisionOf(item) !== (old?.revision ?? null)) {
              indexes.delete(live.itemCache)
              throw new core.SyncPageDeferred('Local item changed during sync')
            }
          }
        }
        const publish = () => {
          guard()
          const live = useEtebaseStore.getState()
          const itemCache = new Map(live.itemCache)
          const itemTypeMap = new Map(live.itemTypeMap)
          const itemCollectionMap = new Map(live.itemCollectionMap)
          for (const uid of removed) {
            itemCache.delete(uid)
            itemTypeMap.delete(uid)
            itemCollectionMap.delete(uid)
          }
          for (const [uid, item] of changed) {
            itemCache.set(uid, item)
            itemTypeMap.set(uid, domain)
            itemCollectionMap.set(uid, collectionUid)
          }
          useEtebaseStore.setState({ itemCache, itemTypeMap, itemCollectionMap })
          guard()
          for (const uid of protectedRows) {
            removed.delete(uid)
            projection.forget(uid)
          }
          projection.publish(removed)
          if (domain !== 'notes' && live.domainLoadState[domain] === 'loaded') useDomainSnapshotStore.getState().markApplied(domain, epoch)
        }
        return { check, publish }
      }
    },
  }
}
