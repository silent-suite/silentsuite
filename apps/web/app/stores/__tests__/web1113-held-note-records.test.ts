// @vitest-environment node
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  _resetForTests as resetOfflineQueue,
  casStub,
  getAll,
  insertIfNoOutstanding,
  replay,
} from '@/app/lib/offline-queue'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import {
  _resetForTests as resetDataCache,
  ensureEncryptedEnvelope,
  ensureFingerprint,
  sealQueuePayload,
  sealedPayloadDigest,
} from '@/app/lib/data-cache'

const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn() }))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn() }) },
}))

import { MAX_NOTE_COPY_REVISIONS, useEtebaseStore } from '../use-etebase-store'
import {
  beginClosingNoteSave,
  countNoteTextOnlyInPage,
  endClosingNoteSave,
  getHeldNoteDraft,
  heldNoteRecordDiscarded,
  holdNoteDraft,
  releaseHeldNoteDraft,
  reopenHeldNoteText,
  resetNoteLifecycle,
  settleNoteTextForCount,
  useNoteStore,
  type HeldNoteDraft,
} from '../use-note-store'
import { useNotebookStore } from '../use-notebook-store'
import { useAuthStore } from '../use-auth-store'
import {
  EtebaseRequest,
  FINGERPRINT,
  ReferenceServer,
  deleteDatabase,
  installNoteAccount,
  makeSavedNote,
  queueGuard,
  respond,
  serverText,
} from './web744-sdk-fixture'

vi.setConfig({ testTimeout: 20_000 })

const BASE_TITLE = 'Base title 1113'
const BASE_BODY = 'BASE BODY R0 1113'
const PEER_BODY = 'PEER BODY A 1113'
const DRAFT_TITLE = 'PRIVATE REFUSED TITLE 1113'
const DRAFT_BODY = 'PRIVATE REFUSED BODY 1113'
const COPY_TITLE = `${DRAFT_TITLE} (conflicted copy)`

async function readAllRecords(dbName: string, storeName: string): Promise<any[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(dbName)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  try {
    if (!db.objectStoreNames.contains(storeName)) return []
    return await new Promise<any[]>((resolve, reject) => {
      const request = db.transaction(storeName, 'readonly').objectStore(storeName).getAll()
      request.onsuccess = () => resolve(request.result ?? [])
      request.onerror = () => reject(request.error)
    })
  } finally {
    db.close()
  }
}

async function openRecord(record: any, fingerprint = FINGERPRINT): Promise<any | null> {
  const [key] = await readAllRecords('silentsuite-data-cache', 'crypto')
  if (!record?.sealed || !(key instanceof CryptoKey)) return null
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: Uint8Array.from(record.sealed.iv), additionalData: new TextEncoder().encode(`${fingerprint}|notes|${record.itemUid}`) },
      key,
      Uint8Array.from(record.sealed.ct),
    )
    return JSON.parse(new TextDecoder().decode(plaintext))
  } catch {
    return null
  }
}

describe('#1113 D1 refused note text kept in a sealed record', () => {
  const originalRequest = EtebaseRequest.default
  let server: ReferenceServer

  beforeEach(async () => {
    await resetOfflineQueue()
    await resetDataCache()
    await deleteDatabase('silentsuite-offline-queue')
    await deleteDatabase('silentsuite-data-cache')
    resetNoteLifecycle()
    server = new ReferenceServer()
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    useAuthStore.setState({ canWrite: () => true } as any)
  })

  afterEach(async () => {
    await settleNoteTextForCount()
    EtebaseRequest.default = originalRequest
    resetNoteLifecycle()
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useNoteStore.setState({ notes: [] })
  })

  function showServerRow(collection: any, item: any, content: string) {
    useNotebookStore.setState({ lists: [{ id: collection.uid, name: 'Notebook 1113', color: '#fff', visible: true, accessLevel: 2 }] } as any)
    const at = new Date(1000)
    useNoteStore.setState({
      notes: [{ id: item.uid, uid: item.uid, title: BASE_TITLE, content, notebookId: collection.uid, created_at: at, updated_at: at, revision: item.etag }],
    } as any)
  }

  /** A note whose save of the draft typed on R0 the server refused after a peer wrote A, held as the editor holds it. */
  async function refusedText() {
    const { account, collection, item } = await makeSavedNote(BASE_TITLE, BASE_BODY)
    server.seed(collection, [item])
    const peerItem = item._clone()
    await peerItem.setContent(PEER_BODY)
    await account.getCollectionManager().getItemManager(collection).transaction([peerItem])
    installNoteAccount(account, collection, peerItem)
    showServerRow(collection, peerItem, PEER_BODY)
    const base = { title: BASE_TITLE, content: BASE_BODY, revision: item.etag as string }
    const reasons: unknown[] = []
    const saved = await useNoteStore.getState().updateNote(item.uid, { title: DRAFT_TITLE, content: DRAFT_BODY }, {
      base,
      onRefused: (reason) => reasons.push(reason),
    })
    expect([saved, reasons]).toEqual([false, ['changed']])
    holdNoteDraft(item.uid, { draft: { title: DRAFT_TITLE, content: DRAFT_BODY }, base, failed: 'changed' })
    await settleNoteTextForCount()
    return { account, collection, item, peerItem, base }
  }

  /** A reload: this page's memory is gone, the account, its queue and its key stay. */
  async function reload(collection: any, peerItem: any) {
    // The page's own record writes end with it.
    await settleNoteTextForCount()
    resetNoteLifecycle()
    showServerRow(collection, peerItem, PEER_BODY)
    await reopenHeldNoteText()
  }

  async function liveCopies(account: any, collection: any): Promise<any[]> {
    const response = await account.getCollectionManager().getItemManager(collection).list()
    return response.data.filter((candidate: any) => !candidate.isDeleted && candidate.getMeta().name === COPY_TITLE)
  }

  /** Loses the response to the next copy upload; the copy still lands. */
  function loseNextCopyResponse(itemUid: string): void {
    let lose = true
    EtebaseRequest.default = async (url: string, options: any) => {
      const response = await server.handle(url, options)
      if (lose && String(options?.method).toLowerCase() === 'post' && url.includes('item/transaction')) {
        lose = false
        throw new TypeError('Network request failed')
      }
      return response
    }
    void itemUid
  }

  it('stores refused text as one sealed v2 record held as base-changed, with no plaintext outside the seal', async () => {
    const { item } = await refusedText()

    const records = await getAll(queueGuard())
    expect(records.map((record) => [record.type, record.itemUid, record.held, record.status])).toEqual([
      ['sealed-update', item.uid, 'base-changed', 'pending'],
    ])
    const opened = await openRecord(records[0])
    expect(opened).toMatchObject({ v: 2, kind: 'note', body: { content: DRAFT_BODY, meta: { name: DRAFT_TITLE } }, base: { revision: item.etag } })
    expect(opened.base.digest).toBe(await sealedPayloadDigest(['note', BASE_TITLE, BASE_BODY]))
    const raw = JSON.stringify(await readAllRecords('silentsuite-offline-queue', 'mutations'))
    expect(raw).not.toContain(DRAFT_BODY)
    expect(raw).not.toContain(DRAFT_TITLE)
  })

  it('reopens the text after a reload, with the reason and a digest-only base, and saves it as a copy', async () => {
    const { account, collection, item, peerItem } = await refusedText()

    await reload(collection, peerItem)

    const reopened = getHeldNoteDraft(item.uid)
    expect(reopened).toMatchObject({
      draft: { title: DRAFT_TITLE, content: DRAFT_BODY },
      failed: 'unproved',
      base: { revision: item.etag, digestOnly: await sealedPayloadDigest(['note', BASE_TITLE, BASE_BODY]) },
    })
    const copied = await useNoteStore.getState().saveNoteCopy(item.uid, reopened!)
    await settleNoteTextForCount()

    expect(copied.kind).toBe('copied')
    const copies = await liveCopies(account, collection)
    expect(copies).toHaveLength(1)
    expect(new TextDecoder().decode(await copies[0].getContent())).toBe(DRAFT_BODY)
    // A confirmed copy deletes the record.
    expect(await getAll(queueGuard())).toEqual([])
    expect(getHeldNoteDraft(item.uid)).toBeUndefined()
  })

  it('makes exactly one copy when the copy response was lost, the page reloaded and the copy is made again', async () => {
    const { account, collection, item, peerItem } = await refusedText()
    loseNextCopyResponse(item.uid)
    expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)).toEqual({ kind: 'failed', reason: 'unconfirmed' })
    expect(await liveCopies(account, collection)).toHaveLength(1)
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)

    await reload(collection, peerItem)
    const reopened = getHeldNoteDraft(item.uid)
    expect(reopened?.copy).toBe('unconfirmed')
    const again = await useNoteStore.getState().saveNoteCopy(item.uid, reopened!)

    expect(again.kind).toBe('copied')
    const copies = await liveCopies(account, collection)
    expect(copies).toHaveLength(1)
    expect((again as { id: string }).id).toBe(copies[0].uid)
  })

  it('stores the prepared copy in the record before the copy is sent', async () => {
    const { item } = await refusedText()
    const upload = server.holdNext((method, path) => method === 'post' && path.endsWith('item/transaction'))

    const running = useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)
    await upload.arrived
    const [record] = await getAll(queueGuard())
    const opened = await openRecord(record)
    upload.release(false)
    await running

    const sent = server.transactions.at(-1)!.items[0]
    expect(opened.copy).toMatchObject({ uid: sent.uid, revision: sent.content.uid })
    expect(typeof opened.copy.item).toBe('string')
  })

  it('refuses reopened text without a reason once the server moved on from its base revision, and keeps it', async () => {
    const { account, collection, item, peerItem } = await refusedText()
    await reload(collection, peerItem)
    const reopened = getHeldNoteDraft(item.uid)!

    // The server moved on from the base: refused without proof either way, and the text stays.
    const reasons: unknown[] = []
    const saved = await useNoteStore.getState().updateNote(item.uid, reopened.draft, { base: reopened.base, onRefused: (reason) => reasons.push(reason) })

    expect([saved, reasons]).toEqual([false, [undefined]])
    expect(await serverText(account, collection, item.uid)).toBe(PEER_BODY)
    expect(await getAll(queueGuard())).toHaveLength(1)
  })

  it('sends no copy while the text\'s record exists in a state the page cannot store the copy in', async () => {
    const { account, collection, item } = await refusedText()
    const [record] = await getAll(queueGuard())
    // The banner's Retry made the record eligible again, and its replay has not ended.
    expect(await casStub(record!.id, record!.rev, { held: undefined, retryCount: 0 }, queueGuard())).toBe(true)
    const before = server.transactions.length

    const result = await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)
    const again = await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)

    expect([result, again]).toEqual([{ kind: 'failed', reason: 'unconfirmed' }, { kind: 'failed', reason: 'unconfirmed' }])
    expect(server.transactions.length).toBe(before)
    expect(await liveCopies(account, collection)).toEqual([])
    expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(DRAFT_BODY)
  })

  it('saves reopened text at its base revision when the server still has it, and deletes the record', async () => {
    const { account, collection, item } = await makeSavedNote(BASE_TITLE, BASE_BODY)
    server.seed(collection, [item])
    installNoteAccount(account, collection, item)
    showServerRow(collection, item, BASE_BODY)
    // A refusal that proved nothing: the server still has the base.
    holdNoteDraft(item.uid, {
      draft: { title: DRAFT_TITLE, content: DRAFT_BODY },
      base: { title: BASE_TITLE, content: BASE_BODY, revision: item.etag },
      failed: 'unproved',
    })
    await settleNoteTextForCount()
    resetNoteLifecycle()
    showServerRow(collection, item, BASE_BODY)
    await reopenHeldNoteText()
    const reopened = getHeldNoteDraft(item.uid)!
    expect(reopened.base.digestOnly).toBeDefined()

    let savedEtag: string | null = null
    const saved = await useNoteStore.getState().updateNote(item.uid, reopened.draft, { base: reopened.base, onSaved: (etag) => { savedEtag = etag } })
    // As the editor does once its save is accepted.
    releaseHeldNoteDraft(item.uid)
    await settleNoteTextForCount()

    expect(saved).toBe(true)
    expect(savedEtag).not.toBeNull()
    expect(await serverText(account, collection, item.uid)).toBe(DRAFT_BODY)
    expect(await getAll(queueGuard())).toEqual([])
  })

  it('lists reopened held text when the loaded list does not show its note', async () => {
    const { collection, item } = await refusedText()
    resetNoteLifecycle()
    useNoteStore.setState({ notes: [] })
    useEtebaseStore.setState({ domainLoadState: { ...useEtebaseStore.getState().domainLoadState, notes: 'unknown' } } as any)
    await reopenHeldNoteText()
    expect(useNoteStore.getState().notes).toEqual([])

    // The server no longer lists the note (deleted elsewhere).
    useNoteStore.getState().syncFromRemote([])

    expect(useNoteStore.getState().notes.map((note) => [note.id, note.title, note.content, note.notebookId]))
      .toEqual([[item.uid, DRAFT_TITLE, DRAFT_BODY, collection.uid]])
  })

  it('never opens or reopens another account\'s held records', async () => {
    const { collection, item, peerItem } = await refusedText()
    const [ours] = await getAll(queueGuard())
    // The same record under another account: its own fingerprint owns it and its seal binds it.
    const otherGuard = { accountEpoch: getAccountEpoch(), accountFingerprint: 'another-account-1113' }
    await casStub(ours!.id, ours!.rev, 'delete', queueGuard())
    expect(await insertIfNoOutstanding(
      { type: 'sealed-update', collectionType: 'notes', collectionUid: collection.uid, itemUid: item.uid, sealed: ours!.sealed, rev: 1, held: 'base-changed' },
      otherGuard,
    )).toBe(true)
    const sealedForOther = await sealQueuePayload(
      JSON.stringify(await openRecord(ours)),
      `another-account-1113|notes|${item.uid}`,
    )
    expect(await insertIfNoOutstanding(
      { type: 'sealed-update', collectionType: 'notes', collectionUid: collection.uid, itemUid: `${item.uid}-b`, sealed: sealedForOther!, rev: 1, held: 'base-changed' },
      queueGuard(),
    )).toBe(true)

    await reload(collection, peerItem)

    expect(getHeldNoteDraft(item.uid)).toBeUndefined()
    expect(getHeldNoteDraft(`${item.uid}-b`)).toBeUndefined()
    expect(useNoteStore.getState().notes.map((note) => note.id)).toEqual([item.uid])
  })

  it('replays a v1 record as before (guard)', async () => {
    const { account, collection, item } = await makeSavedNote(BASE_TITLE, BASE_BODY)
    server.seed(collection, [item])
    installNoteAccount(account, collection, item)
    showServerRow(collection, item, BASE_BODY)
    server.offline = true
    expect(await useNoteStore.getState().updateNote(item.uid, { title: DRAFT_TITLE, content: DRAFT_BODY }, {
      base: { title: BASE_TITLE, content: BASE_BODY, revision: item.etag },
    })).toBe(true)
    const [queued] = await getAll(queueGuard())
    expect((await openRecord(queued))?.v).toBe(1)
    server.offline = false

    await replay((entry, checkpoint) => useEtebaseStore.getState().replayQueuedMutation(entry, queueGuard(), checkpoint), queueGuard())

    expect(await serverText(account, collection, item.uid)).toBe(DRAFT_BODY)
    expect(await getAll(queueGuard())).toEqual([])
  })

  it('replays a v2 record that the user retried, ignoring its copy', async () => {
    const { account, collection, item, peerItem } = await refusedText()
    loseNextCopyResponse(item.uid)
    await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)
    await settleNoteTextForCount()
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    // The peer puts the base back, then the user retries the record from the banner.
    const back = peerItem._clone()
    await back.setContent(BASE_BODY)
    await account.getCollectionManager().getItemManager(collection).transaction([back])
    const [record] = await getAll(queueGuard())
    expect((await openRecord(record))?.copy).toBeDefined()
    expect(await casStub(record!.id, record!.rev, { held: undefined, retryCount: 0 }, queueGuard())).toBe(true)

    await replay((entry, checkpoint) => useEtebaseStore.getState().replayQueuedMutation(entry, queueGuard(), checkpoint), queueGuard())

    expect(await serverText(account, collection, item.uid)).toBe(DRAFT_BODY)
    expect(await getAll(queueGuard())).toEqual([])
  })

  it('holds a record of a payload version this build does not know as unreadable, and keeps it (guard)', async () => {
    const { account, collection, item } = await makeSavedNote(BASE_TITLE, BASE_BODY)
    server.seed(collection, [item])
    installNoteAccount(account, collection, item)
    await ensureFingerprint(FINGERPRINT, getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    const future = {
      v: 3,
      kind: 'note',
      body: { content: DRAFT_BODY, meta: { name: DRAFT_TITLE, mtime: 1 } },
      base: { revision: item.etag, digest: await sealedPayloadDigest(['note', BASE_TITLE, BASE_BODY]) },
      prior: [],
    }
    const sealed = await sealQueuePayload(JSON.stringify(future), `${FINGERPRINT}|notes|${item.uid}`)
    expect(await insertIfNoOutstanding(
      { type: 'sealed-update', collectionType: 'notes', collectionUid: collection.uid, itemUid: item.uid, sealed: sealed!, rev: 1 },
      queueGuard(),
    )).toBe(true)

    await replay((entry, checkpoint) => useEtebaseStore.getState().replayQueuedMutation(entry, queueGuard(), checkpoint), queueGuard())

    expect((await getAll(queueGuard())).map((record) => record.held)).toEqual(['unreadable'])
    expect(await serverText(account, collection, item.uid)).toBe(BASE_BODY)
  })

  it('stores the copy in a record the banner retried and replay held again, so a lost response and a reload still make one copy', async () => {
    const { account, collection, item, peerItem } = await refusedText()
    // Banner Retry, then replay finds the base changed again: the same record, two revisions on.
    const [record] = await getAll(queueGuard())
    expect(await casStub(record!.id, record!.rev, { held: undefined, retryCount: 0 }, queueGuard())).toBe(true)
    expect(await casStub(record!.id, record!.rev! + 1, { held: 'base-changed' }, queueGuard())).toBe(true)
    loseNextCopyResponse(item.uid)
    const sentBefore = server.transactions.length
    const first = await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)
    // The record two revisions on still takes the copy, so this first Save as a copy sends it.
    expect(server.transactions.length).toBe(sentBefore + 1)
    expect(first).toEqual({ kind: 'failed', reason: 'unconfirmed' })
    expect(await liveCopies(account, collection)).toHaveLength(1)
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)

    await reload(collection, peerItem)
    const again = await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)

    expect(again.kind).toBe('copied')
    expect(await liveCopies(account, collection)).toHaveLength(1)
    expect(await getAll(queueGuard())).toEqual([])
  })

  it('counts held text as only in this page once the banner discarded its record', async () => {
    const { item } = await refusedText()
    expect(countNoteTextOnlyInPage()).toBe(0)
    const [record] = await getAll(queueGuard())

    expect(await casStub(record!.id, record!.rev, 'delete', queueGuard())).toBe(true)
    heldNoteRecordDiscarded(item.uid, record!.id)

    expect(countNoteTextOnlyInPage()).toBe(1)
  })

  it('counts text typed after the record was written as only in this page', async () => {
    const { item } = await refusedText()
    let typed = { title: DRAFT_TITLE, content: DRAFT_BODY }
    const { registerNoteEditor } = await import('../use-note-store')
    const unregister = registerNoteEditor(item.uid, {
      periodGen: () => 0,
      isClean: () => false,
      chainIdle: () => true,
      base: () => getHeldNoteDraft(item.uid)!.base,
      flushAndWait: async () => {},
      draft: () => typed,
    })
    expect(countNoteTextOnlyInPage()).toBe(0)

    typed = { title: DRAFT_TITLE, content: `${DRAFT_BODY} and more` }

    expect(countNoteTextOnlyInPage()).toBe(1)
    unregister()
  })

  it('tries the reopen again when the account was not ready the first time', async () => {
    const { collection, item, peerItem } = await refusedText()
    await settleNoteTextForCount()
    resetNoteLifecycle()
    const ready = useEtebaseStore.getState()
    useEtebaseStore.setState({ account: null, accountFingerprint: null } as any)
    await reopenHeldNoteText()
    expect([useNoteStore.getState().heldTextReopen, getHeldNoteDraft(item.uid)]).toEqual(['idle', undefined])

    useEtebaseStore.setState({ account: ready.account, accountFingerprint: ready.accountFingerprint } as any)
    showServerRow(collection, peerItem, PEER_BODY)

    await vi.waitFor(() => expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(DRAFT_BODY), { timeout: 6000, interval: 100 })
  })

  it('never reopens a record whose copy field is malformed, and replay holds it as unreadable', async () => {
    const { account, collection, item } = await makeSavedNote(BASE_TITLE, BASE_BODY)
    server.seed(collection, [item])
    installNoteAccount(account, collection, item)
    showServerRow(collection, item, BASE_BODY)
    await ensureFingerprint(FINGERPRINT, getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    const valid = {
      kind: 'note',
      body: { content: DRAFT_BODY, meta: { name: DRAFT_TITLE, mtime: 1 } },
      base: { revision: item.etag, digest: await sealedPayloadDigest(['note', BASE_TITLE, BASE_BODY]) },
      prior: [],
    }
    const variants: Record<string, unknown> = {
      'v1-with-copy': { v: 1, ...valid, copy: { uid: 'u', item: 'AAAA', revision: 'r', sent: ['r'] } },
      'extra-key': { v: 2, ...valid, copy: { uid: 'u', item: 'AAAA', revision: 'r', sent: ['r'], other: 1 } },
      'bad-base64': { v: 2, ...valid, copy: { uid: 'u', item: 'not base64!', revision: 'r', sent: ['r'] } },
      'empty-uid': { v: 2, ...valid, copy: { uid: '', item: 'AAAA', revision: 'r', sent: ['r'] } },
      'number-revision': { v: 2, ...valid, copy: { uid: 'u', item: 'AAAA', revision: 7, sent: [7] } },
      'no-sent': { v: 2, ...valid, copy: { uid: 'u', item: 'AAAA', revision: 'r' } },
      'empty-sent': { v: 2, ...valid, copy: { uid: 'u', item: 'AAAA', revision: 'r', sent: [] } },
      'sent-not-ending-with-revision': { v: 2, ...valid, copy: { uid: 'u', item: 'AAAA', revision: 'r', sent: ['r', 'q'] } },
      'sent-with-number': { v: 2, ...valid, copy: { uid: 'u', item: 'AAAA', revision: 'r', sent: [1, 'r'] } },
      'sent-too-long': { v: 2, ...valid, copy: { uid: 'u', item: 'AAAA', revision: 'r', sent: [...Array.from({ length: 32 }, (_, i) => `q${i}`), 'r'] } },
      'extra-top-key': { v: 2, ...valid, other: true },
    }
    for (const [name, payload] of Object.entries(variants)) {
      const uid = `${item.uid}-${name}`
      const sealed = await sealQueuePayload(JSON.stringify(payload), `${FINGERPRINT}|notes|${uid}`)
      expect(await insertIfNoOutstanding(
        { type: 'sealed-update', collectionType: 'notes', collectionUid: collection.uid, itemUid: uid, sealed: sealed!, rev: 1, held: 'base-changed' },
        queueGuard(),
      )).toBe(true)
    }

    await reopenHeldNoteText()
    for (const name of Object.keys(variants)) expect(getHeldNoteDraft(`${item.uid}-${name}`)).toBeUndefined()
    for (const record of await getAll(queueGuard())) {
      expect(await casStub(record.id, record.rev, { held: undefined, retryCount: 0 }, queueGuard())).toBe(true)
    }
    // Replay stops at the first record it cannot confirm, so it runs once per record.
    for (const _ of Object.keys(variants)) {
      await replay((entry, checkpoint) => useEtebaseStore.getState().replayQueuedMutation(entry, queueGuard(), checkpoint), queueGuard())
    }

    expect((await getAll(queueGuard())).map((record) => record.held)).toEqual(Object.keys(variants).map(() => 'unreadable'))
  })

  it('sends nothing for a well-formed stored copy that does not load as its own item', async () => {
    const { account, collection, item, peerItem, base } = await refusedText()
    const [record] = await getAll(queueGuard())
    const opened = await openRecord(record)
    // A real, loadable item whose UID is not the one the record names.
    const other = await account.getCollectionManager().getItemManager(collection).create({ name: 'OTHER 1113', mtime: 1 }, 'OTHER BODY')
    const bytes = account.getCollectionManager().getItemManager(collection).cacheSave(other)
    const forged = { ...opened, copy: { uid: 'not-the-item', item: Buffer.from(bytes).toString('base64'), revision: other.etag, sent: [other.etag] } }
    const sealed = await sealQueuePayload(JSON.stringify(forged), `${FINGERPRINT}|notes|${item.uid}`)
    expect(await casStub(record!.id, record!.rev, { sealed: sealed! }, queueGuard())).toBe(true)
    await reload(collection, peerItem)
    const before = server.transactions.length

    const result = await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)

    expect(result).toEqual({ kind: 'failed', reason: 'unconfirmed' })
    expect(server.transactions.length).toBe(before)
    expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(DRAFT_BODY)
    void base
  })

  /** The server answers the next item write with a 500: the save fails without a refusal. */
  function failNextWrite(): void {
    let fail = true
    EtebaseRequest.default = async (url: string, options: any) => {
      if (fail && String(options?.method).toLowerCase() === 'post' && url.includes('item/transaction')) {
        fail = false
        return respond(500, { detail: 'Server error' })
      }
      return server.handle(url, options)
    }
  }

  it('stores text whose save failed with an error as held retry-exhausted, reopens it, and saves it', async () => {
    const { account, collection, item } = await makeSavedNote(BASE_TITLE, BASE_BODY)
    server.seed(collection, [item])
    installNoteAccount(account, collection, item)
    showServerRow(collection, item, BASE_BODY)
    const base = { title: BASE_TITLE, content: BASE_BODY, revision: item.etag as string }
    // Online, so the failure is an error and not an offline save.
    const onLine = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine')
    Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => true })
    onTestFinished(() => {
      if (onLine) Object.defineProperty(globalThis.navigator, 'onLine', onLine)
      else delete (globalThis.navigator as any).onLine
    })
    failNextWrite()
    const reasons: unknown[] = []
    const saved = await useNoteStore.getState().updateNote(item.uid, { title: DRAFT_TITLE, content: DRAFT_BODY }, { base, onRefused: (reason) => reasons.push(reason) })
    expect([saved, reasons]).toEqual([false, []])
    // As the editor holds it.
    holdNoteDraft(item.uid, { draft: { title: DRAFT_TITLE, content: DRAFT_BODY }, base, failed: 'error' })
    await settleNoteTextForCount()

    const [record] = await getAll(queueGuard())
    expect([record?.held, (await openRecord(record))?.body.content]).toEqual(['retry-exhausted', DRAFT_BODY])
    await reload(collection, item)
    const reopened = getHeldNoteDraft(item.uid)
    expect(reopened).toMatchObject({ draft: { content: DRAFT_BODY }, failed: 'error' })
    const again = await useNoteStore.getState().updateNote(item.uid, reopened!.draft, { base: reopened!.base })
    releaseHeldNoteDraft(item.uid)
    await settleNoteTextForCount()

    expect(again).toBe(true)
    expect(await serverText(account, collection, item.uid)).toBe(DRAFT_BODY)
    expect(await getAll(queueGuard())).toEqual([])
  })

  it('copies text held after an error into the note\'s own notebook, then releases the held text and its record', async () => {
    const { account, collection, item } = await makeSavedNote(BASE_TITLE, BASE_BODY)
    server.seed(collection, [item])
    installNoteAccount(account, collection, item)
    showServerRow(collection, item, BASE_BODY)
    const base = { title: BASE_TITLE, content: BASE_BODY, revision: item.etag as string }
    const onLine = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine')
    Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => true })
    onTestFinished(() => {
      if (onLine) Object.defineProperty(globalThis.navigator, 'onLine', onLine)
      else delete (globalThis.navigator as any).onLine
    })
    failNextWrite()
    const saved = await useNoteStore.getState().updateNote(item.uid, { title: DRAFT_TITLE, content: DRAFT_BODY }, { base })
    expect(saved).toBe(false)
    // As the editor holds it, with the reason the notice's Save as a copy passes in that state.
    holdNoteDraft(item.uid, { draft: { title: DRAFT_TITLE, content: DRAFT_BODY }, base, failed: 'error' })
    await settleNoteTextForCount()
    expect((await getAll(queueGuard())).map((record) => [record.itemUid, record.held])).toEqual([[item.uid, 'retry-exhausted']])

    const copied = await useNoteStore.getState().saveNoteCopy(item.uid, {
      draft: { title: DRAFT_TITLE, content: DRAFT_BODY },
      base,
      failed: 'error',
    })
    await settleNoteTextForCount()

    expect(copied.kind).toBe('copied')
    const copies = await liveCopies(account, collection)
    expect(copies).toHaveLength(1)
    expect(new TextDecoder().decode(await copies[0].getContent())).toBe(DRAFT_BODY)
    // The original note stays at its server version.
    expect(await serverText(account, collection, item.uid)).toBe(BASE_BODY)
    expect(await getAll(queueGuard())).toEqual([])
    expect(getHeldNoteDraft(item.uid)).toBeUndefined()
  })

  it('counts a save as done when the banner\'s Retry already put the same text on the server', async () => {
    const { account, collection, item } = await makeSavedNote(BASE_TITLE, BASE_BODY)
    server.seed(collection, [item])
    installNoteAccount(account, collection, item)
    showServerRow(collection, item, BASE_BODY)
    const base = { title: BASE_TITLE, content: BASE_BODY, revision: item.etag as string }
    const onLine = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine')
    Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => true })
    onTestFinished(() => {
      if (onLine) Object.defineProperty(globalThis.navigator, 'onLine', onLine)
      else delete (globalThis.navigator as any).onLine
    })
    failNextWrite()
    expect(await useNoteStore.getState().updateNote(item.uid, { title: DRAFT_TITLE, content: DRAFT_BODY }, { base })).toBe(false)
    holdNoteDraft(item.uid, { draft: { title: DRAFT_TITLE, content: DRAFT_BODY }, base, failed: 'error' })
    await settleNoteTextForCount()
    const [record] = await getAll(queueGuard())
    expect(record?.held).toBe('retry-exhausted')
    // The banner's Retry replays the record: the text reaches the server while the page still holds it.
    expect(await casStub(record!.id, record!.rev, { held: undefined, retryCount: 0 }, queueGuard())).toBe(true)
    await replay((entry, checkpoint) => useEtebaseStore.getState().replayQueuedMutation(entry, queueGuard(), checkpoint), queueGuard())
    expect(await getAll(queueGuard())).toEqual([])
    expect(await serverText(account, collection, item.uid)).toBe(DRAFT_BODY)
    const serverRevision = async () => (await account.getCollectionManager().getItemManager(collection).fetch(item.uid)).etag
    const before = await serverRevision()

    const reasons: unknown[] = []
    const again = await useNoteStore.getState().updateNote(item.uid, { title: DRAFT_TITLE, content: DRAFT_BODY }, { base, onRefused: (reason) => reasons.push(reason) })
    releaseHeldNoteDraft(item.uid)
    await settleNoteTextForCount()

    expect([again, reasons]).toEqual([true, []])
    // Nothing was written: the server is still at the revision the replay made.
    expect(await serverRevision()).toBe(before)
    expect(await getAll(queueGuard())).toEqual([])
  })

  it('moves a stored failed text to base-changed once a later save of it is refused', async () => {
    const { item, base } = await refusedText()
    holdNoteDraft(item.uid, { draft: { title: DRAFT_TITLE, content: `${DRAFT_BODY} 2` }, base, failed: 'error' })
    await settleNoteTextForCount()
    expect((await getAll(queueGuard())).map((record) => record.held)).toEqual(['retry-exhausted'])

    holdNoteDraft(item.uid, { draft: { title: DRAFT_TITLE, content: `${DRAFT_BODY} 3` }, base, failed: 'changed' })
    await settleNoteTextForCount()

    const records = await getAll(queueGuard())
    expect(records.map((record) => record.held)).toEqual(['base-changed'])
    expect((await openRecord(records[0]))?.body.content).toBe(`${DRAFT_BODY} 3`)
  })

  it('keeps text typed after a lost copy response until the copy holds it', async () => {
    const { account, collection, item, peerItem, base } = await refusedText()
    // Save as a copy: the copy lands with the first text, and its response is lost.
    loseNextCopyResponse(item.uid)
    expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)).toEqual({ kind: 'failed', reason: 'unconfirmed' })
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    await settleNoteTextForCount()
    // The user keeps typing; that save is refused too, so the editor holds the newer text.
    const NEWER = `${DRAFT_BODY} typed after the lost response`
    holdNoteDraft(item.uid, { draft: { title: DRAFT_TITLE, content: NEWER }, base, failed: 'changed', copy: 'unconfirmed' })
    await reload(collection, peerItem)
    expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(NEWER)

    // The retry finds the copy the server already holds, with the first text.
    const retried = await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)
    expect(retried.kind).toBe('copied')
    const copyId = (retried as { id: string }).id
    const copies = await liveCopies(account, collection)
    expect(copies.map((copy: any) => copy.uid)).toEqual([copyId])
    expect(new TextDecoder().decode(await copies[0].getContent())).toBe(DRAFT_BODY)
    await settleNoteTextForCount()
    expect((await getAll(queueGuard())).map((record) => [record.itemUid, record.held])).toEqual([[copyId, 'retry-exhausted']])
    expect(JSON.stringify(await readAllRecords('silentsuite-offline-queue', 'mutations'))).not.toContain('typed after the lost response')

    // A second reload before the newer text reached the server: it is still there, on the copy.
    await reload(collection, peerItem)

    expect(getHeldNoteDraft(copyId)?.draft.content).toBe(NEWER)
    expect(useNoteStore.getState().notes.some((note) => note.id === copyId)).toBe(true)
    // It reopens as text the server has not confirmed, which saves again when its note opens,
    // onto the copy at the revision this tab sent; nothing is held after that.
    const reopened = getHeldNoteDraft(copyId)!
    expect(reopened.failed).toBe('error')
    expect(await useNoteStore.getState().updateNote(copyId, reopened.draft, { base: reopened.base })).toBe(true)
    releaseHeldNoteDraft(copyId)
    await settleNoteTextForCount()
    expect(await serverText(account, collection, copyId)).toBe(NEWER)
    expect(await getAll(queueGuard())).toEqual([])
  })

  it('keeps text typed after two lost copy responses until the copy holds it', async () => {
    const { account, collection, item, peerItem, base } = await refusedText()
    loseNextCopyResponse(item.uid)
    expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)).toEqual({ kind: 'failed', reason: 'unconfirmed' })
    const NEWER = `${DRAFT_BODY} typed after the lost response`
    holdNoteDraft(item.uid, { draft: { title: DRAFT_TITLE, content: NEWER }, base, failed: 'changed', copy: 'unconfirmed' })
    // The retry sends the newer text under the same UID; the server answers with a 409 for
    // the copy it already holds, and that answer is lost too.
    loseNextCopyResponse(item.uid)
    expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)).toEqual({ kind: 'failed', reason: 'unconfirmed' })
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    await reload(collection, peerItem)
    expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(NEWER)

    // After the reload the page knows the copy's first revision as one it sent.
    const retried = await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)
    expect(retried.kind).toBe('copied')
    const copyId = (retried as { id: string }).id
    const copies = await liveCopies(account, collection)
    expect(copies.map((copy: any) => copy.uid)).toEqual([copyId])
    expect(new TextDecoder().decode(await copies[0].getContent())).toBe(DRAFT_BODY)

    await reload(collection, peerItem)

    expect(getHeldNoteDraft(item.uid)).toBeUndefined()
    const reopened = getHeldNoteDraft(copyId)!
    expect(reopened.draft.content).toBe(NEWER)
    expect(await useNoteStore.getState().updateNote(copyId, reopened.draft, { base: reopened.base })).toBe(true)
    releaseHeldNoteDraft(copyId)
    await settleNoteTextForCount()
    expect(await serverText(account, collection, copyId)).toBe(NEWER)
    expect(await getAll(queueGuard())).toEqual([])
  })

  it('keeps text on its note while the copy\'s record cannot be written', async () => {
    const { account, collection, item, peerItem, base } = await refusedText()
    loseNextCopyResponse(item.uid)
    expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)).toEqual({ kind: 'failed', reason: 'unconfirmed' })
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    const NEWER = `${DRAFT_BODY} typed after the lost response`
    holdNoteDraft(item.uid, { draft: { title: DRAFT_TITLE, content: NEWER }, base, failed: 'changed', copy: 'unconfirmed' })
    await settleNoteTextForCount()
    // Another tab queued an edit of the copy, so no record for the copy can be written now.
    const [landed] = await liveCopies(account, collection)
    const blocking = await sealQueuePayload('{}', `${FINGERPRINT}|notes|${landed.uid}`)
    expect(await insertIfNoOutstanding(
      { type: 'sealed-update', collectionType: 'notes', collectionUid: collection.uid, itemUid: landed.uid, sealed: blocking!, rev: 1 },
      queueGuard(),
    )).toBe(true)

    expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)).toEqual({ kind: 'failed', reason: 'unconfirmed' })
    expect(getHeldNoteDraft(landed.uid)).toBeUndefined()
    await reload(collection, peerItem)
    expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(NEWER)

    const [queued] = (await getAll(queueGuard())).filter((record) => record.itemUid === landed.uid)
    expect(await casStub(queued!.id, queued!.rev, 'delete', queueGuard())).toBe(true)
    expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)).toEqual({ kind: 'copied', id: landed.uid })
    await reload(collection, peerItem)
    expect(getHeldNoteDraft(item.uid)).toBeUndefined()
    expect(getHeldNoteDraft(landed.uid)?.draft.content).toBe(NEWER)
  })

  it('makes a new copy when the copy changed elsewhere and a reload hides which text reached it', async () => {
    const { account, collection, item, peerItem, base } = await refusedText()
    loseNextCopyResponse(item.uid)
    expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)).toEqual({ kind: 'failed', reason: 'unconfirmed' })
    const NEWER = `${DRAFT_BODY} typed after the lost response`
    holdNoteDraft(item.uid, { draft: { title: DRAFT_TITLE, content: NEWER }, base, failed: 'changed', copy: 'unconfirmed' })
    loseNextCopyResponse(item.uid)
    expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)).toEqual({ kind: 'failed', reason: 'unconfirmed' })
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    await reload(collection, peerItem)
    // Another device opened the copy, which holds the first text, and edited it.
    const OTHER = 'OTHER DEVICE BODY 1113'
    const [landed] = await liveCopies(account, collection)
    expect(new TextDecoder().decode(await landed.getContent())).toBe(DRAFT_BODY)
    await landed.setContent(OTHER)
    await account.getCollectionManager().getItemManager(collection).transaction([landed])

    expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)).toEqual({ kind: 'failed', reason: 'changed' })
    expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(NEWER)
    expect(getHeldNoteDraft(landed.uid)).toBeUndefined()
    await reload(collection, peerItem)
    expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(NEWER)

    // The record no longer names the changed copy, so Save as a copy makes a new one.
    const again = await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)
    expect(again.kind).toBe('copied')
    const copyId = (again as { id: string }).id
    expect(copyId).not.toBe(landed.uid)
    expect(await serverText(account, collection, copyId)).toBe(NEWER)
    expect(await serverText(account, collection, landed.uid)).toBe(OTHER)
    await reload(collection, peerItem)
    expect(getHeldNoteDraft(item.uid)).toBeUndefined()
    expect(getHeldNoteDraft(copyId)).toBeUndefined()
    expect(await getAll(queueGuard())).toEqual([])
  })

  it('makes a new copy when the copy changed elsewhere before newer text reached it', async () => {
    const { account, collection, item, base } = await refusedText()
    loseNextCopyResponse(item.uid)
    expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)).toEqual({ kind: 'failed', reason: 'unconfirmed' })
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    const NEWER = `${DRAFT_BODY} typed after the lost response`
    holdNoteDraft(item.uid, { draft: { title: DRAFT_TITLE, content: NEWER }, base, failed: 'changed', copy: 'unconfirmed' })
    const OTHER = 'OTHER DEVICE BODY 1113'
    const [landed] = await liveCopies(account, collection)
    await landed.setContent(OTHER)
    await account.getCollectionManager().getItemManager(collection).transaction([landed])

    expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)).toEqual({ kind: 'failed', reason: 'changed' })
    expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(NEWER)
    expect(getHeldNoteDraft(landed.uid)).toBeUndefined()

    const again = await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)
    expect(again.kind).toBe('copied')
    const copyId = (again as { id: string }).id
    expect(copyId).not.toBe(landed.uid)
    expect(await serverText(account, collection, copyId)).toBe(NEWER)
    expect(await serverText(account, collection, landed.uid)).toBe(OTHER)
  })

  it('never replaces text the copy already holds', async () => {
    const { account, collection, item, base } = await refusedText()
    loseNextCopyResponse(item.uid)
    expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)).toEqual({ kind: 'failed', reason: 'unconfirmed' })
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    const NEWER = `${DRAFT_BODY} typed after the lost response`
    holdNoteDraft(item.uid, { draft: { title: DRAFT_TITLE, content: NEWER }, base, failed: 'changed', copy: 'unconfirmed' })
    // A sync listed the copy, and the user's own edit of it failed to save.
    const [landed] = await liveCopies(account, collection)
    const COPY_EDIT = 'TYPED IN THE COPY 1113'
    holdNoteDraft(landed.uid, { draft: { title: COPY_TITLE, content: COPY_EDIT }, base: { title: COPY_TITLE, content: DRAFT_BODY, revision: landed.etag }, failed: 'error' })

    expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)).toEqual({ kind: 'failed', reason: 'unconfirmed' })

    expect(getHeldNoteDraft(landed.uid)?.draft.content).toBe(COPY_EDIT)
    expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(NEWER)
    expect(await serverText(account, collection, landed.uid)).toBe(DRAFT_BODY)
  })

  it('puts newer text on the copy once it reaches the revision cap', async () => {
    const { account, collection, item, peerItem, base } = await refusedText()
    // Every answer is lost, with an edit before each retry, until the cap is reached.
    for (let i = 0; i < MAX_NOTE_COPY_REVISIONS; i++) {
      holdNoteDraft(item.uid, { draft: { title: DRAFT_TITLE, content: `${DRAFT_BODY} ${i}` }, base, failed: 'changed', ...(i > 0 ? { copy: 'unconfirmed' as const } : {}) })
      loseNextCopyResponse(item.uid)
      expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)).toEqual({ kind: 'failed', reason: 'unconfirmed' })
    }
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    const NEWEST = `${DRAFT_BODY} newest`
    holdNoteDraft(item.uid, { draft: { title: DRAFT_TITLE, content: NEWEST }, base, failed: 'changed', copy: 'unconfirmed' })
    await reload(collection, peerItem)
    const [record] = await getAll(queueGuard())
    expect((await openRecord(record)).copy.sent).toHaveLength(MAX_NOTE_COPY_REVISIONS)

    const result = await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)

    expect(result.kind).toBe('copied')
    const copyId = (result as { id: string }).id
    expect(await serverText(account, collection, copyId)).toBe(`${DRAFT_BODY} 0`)
    await reload(collection, peerItem)
    expect(getHeldNoteDraft(item.uid)).toBeUndefined()
    expect(getHeldNoteDraft(copyId)?.draft.content).toBe(NEWEST)
  })

  it('leaves a record alone while an editor closing on its note still has a save running', async () => {
    const { collection, item, peerItem } = await refusedText()
    await settleNoteTextForCount()
    resetNoteLifecycle()
    showServerRow(collection, peerItem, PEER_BODY)
    // After the reload the note was opened and typed in before the reopen ran; its editor closed with a save running.
    beginClosingNoteSave(item.uid)

    await reopenHeldNoteText()

    expect(getHeldNoteDraft(item.uid)).toBeUndefined()
    // That save is accepted: it releases the note, and the record it never showed stays.
    releaseHeldNoteDraft(item.uid)
    endClosingNoteSave(item.uid)
    await settleNoteTextForCount()
    expect(await getAll(queueGuard())).toHaveLength(1)
    await reload(collection, peerItem)
    expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(DRAFT_BODY)
  })

  it('keeps a reopened held text when the page already holds newer text for the note', async () => {
    const { collection, item, base } = await refusedText()
    const newer: HeldNoteDraft = { draft: { title: DRAFT_TITLE, content: `${DRAFT_BODY} newer` }, base, failed: 'changed' }
    holdNoteDraft(item.uid, newer)
    await settleNoteTextForCount()

    await reopenHeldNoteText()

    expect(getHeldNoteDraft(item.uid)).toBe(newer)
    const opened = await openRecord((await getAll(queueGuard()))[0])
    expect([opened.body.content, collection.uid]).toEqual([`${DRAFT_BODY} newer`, collection.uid])
  })
})
