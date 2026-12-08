// @vitest-environment node
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { _resetForTests as resetOfflineQueue } from '@/app/lib/offline-queue'
import { _resetForTests as resetDataCache } from '@/app/lib/data-cache'

const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn() }))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn() }) },
}))

import { getAccountEpoch } from '@/app/lib/account-epoch'
import { useEtebaseStore } from '../use-etebase-store'
import { useNoteStore } from '../use-note-store'
import { useSyncStore } from '../use-sync-store'
import { EtebaseRequest, ReferenceServer, deleteDatabase, installNoteAccount, makeSavedNote } from './web744-sdk-fixture'

// A note whose metadata cannot be decoded here, made below by encrypting it under another
// notebook's key, is skipped on its own. It used to fail every web note: the metadata was
// read outside the per-item checks.

vi.setConfig({ testTimeout: 20_000 })

describe('a note whose metadata cannot be decoded', () => {
  const originalRequest = EtebaseRequest.default
  let server: ReferenceServer

  beforeEach(async () => {
    await resetOfflineQueue()
    await resetDataCache()
    await deleteDatabase('silentsuite-offline-queue')
    await deleteDatabase('silentsuite-data-cache')
    server = new ReferenceServer()
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
  })

  afterEach(() => {
    EtebaseRequest.default = originalRequest
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useNoteStore.setState({ notes: [] })
  })

  const account = () => useEtebaseStore.getState().account

  /** Another empty notebook on the server, so the one under test is not the last. */
  async function addNotebook() {
    const notebook = await account().getCollectionManager().create('etebase.md.note', { name: 'Other', mtime: 1 }, '')
    notebook.encryptedCollection.__markSaved()
    server.seed(notebook, [])
    return notebook
  }

  /** A notebook on the server with two readable notes and, between them, one this account cannot decode. */
  async function notebookWithUnreadableNote() {
    const { account, collection, item } = await makeSavedNote('Readable one', 'First body')
    const manager = account.getCollectionManager()
    const second = await manager.getItemManager(collection).create({ name: 'Readable two', mtime: 2 }, 'Second body')
    second.encryptedItem.__markSaved()
    // Encrypted under another notebook's key: its metadata does not decode in this notebook.
    const elsewhere = await manager.create('etebase.md.note', { name: 'Elsewhere', mtime: 1 }, '')
    const unreadable = await manager.getItemManager(elsewhere).create({ name: 'Unreadable', mtime: 3 }, 'Unreadable body')
    unreadable.encryptedItem.__markSaved()
    server.seed(collection, [item, unreadable, second])
    installNoteAccount(account, collection, item)
    // Precondition: this account really cannot decode it.
    const listed = (await manager.getItemManager(collection).list()).data
    const bad = listed.find((candidate: any) => candidate.uid === unreadable.uid)
    expect(() => bad.getMeta()).toThrow()
    return { account, collection, item, second, unreadable }
  }

  it('refresh skips it, counts it, and keeps the other notes', async () => {
    const { item, second, unreadable } = await notebookWithUnreadableNote()
    const report = { unreadable: 0 }

    const results = await useEtebaseStore.getState().refreshCollection('notes', undefined, report)

    expect(results.map((result) => result.uid).sort()).toEqual([item.uid, second.uid].sort())
    expect(report.unreadable).toBe(1)
    const state = useEtebaseStore.getState()
    expect(state.domainLoadState.notes).toBe('loaded')
    expect(state.itemCache.has(unreadable.uid)).toBe(false)
  })

  it('the poll leaves it out when another device adds it, and Notes stays loaded', async () => {
    const { account, collection, item } = await makeSavedNote('Readable one', 'First body')
    const manager = account.getCollectionManager()
    server.seed(collection, [item])
    installNoteAccount(account, collection, item)
    useSyncStore.getState().setPartialLoad(false, 0)
    const core = await import('@silentsuite/core')
    const { createWebPageConsumer } = await import('@/app/lib/sync-page-consumer')
    const engine = new core.SyncEngine({ serverUrl: 'https://etebase.invalid/', pollIntervalMs: 3_600_000 }, undefined, createWebPageConsumer(core, account, getAccountEpoch()))
    engine.trackCollection(core.COLLECTION_TYPE_NOTES, collection.uid)
    await engine.start(account)
    // Precondition: the first poll listed the notebook in full and shows the readable note.
    expect(useNoteStore.getState().notes.map((shown) => shown.id)).toEqual([item.uid])

    // Another device adds a note encrypted under another notebook's key.
    const elsewhere = await manager.create('etebase.md.note', { name: 'Elsewhere', mtime: 1 }, '')
    const unreadable = await manager.getItemManager(elsewhere).create({ name: 'Unreadable', mtime: 3 }, 'Unreadable body')
    unreadable.encryptedItem.__markSaved()
    server.seed(collection, [item, unreadable])
    const results: boolean[] = []
    await engine.syncNow((complete: boolean) => results.push(complete))
    engine.stop()

    // A delta page, not a full listing, carried it.
    expect(results).toEqual([true])
    expect(useEtebaseStore.getState().domainLoadState.notes).toBe('loaded')
    expect(useSyncStore.getState().partialLoad).toBe(false)
    expect(useNoteStore.getState().notes.map((shown) => shown.id)).toEqual([item.uid])
    expect(useEtebaseStore.getState().itemCache.has(unreadable.uid)).toBe(false)
  })

  it('refuses to delete a notebook holding it, and names that note as the reason', async () => {
    const { collection, item, second } = await notebookWithUnreadableNote()
    // Both readable notes are shown at their revisions, so only the unreadable one is not.
    const at = new Date(1000)
    useNoteStore.setState({
      notes: [item, second].map((shown: any) => ({
        id: shown.uid, uid: shown.uid, title: shown.getMeta().name, content: '', notebookId: collection.uid, created_at: at, updated_at: at, revision: shown.etag,
      })),
    } as any)
    // Precondition: both readable notes are shown at the revision the server lists, so a refusal
    // can only come from the note this browser cannot read.
    const core = await import('@silentsuite/core')
    const listed = (await account().getCollectionManager().getItemManager(collection).list()).data
    for (const shown of [item, second]) {
      expect(core.savedRevisionOf(listed.find((candidate: any) => candidate.uid === shown.uid))).toBe(shown.etag)
    }
    const other = await addNotebook()
    const { collections, domainLoadState } = useEtebaseStore.getState()
    useEtebaseStore.setState({ collections: { ...collections, notes: [collection, other] }, domainLoadState: { ...domainLoadState, notes: 'loaded' } } as any)
    const refusals: unknown[] = []

    const deleted = await useEtebaseStore.getState().deleteCollection('notes', collection.uid, { onRefused: (reason: unknown) => refusals.push(reason) })

    expect(deleted).toBe(false)
    expect(refusals).toEqual(['unreadable'])
    expect(server.transactions).toHaveLength(0)
    expect((await account().getCollectionManager().fetch(collection.uid)).isDeleted).toBe(false)
  })
})
