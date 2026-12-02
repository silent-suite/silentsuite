export interface NoteContactRef {
  collectionUid: string;
  itemUid: string;
}

export interface NoteContactPair {
  note: NoteContactRef;
  contact: NoteContactRef;
}

export interface NoteContactRecord extends NoteContactPair {
  v: 1;
  rootUid: string;
  itemUid: string;
  counter: number;
  active: boolean;
}

const UID_PATTERN = /^[a-zA-Z0-9_-]{20,43}$/;
const MAX_RECORD_LENGTH = 512;

export function isNoteContactUid(value: unknown): value is string {
  return typeof value === 'string' && UID_PATTERN.test(value);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isNoteContactRef(value: unknown): value is NoteContactRef {
  return isObject(value) && Object.keys(value).length === 2
    && isNoteContactUid(value.collectionUid) && isNoteContactUid(value.itemUid);
}

export function noteContactRefKey(ref: NoteContactRef): string {
  return `${ref.collectionUid}/${ref.itemUid}`;
}

export function noteContactPairKey(pair: NoteContactPair): string {
  return `${noteContactRefKey(pair.note)}:${noteContactRefKey(pair.contact)}`;
}

function isRecord(value: unknown): value is NoteContactRecord {
  return isObject(value) && Object.keys(value).length === 7 && value.v === 1
    && isNoteContactRef(value.note) && isNoteContactRef(value.contact) && isNoteContactUid(value.rootUid)
    && isNoteContactUid(value.itemUid) && typeof value.active === 'boolean'
    && typeof value.counter === 'number' && Number.isSafeInteger(value.counter) && value.counter > 0;
}

export function serializeNoteContactRecord(record: NoteContactRecord): string {
  if (!isRecord(record)) throw new Error('Invalid private link record');
  return JSON.stringify(record);
}

export function deserializeNoteContactRecord(raw: string): NoteContactRecord {
  if (raw.length <= MAX_RECORD_LENGTH) {
    try {
      const record: unknown = JSON.parse(raw);
      if (isRecord(record)) return record;
    } catch {
      // The record may be missing, malformed, or from an unsupported version.
    }
  }
  throw new Error('Invalid private link record');
}
