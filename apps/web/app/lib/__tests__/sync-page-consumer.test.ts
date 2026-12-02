import { describe, expect, it, vi } from 'vitest'
import * as core from '@silentsuite/core'
import { createWebPageConsumer } from '../sync-page-consumer'
import { useEtebaseStore } from '../../stores/use-etebase-store'
import { useContactStore } from '../../stores/use-contact-store'
import { getAccountEpoch } from '../account-epoch'

vi.mock('../birthday-calendar/trigger', () => ({ requestBirthdayReconcile: vi.fn() }))

function item(uid: string, name: string) {
  return {
    uid, isDeleted: false, etag: name, encryptedItem: { lastEtag: name },
    getMeta: () => ({}),
    getContent: vi.fn(async () => `BEGIN:VCARD\r\nVERSION:3.0\r\nFN:${name}\r\nN:${name};;;;\r\nEND:VCARD\r\n`),
  }
}

function books() {
  const account = {}
  useEtebaseStore.setState(s => ({
    account, collections: { ...s.collections, contacts: [{ uid: 'a' }, { uid: 'b' }] },
    domainLoadState: { ...s.domainLoadState, contacts: 'loaded' },
    itemCache: new Map(), itemTypeMap: new Map(), itemCollectionMap: new Map(),
  }))
  useContactStore.setState({contacts: []})
  const spy = vi.fn(core.deserializeContact)
  const consumer = createWebPageConsumer({ ...core, deserializeContact: spy }, account, getAccountEpoch())
  return { spy, begin: (book = 'a') => consumer.begin('etebase.vcard', book)! }
}

describe('contact page application', () => {
  it('reads and parses one changed contact in a thousand and keeps both books', async () => {
    const { spy, begin } = books()
    const rows = Array.from({length: 1000}, (_, i) => item(String(i), 'Original ' + i))
    await begin()(rows as never, true, () => true)
    await begin('b')([item('sibling', 'Sibling')] as never, true, () => true)
    spy.mockClear()
    const update = item('550', 'Edited')
    await begin()([update] as never, false, () => true)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(rows.reduce((total, row) => total + row.getContent.mock.calls.length, 0)).toBe(1000)
    expect(update.getContent).toHaveBeenCalledTimes(1)
    const shown = useContactStore.getState().contacts
    expect(shown).toHaveLength(1001)
    expect(shown[550]).toMatchObject({displayName: 'Edited', revision: 'Edited', listId: 'a'})
    expect(shown.at(-1)?.listId).toBe('b')
  })

  it('rejects a stale read even when the SDK saves a new revision on the same object', async () => {
    const { begin } = books()
    const local = item('id', 'before')
    await begin()([local] as never, true, () => true)
    const pending = begin()
    local.etag = local.encryptedItem.lastEtag = 'local'
    await expect(pending([item('id', 'stale')] as never, false, () => true)).rejects.toThrow('Local item changed')
    expect(useEtebaseStore.getState().itemCache.get('id')).toBe(local)
  })

  it('retains the last good view on corrupt deltas and skips the bad row on full replacement', async () => {
    const { begin } = books()
    await begin()([item('gone', 'Deleted during gap')] as never, true, () => true)
    const corrupt = item('broken', 'Broken')
    corrupt.getContent.mockRejectedValue(new Error('unreadable'))
    const batch = [corrupt, item('good', 'Readable')]
    await expect(begin()(batch as never, false, () => true)).rejects.toThrow('Unreadable')
    expect(useContactStore.getState().contacts.map(c => c.id)).toEqual(['gone'])
    await begin()(batch as never, true, () => true)
    expect(useContactStore.getState().contacts.map(c => c.id)).toEqual(['good'])
  })
})
