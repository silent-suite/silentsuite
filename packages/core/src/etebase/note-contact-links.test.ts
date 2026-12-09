import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as Etebase from 'etebase';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { setCollectionKeyPinStore } from './collection-key-pins.js';
import { COLLECTION_TYPE_NOTE_CONTACT_LINKS as COLLECTION_TYPE } from './constants.js';
import { createNoteContactLinkTransport } from './note-contact-links.js';
import { inviteToCollection } from './sharing.js';
import { noteContactPairKey, serializeNoteContactRecord } from '../models/note-contact-link.js';
import type { NoteContactPair, NoteContactRef } from '../models/note-contact-link.js';

const uid = (seed: string) => seed.padEnd(43, '_');
const reference = (collection: string, item: string): NoteContactRef => ({ collectionUid: uid(collection), itemUid: uid(item) });
const pair = { note: reference('notebook', 'note'), contact: reference('address-book', 'contact') };
const anotherPair = { ...pair, contact: reference('address-book', 'another-contact') };
const permissiveGates = { assertCurrent() {}, assertWritable() {} };
const saveContent = { saveContent: true };
const admin = Etebase.CollectionAccessLevel.Admin;

beforeAll(async () => { await Etebase.ready; });

// Collection key pins for the synthetic accounts, fresh for each test.
beforeEach(() => {
  const accounts = new Map<string, Map<string, string>>();
  setCollectionKeyPinStore({
    async update(account, admit) {
      const pins = accounts.get(account) ?? new Map<string, string>();
      for (const [collectionUid, fingerprint] of admit(pins)) pins.set(collectionUid, fingerprint);
      accounts.set(account, pins);
    },
  });
});
afterAll(() => setCollectionKeyPinStore(null));

function fixtureAccount(seed = 42): Etebase.Account {
  // Build an inert synthetic account without contacting signup or login.
  const Constructor = Etebase.Account as unknown as new (key: Uint8Array, version: number) => Etebase.Account;
  const version = Etebase.CURRENT_VERSION;
  const key = new Uint8Array(32).fill(seed);
  const account = new Constructor(key, version);
  const username = `synthetic-fixture-${seed}@example.invalid`;
  account.user = {
    username,
    email: username,
    pubkey: new Uint8Array(32).fill(seed),
    encryptedContent: new Etebase.MainCryptoManager(key, version).encrypt(new Uint8Array(64).fill(seed + 1)),
  };
  account.serverUrl = 'https://links-fixture.example.invalid/';
  return account;
}

async function markedRoot(manager: Etebase.CollectionManager, version = 1): Promise<Etebase.Collection> {
  const root = await manager.create(COLLECTION_TYPE, {}, '');
  const marker = await manager.create(COLLECTION_TYPE, {}, JSON.stringify({ v: version, rootUid: root.uid }));
  await root.setContent(Uint8Array.from([1, ...manager.cacheSave(marker, saveContent)]));
  return root;
}

interface StoredRoot {
  collection: Etebase.Collection;
  items: Map<string, Uint8Array>;
  members: Etebase.CollectionMember[];
  stoken: string;
}

/** Use real SDK items and crypto with a synthetic server that fences writes by stoken and etag. */
function memoryServer({ pageSize = 50 } = {}) {
  const roots = new Map<string, StoredRoot>();
  let version = 0;
  const nextVersion = () => `server-stoken-${++version}`;
  const rootUploads: string[] = [];
  const transactions: Array<{ rootUid: string; itemUids: string[]; stoken?: string | null }> = [];
  const hooks = {
    beforeUpload: async () => {},
    afterUpload: async () => {},
    beforeTransaction: async () => {},
    afterTransaction: async () => {},
  };

  function addRoot(collection: Etebase.Collection, username: string): StoredRoot {
    collection.encryptedCollection.__markSaved();
    const root = { collection, items: new Map(), members: [{ username, accessLevel: admin }], stoken: nextVersion() };
    roots.set(collection.uid, root);
    return root;
  }

  function page<T>(rows: T[], stoken?: string | null) {
    const offset = stoken ? Number(stoken) : 0;
    return {
      data: rows.slice(offset, offset + pageSize),
      stoken: String(offset + pageSize),
      done: rows.length <= offset + pageSize,
    };
  }

  function connect(account: Etebase.Account) {
    const manager = account.getCollectionManager();
    const realItemManager = manager.getItemManager.bind(manager);
    vi.spyOn(account, 'getCollectionManager').mockReturnValue(manager);
    const copyRoot = ({ collection, stoken }: StoredRoot) => {
      const copy = manager.cacheLoad(manager.cacheSave(collection, saveContent));
      copy.encryptedCollection.stoken = stoken;
      return copy;
    };

    vi.spyOn(manager, 'list').mockImplementation(async (type, options) => {
      expect(type).toBe(COLLECTION_TYPE);
      return page([...roots.values()].map(copyRoot), options?.stoken);
    });
    vi.spyOn(manager, 'fetch').mockImplementation(async (rootUid) => {
      const root = roots.get(rootUid);
      if (!root) throw new Etebase.NotFoundError('missing fixture root');
      return copyRoot(root);
    });
    vi.spyOn(manager, 'upload').mockImplementation(async (collection) => {
      rootUploads.push(collection.uid);
      await hooks.beforeUpload();
      if (roots.has(collection.uid)) throw new Etebase.ConflictError('fixture root exists');
      addRoot(collection, account.user.username);
      await hooks.afterUpload();
    });
    vi.spyOn(manager, 'getMemberManager').mockImplementation((collection) => ({
      list: vi.fn(async () => ({ data: roots.get(collection.uid)!.members, iterator: '1', done: true })),
    }) as unknown as Etebase.CollectionMemberManager);
    vi.spyOn(manager, 'getItemManager').mockImplementation((collection) => {
      const root = roots.get(collection.uid)!;
      const itemManager = realItemManager(collection);
      vi.spyOn(itemManager, 'list').mockImplementation(async (options) =>
        page([...root.items.values()].map((item) => itemManager.cacheLoad(item)), options?.stoken));
      vi.spyOn(itemManager, 'transaction').mockImplementation(async (items, deps, options) => {
        transactions.push({ rootUid: collection.uid, itemUids: items.map((item) => item.uid), stoken: options?.stoken });
        await hooks.beforeTransaction();
        if (root.stoken !== options?.stoken) throw new Etebase.ConflictError('fixture stoken differs');
        expect(deps?.map(({ uid, etag }) => ({ uid, etag }))).toEqual([
          { uid: root.collection.uid, etag: root.collection.etag },
        ]);
        expect(items.length).toBeLessThanOrEqual(200);
        for (const item of items) {
          const cached = root.items.get(item.uid);
          const expected = cached ? itemManager.cacheLoad(cached).etag : null;
          expect(item.encryptedItem.lastEtag).toBe(expected);
        }
        for (const item of items) {
          item.encryptedItem.__markSaved();
          root.items.set(item.uid, itemManager.cacheSave(item, saveContent));
        }
        root.stoken = nextVersion();
        await hooks.afterTransaction();
      });
      return itemManager;
    });

    async function seedPair(root: StoredRoot, pair: NoteContactPair, counter: number, active = true) {
      const itemManager = realItemManager(root.collection);
      const item = await itemManager.create({}, '');
      await item.setContent(serializeNoteContactRecord({ ...pair, v: 1, rootUid: root.collection.uid, itemUid: item.uid, counter, active }));
      item.encryptedItem.__markSaved();
      root.items.set(item.uid, itemManager.cacheSave(item, saveContent));
      root.stoken = nextVersion();
      return item;
    }

    return { manager, seedPair, transport: createNoteContactLinkTransport(account, permissiveGates) };
  }

  return { roots, rootUploads, transactions, hooks, addRoot, connect };
}

function releaseTogether() {
  let releases!: () => void;
  const shared = new Promise<void>((resolve) => { releases = resolve; });
  let waiting = 0;
  return async () => {
    if (++waiting === 2) releases();
    await shared;
  };
}

describe('private Notes–Contacts Etebase transport', () => {
  it('sends the observed stoken in the pinned SDK transaction query and a null etag for a new item', async () => {
    const manager = fixtureAccount().getCollectionManager();
    const root = await markedRoot(manager);
    root.encryptedCollection.__markSaved();
    const items = manager.getItemManager(root);
    const item = await items.create({}, 'fixture');
    // Intercept the installed SDK at its network boundary, after it encodes request options.
    const { onlineManager } = items as unknown as {
      onlineManager: { newCall(path: string[], request: { body: Uint8Array }, endpoint: URL): Promise<unknown> };
    };
    const send = vi.spyOn(onlineManager, 'newCall').mockResolvedValue({});

    await items.transaction([item], [root.item], { stoken: 'observed-stoken' });
    const [path, request, endpoint] = send.mock.calls[0];
    const { msgpackDecode } = createRequire(import.meta.url)('etebase/dist/lib-cjs/Helpers.js');
    expect(path).toEqual(['transaction']);
    expect(new URL(endpoint.toString()).searchParams.get('stoken')).toBe('observed-stoken');
    expect(msgpackDecode(request.body)).toMatchObject({
      items: [{ uid: item.uid, etag: null }],
      deps: [{ uid: root.uid, etag: root.etag }],
    });
  });

  it('blocks sharing even when the SDK collection is available to the invite helper', async () => {
    const account = fixtureAccount();
    const root = await markedRoot(account.getCollectionManager());
    const invitationManager = vi.spyOn(account, 'getInvitationManager');
    await expect(inviteToCollection(account, root, 'friend@example.invalid', new Uint8Array(32), 'readOnly'))
      .rejects.toThrow('Private link collections cannot be shared');
    expect(invitationManager).not.toHaveBeenCalled();
  });

  it('creates only on explicit Link, restores scoped pairs across sessions, and retains an idempotent unlink', async () => {
    const account = fixtureAccount();
    const server = memoryServer();
    const first = server.connect(account);
    const second = server.connect(await Etebase.Account.restore(await account.save()));
    expect(await first.transport.read()).toEqual([]);
    expect(await first.transport.setLinked(pair, false)).toEqual([]);
    expect(server.rootUploads).toEqual([]);

    expect(await first.transport.setLinked(pair, true)).toEqual([pair]);
    expect(await second.transport.read()).toEqual([pair]);
    expect(await second.transport.setLinked(pair, true)).toEqual([pair]);
    expect(server.transactions).toHaveLength(1);

    expect(await second.transport.setLinked(pair, false)).toEqual([]);
    expect(await first.transport.read()).toEqual([]);
    expect(await first.transport.setLinked(pair, false)).toEqual([]);
    expect(server.transactions).toHaveLength(2);
    expect(server.transactions[0].itemUids).toEqual(server.transactions[1].itemUids);
    expect(server.rootUploads).toHaveLength(1);
  });

  it('uses the pinned SDK fixture after an account save/restore and skips a correctly authenticated copied marker', async () => {
    const fixture = JSON.parse(readFileSync(new URL('../../fixtures/note-contact-link-root-v1.json', import.meta.url), 'utf8'));
    expect(fixture.sdkVersion).toBe('0.43.1');
    const original = await Etebase.Account.restore(fixture.savedSyntheticAccount);
    const restored = await Etebase.Account.restore(await original.save());
    const manager = original.getCollectionManager();
    const real = manager.cacheLoad(Etebase.fromBase64(fixture.rootCache));
    expect(real.uid).toBe(fixture.rootUid);
    const copied = await manager.create(COLLECTION_TYPE, {}, await real.getContent());
    const server = memoryServer({ pageSize: 1 });
    const authenticatedRoot = server.addRoot(real, original.user.username);
    const copiedRoot = server.addRoot(copied, original.user.username);
    const { transport, seedPair } = server.connect(restored);
    await seedPair(authenticatedRoot, pair, 1);
    await seedPair(copiedRoot, anotherPair, 2);

    expect(await transport.read()).toEqual([pair]);
    expect(await transport.setLinked(pair, false)).toEqual([]);
    expect(server.transactions[0].rootUid).toBe(real.uid);
  });

  it('refuses a root whose outer key is known to another account but whose marker belongs to its creator', async () => {
    const owner = fixtureAccount();
    const foreign = fixtureAccount(45);
    const outer = await markedRoot(owner.getCollectionManager());
    const rawKey = outer.encryptedCollection.getCollectionKey(owner._getCryptoManager());
    const foreignCrypto = foreign._getCryptoManager();
    const encryptedType = foreignCrypto.colTypeToUid(COLLECTION_TYPE);
    const foreignEncrypted = Etebase.EncryptedCollection.deserialize({
      ...outer.encryptedCollection.serialize(),
      collectionType: encryptedType,
      collectionKey: foreignCrypto.encrypt(rawKey, encryptedType),
      accessLevel: admin,
      stoken: null,
    });
    const foreignRead = new Etebase.Collection(foreignEncrypted.getCryptoManager(foreignCrypto), foreignEncrypted);
    expect(await foreignRead.getContent()).toEqual(await outer.getContent());
    const server = memoryServer();
    server.addRoot(foreignRead, foreign.user.username);
    const { transport } = server.connect(foreign);

    await expect(transport.read()).rejects.toThrow('Private links could not be read');
    await expect(transport.setLinked(pair, true)).rejects.toThrow('Private links could not be read');
    expect(server.rootUploads).toEqual([]);
  });

  it.each(['unknown outer format', 'unknown marker content version', 'missing marker bytes', 'extra member'])('blocks all writes on %s', async (kind) => {
    const account = fixtureAccount();
    const server = memoryServer();
    const { transport, manager } = server.connect(account);
    const root = await markedRoot(manager, kind === 'unknown marker content version' ? 2 : 1);
    if (kind === 'unknown outer format') await root.setContent(Uint8Array.of(2, 1));
    if (kind === 'missing marker bytes') await root.setContent('');
    const stored = server.addRoot(root, account.user.username);
    if (kind === 'extra member') stored.members.push({ username: 'other@example.invalid', accessLevel: admin });

    await expect(transport.read()).rejects.toThrow('Private links could not be read');
    await expect(transport.setLinked(pair, true)).rejects.toThrow('Private links could not be read');
    expect(server.rootUploads).toEqual([]);
    expect(server.transactions).toEqual([]);
  });

  it('refuses a valid record transplanted to another item UID', async () => {
    const account = fixtureAccount();
    const server = memoryServer();
    const { manager, transport, seedPair } = server.connect(account);
    const root = server.addRoot(await markedRoot(manager), account.user.username);
    const item = await seedPair(root, pair, 1);
    const itemManager = manager.getItemManager(root.collection);
    const copied = await itemManager.create({}, await item.getContent());
    root.items.set(copied.uid, itemManager.cacheSave(copied, saveContent));

    await expect(transport.read()).rejects.toThrow('Private links could not be read');
    expect(server.transactions).toHaveLength(0);
  });

  it('requires complete discovery and retries a changed root before returning a snapshot', async () => {
    const account = fixtureAccount();
    const server = memoryServer({ pageSize: 1 });
    const { manager, transport, seedPair } = server.connect(account);
    const root = server.addRoot(await markedRoot(manager), account.user.username);
    await seedPair(root, pair, 1);
    await seedPair(root, anotherPair, 1);
    const fetch = vi.mocked(manager.fetch).getMockImplementation()!;
    let fetched = 0;
    vi.mocked(manager.fetch).mockImplementation(async (uid) => {
      if (++fetched === 2) root.stoken = 'advanced-while-paging';
      return fetch(uid);
    });
    expect(await transport.read()).toEqual([pair, anotherPair]);
    expect(fetched).toBe(4);

    vi.mocked(manager.list).mockResolvedValue({ data: [], done: false, stoken: '' });
    await expect(transport.setLinked(pair, false)).rejects.toThrow('Private links could not be read');
    expect(server.transactions).toHaveLength(0);
  });

  it('reconciles simultaneous first roots and limits stale same-pair writers to one physical insert', async () => {
    const account = fixtureAccount();
    const server = memoryServer();
    const first = server.connect(account);
    const second = server.connect(await Etebase.Account.restore(await account.save()));
    server.hooks.beforeUpload = releaseTogether();
    server.hooks.beforeTransaction = releaseTogether();

    expect(await Promise.all([first.transport.setLinked(pair, true), second.transport.setLinked(pair, true)]))
      .toEqual([[pair], [pair]]);
    expect(server.rootUploads).toHaveLength(2);
    expect(new Set(server.rootUploads).size).toBe(2);
    const chosenUid = [...server.rootUploads].sort()[0];
    expect(server.transactions).toHaveLength(2);
    expect(server.transactions.every((write) => write.rootUid === chosenUid)).toBe(true);
    expect(server.transactions[0].stoken).toBe(server.transactions[1].stoken);
    expect(server.roots.get(chosenUid)?.items.size).toBe(1);
  });

  it('merges divergent roots with unlink winning a same-counter tie and only a newer link restoring it', async () => {
    const account = fixtureAccount();
    const server = memoryServer({ pageSize: 1 });
    const { manager, transport, seedPair } = server.connect(account);
    const left = server.addRoot(await markedRoot(manager), account.user.username);
    const right = server.addRoot(await markedRoot(manager), account.user.username);
    await seedPair(left, pair, 5);
    await seedPair(right, pair, 5, false);
    await seedPair(right, anotherPair, 2);

    expect(await transport.read()).toEqual([anotherPair]);
    expect(new Set((await transport.setLinked(pair, true)).map(noteContactPairKey))).toEqual(new Set([pair, anotherPair].map(noteContactPairKey)));
    expect(await transport.setLinked(pair, false)).toEqual([anotherPair]);
    expect(server.transactions.every(({ rootUid }) => rootUid === [left.collection.uid, right.collection.uid].sort()[0])).toBe(true);
  });

  it.each(['before', 'after'] as const)('reconciles root and item timeouts %s commit', async (timing) => {
    const account = fixtureAccount();
    const server = memoryServer();
    const { transport } = server.connect(account);
    const failOnce = () => vi.fn().mockRejectedValueOnce(new Etebase.NetworkError('fixture timeout')).mockResolvedValue(undefined);
    server.hooks[timing === 'before' ? 'beforeUpload' : 'afterUpload'] = failOnce();
    server.hooks[timing === 'before' ? 'beforeTransaction' : 'afterTransaction'] = failOnce();

    expect(await transport.setLinked(pair, true)).toEqual([pair]);
    expect(server.rootUploads).toHaveLength(timing === 'before' ? 2 : 1);
    expect(new Set(server.rootUploads).size).toBe(1);
    expect(server.transactions).toHaveLength(timing === 'before' ? 2 : 1);
    expect([...server.roots.values()][0].items.size).toBe(1);
  });

  it('remaps large moves in bounded transactions, keeping each source and destination together across retries', async () => {
    const account = fixtureAccount();
    const server = memoryServer();
    const { manager, transport, seedPair } = server.connect(account);
    const root = server.addRoot(await markedRoot(manager), account.user.username);
    const destination = reference('destination-notebook', 'destination-note');
    const sourcePairs = Array.from({ length: 103 }, (_, index) => ({ note: pair.note, contact: reference('address-book', `contact-${index}`) }));
    const movedPairs = sourcePairs.map(({ contact }) => ({ note: destination, contact }));
    for (const [index, sourcePair] of sourcePairs.entries()) await seedPair(root, sourcePair, index + 1);
    await seedPair(root, movedPairs[0], 104);
    const sameNoteUidOtherScope = { ...pair, note: reference('another-notebook', 'note') };
    await seedPair(root, sameNoteUidOtherScope, 105);
    server.hooks.afterTransaction = vi.fn().mockRejectedValueOnce(new Etebase.NetworkError('fixture timeout after commit')).mockResolvedValue(undefined);
    const recheck = vi.fn().mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('fixture write proof expired')).mockResolvedValue(undefined);

    await expect(transport.remapNote(pair.note, destination, recheck)).rejects.toThrow('fixture write proof expired');
    expect(server.transactions.map((transaction) => transaction.itemUids.length)).toEqual([199]);
    const midway = await transport.read();
    expect(new Set(midway.map(noteContactPairKey))).toEqual(new Set([
      ...movedPairs.slice(0, 100), ...sourcePairs.slice(100), sameNoteUidOtherScope,
    ].map(noteContactPairKey)));

    const result = await transport.remapNote(pair.note, destination, recheck);
    expect(new Set(result.map(noteContactPairKey))).toEqual(new Set([...movedPairs, sameNoteUidOtherScope].map(noteContactPairKey)));
    expect(server.transactions.map((transaction) => transaction.itemUids.length)).toEqual([199, 6]);
    expect(server.transactions[0].stoken).not.toBe(server.transactions[1].stoken);
    expect(recheck).toHaveBeenCalledTimes(3);
    expect(root.items.size).toBe(207);
  });

  it('stops work invalidated during a list or asynchronous proof before another SDK dispatch', async () => {
    const account = fixtureAccount();
    const server = memoryServer();
    const { manager } = server.connect(account);
    const state = { allowed: true };
    const guard = () => { if (!state.allowed) throw new Error('fixture gate closed'); };
    const transport = createNoteContactLinkTransport(account, { assertCurrent: guard, assertWritable: guard });
    vi.mocked(manager.list).mockImplementationOnce(async () => {
      state.allowed = false;
      return { data: [], done: true, stoken: '' };
    });
    await expect(transport.read()).rejects.toThrow('fixture gate closed');
    expect(manager.fetch).not.toHaveBeenCalled();

    state.allowed = true;
    await expect(transport.setLinked(pair, true, async () => { state.allowed = false; })).rejects.toThrow('fixture gate closed');
    expect(server.rootUploads).toEqual([]);
    expect(server.transactions).toEqual([]);
  });
});
