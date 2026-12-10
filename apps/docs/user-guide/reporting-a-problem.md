# Reporting a Problem

You can report a problem or ask for a feature from inside SilentSuite. Nothing is sent until you press **Send** or choose an email app.

## Where to find it

- **Web:** **Settings → Report a problem** (listed under **Help**).
- **Android:** **Settings → Help → Report a problem**.
- **Bridge:** open the Bridge dashboard at `http://localhost:37358/` in your browser and choose **Report a problem or request a feature** at the bottom.

## What you can send

- **Problem** or **Feature request**.
- A **summary** (up to 120 characters) and a **description** (up to 4000 characters).
- A **reply email**. It's optional, but I recommend it. Any address works, even an alias. Enter one address only.

## Include diagnostic info

This box is ticked for problems and unticked for feature requests. While it is ticked, a read-only preview shows the exact diagnostic info that will be sent with your report. It contains only fixed, coarse values:

- App version.
- A coarse platform label, such as `firefox-linux` or `android-34`.
- Whether you use the hosted server or a custom server.
- Sync status (synced, syncing, offline, error or unknown).
- Roughly when sync last succeeded: under an hour, under a day, under a week, longer, never, or unknown. The web app only knows this for the current tab, and says unknown while the tab is still loading.
- Error codes from a fixed list, such as `sync_failed`. Anything the app has no code for is sent as `other`.
- A few app-specific values:
  - **Web:** whether calendar, contacts, tasks and notes loaded, and whether the last session restore worked.
  - **Android:** the version code, the number of accounts and whether the last startup succeeded.
  - **Bridge:** the install type, the number of accounts and whether the tray and SSL are on.

Diagnostic info never includes:

- account names or email addresses
- server URLs or hostnames
- collection names or IDs
- the content of events, contacts, tasks or notes
- error messages or stack traces
- device model or build strings, the installer package, or your full browser user agent
- IP addresses
- timestamps more precise than the time ranges above (optional sync observations give each event’s age in whole hours)

## Include recent activity log (web)

The web app keeps a short activity log in your browser. It records sync and list-loading problems, and when sync recovers. Each entry has a fixed event code such as `sync_failed` or `calendar_load_failed`, the app version, how many times the event happened, and roughly how many hours ago, rounded to the hour. The log keeps up to 128 entries from the last seven days.

If you open the form from a sync or loading warning and the log has entries, the **Include recent activity log** box is ticked for you. Otherwise it starts unticked. The form shows the entries before you send them. Untick the box to leave them out, or press **Clear log** to delete the log from this browser. Signing out clears it too.

## Report a sync failure

Where available, open **Report this problem** from a sync or loading error. On Android, the link is **Report this failure**. The web app also shows **Report this problem** on error pages and next to a save or import that failed unexpectedly. The report then includes a fixed code for the page or action that failed, never the error text. The report can show which step failed, the service involved when known, and recent recovery. On the web, sync details can also show which step failed, the error code the server returned, and whether a file import finished, partly finished or could not be confirmed. They never include event details, file names or server addresses. It can also show what the app observed before sync stopped, such as whether Android began the scheduled attempt. The form shows what it will include. Untick the sync details to leave them out.

On Android, **Report recent failure** is available while the failure is still in the local history after a successful retry. On Bridge, the account card's **Report this problem** link stays available for that time. The report can show both the failure and the recovery.

The app keeps up to 32 sync observations per account on your device. It can include observations from the last seven days and removes expired entries during use.

- Web. Open **Report a problem** and choose **Clear log** to clear the activity log and sync details.
- Android. Open the report from **Report this failure** or **Report recent failure** on the affected service row, then choose **Clear sync report history**.
- Bridge. Choose **Clear sync report history** on the affected account card or in the report opened from that card.

## What happens when you press Send

Your report is sent through Cloudflare and delivered by email (via Resend) to the SilentSuite support inbox. It is not end-to-end encrypted and not linked to your account. We keep it for as long as we need it to deal with your report. To have it deleted, email [support@silentsuite.io](mailto:support@silentsuite.io). See the [privacy policy](https://silentsuite.io/privacy#problem-reports).

If the report goes through, you see "Thanks, your report was sent." If the app can't confirm it (for example, the connection dropped or timed out), it says so and does not try again by itself, because the report may already have arrived. Use **Email instead** or **Copy** from there.

## Email instead or Copy

- **Email instead** opens your email app with a message to support@silentsuite.io containing the same text. Nothing is sent until you send that email yourself.
- **Copy** copies the same text to your clipboard so you can paste it wherever you like.

Use these if you'd rather not use Send, or if Send didn't work.

## Self-hosting

If you use [app.silentsuite.io](https://app.silentsuite.io) with your own server, you can send reports too. The diagnostic info only says "custom server". It never contains your server's address.

If you run your own build of the web app, Send may not reach SilentSuite. Use **Email instead** or **Copy**.
