import type { Account, Collection, Item } from 'etebase';
import { encode } from '@msgpack/msgpack';
import { fromVEvent, toVEvent, eventOccurrenceWallClock, parseICalDateValue, type CalendarEvent } from '../models/calendar-event.js';
import { resolveTimeZone } from '../utils/zoned-time.js';
import { parseProperty, escapeText, unescapeText, splitCalendarItem, topLevelProperty } from '../utils/ical-parser.js';
import { decodeUnfoldedCalendar, decodeReplicaRecord, readReplicaHeader, readReplicaRecord, type ReplicaRecord, type TemporalValue } from './external-caldav-wire.js';

export type ReplicaEvent = Extract<ReplicaRecord, { kind: 'event' }>;
export type ReplicaOperation = Extract<ReplicaRecord, { kind: 'operation' }>['body'];
export type ReplicaSnapshot = NonNullable<Awaited<ReturnType<typeof readReplicaCalendar>>>;

/** Only an owner-private collection with a complete audience check may expose provider data. */
export async function readReplicaCalendar(account: Account, collection: Collection, guard: () => void) {
  if (!collection.encryptedCollection.serialize().collectionType) return null;
  const header = await readReplicaHeader(collection);
  guard();
  if (!header || collection.accessLevel !== 1 || !account.user.username) return null;
  const cm = account.getCollectionManager();
  const members = await cm.getMemberManager(collection).list({ limit: 2 });
  guard();
  if (!members.done || members.data.length !== 1 || members.data[0]?.username !== account.user.username ||
      members.data[0]?.accessLevel !== 1) return null;
  const invitations = account.getInvitationManager();
  const cursors = new Set<string>();
  let iterator: string | undefined;
  for (;;) {
    const page = await invitations.listOutgoing({ iterator });
    guard();
    if (page.data.some(i => i.collection === collection.uid)) return null;
    if (page.done) break;
    if (!page.iterator || cursors.has(page.iterator) || cursors.size >= 1000) throw new Error('Incomplete invitation listing');
    iterator = page.iterator;
    cursors.add(iterator);
  }
  const manager = cm.getItemManager(collection);
  const items = new Map<string, { item: Item; record: ReplicaRecord }>();
  cursors.clear();
  let stoken: string | undefined;
  for (;;) {
    const page = await manager.list({ stoken });
    guard();
    for (const item of page.data) {
      guard();
      if (!item.isDeleted && item.isMissingContent) {
        await manager.downloadContent(item);
        guard();
      }
      const record = await readReplicaRecord(header, item);
      if (record) items.set(item.uid, { item, record });
      else items.delete(item.uid);
    }
    guard();
    if (page.done) break;
    if (!page.stoken || cursors.has(page.stoken) || cursors.size >= 10000) throw new Error('Incomplete replica listing');
    stoken = page.stoken;
    cursors.add(stoken);
  }
  const control = items.get(header.controlUid);
  if (control?.record.kind !== 'control' || !control.record.body.capabilities.read) return null;
  return { collection, header, manager, items, controlItem: control.item, control: control.record.body };
}

export function projectReplicaEvent(record: ReplicaEvent) {
  const source = decodeUnfoldedCalendar(record.body);
  const parts = splitCalendarItem(source);
  if (!parts || (source.match(/^BEGIN:VEVENT\r?$/gim) ?? []).length !== parts.overrides.length + 1 ||
      topLevelProperty(parts.main.split('\r\n'), 'RECURRENCE-ID')) throw new Error('Ambiguous event components');
  if (!topLevelProperty(parts.main.split('\r\n'), 'UID')?.value) throw new Error('Missing event UID');
  const keys = new Set<string>();
  for (const lines of parts.overrides) {
    const key = JSON.stringify(temporal(topLevelProperty(lines, 'RECURRENCE-ID')!));
    if (keys.has(key)) throw new Error('Duplicate occurrence identity');
    keys.add(key);
  }
  const event = fromVEvent(source);
  if (!event.uid || !Number.isFinite(+event.startDate) || !Number.isFinite(+event.endDate)) throw new Error('Invalid event');
  const scheduled = /^(?:[\w-]+\.)?(?:ORGANIZER|ATTENDEE|METHOD)[;:]/im.test(source);
  const participants = (event.unknownProperties ?? []).filter(line => /^(?:[\w-]+\.)?(?:ORGANIZER|ATTENDEE)[;:]/i.test(line))
    .map(line => {
      const { name, params, value } = parseProperty(line);
      const person = params.CN?.replace(/^"|"$/g, '') || value.replace(/^mailto:/i, '');
      const role = name.endsWith('ORGANIZER') ? 'Organizer' : 'Attendee';
      return [role, person, params.PARTSTAT].filter(Boolean).join(' · ');
    });
  return { event, scheduled, participants, parts };
}

/** Project a queued edit on a copy. Provider bytes are only read by this client. */
export function projectPendingUpdate(record: ReplicaEvent, op: ReplicaOperation) {
  const { event, parts, scheduled } = projectReplicaEvent(record);
  if (scheduled || op.state !== 'queued' || op.action !== 'update' || op.baseProviderVersion !== record.meta.providerVersion ||
      op.epoch !== record.meta.epoch || op.componentKey.uid !== event.uid) return event;
  const key = op.componentKey.recurrenceId;
  const main = parts.main.split('\r\n');
  const target = key ? findOverride(parts.overrides, key) : main;
  if (!target) return event;
  let depth = 0;
  const remaining = new Map(op.changes.map(change => [change.field as string, change]));
  const edited: string[] = [];
  for (const line of target) {
    if (/^BEGIN:/i.test(line)) depth++;
    if (depth === 1 && /^END:VEVENT$/i.test(line)) {
      for (const change of remaining.values()) {
        if (typeof change.after === 'string') edited.push(change.field + ':' + escapeText(change.after));
      }
    }
    const change = depth === 1 ? remaining.get(parseProperty(line).name) : undefined;
    if (change) {
      remaining.delete(change.field);
      if (change.after !== null) {
        const original = parseProperty(line);
        const header = line.slice(0, line.length - original.value.length);
        edited.push(header + (typeof change.after === 'string' ? escapeText(change.after) : change.after.value));
      }
    } else edited.push(line);
    if (/^END:/i.test(line)) depth--;
  }
  return fromVEvent(['BEGIN:VCALENDAR', ...parts.vtimezones.flat(), ...(target === main ? edited : main),
    ...parts.overrides.flatMap(block => block === target ? edited : block), 'END:VCALENDAR'].join('\r\n'));
}

function findOverride(overrides: string[][], key: TemporalValue) {
  return overrides.find(lines => {
    const prop = topLevelProperty(lines, 'RECURRENCE-ID');
    if (!prop) return false;
    const rid = temporal(prop);
    return key.form === rid.form && key.value === rid.value &&
      (key.form !== 'tzid' || (rid.form === 'tzid' && key.tzid === rid.tzid));
  });
}

function temporal(prop: { value: string; params: Record<string, string> }): TemporalValue {
  const value = prop.value;
  if (prop.params.TZID) return { form: 'tzid', tzid: prop.params.TZID.replace(/^"|"$/g, ''), value };
  return { form: value.length === 8 ? 'date' : value.endsWith('Z') ? 'utc' : 'floating', value };
}

export function occurrenceKey(event: CalendarEvent, slot: Date): TemporalValue {
  const lines = toVEvent({ ...event, startDate: slot, startWallClock: eventOccurrenceWallClock(event, slot) }).split('\r\n');
  return temporal(topLevelProperty(lines, 'DTSTART')!);
}

export function replicaPatch(record: ReplicaEvent, patch: Partial<CalendarEvent>, slot?: Date) {
  const { event, scheduled, parts } = projectReplicaEvent(record);
  if (scheduled) throw new Error('Scheduled events are view-only.');
  if (Object.keys(patch).some(k => !['title', 'description', 'location', 'startDate', 'endDate', 'startWallClock'].includes(k))) {
    throw new Error('This change cannot be applied to a connected calendar.');
  }
  const recurrenceId = slot ? occurrenceKey(event, slot) : null;
  const override = recurrenceId && findOverride(parts.overrides, recurrenceId);
  if (recurrenceId && !override) throw new Error('Edit this occurrence in the provider calendar, or choose the whole series.');
  const lines = override || parts.main.split('\r\n');
  const base = override ? fromVEvent(lines.join('\r\n')) : event;
  const changes: ReplicaOperation['changes'][number][] = [];
  for (const [key, field] of [
    ['title', 'SUMMARY'], ['description', 'DESCRIPTION'], ['location', 'LOCATION'],
  ] as const) {
    if (patch[key] === undefined) continue;
    const prop = topLevelProperty(lines, field);
    const before = prop ? unescapeText(prop.value) : null;
    const after = patch[key] || null;
    if (after !== before) changes.push({ field, before, after });
  }
  for (const [key, field] of [['startDate', 'DTSTART'], ['endDate', 'DTEND']] as const) {
    if (!patch[key]) continue;
    const prop = topLevelProperty(lines, field);
    if (!prop || base.duration) throw new Error('This occurrence time cannot be changed safely.');
    const before = temporal(prop);
    const tz = before.form === 'tzid' ? before.tzid : undefined;
    if (tz && !resolveTimeZone(tz)) throw new Error('Edit this unrecognised time zone in the provider calendar.');
    const written = toVEvent({ ...base, ...patch, timezone: tz, allDay: before.form === 'date', floating: before.form === 'floating' || undefined });
    const after = temporal(topLevelProperty(written.split('\r\n'), field)!);
    if (before.form !== after.form || +parseICalDateValue(after.value, tz).date !== +patch[key]!) throw new Error('Ambiguous event time.');
    if (JSON.stringify(before) !== JSON.stringify(after)) changes.push({ field, before, after });
  }
  return { componentKey: { uid: event.uid, recurrenceId }, changes };
}

/** Read the provider fields the user will compare. Never recreate a missing event or override. */
export function reviewReplicaOperation(record: ReplicaEvent, op: ReplicaOperation) {
  const { event, scheduled, parts } = projectReplicaEvent(record);
  if (op.action === 'create' || (op.action === 'delete' && op.componentKey.recurrenceId) || record.meta.visibility !== 'live' || !record.meta.capabilities.read ||
      !record.meta.providerVersion || event.uid !== op.componentKey.uid || scheduled) return null;
  const key = op.componentKey.recurrenceId;
  const lines = key ? findOverride(parts.overrides, key) : parts.main.split('\r\n');
  if (!lines) return null;
  const changes: ReplicaOperation['changes'][number][] = [];
  for (const change of op.changes) {
    const prop = topLevelProperty(lines, change.field);
    if (change.field === 'DTSTART' || change.field === 'DTEND') {
      const current = prop ? temporal(prop) : null;
      const after = change.after;
      // Changing date/time domains needs a fresh edit in the provider calendar.
      if (!current || !after || current.form !== after.form ||
          (current.form === 'tzid' && (after.form !== 'tzid' || current.tzid !== after.tzid))) return null;
      if (current.value !== after.value) changes.push({ field: change.field, before: current, after });
    } else {
      const current = prop ? unescapeText(prop.value) : null;
      if (current !== change.after) changes.push({ ...change, before: current });
    }
  }
  return { ...op, changes, baseProviderVersion: record.meta.providerVersion, predecessorOpUid: null, state: 'queued' as const };
}

export function encodeReplicaFrame(meta: ReplicaRecord['meta'], body: Uint8Array): Uint8Array {
  const header = encode(meta, { ignoreUndefined: true });
  const bytes = new Uint8Array(4 + header.length + body.length);
  new DataView(bytes.buffer).setUint32(0, header.length);
  bytes.set(header, 4);
  bytes.set(body, 4 + header.length);
  return bytes;
}

export function operationFrame(body: ReplicaOperation) {
  const { v, connectionId, epoch } = body;
  return encodeReplicaFrame({ v, connectionId, epoch, externalKind: 'operation' }, new TextEncoder().encode(JSON.stringify(body)));
}

export async function prepareReplicaIntent(snapshot: ReplicaSnapshot, event: CalendarEvent, record: ReplicaEvent | undefined,
  action: 'create' | 'update' | 'delete', patch: Partial<CalendarEvent>, slot?: Date) {
  const { control, manager, header } = snapshot;
  const generation = { v: 1 as const, connectionId: control.connectionId, epoch: control.epoch };
  if (control.state !== 'active' || !control.capabilities[action] || !control.capabilities.read) throw new Error('The calendar does not allow this change.');
  let placeholder: Item | undefined;
  let body: ReplicaOperation;
  if (action === 'create') {
    const vevent = toVEvent(event).replace(/^BEGIN:VEVENT\r\n/, 'BEGIN:VEVENT\r\nDTSTAMP:' + event.created.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z') + '\r\n');
    if (/^(?:[\w-]+\.)?(?:METHOD|ORGANIZER|ATTENDEE)[;:]/im.test(vevent.replace(/\r?\n[ \t]/g, ''))) throw new Error('Scheduled events are view-only.');
    const raw = new TextEncoder().encode(vevent);
    if (raw.length > 65536) throw new Error('Event is too large.');
    placeholder = await manager.create({}, encodeReplicaFrame({ ...generation, externalKind: 'event', visibility: 'pending',
      providerVersion: null, capabilities: { read: false, create: false, update: false, delete: false } }, new Uint8Array()));
    body = { ...generation, action, state: 'queued', baseProviderVersion: null, predecessorOpUid: null, changes: [],
      eventUid: placeholder.uid, componentKey: { uid: event.uid, recurrenceId: null }, createVevent: btoa(Array.from(raw, b => String.fromCharCode(b)).join('')) };
  } else {
    if (!record || record.meta.epoch !== control.epoch || record.meta.visibility !== 'live' || !record.meta.providerVersion ||
        !record.meta.capabilities.read || !record.meta.capabilities[action]) throw new Error('This event does not allow this change.');
    if (action === 'delete' && slot) throw new Error('Delete a single occurrence in the provider calendar.');
    const delta = replicaPatch(record, patch, slot);
    body = { ...generation, ...delta, eventUid: record.uid, baseProviderVersion: record.meta.providerVersion,
      predecessorOpUid: null, state: 'queued', action };
  }
  const frame = operationFrame(body);
  const op = await manager.create({}, frame);
  if (!decodeReplicaRecord(header, op.uid, frame)) throw new Error('This change is outside the connected calendar format.');
  return { op, body, placeholder };
}
