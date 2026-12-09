import * as Etebase from 'etebase';

import { admitCollections } from './collection-key-pins.js';
import { COLLECTION_TYPE_NOTE_CONTACT_LINKS as COLLECTION_TYPE } from './constants.js';
import {
  deserializeNoteContactRecord,
  isNoteContactRef,
  isNoteContactUid,
  noteContactPairKey,
  noteContactRefKey,
  serializeNoteContactRecord,
} from '../models/note-contact-link.js';
import type { NoteContactPair, NoteContactRecord, NoteContactRef } from '../models/note-contact-link.js';

const ROOT_MARKER_VERSION = 1;
const MAX_ROOT_MARKER_BYTES = 4096;
const MAX_PAGES = 1000;
const MAX_ATTEMPTS = 3;
// Matches the item transaction limit in the server's collection router.
const MAX_TRANSACTION_ITEMS = 200;

interface Gates {
  assertCurrent(): void;
  assertWritable(): void;
}

type BeforeWrite = () => void | Promise<void>;

interface PairChange {
  pair: NoteContactPair;
  active: boolean;
}

interface RootSnapshot {
  collection: Etebase.Collection;
  stoken: string;
  items: Map<string, Etebase.Item>;
}

interface Inventory {
  root?: RootSnapshot;
  records: Map<string, NoteContactRecord>;
  counter: number;
}

interface Page<T> {
  data: T[];
  done: boolean;
  stoken?: string | null;
  iterator?: string | null;
}

class SnapshotChangedError extends Error {}

async function listComplete<T>(
  assertCurrent: () => void,
  list: (cursor?: string) => Promise<Page<T>>,
  cursorField: 'stoken' | 'iterator',
): Promise<T[]> {
  const rows: T[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex += 1) {
    assertCurrent();
    const page = await list(cursor);
    assertCurrent();
    rows.push(...page.data);
    const next = page[cursorField];
    if (page.done === true) {
      if (rows.length === 0 || next) return rows;
      break;
    }
    if (!next || seen.has(next)) break;
    seen.add(next);
    cursor = next;
  }
  throw new Error('Incomplete private link listing');
}

async function prepareRoot(account: Etebase.Account, manager: Etebase.CollectionManager): Promise<Etebase.Collection> {
  const root = await manager.create(COLLECTION_TYPE, {}, '');
  await admitCollections(account, [root]);
  const marker = await manager.create(COLLECTION_TYPE, {}, JSON.stringify({
    v: ROOT_MARKER_VERSION,
    rootUid: root.uid,
  }));
  // The unpublished collection seals the marker to the account's own key.
  // Version the SDK cache bytes on the outside as its positional layout is SDK-specific.
  const cached = manager.cacheSave(marker, { saveContent: true });
  if (cached.length >= MAX_ROOT_MARKER_BYTES) throw new Error('Private link marker is too large');
  const envelope = new Uint8Array(1 + cached.length);
  envelope[0] = ROOT_MARKER_VERSION;
  envelope.set(cached, 1);
  await root.setContent(envelope);
  return root;
}

/** A valid account marker bound to another UID is affirmative evidence of a copied root. */
async function hasOwnMarker(manager: Etebase.CollectionManager, root: Etebase.Collection): Promise<boolean> {
  if (root.isDeleted || root.getCollectionType() !== COLLECTION_TYPE) {
    throw new Error('Invalid private link collection');
  }
  const bytes = await root.getContent();
  if (bytes[0] !== ROOT_MARKER_VERSION || bytes.length > MAX_ROOT_MARKER_BYTES) {
    throw new Error('Unsupported private link marker');
  }
  const marker = manager.cacheLoad(bytes.subarray(1));
  if (marker.isDeleted || marker.getCollectionType() !== COLLECTION_TYPE) {
    throw new Error('Invalid private link marker');
  }
  const payload = JSON.parse(await marker.getContent(Etebase.OutputFormat.String));
  if (payload?.v !== ROOT_MARKER_VERSION || !isNoteContactUid(payload.rootUid) || Object.keys(payload).length !== 2) {
    throw new Error('Invalid private link marker');
  }
  return payload.rootUid === root.uid;
}

function activePairs(inventory: Inventory): NoteContactPair[] {
  return [...inventory.records.values()].flatMap(({ note, contact, active }) => active ? [{ note, contact }] : []);
}

function retryableWrite(error: unknown): boolean {
  return error instanceof Etebase.ConflictError || error instanceof Etebase.NetworkError
    || error instanceof Etebase.TemporaryServerError || error instanceof Etebase.ServerError;
}

export function createNoteContactLinkTransport(account: Etebase.Account, gates: Gates) {
  const manager = account.getCollectionManager();
  const assertCurrent = () => gates.assertCurrent();
  let preparedRoot: Etebase.Collection | undefined;

  async function inventoryOnce(): Promise<Inventory> {
    const roots = await listComplete(assertCurrent, (stoken) => manager.list(COLLECTION_TYPE, { stoken }), 'stoken');
    await admitCollections(account, roots);
    const uids = [...new Set(roots.map((root) => root.uid))].sort();
    const inventory: Inventory = { records: new Map(), counter: 0 };

    for (const uid of uids) {
      assertCurrent();
      if (!isNoteContactUid(uid)) throw new Error('Invalid private link collection');
      const collection = await manager.fetch(uid);
      await admitCollections(account, [collection]);
      assertCurrent();
      if (collection.uid !== uid) throw new Error('Invalid private link collection');
      const ownsMarker = await hasOwnMarker(manager, collection);
      assertCurrent();
      if (!ownsMarker) continue;

      const { stoken } = collection;
      if (collection.accessLevel !== Etebase.CollectionAccessLevel.Admin || !stoken) {
        throw new Error('Private link collection access could not be verified');
      }
      const memberManager = manager.getMemberManager(collection);
      const members = await listComplete(assertCurrent, (iterator) => memberManager.list({ iterator, limit: 2 }), 'iterator');
      if (members.length !== 1 || members[0].username !== account.user.username
        || members[0].accessLevel !== Etebase.CollectionAccessLevel.Admin) {
        throw new Error('Private link collection membership could not be verified');
      }

      const itemManager = manager.getItemManager(collection);
      const rows = await listComplete(assertCurrent, (stoken) => itemManager.list({ stoken }), 'stoken');
      const items = new Map<string, Etebase.Item>();
      for (const item of new Map(rows.map((item) => [item.uid, item])).values()) {
        assertCurrent();
        if (item.isDeleted) throw new Error('Invalid private link item');
        const content = await item.getContent(Etebase.OutputFormat.String);
        assertCurrent();
        const record = deserializeNoteContactRecord(content);
        const key = noteContactPairKey(record);
        if (record.rootUid !== uid || record.itemUid !== item.uid || items.has(key)) {
          throw new Error('Invalid private link item binding');
        }
        items.set(key, item);
        inventory.counter = Math.max(inventory.counter, record.counter);
        const winner = inventory.records.get(key);
        if (!winner || record.counter > winner.counter || (record.counter === winner.counter && !record.active)) {
          inventory.records.set(key, record);
        }
      }

      assertCurrent();
      const after = await manager.fetch(uid);
      await admitCollections(account, [after]);
      assertCurrent();
      if (after.uid !== uid || after.isDeleted || after.etag !== collection.etag || after.stoken !== stoken
        || after.accessLevel !== collection.accessLevel || after.getCollectionType() !== COLLECTION_TYPE) {
        throw new SnapshotChangedError();
      }
      after.verify();
      inventory.root ??= { collection: after, stoken, items };
    }
    assertCurrent();
    if (inventory.root) preparedRoot = undefined;
    return inventory;
  }

  async function readInventory(): Promise<Inventory> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      try {
        return await inventoryOnce();
      } catch (error) {
        assertCurrent();
        if (!(error instanceof SnapshotChangedError)) break;
      }
    }
    // SDK and parser errors can contain identifiers or decrypted content.
    throw new Error('Private links could not be read');
  }

  async function dispatch(write: () => Promise<void>, beforeWrite?: BeforeWrite): Promise<'saved' | 'retry' | 'refused'> {
    gates.assertWritable();
    const proof = beforeWrite?.();
    if (proof) await proof;
    gates.assertWritable();
    try {
      await write();
      return 'saved';
    } catch (error) {
      return retryableWrite(error) ? 'retry' : 'refused';
    }
  }

  async function mutate(
    changesFor: (inventory: Inventory) => PairChange[],
    beforeWrite?: BeforeWrite,
  ): Promise<readonly NoteContactPair[]> {
    let rootAcknowledged = false;
    let lastTransaction: { changes: PairChange[]; acknowledged: boolean } | undefined;
    let rootAttempts = 0;
    let itemAttempts = 0;
    while (true) {
      gates.assertWritable();
      const inventory = await readInventory();
      gates.assertWritable();
      if (lastTransaction) {
        const applied = lastTransaction.changes.every(({ pair, active }) =>
          inventory.records.get(noteContactPairKey(pair))?.active === active);
        if (applied) itemAttempts = 0;
        else if (lastTransaction.acknowledged) break;
      }
      const changes = changesFor(inventory);
      if (changes.length === 0) return activePairs(inventory);

      const { root } = inventory;
      if (!root) {
        if (rootAcknowledged || rootAttempts >= MAX_ATTEMPTS) break;
        rootAttempts += 1;
        // Only an explicit link can produce changes with no root in the inventory.
        const collection = preparedRoot ??= await prepareRoot(account, manager);
        const outcome = await dispatch(() => manager.upload(collection), beforeWrite);
        if (outcome === 'refused') break;
        rootAcknowledged = outcome === 'saved';
        if (rootAcknowledged) preparedRoot = undefined;
        // Rediscover after any outcome. Keep this UID if an upload needs retrying.
        continue;
      }

      if (itemAttempts >= MAX_ATTEMPTS || inventory.counter >= Number.MAX_SAFE_INTEGER) break;
      itemAttempts += 1;
      const itemManager = manager.getItemManager(root.collection);
      const items: Etebase.Item[] = [];
      for (const { pair, active } of changes) {
        gates.assertWritable();
        const existing = root.items.get(noteContactPairKey(pair));
        const item = existing?._clone() ?? await itemManager.create({}, '');
        await item.setContent(serializeNoteContactRecord({
          note: pair.note,
          contact: pair.contact,
          v: 1,
          rootUid: root.collection.uid,
          itemUid: item.uid,
          counter: inventory.counter + 1,
          active,
        }));
        items.push(item);
      }
      const outcome = await dispatch(
        () => itemManager.transaction(items, [root.collection.item], { stoken: root.stoken }),
        beforeWrite,
      );
      if (outcome === 'refused') break;
      lastTransaction = { changes, acknowledged: outcome === 'saved' };
    }
    throw new Error('Private link change could not be confirmed');
  }

  return {
    async read(): Promise<readonly NoteContactPair[]> {
      const inventory = await readInventory();
      assertCurrent();
      return activePairs(inventory);
    },

    async setLinked(pair: NoteContactPair, active: boolean, beforeWrite?: BeforeWrite): Promise<readonly NoteContactPair[]> {
      if (!isNoteContactRef(pair.note) || !isNoteContactRef(pair.contact) || typeof active !== 'boolean') {
        throw new Error('Invalid private link endpoints');
      }
      const key = noteContactPairKey(pair);
      return mutate(({ records }) => (records.get(key)?.active ?? false) === active ? [] : [{ pair, active }], beforeWrite);
    },

    async remapNote(source: NoteContactRef, destination: NoteContactRef, beforeWrite?: BeforeWrite): Promise<readonly NoteContactPair[]> {
      if (!isNoteContactRef(source) || !isNoteContactRef(destination)) throw new Error('Invalid private link endpoints');
      const sourceKey = noteContactRefKey(source);
      return mutate(({ records }) => {
        if (sourceKey === noteContactRefKey(destination)) return [];
        const changes: PairChange[] = [];
        for (const { note, contact, active } of records.values()) {
          if (!active || noteContactRefKey(note) !== sourceKey) continue;
          const pair = { note: destination, contact };
          const needsDestination = !records.get(noteContactPairKey(pair))?.active;
          if (changes.length + (needsDestination ? 2 : 1) > MAX_TRANSACTION_ITEMS) break;
          // Keep the source tombstone and destination link together on either side of the cap.
          changes.push({ pair: { note, contact }, active: false });
          if (needsDestination) changes.push({ pair, active: true });
        }
        return changes;
      }, beforeWrite);
    },
  };
}
