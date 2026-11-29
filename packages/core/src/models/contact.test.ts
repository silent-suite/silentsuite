import { describe, it, expect } from 'vitest';
import {
  toVCard,
  fromVCard,
  serializeContact,
  deserializeContact,
  getContactInitials,
} from './contact.js';
import type { Contact } from './contact.js';

// ── Helpers ──

function makeFullContact(overrides?: Partial<Contact>): Contact {
  return {
    id: 'contact-001',
    uid: 'contact-001',
    displayName: 'Jane Doe',
    name: { prefix: 'Dr.', given: 'Jane', family: 'Doe', suffix: 'PhD' },
    phones: [
      { type: 'cell', value: '+1234567890' },
      { type: 'work', value: '+0987654321' },
    ],
    emails: [
      { type: 'home', value: 'jane@example.com' },
      { type: 'work', value: 'jane.doe@corp.com' },
    ],
    addresses: [
      {
        type: 'home',
        street: '123 Oak Street',
        city: 'Springfield',
        state: 'IL',
        postalCode: '62704',
        country: 'USA',
      },
    ],
    organization: 'Acme Corp',
    title: 'Senior Engineer',
    notes: 'Met at conference',
    birthday: '1990-01-15',
    photoUrl: 'https://example.com/photo.jpg',
    categories: ['Friends', 'VIP'],
    created_at: new Date(2026, 0, 1, 0, 0, 0),
    updated_at: new Date(2026, 2, 14, 12, 0, 0),
    ...overrides,
  };
}

function makeMinimalContact(): Contact {
  return {
    id: 'min-001',
    uid: 'min-001',
    displayName: 'Bob',
    name: { prefix: '', given: 'Bob', family: '', suffix: '' },
    phones: [],
    emails: [],
    addresses: [],
    organization: '',
    title: '',
    notes: '',
    birthday: null,
    photoUrl: null,
    created_at: new Date(2026, 2, 15, 0, 0, 0),
    updated_at: new Date(2026, 2, 15, 0, 0, 0),
  };
}

// ── categories roundtrip (#291) ──

describe('categories roundtrip (#291)', () => {
  it('roundtrips multiple comma-separated categories', () => {
    const original = makeFullContact({ categories: ['Friends', 'Work', 'Family'] });
    const vcardStr = toVCard(original);

    expect(vcardStr).toContain('CATEGORIES:Friends,Work,Family');

    const restored = fromVCard(vcardStr);
    expect(restored.categories).toEqual(['Friends', 'Work', 'Family']);
  });

  it('roundtrips a category containing an escaped comma', () => {
    const original = makeFullContact({ categories: ['Team, Alpha', 'VIP'] });
    const vcardStr = toVCard(original);

    expect(vcardStr).toContain('CATEGORIES:Team\\, Alpha,VIP');

    const restored = fromVCard(vcardStr);
    expect(restored.categories).toEqual(['Team, Alpha', 'VIP']);
  });

  it('defaults categories to [] when deserializing a legacy vCard lacking CATEGORIES', () => {
    const legacy = [
      'BEGIN:VCARD',
      'VERSION:3.0',
      'UID:legacy-contact-nocat',
      'FN:Legacy Contact',
      'ORG:Old Corp',
      'END:VCARD',
    ].join('\r\n');

    const restored = deserializeContact(legacy);
    expect(restored.categories).toEqual([]);
  });

  it('omits the CATEGORIES line when categories is empty', () => {
    const contact = makeFullContact({ categories: [] });
    const vcardStr = toVCard(contact);

    expect(vcardStr).not.toContain('CATEGORIES');
    expect(fromVCard(vcardStr).categories).toEqual([]);
  });

  it('omits the CATEGORIES line when categories is undefined', () => {
    const contact = makeFullContact();
    delete contact.categories;
    const vcardStr = toVCard(contact);

    expect(vcardStr).not.toContain('CATEGORIES');
    expect(fromVCard(vcardStr).categories).toEqual([]);
  });
});

// ── favorite roundtrip (X-SILENTSUITE-FAVORITE) ──

describe('favorite roundtrip', () => {
  it('emits exactly one X-SILENTSUITE-FAVORITE:1 line when favorite is true', () => {
    const original = makeFullContact({ favorite: true });
    const vcardStr = toVCard(original);

    const matches = vcardStr.split('\r\n').filter((l) => l.startsWith('X-SILENTSUITE-FAVORITE'));
    expect(matches).toEqual(['X-SILENTSUITE-FAVORITE:1']);

    expect(fromVCard(vcardStr).favorite).toBe(true);
  });

  it('omits the favorite property when favorite is false', () => {
    const vcardStr = toVCard(makeFullContact({ favorite: false }));
    expect(vcardStr).not.toContain('X-SILENTSUITE-FAVORITE');
    expect(fromVCard(vcardStr).favorite).toBe(false);
  });

  it('omits the favorite property when favorite is undefined', () => {
    const contact = makeFullContact();
    delete contact.favorite;
    const vcardStr = toVCard(contact);
    expect(vcardStr).not.toContain('X-SILENTSUITE-FAVORITE');
    expect(fromVCard(vcardStr).favorite).toBe(false);
  });

  it('defaults favorite to false when deserializing a legacy vCard', () => {
    const legacy = [
      'BEGIN:VCARD',
      'VERSION:3.0',
      'UID:legacy-nofav',
      'FN:Legacy Contact',
      'END:VCARD',
    ].join('\r\n');
    expect(deserializeContact(legacy).favorite).toBe(false);
  });

  it('removes stale favorite state on a true→false serialize', () => {
    const original = makeFullContact({ favorite: true });
    const asFavorite = toVCard(original);
    expect(asFavorite).toContain('X-SILENTSUITE-FAVORITE:1');

    const restored = fromVCard(asFavorite);
    restored.favorite = false;
    const unfavorited = toVCard(restored);
    expect(unfavorited).not.toContain('X-SILENTSUITE-FAVORITE');
  });
});

// ── toVCard / fromVCard roundtrip ──

describe('toVCard / fromVCard roundtrip', () => {
  it('roundtrips a fully populated contact', () => {
    const original = makeFullContact();
    const vcardStr = toVCard(original);
    const restored = fromVCard(vcardStr);

    expect(restored.uid).toBe(original.uid);
    expect(restored.displayName).toBe(original.displayName);
    expect(restored.name.given).toBe('Jane');
    expect(restored.name.family).toBe('Doe');
    expect(restored.name.prefix).toBe('Dr.');
    expect(restored.name.suffix).toBe('PhD');
    expect(restored.organization).toBe('Acme Corp');
    expect(restored.title).toBe('Senior Engineer');
    expect(restored.notes).toBe('Met at conference');
    expect(restored.birthday).toBe('1990-01-15');
  });

  it('roundtrips a minimal contact (just name)', () => {
    const original = makeMinimalContact();
    const vcardStr = toVCard(original);
    const restored = fromVCard(vcardStr);

    expect(restored.uid).toBe(original.uid);
    expect(restored.displayName).toBe('Bob');
    expect(restored.phones).toEqual([]);
    expect(restored.emails).toEqual([]);
    expect(restored.addresses).toEqual([]);
    expect(restored.organization).toBe('');
  });

  it('preserves id and uid (both set from vCard UID)', () => {
    const original = makeFullContact({ id: 'my-id', uid: 'my-id' });
    const vcardStr = toVCard(original);
    const restored = fromVCard(vcardStr);

    expect(restored.id).toBe('my-id');
    expect(restored.uid).toBe('my-id');
  });
});

// ── Multiple phones/emails ──

describe('multiple phones and emails', () => {
  it('preserves multiple phone numbers with types', () => {
    const original = makeFullContact({
      phones: [
        { type: 'cell', value: '+111' },
        { type: 'home', value: '+222' },
        { type: 'work', value: '+333' },
      ],
    });
    const vcardStr = toVCard(original);
    const restored = fromVCard(vcardStr);

    expect(restored.phones).toHaveLength(3);
    expect(restored.phones[0]!.type).toBe('cell');
    expect(restored.phones[1]!.type).toBe('home');
    expect(restored.phones[2]!.type).toBe('work');
  });

  it('preserves multiple email addresses', () => {
    const original = makeFullContact({
      emails: [
        { type: 'home', value: 'home@test.com' },
        { type: 'work', value: 'work@test.com' },
      ],
    });
    const vcardStr = toVCard(original);
    const restored = fromVCard(vcardStr);

    expect(restored.emails).toHaveLength(2);
    expect(restored.emails[0]!.value).toBe('home@test.com');
    expect(restored.emails[1]!.value).toBe('work@test.com');
  });
});

// ── serializeContact / deserializeContact ──

describe('serializeContact / deserializeContact', () => {
  it('serialize produces a vCard string', () => {
    const contact = makeFullContact();
    const serialized = serializeContact(contact);

    expect(typeof serialized).toBe('string');
    expect(serialized).toContain('BEGIN:VCARD');
    expect(serialized).toContain('END:VCARD');
  });

  it('deserialize restores a Contact from vCard string', () => {
    const contact = makeFullContact();
    const serialized = serializeContact(contact);
    const restored = deserializeContact(serialized);

    expect(restored.uid).toBe(contact.uid);
    expect(restored.displayName).toBe(contact.displayName);
    expect(restored.organization).toBe(contact.organization);
  });

  it('roundtrips through serialize/deserialize', () => {
    const original = makeFullContact({
      displayName: 'O\'Connor, Mary',
      notes: 'Multi\nline\nnotes',
    });

    const serialized = serializeContact(original);
    const restored = deserializeContact(serialized);

    expect(restored.uid).toBe(original.uid);
    expect(restored.displayName).toBe(original.displayName);
    expect(restored.notes).toBe(original.notes);
    expect(restored.phones).toHaveLength(original.phones.length);
    expect(restored.emails).toHaveLength(original.emails.length);
  });
});

// ── getContactInitials ──

describe('photo value type', () => {
  it('keeps a declared URI photo that looks like base64 across fromVCard/toVCard', () => {
    const contact = fromVCard('BEGIN:VCARD\r\nVERSION:3.0\r\nUID:u1\r\nFN:Ada\r\nPHOTO;VALUE=URI:icons/me\r\nEND:VCARD');
    expect(contact.photoUrl).toBe('icons/me');
    const written = toVCard(contact);
    expect(written).toContain('PHOTO;VALUE=URI:icons/me');
    expect(fromVCard(written).photoUrl).toBe('icons/me');
  });
});

describe('getContactInitials', () => {
  it('returns two initials from given and family name', () => {
    const contact = makeFullContact();
    expect(getContactInitials(contact)).toBe('JD');
  });

  it('returns single initial for given-name-only contact', () => {
    const contact = makeMinimalContact();
    expect(getContactInitials(contact)).toBe('B');
  });

  it('returns initials from displayName when name fields are empty', () => {
    const contact = makeMinimalContact();
    contact.name = { prefix: '', given: '', family: '', suffix: '' };
    contact.displayName = 'John Smith';
    expect(getContactInitials(contact)).toBe('JS');
  });

  it('returns single initial from single-word displayName', () => {
    const contact = makeMinimalContact();
    contact.name = { prefix: '', given: '', family: '', suffix: '' };
    contact.displayName = 'Madonna';
    expect(getContactInitials(contact)).toBe('M');
  });

  it('returns ? for empty contact', () => {
    const contact = makeMinimalContact();
    contact.name = { prefix: '', given: '', family: '', suffix: '' };
    contact.displayName = '';
    expect(getContactInitials(contact)).toBe('?');
  });
});

// ── Edge cases ──

describe('edge cases', () => {
  it('handles contact with no phones or emails', () => {
    const contact = makeFullContact({ phones: [], emails: [] });
    const vcardStr = toVCard(contact);
    const restored = fromVCard(vcardStr);

    expect(restored.phones).toEqual([]);
    expect(restored.emails).toEqual([]);
  });

  it('handles special characters in names and notes', () => {
    const contact = makeFullContact({
      displayName: 'O\'Brien; Jr.',
      notes: 'Has commas, semicolons; and\nnewlines',
    });
    const vcardStr = toVCard(contact);
    const restored = fromVCard(vcardStr);

    expect(restored.displayName).toBe('O\'Brien; Jr.');
    expect(restored.notes).toBe('Has commas, semicolons; and\nnewlines');
  });

  it('sets id equal to uid from vCard', () => {
    const raw = [
      'BEGIN:VCARD',
      'VERSION:3.0',
      'UID:unique-id-123',
      'FN:Test User',
      'END:VCARD',
    ].join('\r\n');

    const contact = fromVCard(raw);
    expect(contact.id).toBe('unique-id-123');
    expect(contact.uid).toBe('unique-id-123');
  });

  it('defaults fields when missing from vCard', () => {
    const raw = [
      'BEGIN:VCARD',
      'VERSION:3.0',
      'UID:sparse',
      'FN:Sparse Contact',
      'END:VCARD',
    ].join('\r\n');

    const contact = fromVCard(raw);
    expect(contact.organization).toBe('');
    expect(contact.title).toBe('');
    expect(contact.notes).toBe('');
    expect(contact.birthday).toBeNull();
    expect(contact.photoUrl).toBeNull();
  });
});

// ── Unsupported property preservation (#865) ──

describe('unsupported property preservation (#865)', () => {
  // Exact sample from issue #865.
  const issueSample = [
    'BEGIN:VCARD',
    'VERSION:4.0',
    'UID:20261023T213116Z1949487429',
    'FN:John Doe',
    'N:Doe;John;;;',
    'TEL;TYPE=cell:+1 234 567890',
    'X-TESTA:testA',
    'X-TestB:testB',
    'X-testC:testC',
    'X-testd:testD',
    'END:VCARD',
  ].join('\r\n');
  const customLines = ['X-TESTA:testA', 'X-TestB:testB', 'X-testC:testC', 'X-testd:testD'];
  const customLinesOf = (card: string) => card.split('\r\n').filter((l) => /^X-test/i.test(l));

  it('keeps the four custom properties through deserialize/serialize', () => {
    expect(customLinesOf(serializeContact(deserializeContact(issueSample)))).toEqual(customLines);
  });

  it('keeps them after name and phone edits, a favorite toggle and reload', () => {
    const stored = deserializeContact(issueSample);
    const edited = {
      ...stored,
      displayName: 'John Q. Doe',
      phones: [{ type: 'cell', value: '+1 234 000000' }],
      favorite: true,
    };
    const reloaded = deserializeContact(serializeContact(edited));
    expect(reloaded.displayName).toBe('John Q. Doe');
    expect(reloaded.phones).toEqual([{ type: 'cell', value: '+1 234 000000' }]);
    expect(reloaded.favorite).toBe(true);
    expect(customLinesOf(serializeContact(reloaded))).toEqual(customLines);
  });
});

it('keeps an oversized PHOTO on the card after a contact rename', () => {
  const photo = 'item1.PHOTO;ENCODING=b;TYPE=PNG:' + 'AAAA'.repeat(250_001);
  const raw = ['BEGIN:VCARD', 'VERSION:3.0', 'UID:large', 'FN:Ada', photo, 'END:VCARD'].join('\r\n');
  const contact = deserializeContact(raw);
  expect(contact.photoUrl).toBeNull();
  const serialized = serializeContact({ ...contact, displayName: 'Ada Lovelace' });
  const unfolded = serialized.replace(/\r\n[ \t]/g, '');
  expect(unfolded.includes(photo)).toBe(true);
  const reread = deserializeContact(serialized);
  expect(reread.displayName).toBe('Ada Lovelace');
  expect(reread.photoUrl).toBeNull();
  expect(reread.photoSourceLine === photo).toBe(true);
});
