import { randomUUID } from 'node:crypto';

import * as Etebase from 'etebase';
import ICAL from 'ical.js';
import { getBasicAuthHeaders } from 'tsdav';
import { COLLECTION_TYPE_CALENDAR, serializeCalendarEvent, setCollectionKeyPinStore } from '@silentsuite/core';
import buildCalendarService from 'fixture:adapter';
import { symmetricEncrypt } from 'fixture:crypto';
import { approvingControl } from 'fixture:approving-control';
import { createOwnerControl } from 'fixture:control';
import { parseBookingInterval, projectBusy } from 'fixture:projection';
import { reconcileCopies, refreshSnapshot } from 'fixture:publisher';

const day = 86_400_000;
const hour = 3_600_000;
const privateMarker = 'synthetic-private-canary';
const credentialId = 1;

class FixtureError extends Error {}

function check(condition, message) {
  if (!condition) throw new FixtureError(message);
}

async function caseRun(name, action) {
  try {
    const result = await action();
    console.log(`PASS ${name}`);
    return result;
  } catch (error) {
    // Drop error bodies, adapter logs and SDK response fields from CI output.
    console.error(`FAIL ${name}`, error instanceof FixtureError ? error.message : error.name,
      error.stack?.split('\n').filter((line) => /^\s+at /.test(line)).slice(0, 3).join('\n'));
    throw new Error(`Fixture case failed: ${name}`);
  }
}

function eventComponent(ics) {
  const events = new ICAL.Component(ICAL.parse(ics)).getAllSubcomponents('vevent');
  check(events.length === 1, 'Expected one VEVENT');
  return events[0];
}

function privateEvent(time, label, startHour = 9) {
  const uid = `${privateMarker}-${label}@fixture.invalid`;
  return serializeCalendarEvent({
    id: uid,
    uid,
    title: `${privateMarker}-title-${label}`,
    description: `${privateMarker}-notes`,
    location: `${privateMarker}-location`,
    startDate: new Date(time(startHour)),
    endDate: new Date(time(startHour + 1)),
    allDay: false,
    recurrenceRule: null,
    exceptions: [],
    alarms: [],
    unknownProperties: [
      `ORGANIZER:mailto:${privateMarker}@fixture.invalid`,
      `X-TEST-CANARY:${privateMarker}`,
    ],
    created: new Date(time(0)),
    updated: new Date(time(0)),
  });
}

async function createCalendar(account, name, ics) {
  const manager = account.getCollectionManager();
  const collection = await manager.create(COLLECTION_TYPE_CALENDAR, { name }, '');
  await manager.upload(collection);
  const items = manager.getItemManager(collection);
  const item = await items.create({ name: `${name}.ics` }, ics);
  await items.transaction([item]);
  return { uid: collection.uid, itemUid: item.uid };
}

async function readCalendar(account, uid) {
  const manager = account.getCollectionManager();
  const collection = await manager.fetch(uid);
  const items = manager.getItemManager(collection);
  const response = await items.list();
  check(response.done === true, 'Synthetic calendar should fit on one page');
  return {
    items,
    rows: await Promise.all(response.data.filter((item) => item.uid !== uid && !item.isDeleted)
      .map(async (item) => ({ uid: item.uid, ics: await item.getContent(Etebase.OutputFormat.String) }))),
  };
}

function outcome(promise) {
  const operation = { settled: false };
  operation.result = promise.then(
    (value) => ({ ok: true, value }),
    () => ({ ok: false }),
  ).finally(() => { operation.settled = true; });
  return operation;
}

function covers(interval, start, end) {
  return Date.parse(interval.start) <= Date.parse(start) && Date.parse(interval.end) >= Date.parse(end);
}

/** Adapter Busy intervals as sorted [start, end] millisecond pairs. */
function spans(intervals) {
  return intervals.map(({ start, end }) => [Date.parse(start), Date.parse(end)])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

export async function run(origin, key) {
  const midnight = Math.floor(Date.now() / day) * day + 2 * day;
  const time = (hours) => new Date(midnight + hours * hour).toISOString();
  const accountName = `dav-interop-${randomUUID()}@fixture.invalid`;
  const password = randomUUID();
  // Source holds an event at 09:00, Other at 15:00. Bookings only ever go to Source.
  const sourceEvent = privateEvent(time, 'source');
  const otherEvent = privateEvent(time, 'other', 15);
  const at = (...pairs) => pairs.map(([start, end]) => [Date.parse(time(start)), Date.parse(time(end))]);
  const sameSpans = (intervals, expected) => JSON.stringify(spans(intervals)) === JSON.stringify(expected);
  await Etebase.ready;
  // Listing the owner's share approvals checks collection key pins, as the web app does; keep them in memory.
  const pins = new Map();
  setCollectionKeyPinStore({
    async update(account, admit) {
      const known = pins.get(account) ?? new Map();
      for (const [uid, pin] of admit(known)) known.set(uid, pin);
      pins.set(account, known);
    },
  });

  const { owner, selected, other, reader } = await caseRun('native signup and two independent SDK sessions', async () => {
    const owner = await Etebase.Account.signup({ username: accountName, email: accountName }, password, origin);
    const selected = await createCalendar(owner, 'Source', sourceEvent);
    const other = await createCalendar(owner, 'Other calendar', otherEvent);
    const reader = await Etebase.Account.login(accountName, password, origin);
    check(owner.authToken && reader.authToken, 'Both SDK sessions need an auth token');
    check(reader.authToken !== owner.authToken, 'Read-back uses its own authenticated SDK session');
    return { owner, selected, other, reader };
  });

  // The isolated account has one publisher, no reactive account switch and no
  // local UI edits in flight. The production functions still do their state/CAS checks.
  // `attach` stands for an owner app starting with a signed-in session.
  const assertCurrent = () => {};
  let control;
  let context;
  let unapproved;
  const attach = (account) => {
    // Like the web app, shares are created and revoked through the control that writes the owner's approvals.
    const scope = { account, signal: AbortSignal.timeout(90_000), assertCurrent };
    control = approvingControl(scope);
    unapproved = createOwnerControl(scope);
    context = {
      account, control, assertCurrent,
      assertSourcesIdle: async () => {},
      projection: { projectBusy, parseBookingInterval },
    };
  };
  attach(owner);
  const makeGrant = (label) => control.create({
    sourceUid: selected.uid, mode: 'scheduler', label, zone: 'UTC',
  });
  const publish = async ({ grant }) => {
    await refreshSnapshot(context, await control.state(grant.id));
    check((await control.state(grant.id)).grant.phase === 'fresh', 'Expected a fresh source publication');
  };
  const copyAll = async ({ grant }) => {
    check(await reconcileCopies(context, grant.id) === 0, 'Copy reconcile left bookings uncopied');
  };
  const connect = ({ username, password, davUrl }) => {
    const url = new URL(davUrl);
    check(url.origin === origin, 'Expected the disposable HTTPS origin');
    return buildCalendarService({
      type: 'caldav_calendar',
      key: symmetricEncrypt(JSON.stringify({ username, password, url: davUrl }), key),
      user: { email: accountName },
    });
  };
  const findCalendars = async (service) => {
    const calendars = await service.listCalendars();
    check(calendars.length === 2, 'Expected exactly two VEVENT collections');
    const busy = calendars.find(({ name }) => name === 'Busy');
    const bookings = calendars.find(({ name }) => name === 'Bookings');
    check(busy && bookings, 'Cal.diy must discover Busy and Bookings');
    for (const { externalId } of calendars) {
      check(new URL(externalId).origin === origin, 'Discovered calendar origin changed');
    }
    return { busy, bookings };
  };
  const maskedBusy = async (service, share, calendar) => {
    const objects = await service.fetchObjectsWithOptionalExpand({
      selectedCalendars: [calendar], startISOString: time(0), dateTo: time(24),
      headers: getBasicAuthHeaders({ username: share.username, password: share.password }),
    });
    check(objects.length > 0, 'Expected DAV Busy objects');
    for (const { data } of objects) {
      check(typeof data === 'string' && !data.includes(privateMarker) && !data.includes(selected.itemUid) &&
        !data.includes(other.itemUid), 'Expected masked Busy content');
    }
    return objects;
  };

  await caseRun('full share serves the native web event and preserves its source', async () => {
    const full = await control.create({
      sourceUid: selected.uid, mode: 'full', label: 'Synthetic full recipient', zone: 'UTC',
    });
    try {
      await publish(full);
      const calendars = await connect(full).listCalendars();
      check(calendars.length === 1 && calendars[0].name === 'Shared calendar',
        'Full recipient must discover exactly one calendar');
      const state = await control.state(full.grant.id);
      check(state.full.length === 1 && state.full[0].nativeUid === selected.itemUid,
        'Full snapshot must contain exactly the selected native event');
      const eventUrl = new URL(state.full[0].href, calendars[0].externalId);
      check(eventUrl.origin === origin, 'Full resource origin changed');
      const reply = await fetch(eventUrl, {
        redirect: 'error',
        headers: getBasicAuthHeaders({ username: full.username, password: full.password }),
      });
      check(reply.status === 200, 'Full DAV resource did not load');
      const served = eventComponent(await reply.text());
      const native = (await readCalendar(reader, selected.uid)).rows;
      check(native.length === 1 && native[0].ics === sourceEvent, 'Full publication changed the native bytes');
      const source = eventComponent(sourceEvent);
      for (const property of ['uid', 'summary', 'description', 'location', 'organizer', 'x-test-canary']) {
        const expected = source.getFirstPropertyValue(property);
        check(expected && served.getFirstPropertyValue(property) === expected, 'Full DAV event lost a native field');
      }
    } finally {
      await control.revoke(full.grant.id);
    }
  });

  await caseRun('a share without the owner approval is not published', async () => {
    const share = await unapproved.create({
      sourceUid: selected.uid, mode: 'full', label: 'Synthetic unapproved recipient', zone: 'UTC',
    });
    try {
      await refreshSnapshot(context, await control.state(share.grant.id));
      const state = await control.state(share.grant.id);
      check(state.grant.phase !== 'fresh' && state.full.length === 0, 'A share without an approval was published');
    } finally {
      await unapproved.revoke(share.grant.id);
    }
  });

  const { grant, second, adapter, otherAdapter, busy, bookings, otherBusy, otherBookings } = await caseRun('scoped Cal.diy discovery over HTTPS', async () => {
    check(await control.capability(), 'Expected enabled owner capability over HTTPS');
    const grant = await makeGrant('Primary synthetic scheduler');
    const second = await makeGrant('Second synthetic scheduler');
    await publish(grant);
    await publish(second);
    const adapter = connect(grant);
    const otherAdapter = connect(second);
    const { busy, bookings } = await findCalendars(adapter);
    const { busy: otherBusy, bookings: otherBookings } = await findCalendars(otherAdapter);
    check(bookings.externalId !== otherBookings.externalId, 'Scheduler calendar paths must be scoped');
    return { grant, second, adapter, otherAdapter, busy, bookings, otherBusy, otherBookings };
  });

  const dayQuery = { dateFrom: time(0), dateTo: time(24), selectedCalendars: [busy] };
  const secondQuery = { ...dayQuery, selectedCalendars: [otherBusy] };
  await caseRun('adapter Busy interval and masked object content', async () => {
    const intervals = await adapter.getAvailability(dayQuery);
    check(intervals.length === 1 && intervals[0].start === time(9) && intervals[0].end === time(10),
      'Expected exactly the seeded Busy interval');
    check((await maskedBusy(adapter, grant, busy)).length === 1, 'Expected one DAV Busy object');
  });

  const event = (uid, start, destination) => ({
    uid,
    type: 'caldav_calendar',
    startTime: time(start),
    endTime: time(start + 0.5),
    title: 'Synthetic DAV booking',
    calendarDescription: 'Synthetic booking detail',
    organizer: { email: 'organizer@fixture.invalid', name: 'Synthetic Owner', timeZone: 'UTC' },
    attendees: [{ email: 'attendee@fixture.invalid', name: 'Synthetic Attendee' }],
    ...(destination ? { destinationCalendar: [{ externalId: destination.externalId, credentialId }] } : {}),
  });
  const bookingUid = () => `booking-${randomUUID()}`;
  const uid = bookingUid();
  const grantId = grant.grant.id;

  async function pendingCopy(share, kind) {
    const state = await control.state(share.grant.id);
    check(state.grant.phase === 'fresh', 'A server-held booking made the share stale');
    check(state.grant.pendingCopies === 1 && state.work.length === 1 && state.work[0].kind === kind,
      'Expected exactly one pending copy');
    const work = state.work[0];
    check(kind === 'delete' ? work.content === null : typeof work.content === 'string',
      'Unexpected pending booking content');
    return work;
  }

  async function copied(...shares) {
    for (const share of shares) {
      const { grant: current, work } = await control.state(share.grant.id);
      // Copy commits carry every covering share's publication forward.
      check(current.phase === 'fresh' && current.pendingCopies === 0 && work.length === 0,
        'Copy left a share stale or with pending copies');
    }
  }

  async function readBack(expected = []) {
    const native = await readCalendar(reader, selected.uid);
    const original = native.rows.find((row) => row.uid === selected.itemUid);
    check(original?.ics === sourceEvent, 'Original source event changed');
    const otherRows = (await readCalendar(reader, other.uid)).rows;
    check(otherRows.length === 1 && otherRows[0].uid === other.itemUid &&
      otherRows[0].ics === otherEvent, 'Other calendar changed');
    const bookings = native.rows.filter((row) => row.uid !== selected.itemUid);
    check(bookings.length === expected.length, 'Unexpected number of live source bookings');
    for (const { uid, ics } of expected) {
      const matches = bookings.filter((row) => eventComponent(row.ics).getFirstPropertyValue('uid') === uid);
      check(matches.length === 1 && matches[0].ics === ics, 'Independent SDK must read the exact submitted booking once');
    }
    return { ...native, bookings };
  }

  function assertBooking(ics, expectedUid, start) {
    const component = eventComponent(ics);
    check(component.getFirstPropertyValue('uid') === expectedUid &&
      component.getFirstPropertyValue('summary') === 'Synthetic DAV booking',
    'Unexpected booking identity or summary');
    const interval = parseBookingInterval(ics, 'UTC');
    check(interval && Date.parse(interval.start) === Date.parse(time(start)) &&
      Date.parse(interval.end) === Date.parse(time(start + 0.5)), 'Unexpected booking time');
  }

  const created = await caseRun('booking is accepted at once, busy on every covering share, then copied', async () => {
    const result = await outcome(adapter.createEvent(event(uid, 11, bookings), credentialId)).result;
    check(result.ok && result.value.uid === uid, 'Cal.diy create failed');
    await readBack();
    const { content: ics } = await pendingCopy(grant, 'create');
    assertBooking(ics, uid, 11);
    check((await adapter.getAvailability(dayQuery)).some((interval) => covers(interval, time(11), time(11.5))),
      'Server-held booking absent from Busy');
    check((await otherAdapter.getAvailability(secondQuery)).some((interval) => covers(interval, time(11), time(11.5))),
      'The second scheduler should see the server-held booking in Busy');
    await copyAll(grant);
    const native = await readBack([{ uid, ics }]);
    await copied(grant, second);
    check((await adapter.getAvailability(dayQuery)).some((interval) => covers(interval, time(11), time(11.5))),
      'Copied booking absent from Busy');
    return { ics, nativeUid: native.bookings[0].uid };
  });

  const updated = await caseRun('conditional reschedule moves Busy at once and updates the same native item', async () => {
    check((await outcome(adapter.updateEvent(uid, event(uid, 12, bookings))).result).ok, 'Cal.diy reschedule failed');
    await readBack([{ uid, ics: created.ics }]);
    const work = await pendingCopy(grant, 'replace');
    check(work.nativeUid === created.nativeUid, 'Replace targeted another native item');
    assertBooking(work.content, uid, 12);
    const moved = await adapter.getAvailability(dayQuery);
    check(moved.some((interval) => covers(interval, time(12), time(12.5))) &&
      !moved.some((interval) => covers(interval, time(11), time(11.5))), 'Busy did not move with reschedule');
    await copyAll(grant);
    const native = await readBack([{ uid, ics: work.content }]);
    check(native.bookings[0].uid === created.nativeUid, 'Reschedule duplicated the native item');
    await copied(grant, second);
    await publish(grant);
    const intervals = await adapter.getAvailability(dayQuery);
    check(intervals.some((interval) => covers(interval, time(12), time(12.5))) &&
      !intervals.some((interval) => covers(interval, time(11), time(11.5))), 'Republication did not keep the move');
    const otherIntervals = await otherAdapter.getAvailability({ ...dayQuery, selectedCalendars: [otherBookings] });
    check(otherIntervals.length === 0, 'Another scheduler saw the first scheduler’s booking');
    check((await otherAdapter.getAvailability(secondQuery)).some((interval) => covers(interval, time(12), time(12.5))),
      'The second scheduler should see the occupied time in Busy');
    const foreignObject = new URL(`${uid}.ics`, bookings.externalId);
    const denied = await fetch(foreignObject, {
      method: 'HEAD',
      redirect: 'error',
      headers: getBasicAuthHeaders({ username: second.username, password: second.password }),
    });
    check(denied.status === 404, 'Another scheduler could read the first scheduler’s object');
    return work.content;
  });

  await caseRun('conditional cancellation removes the native booking', async () => {
    check((await outcome(adapter.deleteEvent(uid)).result).ok, 'Cal.diy cancel failed');
    await readBack([{ uid, ics: updated }]);
    const work = await pendingCopy(grant, 'delete');
    check(work.nativeUid === created.nativeUid, 'Cancellation targeted another item');
    await copyAll(grant);
    await readBack();
    const native = await readCalendar(reader, selected.uid);
    const tombstone = await native.items.fetch(created.nativeUid);
    check(tombstone.isDeleted, 'Independent SDK did not see the booking tombstone');
    await copied(grant, second);
    await publish(grant);
    const intervals = await adapter.getAvailability(dayQuery);
    check(intervals.length === 1 && covers(intervals[0], time(9), time(10)), 'Cancelled booking still blocks time');
  });

  await caseRun('Busy destination refuses writes and foreign destination yields an empty adapter success', async () => {
    const wrong = await outcome(adapter.createEvent(event(bookingUid(), 13, busy), credentialId)).result;
    check(!wrong.ok, 'Busy accepted a booking write');
    const absent = bookingUid();
    const foreign = await outcome(adapter.createEvent(event(absent, 13, otherBookings), credentialId)).result;
    check(foreign.ok && foreign.value.uid === absent, 'Expected adapter success for the absent destination');
    for (const share of [grant, second]) {
      check((await control.state(share.grant.id)).work.length === 0, 'Wrong destination staged a write');
    }
    await readBack();
  });

  await caseRun('missing destination: Busy refuses, Bookings holds it and the recipient withdraws it', async () => {
    const withdrawn = bookingUid();
    const result = await outcome(adapter.createEvent(event(withdrawn, 14), credentialId)).result;
    check(!result.ok, 'Cal.diy reported success although Busy refused the write');
    const work = await pendingCopy(grant, 'create');
    assertBooking(work.content, withdrawn, 14);
    check((await outcome(adapter.deleteEvent(withdrawn)).result).ok, 'Cal.diy could not withdraw the booking');
    const { grant: current, work: left } = await control.state(grantId);
    check(current.pendingCopies === 0 && left.length === 0, 'A withdrawn booking that was never copied left work');
    await readBack();
  });

  const multi = await caseRun('two-calendar scheduler share published once', async () => {
    const share = await control.create({
      sourceUid: selected.uid, busySourceUids: [other.uid], mode: 'scheduler',
      label: 'Two-calendar synthetic scheduler', zone: 'UTC',
    });
    check(share.grant.sources.map(({ uid }) => uid).join('\n') === [selected.uid, other.uid].join('\n'),
      'The share must cover Source then Other');
    await publish(share);
    // The single-calendar shares stayed fresh through every copy without a republish.
    await copied(grant, second);
    const service = connect(share);
    const calendars = await findCalendars(service);
    check(![bookings, otherBookings].some(({ externalId }) => externalId === calendars.bookings.externalId),
      'Scheduler calendar paths must be scoped');
    return { share, service, ...calendars };
  });

  await caseRun('owner app stops: its session is signed out', async () => {
    // SDK 0.43.1 does not await its logout request, so sign the session out directly.
    const token = owner.authToken;
    const signedOut = await fetch(`${origin}/api/v1/authentication/logout/`, {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: `Token ${token}` },
    });
    check(signedOut.status === 204, 'Owner session sign-out failed');
    const reply = await fetch(`${origin}/api/v1/outbound-caldav/grants`, {
      redirect: 'error',
      headers: { Authorization: `Token ${token}`, Accept: 'application/json' },
    });
    check(reply.status === 401, 'The stopped owner session can still reach the owner API');
  });

  const kept = bookingUid();
  await caseRun('with no owner app online the adapter books against both calendars', async () => {
    const multiQuery = { ...dayQuery, selectedCalendars: [multi.busy] };
    const seeded = at([9, 10], [15, 16]);
    check(sameSpans(await multi.service.getAvailability(multiQuery), seeded),
      'Expected Busy to be the union of both calendars');
    await maskedBusy(multi.service, multi.share, multi.busy);

    const booked = await outcome(multi.service.createEvent(event(kept, 11, multi.bookings), credentialId)).result;
    check(booked.ok && booked.value.uid === kept, 'Booking with no owner app online failed');
    const withKept = at([9, 10], [11, 11.5], [15, 16]);
    check(sameSpans(await multi.service.getAvailability(multiQuery), withKept), 'Booking absent from Busy');

    const moved = bookingUid();
    check((await outcome(multi.service.createEvent(event(moved, 12, multi.bookings), credentialId)).result).ok,
      'Second booking failed');
    check((await outcome(multi.service.updateEvent(moved, event(moved, 13, multi.bookings))).result).ok,
      'Reschedule with no owner app online failed');
    check(sameSpans(await multi.service.getAvailability(multiQuery), at([9, 10], [11, 11.5], [13, 13.5], [15, 16])),
      'Busy did not move with the reschedule');
    check((await outcome(multi.service.deleteEvent(moved)).result).ok, 'Cancellation with no owner app online failed');
    check(sameSpans(await multi.service.getAvailability(multiQuery), withKept), 'Cancelled booking still blocks time');

    const overlap = await outcome(multi.service.createEvent(event(bookingUid(), 15, multi.bookings), credentialId)).result;
    check(!overlap.ok, 'A booking over the other calendar’s event was accepted');

    // The Source-only share sees the two-calendar share's booking but nothing from Other.
    check(sameSpans(await otherAdapter.getAvailability(secondQuery), at([9, 10], [11, 11.5])),
      'The Source-only share must see the other share’s booking and nothing from Other');
    const taken = await outcome(otherAdapter.createEvent(event(bookingUid(), 11, otherBookings), credentialId)).result;
    check(!taken.ok, 'Another share booked a slot already taken');
    check((await otherAdapter.getAvailability({ ...dayQuery, selectedCalendars: [otherBookings] })).length === 0,
      'Another scheduler saw the two-calendar share’s booking');
    await readBack();
  });

  const keptCopy = await caseRun('owner app starts and copies the booking into Source exactly once', async () => {
    attach(await Etebase.Account.login(accountName, password, origin));
    const work = await pendingCopy(multi.share, 'create');
    assertBooking(work.content, kept, 11);
    await copyAll(multi.share);
    const native = await readBack([{ uid: kept, ics: work.content }]);
    await copied(multi.share, grant, second);
    const { grant: after } = await control.state(multi.share.grant.id);

    check(await reconcileCopies(context, multi.share.grant.id) === 0, 'Second reconcile reported pending copies');
    check((await control.state(multi.share.grant.id)).grant.generation === after.generation,
      'A second reconcile run wrote again');
    const again = await readBack([{ uid: kept, ics: work.content }]);
    check(again.bookings.length === 1 && again.bookings[0].uid === native.bookings[0].uid,
      'A second reconcile run created another native item');

    await publish(multi.share);
    check(sameSpans(await multi.service.getAvailability({ ...dayQuery, selectedCalendars: [multi.busy] }),
      at([9, 10], [11, 11.5], [15, 16])), 'Republication lost the copied booking or an event');
    return { uid: kept, ics: work.content };
  });

  await caseRun('independent source edit makes availability stale and refuses booking', async () => {
    await publish(grant);
    const native = await readCalendar(reader, selected.uid);
    const item = await native.items.fetch(selected.itemUid);
    item.setMeta({ ...item.getMeta(), mtime: Date.now() });
    await native.items.transaction([item]);
    check((await control.state(grantId)).grant.phase === 'stale', 'Native revision did not invalidate snapshot');
    const intervals = await adapter.getAvailability(dayQuery);
    check(intervals.some((interval) => covers(interval, time(0), time(24))), 'Stale query did not block the requested day');
    const result = await outcome(adapter.createEvent(event(bookingUid(), 15, bookings), credentialId)).result;
    check(!result.ok, 'Stale publication accepted a booking');
    check((await control.state(grantId)).work.length === 0, 'Stale write reached the publisher');
    await readBack([keptCopy]);
  });
}
