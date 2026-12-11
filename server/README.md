# SilentSuite Server

End-to-end encrypted sync server for calendar, contacts, and tasks. Built on the [Etebase](https://www.etebase.com) protocol.

**Private Sync, By Design.**

## What is this?

SilentSuite Server is the backend component of [SilentSuite](https://silentsuite.io), a privacy-focused sync service. It stores your calendar events, contacts, and tasks as encrypted blobs. The server never sees your data in plaintext. Encryption keys never leave your device.

This project is based on the [Etebase server](https://github.com/etesync/server) by the EteSync contributors, modified and maintained by the SilentSuite team. See [NOTICE](./NOTICE) for attribution details.

## Architecture

```
┌─────────────┐         ┌──────────────────┐
│  Client App  │  E2EE   │ SilentSuite      │
│  (calendar,  │ ──────> │ Server           │
│   contacts,  │         │                  │
│   tasks)     │ <────── │ Stores encrypted │
└─────────────┘  sync    │ blobs only       │
                         └──────────────────┘
                                │
                         ┌──────┴──────┐
                         │  Database   │
                         │  (SQLite /  │
                         │  PostgreSQL)│
                         └─────────────┘
```

The server implements the Etebase protocol. All data is encrypted client-side before transmission. The server stores and syncs encrypted data without the ability to decrypt it.

## Session renewal

Apply the server migrations and update all server workers before clients begin
requesting renewable sessions.

Clients can opt in by adding `?refreshable=true` to the existing signed
MessagePack `POST /api/v1/authentication/login/` request. The response adds
`refreshToken` alongside the existing `token` and `user` fields. A missing
`refreshToken` means the client should use standard Etebase sign-in on expiry.

To replace an access token, send a bodyless
`POST /api/v1/authentication/refresh_session/` with
`Authorization: Refresh <refreshToken>`. The MessagePack response returns
`token` and `refreshToken`. Each successful renewal replaces both credentials
and invalidates WebSocket tickets issued under the previous access token.
Clients should serialize renewal for each session and save both replacement
credentials together. An invalid or already-used refresh credential returns
HTTP 401.

The refresh credential can be used while the access token is valid and for up
to 30 days after its current expiry. Normal authenticated requests continue to
extend the access token's idle expiry. Clients can use either credential with
`POST /api/v1/authentication/logout/` while that credential is valid. Deleting
the server session revokes both credentials, and inactive accounts cannot renew.
A password change also revokes refresh credentials, including the one held by
the caller if its access token is retained.

## Requirements

- Python 3.10+
- pip

## Quick Start (Docker)

For the Docker Compose setup, follow the [self-hosting guide](../self-host/SELF-HOSTING.md).

## Quick Start (from source)

```bash
git clone https://github.com/silentsuite-io/silentsuite.git
cd silentsuite/server

# Set up Python environment
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

# Copy and edit the config
cp etebase-server.ini.example etebase-server.ini
# Edit etebase-server.ini: set ALLOWED_HOSTS, MEDIA_ROOT, DEBUG=false

# Initialize the database
python manage.py migrate
python manage.py collectstatic

# Run the server
uvicorn etebase_server.asgi:application --host 0.0.0.0 --port 8000
```

For production, use a reverse proxy (nginx) with TLS in front of uvicorn.

### Billing link-proof cleanup

Billing link proofs are usable for 120 seconds. Each account is limited to one
Billing proof row and at most one issuance per second; after that interval a new
proof replaces the prior row whether it was consumed or still outstanding. The
web retries issuance once after a lost response or rate-limit response. Consumed
or expired metadata has a five-minute retention threshold.
Production operators must run the explicit cleanup command at least every five
minutes; with that schedule, terminal proof metadata is retained for less than
ten minutes:

```bash
*/5 * * * * cd /path/to/silentsuite/server && .venv/bin/python manage.py cleanup_billing_link_proofs
```

Container deployments can invoke the same management command through their
server container. The command is idempotent and reports the number of rows it
deleted.

### Releasing a held login name

When an account changes its login email, the server keeps the old address
reserved. Nobody else can sign up with it or rename to it, and it can't be used
to sign in. The reservation stays when the account is later deleted.

Release a held name only when the owner has approved that specific case, and
only after written confirmation from the account holder (or from whoever
controlled a deleted account) that no phone or desktop Bridge is still signed in
under the old address and that no Bridge still keeps its cache. Without that
confirmation, leave the hold in place.

```bash
cd /path/to/silentsuite/server && .venv/bin/python manage.py release_held_username old@example.com --confirm-old-devices-retired
```

The command prints one line saying whether it released a hold. It refuses
without `--confirm-old-devices-retired`, and it refuses a name that is some
account's current username.

Some risk remains after a release. If a phone, desktop Bridge or Bridge cache
that still uses the old name was missed, it now points at whoever holds the name
next. A successful sign-in on it with the new holder's password, or reopening
that Bridge cache, can then reach the new holder's account.

## Configuration

Copy `etebase-server.ini.example` to `etebase-server.ini` and configure:

| Setting | Description |
|---------|-------------|
| `ALLOWED_HOSTS` | Domain(s) the server responds to (e.g., `server.silentsuite.io`) |
| `DEBUG` | Set to `false` in production |
| `MEDIA_ROOT` | Path to store user data |
| `SECRET_KEY` | Auto-generated in `secret.txt` on first run |

The config file can be placed at the repo root or at `/etc/etebase-server/etebase-server.ini`.

For advanced configuration, edit `etebase_server/settings.py` directly. See the [Django deployment checklist](https://docs.djangoproject.com/en/dev/howto/deployment/checklist/).

To disable self-registration, uncomment the following line in `etebase_server/settings.py`:

```python
ETEBASE_CREATE_USER_FUNC = "etebase_server.django.utils.create_user_blocked"
```

## Data and Backups

The server stores data in two locations:

1. **Database** (SQLite by default at `data/db.sqlite3`)
2. **Media directory** (user encrypted data at the `MEDIA_ROOT` path)

Both must be backed up regularly. For SQLite, use `sqlite3 db.sqlite3 ".backup backup.db"` for safe online backups.

## Tech Stack

| Component | Technology |
|-----------|-----------|
| Framework | Django 4.2 + Django REST Framework |
| ASGI | uvicorn |
| Protocol | Etebase (E2EE sync) |
| Database | SQLite (default), PostgreSQL (supported) |
| Language | Python 3.10+ |

## User Registration

> **Note:** Self-registration is enabled by default. This differs from the upstream Etebase server, which blocks registration by default. If you are self-hosting and want to restrict signups, see the section below.

## Roadmap

- [ ] CalDAV/CardDAV bridge (use SilentSuite with existing calendar apps)
- [ ] Web client application
- [ ] Django 5.2 LTS upgrade (4.2 EOL: April 2026)
- [ ] Production Docker Compose setup
- [ ] Test suite
- [ ] PostgreSQL as default database
- [ ] Health check endpoint
- [ ] Admin dashboard for self-hosters

## License

This project is licensed under the [GNU Affero General Public License v3.0](./LICENSE) (AGPL-3.0).

Based on [Etebase Server](https://github.com/etesync/server) by the EteSync contributors. See [NOTICE](./NOTICE) for full attribution.

In simple terms: you can use, modify, and self-host this server freely. If you modify the server code and offer it as a network service, you must make your modified source code available to users of that service.

## Links

- **Website:** [silentsuite.io](https://silentsuite.io)
- **Etebase protocol:** [etebase.com](https://www.etebase.com)
- **Original project:** [github.com/etesync/server](https://github.com/etesync/server)

### Optional external DAV sharing

External sharing is off by default. One full-detail login can cover up to
eight explicitly selected collections. The server stores readable copies of
shared events and tasks (CalDAV), contacts (CardDAV), and Markdown notes (WebDAV).
Collections outside the share stay end-to-end encrypted. A read-only share can
list and download items. For a read/write share, the owner app or Bridge turns
recipient changes into encrypted revisions.

Use the share URL for CalDAV and CardDAV discovery. Contact shares preserve
the original vCard 3.0 or 4.0 bytes. For notes, use the direct
collection URL shown for that notebook. Each note is a Markdown file with its
available title and modification date in YAML frontmatter, followed by the
stored body. Notes support WebDAV class 1. The item limits are 128 KiB for
events and tasks, 256 KiB for contacts, and 512 KiB for notes. A full-detail
publication is capped at 2 MiB and 2,000 items. It expires after 90 seconds or
when a selected collection changes, and becomes available again when a
publisher sends a current snapshot.

A scheduling share covers up to eight of the owner's calendars and puts bookings
in one of them. It stores occupied time ranges and the bookings that recipients
submit. Its published busy time stays valid until one of those calendars
changes, so it keeps working with no owner app online. The server accepts or
refuses each booking itself, counts it as busy at once in every scheduling share
covering that calendar, and keeps a readable copy until an owner app has added
it to the encrypted calendar and the booking has ended. Readable copies not yet
added are capped at 64 per share. A change to a covered calendar by an app that
does not republish makes the share show every slot as busy until one does.
An owner app that cannot republish reports the events it just wrote instead
(busy-add). Busy-add only ever adds busy time, clips each interval to the
share's coverage window, and trusts the owner's own app for the intervals of
the items it claims.
Rolling back migration `0002` requires all bookings to be copied into their
encrypted calendars. Migration `0003` requires revoking any read-only,
multi-collection full-detail, or non-event shares before rollback. Roll forward
to retain those shares. Run server code that matches the migrated schema.

Before enabling it, apply the server migrations and configure a single HTTPS
origin for the native API and external DAV routes. Install the locked server requirements so
the runtime has IANA timezone data for the owner's selected timezone. Use a
fixed worker count. Each worker can hold eight DAV writes open, and the
database admits up to 32 live full-detail intents across all workers. The DAV
rate limit is 10 requests per second per login with a burst of 100. A configured
Redis instance shares the bucket across workers. Without Redis each worker
keeps its own bucket. Set proxy timeouts to allow the ten-second write deadline
and its response. Limit request body and header sizes at ingress.

Disable access logging for these routes at every proxy. The bundled server image
automatically starts uvicorn with `--no-access-log` when
`ETEBASE_OUTBOUND_CALDAV_ENABLED` is set to `1`, `true` or `yes` (case-insensitive).
If you start uvicorn yourself, pass `--no-access-log`. Disable request, body,
header and SQL tracing that could record private material. Bypass caching for
`/outbound-caldav/`, `/.well-known/caldav`, `/.well-known/carddav` and
`/api/v1/outbound-caldav/`.
Forward the established HTTPS scheme only from the trusted TLS proxy. Then set:

```sh
ETEBASE_OUTBOUND_CALDAV_ENABLED=1
ETEBASE_OUTBOUND_CALDAV_SAFE_INGRESS=1
ETEBASE_OUTBOUND_CALDAV_ORIGIN=https://calendar.example.com
```

The safe-ingress flag records the operator's assertion about that configuration.
The application cannot inspect proxy logging or caching. Keep the existing
allowed-host configuration aligned with the HTTPS origin.

To disable sharing, remove the enablement flag and restart all server workers.
Any admitted intents expire within ten seconds. Owner revocation removes the
hosted copy, credentials and receipts for that grant. Unexpired receipts keep
opaque replay information for up to 48 hours after a successful write. Owner
polling and new admissions remove expired rows as the grant is used. Already
committed items remain in their native collections.
