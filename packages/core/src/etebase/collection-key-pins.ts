import * as Etebase from 'etebase';

import { getAccountFingerprint } from './client.js';

/**
 * Collection key pins.
 *
 * Etebase never rotates a collection key, and every collection is created with
 * its own random key. So one collection UID presenting a different key than
 * before, or two UIDs presenting the same key, never happens legitimately. The
 * client remembers a fingerprint of each collection's key and refuses any
 * collection that breaks either rule, so items are never encrypted under a key
 * that belongs to another collection.
 *
 * The fingerprint is a MAC of a fixed label under the collection key, so it
 * reveals nothing about the key. It is not the wrapped key bytes: those change
 * whenever the same key is wrapped again (for example after a re-invite).
 */
const PIN_LABEL = 'silentsuite.collection-key-pin.v1';

/**
 * Version passed to the collection crypto manager. The SDK's key derivation
 * ignores it today; passing it explicitly keeps the fingerprint independent of
 * the collection's item version. Re-check this on an Etebase upgrade.
 */
const PIN_CRYPTO_VERSION = 1;

/** A collection's key changed, or it matches another collection's key. */
export class CollectionKeyPinError extends Error {
  constructor() {
    super('Collection key does not match the key known for this collection');
    this.name = 'CollectionKeyPinError';
  }
}

/** UID → key fingerprint for one account. */
export type CollectionKeyPins = ReadonlyMap<string, string>;

export interface CollectionKeyPinStore {
  /**
   * Atomically read this account's pins, pass them to `admit`, and add the new
   * pins it returns. If `admit` throws, nothing is written and the error is
   * rethrown. Existing pins are never replaced or removed here.
   */
  update(accountFingerprint: string, admit: (pins: CollectionKeyPins) => CollectionKeyPins): Promise<void>;
}

let pinStore: CollectionKeyPinStore | null = null;

/** Register the app's pin store. It must be set before any collection is listed or fetched. */
export function setCollectionKeyPinStore(store: CollectionKeyPinStore | null): void {
  pinStore = store;
}

/**
 * Unit-test doubles are plain objects without the SDK's encrypted collection.
 * Anything that is, or looks like, an SDK collection is fingerprinted and fails
 * closed if that is not possible.
 */
function isSdkCollection(collection: Etebase.Collection): boolean {
  return collection instanceof Etebase.Collection || (typeof collection === 'object' && collection !== null && 'encryptedCollection' in collection);
}

/**
 * Refuse the batch if any collection's key differs from its pin, or matches the
 * key of another UID in the batch or in the pins; otherwise pin the new ones.
 * The whole batch is checked before anything is stored, so a collection listed
 * before another collection with the same key is refused too.
 */
export async function admitCollections(
  account: Etebase.Account,
  collections: readonly Etebase.Collection[],
): Promise<void> {
  const batch = new Map<string, string>();
  const batchOwners = new Map<string, string>();
  let accountCrypto: ReturnType<Etebase.Account['_getCryptoManager']> | undefined;
  // Encoded per call into the current Uint8Array: libsodium rejects byte arrays
  // from another realm, and test environments can swap the global.
  const label = Uint8Array.from(new TextEncoder().encode(PIN_LABEL));
  for (const collection of collections) {
    if (!isSdkCollection(collection)) continue;
    accountCrypto ??= account._getCryptoManager();
    const fingerprint = Etebase.toBase64(
      collection.encryptedCollection.getCryptoManager(accountCrypto, PIN_CRYPTO_VERSION).calculateMac(label),
    );
    const uid = collection.uid;
    const known = batch.get(uid);
    const owner = batchOwners.get(fingerprint);
    if ((known !== undefined && known !== fingerprint) || (owner !== undefined && owner !== uid)) {
      throw new CollectionKeyPinError();
    }
    batch.set(uid, fingerprint);
    batchOwners.set(fingerprint, uid);
  }
  if (batch.size === 0) return;
  if (!pinStore) throw new Error('No collection key pin store is registered');

  await pinStore.update(getAccountFingerprint(account), (pins) => {
    const owners = new Map<string, string>();
    for (const [uid, fingerprint] of pins) owners.set(fingerprint, uid);
    const added = new Map<string, string>();
    for (const [uid, fingerprint] of batch) {
      const pinned = pins.get(uid);
      if (pinned !== undefined) {
        if (pinned !== fingerprint) throw new CollectionKeyPinError();
        continue;
      }
      const owner = owners.get(fingerprint);
      if (owner !== undefined && owner !== uid) throw new CollectionKeyPinError();
      added.set(uid, fingerprint);
    }
    return added;
  });
}
