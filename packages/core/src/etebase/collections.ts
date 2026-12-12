import * as Etebase from 'etebase';

import { admitCollections } from './collection-key-pins.js';
import { EXTERNAL_CALDAV_TYPE } from './external-caldav-wire.js';
import { COLLECTION_TYPE_SHARING_APPROVALS } from './constants.js';

import type { ItemMeta } from './types.js';

// Internal collections reach only a listing of their own type, even when a server returns them in another.
const INTERNAL_TYPES = new Set<string>([EXTERNAL_CALDAV_TYPE, COLLECTION_TYPE_SHARING_APPROVALS]);

export interface CollectionMeta {
  name: string;
  description?: string;
  color?: string;
  mtime?: number;
}

export interface CollectionMetaUpdate {
  name?: string;
  description?: string;
  color?: string;
  mtime?: number;
}

/** Etebase notes identify plain notes by an empty item type, so never upload one. */
function toEtebaseItemMeta(meta: ItemMeta): ItemMeta {
  const next: ItemMeta = { ...meta };
  if (!next.type) delete next.type;
  return next;
}

/** An item's stored metadata is not a map of fields, so a save cannot merge into it. */
class ItemMetaNotAMapError extends Error {
  constructor() {
    super('Item metadata is not a map');
    this.name = 'ItemMetaNotAMapError';
  }
}

/**
 * `meta` merged over the item's current metadata, so fields other clients
 * wrote (e.g. EteSync Notes) survive. Metadata that is not a plain map (a
 * string, a list, an object with a foreign prototype) refuses the save, the
 * same way note moves refuse it, instead of spreading it into index keys.
 * Metadata that decodes to null or undefined holds no fields.
 */
function mergedItemMeta(current: unknown, meta: ItemMeta): ItemMeta {
  if (current == null) return toEtebaseItemMeta(meta);
  const prototype = typeof current === 'object' ? Object.getPrototypeOf(current) : undefined;
  if (prototype !== Object.prototype && prototype !== null) throw new ItemMetaNotAMapError();
  return toEtebaseItemMeta({ ...(current as ItemMeta), ...meta });
}

export interface ItemListResponse {
  items: Etebase.Item[];
  stoken: string | null;
  done: boolean;
}

/**
 * Create a new collection of the given type. Its key is pinned before upload,
 * so a later listing must present the key created here.
 */
export async function createCollection(
  account: Etebase.Account,
  collectionType: string,
  meta: CollectionMeta,
  beforeDispatch?: () => void,
): Promise<Etebase.Collection> {
  const collectionManager = account.getCollectionManager();
  const collection = await collectionManager.create(
    collectionType,
    {
      name: meta.name,
      description: meta.description,
      color: meta.color,
      ...(meta.mtime !== undefined ? { mtime: meta.mtime } : {}),
    },
    '',
  );
  await admitCollections(account, [collection]);
  beforeDispatch?.();
  await collectionManager.upload(collection);
  return collection;
}

/** Upper bound on server pages read by listCollections before it gives up. */
const MAX_COLLECTION_LIST_PAGES = 1000;

/**
 * List all collections of a given type, following every server page.
 * Throws rather than returning a partial list if paging cannot complete, and
 * throws CollectionKeyPinError if any collection's key fails its pin.
 */
export async function listCollections(
  account: Etebase.Account,
  collectionType: string,
): Promise<Etebase.Collection[]> {
  const collectionManager = account.getCollectionManager();
  let response = await collectionManager.list(collectionType);
  // Later pages win so a tombstone replaces the live copy seen on an earlier page.
  const byUid = new Map<string, Etebase.Collection>();
  // Every collection the server returned, including tombstones and memberships
  // removed on a later page, is checked against the pins: their keys still count.
  const seen: Etebase.Collection[] = [...response.data];
  for (const collection of response.data) byUid.set(collection.uid, collection);
  const seenStokens = new Set<string>();
  let pages = 1;
  while (response.done !== true) {
    if (pages >= MAX_COLLECTION_LIST_PAGES) {
      throw new Error(`Collection list exceeded ${MAX_COLLECTION_LIST_PAGES} pages`);
    }
    pages += 1;
    const stoken = response.stoken;
    if (!stoken) {
      throw new Error('Collection list is not done but returned no stoken');
    }
    if (seenStokens.has(stoken)) {
      throw new Error('Collection list returned a repeated stoken');
    }
    seenStokens.add(stoken);
    response = await collectionManager.list(collectionType, { stoken });
    seen.push(...response.data);
    for (const collection of response.data) byUid.set(collection.uid, collection);
    for (const removed of response.removedMemberships ?? []) byUid.delete(removed.uid);
  }
  await admitCollections(account, seen);
  return [...byUid.values()].filter((collection) => {
    const type = collection.getCollectionType?.();
    return !collection.isDeleted && (type === collectionType || !INTERNAL_TYPES.has(type ?? ''));
  });
}

/**
 * Get a single collection by UID, refused if its key fails its pin.
 */
export async function getCollection(
  account: Etebase.Account,
  collectionUid: string,
): Promise<Etebase.Collection> {
  const collectionManager = account.getCollectionManager();
  const collection = await collectionManager.fetch(collectionUid);
  await admitCollections(account, [collection]);
  return collection;
}

/**
 * Update collection metadata and upload the collection.
 */
export async function updateCollectionMeta(
  account: Etebase.Account,
  collection: Etebase.Collection,
  meta: CollectionMetaUpdate,
  beforeDispatch?: () => void,
): Promise<Etebase.Collection> {
  const collectionManager = account.getCollectionManager();
  const currentMeta = (collection as any).getMeta?.() ?? {};
  const nextMeta = {
    ...currentMeta,
    ...(meta.name !== undefined ? { name: meta.name } : {}),
    ...(meta.description !== undefined ? { description: meta.description } : {}),
    ...(meta.color !== undefined ? { color: meta.color } : {}),
    ...(meta.mtime !== undefined ? { mtime: meta.mtime } : {}),
  };

  if (typeof (collection as any).setMeta === 'function') {
    await (collection as any).setMeta(nextMeta);
  } else {
    (collection as any).meta = nextMeta;
  }

  beforeDispatch?.();
  await collectionManager.upload(collection);
  return collection;
}

/**
 * Upload a tombstone for a collection. The delete is made on a copy, so a
 * refused or failed upload leaves the caller's collection as it was and a
 * later metadata edit can't carry the delete with it.
 */
export async function deleteCollection(
  account: Etebase.Account,
  collection: Etebase.Collection,
): Promise<void> {
  const collectionManager = account.getCollectionManager();
  const tombstone = collectionManager.cacheLoad(collectionManager.cacheSave(collection));
  (tombstone as any).delete();
  await collectionManager.upload(tombstone);
}

/**
 * Create a new item in a collection.
 */
export async function createItem(
  account: Etebase.Account,
  collection: Etebase.Collection,
  content: string,
  meta?: ItemMeta,
  beforeDispatch?: () => void,
): Promise<Etebase.Item> {
  const collectionManager = account.getCollectionManager();
  const itemManager = collectionManager.getItemManager(collection);
  const item = await prepareItem(itemManager, content, meta);
  beforeDispatch?.();
  await itemManager.batch([item]);
  return item;
}

/** Prepare an encrypted item locally so a caller can reuse its identity and revision. */
export async function prepareItem(itemManager: Etebase.ItemManager, content: string, meta?: ItemMeta): Promise<Etebase.Item> {
  const item = await itemManager.create(toEtebaseItemMeta(meta ?? {}), content);
  // Ensure meta.name is set for bridge/EteSync compatibility.
  const itemMeta = item.getMeta();
  if (!itemMeta.name) {
    itemMeta.name = item.uid;
    item.setMeta(itemMeta);
  }
  return item;
}

/**
 * List items in a collection, optionally resuming from a sync token.
 */
export async function listItems(
  account: Etebase.Account,
  collection: Etebase.Collection,
  stoken?: string | null,
): Promise<ItemListResponse> {
  const collectionManager = account.getCollectionManager();
  const itemManager = collectionManager.getItemManager(collection);
  const response = await itemManager.list({
    stoken: stoken ?? undefined,
  });
  return {
    items: response.data,
    stoken: response.stoken ?? null,
    done: response.done,
  };
}

/**
 * Update an existing item's content and optionally its metadata.
 */
export async function updateItem(
  account: Etebase.Account,
  collection: Etebase.Collection,
  item: Etebase.Item,
  content: string,
  meta?: ItemMeta,
  beforeDispatch?: () => void,
): Promise<Etebase.Item> {
  const collectionManager = account.getCollectionManager();
  const itemManager = collectionManager.getItemManager(collection);
  if (meta) {
    // Merge so metadata written by other clients (e.g. EteSync Notes) survives.
    await item.setMeta(mergedItemMeta(item.getMeta?.(), meta));
  }
  await item.setContent(content);
  beforeDispatch?.();
  await itemManager.batch([item]);
  return item;
}

/**
 * The server revision an SDK item was saved at, or null when it is unknown or
 * the object has local, unsaved changes.
 */
export function savedRevisionOf(item: Etebase.Item | null | undefined): string | null {
  if (!item) return null;
  const lastEtag = (item as any).encryptedItem?.lastEtag;
  if (typeof lastEtag !== 'string' || lastEtag.length === 0) return null;
  return lastEtag === item.etag ? lastEtag : null;
}

/**
 * Fetch one item fresh from the server. A NotFoundError resolves null;
 * everything else is rethrown. Callers never read null as proof of absence.
 */
export async function fetchItemFresh(
  account: Etebase.Account,
  collection: Etebase.Collection,
  itemUid: string,
): Promise<Etebase.Item | null> {
  try {
    return await account.getCollectionManager().getItemManager(collection).fetch(itemUid);
  } catch (err) {
    if (err instanceof Etebase.NotFoundError || (err instanceof Error && err.name === 'NotFoundError')) return null;
    throw err;
  }
}

export type ConditionalUpdateResult =
  | { kind: 'saved'; item: Etebase.Item; etag: string }
  | { kind: 'conflict' };

function isConflictError(err: unknown): boolean {
  return err instanceof Etebase.ConflictError || (err instanceof Error && err.name === 'ConflictError');
}

/**
 * Write `content` only if the server still holds the given revision. The
 * write goes through a clone, so the source item is never mutated. `deps` are
 * sent as transaction dependencies at their own saved revisions. A 409 is
 * reported as a conflict; every other error is rethrown.
 */
export async function updateItemIfUnchanged(
  account: Etebase.Account,
  collection: Etebase.Collection,
  item: Etebase.Item,
  content: string,
  meta: ItemMeta | undefined,
  options: { etagOverride?: string; deps?: Etebase.Item[]; beforeDispatch?: () => void } = {},
): Promise<ConditionalUpdateResult> {
  const itemManager = account.getCollectionManager().getItemManager(collection);
  const clone = (item as any)._clone() as Etebase.Item;
  (clone as any).encryptedItem.lastEtag = options.etagOverride ?? (item as any).encryptedItem.lastEtag;
  if (meta) {
    await clone.setMeta(mergedItemMeta(clone.getMeta?.(), meta));
  }
  await clone.setContent(content);
  options.beforeDispatch?.();
  try {
    await itemManager.transaction([clone], options.deps);
  } catch (err) {
    if (isConflictError(err)) return { kind: 'conflict' };
    throw err;
  }
  return { kind: 'saved', item: clone, etag: (clone as any).encryptedItem.lastEtag };
}

export interface ScopedCalendarItems {
  master: Etebase.Item;
  copy: Etebase.Item;
  baseRevision: string;
}

type SavedScopedCalendarItems = { kind: 'saved'; master: Etebase.Item; copy: Etebase.Item };

/** Prepare both items without mutating the cached master, using the revision shown to the editor. */
export async function prepareScopedCalendarItems(
  account: Etebase.Account,
  collection: Etebase.Collection,
  item: Etebase.Item,
  baseRevision: string,
  masterContent: string,
  copyContent: string,
): Promise<ScopedCalendarItems> {
  const itemManager = account.getCollectionManager().getItemManager(collection);
  const master = (item as any)._clone() as Etebase.Item;
  (master as any).encryptedItem.lastEtag = baseRevision;
  await master.setContent(masterContent);
  const copy = await prepareItem(itemManager, copyContent);
  return { master, copy, baseRevision };
}

/** Commit a series edit and its additional event together within the source calendar. */
export async function commitScopedCalendarItems(
  account: Etebase.Account,
  collection: Etebase.Collection,
  attempt: ScopedCalendarItems,
): Promise<SavedScopedCalendarItems | { kind: 'conflict' | 'refused' | 'unconfirmed' }> {
  const itemManager = account.getCollectionManager().getItemManager(collection);
  const { master, copy } = attempt;
  try {
    await itemManager.transaction([master, copy]);
    return { kind: 'saved', master, copy };
  } catch (err) {
    if (isConflictError(err)) return { kind: 'conflict' };
    if (err instanceof Etebase.PermissionDeniedError || err instanceof Etebase.UnauthorizedError
      || err instanceof Etebase.NotFoundError) return { kind: 'refused' };
    return { kind: 'unconfirmed' };
  }
}

/** An uncertain attempt can be retried with these same items only if its starting state still holds. */
export async function reconcileScopedCalendarItems(
  account: Etebase.Account,
  collection: Etebase.Collection,
  attempt: ScopedCalendarItems,
): Promise<SavedScopedCalendarItems | { kind: 'retry' | 'unconfirmed' }> {
  const [master, copy] = await Promise.all([
    fetchItemFresh(account, collection, attempt.master.uid),
    fetchItemFresh(account, collection, attempt.copy.uid),
  ]);
  if (master && !master.isDeleted && master.etag === attempt.master.etag
    && copy && !copy.isDeleted && copy.etag === attempt.copy.etag) return { kind: 'saved', master, copy };
  if (master && !master.isDeleted && savedRevisionOf(master) === attempt.baseRevision && copy === null) {
    return { kind: 'retry' };
  }
  return { kind: 'unconfirmed' };
}

export type ConditionalDeleteResult = { kind: 'deleted' } | { kind: 'conflict' };

/**
 * Delete an item only if the server still holds the given revision. The
 * tombstone goes through a clone, so the source item is never mutated. A 409
 * is reported as a conflict; every other error is rethrown.
 */
export async function deleteItemIfUnchanged(
  account: Etebase.Account,
  collection: Etebase.Collection,
  item: Etebase.Item,
  options: { etagOverride?: string; deps?: Etebase.Item[]; beforeDispatch?: () => void } = {},
): Promise<ConditionalDeleteResult> {
  const itemManager = account.getCollectionManager().getItemManager(collection);
  const clone = (item as any)._clone() as Etebase.Item;
  (clone as any).encryptedItem.lastEtag = options.etagOverride ?? (item as any).encryptedItem.lastEtag;
  clone.delete();
  options.beforeDispatch?.();
  try {
    await itemManager.transaction([clone], options.deps);
  } catch (err) {
    if (isConflictError(err)) return { kind: 'conflict' };
    throw err;
  }
  return { kind: 'deleted' };
}

/**
 * Tombstone a collection only if its main item is still at the revision it was
 * fetched at and nothing in the collection changed since `stoken`. Pass a
 * freshly fetched collection: it is marked deleted. A 409 is reported as a
 * conflict; every other error is rethrown.
 */
export async function deleteCollectionIfUnchanged(
  account: Etebase.Account,
  collection: Etebase.Collection,
  stoken: string,
  options: { beforeDispatch?: () => void } = {},
): Promise<ConditionalDeleteResult> {
  (collection as any).delete();
  options.beforeDispatch?.();
  try {
    await account.getCollectionManager().transaction(collection, { stoken });
  } catch (err) {
    if (isConflictError(err)) return { kind: 'conflict' };
    throw err;
  }
  return { kind: 'deleted' };
}

/**
 * Mark an item as deleted and upload the change.
 */
export async function deleteItem(
  account: Etebase.Account,
  collection: Etebase.Collection,
  item: Etebase.Item,
): Promise<void> {
  const collectionManager = account.getCollectionManager();
  const itemManager = collectionManager.getItemManager(collection);
  item.delete();
  await itemManager.batch([item]);
}
