#!/usr/bin/env bash
# Run from the checkout root. F-Droid runs its recipe as the build user.
set -euo pipefail

if [[ $# != 0 || "$EUID" == 0 ]]; then
  echo 'Run the web bundle build as an unprivileged user with no arguments.' >&2
  exit 1
fi
source "$(dirname "${BASH_SOURCE[0]}")/web-bundle-inputs.sh"

# The directory is both the reproducible workspace and the lock. mkdir
# rejects any existing path, including one left by an interrupted build or a
# symlink. The sticky /tmp and mode 0700 keep other users out of our workspace.
build_root=/tmp/silentsuite-reproducible-web-build
mkdir -m 700 -- "$build_root" || {
  echo "Cannot reserve $build_root; it may be in use or left by another build." >&2
  exit 1
}
staging=''
cleanup() {
  if [[ -n "$staging" ]]; then rm -rf -- "$staging"; fi
  rm -rf -- "$build_root"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir "$build_root/source"
web_bundle_inputs | tar -c --no-recursion --null -T - | tar -xf - -C "$build_root/source"
cd "$build_root/source"
export SILENTSUITE_WEB_BUNDLE_INPUT_STAMP
SILENTSUITE_WEB_BUNDLE_INPUT_STAMP="$(web_bundle_input_stamp)"
node_bin="$(bash android/scripts/reproducible-build-contract.sh provision-node "$build_root/tools")"
export PATH="$node_bin:$PATH"
export CI=true LANG=C.UTF-8 LC_ALL=C.UTF-8 TZ=UTC
pnpm install --frozen-lockfile --store-dir "$build_root/store"
node apps/web/android-bundle/build.mjs
node apps/web/android-bundle/verify.mjs

dist="$bundle_source_root/apps/web/android-bundle/dist"
mkdir -p -- "$dist"
staging="$(mktemp -d "$dist/.webapp.XXXXXXXX")"
cp -a apps/web/android-bundle/dist/webapp "$staging/"
rm -rf -- "$dist/webapp"
mv -T -- "$staging/webapp" "$dist/webapp"
sha256sum "$dist/webapp/manifest.json"
