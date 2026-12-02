import { afterEach, describe, expect, it, vi } from 'vitest'
import * as core from '@silentsuite/core'
import { createWebPageConsumer } from '../sync-page-consumer'
import { useEtebaseStore } from '../../stores/use-etebase-store'
import { useContactStore } from '../../stores/use-contact-store'
import { getAccountEpoch } from '../account-epoch'

afterEach(() => vi.useRealTimers())

vi.mock('../birthday-calendar/trigger', () => ({ requestBirthdayReconcile: vi.fn() }))

function item(uid: string, name: string) {
  return {
    uid, isDeleted: false, etag: name, encryptedItem: { lastEtag: name },
    getMeta: () => ({}),
    getContent: vi.fn(async () => `BEGIN:VCARD\r\nVERSION:3.0\r\nUID:${uid}\r\nFN:${name}\r\nN:${name};;;;\r\nEND:VCARD\r\n`),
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
  return { spy, begin: (book = 'a') => {
    const read = consumer.begin('etebase.vcard', book)!
    return async (...args: Parameters<typeof read>) => {
      const page = await read(...args)
      if (page) { page.check(); page.publish() }
    }
  } }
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

describe.each([
  ['contacts', 'etebase.vcard'], ['calendar', 'etebase.vevent'], ['tasks', 'etebase.vtodo'], ['notes', 'etebase.md.note'],
] as const)('%s delta equivalence', (domain, type) => {
  it('matches a fresh two-collection snapshot after mixed and repeated pages', async () => {
    vi.useFakeTimers({toFake: ['Date']})
    vi.setSystemTime(new Date('2026-01-01T10:00:00Z'))
    const {useCalendarStore} = await import('../../stores/use-calendar-store')
    const {useTaskStore} = await import('../../stores/use-task-store')
    const {useNoteStore} = await import('../../stores/use-note-store')
    books()
    const account = useEtebaseStore.getState().account
    const reset = () => {
      useEtebaseStore.setState(s => ({
        collections: { ...s.collections, [domain]: [{uid: 'a'}, {uid: 'b'}] },
        domainLoadState: {...s.domainLoadState, [domain]: 'loaded'},
        itemCache: new Map(), itemTypeMap: new Map(), itemCollectionMap: new Map(),
      }))
      useCalendarStore.setState({events: []})
      useTaskStore.setState({tasks: []})
      useNoteStore.setState({notes: []})
      useContactStore.setState({contacts: []})
    }
    const rows = () => ({
      calendar: useCalendarStore.getState().events, tasks: useTaskStore.getState().tasks,
      contacts: useContactStore.getState().contacts, notes: useNoteStore.getState().notes,
    })[domain]
    const record = (id: string, title: string) => {
      const row = item(id, title)
      row.getMeta = () => ({name: title, mtime: 1700000000000})
      if (domain === 'tasks' || domain === 'calendar') {
        const kind = domain === 'tasks' ? 'VTODO' : 'VEVENT'
        row.getContent.mockResolvedValue(['BEGIN:VCALENDAR','VERSION:2.0','BEGIN:' + kind,
          'UID:logical-' + id,'SUMMARY:' + title,'DTSTART:20260101T100000Z','DTEND:20260101T110000Z',
          'RRULE:FREQ=WEEKLY','STATUS:COMPLETED','END:' + kind,'END:VCALENDAR'].join('\r\n'))
      } else if (domain === 'notes') row.getContent.mockResolvedValue(title)
      return row
    }
    const apply = async (book: string, items: ReturnType<typeof record>[], snapshot: boolean) => {
      const consumer = createWebPageConsumer(core, account, getAccountEpoch())
      const page = await consumer.begin(type, book)!(items as never, snapshot, () => true)
      if (page) { page.check(); page.publish() }
    }
    reset()
    const a = record('first', 'old')
    const b = record('removed', 'old')
    const other = record('other', 'other')
    await apply('a', [a,b], true)
    await apply('b', [other], true)
    const update = record('first', 'new')
    const added = record('created', 'new')
    const mixed = [added, update, {...b, isDeleted: true}]
    await apply('a', mixed, false)
    await apply('a', mixed, false)
    const ordered = () => [...rows()].sort((a,b) => a.id.localeCompare(b.id))
    const after = ordered()
    expect(after.map(r => r.id)).toEqual(['created', 'first', 'other'])
    reset()
    await apply('a', [update, added], true)
    await apply('b', [other], true)
    expect(after).toEqual(ordered())
  })
})

it('rejects a delayed page after switching to an account with the same collection and item ids', async () => {
  const { begin } = books()
  await begin()([item('shared-id', 'first account')] as never, true, () => true)
  const pending = begin()
  const changed = item('shared-id', 'late')
  let release!: () => void
  const pause = new Promise<void>(resolve => { release = resolve })
  changed.getContent.mockImplementationOnce(async () => { await pause; return '' })
  const applying = pending([changed] as never, false, () => true)
  const other = books()
  await other.begin()([item('shared-id', 'second account')] as never, true, () => true)
  release()
  await expect(applying).rejects.toThrow('Collection changed')
  expect(useContactStore.getState().contacts[0]?.displayName).toBe('second account')
})

it('preserves a local visible edit made before the remote read finishes', async () => {
  const {begin} = books()
  await begin()([item('shared-id', 'before')] as never, true, () => true)
  const pending = begin()
  useContactStore.setState(s => ({contacts: s.contacts.map(row => ({...row, displayName: 'local edit'}))}))
  await expect(pending([item('shared-id', 'older')] as never, false, () => true)).rejects.toThrow('Local edit')
  expect(useContactStore.getState().contacts[0]?.displayName).toBe('local edit')
})
