// @vitest-environment node
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { _resetForTests as resetOfflineQueue, getAll as queuedEntries } from '@/app/lib/offline-queue'
import { _resetForTests as resetDataCache } from '@/app/lib/data-cache'

const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn() }))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn() }) },
}))

import { getAccountEpoch } from '@/app/lib/account-epoch'
import { NoteNotCreatedError } from '@/app/lib/note-not-created'
import {
  _resetDeletedNotebooksForTests,
  _settleDeletedNotebookReconcileForTests,
  isNotebookKnownDeleted,
  notebookDeletedOnServer,
  useEtebaseStore,
} from '../use-etebase-store'
import {
  beginClosingNoteSave,
  endClosingNoteSave,
  getHeldNoteDraft,
  getNoteCopyNotebook,
  holdNoteDraft,
  reopenHeldNoteText,
  resetNoteLifecycle,
  settleNoteTextForCount,
  useNoteStore,
} from '../use-note-store'
import { useNotebookStore } from '../use-notebook-store'
import { useAuthStore } from '../use-auth-store'
import { EtebaseRequest, ReferenceServer, deleteDatabase, installNoteAccount, makeSavedNote, respond, serverText } from './web744-sdk-fixture'

// A notebook deleted on another device stays on the server as a tombstone, and the server
// accepts item writes into it (the reference server checks a write's own etag and any
// dependency it names, nothing else). A note saved there was shown as Saved, then left the
// list with its notebook at the next Sync now or reload.

vi.setConfig({ testTimeout: 20_000 })

const BASE_TITLE = 'Base title'
const BASE_BODY = 'Base body'
const DRAFT_TITLE = 'Typed title'
const DRAFT_BODY = 'Typed after the notebook was deleted elsewhere'
const COPY_TITLE = `${DRAFT_TITLE} (conflicted copy)`

const isTransaction = (method: string, path: string) => method === 'post' && path.endsWith('item/transaction')

describe('a note whose notebook was deleted elsewhere', () => {
  const originalRequest = EtebaseRequest.default
  const onLineDescriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine')
  let server: ReferenceServer

  beforeEach(async () => {
    await resetOfflineQueue()
    await resetDataCache()
    await deleteDatabase('silentsuite-offline-queue')
    await deleteDatabase('silentsuite-data-cache')
    resetNoteLifecycle()
    await _resetDeletedNotebooksForTests()
    toastMock.showErrorToast.mockReset()
    server = new ReferenceServer()
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => true })
    useAuthStore.setState({ canWrite: () => true } as any)
  })

  afterEach(async () => {
    // Record writes and a list reconcile a test started end before the next test resets the stores under them.
    await _resetDeletedNotebooksForTests()
    await settleNoteTextForCount()
    EtebaseRequest.default = originalRequest
    if (onLineDescriptor) Object.defineProperty(globalThis.navigator, 'onLine', onLineDescriptor)
    else delete (globalThis.navigator as any).onLine
    resetNoteLifecycle()
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useNoteStore.setState({ notes: [] })
  })

  async function addNotebook(account: any, name: string) {
    const notebook = await account.getCollectionManager().create('etebase.md.note', { name, mtime: 1 }, '')
    notebook.encryptedCollection.__markSaved()
    server.seed(notebook, [])
    return notebook
  }

  function listNotebooks(notebooks: { uid: string; name: string }[]) {
    useNotebookStore.setState({
      activeListId: 'all',
      lists: notebooks.map(({ uid, name }) => ({ id: uid, name, color: '#fff', visible: true, accessLevel: 2 })),
    } as any)
  }

  /** A saved note in its notebook, plus two empty notebooks, all shown and writable. */
  async function openNote() {
    const { account, collection, item } = await makeSavedNote(BASE_TITLE, BASE_BODY)
    server.seed(collection, [item])
    const other = await addNotebook(account, 'Other notebook')
    const third = await addNotebook(account, 'Third notebook')
    installNoteAccount(account, collection, item)
    const { collections } = useEtebaseStore.getState()
    useEtebaseStore.setState({ collections: { ...collections, notes: [collection, other, third] } } as any)
    listNotebooks([{ uid: collection.uid, name: 'Deleted notebook' }, { uid: other.uid, name: 'Other notebook' }, { uid: third.uid, name: 'Third notebook' }])
    const at = new Date(1000)
    useNoteStore.setState({
      notes: [{ id: item.uid, uid: item.uid, title: BASE_TITLE, content: BASE_BODY, notebookId: collection.uid, created_at: at, updated_at: at, revision: item.etag }],
    } as any)
    const base = { title: BASE_TITLE, content: BASE_BODY, revision: item.etag as string }
    return { account, collection, other, third, item, base }
  }

  /** Another device deletes the notebook: the server now holds its tombstone. */
  async function deleteElsewhere(account: any, notebook: any) {
    const gone = await account.getCollectionManager().fetch(notebook.uid)
    gone.delete()
    server.replaceCollection(gone)
  }

  /** Another device renames the notebook: a new revision of its main item. */
  async function renameElsewhere(account: any, notebook: any, name: string) {
    const renamed = await account.getCollectionManager().fetch(notebook.uid)
    renamed.setMeta({ name, mtime: Date.now() })
    server.replaceCollection(renamed)
  }

  /** Another device saves other text into the note. */
  async function changeNoteElsewhere(account: any, notebook: any, uid: string) {
    const manager = account.getCollectionManager().getItemManager(notebook)
    const peer = await manager.fetch(uid)
    await peer.setContent('Changed on another device')
    await manager.batch([peer])
  }

  async function liveTitles(account: any, notebook: any): Promise<string[]> {
    const response = await account.getCollectionManager().getItemManager(notebook).list()
    return response.data.filter((candidate: any) => !candidate.isDeleted).map((candidate: any) => candidate.getMeta().name).sort()
  }

  /**
   * Every read of `notebook` is answered with `instead`, another notebook this account can open.
   * The store refuses a read whose uid is not the one asked.
   */
  function answerReadsWith(notebook: any, instead: any) {
    const read = new RegExp(`/api/v1/collection/${notebook.uid}/?$`)
    EtebaseRequest.default = (url: string, options: any) => {
      if (String(options?.method ?? 'get').toLowerCase() === 'get' && read.test(new URL(url).pathname)) {
        return server.handle(url.replace(notebook.uid, instead.uid), options)
      }
      return server.handle(url, options)
    }
  }

  /**
   * The first read of `notebook` finds it live, but another read (the poll's) finds it deleted
   * while that one is on its way. The reconcile that mark starts lists nothing here, so only the
   * first read could drop the mark. Returns whether the mark was made.
   */
  function markDuringFirstReadOf(notebook: any): () => boolean {
    useEtebaseStore.setState({ reconcileCollections: vi.fn(async () => {}), syncEngine: null } as any)
    const read = new RegExp(`/api/v1/collection/${notebook.uid}/?$`)
    let marked = false
    EtebaseRequest.default = async (url: string, options: any) => {
      if (!marked && String(options?.method ?? 'get').toLowerCase() === 'get' && read.test(new URL(url).pathname)) {
        marked = true
        notebookDeletedOnServer(notebook.uid, getAccountEpoch())
      }
      return server.handle(url, options)
    }
    return () => marked
  }

  /** Saves the typed text as the editor does, holding it when the save is refused. */
  async function typeAndSave(id: string, base: { title: string; content: string; revision: string }) {
    const reasons: unknown[] = []
    const draft = { title: DRAFT_TITLE, content: DRAFT_BODY }
    const saved = await useNoteStore.getState().updateNote(id, draft, {
      base,
      onRefused: (reason) => {
        reasons.push(reason)
        holdNoteDraft(id, { draft, base, failed: reason ?? 'unproved' })
      },
    })
    return { saved, reasons }
  }

  const notebookIds = () => useNotebookStore.getState().lists.map((list) => list.id)

  describe('saving', () => {
    it('refuses the save with its own reason, writes nothing, keeps the text, and takes the notebook off the list', async () => {
      const { account, collection, other, third, item, base } = await openNote()
      await deleteElsewhere(account, collection)

      const { saved, reasons } = await typeAndSave(item.uid, base)

      expect(saved).toBe(false)
      expect(reasons).toEqual(['notebook-deleted'])
      expect(server.transactions).toHaveLength(0)
      expect(await serverText(account, collection, item.uid)).toBe(BASE_BODY)
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      await vi.waitFor(() => expect(notebookIds()).toEqual([other.uid, third.uid]))
      // The note stays listed with its text held, read-only, as Sync now keeps it.
      expect(useNoteStore.getState().notes.map((note) => note.id)).toEqual([item.uid])
      expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(DRAFT_BODY)
    })

    it('refuses the save when the notebook is deleted while the write is on its way', async () => {
      const { account, collection, item, base } = await openNote()
      const write = server.holdNext(isTransaction)

      const saving = typeAndSave(item.uid, base)
      await write.arrived
      await deleteElsewhere(account, collection)
      write.release(false)

      expect(await saving).toEqual({ saved: false, reasons: ['notebook-deleted'] })
      expect(await serverText(account, collection, item.uid)).toBe(BASE_BODY)
    })

    it('still saves into a notebook that was renamed elsewhere', async () => {
      const { account, collection, item, base } = await openNote()
      await renameElsewhere(account, collection, 'Renamed elsewhere')

      expect((await typeAndSave(item.uid, base)).saved).toBe(true)
      expect(await serverText(account, collection, item.uid)).toBe(DRAFT_BODY)
    })

    it('still saves when the notebook is renamed while the write is on its way', async () => {
      const { account, collection, item, base } = await openNote()
      const write = server.holdNext(isTransaction)

      const saving = typeAndSave(item.uid, base)
      await write.arrived
      await renameElsewhere(account, collection, 'Renamed during the write')
      write.release(false)

      expect(await saving).toEqual({ saved: true, reasons: [] })
      expect(await serverText(account, collection, item.uid)).toBe(DRAFT_BODY)
    })

    it('saves after one more rebind when a second rename refuses the rebound write too', async () => {
      const { account, collection, item, base } = await openNote()
      const first = server.holdNext(isTransaction)
      const saving = typeAndSave(item.uid, base)
      await first.arrived
      await renameElsewhere(account, collection, 'First rename')
      const second = server.holdNext(isTransaction)
      first.release(false)
      await second.arrived
      await renameElsewhere(account, collection, 'Second rename')
      second.release(false)

      expect(await saving).toEqual({ saved: true, reasons: [] })
      expect(server.transactions).toHaveLength(3)
      expect(await serverText(account, collection, item.uid)).toBe(DRAFT_BODY)
    })

    it('says the note changed only when the notebook did not change under the refused rebound write', async () => {
      const { account, collection, item, base } = await openNote()
      const first = server.holdNext(isTransaction)
      const saving = typeAndSave(item.uid, base)
      await first.arrived
      await renameElsewhere(account, collection, 'Renamed during the write')
      const second = server.holdNext(isTransaction)
      first.release(false)
      await second.arrived
      await changeNoteElsewhere(account, collection, item.uid)
      second.release(false)

      expect(await saving).toEqual({ saved: false, reasons: ['changed'] })
      expect(await serverText(account, collection, item.uid)).toBe('Changed on another device')
    })

    it('refuses as deleted when the notebook is deleted while the rebound write is on its way', async () => {
      const { account, collection, item, base } = await openNote()
      const first = server.holdNext(isTransaction)
      const saving = typeAndSave(item.uid, base)
      await first.arrived
      await renameElsewhere(account, collection, 'Renamed during the write')
      const second = server.holdNext(isTransaction)
      first.release(false)
      await second.arrived
      await deleteElsewhere(account, collection)
      second.release(false)

      expect(await saving).toEqual({ saved: false, reasons: ['notebook-deleted'] })
      expect(await serverText(account, collection, item.uid)).toBe(BASE_BODY)
    })

    it('refuses as unproved after three writes when the notebook changes under each one', async () => {
      const { account, collection, item, base } = await openNote()
      const names = ['First rename', 'Second rename', 'Third rename']
      let write = server.holdNext(isTransaction)
      const saving = typeAndSave(item.uid, base)
      for (const [index, name] of names.entries()) {
        await write.arrived
        await renameElsewhere(account, collection, name)
        const refused = write
        if (index < names.length - 1) write = server.holdNext(isTransaction)
        refused.release(false)
      }

      expect(await saving).toEqual({ saved: false, reasons: [undefined] })
      expect(server.transactions).toHaveLength(3)
      expect(await serverText(account, collection, item.uid)).toBe(BASE_BODY)
    })

    it('refuses, and does not queue offline, a save whose rebound write was refused when the connection then drops', async () => {
      const { account, collection, item, base } = await openNote()
      // The base revision is not known (as for a note just moved), so the save writes only after
      // a fresh read of the note.
      const unknownBase = { ...base, revision: '' }
      let offline = false
      EtebaseRequest.default = (url: string, options: unknown) => (offline
        ? Promise.reject(new TypeError('Network request failed'))
        : server.handle(url, options))
      const write = server.holdNext(isTransaction)
      const saving = typeAndSave(item.uid, unknownBase)
      await write.arrived
      // A rename elsewhere makes the server refuse the write, and the connection drops before the
      // notebook is read again.
      await renameElsewhere(account, collection, 'Renamed elsewhere')
      offline = true
      Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => false })
      write.release(false)

      expect(await saving).toEqual({ saved: false, reasons: [undefined] })
      expect(server.transactions).toHaveLength(1)
      expect(await queuedEntries()).toEqual([])
    })

    it('saves into a notebook found unreadable once a fresh read finds it live again', async () => {
      const { collection, item, base } = await openNote()
      // Marked by a one-off 404; the list reconcile it starts changes nothing here.
      useEtebaseStore.setState({ reconcileCollections: vi.fn(async () => {}) } as any)
      notebookDeletedOnServer(collection.uid, getAccountEpoch())
      expect(isNotebookKnownDeleted(collection.uid)).toBe(true)

      expect(await typeAndSave(item.uid, base)).toEqual({ saved: true, reasons: [] })
      expect(isNotebookKnownDeleted(collection.uid)).toBe(false)
    })

    it('keeps a note listed while its closing save still runs, when the list drops its notebook', async () => {
      const { account, collection, item, base } = await openNote()
      await deleteElsewhere(account, collection)
      // The editor closed; its save waits on the notebook read, and holds no text yet.
      const read = server.holdNext((method, path) => method === 'get' && path.endsWith(`collection/${collection.uid}`))
      beginClosingNoteSave(item.uid)
      try {
        const saving = typeAndSave(item.uid, base)
        await read.arrived
        expect(getHeldNoteDraft(item.uid)).toBeUndefined()
        await useEtebaseStore.getState().reconcileCollections('notes')
        expect(useNoteStore.getState().notes.map((note) => note.id)).toContain(item.uid)
        // The closing save is then refused, and its text is held with the listed note.
        read.release(false)
        expect(await saving).toEqual({ saved: false, reasons: ['notebook-deleted'] })
      } finally {
        endClosingNoteSave(item.uid)
      }
      expect(useNoteStore.getState().notes.map((note) => note.id)).toContain(item.uid)
      expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(DRAFT_BODY)
    })

    it('refuses the save into a notebook this account can no longer read, and takes it off the list', async () => {
      const { collection, other, third, item, base } = await openNote()
      // No longer shared with this account: the server answers 404 for it and stops listing it.
      const lost = new ReferenceServer()
      lost.seed(other, [])
      lost.seed(third, [])
      EtebaseRequest.default = (url: string, options: unknown) => lost.handle(url, options)

      expect(await typeAndSave(item.uid, base)).toEqual({ saved: false, reasons: ['notebook-deleted'] })
      expect(lost.transactions).toHaveLength(0)
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      await vi.waitFor(() => expect(notebookIds()).toEqual([other.uid, third.uid]))
      expect(isNotebookKnownDeleted(collection.uid)).toBe(true)
    })

    it('refuses an obligated save whose notebook read fails, as a failed proof does, with no toast', async () => {
      const { collection, item, base } = await openNote()
      const collectionRead = new RegExp(`/api/v1/collection/${collection.uid}/?$`)
      let notebookReads = 0
      EtebaseRequest.default = (url: string, options: any) => {
        if (String(options?.method ?? 'get').toLowerCase() === 'get' && collectionRead.test(new URL(url).pathname)) {
          notebookReads++
          return Promise.resolve(respond(500, { detail: 'Server error' }))
        }
        return server.handle(url, options)
      }
      const reasons: unknown[] = []

      const saved = await useEtebaseStore.getState().updateItem('notes', item.uid, DRAFT_BODY, {
        sealIntent: 'note',
        base,
        obligated: true,
        meta: { name: DRAFT_TITLE, mtime: 2 },
        onRefused: (reason) => reasons.push(reason),
      } as any)

      expect(saved).toBe(false)
      expect(notebookReads).toBe(1)
      expect(reasons).toEqual([undefined])
      expect(server.transactions).toHaveLength(0)
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it('sends nothing when a fresh read of the notebook names another notebook', async () => {
      const { account, collection, other, item, base } = await openNote()
      answerReadsWith(collection, other)

      expect((await typeAndSave(item.uid, base)).saved).toBe(false)

      expect(server.transactions).toHaveLength(0)
      expect(await serverText(account, collection, item.uid)).toBe(BASE_BODY)
      expect(await liveTitles(account, other)).toEqual([])
    })

    it('keeps a mark made while its read of the notebook was on its way, as the poll does', async () => {
      const { collection, item, base } = await openNote()
      const marked = markDuringFirstReadOf(collection)

      const { saved } = await typeAndSave(item.uid, base)

      expect(marked()).toBe(true)
      expect(saved).toBe(true)
      // The save's read began before that mark, so its live answer does not drop it; a later
      // listing or read decides.
      expect(isNotebookKnownDeleted(collection.uid)).toBe(true)
    })

    it('does not take the notebook for deleted when a fresh read of it answers with another notebook that is deleted', async () => {
      const { account, collection, other, third, item, base } = await openNote()
      await deleteElsewhere(account, other)
      answerReadsWith(collection, other)

      const { saved, reasons } = await typeAndSave(item.uid, base)

      // The store refuses the read, whose uid is not the one asked, so the deleted notebook it
      // answered with marks nothing.
      expect(saved).toBe(false)
      expect(reasons).not.toContain('notebook-deleted')
      expect(isNotebookKnownDeleted(collection.uid)).toBe(false)
      await _settleDeletedNotebookReconcileForTests()
      expect(notebookIds()).toEqual([collection.uid, other.uid, third.uid])
      expect(server.transactions).toHaveLength(0)
      expect(await serverText(account, collection, item.uid)).toBe(BASE_BODY)
    })
  })

  describe('Save as a copy', () => {
    it('keeps a mark made while its read of the picked notebook was on its way', async () => {
      const { other, item, base } = await openNote()
      const held = { draft: { title: DRAFT_TITLE, content: DRAFT_BODY }, base, failed: 'changed' as const }
      holdNoteDraft(item.uid, held)
      const marked = markDuringFirstReadOf(other)

      const result = await useNoteStore.getState().saveNoteCopy(item.uid, held, other.uid)

      expect(marked()).toBe(true)
      expect(result.kind).toBe('copied')
      expect(isNotebookKnownDeleted(other.uid)).toBe(true)
    })

    it('never copies into the deleted notebook, and copies only into the notebook the user picks', async () => {
      const { account, collection, other, third, item, base } = await openNote()
      await deleteElsewhere(account, collection)
      const held = { draft: { title: DRAFT_TITLE, content: DRAFT_BODY }, base, failed: 'changed' as const }
      holdNoteDraft(item.uid, held)

      // The copy is the first thing to find the notebook deleted: nothing is sent, and it says why.
      expect(await useNoteStore.getState().saveNoteCopy(item.uid, held)).toEqual({ kind: 'failed', reason: 'notebook-deleted' })
      // Without a notebook picked, it never chooses one.
      expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)).toEqual({ kind: 'failed', reason: 'notebook-deleted' })
      expect(server.transactions).toHaveLength(0)
      expect(getHeldNoteDraft(item.uid)?.draft).toEqual(held.draft)

      const copied = await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!, third.uid)

      expect(copied.kind).toBe('copied')
      expect(await liveTitles(account, collection)).toEqual([BASE_TITLE])
      expect(await liveTitles(account, other)).toEqual([])
      expect(await liveTitles(account, third)).toEqual([COPY_TITLE])
      const copyId = copied.kind === 'copied' ? copied.id : ''
      expect(useNoteStore.getState().notes.find((note) => note.id === copyId)?.notebookId).toBe(third.uid)
    })

    it('copies into the picked notebook at the first try after a refused save', async () => {
      const { account, collection, other, item, base } = await openNote()
      await deleteElsewhere(account, collection)
      expect((await typeAndSave(item.uid, base)).saved).toBe(false)

      const copied = await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!, other.uid)

      expect(copied.kind).toBe('copied')
      expect(await liveTitles(account, collection)).toEqual([BASE_TITLE])
      expect(await liveTitles(account, other)).toEqual([COPY_TITLE])
    })

    it('sends the copy again, once, when a rename of its notebook refused it', async () => {
      const { account, collection, item, base } = await openNote()
      const held = { draft: { title: DRAFT_TITLE, content: DRAFT_BODY }, base, failed: 'changed' as const }
      holdNoteDraft(item.uid, held)
      const upload = server.holdNext(isTransaction)

      const copying = useNoteStore.getState().saveNoteCopy(item.uid, held)
      await upload.arrived
      await renameElsewhere(account, collection, 'Renamed during the copy')
      upload.release(false)

      expect((await copying).kind).toBe('copied')
      expect(server.transactions).toHaveLength(2)
      expect(await liveTitles(account, collection)).toEqual([BASE_TITLE, COPY_TITLE])
    })

    it('stops after a second send when the notebook changes under both, and keeps the copy for a retry', async () => {
      const { account, collection, item, base } = await openNote()
      const held = { draft: { title: DRAFT_TITLE, content: DRAFT_BODY }, base, failed: 'changed' as const }
      holdNoteDraft(item.uid, held)
      let upload = server.holdNext(isTransaction)
      const copying = useNoteStore.getState().saveNoteCopy(item.uid, held)
      await upload.arrived
      await renameElsewhere(account, collection, 'First rename')
      const first = upload
      upload = server.holdNext(isTransaction)
      first.release(false)
      await upload.arrived
      await renameElsewhere(account, collection, 'Second rename')
      upload.release(false)

      expect(await copying).toEqual({ kind: 'failed', reason: 'unconfirmed' })
      expect(server.transactions).toHaveLength(2)
      expect(await liveTitles(account, collection)).toEqual([BASE_TITLE])

      // The retry sends that same copy, which lands once.
      expect((await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)).kind).toBe('copied')
      expect(await liveTitles(account, collection)).toEqual([BASE_TITLE, COPY_TITLE])
    })

    it('refuses the copy when its notebook is deleted while the copy is on its way', async () => {
      const { account, collection, item, base } = await openNote()
      const held = { draft: { title: DRAFT_TITLE, content: DRAFT_BODY }, base, failed: 'changed' as const }
      holdNoteDraft(item.uid, held)
      const upload = server.holdNext(isTransaction)
      const copying = useNoteStore.getState().saveNoteCopy(item.uid, held)
      await upload.arrived
      await deleteElsewhere(account, collection)
      upload.release(false)

      expect(await copying).toEqual({ kind: 'failed', reason: 'notebook-deleted' })
      expect(server.transactions).toHaveLength(1)
      expect(await liveTitles(account, collection)).toEqual([BASE_TITLE])
      expect(isNotebookKnownDeleted(collection.uid)).toBe(true)
    })

    it('refuses the copy into a notebook this account can no longer read', async () => {
      const { collection, other, third, item, base } = await openNote()
      const held = { draft: { title: DRAFT_TITLE, content: DRAFT_BODY }, base, failed: 'changed' as const }
      holdNoteDraft(item.uid, held)
      const lost = new ReferenceServer()
      lost.seed(other, [])
      lost.seed(third, [])
      EtebaseRequest.default = (url: string, options: unknown) => lost.handle(url, options)

      expect(await useNoteStore.getState().saveNoteCopy(item.uid, held)).toEqual({ kind: 'failed', reason: 'notebook-deleted' })
      expect(lost.transactions).toHaveLength(0)
      expect(isNotebookKnownDeleted(collection.uid)).toBe(true)
      await vi.waitFor(() => expect(notebookIds()).toEqual([other.uid, third.uid]))
    })

    it('copies into a newly picked notebook when the earlier copy attempt never left the page', async () => {
      const { account, collection, other, third, item, base } = await openNote()
      await deleteElsewhere(account, collection)
      expect((await typeAndSave(item.uid, base)).saved).toBe(false)
      // The read before the copy fails, so nothing is sent to the notebook picked first.
      const otherRead = new RegExp(`/api/v1/collection/${other.uid}/?$`)
      let failedReads = 0
      EtebaseRequest.default = (url: string, options: any) => {
        if (failedReads === 0 && String(options?.method ?? 'get').toLowerCase() === 'get' && otherRead.test(new URL(url).pathname)) {
          failedReads++
          return Promise.resolve(respond(500, { detail: 'Server error' }))
        }
        return server.handle(url, options)
      }
      expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!, other.uid)).toEqual({ kind: 'failed', reason: 'unconfirmed' })
      expect(failedReads).toBe(1)
      expect(server.transactions).toHaveLength(0)

      const copied = await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!, third.uid)

      expect(copied.kind).toBe('copied')
      expect(await liveTitles(account, other)).toEqual([])
      expect(await liveTitles(account, third)).toEqual([COPY_TITLE])
    })

    it('copies into a newly picked notebook when the server refused the copy into the one picked first', async () => {
      const { account, collection, other, third, item, base } = await openNote()
      await deleteElsewhere(account, collection)
      expect((await typeAndSave(item.uid, base)).saved).toBe(false)
      // The owner of the notebook picked first made it read-only for this account meanwhile.
      const otherTransaction = `/api/v1/collection/${other.uid}/item/transaction`
      let refused = 0
      EtebaseRequest.default = (url: string, options: any) => {
        if (String(options?.method ?? 'get').toLowerCase() === 'post' && new URL(url).pathname.replace(/\/$/, '') === otherTransaction) {
          refused++
          return Promise.resolve(respond(403, { detail: 'Permission denied' }))
        }
        return server.handle(url, options)
      }
      expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!, other.uid)).toEqual({ kind: 'failed', reason: 'read-only' })
      expect(refused).toBe(1)

      const copied = await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!, third.uid)

      expect(copied.kind).toBe('copied')
      expect(await liveTitles(account, other)).toEqual([])
      expect(await liveTitles(account, third)).toEqual([COPY_TITLE])
    })

    it('copies into the notebook the user picked even when the note\'s own notebook is listed again meanwhile', async () => {
      const { account, collection, other, item, base } = await openNote()
      // A one-off 404 refuses the save; the list reconcile it starts lists the notebook again.
      const ownRead = new RegExp(`/api/v1/collection/${collection.uid}/?$`)
      let missing = 0
      EtebaseRequest.default = (url: string, options: any) => {
        if (missing === 0 && String(options?.method ?? 'get').toLowerCase() === 'get' && ownRead.test(new URL(url).pathname)) {
          missing++
          return Promise.resolve(respond(404, { detail: 'Not found' }))
        }
        return server.handle(url, options)
      }
      expect(await typeAndSave(item.uid, base)).toEqual({ saved: false, reasons: ['notebook-deleted'] })
      await _settleDeletedNotebookReconcileForTests()
      expect(isNotebookKnownDeleted(collection.uid)).toBe(false)
      expect(notebookIds()).toContain(collection.uid)

      const copied = await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!, other.uid)

      expect(copied.kind).toBe('copied')
      expect(await liveTitles(account, collection)).toEqual([BASE_TITLE])
      expect(await liveTitles(account, other)).toEqual([COPY_TITLE])
    })

    it('sends nothing to a newly picked notebook while an earlier copy may have landed in another', async () => {
      const { account, collection, other, third, item, base } = await openNote()
      await deleteElsewhere(account, collection)
      expect((await typeAndSave(item.uid, base)).saved).toBe(false)
      // The copy lands in the notebook picked first, but its response is lost.
      let lose = true
      EtebaseRequest.default = async (url: string, options: any) => {
        const response = await server.handle(url, options)
        // The SDK's request paths end with a slash; the fixture's matchers see them without it.
        if (lose && isTransaction(String(options?.method).toLowerCase(), new URL(url).pathname.replace(/\/$/, ''))) {
          lose = false
          throw new TypeError('Network request failed')
        }
        return response
      }
      expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!, other.uid)).toEqual({ kind: 'failed', reason: 'unconfirmed' })
      expect(await liveTitles(account, other)).toEqual([COPY_TITLE])
      const sent = server.transactions.length

      expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!, third.uid)).toEqual({ kind: 'failed', reason: 'elsewhere' })

      expect(server.transactions).toHaveLength(sent)
      expect(getNoteCopyNotebook(item.uid)).toBe(other.uid)
      expect(await liveTitles(account, third)).toEqual([])
      expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(DRAFT_BODY)
    })

    it('copies into a newly picked notebook once the one an earlier copy may be in can no longer be picked', async () => {
      const { account, collection, other, third, item, base } = await openNote()
      await deleteElsewhere(account, collection)
      expect((await typeAndSave(item.uid, base)).saved).toBe(false)
      // The copy lands in the notebook picked first, but its response is lost.
      let lose = true
      EtebaseRequest.default = async (url: string, options: any) => {
        const response = await server.handle(url, options)
        if (lose && isTransaction(String(options?.method).toLowerCase(), new URL(url).pathname.replace(/\/$/, ''))) {
          lose = false
          throw new TypeError('Network request failed')
        }
        return response
      }
      expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!, other.uid)).toEqual({ kind: 'failed', reason: 'unconfirmed' })
      expect(await liveTitles(account, other)).toEqual([COPY_TITLE])
      await _settleDeletedNotebookReconcileForTests()
      // Its owner then made that notebook read-only for this account: the menu no longer offers it.
      useNotebookStore.setState((state) => ({ lists: state.lists.map((list) => (list.id === other.uid ? { ...list, accessLevel: 0 } : list)) }))

      const copied = await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!, third.uid)

      expect(copied.kind).toBe('copied')
      expect(await liveTitles(account, other)).toEqual([COPY_TITLE])
      expect(await liveTitles(account, third)).toEqual([COPY_TITLE])
    })

    it('after a reload, sends a copy made for the picked notebook there again rather than making a second one', async () => {
      const { account, collection, other, third, item, base } = await openNote()
      await deleteElsewhere(account, collection)
      expect((await typeAndSave(item.uid, base)).saved).toBe(false)
      // The copy lands in the picked notebook, but its response is lost.
      let lose = true
      EtebaseRequest.default = async (url: string, options: any) => {
        const response = await server.handle(url, options)
        // The SDK's request paths end with a slash; the fixture's matchers see them without it.
        if (lose && isTransaction(String(options?.method).toLowerCase(), new URL(url).pathname.replace(/\/$/, ''))) {
          lose = false
          throw new TypeError('Network request failed')
        }
        return response
      }
      expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!, other.uid)).toEqual({ kind: 'failed', reason: 'unconfirmed' })
      expect(await liveTitles(account, other)).toEqual([COPY_TITLE])
      EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)

      // A reload: this page's memory is gone; the deleted notebook is no longer listed.
      await settleNoteTextForCount()
      resetNoteLifecycle()
      await _resetDeletedNotebooksForTests()
      const { collections } = useEtebaseStore.getState()
      useEtebaseStore.setState({ collections: { ...collections, notes: [other, third] } } as any)
      listNotebooks([{ uid: other.uid, name: 'Other notebook' }, { uid: third.uid, name: 'Third notebook' }])
      useNoteStore.setState({ notes: [] })
      await reopenHeldNoteText()
      expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(DRAFT_BODY)

      // Another notebook picked now takes nothing: the copy sent before may have landed, so it
      // is neither made twice nor sent anywhere the user did not pick now.
      expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!, third.uid)).toEqual({ kind: 'failed', reason: 'elsewhere' })
      expect(getNoteCopyNotebook(item.uid)).toBe(other.uid)
      expect(await liveTitles(account, third)).toEqual([])

      // Picking the notebook it was sent to finishes that same copy.
      const again = await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!, other.uid)

      expect(again.kind).toBe('copied')
      expect(await liveTitles(account, other)).toEqual([COPY_TITLE])
      expect(await liveTitles(account, third)).toEqual([])
    })

    it('sends no copy when a fresh read of its notebook names another notebook', async () => {
      const { account, collection, other, item } = await openNote()
      const held = { draft: { title: DRAFT_TITLE, content: DRAFT_BODY }, base: { title: BASE_TITLE, content: BASE_BODY, revision: item.etag as string }, failed: 'changed' as const }
      holdNoteDraft(item.uid, held)
      answerReadsWith(collection, other)

      expect((await useNoteStore.getState().saveNoteCopy(item.uid, held)).kind).toBe('failed')

      expect(server.transactions).toHaveLength(0)
      expect(await liveTitles(account, collection)).toEqual([BASE_TITLE])
      expect(await liveTitles(account, other)).toEqual([])
    })

    /**
     * The save finds the note's own notebook unreadable once (a 404), as a lost share would; the
     * copy then lands in Other notebook, picked by the user, but its response is lost. A reload
     * follows, with `relisted` as the notebooks this account lists; the note's own notebook is
     * listed, and live. Returns the held text with what was typed after the reload.
     */
    async function lostCopyAcrossReload(
      opened: Awaited<ReturnType<typeof openNote>>,
      relisted: { notebook: any; name: string; visible?: boolean; accessLevel?: number; held?: boolean }[],
    ) {
      const { account, collection, other, item, base } = opened
      const ownRead = new RegExp(`/api/v1/collection/${collection.uid}/?$`)
      let missing = true
      let lose = false
      EtebaseRequest.default = async (url: string, options: any) => {
        const method = String(options?.method ?? 'get').toLowerCase()
        const path = new URL(url).pathname
        if (missing && method === 'get' && ownRead.test(path)) {
          missing = false
          return respond(404, { detail: 'Not found.' })
        }
        const response = await server.handle(url, options)
        // The SDK's request paths end with a slash; the fixture's matchers see them without it.
        if (lose && isTransaction(method, path.replace(/\/$/, ''))) {
          lose = false
          throw new TypeError('Network request failed')
        }
        return response
      }
      expect(await typeAndSave(item.uid, base)).toEqual({ saved: false, reasons: ['notebook-deleted'] })
      lose = true
      expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!, other.uid)).toEqual({ kind: 'failed', reason: 'unconfirmed' })
      expect(await liveTitles(account, other)).toEqual([COPY_TITLE])
      EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)

      // A reload: this page's memory is gone.
      await settleNoteTextForCount()
      resetNoteLifecycle()
      await _resetDeletedNotebooksForTests()
      const { collections } = useEtebaseStore.getState()
      useEtebaseStore.setState({ collections: { ...collections, notes: relisted.filter(({ held = true }) => held).map(({ notebook }) => notebook) } } as any)
      useNotebookStore.setState({
        activeListId: 'all',
        lists: relisted.map(({ notebook, name, visible = true, accessLevel = 2 }) => ({ id: notebook.uid, name, color: '#fff', visible, accessLevel })),
      } as any)
      const at = new Date(1000)
      useNoteStore.setState({
        notes: [{ id: item.uid, uid: item.uid, title: BASE_TITLE, content: BASE_BODY, notebookId: collection.uid, created_at: at, updated_at: at, revision: item.etag }],
      } as any)
      await reopenHeldNoteText()
      expect(getHeldNoteDraft(item.uid)?.copy).toBe('unconfirmed')
      return { ...getHeldNoteDraft(item.uid)!, draft: { title: DRAFT_TITLE, content: 'Typed after the reload' } }
    }

    it('after a reload, sends newer text onto an earlier copy in another notebook only when the user picks it again', async () => {
      const opened = await openNote()
      const { account, collection, other, third, item } = opened
      const newer = await lostCopyAcrossReload(opened, [
        { notebook: collection, name: 'Own notebook' },
        { notebook: other, name: 'Other notebook' },
        { notebook: third, name: 'Third notebook' },
      ])
      const sent = server.transactions.length

      // As the editor sends it while the note's own notebook is live: no notebook picked.
      expect(await useNoteStore.getState().saveNoteCopy(item.uid, newer)).toEqual({ kind: 'failed', reason: 'elsewhere' })

      expect(server.transactions).toHaveLength(sent)
      expect(getNoteCopyNotebook(item.uid)).toBe(other.uid)
      expect(await liveTitles(account, collection)).toEqual([BASE_TITLE])

      // Picking that notebook again confirms the same copy, which carries the newer text to its editor.
      const again = await useNoteStore.getState().saveNoteCopy(item.uid, newer, other.uid)

      expect(again.kind).toBe('copied')
      expect(await liveTitles(account, other)).toEqual([COPY_TITLE])
      expect(getHeldNoteDraft(again.kind === 'copied' ? again.id : '')?.draft.content).toBe('Typed after the reload')
    })

    it.each([
      ['hidden', { visible: false }],
      ['read-only for this account', { accessLevel: 0 }],
    ])('after a reload, copies newer text into the note\'s own notebook when the notebook of an earlier copy is %s', async (_, how) => {
      const opened = await openNote()
      const { account, collection, other, third, item } = opened
      const newer = await lostCopyAcrossReload(opened, [
        { notebook: collection, name: 'Own notebook' },
        { notebook: other, name: 'Other notebook', ...how },
        { notebook: third, name: 'Third notebook' },
      ])

      // As the editor sends it while the note's own notebook is live: no notebook picked, and the
      // menu cannot offer Other notebook.
      const copied = await useNoteStore.getState().saveNoteCopy(item.uid, newer)

      expect(copied.kind).toBe('copied')
      expect(await liveTitles(account, collection)).toEqual([COPY_TITLE, BASE_TITLE].sort())
      expect(await serverText(account, collection, copied.kind === 'copied' ? copied.id : '')).toBe('Typed after the reload')
      expect(await liveTitles(account, other)).toEqual([COPY_TITLE])
    })

    it.each([
      ['was found deleted since it was listed', 'marked'],
      ['is listed but not yet held in this page', 'not-held'],
    ])('after a reload, makes no new copy while a listed notebook that %s may hold the earlier one', async (_, how) => {
      const opened = await openNote()
      const { collection, other, third, item } = opened
      const newer = await lostCopyAcrossReload(opened, [
        { notebook: collection, name: 'Own notebook' },
        { notebook: other, name: 'Other notebook', held: how !== 'not-held' },
        { notebook: third, name: 'Third notebook' },
      ])
      if (how === 'marked') {
        // A one-off 404, say; the reconcile the mark starts lists nothing here.
        useEtebaseStore.setState({ reconcileCollections: vi.fn(async () => {}) } as any)
        notebookDeletedOnServer(other.uid, getAccountEpoch())
      }
      const sent = server.transactions.length
      // Notes has loaded, so only the notebook that could not be tried keeps the copy.
      expect(useEtebaseStore.getState().domainLoadState.notes).toBe('loaded')

      expect(await useNoteStore.getState().saveNoteCopy(item.uid, newer)).toEqual({ kind: 'failed', reason: 'unconfirmed' })
      expect(server.transactions).toHaveLength(sent)

      // Once that notebook can be tried, the earlier copy is found there.
      if (how === 'marked') {
        await _resetDeletedNotebooksForTests()
      } else {
        const { collections } = useEtebaseStore.getState()
        useEtebaseStore.setState({ collections: { ...collections, notes: [collection, other, third] } } as any)
      }
      expect(await useNoteStore.getState().saveNoteCopy(item.uid, newer)).toEqual({ kind: 'failed', reason: 'elsewhere' })
      expect(server.transactions).toHaveLength(sent)
    })

    it('after a reload, copies newer text into the note\'s own notebook once Notes has loaded and no listed notebook opens an earlier copy', async () => {
      const opened = await openNote()
      const { account, collection, third, item } = opened
      // Other notebook, which holds the earlier copy, is no longer listed (deleted elsewhere, or
      // no longer shared).
      const newer = await lostCopyAcrossReload(opened, [
        { notebook: collection, name: 'Own notebook' },
        { notebook: third, name: 'Third notebook' },
      ])
      const sent = server.transactions.length

      // Before Notes has loaded, the list may be short: nothing is sent.
      useEtebaseStore.setState((s) => ({ domainLoadState: { ...s.domainLoadState, notes: 'unknown' } }) as any)
      expect(await useNoteStore.getState().saveNoteCopy(item.uid, newer)).toEqual({ kind: 'failed', reason: 'unconfirmed' })
      expect(server.transactions).toHaveLength(sent)

      useEtebaseStore.setState((s) => ({ domainLoadState: { ...s.domainLoadState, notes: 'loaded' } }) as any)
      const copied = await useNoteStore.getState().saveNoteCopy(item.uid, newer)

      expect(copied.kind).toBe('copied')
      expect(await liveTitles(account, collection)).toEqual([COPY_TITLE, BASE_TITLE].sort())
      expect(await serverText(account, collection, copied.kind === 'copied' ? copied.id : '')).toBe('Typed after the reload')
    })
  })

  describe('moving', () => {
    it('keeps a mark made while its read of the target was on its way', async () => {
      const { other, item } = await openNote()
      const marked = markDuringFirstReadOf(other)

      const moved = await useNoteStore.getState().moveNote(item.uid, other.uid)

      expect(marked()).toBe(true)
      expect(moved).not.toBeNull()
      expect(isNotebookKnownDeleted(other.uid)).toBe(true)
    })

    it('does not move a note into a notebook deleted elsewhere, and keeps the original', async () => {
      const { account, collection, other, third, item } = await openNote()
      await deleteElsewhere(account, other)

      expect(await useNoteStore.getState().moveNote(item.uid, other.uid)).toBeNull()

      expect(server.transactions).toHaveLength(0)
      expect(await serverText(account, collection, item.uid)).toBe(BASE_BODY)
      expect(await liveTitles(account, other)).toEqual([])
      expect(isNotebookKnownDeleted(other.uid)).toBe(true)
      await vi.waitFor(() => expect(notebookIds()).toEqual([collection.uid, third.uid]))
    })

    it('does not move a note into a notebook this account can no longer read, and keeps the original', async () => {
      const { account, collection, other, third, item } = await openNote()
      const lost = new ReferenceServer()
      lost.seed(collection, [item])
      lost.seed(third, [])
      EtebaseRequest.default = (url: string, options: unknown) => lost.handle(url, options)

      expect(await useNoteStore.getState().moveNote(item.uid, other.uid)).toBeNull()

      expect(lost.transactions).toHaveLength(0)
      expect(await serverText(account, collection, item.uid)).toBe(BASE_BODY)
      expect(isNotebookKnownDeleted(other.uid)).toBe(true)
      await vi.waitFor(() => expect(notebookIds()).toEqual([collection.uid, third.uid]))
    })

    it('keeps the original when the target is deleted while the moved copy is on its way', async () => {
      const { account, collection, other, item } = await openNote()
      const copy = server.holdNext(isTransaction)

      const moving = useNoteStore.getState().moveNote(item.uid, other.uid)
      await copy.arrived
      await deleteElsewhere(account, other)
      copy.release(false)

      expect(await moving).toBeNull()
      expect(await serverText(account, collection, item.uid)).toBe(BASE_BODY)
      expect(await liveTitles(account, other)).toEqual([])
    })

    it('sends the moved copy again, once, when a rename of the target refused it', async () => {
      const { account, collection, other, item } = await openNote()
      const copy = server.holdNext(isTransaction)

      const moving = useNoteStore.getState().moveNote(item.uid, other.uid)
      await copy.arrived
      await renameElsewhere(account, other, 'Renamed during the move')
      copy.release(false)
      const moved = await moving

      expect(moved).not.toBeNull()
      expect(await liveTitles(account, other)).toEqual([BASE_TITLE])
      expect(await liveTitles(account, collection)).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it('gives up the move after a second send when the target changes under both, and keeps the original', async () => {
      const { account, collection, other, item } = await openNote()
      let copy = server.holdNext(isTransaction)
      const moving = useNoteStore.getState().moveNote(item.uid, other.uid)
      await copy.arrived
      await renameElsewhere(account, other, 'First rename')
      const first = copy
      copy = server.holdNext(isTransaction)
      first.release(false)
      await copy.arrived
      await renameElsewhere(account, other, 'Second rename')
      copy.release(false)

      expect(await moving).toBeNull()
      expect(server.transactions).toHaveLength(2)
      expect(await serverText(account, collection, item.uid)).toBe(BASE_BODY)
      expect(await liveTitles(account, other)).toEqual([])
    })

    it('moves nothing when a fresh read of the target names another notebook, and keeps the original', async () => {
      const { account, collection, other, third, item } = await openNote()
      answerReadsWith(third, other)

      expect(await useNoteStore.getState().moveNote(item.uid, third.uid)).toBeNull()

      expect(server.transactions).toHaveLength(0)
      expect(await serverText(account, collection, item.uid)).toBe(BASE_BODY)
      expect(await liveTitles(account, other)).toEqual([])
    })
  })

  describe('New note', () => {
    /** What New note did: the note it added, or the reason it gave for adding none. */
    async function newNote(notebookId: string) {
      try {
        return { note: await useNoteStore.getState().createNote({ notebookId }) }
      } catch (err) {
        if (err instanceof NoteNotCreatedError) return { refused: err.reason }
        throw err
      }
    }

    it('keeps a mark made while its read of the notebook was on its way', async () => {
      const { collection } = await openNote()
      const marked = markDuringFirstReadOf(collection)

      const { note } = await newNote(collection.uid)

      expect(marked()).toBe(true)
      expect(note?.notebookId).toBe(collection.uid)
      expect(isNotebookKnownDeleted(collection.uid)).toBe(true)
    })

    it('creates no note in a notebook deleted elsewhere, says why, and takes the notebook off the list', async () => {
      const { account, collection, other, third, item } = await openNote()
      await deleteElsewhere(account, collection)

      expect(await newNote(collection.uid)).toEqual({ refused: 'notebook-deleted' })

      expect(server.transactions).toHaveLength(0)
      expect(await liveTitles(account, collection)).toEqual([BASE_TITLE])
      expect(useNoteStore.getState().notes.map((note) => note.id)).toEqual([item.uid])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      expect(isNotebookKnownDeleted(collection.uid)).toBe(true)
      await vi.waitFor(() => expect(notebookIds()).toEqual([other.uid, third.uid]))
    })

    it('creates no note when the notebook is deleted while the new note is on its way', async () => {
      const { account, collection } = await openNote()
      const create = server.holdNext(isTransaction)

      const creating = newNote(collection.uid)
      await create.arrived
      await deleteElsewhere(account, collection)
      create.release(false)

      expect(await creating).toEqual({ refused: 'notebook-deleted' })
      expect(await liveTitles(account, collection)).toEqual([BASE_TITLE])
      expect(server.transactions).toHaveLength(1)
    })

    it('creates no note in a notebook this account can no longer read', async () => {
      const { collection, other, third } = await openNote()
      const lost = new ReferenceServer()
      lost.seed(other, [])
      lost.seed(third, [])
      EtebaseRequest.default = (url: string, options: unknown) => lost.handle(url, options)

      expect(await newNote(collection.uid)).toEqual({ refused: 'notebook-deleted' })
      expect(lost.transactions).toHaveLength(0)
      expect(isNotebookKnownDeleted(collection.uid)).toBe(true)
    })

    it('creates the note in a live notebook, depending on the notebook as read', async () => {
      const { account, collection } = await openNote()

      const { note } = await newNote(collection.uid)

      expect(note?.notebookId).toBe(collection.uid)
      expect(server.transactions).toHaveLength(1)
      expect(server.transactions[0]!.deps).toHaveLength(1)
      expect(await liveTitles(account, collection)).toEqual([BASE_TITLE, 'Untitled'])
      expect(useNoteStore.getState().notes.map((row) => row.id)).toContain(note!.id)
    })

    it('sends the new note again, once, when a rename of its notebook refused it', async () => {
      const { account, collection } = await openNote()
      const create = server.holdNext(isTransaction)

      const creating = newNote(collection.uid)
      await create.arrived
      await renameElsewhere(account, collection, 'Renamed during the create')
      create.release(false)

      expect((await creating).note?.notebookId).toBe(collection.uid)
      expect(server.transactions).toHaveLength(2)
      expect(await liveTitles(account, collection)).toEqual([BASE_TITLE, 'Untitled'])
    })

    it('creates no note after a second send when the notebook changes under both', async () => {
      const { account, collection } = await openNote()
      let create = server.holdNext(isTransaction)
      const creating = newNote(collection.uid)
      await create.arrived
      await renameElsewhere(account, collection, 'First rename')
      const first = create
      create = server.holdNext(isTransaction)
      first.release(false)
      await create.arrived
      await renameElsewhere(account, collection, 'Second rename')
      create.release(false)

      expect(await creating).toEqual({ refused: 'failed' })
      expect(server.transactions).toHaveLength(2)
      expect(await liveTitles(account, collection)).toEqual([BASE_TITLE])
      expect(await queuedEntries()).toEqual([])
    })

    it('does not queue the new note when the connection drops after the server refused it', async () => {
      const { account, collection } = await openNote()
      const create = server.holdNext(isTransaction)
      const creating = newNote(collection.uid)
      await create.arrived
      await renameElsewhere(account, collection, 'Renamed before the drop')
      server.offlineAfterConflict = true
      create.release(false)

      expect(await creating).toEqual({ refused: 'failed' })
      expect(await queuedEntries()).toEqual([])
      expect(server.transactions).toHaveLength(1)
    })

    it('refuses the new note offline as before, since the offline queue holds no note content', async () => {
      const { collection } = await openNote()
      server.offline = true

      expect(await newNote(collection.uid)).toEqual({ refused: 'queue-refused' })
      expect(await queuedEntries()).toEqual([])
    })

    it('creates nothing when a fresh read of the notebook names another notebook', async () => {
      const { account, collection, other } = await openNote()
      answerReadsWith(collection, other)

      expect(await newNote(collection.uid)).toEqual({ refused: 'failed' })

      expect(server.transactions).toHaveLength(0)
      expect(await liveTitles(account, other)).toEqual([])
      expect(isNotebookKnownDeleted(collection.uid)).toBe(false)
    })
  })

  describe('the sync poll', () => {
    it('reports a notebook this account can no longer read, which leaves the list while held text stays', async () => {
      const { account, collection, other, third, item, base } = await openNote()
      holdNoteDraft(item.uid, { draft: { title: DRAFT_TITLE, content: DRAFT_BODY }, base, failed: 'error' })
      // No longer shared: the server answers 404 for the notebook and leaves it out of the listing.
      const lost = new ReferenceServer()
      lost.seed(other, [])
      lost.seed(third, [])
      EtebaseRequest.default = (url: string, options: unknown) => lost.handle(url, options)
      const core = await import('@silentsuite/core')
      const { createWebPageConsumer } = await import('@/app/lib/sync-page-consumer')
      const engine = new core.SyncEngine({ serverUrl: 'https://etebase.invalid/', pollIntervalMs: 3_600_000 }, undefined, createWebPageConsumer(core, account, getAccountEpoch()))
      for (const notebook of [collection, other, third]) engine.trackCollection(core.COLLECTION_TYPE_NOTES, notebook.uid)
      expect(notebookIds()).toContain(collection.uid)

      await engine.start(account)
      engine.stop()

      await vi.waitFor(() => expect(notebookIds()).toEqual([other.uid, third.uid]))
      expect(useNoteStore.getState().notes.map((note) => note.id)).toContain(item.uid)
      expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(DRAFT_BODY)
      expect(isNotebookKnownDeleted(collection.uid)).toBe(true)
    })

    it('keeps a notebook the poll could not find once, when the listing that follows shows it', async () => {
      const { account, collection, other, third } = await openNote()
      let missedOnce = false
      // One 404 for the notebook's own read; every other request reaches the server.
      EtebaseRequest.default = (url: string, options: any) => {
        const method = String(options?.method ?? 'get').toLowerCase()
        if (!missedOnce && method === 'get' && new URL(url).pathname.replace(/\/+$/, '').endsWith(`collection/${collection.uid}`)) {
          missedOnce = true
          return Promise.resolve(respond(404, { detail: 'Not found.' }))
        }
        return server.handle(url, options)
      }
      const core = await import('@silentsuite/core')
      const { createWebPageConsumer } = await import('@/app/lib/sync-page-consumer')
      const engine = new core.SyncEngine({ serverUrl: 'https://etebase.invalid/', pollIntervalMs: 3_600_000 }, undefined, createWebPageConsumer(core, account, getAccountEpoch()))
      for (const notebook of [collection, other, third]) engine.trackCollection(core.COLLECTION_TYPE_NOTES, notebook.uid)

      await engine.start(account)
      engine.stop()
      await _settleDeletedNotebookReconcileForTests()

      expect(missedOnce).toBe(true)
      expect(notebookIds()).toEqual([collection.uid, other.uid, third.uid])
      expect(isNotebookKnownDeleted(collection.uid)).toBe(false)
    })

    it('forgets a notebook a one-off 404 marked once the next poll reads it live, though the listing between failed', async () => {
      const { account, collection, other, third } = await openNote()
      let missed = false
      let listingFailed = false
      // One 404 for the notebook's own read, then one failed listing; everything else reaches the server.
      EtebaseRequest.default = (url: string, options: any) => {
        const method = String(options?.method ?? 'get').toLowerCase()
        const path = new URL(url).pathname.replace(/[/]+$/, '')
        if (!missed && method === 'get' && path.endsWith(`collection/${collection.uid}`)) {
          missed = true
          return Promise.resolve(respond(404, { detail: 'Not found.' }))
        }
        if (missed && !listingFailed && method === 'post' && path.endsWith('collection/list_multi')) {
          listingFailed = true
          return Promise.reject(new TypeError('Network request failed'))
        }
        return server.handle(url, options)
      }
      const core = await import('@silentsuite/core')
      const { createWebPageConsumer } = await import('@/app/lib/sync-page-consumer')
      const engine = new core.SyncEngine({ serverUrl: 'https://etebase.invalid/', pollIntervalMs: 3_600_000 }, undefined, createWebPageConsumer(core, account, getAccountEpoch()))
      for (const notebook of [collection, other, third]) engine.trackCollection(core.COLLECTION_TYPE_NOTES, notebook.uid)

      await engine.start(account)
      await _settleDeletedNotebookReconcileForTests()
      // Precondition: the 404 marked it, and the listing that would have cleared the mark failed.
      expect(missed && listingFailed).toBe(true)
      expect(isNotebookKnownDeleted(collection.uid)).toBe(true)
      expect(notebookIds()).toContain(collection.uid)

      await engine.syncNow()
      engine.stop()

      expect(isNotebookKnownDeleted(collection.uid)).toBe(false)
      expect(notebookIds()).toEqual([collection.uid, other.uid, third.uid])
    })

    it('keeps a mark made after the poll began reading the notebook, which it then reads live', async () => {
      const { account, collection } = await openNote()
      // The reconcile the mark starts changes nothing here.
      useEtebaseStore.setState({ reconcileCollections: vi.fn(async () => {}) } as any)
      const core = await import('@silentsuite/core')
      const { createWebPageConsumer } = await import('@/app/lib/sync-page-consumer')
      const engine = new core.SyncEngine({ serverUrl: 'https://etebase.invalid/', pollIntervalMs: 3_600_000 }, undefined, createWebPageConsumer(core, account, getAccountEpoch()))
      engine.trackCollection(core.COLLECTION_TYPE_NOTES, collection.uid)
      const read = server.holdNext((method, path) => method === 'get' && path.endsWith(`collection/${collection.uid}`))

      const polling = engine.start(account)
      await read.arrived
      notebookDeletedOnServer(collection.uid, getAccountEpoch())
      read.release(false)
      await polling
      engine.stop()

      expect(isNotebookKnownDeleted(collection.uid)).toBe(true)
    })

    it('reports the deleted notebook, which leaves the list while held text stays', async () => {
      const { account, collection, other, third, item, base } = await openNote()
      const clean = await account.getCollectionManager().getItemManager(collection).create({ name: 'Clean note', mtime: 1 }, 'Clean body')
      await account.getCollectionManager().getItemManager(collection).batch([clean])
      const at = new Date(1000)
      useNoteStore.setState((state) => ({
        notes: [...state.notes, { id: clean.uid, uid: clean.uid, title: 'Clean note', content: 'Clean body', notebookId: collection.uid, created_at: at, updated_at: at, revision: clean.etag }],
      }) as any)
      holdNoteDraft(item.uid, { draft: { title: DRAFT_TITLE, content: DRAFT_BODY }, base, failed: 'error' })
      await deleteElsewhere(account, collection)
      const core = await import('@silentsuite/core')
      const { createWebPageConsumer } = await import('@/app/lib/sync-page-consumer')
      const engine = new core.SyncEngine({ serverUrl: 'https://etebase.invalid/', pollIntervalMs: 3_600_000 }, undefined, createWebPageConsumer(core, account, getAccountEpoch()))
      for (const notebook of [collection, other, third]) engine.trackCollection(core.COLLECTION_TYPE_NOTES, notebook.uid)
      expect(notebookIds()).toContain(collection.uid)

      await engine.start(account)
      engine.stop()

      await vi.waitFor(() => expect(notebookIds()).toEqual([other.uid, third.uid]))
      expect(useEtebaseStore.getState().collections.notes.map((notebook: any) => notebook.uid)).toEqual([other.uid, third.uid])
      const ids = useNoteStore.getState().notes.map((note) => note.id)
      expect(ids).toContain(item.uid)
      expect(ids).not.toContain(clean.uid)
      expect(isNotebookKnownDeleted(collection.uid)).toBe(true)
    })

    it('acts only on a Notes notebook this page tracks, and reconciles once the running poll ends', async () => {
      const { account, collection } = await openNote()
      const reconcile = vi.fn(async () => {})
      let status = 'syncing'
      const statusHandlers = new Set<(status: string) => void>()
      useEtebaseStore.setState({
        reconcileCollections: reconcile,
        syncEngine: {
          getStatus: () => status,
          onStatusChange: (handler: (status: string) => void) => {
            statusHandlers.add(handler)
            return () => statusHandlers.delete(handler)
          },
        },
      } as any)
      const core = await import('@silentsuite/core')
      const { createWebPageConsumer } = await import('@/app/lib/sync-page-consumer')
      const consumer = createWebPageConsumer(core, account, getAccountEpoch())

      consumer.collectionDeleted!(core.COLLECTION_TYPE_CALENDAR, collection.uid)
      consumer.collectionDeleted!(core.COLLECTION_TYPE_NOTES, 'not-tracked-here')
      createWebPageConsumer(core, {}, getAccountEpoch()).collectionDeleted!(core.COLLECTION_TYPE_NOTES, collection.uid)
      expect(isNotebookKnownDeleted(collection.uid)).toBe(false)
      // Two reports during one poll: a reconcile pauses the engine, so it waits for the poll to end.
      consumer.collectionDeleted!(core.COLLECTION_TYPE_NOTES, collection.uid)
      consumer.collectionDeleted!(core.COLLECTION_TYPE_NOTES, collection.uid)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(reconcile).not.toHaveBeenCalled()
      expect(isNotebookKnownDeleted(collection.uid)).toBe(true)

      status = 'synced'
      for (const handler of [...statusHandlers]) handler(status)

      await vi.waitFor(() => expect(reconcile.mock.calls).toEqual([['notes']]))
      expect(statusHandlers.size).toBe(0)
    })

    it('waits at most a minute for a poll that does not end', async () => {
      const { collection } = await openNote()
      const reconcile = vi.fn(async () => {})
      const statusHandlers = new Set<(status: string) => void>()
      useEtebaseStore.setState({
        reconcileCollections: reconcile,
        syncEngine: {
          getStatus: () => 'syncing',
          onStatusChange: (handler: (status: string) => void) => {
            statusHandlers.add(handler)
            return () => statusHandlers.delete(handler)
          },
        },
      } as any)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        notebookDeletedOnServer(collection.uid, getAccountEpoch())
        await vi.advanceTimersByTimeAsync(59_999)
        expect(reconcile).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
      } finally {
        vi.useRealTimers()
      }
      await vi.waitFor(() => expect(reconcile.mock.calls).toEqual([['notes']]))
      expect(statusHandlers.size).toBe(0)
    })

    it('reconciles once more when a notebook is found while a reconcile is already listing', async () => {
      const { collection, other } = await openNote()
      let finishFirst: () => void = () => {}
      const reconcile = vi.fn()
        .mockImplementationOnce(() => new Promise<void>((resolve) => { finishFirst = resolve }))
        .mockImplementation(async () => {})
      useEtebaseStore.setState({ reconcileCollections: reconcile, syncEngine: null } as any)

      notebookDeletedOnServer(collection.uid, getAccountEpoch())
      await vi.waitFor(() => expect(reconcile).toHaveBeenCalledTimes(1))
      // Its listing may predate this one.
      notebookDeletedOnServer(other.uid, getAccountEpoch())
      finishFirst()

      await vi.waitFor(() => expect(reconcile).toHaveBeenCalledTimes(2))
      await _settleDeletedNotebookReconcileForTests()
      expect(reconcile).toHaveBeenCalledTimes(2)
    })

    it('forgets a notebook found unreadable once a later listing shows it again', async () => {
      const { collection, other, third, item, base } = await openNote()
      const lost = new ReferenceServer()
      lost.seed(other, [])
      lost.seed(third, [])
      EtebaseRequest.default = (url: string, options: unknown) => lost.handle(url, options)
      expect((await typeAndSave(item.uid, base)).reasons).toEqual(['notebook-deleted'])
      await _settleDeletedNotebookReconcileForTests()
      // Precondition: the reconcile the save started could not list it, so the mark stays.
      expect(notebookIds()).toEqual([other.uid, third.uid])
      expect(isNotebookKnownDeleted(collection.uid)).toBe(true)

      // Shared with this account again: Sync now lists it.
      EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
      await useEtebaseStore.getState().reconcileCollections('notes')

      expect(isNotebookKnownDeleted(collection.uid)).toBe(false)
      expect(notebookIds()).toContain(collection.uid)
    })

    it('keeps the mark when the listing that shows the notebook began before it was found unreadable', async () => {
      const { collection } = await openNote()
      const reconcile = useEtebaseStore.getState().reconcileCollections
      // The reconcile the mark starts changes nothing here.
      useEtebaseStore.setState({ reconcileCollections: vi.fn(async () => {}) } as any)
      const listing = server.holdNext((method, path) => method === 'post' && path.endsWith('collection/list_multi'))
      const running = reconcile('notes')
      await listing.arrived
      notebookDeletedOnServer(collection.uid, getAccountEpoch())
      listing.release(false)
      await running

      expect(useEtebaseStore.getState().collections.notes.map((notebook: any) => notebook.uid)).toContain(collection.uid)
      expect(isNotebookKnownDeleted(collection.uid)).toBe(true)
    })
  })
})
