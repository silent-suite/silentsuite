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

import { useEtebaseStore } from '../use-etebase-store'
import { resetNoteLifecycle, useNoteStore } from '../use-note-store'
import { useNotebookStore } from '../use-notebook-store'
import { useAuthStore } from '../use-auth-store'
import { EtebaseHelpers, EtebaseRequest, ReferenceServer, deleteDatabase, installNoteAccount, makeSavedNote } from './web744-sdk-fixture'

// etebase-js #51: setContent splits content over 16 KiB into chunks of at least 16 KiB, keeps one
// copy of each repeated chunk, and stores a header that orders the chunks. The stock SDK wrote
// that header wrong whenever a chunk repeated: the save succeeded, and reads of the revision then
// threw or returned the wrong text. SilentSuite's Etebase patch carries the fix from etebase-js #54.
// These run the real SDK and crypto through the web Notes paths into the reference server.

vi.setConfig({ testTimeout: 60_000 })

const TITLE = 'Long note'
const BASE_BODY = 'Short body before the paste.'

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const WORDS = ('the a meeting note plan budget review draft client project team update deadline call email '
  + 'report schedule follow up action item owner risk issue design change release test build server sync '
  + 'calendar contact task list weekly monthly quarter goal metric customer order invoice payment summary '
  + 'agenda minutes decision question answer idea research travel booking hotel flight dinner recipe garden').split(' ')

/** Deterministic prose of `bytes` ASCII characters. */
function prose(bytes: number, seed: number): string {
  const random = mulberry32(seed)
  let out = ''
  while (out.length < bytes) {
    const words = Array.from({ length: 6 + Math.floor(random() * 14) }, () => WORDS[Math.floor(random() * WORDS.length)]!)
    const sentence = words.join(' ')
    out += sentence[0]!.toUpperCase() + sentence.slice(1) + (random() < 0.15 ? '.\n\n' : '. ')
  }
  return out.slice(0, bytes)
}

// Two identical 64 KiB chunks and a tail. The stock header was wrong for every shuffle of them.
const ONE_CHARACTER = '='.repeat(140_000)
// A 40,000-byte block pasted three times between unique text: 132,000 bytes, two repeated chunks.
const PASTED_BLOCK = prose(6_000, 2) + prose(40_000, 3).repeat(3) + prose(6_000, 4)

/** The stored revision's chunk layout, read with the item's own key: kept chunks and header. */
function chunkLayout(item: any): { kept: number; indices: number[] } {
  const chunks = item.encryptedItem.content.chunks
  if (chunks.length < 2) return { kept: chunks.length, indices: [] }
  const header = EtebaseHelpers.msgpackDecode(EtebaseHelpers.bufferUnpad(item.cryptoManager.decrypt(chunks[chunks.length - 1][1])))
  return { kept: chunks.length - 1, indices: header[0] }
}

/** True when the revision's content split into more chunks than it keeps: a chunk repeated. */
function keptOneCopyOfARepeatedChunk(item: any): boolean {
  const { kept, indices } = chunkLayout(item)
  return indices.length > kept
}

/** Replaces the revision's header and seals the revision again, as a writer would. */
function rewriteChunkHeader(item: any, indices: number[]) {
  const { msgpackEncode, bufferPad, toBase64 } = EtebaseHelpers
  const revision = item.encryptedItem.content
  const additionalData = item.encryptedItem.getAdditionalMacData()
  const meta = revision.getMeta(item.cryptoManager, additionalData)
  const header = msgpackEncode([indices])
  revision.chunks = [
    ...revision.chunks.slice(0, -1),
    [toBase64(item.cryptoManager.calculateMac(header)), item.cryptoManager.encrypt(bufferPad(header))],
  ]
  revision.setMeta(item.cryptoManager, additionalData, meta)
}

describe('#51 long notes with repeated chunks (real SDK, web Notes paths)', () => {
  const originalRequest = EtebaseRequest.default
  let server: ReferenceServer

  beforeEach(async () => {
    await resetOfflineQueue()
    await resetDataCache()
    await deleteDatabase('silentsuite-offline-queue')
    await deleteDatabase('silentsuite-data-cache')
    resetNoteLifecycle()
    toastMock.showErrorToast.mockClear()
    server = new ReferenceServer()
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    useAuthStore.setState({ canWrite: () => true } as any)
  })

  afterEach(() => {
    EtebaseRequest.default = originalRequest
    resetNoteLifecycle()
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useNoteStore.setState({ notes: [] })
  })

  /** A short saved note on the server, shown in the list and open for editing. */
  async function shortNote() {
    const { account, collection, item } = await makeSavedNote(TITLE, BASE_BODY)
    server.seed(collection, [item])
    installNoteAccount(account, collection, item)
    useNotebookStore.setState({ lists: [{ id: collection.uid, name: 'Notebook 51', color: '#fff', visible: true, accessLevel: 2 }] } as any)
    const at = new Date(1000)
    useNoteStore.setState({
      notes: [{ id: item.uid, uid: item.uid, title: TITLE, content: BASE_BODY, notebookId: collection.uid, created_at: at, updated_at: at, revision: item.etag }],
    } as any)
    return { account, collection, item }
  }

  /** The item as another client lists it from the server. */
  async function listed(account: any, collection: any, uid: string): Promise<any> {
    const response = await account.getCollectionManager().getItemManager(collection).list()
    const found = response.data.find((candidate: any) => candidate.uid === uid)
    if (!found) throw new Error('not on the server')
    return found
  }

  /** How a read of the item's content went: 'as saved', 'wrong text', or the error it threw. */
  async function readOutcome(item: any, expected: string): Promise<string> {
    try {
      return new TextDecoder().decode(await item.getContent()) === expected ? 'as saved' : 'wrong text'
    } catch (err) {
      return `${(err as Error).name}: ${(err as Error).message}`
    }
  }

  /** The editor's save of `body` over the short note, then the server's copy as another client reads it. */
  async function saveAndReadBack(body: string): Promise<{ saved: boolean; repeated: boolean; read: string }> {
    const { account, collection, item } = await shortNote()
    const saved = await useNoteStore.getState().updateNote(item.uid, { content: body }, { base: { title: TITLE, content: BASE_BODY, revision: item.etag } })
    const stored = await listed(account, collection, item.uid)
    return { saved, repeated: keptOneCopyOfARepeatedChunk(stored), read: await readOutcome(stored, body) }
  }

  it('saves 140,000 copies of one character, and the server copy reads back as saved', async () => {
    for (let run = 0; run < 5; run++) {
      const { saved, repeated, read } = await saveAndReadBack(ONE_CHARACTER)
      expect([saved, repeated], `save ${run + 1}`).toEqual([true, true])
      expect(read, `save ${run + 1}`).toBe('as saved')
    }
    expect(toastMock.showErrorToast).not.toHaveBeenCalled()
  })

  it('saves a 40 KB block pasted three times 20 times, and every server copy reads back as saved', async () => {
    for (let run = 0; run < 20; run++) {
      const { saved, repeated, read } = await saveAndReadBack(PASTED_BLOCK)
      expect([saved, repeated], `save ${run + 1}`).toEqual([true, true])
      expect(read, `save ${run + 1}`).toBe('as saved')
    }
    expect(toastMock.showErrorToast).not.toHaveBeenCalled()
  })

  it.each([
    ['140,000 copies of one character', ONE_CHARACTER],
    ['a 40 KB block pasted three times', PASTED_BLOCK],
  ])('Save as a copy of %s reads back from the server as saved', async (_name, body) => {
    const { account, collection, item } = await shortNote()
    const held = { draft: { title: TITLE, content: body }, base: { title: TITLE, content: BASE_BODY, revision: item.etag as string }, failed: 'changed' as const }

    const result = await useNoteStore.getState().saveNoteCopy(item.uid, held)

    expect(result.kind).toBe('copied')
    const copy = await listed(account, collection, (result as { id: string }).id)
    expect(keptOneCopyOfARepeatedChunk(copy)).toBe(true)
    expect(await readOutcome(copy, body)).toBe('as saved')
  })

  it('names an index past the kept chunks, as the stock writer stored them, as an IntegrityError', async () => {
    const { account, collection, item } = await makeSavedNote(TITLE, ONE_CHARACTER)
    expect(chunkLayout(item).kept).toBe(2)
    // The stock header for [A, A, B] shuffled to [B, A, A]: kept [B, A], indices [1, 2, 1].
    rewriteChunkHeader(item, [1, 2, 1])
    server.seed(collection, [item])

    const stored = await listed(account, collection, item.uid)

    expect(chunkLayout(stored)).toEqual({ kept: 2, indices: [1, 2, 1] })
    await expect(stored.getContent()).rejects.toMatchObject({ name: 'IntegrityError', message: 'Invalid chunk index' })
  })
})
