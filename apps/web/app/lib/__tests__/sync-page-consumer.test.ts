import { afterEach, onTestFinished, describe, expect, it, vi } from 'vitest'
import * as core from '@silentsuite/core'
import { createWebPageConsumer } from '../sync-page-consumer'
import { useEtebaseStore } from '../../stores/use-etebase-store'
import { useContactStore } from '../../stores/use-contact-store'
import { useNoteStore } from '../../stores/use-note-store'
import { useSyncStore } from '../../stores/use-sync-store'
import { getAccountEpoch } from '../account-epoch'

afterEach(() => vi.useRealTimers())

vi.mock('../birthday-calendar/trigger', () => ({ requestBirthdayReconcile: vi.fn() }))
// A refused session token ends the session in the auth store (#1267); here only that it was asked to.
const refusal = vi.hoisted(() => ({ endSessionOnSyncRefusal: vi.fn(async () => true) }))
vi.mock('../sync-session-refusal', async (importOriginal) => ({ ...await importOriginal<object>(), ...refusal }))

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

describe('a sync stage the server refuses (#1267)', () => {
  it('asks to end the session for a failed stage of the shown account, and not for a recovered one', () => {
    const account = {}
    useEtebaseStore.setState({ account })
    const consumer = createWebPageConsumer(core, account, getAccountEpoch())
    const unauthorized = Object.assign(new Error('synthetic refusal'), { name: 'UnauthorizedError' })
    refusal.endSessionOnSyncRefusal.mockClear()

    consumer.observeStage?.('etebase.vcard', 'download' as never, true, Date.now())
    expect(refusal.endSessionOnSyncRefusal).not.toHaveBeenCalled()
    consumer.observeStage?.('etebase.vcard', 'download' as never, false, Date.now(), unauthorized)
    expect(refusal.endSessionOnSyncRefusal).toHaveBeenCalledWith(unauthorized)
  })
})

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

describe('note page application', () => {
  function note(uid: string, name: string, unreadable?: 'meta' | 'body') {
    return {
      uid, isDeleted: false, etag: name, encryptedItem: { lastEtag: name },
      getMeta: unreadable === 'meta' ? () => { throw new Error('metadata does not decode') } : () => ({ name, mtime: 1700000000000 }),
      getContent: unreadable === 'body' ? vi.fn(async () => { throw new Error('body does not decode') }) : vi.fn(async () => name),
    }
  }

  function notebooks() {
    const account = {}
    useEtebaseStore.setState(s => ({
      account, collections: { ...s.collections, notes: [{ uid: 'a' }, { uid: 'b' }] },
      domainLoadState: { ...s.domainLoadState, notes: 'loaded' },
      itemCache: new Map(), itemTypeMap: new Map(), itemCollectionMap: new Map(),
    }) as never)
    useNoteStore.setState({ notes: [] })
    useSyncStore.getState().setPartialLoad(false, 0)
    const consumer = createWebPageConsumer(core, account, getAccountEpoch())
    const run = async (items: unknown[], snapshot: boolean) => {
      const page = await consumer.begin('etebase.md.note', 'a')!(items as never, snapshot, () => true)
      if (page) { page.check(); page.publish() }
    }
    return { consumer, run }
  }

  const shownIds = () => useNoteStore.getState().notes.map((shown) => shown.id)

  it('leaves out a changed note whose metadata does not decode, as a full listing does, and Notes stays loaded', async () => {
    const { run } = notebooks()
    await run([note('good', 'Good'), note('other', 'Other')], true)
    expect(shownIds()).toEqual(['good', 'other'])

    // Another device saved a revision of it that this browser cannot decode.
    await run([note('other', 'Other', 'meta')], false)

    expect(shownIds()).toEqual(['good'])
    expect(useEtebaseStore.getState().itemCache.has('other')).toBe(false)
    expect(useEtebaseStore.getState().domainLoadState.notes).toBe('loaded')
    expect(useSyncStore.getState().partialLoad).toBe(false)
  })

  it('still fails a delta page whose changed note body cannot be read: Notes shows failed until a full listing leaves it out', async () => {
    const { consumer, run } = notebooks()
    await run([note('good', 'Good')], true)
    expect(useEtebaseStore.getState().domainLoadState.notes).toBe('loaded')

    const bad = note('bad', 'Bad', 'body')
    await expect(run([bad], false)).rejects.toThrow('Unreadable changed item')
    // What core sync does with that error: the collection read failed.
    consumer.collectionReadFailed!('etebase.md.note', 'a')
    expect(useEtebaseStore.getState().domainLoadState.notes).toBe('failed')
    expect(useSyncStore.getState().partialLoad).toBe(true)
    expect(consumer.needsDomainSnapshot!('etebase.md.note')).toBe(true)

    // The next poll lists the notebook in full, which leaves the note out.
    await run([note('good', 'Good'), bad], true)
    consumer.domainSnapshotApplied!('etebase.md.note')
    expect(useEtebaseStore.getState().domainLoadState.notes).toBe('loaded')
    expect(useSyncStore.getState().partialLoad).toBe(false)
    expect(shownIds()).toEqual(['good'])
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

type TestDomain = 'notes' | 'tasks' | 'calendar' | 'contacts'

function sdkRow(domain: TestDomain, uid: string, value: string, revision = value) {
  const row = item(uid, revision)
  const kind = domain === 'calendar' ? 'VEVENT' : 'VTODO'
  if (domain === 'tasks' || domain === 'calendar') {
    row.getContent.mockResolvedValue(['BEGIN:VCALENDAR','VERSION:2.0','BEGIN:' + kind,
      'UID:' + uid,'SUMMARY:' + value,'DTSTART:20260101T100000Z','DTEND:20260101T110000Z',
      'END:' + kind,'END:VCALENDAR'].join('\r\n'))
  } else if (domain === 'notes') row.getContent.mockResolvedValue(value)
  row.getMeta = () => ({name: value, mtime: 1700000000000})
  return row
}

async function livePoll(domain: TestDomain, initial: ReturnType<typeof sdkRow>[]) {
  const types = { notes: 'etebase.md.note', contacts: 'etebase.vcard', tasks: 'etebase.vtodo', calendar: 'etebase.vevent' } as const
  const list = vi.fn(async (_options: {stoken?: string}) => ({data: initial, done: true, stoken: 'base'}))
  const manager = {fetch: async () => ({uid: 'a'}), getItemManager: () => ({list})}
  const account = {getCollectionManager: () => manager}
  useEtebaseStore.setState(s => ({
    account, accountFingerprint: null, collections: {...s.collections, [domain]: [{uid: 'a'}]},
    domainLoadState: {...s.domainLoadState, [domain]: 'loaded'},
    itemCache: new Map(), itemTypeMap: new Map(), itemCollectionMap: new Map(),
  }))
  const observer = vi.fn()
  const engine = new core.SyncEngine({serverUrl: 'http://fixture.localhost'}, observer,
    createWebPageConsumer(core, account, getAccountEpoch()))
  engine.trackCollection(types[domain], 'a')
  await engine.start(account as never)
  onTestFinished(() => engine.stop())
  return {engine, list, observer}
}

function gate() {
  let open!: () => void
  const wait = new Promise<void>(resolve => { open = resolve })
  return {open, wait}
}

it.each([false, true])('defers a paused note read during autosave and retries the same kind of listing (snapshot %s)', async (snapshot) => {
  const {useNoteStore, resetNoteLifecycle} = await import('../../stores/use-note-store')
  const {useAuthStore} = await import('../../stores/use-auth-store')
  resetNoteLifecycle()
  useNoteStore.setState({notes: []})
  const existing = sdkRow('notes','n','server','r1')
  const {engine, list, observer} = await livePoll('notes',[existing])
  const prior = useEtebaseStore.getState().updateItem
  const auth = useAuthStore.getState().canWrite
  const writable = useNoteStore.getState().canWriteNote
  useAuthStore.setState({canWrite: () => true})
  useNoteStore.setState({canWriteNote: () => true})
  useEtebaseStore.setState({updateItem: async (_domain,_id,_content, opts) => {
    existing.etag = existing.encryptedItem.lastEtag = 'r2'
    opts?.onSaved?.('r2','r1')
    return 'remote'
  }})
  onTestFinished(() => {
    useAuthStore.setState({canWrite: auth})
    useNoteStore.setState({canWriteNote: writable})
    useEtebaseStore.setState({updateItem: prior})
    resetNoteLifecycle()
  })
  const reading = gate(), resume = gate()
  const stale = sdkRow('notes','n','older','r1')
  stale.getContent.mockImplementationOnce(async () => {reading.open(); await resume.wait; return 'older'})
  list.mockResolvedValue({data:[stale], done:true, stoken:'next'})
  const interrupted = snapshot ? engine.refreshSnapshots() : engine.syncNow()
  await reading.wait
  expect(await useNoteStore.getState().updateNote('n',{content:'my saved text'},
    {base:{title:'server', content:'server', revision:'r1'}})).toBe(true)
  resume.open()
  const result = await interrupted
  if (snapshot) expect(result).toBe('deferred')
  expect(observer).not.toHaveBeenCalled()
  expect(engine.getStoken('a')).toBe('base')
  // An old echo still yields to the accepted local write when the page is redelivered.
  await engine.syncNow()
  expect(list.mock.calls.slice(-2).map(([o]) => o.stoken)).toEqual(snapshot ? [undefined,undefined] : ['base','base'])
  expect(engine.getStoken('a')).toBe('next')
  expect(observer.mock.calls).toEqual([[true]])
  expect(useNoteStore.getState().notes[0]).toMatchObject({revision:'r2',content:'my saved text'})
})

it('preserves unsaved and held notes on tombstones and drops a note whose remote type changed', async () => {
  const notes = await import('../../stores/use-note-store')
  notes.resetNoteLifecycle()
  notes.useNoteStore.setState({notes: []})
  const ids = ['editing','held','attachment','sibling']
  const rows = ids.map(id => sdkRow('notes',id,id))
  const {engine,list} = await livePoll('notes',rows)
  const base = {title:'held', content:'saved', revision:'held'}
  const unregister = notes.registerNoteEditor('editing', {
    isClean: () => false, periodGen: () => 1, chainIdle: () => true, base: () => base, flushAndWait: async () => {},
  })
  const held = {base, draft:{title:'held',content:'retained text'}}
  notes.holdNoteDraft('held',held)
  onTestFinished(() => {unregister(); notes.resetNoteLifecycle()})
  const attachment = sdkRow('notes','attachment','no longer Markdown')
  attachment.getMeta = () => ({type:'attachment'})
  list.mockResolvedValueOnce({data:[{...rows[0]!,isDeleted:true},{...rows[1]!,isDeleted:true},attachment], done:true,stoken:'new'})
  await engine.syncNow()
  expect(engine.getStoken('a')).toBe('new')
  expect(notes.useNoteStore.getState().notes.map(n => n.id)).toEqual(['editing','held','sibling'])
  expect(notes.getHeldNoteDraft('held')).toBe(held)
  expect(useEtebaseStore.getState().itemCache.has('attachment')).toBe(false)
})

it.each(['tasks','calendar'] as const)('keeps a queued %s edit and a pending temporary create during snapshot replacement', async domain => {
  const {useSyncStore} = await import('../../stores/use-sync-store')
  const {useTaskStore} = await import('../../stores/use-task-store')
  const {useCalendarStore} = await import('../../stores/use-calendar-store')
  const {useAuthStore} = await import('../../stores/use-auth-store')
  const {resetRealOfflineQueue,queueGuard,TEST_FINGERPRINT} = await import('../../stores/__tests__/offline-queue-store-test-utils')
  const {enqueue, getAll} = await import('../offline-queue')
  await resetRealOfflineQueue()
  useTaskStore.setState({tasks:[]})
  useCalendarStore.setState({events:[]})
  const {engine,list} = await livePoll(domain,[sdkRow(domain,'queued','local text')])
  const previous = useEtebaseStore.getState().createItem
  const auth = useAuthStore.getState().canWrite
  const saving = gate(), finish = gate()
  useAuthStore.setState({canWrite: () => true})
  useEtebaseStore.setState({accountFingerprint:TEST_FINGERPRINT, createItem:async () => {saving.open(); await finish.wait; return 'confirmed'}})
  useSyncStore.setState({pendingQueueCount:1})
  onTestFinished(() => {
    finish.open()
    useAuthStore.setState({canWrite:auth})
    useEtebaseStore.setState({createItem:previous, accountFingerprint:null})
    useSyncStore.setState({pendingQueueCount:0})
  })
  await enqueue({type:'update', collectionType:domain,collectionUid:'a',itemUid:'queued'},queueGuard())
  const pending = domain === 'tasks'
    ? useTaskStore.getState().createTask({title:'pending',listId:'a'})
    : useCalendarStore.getState().createEvent({title:'pending',calendarId:'a',startDate:new Date(),endDate:new Date()})
  await saving.wait
  const visible = () => domain === 'tasks' ? useTaskStore.getState().tasks : useCalendarStore.getState().events
  const temp = visible().find(row => row.title === 'pending')!.id
  list.mockResolvedValue({data:[sdkRow(domain,'queued','remote text')],done:true,stoken:'new'})
  expect(await engine.refreshSnapshots()).toBe(true)
  expect(visible().map(row => [row.id,row.title])).toEqual([['queued','local text'],[temp,'pending']])
  expect(engine.getStoken('a')).toBe('new')
  expect(await getAll(queueGuard())).toHaveLength(1)
  finish.open()
  await pending
})

it.each(['create','delete'] as const)('keeps the cursor when a local %s races a paused delta', async mutation => {
  useContactStore.setState({contacts:[]})
  const base = sdkRow('contacts','id','original')
  const {engine,list,observer} = await livePoll('contacts',mutation === 'create' ? [] : [base])
  const reading = gate(), finish = gate()
  const remote = sdkRow('contacts','id','remote')
  remote.getContent.mockImplementationOnce(async () => {reading.open(); await finish.wait; return 'BEGIN:VCARD\r\nFN:Remote\r\nEND:VCARD'})
  list.mockResolvedValue({data:[remote],done:true,stoken:'new'})
  const polling = engine.syncNow()
  await reading.wait
  useEtebaseStore.setState(s => {
    const itemCache = new Map(s.itemCache), itemCollectionMap = new Map(s.itemCollectionMap), itemTypeMap = new Map(s.itemTypeMap)
    if (mutation === 'create') { itemCache.set('id',base); itemTypeMap.set('id','contacts'); itemCollectionMap.set('id','a') }
    else {itemCache.delete('id');itemTypeMap.delete('id');itemCollectionMap.delete('id')}
    return {itemCache,itemCollectionMap,itemTypeMap}
  })
  finish.open()
  await polling
  expect(engine.getStoken('a')).toBe('base')
  expect(observer).not.toHaveBeenCalled()
  list.mockResolvedValue({data:mutation === 'create' ? [base] : [{...remote,isDeleted:true}],done:true,stoken:'new'})
  await engine.syncNow()
  expect(list.mock.calls.slice(-2).map(([o]) => o.stoken)).toEqual(['base','base'])
  expect(engine.getStoken('a')).toBe('new')
  expect(useContactStore.getState().contacts.map(row => row.id)).toEqual(mutation === 'create' ? ['id'] : [])
})

it('retries an in-place offline replay echo from the same cursor with a refreshed revision witness', async () => {
  useContactStore.setState({contacts:[]})
  const local = sdkRow('contacts','id','original','before')
  const {engine,list,observer} = await livePoll('contacts',[local])
  // A quiet poll indexed the cache before replay updated this very SDK object.
  list.mockResolvedValueOnce({data:[],done:true,stoken:'base'})
  await engine.syncNow()
  observer.mockClear()
  const map = useEtebaseStore.getState().itemCache
  local.etag = local.encryptedItem.lastEtag = 'accepted'
  expect(useEtebaseStore.getState().itemCache).toBe(map)
  list.mockResolvedValue({data:[sdkRow('contacts','id','saved offline','accepted')],done:true,stoken:'echo'})
  await engine.syncNow()
  expect(engine.getStoken('a')).toBe('base')
  expect(observer).not.toHaveBeenCalled()
  await engine.syncNow()
  expect(list.mock.calls.slice(-2).map(([o]) => o.stoken)).toEqual(['base','base'])
  expect(engine.getStoken('a')).toBe('echo')
  expect(observer.mock.calls).toEqual([[true]])
})
