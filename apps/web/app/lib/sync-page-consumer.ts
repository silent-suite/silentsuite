import type { SyncPageConsumer } from '@silentsuite/core'
import type * as Core from '@silentsuite/core'
import { assertCurrentAccountEpoch } from './account-epoch'
import { useEtebaseStore } from '../stores/use-etebase-store'
import { useContactStore, type StoredContact } from '../stores/use-contact-store'
import { requestBirthdayReconcile } from './birthday-calendar/trigger'
import { useDomainSnapshotStore } from '../stores/use-domain-snapshot-store'

/** Replace the touched rows in their original positions; append new remote rows. */
function patchRows<T extends { id: string }>(shown: T[], changed: Map<string, T>, removed: Set<string>): T[] {
  const result: T[] = []
  for (const old of shown) {
    const row = changed.get(old.id)
    if (row) {
      result.push(row)
      changed.delete(old.id)
    } else if (!removed.has(old.id)) result.push(old)
  }
  return result.concat(Array.from(changed.values()))
}

export function createWebPageConsumer(core: typeof Core, account: unknown, epoch: number): SyncPageConsumer {
  return {
    begin(type, collectionUid) {
      if (type !== 'etebase.vcard') return
      const domain = 'contacts'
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
        const contacts = new Map<string, StoredContact>()
        for (const item of items) {
          const uid = item.uid
          changed.delete(uid)
          contacts.delete(uid)
          removed.add(uid)
          if (item.isDeleted) continue
          try {
            const content = await item.getContent()
            guard()
            const text = typeof content === 'string' ? content : new TextDecoder().decode(content)
            const contact = core.deserializeContact(text)
            contacts.set(uid, { ...contact, id: uid, listId: collectionUid, revision: core.savedRevisionOf(item) })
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
        const store = useContactStore.getState()
        store.syncFromRemote(patchRows(store.contacts, contacts, removed))
        if (live.domainLoadState.contacts === 'loaded') useDomainSnapshotStore.getState().markApplied(domain, epoch)
        requestBirthdayReconcile(epoch)
      }
    },
  }
}
