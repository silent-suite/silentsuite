# Android web bundle

Android packages a static copy of the login, Calendar, Tasks, Contacts, Notes and Settings pages
and serves it from a WebView. The experimental screens are off by default for
each hosted account. The Android code is under
`android/app/src/main/java/io/silentsuite/sync/ui/webapp/`.

## Build

For release, run this command from the repository root as a regular user.

```sh
bash android/scripts/build-web-bundle.sh
```

The helper copies tracked workspace inputs to
`/tmp/silentsuite-reproducible-web-build`, pins Node and pnpm by archive
checksum, and installs from the frozen lockfile into a fresh store. It builds
and verifies the bundle there before copying it back. An occupied build path
causes the helper to stop. F-Droid's recipe runs the same command as its build
user. See the [release runbook](../../../runbooks/android-release.md) for the
recipe and comparison details.

For a local debug build with workspace dependencies already installed:

```sh
node apps/web/android-bundle/build.mjs    # next build (static export), then package
node apps/web/android-bundle/verify.mjs   # check the packaged result
```

The generated result lands in `android-bundle/dist/webapp/`. Android packages
that folder as `assets/webapp/` in the APK and `base/assets/webapp/` in the AAB.
Release assembly requires a bundle with a matching input stamp. Debug builds
can omit it and show that these screens are unavailable in that build.

- `manifest.json` lists every URL path the app answers, the stored file, its
  content type and SHA-256, and the Content-Security-Policy for each page and
  the Notes Markdown worker entry.
- `files/` holds the files under their hash. Android's packager drops folders
  whose names start with an underscore, which is where Next.js keeps scripts.
- `LICENSE-AGPL-3.0.txt` and `OFL.txt` cover the web code and Inter. The
  component notices for bundled JavaScript are in `THIRD-PARTY-NOTICES.txt`.
  The Android app is GPL-3.0 and the corresponding source is in this repository.

## What differs from the hosted build

`SILENTSUITE_ANDROID_BUNDLE=1` switches `next.config.js` to this build. Without
that variable the hosted and self-hosted builds are unchanged.

- Static export, no server: `app/api/**` route handlers and `middleware.ts`
  are left out. A fixed marker in each local HTML document tells the client
  to use German or Italian when Android uses that language for SilentSuite.
  Other languages fall back to English.
- The packaged app routes are `/login/` and the exact paths in
  `app/lib/android-pages.json`. Settings includes Account, Security, Sharing,
  Experimental and Android settings. The Android controls need the native
  channel defined in `app/lib/android-settings-channel.ts`.
- The Notes tab opens the Experimental Notes row while the editor is unavailable.
  Opening the bundled Notes page directly shows the existing disabled screen.
  Signup, checkout, admin, file transfer and hosted account deletion are outside
  the bundled settings.
- One web sign-in covers the bundled pages and defaults to remembering the
  session in the account's private WebView profile. Existing contact photos
  are visible. Adding or changing photos, file import and export are unavailable
  in the bundled app.
- No error reporter (`@sentry/nextjs` resolves to `sentry-stub.js`), no
  analytics, no speed reporting and no service worker.
- It talks to the hosted service only: `server.silentsuite.io` and
  `api.silentsuite.io`. Self-hosted accounts are not supported in this view.
- The login page accepts only the Android account the app opened it for, which
  the app passes in the start URL's fragment (`app/lib/android-bundle.ts`).

## How the app serves it

The sync server accepts browser requests from `https://app.silentsuite.io`
only, so the app serves the bundled files locally under that address. Each
page is sent with a policy that runs only the bundle's own scripts (inline
ones by hash) and limits connections to the servers above and the bundle's
own origin. The app checks a request's first address and refuses addresses
outside those origins. If one of the servers responds with a redirect, the
page policy alone decides whether the redirect target is fetched.
The Notes Markdown worker has its own deny-by-default response policy that
allows scripts from the bundled origin.

## Known limits

- `android-web-bundle.yml` compares two builds of one commit. The release helper
  downloads Node, pnpm and frozen npm dependencies, which include prebuilt
  build tools such as SWC. F-Droid has yet to review those downloads. The font
  files are checked into `app/fonts/inter/`.
- Reminders do not come from this view; Android's calendar sync provides them.
- Opening the web app offline shows no items until you reconnect. Creating and
  editing items and changing Favorites need a connection. Deletions saved
  offline are sent when you’re back online with the web app open.
