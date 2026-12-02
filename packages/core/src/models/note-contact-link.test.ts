import { describe, expect, it } from 'vitest';

import { deserializeNoteContactRecord, noteContactPairKey, serializeNoteContactRecord } from './note-contact-link.js';
import type { NoteContactRecord } from './note-contact-link.js';

const uid = (seed: string) => seed.padEnd(43, '_');
const record: NoteContactRecord = {
  v: 1,
  rootUid: uid('root'),
  itemUid: uid('edge'),
  note: { collectionUid: uid('notebook'), itemUid: uid('note') },
  contact: { collectionUid: uid('address-book'), itemUid: uid('contact') },
  counter: 1,
  active: false,
};

describe('Notes–Contacts link records', () => {
  it('round-trips an encrypted-item payload including its scopes and inactive state', () => {
    expect(deserializeNoteContactRecord(serializeNoteContactRecord(record))).toEqual(record);
  });

  it('distinguishes the same item UID in two collections and distinguishes endpoint direction', () => {
    const sameNoteUid = { ...record, note: { ...record.note, collectionUid: uid('second-notebook') } };
    const reversed = { note: record.contact, contact: record.note };
    expect(new Set([record, sameNoteUid, reversed].map(noteContactPairKey)).size).toBe(3);
  });

  it.each([
    { ...record, v: 2 },
    { ...record, active: 'false' },
    { ...record, counter: Number.MAX_SAFE_INTEGER + 1 },
    { ...record, counter: -1 },
    { ...record, rootUid: 'short' },
    { ...record, note: { ...record.note, itemUid: 'x'.repeat(44) } },
    { ...record, contact: { ...record.contact, itemUid: `${uid('contact')}\n` } },
    { ...record, note: { ...record.note, title: 'fixture-only' } },
  ])('refuses malformed or unsupported record %#', (invalid) => {
    expect(() => deserializeNoteContactRecord(JSON.stringify(invalid))).toThrow('Invalid private link record');
    expect(() => serializeNoteContactRecord(invalid as NoteContactRecord)).toThrow('Invalid private link record');
  });

  it('refuses oversized or corrupt JSON before using it as a pair', () => {
    expect(() => deserializeNoteContactRecord(`{${' '.repeat(512)}}`)).toThrow('Invalid private link record');
    expect(() => deserializeNoteContactRecord('{')).toThrow('Invalid private link record');
  });
});
