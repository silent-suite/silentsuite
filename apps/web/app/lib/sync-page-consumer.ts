import type { SyncPageConsumer } from '@silentsuite/core'
import type * as Core from '@silentsuite/core'
import { assertCurrentAccountEpoch } from './account-epoch'
import { useEtebaseStore } from '../stores/use-etebase-store'
import { useContactStore } from '../stores/use-contact-store'
import { useNoteStore } from '../stores/use-note-store'
import { useTaskStore } from '../stores/use-task-store'
import { useCalendarStore } from '../stores/use-calendar-store'
import { requestBirthdayReconcile } from './birthday-calendar/trigger'
import { useDomainSnapshotStore } from '../stores/use-domain-snapshot-store'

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

export function createWebPageConsumer(core: typeof Core, account: unknown, epoch: number): SyncPageConsumer {
  return {
    begin(type, collectionUid) {
      const domain = domains.get(type)
      if (!domain) return
      const initial = useEtebaseStore.getState()
      const before = new Map<string, { item: any; revision: string | null }>()
      for (const [uid, owner] of initial.itemCollectionMap) {
        if (owner !== collectionUid) continue
        const item = initial.itemCache.get(uid)
        before.set(uid, { item, revision: core.savedRevisionOf(item) })
      }
      return async (items, snapshot, current) => {
        function guard() {
          assertCurrentAccountEpoch(epoch)
          const state = useEtebaseStore.getState()
          if (!current() || state.account !== account || !state.collections[domain].some(c => c.uid === collectionUid)) {
            throw new Error('Collection changed during sync')
          }
        }
        guard()
        const removed = new Set(snapshot ? before.keys() : [])
        const changed = new Map<string, (typeof items)[number]>()
        const projection = domainProjection(core, domain, collectionUid, epoch)
        for (const item of items) {
          const uid = item.uid
          changed.delete(uid)
          projection.forget(uid)
          removed.add(uid)
          if (item.isDeleted) continue
          try {
            if (domain === 'notes' && !core.isMarkdownNoteItem(item.getMeta())) continue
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
        const live = useEtebaseStore.getState()
        const touched = new Set([...removed, ...changed.keys()])
        if (snapshot) {
          for (const [uid, owner] of live.itemCollectionMap) if (owner === collectionUid) touched.add(uid)
        }
        for (const uid of touched) {
          const item = live.itemCache.get(uid)
          const old = before.get(uid)
          if (item !== old?.item || core.savedRevisionOf(item) !== (old?.revision ?? null)) {
            throw new Error('Local item changed during sync')
          }
        }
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
        projection.publish(removed)
        if (domain !== 'notes' && live.domainLoadState[domain] === 'loaded') useDomainSnapshotStore.getState().markApplied(domain, epoch)
      }
    },
  }
}
