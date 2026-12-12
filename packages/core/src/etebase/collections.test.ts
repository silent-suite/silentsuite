import * as Etebase from 'etebase';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { setCollectionKeyPinStore } from './collection-key-pins.js';
import {
  createItem,
  deleteCollection,
  getCollection,
  listCollections,
  updateCollectionMeta,
  updateItem,
  updateItemIfUnchanged,
} from './collections.js';

describe('listCollections', () => {
  it('filters deleted collection tombstones', async () => {
    const active = { uid: 'active' };
    const legacyActive = { uid: 'legacy-active', isDeleted: false };
    const deleted = { uid: 'deleted', isDeleted: true };
    const collectionManager = {
      // done: true is deliberate: a single-page response must say it is complete,
      // because listCollections keeps paging until the server reports done.
      list: vi.fn().mockResolvedValue({ data: [active, deleted, legacyActive], done: true }),
    };
    const account = {
      getCollectionManager: vi.fn().mockReturnValue(collectionManager),
    };

    const collections = await listCollections(account as any, 'etebase.vevent');

    expect(collectionManager.list).toHaveBeenCalledTimes(1);
    expect(collectionManager.list).toHaveBeenCalledWith('etebase.vevent');
    expect(collections).toEqual([active, legacyActive]);
  });

  it('returns sharing approvals and External CalDAV replicas only to a listing of their own type', async () => {
    const typed = (uid: string, type: string) => ({ uid, getCollectionType: () => type });
    const notes = typed('notes', 'etebase.md.note');
    const approvals = typed('approvals', 'silentsuite.sharing-approvals');
    const replica = typed('replica', 'silentsuite.external.vevent.v1');
    const collectionManager = { list: vi.fn().mockResolvedValue({ data: [notes, approvals, replica], done: true }) };
    const account = { getCollectionManager: vi.fn().mockReturnValue(collectionManager) };

    expect(await listCollections(account as any, 'etebase.md.note')).toEqual([notes]);
    expect(await listCollections(account as any, 'silentsuite.sharing-approvals')).toEqual([notes, approvals]);
  });

  it('follows stokens and combines every page until the server reports done', async () => {
    const first = { uid: 'first' };
    const second = { uid: 'second' };
    const third = { uid: 'third' };
    const collectionManager = {
      list: vi
        .fn()
        .mockResolvedValueOnce({ data: [first], stoken: 'stoken-1', done: false })
        .mockResolvedValueOnce({ data: [second], stoken: 'stoken-2', done: false })
        .mockResolvedValueOnce({ data: [third], stoken: 'stoken-3', done: true }),
    };
    const account = {
      getCollectionManager: vi.fn().mockReturnValue(collectionManager),
    };

    const collections = await listCollections(account as any, 'etebase.vevent');

    expect(collectionManager.list.mock.calls).toEqual([
      ['etebase.vevent'],
      ['etebase.vevent', { stoken: 'stoken-1' }],
      ['etebase.vevent', { stoken: 'stoken-2' }],
    ]);
    expect(collections).toEqual([first, second, third]);
  });

  it('does not treat a page without done as the final page', async () => {
    const first = { uid: 'first' };
    const second = { uid: 'second' };
    const collectionManager = {
      list: vi
        .fn()
        .mockResolvedValueOnce({ data: [first], stoken: 'stoken-1' })
        .mockResolvedValueOnce({ data: [second], stoken: 'stoken-2', done: true }),
    };
    const account = {
      getCollectionManager: vi.fn().mockReturnValue(collectionManager),
    };

    const collections = await listCollections(account as any, 'etebase.vevent');

    expect(collectionManager.list).toHaveBeenCalledTimes(2);
    expect(collections).toEqual([first, second]);
  });

  it('keeps the later page when a uid repeats and drops collections deleted on a later page', async () => {
    const stale = { uid: 'updated', etag: 'old' };
    const liveThenDeleted = { uid: 'removed' };
    const fresh = { uid: 'updated', etag: 'new' };
    const tombstone = { uid: 'removed', isDeleted: true };
    const other = { uid: 'other' };
    const collectionManager = {
      list: vi
        .fn()
        .mockResolvedValueOnce({ data: [stale, liveThenDeleted], stoken: 'stoken-1', done: false })
        .mockResolvedValueOnce({ data: [fresh, tombstone, other], stoken: 'stoken-2', done: true }),
    };
    const account = {
      getCollectionManager: vi.fn().mockReturnValue(collectionManager),
    };

    const collections = await listCollections(account as any, 'etebase.vevent');

    expect(collections).toEqual([fresh, other]);
  });

  it.each([
    ['missing', { data: [{ uid: 'first' }], done: false }],
    ['null', { data: [{ uid: 'first' }], stoken: null, done: false }],
    ['missing alongside a missing done', { data: [{ uid: 'first' }] }],
  ])('throws when an unfinished page has a %s stoken', async (_label, page) => {
    const collectionManager = {
      list: vi.fn().mockResolvedValueOnce(page),
    };
    const account = {
      getCollectionManager: vi.fn().mockReturnValue(collectionManager),
    };

    await expect(listCollections(account as any, 'etebase.vevent')).rejects.toThrow(
      'Collection list is not done but returned no stoken',
    );
    expect(collectionManager.list).toHaveBeenCalledTimes(1);
  });

  it('throws when an unfinished page returns the stoken it was requested with', async () => {
    const collectionManager = {
      list: vi
        .fn()
        .mockResolvedValueOnce({ data: [{ uid: 'first' }], stoken: 'stoken-1', done: false })
        .mockResolvedValueOnce({ data: [{ uid: 'second' }], stoken: 'stoken-1', done: false }),
    };
    const account = {
      getCollectionManager: vi.fn().mockReturnValue(collectionManager),
    };

    await expect(listCollections(account as any, 'etebase.vevent')).rejects.toThrow(
      'Collection list returned a repeated stoken',
    );
    expect(collectionManager.list).toHaveBeenCalledTimes(2);
  });

  it('throws when an earlier stoken comes back after other pages', async () => {
    const collectionManager = {
      list: vi
        .fn()
        .mockResolvedValueOnce({ data: [{ uid: 'first' }], stoken: 'stoken-1', done: false })
        .mockResolvedValueOnce({ data: [{ uid: 'second' }], stoken: 'stoken-2', done: false })
        .mockResolvedValueOnce({ data: [{ uid: 'third' }], stoken: 'stoken-1', done: false }),
    };
    const account = {
      getCollectionManager: vi.fn().mockReturnValue(collectionManager),
    };

    await expect(listCollections(account as any, 'etebase.vevent')).rejects.toThrow(
      'Collection list returned a repeated stoken',
    );
    expect(collectionManager.list).toHaveBeenCalledTimes(3);
  });

  it('throws after the page cap when the server never reports done', async () => {
    let calls = 0;
    const collectionManager = {
      list: vi.fn().mockImplementation(async () => {
        calls += 1;
        // Stops a listCollections without a cap from spinning forever in this test.
        if (calls > 1500) throw new Error('mock ran past the page cap');
        return { data: [{ uid: `collection-${calls}` }], stoken: `stoken-${calls}`, done: false };
      }),
    };
    const account = {
      getCollectionManager: vi.fn().mockReturnValue(collectionManager),
    };

    await expect(listCollections(account as any, 'etebase.vevent')).rejects.toThrow(
      'Collection list exceeded 1000 pages',
    );
    expect(collectionManager.list).toHaveBeenCalledTimes(1000);
  });

  it('throws instead of returning a partial list when a later page fails', async () => {
    const collectionManager = {
      list: vi
        .fn()
        .mockResolvedValueOnce({ data: [{ uid: 'first' }], stoken: 'stoken-1', done: false })
        .mockRejectedValueOnce(new Error('network down')),
    };
    const account = {
      getCollectionManager: vi.fn().mockReturnValue(collectionManager),
    };

    await expect(listCollections(account as any, 'etebase.vevent')).rejects.toThrow('network down');
  });
});

// The patched SDK checks every collection it hands out against its own main item. These run
// the real SDK collection manager with only its network layer replaced.
describe('collection integrity', () => {
  const type = 'etebase.md.note';
  let account: Etebase.AccountCryptoManager;
  let sentA: ReturnType<Etebase.EncryptedCollection['serialize']>;
  let sentB: ReturnType<Etebase.EncryptedCollection['serialize']>;
  let sentTombstone: ReturnType<Etebase.EncryptedCollection['serialize']>;

  const received = (json: object) => Etebase.EncryptedCollection.deserialize({ accessLevel: 1, stoken: 's', ...json } as any);
  // A's main item sent with B's key.
  const mismatched = () => received({ ...sentA, collectionKey: sentB.collectionKey, collectionType: sentB.collectionType });
  const server = (list: () => Etebase.EncryptedCollection[], fetch: () => Etebase.EncryptedCollection) => {
    const manager = new Etebase.CollectionManager({ _getCryptoManager: () => account, serverUrl: 'http://127.0.0.1:9/', authToken: 'x' } as any);
    (manager as any).onlineManager = {
      list: async () => ({ data: list(), done: true, stoken: 'end' }),
      fetch: async () => fetch(),
    };
    return {
      getCollectionManager: () => manager,
      _getCryptoManager: () => account,
      getInvitationManager: () => ({ pubkey: new Uint8Array(32).fill(3) }),
    } as unknown as Etebase.Account;
  };

  afterAll(() => setCollectionKeyPinStore(null));

  beforeAll(async () => {
    setCollectionKeyPinStore({ update: async (_account, admit) => { admit(new Map()); } });
    await Etebase.ready;
    account = new Etebase.AccountCryptoManager(new Uint8Array(32).fill(7));
    const create = async (name: string) => {
      const collection = await Etebase.EncryptedCollection.create(account, type, { name }, new Uint8Array());
      collection.__markSaved();
      return collection;
    };
    const a = await create('A');
    const b = await create('B');
    sentA = a.serialize();
    sentB = b.serialize();
    const tombstone = await create('Deleted');
    tombstone.delete(tombstone.getCryptoManager(account));
    tombstone.__markSaved();
    sentTombstone = tombstone.serialize();
  });

  it('lists and fetches collections whose main item verifies, and leaves genuine tombstones out of the list', async () => {
    const account = server(() => [received(sentA), received(sentB), received(sentTombstone)], () => received(sentA));
    const listed = await listCollections(account, type);
    expect(listed.map((collection) => collection.uid)).toEqual([sentA.item.uid, sentB.item.uid]);
    expect((await getCollection(account, sentA.item.uid)).uid).toBe(sentA.item.uid);
    const deleted = await getCollection(server(() => [], () => received(sentTombstone)), sentTombstone.item.uid);
    expect(deleted.isDeleted).toBe(true);
  });

  it('throws instead of listing or fetching a collection whose key does not match its main item', async () => {
    const account = server(() => [received(sentB), mismatched()], () => mismatched());
    await expect(listCollections(account, type)).rejects.toBeInstanceOf(Etebase.IntegrityError);
    await expect(getCollection(account, sentA.item.uid)).rejects.toBeInstanceOf(Etebase.IntegrityError);
  });

  it('throws instead of dropping a collection whose deleted flag was set without its key', async () => {
    const forged = () => {
      const collection = received(sentA);
      (collection as any).item.content.deleted = true;
      return collection;
    };
    await expect(listCollections(server(() => [received(sentB), forged()], forged), type))
      .rejects.toBeInstanceOf(Etebase.IntegrityError);
    await expect(getCollection(server(() => [], forged), sentA.item.uid)).rejects.toBeInstanceOf(Etebase.IntegrityError);
  });

  it('throws when a fetch answers with a different collection', async () => {
    await expect(getCollection(server(() => [], () => received(sentB)), sentA.item.uid))
      .rejects.toBeInstanceOf(Etebase.IntegrityError);
  });
});

describe('updateCollectionMeta', () => {
  it('preserves existing metadata fields when updating only color', async () => {
    const collection = {
      uid: 'calendar-1',
      getMeta: vi.fn().mockReturnValue({
        name: 'Work',
        description: 'Existing description',
        color: '#111111',
      }),
      setMeta: vi.fn().mockResolvedValue(undefined),
    };
    const collectionManager = {
      upload: vi.fn().mockResolvedValue(undefined),
    };
    const account = {
      getCollectionManager: vi.fn().mockReturnValue(collectionManager),
    };

    const result = await updateCollectionMeta(account as any, collection as any, { color: '#ff0000' });

    expect(collection.setMeta).toHaveBeenCalledWith({
      name: 'Work',
      description: 'Existing description',
      color: '#ff0000',
    });
    expect(collectionManager.upload).toHaveBeenCalledWith(collection);
    expect(result).toBe(collection);
  });
});

describe('deleteCollection', () => {
  function fakeCollection(uid: string) {
    return { uid, isDeleted: false, delete() { this.isDeleted = true; } };
  }

  it('uploads a deleted copy and leaves the caller\'s collection untouched when the upload is refused', async () => {
    const original = fakeCollection('cal-shared');
    const uploaded: Array<{ uid: string; isDeleted: boolean }> = [];
    const collectionManager = {
      cacheSave: vi.fn(() => new Uint8Array([1])),
      cacheLoad: vi.fn(() => fakeCollection('cal-shared')),
      upload: vi.fn(async (collection: { uid: string; isDeleted: boolean }) => {
        uploaded.push({ uid: collection.uid, isDeleted: collection.isDeleted });
        throw new Error('admin_access_required');
      }),
    };
    const account = { getCollectionManager: () => collectionManager };

    await expect(deleteCollection(account as any, original as any)).rejects.toThrow('admin_access_required');

    expect(uploaded).toEqual([{ uid: 'cal-shared', isDeleted: true }]);
    expect(collectionManager.upload.mock.calls[0][0]).not.toBe(original);
    // A later rename or color change must not carry the refused delete.
    expect(original.isDeleted).toBe(false);
  });
});

describe('createItem', () => {
  it('passes name and numeric mtime through to the item manager', async () => {
    const created = {
      uid: 'item-1',
      getMeta: vi.fn().mockReturnValue({ name: 'Shopping list', mtime: 1_700_000_000_000 }),
      setMeta: vi.fn(),
    };
    const itemManager = {
      create: vi.fn().mockResolvedValue(created),
      batch: vi.fn().mockResolvedValue(undefined),
    };
    const account = {
      getCollectionManager: vi.fn().mockReturnValue({
        getItemManager: vi.fn().mockReturnValue(itemManager),
      }),
    };

    await createItem(account as any, { uid: 'col-1' } as any, '- apples', {
      name: 'Shopping list',
      mtime: 1_700_000_000_000,
    });

    expect(itemManager.create).toHaveBeenCalledWith(
      { name: 'Shopping list', mtime: 1_700_000_000_000 },
      '- apples',
    );
    expect(itemManager.batch).toHaveBeenCalledWith([created]);
  });
});

describe('updateItem', () => {
  it('merges item metadata instead of replacing it', async () => {
    const item = {
      uid: 'item-1',
      getMeta: vi.fn().mockReturnValue({ name: 'Old title', mtime: 1 }),
      setMeta: vi.fn().mockResolvedValue(undefined),
      setContent: vi.fn().mockResolvedValue(undefined),
    };
    const itemManager = {
      batch: vi.fn().mockResolvedValue(undefined),
    };
    const account = {
      getCollectionManager: vi.fn().mockReturnValue({
        getItemManager: vi.fn().mockReturnValue(itemManager),
      }),
    };

    await updateItem(account as any, { uid: 'col-1' } as any, item as any, 'new body', {
      name: 'New title',
      mtime: 2,
    });

    expect(item.setMeta).toHaveBeenCalledWith({ name: 'New title', mtime: 2 });
    expect(item.setContent).toHaveBeenCalledWith('new body');
    expect(itemManager.batch).toHaveBeenCalledWith([item]);
  });
});

describe('saving over metadata that is not a map', () => {
  // Metadata another client stored as text, a list, or an object that is not a plain map.
  const notAMap: Array<[string, unknown]> = [
    ['text', 'metadata written as text'],
    ['a list', ['first', 'second']],
    ['an object with a foreign prototype', Object.create({ inherited: true })],
  ];

  function itemWithMeta(current: unknown) {
    const item = {
      uid: 'item-1',
      getMeta: vi.fn().mockReturnValue(current),
      setMeta: vi.fn().mockResolvedValue(undefined),
      setContent: vi.fn().mockResolvedValue(undefined),
      encryptedItem: { lastEtag: 'etag-1' },
      _clone: () => item,
    };
    const itemManager = {
      batch: vi.fn().mockResolvedValue(undefined),
      transaction: vi.fn().mockResolvedValue(undefined),
    };
    const account = {
      getCollectionManager: vi.fn().mockReturnValue({
        getItemManager: vi.fn().mockReturnValue(itemManager),
      }),
    };
    return { item, itemManager, account };
  }

  it.each(notAMap)('updateItem refuses the save when the metadata is %s', async (_label, current) => {
    const { item, itemManager, account } = itemWithMeta(current);

    await expect(updateItem(account as any, { uid: 'col-1' } as any, item as any, 'new body', { name: 'New title', mtime: 2 }))
      .rejects.toMatchObject({ name: 'ItemMetaNotAMapError' });

    expect(item.setMeta).not.toHaveBeenCalled();
    expect(item.setContent).not.toHaveBeenCalled();
    expect(itemManager.batch).not.toHaveBeenCalled();
  });

  it.each(notAMap)('updateItemIfUnchanged refuses the save when the metadata is %s', async (_label, current) => {
    const { item, itemManager, account } = itemWithMeta(current);

    await expect(updateItemIfUnchanged(account as any, { uid: 'col-1' } as any, item as any, 'new body', { name: 'New title', mtime: 2 }))
      .rejects.toMatchObject({ name: 'ItemMetaNotAMapError' });

    expect(item.setMeta).not.toHaveBeenCalled();
    expect(itemManager.transaction).not.toHaveBeenCalled();
  });

  it('still saves over missing metadata, and over a map with a null prototype', async () => {
    const missing = itemWithMeta(undefined);
    await updateItem(missing.account as any, { uid: 'col-1' } as any, missing.item as any, 'body', { name: 'Title', mtime: 2 });
    expect(missing.item.setMeta).toHaveBeenCalledWith({ name: 'Title', mtime: 2 });

    const bare = Object.assign(Object.create(null), { name: 'Old', peer: 'kept' });
    const nullProto = itemWithMeta(bare);
    await updateItemIfUnchanged(nullProto.account as any, { uid: 'col-1' } as any, nullProto.item as any, 'body', { name: 'Title', mtime: 2 });
    expect(nullProto.item.setMeta).toHaveBeenCalledWith({ name: 'Title', peer: 'kept', mtime: 2 });
    expect(nullProto.itemManager.transaction).toHaveBeenCalled();
  });

  it('does not save a metadata change when updateItem is given none', async () => {
    const { item, itemManager, account } = itemWithMeta('metadata written as text');
    await updateItem(account as any, { uid: 'col-1' } as any, item as any, 'new body');
    expect(item.setMeta).not.toHaveBeenCalled();
    expect(itemManager.batch).toHaveBeenCalledWith([item]);
  });
});

describe('scoped calendar item transaction', () => {
  const fixture = (outcome?: Error) => {
    const item = (uid: string, etag: string, lastEtag: string | null) => ({
      uid, etag, encryptedItem: { lastEtag }, isDeleted: false,
      getMeta: () => ({}), setMeta: vi.fn(), setContent: vi.fn(),
    });
    const changed = item('master', 'written-master', 'newer-cached');
    const master = { ...item('master', 'newer-cached', 'newer-cached'), _clone: () => changed };
    const copy = item('copy', 'written-copy', null);
    const transaction = vi.fn(async () => {
      if (outcome) throw outcome;
      changed.encryptedItem.lastEtag = changed.etag;
      copy.encryptedItem.lastEtag = copy.etag;
    });
    const fresh = { master: item('master', changed.etag, changed.etag), copy: item('copy', copy.etag, copy.etag) };
    const fetch = vi.fn(async (uid: 'master' | 'copy') => fresh[uid]);
    const manager = { create: vi.fn(async () => copy), transaction, fetch };
    const account = { getCollectionManager: () => ({ getItemManager: () => manager }) };
    return { account: account as any, collection: { uid: 'source' } as any, master, changed, copy, manager, fresh };
  };

  it('submits the master and copy together at the opened revision', async () => {
    const { prepareScopedCalendarItems, commitScopedCalendarItems } = await import('./collections.js');
    const { account, collection, master, changed, copy, manager } = fixture();
    const attempt = await prepareScopedCalendarItems(account, collection, master as any, 'opened', 'shortened', 'edited copy');
    const result = await commitScopedCalendarItems(account, collection, attempt);
    expect(manager.transaction).toHaveBeenCalledExactlyOnceWith([changed, copy]);
    expect(copy.setMeta).toHaveBeenCalledWith({ name: 'copy' });
    expect(changed.setContent).toHaveBeenCalledWith('shortened');
    expect(manager.create.mock.calls[0]?.[1]).toBe('edited copy');
    expect(result).toMatchObject({ kind: 'saved', master: changed, copy });
    expect(master.encryptedItem.lastEtag).toBe('newer-cached');
  });

  it('preserves the original on conflict and applies the captured revision to the clone', async () => {
    const { prepareScopedCalendarItems, commitScopedCalendarItems } = await import('./collections.js');
    const { account, collection, master, changed, manager } = fixture(Object.assign(new Error('conflict'), { name: 'ConflictError' }));
    const attempt = await prepareScopedCalendarItems(account, collection, master as any, 'opened', 'shortened', 'edited copy');
    expect(changed.encryptedItem.lastEtag).toBe('opened');
    await expect(commitScopedCalendarItems(account, collection, attempt)).resolves.toEqual({ kind: 'conflict' });
    expect(manager.transaction).toHaveBeenCalledTimes(1);
    expect(master.encryptedItem.lastEtag).toBe('newer-cached');
    expect(master.setContent).not.toHaveBeenCalled();
  });

  it('confirms a lost response by reading the two prepared revisions without creating another copy', async () => {
    const { prepareScopedCalendarItems, commitScopedCalendarItems, reconcileScopedCalendarItems } = await import('./collections.js');
    const { account, collection, master, manager, fresh } = fixture(new Error('connection lost'));
    const attempt = await prepareScopedCalendarItems(account, collection, master as any, 'opened', 'shortened', 'edited copy');
    await expect(commitScopedCalendarItems(account, collection, attempt)).resolves.toEqual({ kind: 'unconfirmed' });
    const recovered = await reconcileScopedCalendarItems(account, collection, attempt);
    expect(recovered).toEqual({ kind: 'saved', ...fresh });
    expect(manager.fetch.mock.calls).toEqual([['master'], ['copy']]);
    expect(manager.transaction).toHaveBeenCalledTimes(1);
    expect(manager.create).toHaveBeenCalledTimes(1);
  });
});
