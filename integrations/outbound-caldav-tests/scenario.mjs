import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import * as Etebase from 'etebase';
import ICAL from 'ical.js';
import { getBasicAuthHeaders } from 'tsdav';
import { COLLECTION_TYPE_CALENDAR, serializeCalendarEvent } from '@silentsuite/core';
import buildCalendarService from 'fixture:adapter';
import { symmetricEncrypt } from 'fixture:crypto';
import { createOwnerControl } from 'fixture:control';
import { parseBookingInterval, projectBusy } from 'fixture:projection';
import { processWork, refreshSnapshot } from 'fixture:publisher';

const day = 86_400_000;
const hour = 3_600_000;
const privateMarker = 'synthetic-private-canary';
const credentialId = 1;

class FixtureError extends Error {}

function check(condition, message) {
  if (!condition) throw new FixtureError(message);
}

function errorClass(error) {
  const known = ['AbortError', 'ControlError', 'NetworkError', 'ParserError', 'RangeError', 'TimeoutError', 'TypeError'];
  return known.includes(error?.name) ? error.name : 'other-error';
}

async function caseRun(name, action) {
  try {
    const result = await action();
    console.log(`PASS ${name}`);
    return result;
  } catch (error) {
    // Drop error bodies, adapter logs and SDK response fields from CI output.
    console.error(`FAIL ${name}`, error instanceof FixtureError ? error.message : errorClass(error));
    throw new Error(`Fixture case failed: ${name}`);
  }
}

function eventComponent(ics) {
  const events = new ICAL.Component(ICAL.parse(ics)).getAllSubcomponents('vevent');
  check(events.length === 1, 'Expected one VEVENT');
  return events[0];
}

function privateEvent(time, label) {
  const uid = `${privateMarker}-${label}@fixture.invalid`;
  return serializeCalendarEvent({
    id: uid,
    uid,
    title: `${privateMarker}-title-${label}`,
    description: `${privateMarker}-notes`,
    location: `${privateMarker}-location`,
    startDate: new Date(time(9)),
    endDate: new Date(time(10)),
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
    (error) => ({ ok: false, errorClass: errorClass(error) }),
  ).finally(() => { operation.settled = true; });
  return operation;
}

function covers(interval, start, end) {
  return Date.parse(interval.start) <= Date.parse(start) && Date.parse(interval.end) >= Date.parse(end);
}

export async function run(origin, key) {
  const midnight = Math.floor(Date.now() / day) * day + 2 * day;
  const time = (hours) => new Date(midnight + hours * hour).toISOString();
  const accountName = `dav-interop-${randomUUID()}@fixture.invalid`;
  const password = randomUUID();
  await Etebase.ready;

  const { owner, selected, other, reader } = await caseRun('native signup and two independent SDK sessions', async () => {
    const owner = await Etebase.Account.signup({ username: accountName, email: accountName }, password, origin);
    const selected = await createCalendar(owner, 'Source', privateEvent(time, 'source'));
    const other = await createCalendar(owner, 'Other calendar', privateEvent(time, 'other'));
    const reader = await Etebase.Account.login(accountName, password, origin);
    check(owner.authToken && reader.authToken, 'Both SDK sessions need an auth token');
    check(reader.authToken !== owner.authToken, 'Read-back uses its own authenticated SDK session');
    return { owner, selected, other, reader };
  });

  // The isolated account has one publisher, no reactive account switch and no
  // local UI edits in flight. The production functions still do their state/CAS checks.
  const assertCurrent = () => {};
  const control = createOwnerControl({ account: owner, signal: AbortSignal.timeout(90_000), assertCurrent });
  const context = {
    account: owner, control, assertCurrent,
    assertSourceIdle: async () => {},
    projection: { projectBusy, parseBookingInterval },
  };
  const makeGrant = (label) => control.create({
    sourceUid: selected.uid, mode: 'scheduler', label, zone: 'UTC',
  });
  const publish = async ({ grant }) => {
    await refreshSnapshot(context, await control.state(grant.id));
    check((await control.state(grant.id)).grant.phase === 'fresh', 'Expected a fresh source publication');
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
      const original = privateEvent(time, 'source');
      const native = (await readCalendar(reader, selected.uid)).rows;
      check(native.length === 1 && native[0].ics === original, 'Full publication changed the native bytes');
      const source = eventComponent(original);
      for (const property of ['uid', 'summary', 'description', 'location', 'organizer', 'x-test-canary']) {
        const expected = source.getFirstPropertyValue(property);
        check(expected && served.getFirstPropertyValue(property) === expected, 'Full DAV event lost a native field');
      }
    } finally {
      await control.revoke(full.grant.id);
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
  await caseRun('adapter Busy interval and masked object content', async () => {
    const intervals = await adapter.getAvailability(dayQuery);
    check(intervals.length === 1 && intervals[0].start === time(9) && intervals[0].end === time(10),
      'Expected exactly the seeded Busy interval');
    const objects = await adapter.fetchObjectsWithOptionalExpand({
      selectedCalendars: [busy], startISOString: time(0), dateTo: time(24),
      headers: getBasicAuthHeaders({ username: grant.username, password: grant.password }),
    });
    check(objects.length === 1, 'Expected one DAV Busy object');
    const ics = objects[0].data;
    check(typeof ics === 'string' && !ics.includes(privateMarker) && !ics.includes(selected.itemUid),
      'Expected masked Busy content');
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
  const bookingUrl = new URL(`${uid}.ics`, bookings.externalId).href;

  async function reportUpdate(operation) {
    let resultClass = 'pending';
    if (operation.settled) {
      const { ok, value, errorClass } = await operation.result;
      if (!ok) resultClass = `rejected-${errorClass}`;
      else if (!Array.isArray(value)) resultClass = 'resolved-object';
      else if (!value.length) resultClass = 'resolved-empty';
      else resultClass = value.every((item) => item?.url === bookingUrl)
        ? 'resolved-booking-reference' : 'resolved-fallback';
    }
    console.log('DIAGNOSTIC reschedule adapter', resultClass);
  }

  async function diagnosticRead(label, read) {
    try {
      const value = await Promise.race([read(), delay(2_000, 'timeout', { ref: false })]);
      console.log(`DIAGNOSTIC ${label}`, JSON.stringify(value));
    } catch (error) {
      console.log(`DIAGNOSTIC ${label}`, errorClass(error));
    }
  }

  async function diagnoseReschedule() {
    await diagnosticRead('bookings GET', async () => {
      const response = await fetch(bookingUrl, {
        redirect: 'error',
        signal: AbortSignal.timeout(1_800),
        headers: getBasicAuthHeaders({ username: grant.username, password: grant.password }),
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        return { status: response.status };
      }
      const ics = await response.text();
      const etag = response.headers.get('etag') ?? '';
      return {
        status: response.status,
        uidMatches: eventComponent(ics).getFirstPropertyValue('uid') === uid,
        strongEtag: /^"[^"]+"$/.test(etag),
        validBookingInterval: parseBookingInterval(ics, 'UTC') !== null,
      };
    });
    await diagnosticRead('adapter lookup', async () => {
      // The pinned service's update and cancellation both use this read-only lookup.
      const events = await adapter.getEventsByUID(uid);
      return {
        rows: events.length,
        uidMatches: events.filter((item) => item.uid === uid).length,
        bookingUrlMatches: events.filter((item) => item.url === bookingUrl).length,
        strongEtags: events.filter((item) => /^"[^"]+"$/.test(item.etag)).length,
      };
    });
    await diagnosticRead('owner state', async () => {
      const state = await control.state(grantId);
      return { fresh: state.grant.phase === 'fresh', pending: state.work.length };
    });
  }

  async function waitForWork(operation, kind) {
    const deadline = Date.now() + 5_000;
    do {
      check(!operation.settled, 'DAV returned before the publisher processed the write');
      const state = await control.state(grantId);
      if (state.work.length) {
        check(state.work.length === 1 && state.work[0].kind === kind, 'Unexpected pending intent');
        check(!operation.settled, 'DAV acknowledged a pending native write');
        return state;
      }
      await delay(50);
    } while (Date.now() < deadline);
    throw new FixtureError('No owner intent appeared');
  }

  async function readBack(expected = []) {
    const native = await readCalendar(reader, selected.uid);
    const original = native.rows.find((row) => row.uid === selected.itemUid);
    check(original?.ics === privateEvent(time, 'source'), 'Original source event changed');
    const otherRows = (await readCalendar(reader, other.uid)).rows;
    check(otherRows.length === 1 && otherRows[0].uid === other.itemUid &&
      otherRows[0].ics === privateEvent(time, 'other'), 'Other calendar changed');
    const bookings = native.rows.filter((row) => row.uid !== selected.itemUid);
    check(bookings.length === expected.length, 'Unexpected number of live source bookings');
    for (const { uid, ics } of expected) {
      const match = bookings.find((row) => eventComponent(row.ics).getFirstPropertyValue('uid') === uid);
      check(match?.ics === ics, 'Independent SDK must read the exact submitted booking');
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

  async function commit(state) {
    const processed = await processWork(context, state);
    check(processed === true, 'Production publisher did not process pending work');
  }

  const created = await caseRun('pending create then exact native read-back', async () => {
    const operation = outcome(adapter.createEvent(event(uid, 11, bookings), credentialId));
    const state = await waitForWork(operation, 'create');
    await readBack();
    check(!operation.settled, 'Create resolved before native commit');
    const { ics } = state.work[0];
    assertBooking(ics, uid, 11);
    await commit(state);
    const result = await operation.result;
    check(result.ok && result.value.uid === uid, 'Cal.diy create failed');
    const native = await readBack([{ uid, ics }]);
    await publish(grant);
    const intervals = await adapter.getAvailability(dayQuery);
    check(intervals.some((interval) => covers(interval, time(11), time(11.5))), 'Booking absent from Busy');
    return { ics, nativeUid: native.bookings[0].uid };
  });

  const updated = await caseRun('conditional reschedule updates the same native item', async () => {
    const operation = outcome(adapter.updateEvent(uid, event(uid, 12, bookings)));
    let state;
    try {
      state = await waitForWork(operation, 'replace');
    } catch (error) {
      await reportUpdate(operation);
      await diagnoseReschedule();
      throw error;
    }
    await readBack([{ uid, ics: created.ics }]);
    const { ics, nativeUid } = state.work[0];
    check(nativeUid === created.nativeUid, 'Replace targeted another native item');
    assertBooking(ics, uid, 12);
    await commit(state);
    check((await operation.result).ok, 'Cal.diy reschedule did not resolve');
    await reportUpdate(operation);
    const native = await readBack([{ uid, ics }]);
    check(native.bookings[0].uid === created.nativeUid, 'Reschedule duplicated the native item');
    await publish(grant);
    await publish(second);
    const intervals = await adapter.getAvailability(dayQuery);
    check(intervals.some((interval) => covers(interval, time(12), time(12.5))) &&
      !intervals.some((interval) => covers(interval, time(11), time(11.5))), 'Busy did not move with reschedule');
    const otherIntervals = await otherAdapter.getAvailability({ ...dayQuery, selectedCalendars: [otherBookings] });
    check(otherIntervals.length === 0, 'Another scheduler saw the first scheduler’s booking');
    const secondBusy = await otherAdapter.getAvailability({ ...dayQuery, selectedCalendars: [otherBusy] });
    check(secondBusy.some((interval) => covers(interval, time(12), time(12.5))),
      'The second scheduler should see the occupied time in Busy');
    const foreignObject = new URL(`${uid}.ics`, bookings.externalId);
    const denied = await fetch(foreignObject, {
      method: 'HEAD',
      redirect: 'error',
      headers: getBasicAuthHeaders({ username: second.username, password: second.password }),
    });
    check(denied.status === 404, 'Another scheduler could read the first scheduler’s object');
    return ics;
  });

  await caseRun('conditional cancellation removes the native booking', async () => {
    const operation = outcome(adapter.deleteEvent(uid));
    const state = await waitForWork(operation, 'delete');
    await readBack([{ uid, ics: updated }]);
    check(state.work[0].nativeUid === created.nativeUid, 'Cancellation targeted another item');
    await commit(state);
    check((await operation.result).ok, 'Cal.diy cancel did not resolve');
    await readBack();
    const native = await readCalendar(reader, selected.uid);
    const tombstone = await native.items.fetch(created.nativeUid);
    check(tombstone.isDeleted, 'Independent SDK did not see the booking tombstone');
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
    check((await control.state(grantId)).work.length === 0, 'Wrong destination staged a write');
    await readBack();
  });

  await caseRun('missing destination and disconnected publisher never commit a pending booking', async () => {
    const operation = outcome(adapter.createEvent(event(bookingUid(), 14), credentialId));
    await waitForWork(operation, 'create');
    await readBack();
    check(!(await operation.result).ok, 'Cal.diy acknowledged the expired write');
    check((await control.state(grantId)).work.length === 0, 'Expired write remained runnable');
    await readBack();
    await publish(grant);
  });

  await caseRun('independent source edit makes availability stale and refuses booking', async () => {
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
    await readBack();
  });
}
