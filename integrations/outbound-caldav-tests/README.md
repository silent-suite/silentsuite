# Outbound CalDAV interop fixture

This CI job exercises the public Cal.diy CalDAV adapter at `ae027bb70e694e2d2c44569f398d6cbcee0389b1` with `tsdav` 2.0.3. It runs the adapter's discovery, availability and booking methods against the candidate SilentSuite server over HTTPS. The fixture invokes the web publisher's production control, projection, publication and native commit code. A second Etebase 0.43.1 SDK session fetches and decrypts the source again after each write. The session checks booking identity, time, exact submitted content, the cancellation tombstone and the contents of the unrelated calendar.

Two single-calendar scheduler grants use separate synthetic credentials. A full-detail grant also checks that DAV serves the native web event’s UID and private fields while leaving its source bytes intact. Scheduler bookings, reschedules and cancellations get their final status at once; the fixture then runs the web copy reconcile and checks the native item, the tombstone and that every covering share stays current. A two-calendar grant (bookings go to Source, Other adds busy time) is published once, then the owner session is signed out. With no owner app online, the adapter reads Busy as the union of both calendars, books a free slot, reschedules and cancels a second booking, and is refused a slot over Other’s event. The Source-only grant sees that booking as Busy, without Other’s event, and cannot book the same slot. A new owner session then copies the booking into Source exactly once and never into Other, and a second reconcile run writes nothing. The test checks Busy masking, cross-grant isolation and conditional create, update and delete. The negative cases cover a Busy destination, a destination absent from the scheduler's discovery, a missing destination selection (Busy refuses, Bookings keeps the booking until the recipient withdraws it) and availability invalidated by an independent native commit. Cal.diy can return a create result for an absent destination with zero writes, and its update and delete results ignore the HTTP status. The fixture checks the source state and HTTP results independently of the adapter result.

## Running in CI

Use the **CI Outbound CalDAV Interop** job on the exact PR head. On an equivalent Linux CI runner with Docker, Git, OpenSSL and Node 22.23.5, run the same command from a clean checkout.

```sh
bash integrations/outbound-caldav-tests/run-ci.sh "$(git rev-parse HEAD)"
```

The command archives the named tree, installs the lockfile-pinned Node dependencies, applies and checks the SDK patch for its CommonJS entry, and verifies the hashes of the upstream source files and license. The scenario runs in a network-isolated container with an ephemeral TLS certificate, a disposable SQLite database and loopback connections. Ordinary server test discovery skips this fixture. The dedicated job requires it. PostgreSQL transaction and race checks are in the server suite.

## Coverage limits

The adapter factory, shared calendar service, iCalendar sanitizer, crypto and workspace Day.js wrapper run from their pinned upstream sources. Node uses the locked packages and SilentSuite's Etebase SDK patch. The fixture supplies a synthetic encrypted credential, a quiet logger and fixed event formatting for the description/location helpers. These events have no location, booking links or custom responses. The adapter uses its default timezone lookup path with no Prisma user. The fixture triggers the same publisher and copy functions directly with one current session at a time and no local edits.

Cal.diy's credential setup form, booking database, confirmation page and rendered slots require a separate running Cal.diy instance with a synthetic event type. The source shows how the adapter returns results to its callers. This job observes the adapter's Busy intervals and return values, DAV HTTP results, and the separately authenticated native source state. It provides no evidence about the hosted Cal.com integration, deployment proxies, email delivery or browser lifecycle behavior.
