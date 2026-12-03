import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as Etebase from 'etebase';
import { describe, expect, it } from 'vitest';
import { encodeReplicaFrame } from './external-caldav-client';

import {
  decodeReplicaHeader,
  decodeReplicaRecord,
  isListedEvent,
  operationWireBlock,
  readReplicaHeader,
  readReplicaRecord,
  type Capabilities,
} from './external-caldav-wire';

type FixtureBody =
  | { text: string }
  | { hex: string }
  | { fixture: string; sha256: string }
  | { repeat: { byte: number; count: number } };

type Vector = {
  name: string;
  uid: string;
  metaHex: string;
  body: FixtureBody;
  headerLength?: number;
  kind: 'control' | 'event' | 'operation' | null;
  meta?: Record<string, unknown>;
  eventList: boolean;
  controlEpoch?: number;
  currentVersion?: string | null;
  capabilities?: Partial<Capabilities>;
  result?: 'paused' | 'denied' | 'conflict';
};

const fixtures = resolve(import.meta.dirname, '../../../../tests/fixtures/external-caldav');
const vectors: {
  collection: { type: string; text: string; decoded: Record<string, unknown> };
  invalidCollections: { type: string; text: string }[];
  records: Vector[];
} = JSON.parse(readFileSync(resolve(fixtures, 'wire-v1.json'), 'utf8'));

const encode = (text: string) => new TextEncoder().encode(text);
const replica = decodeReplicaHeader(vectors.collection.type, encode(vectors.collection.text))!;
const allowAll = { read: true, create: true, update: true, delete: true };

function bodyBytes(body: FixtureBody): Buffer {
  if ('text' in body) return Buffer.from(body.text);
  if ('hex' in body) return Buffer.from(body.hex, 'hex');
  if ('repeat' in body) return Buffer.alloc(body.repeat.count, body.repeat.byte);
  const bytes = readFileSync(resolve(fixtures, body.fixture));
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(body.sha256);
  return bytes;
}

function frame(vector: Vector, body = bodyBytes(vector.body)): Buffer {
  const header = Buffer.from(vector.metaHex, 'hex');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(vector.headerLength ?? header.length);
  return Buffer.concat([length, header, body]);
}

describe('external CalDAV wire v1', () => {
  it('binds the collection type and rejects invalid headers', () => {
    expect(replica).toEqual(vectors.collection.decoded);
    for (const { type, text } of vectors.invalidCollections) {
      expect(decodeReplicaHeader(type, encode(text)), text).toBeNull();
    }
  });

  it.each(vectors.records)('$name', vector => {
    const body = bodyBytes(vector.body);
    const record = decodeReplicaRecord(replica, vector.uid, frame(vector, body));
    expect(record?.kind ?? null).toBe(vector.kind);
    const epoch = vector.controlEpoch ?? 1;
    expect(isListedEvent(record, epoch)).toBe(vector.eventList);
    if (!record) return;
    expect(record.meta).toEqual(vector.meta);
    if (record.kind === 'event') {
      expect(Buffer.from(record.body)).toEqual(body);
    } else {
      expect(record.body).toEqual(JSON.parse(body.toString('utf8')));
    }
    if (record.kind === 'operation') {
      const currentVersion = vector.currentVersion === undefined ? record.body.baseProviderVersion : vector.currentVersion;
      const expected = vector.result ?? (record.body.state === 'queued' ? null : 'not-queued');
      expect(operationWireBlock(record, epoch, currentVersion, vector.capabilities ?? allowAll)).toBe(expected);
    }
  });

  it.each(['control', 'event', 'placeholder', 'pending', 'ack', 'create', 'delete'])(
    'encodes the shared %s frame byte for byte', name => {
      const vector = vectors.records.find(record => record.name === name)!;
      const raw = frame(vector);
      const record = decodeReplicaRecord(replica, vector.uid, raw)!;
      expect(Buffer.from(encodeReplicaFrame(record.meta, bodyBytes(vector.body)))).toEqual(raw);
    },
  );

  it('reads the exact frame through the real SDK binary content getters', async () => {
    await Etebase.ready;
    const accountCrypto = new Etebase.AccountCryptoManager(new Uint8Array(32).fill(13));
    const encryptedCollection = await Etebase.EncryptedCollection.create(
      accountCrypto, vectors.collection.type, { name: 'Synthetic replica' }, encode(vectors.collection.text),
    );
    const collectionCrypto = encryptedCollection.getCryptoManager(accountCrypto);
    const collection = new Etebase.Collection(collectionCrypto, encryptedCollection);
    const header = await readReplicaHeader(collection);
    expect(header).toEqual(replica);

    const makeItem = async (name: string) => {
      const vector = vectors.records.find(record => record.name === name)!;
      const encryptedItem = await Etebase.EncryptedCollectionItem.create(
        collectionCrypto, { name: 'Synthetic record' }, frame(vector),
      );
      return new Etebase.Item(collection.uid, encryptedItem.getCryptoManager(collectionCrypto), encryptedItem);
    };

    const item = await makeItem('event');
    const event = await readReplicaRecord(header!, item);
    expect(event?.kind).toBe('event');
    expect(Buffer.from((event as Extract<typeof event, { kind: 'event' }>).body))
      .toEqual(readFileSync(resolve(fixtures, 'editable-event.ics')));
    expect(await readReplicaRecord(header!, await makeItem('duplicate-msgpack-nested'))).toBeNull();
    item.delete(true);
    expect(await readReplicaRecord(header!, item)).toBeNull();
  });
});
