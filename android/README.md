<p align="center">
  <img width="120" src="app/src/main/res/mipmap/ic_launcher.png" />
  <h1 align="center">SilentSuite - Secure Data Sync</h1>
</p>

Secure, end-to-end encrypted, and privacy respecting sync for your contacts, calendars and tasks (Android client).

Since v0.5.16-beta the app requires **Android 10 (API 29) or newer**. Android 9
and older devices can stay on v0.5.15-beta, the last release that supports them,
but cannot install later updates. Existing installations are not disabled.

![GitHub tag](https://img.shields.io/github/tag/silentsuite-io/silentsuite.svg)

# Overview

Please see the [SilentSuite website](https://silentsuite.io) for more information.

The Android sync adapter is licensed under [GPL-3.0-only](LICENSE), reflecting its Android/EteSync/DAVx5/bitfire lineage. The rest of the SilentSuite repository (server, web, self-host, and documentation) is licensed separately under AGPL-3.0-only; the Bridge has its own bridge/LICENSE terms (GNU AGPL v3 or later). F-Droid reviewers and downstream packagers should identify the Android package as GPL-3.0-only per this license file.

Based on [EteSync for Android](https://github.com/etesync/android) by Ricki Hirner / bitfire web engineering and Tom Hacohen. See [NOTICE](NOTICE) for full attribution.

# Building

The vendored libraries (`cert4android`, `ical4android`, `vcard4android`) are plain
directories in this repository and build as subprojects of `android/`, so a normal clone is enough.

1. Clone the repo: `git clone https://github.com/silentsuite-io/silentsuite`
2. Change to the directory `cd silentsuite/android`
3. Open with Android studio or build with gradle:
  1. Android studio (easier): `android-studio .`
  2. Gradle: `./gradlew assembleDebug`

To update the code to the latest version, run: `git pull --rebase`


Third Party Code
================

SilentSuite's source code was originally based on [EteSync for Android](https://github.com/etesync/android), which was itself based on [DAVdroid](https://www.davx5.com).

This project relies on many great third party libraries. Please take a look at the
app's about menu for more information about them and their licenses.
