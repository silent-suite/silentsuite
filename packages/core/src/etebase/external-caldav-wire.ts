import type { Collection, Item } from 'etebase';

import { readJson, readMessagePack, requireWire, utf8, type WireMap } from './external-caldav-bytes';

export const EXTERNAL_CALDAV_TYPE = 'silentsuite.external.vevent.v1';

const MAX_HEADER = 2048;
const MAX_OPERATION = 96 * 1024;
const MAX_CREATE = 64 * 1024;
const MAX_RESOURCE = 1024 * 1024;
const CAPABILITY_KEYS = ['read', 'create', 'update', 'delete'] as const;

export type Capabilities = Readonly<Record<typeof CAPABILITY_KEYS[number], boolean>>;
export type WireAction = 'create' | 'update' | 'delete';
export type WireState = 'queued' | 'needs-confirmation' | 'applied' | 'conflict' | 'denied' | 'unsupported' | 'discarded';
export type TemporalValue =
  | { form: 'date' | 'utc' | 'floating'; value: string }
  | { form: 'tzid'; value: string; tzid: string };

type FieldChange =
  | { field: 'SUMMARY' | 'DESCRIPTION' | 'LOCATION'; before: string | null; after: string | null }
  | { field: 'DTSTART'; before: TemporalValue; after: TemporalValue }
  | { field: 'DTEND'; before: TemporalValue | null; after: TemporalValue | null };

export type ReplicaHeader = { v: 1; connectionId: string; controlUid: string };
type Generation = { v: 1; connectionId: string; epoch: number };
type Control = Generation & {
  ownerHostId: string;
  state: 'initializing' | 'active' | 'paused' | 'disconnected';
  capabilities: Capabilities;
  lastConfirmedExchange: string | null;
  sourceKey: string;
};
type Operation = Generation & {
  eventUid: string;
  componentKey: { uid: string; recurrenceId: TemporalValue | null };
  changes: readonly FieldChange[];
} & (
  | { action: 'create'; baseProviderVersion: null; predecessorOpUid: null; createVevent: string }
  | { action: Exclude<WireAction, 'create'>; baseProviderVersion: string; predecessorOpUid: string | null }
) & (
  | { state: 'applied'; appliedAt: string; resultProviderVersion: string }
  | { state: Exclude<WireState, 'applied'> }
);

export type ReplicaRecord = { uid: string } & (
  | { kind: 'control'; meta: Generation & { externalKind: 'control' }; body: Control }
  | { kind: 'operation'; meta: Generation & { externalKind: 'operation' }; body: Operation }
  | { kind: 'event'; meta: Generation & {
      externalKind: 'event';
      visibility: 'live' | 'deleted' | 'pending';
      providerVersion: string | null;
      capabilities: Capabilities;
    }; body: Uint8Array }
);

function map(value: unknown): WireMap {
  requireWire(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value as WireMap;
}

function fields(data: WireMap, keys: readonly string[]) {
  requireWire(Object.keys(data).length === keys.length && keys.every(key => Object.hasOwn(data, key)));
}

function matches(value: unknown, pattern: RegExp): value is string {
  // Comparing the complete match also excludes JS's final-newline exception for $.
  return typeof value === 'string' && pattern.exec(value)?.[0] === value;
}

function sdkUid(value: unknown): value is string {
  return matches(value, /^[A-Za-z0-9_-]{1,128}$/);
}

function uuid(value: unknown): value is string {
  return matches(value, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
}

function text(value: unknown, maxBytes: number, multiline = false): value is string {
  const forbidden = multiline ? /[\x00-\x08\x0b-\x1f\x7f]/ : /[\x00-\x1f\x7f]/;
  return typeof value === 'string' && !forbidden.test(value) && new TextEncoder().encode(value).length <= maxBytes;
}

function oneOf<T extends string>(value: unknown, choices: readonly T[]): value is T {
  return choices.some(choice => choice === value);
}

function capabilities(value: unknown) {
  const data = map(value);
  fields(data, CAPABILITY_KEYS);
  requireWire(CAPABILITY_KEYS.every(key => typeof data[key] === 'boolean'));
}

function calendarDate(value: string) {
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(4, 6));
  const day = Number(value.slice(6, 8));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return year > 0 && day >= 1 && day <= days[month - 1];
}

function calendarTime(value: string, maxSeconds: number) {
  return Number(value.slice(0, 2)) <= 23 && Number(value.slice(2, 4)) <= 59 &&
    Number(value.slice(4, 6)) <= maxSeconds;
}

function timestamp(value: unknown) {
  return matches(value, /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,3})?Z$/) &&
    calendarDate(value.slice(0, 10).replaceAll('-', '')) &&
    calendarTime(value.slice(11, 19).replaceAll(':', ''), 59);
}

function temporal(value: unknown) {
  const data = map(value);
  const { form, value: stamp, tzid } = data;
  requireWire(oneOf(form, ['date', 'utc', 'floating', 'tzid']));
  fields(data, form === 'tzid' ? ['form', 'value', 'tzid'] : ['form', 'value']);
  if (form === 'tzid') requireWire(text(tzid, 256) && tzid.length > 0);
  const pattern = form === 'date' ? /^[0-9]{8}$/ :
    form === 'utc' ? /^[0-9]{8}T[0-9]{6}Z$/ : /^[0-9]{8}T[0-9]{6}$/;
  requireWire(matches(stamp, pattern) && calendarDate(stamp) &&
    (form === 'date' || calendarTime(stamp.slice(9), 60)));
}

function sameValue(before: unknown, after: unknown): boolean {
  if (before === after) return true;
  if (before === null || after === null || typeof before !== 'object' || typeof after !== 'object') return false;
  const left = map(before);
  const right = map(after);
  return left.form === right.form && left.value === right.value && left.tzid === right.tzid;
}

function generation(data: WireMap, connectionId: string) {
  const { epoch } = data;
  requireWire(data.v === 1 && data.connectionId === connectionId &&
    typeof epoch === 'number' && Number.isInteger(epoch) && epoch > 0 && epoch <= 0x7fff_ffff);
}

/** A fold can split a UTF-8 character, so remove folds at the byte boundary. */
export function decodeUnfoldedCalendar(bytes: Uint8Array): string {
  let unfolded: Uint8Array | undefined;
  let start = 0;
  let length = 0;
  for (let index = 0; index + 1 < bytes.length; index++) {
    const next = bytes[index + 1];
    if (bytes[index] !== 0x0a || (next !== 0x20 && next !== 0x09)) continue;
    const end = index > start && bytes[index - 1] === 0x0d ? index - 1 : index;
    unfolded ??= new Uint8Array(bytes.length);
    unfolded.set(bytes.subarray(start, end), length);
    length += end - start;
    start = index + 2;
  }
  if (!unfolded) return utf8(bytes);
  unfolded.set(bytes.subarray(start), length);
  return utf8(unfolded.subarray(0, length + bytes.length - start));
}

/** Check component framing while keeping the original octets for the fidelity parser. */
function calendarEnvelope(bytes: Uint8Array, createUid?: string) {
  const root = createUid === undefined ? 'VCALENDAR' : 'VEVENT';
  const lines = decodeUnfoldedCalendar(bytes).split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();

  const stack: string[] = [];
  let events = 0;
  let completed = false;
  const createFields = new Set<string>();
  for (const line of lines) {
    requireWire(!completed && line.length > 0 && !/[\x00-\x08\x0a-\x1f\x7f]/.test(line));
    const marker = /^(BEGIN|END):([A-Z0-9-]+)$/i.exec(line);
    if (!marker || marker[0] !== line) {
      requireWire(stack.length > 0 && line.includes(':') && !/^(?:BEGIN|END)[:;]/i.test(line));
      if (createUid !== undefined && stack.length === 1) {
        const name = line.split(/[;:]/, 1)[0].toUpperCase();
        requireWire(name !== 'RECURRENCE-ID');
        if (oneOf(name, ['UID', 'DTSTART', 'DTSTAMP'])) {
          requireWire(!createFields.has(name) && !line.endsWith(':'));
          if (name === 'UID') requireWire(line.slice(4) === createUid && line[3] === ':');
          createFields.add(name);
        }
      }
      continue;
    }

    const component = marker[2].toUpperCase();
    if (marker[1].toUpperCase() === 'BEGIN') {
      requireWire(stack.length < 8);
      if (stack.length === 0) requireWire(component === root);
      else if (stack.length === 1 && root === 'VCALENDAR') {
        requireWire(component === 'VEVENT' || component === 'VTIMEZONE');
        if (component === 'VEVENT') events++;
      } else {
        requireWire(!oneOf(component, ['VEVENT', 'VCALENDAR', 'VTIMEZONE', 'VTODO', 'VJOURNAL', 'VFREEBUSY']));
      }
      stack.push(component);
    } else {
      requireWire(stack.pop() === component);
      completed = stack.length === 0;
    }
  }
  requireWire(completed && (createUid === undefined ? events > 0 : createFields.size === 3));
}

function control(data: WireMap) {
  fields(data, ['v', 'connectionId', 'epoch', 'ownerHostId', 'state', 'capabilities', 'lastConfirmedExchange', 'sourceKey']);
  requireWire(uuid(data.ownerHostId) && oneOf(data.state, ['initializing', 'active', 'paused', 'disconnected']) &&
    (data.lastConfirmedExchange === null || timestamp(data.lastConfirmedExchange)) &&
    matches(data.sourceKey, /^[0-9a-f]{64}$/));
  capabilities(data.capabilities);
}

function operation(data: WireMap, ownUid: string, controlUid: string) {
  const { action, state, eventUid, baseProviderVersion, predecessorOpUid, changes } = data;
  requireWire(oneOf(action, ['create', 'update', 'delete']) &&
    oneOf(state, ['queued', 'needs-confirmation', 'applied', 'conflict', 'denied', 'unsupported', 'discarded']));
  const keys = ['v', 'connectionId', 'epoch', 'eventUid', 'baseProviderVersion', 'predecessorOpUid',
    'action', 'componentKey', 'changes', 'state'];
  if (action === 'create') keys.push('createVevent');
  if (state === 'applied') keys.push('resultProviderVersion', 'appliedAt');
  fields(data, keys);

  requireWire(sdkUid(eventUid) && eventUid !== ownUid && eventUid !== controlUid);
  requireWire(action === 'create' ? baseProviderVersion === null : uuid(baseProviderVersion));
  requireWire(predecessorOpUid === null || (sdkUid(predecessorOpUid) &&
    ![ownUid, controlUid, eventUid].includes(predecessorOpUid) && action !== 'create'));

  const key = map(data.componentKey);
  fields(key, ['uid', 'recurrenceId']);
  requireWire(text(key.uid, 1024) && key.uid.length > 0);
  if (key.recurrenceId !== null) temporal(key.recurrenceId);

  requireWire(Array.isArray(changes) && (action === 'update' ? changes.length > 0 && changes.length <= 5 : changes.length === 0));
  const seen = new Set<string>();
  for (const value of changes) {
    const change = map(value);
    const { field, before, after } = change;
    fields(change, ['field', 'before', 'after']);
    requireWire(oneOf(field, ['SUMMARY', 'DESCRIPTION', 'LOCATION', 'DTSTART', 'DTEND']) && !seen.has(field));
    seen.add(field);
    for (const value of [before, after]) {
      if (field === 'DTSTART' || field === 'DTEND') {
        if (field === 'DTSTART' || value !== null) temporal(value);
      } else {
        requireWire(value === null || text(value, 4096, true));
      }
    }
    requireWire(!sameValue(before, after));
  }
  if (action === 'create') {
    const encoded = data.createVevent;
    requireWire(key.recurrenceId === null && typeof encoded === 'string' &&
      encoded.length > 0 && encoded.length <= 4 * Math.ceil(MAX_CREATE / 3));
    const decoded = atob(encoded);
    requireWire(decoded.length <= MAX_CREATE && btoa(decoded) === encoded);
    calendarEnvelope(Uint8Array.from(decoded, char => char.charCodeAt(0)), key.uid);
  }
  if (state === 'applied') {
    requireWire(uuid(data.resultProviderVersion) && data.resultProviderVersion !== baseProviderVersion &&
      timestamp(data.appliedAt));
  }
}

/** Decode decrypted collection bytes. A null result leaves the source untouched. */
export function decodeReplicaHeader(type: string, raw: Uint8Array): ReplicaHeader | null {
  if (type !== EXTERNAL_CALDAV_TYPE || raw.length > MAX_HEADER) return null;
  try {
    const header = map(readJson(raw));
    fields(header, ['v', 'connectionId', 'controlUid']);
    requireWire(header.v === 1 && uuid(header.connectionId) && sdkUid(header.controlUid));
    return header as ReplicaHeader;
  } catch {
    return null;
  }
}

/** Read the header and body directly from the SDK's binary content, before any map decoding. */
export function decodeReplicaRecord(replica: ReplicaHeader, uid: string, raw: Uint8Array): ReplicaRecord | null {
  if (!sdkUid(uid) || raw.length < 5 || raw.length > 4 + MAX_HEADER + MAX_RESOURCE) return null;
  try {
    const headerLength = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(0);
    requireWire(headerLength > 0 && headerLength <= MAX_HEADER && headerLength <= raw.length - 4);
    const meta = map(readMessagePack(raw.subarray(4, 4 + headerLength)));
    generation(meta, replica.connectionId);
    const { externalKind: kind } = meta;
    const bytes = raw.subarray(4 + headerLength);
    if (kind === 'event') {
      requireWire(uid !== replica.controlUid && bytes.length <= MAX_RESOURCE);
      fields(meta, ['v', 'connectionId', 'epoch', 'externalKind', 'visibility', 'providerVersion', 'capabilities']);
      capabilities(meta.capabilities);
      requireWire(oneOf(meta.visibility, ['live', 'deleted', 'pending']));
      if (meta.visibility === 'pending') {
        requireWire(meta.providerVersion === null && bytes.length === 0);
      } else {
        requireWire(uuid(meta.providerVersion));
        calendarEnvelope(bytes);
      }
      return { uid, kind, meta, body: bytes } as ReplicaRecord;
    }

    requireWire(kind === 'control' || kind === 'operation');
    requireWire((kind === 'control') === (uid === replica.controlUid));
    requireWire(bytes.length <= (kind === 'control' ? MAX_HEADER : MAX_OPERATION));
    fields(meta, ['v', 'connectionId', 'epoch', 'externalKind']);
    const body = map(readJson(bytes));
    generation(body, replica.connectionId);
    requireWire(body.epoch === meta.epoch);
    if (kind === 'control') control(body);
    else operation(body, uid, replica.controlUid);
    return { uid, kind, meta, body } as ReplicaRecord;
  } catch {
    return null;
  }
}

export async function readReplicaHeader(collection: Collection): Promise<ReplicaHeader | null> {
  if (collection.isDeleted) return null;
  const type = collection.getCollectionType();
  if (type !== EXTERNAL_CALDAV_TYPE) return null;
  return decodeReplicaHeader(type, await collection.getContent());
}

export async function readReplicaRecord(replica: ReplicaHeader, item: Item): Promise<ReplicaRecord | null> {
  if (item.isDeleted) return null;
  return decodeReplicaRecord(replica, item.uid, await item.getContent());
}

export function isListedEvent(record: ReplicaRecord | null, currentEpoch: number): boolean {
  return record?.kind === 'event' && record.meta.epoch === currentEpoch && record.meta.visibility === 'live';
}

/** A null result only means this wire-level precheck found no blocker. */
export function operationWireBlock(
  record: Extract<ReplicaRecord, { kind: 'operation' }>,
  currentEpoch: number,
  currentVersion: string | null,
  effectiveCapabilities: Partial<Capabilities>,
): 'paused' | 'not-queued' | 'denied' | 'conflict' | null {
  if (record.meta.epoch !== currentEpoch) return 'paused';
  if (record.body.state !== 'queued') return 'not-queued';
  if (effectiveCapabilities.read !== true || effectiveCapabilities[record.body.action] !== true) return 'denied';
  return record.body.baseProviderVersion === currentVersion ? null : 'conflict';
}
