<div align="center">

<img src="./.github/assets/logo-shield.svg" alt="SilentSuite arrows mark" width="82" />

# silentsuite.io

**Your calendar, tasks, and contacts. Private by design.**

Open-source, zero-knowledge sync. Plaintext stays off the server; encryption keys stay on trusted devices.

[![Release](https://img.shields.io/github/v/release/silentsuite-io/silentsuite?logo=github&label=release)](https://github.com/silentsuite-io/silentsuite/releases/latest)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-0A1018.svg)](./LICENSE)
[![Stars](https://img.shields.io/github/stars/silentsuite-io/silentsuite?style=flat&logo=github)](https://github.com/silentsuite-io/silentsuite/stargazers)

[Website](https://silentsuite.io) · [Web app](https://app.silentsuite.io) · [Documentation](https://docs.silentsuite.io) · [Latest release](https://github.com/silentsuite-io/silentsuite/releases/latest) · [Roadmap](./ROADMAP.md)

</div>

> [!NOTE]
> SilentSuite has moved from the `silent-suite` personal account to the **silentsuite-io** organization: [github.com/silentsuite-io/silentsuite](https://github.com/silentsuite-io/silentsuite). Old links and clones redirect automatically.

<div align="center">

<br />

<a href="https://silentsuite.io">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/product-showcase-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./.github/assets/product-showcase-light.png" />
    <img src="./.github/assets/product-showcase-light.png" alt="SilentSuite calendar on a laptop and phone" width="100%" />
  </picture>
</a>

<br />

[**Get started for free**](https://app.silentsuite.io/signup) · [Get SilentSuite for Android](https://docs.silentsuite.io/user-guide/apps/android) · [Download the Bridge](https://github.com/silentsuite-io/silentsuite/releases/latest) · [Self-host](#self-host) · [Read the security model](https://silentsuite.io/security)

7 days without a card, or 30 days with a card. No charge during the trial.

</div>

---

## Private sync without a readable cloud copy

SilentSuite encrypts calendar events, contacts, tasks, and notes on your device before syncing them. The hosted server stores ciphertext and does not receive the keys needed to read record contents.

| Surface | What works today |
|---|---|
| **Web** | Calendar, contact, and task management, plus experimental Markdown notes, in the hosted web app |
| **Android** | Sync through Android's calendar, contacts, and task providers, plus experimental Markdown notes in the app |
| **Desktop** | Local CalDAV/CardDAV Bridge for compatible calendar and address-book apps |
| **Self-hosting** | Open-source server deployment on infrastructure you control |
| **iOS** | Not supported yet. A native app is planned, but its scope and timing haven't been decided. EteSync for iOS is not a supported or working SilentSuite client |

Built on the open [Etebase protocol](https://www.etebase.com/) and the EteSync open-source lineage.

## Why these records deserve privacy

Calendars expose where you will be. Contacts map your relationships. Tasks reveal what you plan to do next. Conventional sync providers may be able to read those records after they reach the server.

SilentSuite takes a different approach:

- **Zero-knowledge record storage:** calendar, contact, and task contents reach the server as ciphertext.
- **Keys on trusted devices:** encryption and decryption happen client-side.
- **Open source:** inspect the server, web app, Android adapter, Bridge, and self-hosting code.
- **Practical exit paths:** export your data, use standard clients through the Bridge, or self-host.
- **No advertising model:** paid hosting funds the service rather than private-data monetisation.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/encryption-flow-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./.github/assets/encryption-flow-light.png" />
  <img src="./.github/assets/encryption-flow-light.png" alt="Readable calendar, task, and contact data is encrypted before reaching the server and decrypted on another trusted device" width="100%" />
</picture>

1. A trusted client derives and uses encryption keys locally.
2. Calendar, contact, and task records are encrypted before upload.
3. The sync server stores and distributes encrypted blobs.
4. Another trusted client downloads and decrypts the records locally.

By default the local Bridge serves plaintext DAV only on `localhost`; you can opt in to a [private-network listener](https://docs.silentsuite.io/user-guide/apps/dav-bridge). It sends encrypted records upstream. Hosted operation still requires account, billing, storage-size, sync-timing, IP-level, and other operational metadata. Event titles, contact fields, task contents, notes, descriptions, locations, and reminders remain encrypted.

Cryptographic building blocks include XChaCha20-Poly1305, Argon2id, libsodium, and the Etebase protocol.

## Beta status

See the [latest public beta release](https://github.com/silentsuite-io/silentsuite/releases/latest) for current Android and Bridge binaries, checksums, and release notes.

| Status | Details |
|---|---|
| **Available now** | Hosted web app, self-hosting, Google Play, F-Droid, Obtainium, Zapstore, signed Android APK, desktop Bridge binaries, import/export, and GitHub Releases |
| **In progress** | Broader Android testing and more DAV compatibility reports |
| **Not in this beta** | Native iOS app, push notifications, encrypted notes in the desktop Bridge, and OAuth-based Google/iCloud import |

The source is public for inspection, but SilentSuite has not yet completed an independent third-party security audit. See the [security page](https://silentsuite.io/security) for the threat model, limitations, and disclosure route.

## Get started

### Hosted service

[Create your account](https://app.silentsuite.io/signup) and choose either a 7-day no-card trial (no automatic charge) or a 30-day card-backed trial. New hosted billing is annual only: Early Adopter access is €36 annually (€3 per month, billed annually), and future Standard access is €48 annually (€4 per month, billed annually). The exact annual charge date and cancellation deadline appear in Billing; cancel before that deadline to avoid the charge. Card and prepaid Bitcoin annual payments include a 30-day refund promise. Self-hosting remains free with every feature unlocked.

### Android and desktop Bridge

Install SilentSuite for Android through [Google Play](https://play.google.com/store/apps/details?id=io.silentsuite.android), [F-Droid](https://f-droid.org/packages/io.silentsuite.android), Obtainium, Zapstore, or a
signed APK. The [Android installation guide](https://docs.silentsuite.io/user-guide/apps/android)
explains each channel and its update behavior.

Featured on [PrivacyTools.io](https://privacytools.io/app/silentsuite) and [AlternativeTo](https://alternativeto.net/software/silentsuite/). Listed in [F-Droid](https://f-droid.org/packages/io.silentsuite.android/), [android-foss](https://github.com/offa/android-foss#-synchronisation), [Awesome Android Apps](https://github.com/fiedri/awesome-android-apps/blob/main/content/ALL_APPS.md) and [IzzyOnDroid's calendar and contact sync list](https://android.izzysoft.de/applists/category/named/office_calendar_sync?lang=en). Works with [Tasks.org](https://github.com/tasks/tasks/blob/main/CHANGELOG.md) and [KashCal](https://github.com/KashCal/KashCal#device-calendar).

Download Bridge binaries and signed Android APKs with checksums from
[GitHub Releases](https://github.com/silentsuite-io/silentsuite/releases/latest).

- [Android setup](https://docs.silentsuite.io/user-guide/apps/android)
- [DAV Bridge setup](https://docs.silentsuite.io/user-guide/apps/dav-bridge)

### Self-host

Install a published release with the installer:

```bash
curl -fsSL https://raw.githubusercontent.com/silentsuite-io/silentsuite/main/self-host/install.sh | bash
```

It verifies the release bundle and the server image, then writes `.env` (with the verified image digest) and `etebase-server.ini` before it starts anything. A plain clone has neither file, so `docker compose up` in `self-host/` will not start the stack on its own.

Next steps, including the reverse proxy: [Quick Start](https://docs.silentsuite.io/self-hosting/quick-start). Full guide: [Self-host SilentSuite](https://docs.silentsuite.io/self-hosting/)

## Help test and contribute

Useful contributions include:

- Android testing across device models and Android versions
- Bridge compatibility reports for Thunderbird, Apple Calendar, Evolution, GNOME Calendar, and other DAV clients
- Fresh-server self-hosting verification
- Translation proposals reviewed by fluent human speakers
- Documentation and privacy-claim review

Browse the open [good first issues](https://github.com/silentsuite-io/silentsuite/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22good%20first%20issue%22), read the [contributing guide](./CONTRIBUTING.md), or open a [GitHub issue](https://github.com/silentsuite-io/silentsuite/issues).

Do not include passwords, recovery material, private calendar/contact data, or other secrets in reports. Send security disclosures to <security@silentsuite.io> rather than opening a public issue. See the [security policy](./SECURITY.md).

### Contributors

Thanks to everyone helping build SilentSuite, from code and translations to testing and documentation.

<a href="https://github.com/silentsuite-io/silentsuite/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=silentsuite-io/silentsuite" alt="GitHub contributors to SilentSuite" />
</a>

[Meet the code contributors](https://github.com/silentsuite-io/silentsuite/graphs/contributors) · [Find a way to contribute](./CONTRIBUTING.md)

### Stargazers

If SilentSuite is useful to you, a star helps others discover the project.

<a href="https://www.star-history.com/#silentsuite-io/silentsuite&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=silentsuite-io/silentsuite&amp;type=Date&amp;theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=silentsuite-io/silentsuite&amp;type=Date" />
    <img src="https://api.star-history.com/svg?repos=silentsuite-io/silentsuite&amp;type=Date" alt="SilentSuite GitHub stars over time" width="100%" />
  </picture>
</a>

[See everyone who starred SilentSuite](https://github.com/silentsuite-io/silentsuite/stargazers)

## Documentation

- [User guide](https://docs.silentsuite.io/user-guide/)
- [Self-hosting](https://docs.silentsuite.io/self-hosting/)
- [Roadmap](./ROADMAP.md)
- [Contributing](./CONTRIBUTING.md)
- [Translating SilentSuite](./TRANSLATING.md)
- [Security model](https://silentsuite.io/security)
- [Hosted documentation](https://docs.silentsuite.io)

<details>
<summary><strong>Developer information</strong></summary>

### Run locally

```bash
git clone https://github.com/silentsuite-io/silentsuite.git
cd silentsuite
pnpm install
pnpm dev
```

The Etebase sync server, CalDAV/CardDAV Bridge, and Android adapter have separate setup requirements. See the [Development Setup guide](./apps/docs/contributing/dev-setup.md) for the complete development environment.

### Repository map

| Path | Purpose |
|---|---|
| [`apps/web/`](./apps/web/) | Hosted web client |
| [`apps/docs/`](./apps/docs/) | Documentation site |
| [`packages/`](./packages/) | Shared TypeScript packages |
| [`server/`](./server/) | Etebase sync server |
| [`bridge/`](./bridge/) | Local CalDAV/CardDAV Bridge |
| [`android/`](./android/) | Android sync adapter |
| [`self-host/`](./self-host/) | Docker self-hosting setup |
| [`docs/`](./docs/) | Project documentation |

The marketing site and hosted billing/accounts API live separately and have no cryptographic responsibilities.

</details>

## License

SilentSuite is a multi-license repository:

- **Server, web client, self-host, and documentation** ([`server/`](./server/), [`apps/web/`](./apps/web/), [`self-host/`](./self-host/), and the docs tree): [AGPL-3.0-only](./LICENSE).
- **Bridge** ([`bridge/`](./bridge/)): see [`bridge/LICENSE`](./bridge/LICENSE) (GNU AGPL v3 or later).
- **Android sync adapter** ([`android/`](./android/)): [GPL-3.0-only](./android/LICENSE), reflecting its Android/EteSync/DAVx5/bitfire lineage.
- A subtree may include a `LICENSE` statement of its own; see that file for the applicable terms for the subtree.

[Third-party logo notices](./apps/docs/app-logo-notices.md)

<div align="center">

[**Star the repo to follow beta releases and app-store updates**](https://github.com/silentsuite-io/silentsuite/stargazers)

</div>
