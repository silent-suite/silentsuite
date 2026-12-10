# Android release: Play Console upload checklist

An Android release starts with a `silentsuite_release` `repository_dispatch`
to `.github/workflows/release-controller.yml`, naming the release tag and its
exact commit. After admitting the request, the controller calls
`.github/workflows/release-android.yml` (`workflow_call`). Its
`build-unsigned-release` job builds the AAB, manually packages
`native-debug-symbols.zip` from the locally rebuilt Etebase AAR (AGP 8.11.1
does not emit a standalone symbol ZIP for projects whose native libraries
arrive exclusively through prebuilt AARs) and verifies both against the
expected native inventory; `sign-release` signs the AAB, and
`attach-release-assets` attaches deterministic artifacts to the draft umbrella
GitHub release.

## Calendar, Tasks and Contacts bundle

Run `bash android/scripts/build-web-bundle.sh` from the repository root before
local release assembly. The helper rejects root and reserves a fresh private
directory at `/tmp/silentsuite-reproducible-web-build`. Ubuntu invokes it as the
runner, Debian as `nobody`, and the F-Droid recipe as the normal build user.
Remove a leftover build directory after checking that no build is using it.
The signer receives the closed unsigned handoff after the comparison passes.

The manifest's `inputStamp` is SHA-256 over the NUL-delimited `sha256sum`
records, in Git index order, for the tracked files copied to the bundle's build
workspace. The records include each relative path and the digest of its
working-tree bytes. The list covers `apps`, `packages`, `patches`, the root
licence and pnpm workspace inputs, and the Android bundle tool scripts.
Git IDs and absolute checkout paths are outside the digest. The release asset
merge recomputes the stamp from the current checkout and rejects a missing or
stale bundle.

The reproducibility gate compares both unsigned APKs as before, including
their container SHA-256. It also compares each decompressed web asset in the
Ubuntu APK and AAB and the independent Debian APK against the files from the
independent bundle. That includes the raw manifest, every file it lists and
the web app, Inter and dependency licence notices. The AAB comparison uses
`base/assets/webapp/` and the APK comparison uses `assets/webapp/`.

The F-Droid recipe change under consideration adds `xz-utils` to its existing
`sudo` setup and runs the helper before Gradle. Both commands need a Git
checkout with a readable index. In the recipe's `android/app`
subdirectory, the additional lines are:

```yaml
sudo:
  - apt-get install -y xz-utils
build:
  - (cd ../.. && bash android/scripts/build-web-bundle.sh)
```

F-Droid's build experiment covered the asset bytes. F-Droid has yet to review
the Node, pnpm and npm downloads, including prebuilt tools such as SWC that
were fetched after its source scan. Run `android-reproducibility-drill.yml` on
the exact candidate before making a reproducibility claim.

For the later QA network capture, record the APK SHA-256, app UID and raw
capture digest through the existing restricted evidence workflow. Keep the
native scenarios and their one-request rule for reporting. `web_calendar_off`
uses the native endpoint policy and forbids `app.silentsuite.io`.
For `web_calendar_on`, use a fresh QA install with one hosted test account,
contacts permission unset, no address-book child account and master automatic
sync off. Check `dumpsys content` for the app's accounts and authorities before,
during and after opening the web app, signing in, loading Calendar, Tasks and
Contacts, and returning to the dashboard. Discard the capture if any native
sync was active or pending. An accepted
capture must show at least one app-UID request to each of `server.silentsuite.io`
and `api.silentsuite.io` and zero to any other host. The request filter checks
the first address. The page policy handles redirects. The capture establishes
which hosts were observed during that run.

If a rollback build removes the bundle, retain the profile ledger and sweeper.
The app clears consent and keeps previous web app data available for explicit
recovery in a later build. It continues retrying deletions already requested.

## Play Console artifacts

Native inventory of the release AAB, for arm64-v8a, armeabi-v7a, x86, and
x86_64:

- `libetebase_android.so` — from the local Etebase 2.3.2 16 KB AAR built by
  `android/scripts/build-etebase-client-16kb.sh`, which rebuilds all four
  copies from etebase-rs with the chunk-index fix (etebase-rs #52) and the
  collection MAC binding the app's collection key pins use. They retain
  symbol tables; the symbol ZIP below holds the two 64-bit ones.
- `libconscrypt_jni.so` — from Conscrypt 2.9.0 and its recorded BoringSSL
  revision, rebuilt by `android/scripts/build-conscrypt-android-r28.sh` with
  NDK r28 and the explicit 16 KB max/common-page-size linker flags. All copies
  remain pre-stripped.

The credential-free `conscrypt-r28` job builds that AAR once and every app job
downloads the same run-scoped artifact. The AAR and final release APK/AAB are
checked for both 16 KB ELF `LOAD` alignment and a Conscrypt
`.note.android.ident` value of NDK r28 or newer. The Android signing-boundary
guard digest-binds the producer job and source-build script.

Because pre-stripped dependencies carry no extractable debug metadata, the
CI workflow packages the symbol ZIP manually via
`android/scripts/package-native-debug-symbols.py`, extracting only the two
64-bit Etebase libraries (`arm64-v8a/libetebase_android.so` and
`x86_64/libetebase_android.so`) from the same rebuilt AAR that feeds the build.
Each selected ELF is validated to have a real `.symtab` via `readelf` (fail-
closed). The ZIP is written atomically with deterministic entry ordering,
timestamps, and permissions.

Do not expect or claim symbols for the stripped Conscrypt payloads or for the
32-bit Etebase copies, which the ZIP leaves out. The job fails closed if the
ZIP is missing, malformed, or missing those required entries, or if any
symbol-bearing entry's bytes do not match the byte-identical copy packaged in
the AAB (SHA-256 comparison).

When the Google Play publication lane is on (`runbooks/play-automation.md`),
it performs steps 1 and 2 below; steps 3 and 4 remain manual checks.

For every Play Console release, the operator must:

1. Download from the same draft GitHub release, for the same tag:
   `silentsuite-android-<tag>.aab` and
   `silentsuite-android-<tag>-native-debug-symbols.zip`. Verify each against
   its `.sha256` sidecar before upload.
2. Upload the AAB and the native debug-symbol ZIP together to the same Play
   Console release: after uploading the AAB, attach the ZIP as that version's
   native debug symbols (or via App bundle explorer → select that version →
   Downloads → native debug symbols).
3. Confirm Play Console accepted the symbols: the release page must show no
   missing-native-debug-symbols warning for that version code after upload.
   CI cannot verify Play Console state — this acceptance check is a manual
   release gate.
4. Confirm Play Console no longer shows the Conscrypt old-NDK compatibility warning
   for 16 KB-page devices. Treat the warning as a failed release gate even when
   Play accepted the AAB and its debug symbols.

Never upload an AAB and a symbol ZIP from different tags or workflow runs; the
symbol ZIP is validated only against the AAB built in the same job.

### Bundled web app rollback

A rollback that removes the calendar screen or its bundle must keep the profile
ledger and startup reconciliation for at least one release. Startup turns open
profiles into kept data and clears the per-account opt-in. Only profiles whose
deletion the user already confirmed are deleted. A build with the bundle can
offer the kept data again under Settings → Account → Experimental.
