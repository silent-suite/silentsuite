import * as Etebase from 'etebase';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { CollectionKeyPinError, setCollectionKeyPinStore, type CollectionKeyPinStore } from './collection-key-pins.js';
import { createCollection, getCollection, listCollections } from './collections.js';
import { getAccountFingerprint } from './client.js';
import { SyncEngine } from './sync.js';

type Serialized = ReturnType<Etebase.EncryptedCollection['serialize']>;

const NOTES = 'etebase.md.note';
const CALENDAR = 'etebase.vevent';

function memoryPinStore() {
  const accounts = new Map<string, Map<string, string>>();
  const store: CollectionKeyPinStore & { pins(account: string): Map<string, string> } = {
    pins: (account) => accounts.get(account) ?? new Map(),
    async update(account, admit) {
      const own = new Map(accounts.get(account) ?? []);
      for (const [uid, fingerprint] of admit(own)) own.set(uid, fingerprint);
      accounts.set(account, own);
    },
  };
  return store;
}

// The real SDK collection manager and crypto, with only its network layer replaced.
describe('collection key pins', () => {
  let accountCrypto: Etebase.AccountCryptoManager;
  let store: ReturnType<typeof memoryPinStore>;
  let x: Serialized;
  let y: Serialized;
  let yTombstone: Serialized;
  let xUnderYKey: Serialized;

  const received = (json: Serialized) => Etebase.EncryptedCollection.deserialize({ accessLevel: 1, stoken: 's', ...json } as any);
  const server = (list: () => Serialized[] = () => [], fetch?: () => Serialized) => {
    const account: any = {
      _getCryptoManager: () => accountCrypto,
      getInvitationManager: () => ({ pubkey: new Uint8Array(32).fill(3) }),
      serverUrl: 'http://127.0.0.1:9/',
      authToken: 'x',
    };
    const manager = new Etebase.CollectionManager(account);
    (manager as any).onlineManager = {
      list: async () => ({ data: list().map(received), done: true, stoken: 'end' }),
      fetch: async () => received(fetch!()),
      create: vi.fn(async () => undefined),
    };
    account.getCollectionManager = () => manager;
    return account as Etebase.Account & { getCollectionManager(): Etebase.CollectionManager };
  };
  const pinsOf = (account: Etebase.Account) => store.pins(getAccountFingerprint(account));

  const create = async (type: string, name: string) => {
    const collection = await Etebase.EncryptedCollection.create(accountCrypto, type, { name }, new Uint8Array());
    collection.__markSaved();
    return collection;
  };

  /** A collection with `uid` whose main item verifies under `keyOf`'s key and wrap. */
  const withKeyOf = async (uid: string, keyOf: Etebase.EncryptedCollection) => {
    const item = await Etebase.EncryptedCollectionItem.create(keyOf.getCryptoManager(accountCrypto), { name: 'copy' }, new Uint8Array());
    item.uid = uid;
    item.setMeta(item.getCryptoManager(keyOf.getCryptoManager(accountCrypto)), { name: 'copy' });
    item.__markSaved();
    const copy = Etebase.EncryptedCollection.deserialize({ ...keyOf.serialize(), item: item.serialize(), accessLevel: 1, stoken: 's' } as any);
    copy.__markSaved();
    return copy.serialize();
  };

  beforeAll(async () => {
    await Etebase.ready;
    accountCrypto = new Etebase.AccountCryptoManager(new Uint8Array(32).fill(7));
    const xCollection = await create(CALENDAR, 'X');
    const yCollection = await create(NOTES, 'Y');
    x = xCollection.serialize();
    y = yCollection.serialize();
    const tombstoneY = Etebase.EncryptedCollection.deserialize({ ...y, accessLevel: 1, stoken: 's' } as any);
    tombstoneY.delete(tombstoneY.getCryptoManager(accountCrypto));
    tombstoneY.__markSaved();
    yTombstone = tombstoneY.serialize();
    xUnderYKey = await withKeyOf(x.item.uid, yCollection);
  });

  beforeEach(() => {
    store = memoryPinStore();
    setCollectionKeyPinStore(store);
  });

  afterEach(() => setCollectionKeyPinStore(null));

  it('uses a same-UID collection under another key that passes the SDK check', async () => {
    const copy = received(xUnderYKey);
    expect(copy.uid).toBe(x.item.uid);
    expect(copy.verify(copy.getCryptoManager(accountCrypto))).toBe(true);
  });

  it('pins a MAC of the collection key, which survives a new wrap of the same key', async () => {
    const account = server(() => [x]);
    await listCollections(account, CALENDAR);
    const pinned = pinsOf(account).get(x.item.uid);
    expect(pinned).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // A re-invite wraps the same key again with a new nonce: different bytes, same key.
    const rewrapped = received(x);
    const key = (rewrapped as any).getCollectionKey(accountCrypto) as Uint8Array;
    (rewrapped as any).collectionKey = accountCrypto.encrypt(key, (rewrapped as any).collectionType);
    expect(Etebase.toBase64((rewrapped as any).collectionKey)).not.toBe(Etebase.toBase64(x.collectionKey));
    await expect(getCollection(server(() => [], () => rewrapped.serialize()), x.item.uid)).resolves.toBeTruthy();
    expect(pinsOf(account).get(x.item.uid)).toBe(pinned);
  });

  it('refuses a listing in which two collections share a key and pins nothing from it', async () => {
    const account = server(() => [xUnderYKey, y]);
    await expect(listCollections(account, NOTES)).rejects.toBeInstanceOf(CollectionKeyPinError);
    expect(pinsOf(account).size).toBe(0);
  });

  it('refuses a collection whose key changed since it was pinned, and keeps the pin', async () => {
    const account = server(() => [x], () => xUnderYKey);
    await listCollections(account, CALENDAR);
    const pinned = pinsOf(account).get(x.item.uid);

    await expect(getCollection(account, x.item.uid)).rejects.toBeInstanceOf(CollectionKeyPinError);
    await expect(listCollections(server(() => [xUnderYKey]), CALENDAR)).rejects.toBeInstanceOf(CollectionKeyPinError);
    expect(pinsOf(account).get(x.item.uid)).toBe(pinned);
  });

  it('refuses a first sight whose key is pinned for another collection of any type', async () => {
    const account = server(() => [y]);
    await listCollections(account, NOTES);
    await expect(listCollections(server(() => [xUnderYKey]), CALENDAR)).rejects.toBeInstanceOf(CollectionKeyPinError);
    expect(pinsOf(account).has(x.item.uid)).toBe(false);
  });

  it('counts a deleted collection\'s key even though the listing leaves it out', async () => {
    const account = server(() => [yTombstone]);
    expect(await listCollections(account, NOTES)).toEqual([]);
    expect(pinsOf(account).has(y.item.uid)).toBe(true);
    await expect(listCollections(server(() => [xUnderYKey]), CALENDAR)).rejects.toBeInstanceOf(CollectionKeyPinError);
  });

  it('pins a created collection before uploading it, so a later listing must present that key', async () => {
    const account = server();
    const created = await createCollection(account, NOTES, { name: 'Created' });
    expect(pinsOf(account).has(created.uid)).toBe(true);
    expect((account.getCollectionManager() as any).onlineManager.create).toHaveBeenCalledTimes(1);

    const copy = await withKeyOf(created.uid, received(y));
    await expect(getCollection(server(() => [], () => copy), created.uid)).rejects.toBeInstanceOf(CollectionKeyPinError);
  });

  it('throws rather than skipping the check when no pin store is registered', async () => {
    setCollectionKeyPinStore(null);
    const account = server(() => [x], () => x);
    await expect(listCollections(account, CALENDAR)).rejects.toThrow('No collection key pin store is registered');
    await expect(getCollection(account, x.item.uid)).rejects.toThrow('No collection key pin store is registered');
    await expect(createCollection(account, NOTES, { name: 'New' })).rejects.toThrow('No collection key pin store is registered');
    expect((account.getCollectionManager() as any).onlineManager.create).not.toHaveBeenCalled();
  });

  it('keeps the sync engine from reporting a refused collection live', async () => {
    await listCollections(server(() => [x]), CALENDAR);
    const account = server(() => [], () => xUnderYKey);
    const consumer = {
      begin: vi.fn(() => () => undefined),
      collectionLive: vi.fn(),
      collectionReadFailed: vi.fn(),
    };
    const initialResult = vi.fn();
    const engine = new SyncEngine({ serverUrl: 'http://127.0.0.1:9/' }, undefined, consumer as any);
    engine.trackCollection(CALENDAR as any, x.item.uid);
    await engine.start(account, initialResult);
    engine.stop();
    expect(initialResult).toHaveBeenCalledExactlyOnceWith(false);
    expect(consumer.collectionLive).not.toHaveBeenCalled();
    expect(consumer.collectionReadFailed).toHaveBeenCalledWith(CALENDAR, x.item.uid);
  });
});
