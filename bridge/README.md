# SilentSuite Bridge

Local E2EE CalDAV/CardDAV sync daemon for SilentSuite.

Connects to `server.silentsuite.io` by default, or your configured self-hosted server, via the Etebase protocol. It decrypts/encrypts data locally and exposes CalDAV/CardDAV endpoints on `localhost:37358` by default for supported desktop clients, including Thunderbird, Calendar and Contacts on macOS, GNOME Calendar and Evolution, KDE Kontact, and Outlook on Windows. The unauthenticated dashboard is served only on a bound loopback listener; see the [DAV bridge guide](https://docs.silentsuite.io/user-guide/apps/dav-bridge) for mixed loopback + remote `SILENTSUITE_SERVER_HOSTS` recipes and the requested-vs-bound distinction.

## Account Commands

The local dashboard at `http://localhost:37358/` is the normal place to set up and manage bridge accounts. `--login` is still available as a fallback or advanced path; it adds a new account or re-authenticates an existing account without removing other configured accounts.

```bash
silentsuite-bridge --login
silentsuite-bridge --list-accounts
silentsuite-bridge --reset-dav-password user@example.com
silentsuite-bridge --logout user@example.com
silentsuite-bridge --remove-account user@example.com
```

- `--list-accounts` prints every configured bridge account and its Etebase server URL.
- `--reset-dav-password <email>` generates a replacement DAV password and displays it in the terminal.
- `--logout <email>` signs the account out of Bridge and keeps its local cache. Connected calendars keep their provider app passwords on this host.
- `--remove-account <email>` also clears the account's ordinary Bridge cache. Disconnect each connected calendar before removing the account.
- DAV URLs are namespaced per account: `http://localhost:37358/user@example.com/`.

The dashboard covers sign-in, log out and account removal without terminal commands:

- **Add / Re-authenticate Account** shows the dashboard sign-in form and starts that account's sync thread after login succeeds.
- New accounts get a generated DAV password during sign-in. Save it when displayed and use it in each calendar or contacts app. Re-authentication keeps a previously generated DAV password. To replace it, run `--reset-dav-password <email>` in a terminal; the dashboard does not offer this because any local program can reach it.
- **Log out** signs the selected account out of Bridge and keeps its local cache.
- **Remove account** signs the account out and clears its ordinary Bridge cache.

## Connect a work calendar through CalDAV

On the computer that will sync the work calendar, sign in to your SilentSuite account in Bridge. Run the following command on its own in a terminal on that computer.

```bash
silentsuite-bridge --external-calendar
```

Select your Bridge account by number and type `connect`. Press Enter to keep the `caldav` calendar type. Enter the HTTPS CalDAV URL for the specific calendar, your provider username, and the name to show in SilentSuite. Enter your provider app password at the hidden prompt. Check the verified URL and permissions, then type `y` to connect.

Only this Bridge host exchanges changes with the provider. While it sleeps or is offline, edits already queued in the encrypted replica wait for it to reconnect. After a restart, Bridge needs access to its native credential store to sync. If the store is locked or unavailable, unlock it or restore access in the host user's session. Meetings with an organizer or attendees are view-only in Bridge. Use the provider’s calendar to edit them or RSVP.

Run the same command again to manage the connection.

- `list` shows this host's connections. `status` shows the last confirmed exchange and operation counts.
- `pause` stops exchange. `resume` rechecks provider access and restores syncing.
- `resolve` lets you review a conflict by showing the last confirmed event and the proposed change. Type `keep` to discard the proposal, `apply` to request a supported change, or press Enter to decide later.
- `disconnect` leaves the original provider calendar and its events in place. Bridge checks in-flight writes before it forgets the stored provider password. If Bridge reports `unresolved_dispatch`, the connection stays paused while you review the pending write.

### Retire a host with a connected calendar

If an uncertain write blocks disconnection, choose `resolve` and select the operation labeled `outcome unknown`. Press Enter to leave it pending, or type `retire` to stop further provider writes to that event on this connection. Bridge keeps the proposed change as a conflict and preserves the record of the attempted write in the encrypted local journal. The provider outcome remains unknown. Retiring the write neither repeats nor undoes it. Run `disconnect` again once all other in-flight attempts have settled or you have retired them individually.

1. While still signed in on the original host, run `silentsuite-bridge --external-calendar` and choose `list`. For each connection, run the command again, choose `disconnect`, select the calendar, and type `disconnect` to confirm. Wait for it to finish successfully, then use `status` to check for `disconnected`. If you already signed out or removed the account, sign back in to the same SilentSuite account on the same server and host to disconnect it.
2. After disconnecting every calendar for that account, run `silentsuite-bridge --remove-account user@example.com` with your account email. If you lose access to the host or need to invalidate its app password, revoke that password in the calendar provider’s account settings. Successful disconnect removes the password from the host. Only the provider can revoke it.
3. Before handing over the machine, account for the encrypted journal under `external-host-v1` in the Bridge data directory and its encryption key in the host user’s native credential store. Both survive disconnect and account removal. If a write is unresolved, preserve the journal and key for reconciliation. When retiring the device, include both the Bridge data directory and the native credential store in your normal device cleanup.

If the dashboard asks you to sign in again, use **Add / Re-authenticate
Account**. An expired token, a token removed by server logout, and a token
revoked by an administrator can receive the same response on SilentSuite and
compatible self-hosted servers. The Etebase SDK obtains a fresh token by signing
a login challenge with the key in the saved session. It does not prove that the
server still authorizes the old session. Bridge therefore requires explicit
sign-in when the server rejects a session.

## Subscribe to an iCal feed

Bridge can also mirror a read-only iCal feed, such as an Indico category or event export, into SilentSuite. Like a CalDAV calendar, the Bridge host fetches it and keeps an encrypted copy that your devices sync. The SilentSuite server never sees the feed URL or its events.

Run `silentsuite-bridge --external-calendar`, select your account and type `connect`. At the type prompt, type `ical`. Paste the feed URL at the hidden prompt. Feed URLs often contain a private access token, so Bridge reads the URL like a password and keeps it in the operating system's credential store, in its own entry for this connection, just like a CalDAV app password. The URL stays on this Bridge host. Some services put the token in the query string (Indico), others in the path (Google, Outlook, Nextcloud), so Bridge shows only the site, for example `https://indico.cern.ch/...`, and `list` shows the calendar name next to it. `webcal://` links are accepted and fetched over HTTPS. Enter the name to show in SilentSuite, check the verified URL, then type `y` to connect.

Bridge fetches the feed once per sync interval. Events are view-only in your apps: editing or deleting one is refused. When an event leaves the feed, it is removed from SilentSuite, and it comes back if it returns to the feed. If the feed cannot be fetched, for example because its token has expired, the events already mirrored stay in place and `status` shows the error. Indico answers a request without a valid token with a redirect to its login page, which Bridge reports as `denied`. Create a new link in Indico, then `disconnect` and `connect` again with it.

Feed exporters such as Indico stamp every event with the time of the export. Bridge replaces that `DTSTAMP` with the event's `LAST-MODIFIED` time, or with a fixed value when the feed has none, so a refresh changes only the events that actually changed.

## Lock indicator in your apps

By default, the Bridge adds `🔒 ` to event and task titles and contact display names
in DAV apps to identify data synced with end-to-end encryption. Turn it off with
**Show a lock (🔒) on events, tasks and contacts in your apps** on the dashboard,
or set `"e2eeLockPrefix": false` in `settings.json` before starting the Bridge.
Apps pick up the change when they next fetch an item, normally after an item
changes or a manual re-sync. Changing the setting does not force a refresh.

The display lock is removed on save; existing stored titles keep their own locks
when the title is unchanged. If you create or change a title in a DAV app so that
it starts with exactly `🔒 ` (lock plus space), the Bridge removes one such prefix
before storing it, even with the setting off.

## macOS Apple Internet Accounts

Apple Internet Accounts may require the local bridge to use HTTPS with a trusted localhost certificate. To generate or reuse a localhost certificate and print the Keychain setup steps, run this on the Mac that hosts the bridge:

```bash
silentsuite-bridge --setup-macos-apple-accounts
```

For an explicitly configured private Tailscale listener, add only the hostname or IP
that clients will use in the DAV URL. Prefer the stable MagicDNS name when available:

```bash
silentsuite-bridge --setup-macos-apple-accounts \
  --dns-san bridge-name.your-tailnet.ts.net \
  --ip-san 100.64.0.10
```

The command normalizes and displays the requested SANs before certificate creation.
DNS values are hostname-only (no scheme, port, path, wildcard, or URL); IP values
must be valid IPv4 or IPv6 addresses. Values are deduplicated, and the built-in
`localhost`, `127.0.0.1`, and optional `::1` SANs remain present. The Bridge does
not enumerate interfaces or add other machine addresses automatically.

If a certificate already exists, adding custom SANs requires an explicit
`--replace-existing` confirmation:

```bash
silentsuite-bridge --setup-macos-apple-accounts \
  --dns-san bridge-name.your-tailnet.ts.net \
  --ip-san 100.64.0.10 \
  --replace-existing
```

Replacing a certificate changes its identity. DAV clients must trust the new
certificate again, and the hostname in each DAV client URL must exactly match
one of its DNS/IP SANs. Keep the listener on a private network such as Tailscale;
this certificate option does not make public Internet exposure safe.

On macOS, this persists bridge SSL settings, opens the certificate for Keychain, and prints the Advanced account setup fields. Trust the certificate in Keychain with **Secure Sockets Layer (SSL)** set to **Always Trust**, restart the bridge, then use the dashboard's `https://localhost:37358/your@example.com/` DAV URL.

Enabling bridge SSL switches every configured listener (loopback and remote) to HTTPS. Existing HTTP clients using the same bridge profile must switch to `https://` and trust the localhost certificate (and, for a remote listener, the remote IP/hostname must be in the certificate's SANs). The bridge does not expose simultaneous HTTP and HTTPS listeners in this mode.

Advanced/headless configuration keys:

- `sslEnabled` / `SILENTSUITE_BRIDGE_SSL`
- `sslCertFile` / `SILENTSUITE_BRIDGE_SSL_CERT`
- `sslKeyFile` / `SILENTSUITE_BRIDGE_SSL_KEY`

If Apple Internet Accounts still fails after HTTPS setup, collect redacted bridge logs for `/principals/`, `/.well-known/caldav`, and `/.well-known/carddav`. Do not include passwords or session tokens; this evidence determines whether a later DAV discovery compatibility shim is needed.

The ordinary Bridge cache contains decrypted calendar, contact and task data. For a machine with a connected work calendar, follow the [host retirement steps](#retire-a-host-with-a-connected-calendar).

## Listener Settings and Auto-Start

The bridge binds to `127.0.0.1:37358` unless you configure it otherwise. The listener profile is resolved from three layers, highest precedence first:

1. Environment variables: `SILENTSUITE_LISTEN_ADDRESS`, `SILENTSUITE_LISTEN_PORT`, `SILENTSUITE_SERVER_HOSTS`, `SILENTSUITE_ALLOW_REMOTE`.
2. The persisted `"network"` object in `settings.json` (keys `listenAddress`, `listenPort`, `serverHosts`, `allowRemote`).
3. Built-in loopback defaults.

Auto-start entries (systemd user service, launchd agent, Windows Run entry) execute the bridge with a clean environment. `--install-autostart` therefore validates the effective configuration and persists **only the variables you explicitly exported** among the four above into `settings.json` before it writes the entry; nothing else from the environment (server URL, data directory, log destinations, SSL paths, credentials) is ever captured. A fresh installation with no exported variables writes no `"network"` object and keeps the loopback defaults.

```bash
SILENTSUITE_LISTEN_PORT=45123 silentsuite-bridge --install-autostart
```

Semantics:

- A non-loopback bind without `SILENTSUITE_ALLOW_REMOTE=1` is refused before anything is written. Permission is persisted alongside the bind so the clean-environment restart is validated too. The dashboard is served only on bound loopback listeners: a remote-only profile has no dashboard, while a mixed `SILENTSUITE_SERVER_HOSTS` profile (loopback + remote) keeps the dashboard on the loopback entry and serves DAV on both. The Bridge never starts an automatic local listener that you did not configure.
- Reinstalling merges newly exported variables over the retained profile; values you do not export again are kept. `--remove-autostart` removes the entry but keeps the profile. To reset, delete the `"network"` object from `settings.json`.
- `--remove-autostart` runs before the profile is validated, so it still works when `settings.json` holds an invalid `"network"` object. On Linux/macOS it exits non-zero and keeps the entry for a retry when systemd/launchd does not confirm the stop/unload. On Windows it only deletes the sign-in Run entry; a bridge that is already running is not stopped.
- Every write to `settings.json` (network profile, sync interval, SSL settings) is atomic (temp file + replace, then a directory sync on Linux/macOS). A failure before the replace leaves the existing `settings.json` unchanged; if only the directory sync fails, the command says the new content is visible but not confirmed durable. A `settings.json` that is not a JSON object is refused rather than overwritten.
- Two overlapping `--install-autostart` runs apply one after the other: the second reads, merges and validates its profile inside the same lock it writes under, so the disjoint settings of both survive and a permission the first run removed stays removed.
- Writers are also serialized across processes: each one holds an exclusive lock on `settings.json.lock` (next to `settings.json`, created on first write and kept) for its whole read, merge and replace, so a dashboard interval change can never overwrite a profile that `--install-autostart` persisted moments earlier. A writer that cannot get the lock within 30 seconds fails without writing and says so; the dashboard shows the server's reason (`Not saved: ...`) instead of `Saved` whenever the settings request does not succeed.
- The persisted profile is validated strictly at every startup (types, port range, host syntax, unknown keys). An invalid profile, or a `settings.json` that is not valid JSON, stops the bridge before it binds; the error names the offending key or file, never its content, and unrelated settings are left untouched. `--remove-autostart` still works in that state.
- `SILENTSUITE_DATA_DIR` (and, on Linux, `XDG_DATA_HOME`) is not supported together with `--install-autostart` (the restarted process would read the default directory); the command refuses and changes nothing.
- `--install-autostart` exits non-zero when the service manager did not confirm the start; the installers report that honestly instead of claiming success.
- Startup prints the requested listeners and one `Listening:` / `Listener not bound:` line per address only when stdout is an interactive terminal. The launchd log file (`StandardOutPath`), the systemd journal and redirected output receive bounded lines without addresses, hostnames or ports; export `SILENTSUITE_LISTENER_DETAIL=1` to print them there, or use the tray menu / dashboard Network card. Python log records are redacted separately.

## Self-Update

The Bridge can check for and apply updates from the CLI:

```bash
# Check whether a newer release is available (no mutation)
silentsuite-bridge --check-update

# Download, verify, and install the latest release (frozen binary only)
silentsuite-bridge --self-update
```

`--check-update` prints the running version, queries public GitHub releases,
and reports whether an update is available without touching any configuration,
data, or server state.

`--self-update` downloads the latest compatible binary and its `.sha256`
sidecar, verifies the checksum, and replaces the running executable. It only
works with frozen release binaries (installed via the official installer or
GitHub download) in writable locations. Source/editable installs are refused.
Same-version replacement and downgrades are always refused.

Failed downloads, checksum mismatches, or replacement errors leave the
installed executable intact. The existing autostart entries are not changed.
The full bridge docs at `https://docs.silentsuite.io/bridge` cover
manual-installer updates, Windows running-process behavior, and recovery.

## License

AGPL-3.0-only
