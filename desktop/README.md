# SilentSuite desktop

This Electron app runs the SilentSuite web export from `silentsuite-desktop://app`. The app uses the system's HTTPS trust and proxy settings for sync and subscription checks. Sign-up and account changes open in the system browser. Using the browser keeps one signup and payment flow to maintain across desktop and web.

## Build and run

Use Node.js 22.23.5 and the pnpm version pinned at the repository root. From the root, run:

```sh
pnpm --filter @silentsuite/web... install --frozen-lockfile
npm ci --prefix desktop
node desktop/node_modules/electron/install.js
node desktop/build-bundle.mjs production desktop/bundle
npm --prefix desktop start
```

Choose an empty output directory when rebuilding. Set `SS_DESKTOP_BUNDLE` to an absolute path to launch from a different bundle directory. The Linux Electron distribution needs a working Chromium sandbox. On GitHub-hosted Linux the workflow configures its bundled SUID helper.

Electron 45.5.0 is pinned because it was the newest 45.x stable version with several days of release history when the desktop tests were prepared. [Electron release history](https://releases.electronjs.org/release/v45.5.0)

On Linux, the system HTTPS proxy carried both sync and Billing traffic in the fixture suite. PAC is a known gap on Electron 45.5.0. Chromium logged a Mojo deserialization error after loading the PAC file, and renderer API requests fell back to a direct connection. A separate session-level PAC test failed the API requests outright after the same resolver error. The PAC test checks that API traffic actually reaches the proxy.

## Run the fixture tests

The [desktop workflow](../.github/workflows/desktop.yml) runs the same fixture suite on Linux, Windows and macOS. It builds with local sync and Billing endpoints, starts two TLS sync fixtures and a Billing fixture, and runs an HTTPS baseline in Chromium. It publishes only pass/fail JSON and a screenshot of a synthetic calendar.

To run locally, install the pinned desktop dependencies and Chromium with `node desktop/node_modules/playwright-core/cli.js install chromium --no-shell`. Set `RUNNER_TEMP` to a scratch directory with these inputs:

- `desktop-bundle`, built with `node desktop/build-bundle.mjs fixture "$RUNNER_TEMP/desktop-bundle"`
- `desktop-venv`, a Python 3.12 virtual environment with the server dependencies installed
- `desktop-ca`, created with `bash desktop/test/fixtures/make-certs.sh "$RUNNER_TEMP/desktop-ca"`

Use the workflow's runner instructions for fixture TLS trust and hostname resolution. On Linux, resolve the fixture hostnames inside a private mount namespace or a disposable VM, use its scratch NSS profile, and run `xvfb-run -a npm --prefix desktop test`. The suite leaves the raw results in the scratch workspace and the two CI files in `desktop-evidence`. To measure a production bundle with the Linux Electron runtime, run `python3 desktop/test/measure-size.py desktop/node_modules/electron/dist desktop/bundle`.

## License

SilentSuite desktop is licensed under the GNU Affero General Public License, version 3 only (`AGPL-3.0-only`). See the [repository license](../LICENSE). The bundle also carries the Inter font's license.
