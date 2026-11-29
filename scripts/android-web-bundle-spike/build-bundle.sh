#!/usr/bin/env bash
set -euo pipefail

if [[ "$(id -u)" == 0 ]]; then
  echo "Run the bundle build as an unprivileged user." >&2
  exit 1
fi

tools_dir="$(mktemp -d)"
trap 'rm -rf "$tools_dir"' EXIT

node_version=22.23.5
node_tarball="node-v${node_version}-linux-x64.tar.xz"
curl --fail --silent --show-error --location --retry 3 \
  "https://nodejs.org/dist/v${node_version}/$node_tarball" -o "$tools_dir/$node_tarball"
printf '%s  %s\n' cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8 \
  "$tools_dir/$node_tarball" | sha256sum --check --strict
tar -xJf "$tools_dir/$node_tarball" -C "$tools_dir"
node_bin="$tools_dir/${node_tarball%.tar.xz}/bin"
export PATH="$node_bin:$PATH"
test "$(node --version)" = "v$node_version"

pnpm_release="$(node -p 'require("./package.json").packageManager')"
test "$pnpm_release" = pnpm@10.34.9
curl --fail --silent --show-error --location --retry 3 \
  "https://registry.npmjs.org/pnpm/-/pnpm-${pnpm_release#pnpm@}.tgz" -o "$tools_dir/pnpm.tgz"
printf '%s  %s\n' 7e8a946108e7baab119e51d27c24d6178b46545422643dbc91e34e2f1ee32e0f \
  "$tools_dir/pnpm.tgz" | sha256sum --check --strict
tar -xzf "$tools_dir/pnpm.tgz" -C "$tools_dir"
ln -s "$tools_dir/package/bin/pnpm.cjs" "$node_bin/pnpm"
test "$(pnpm --version)" = "${pnpm_release#pnpm@}"

# All three builds start with a new store and use the same workspace lockfile.
export CI=true LANG=C.UTF-8 LC_ALL=C.UTF-8 TZ=UTC
pnpm install --frozen-lockfile --store-dir "$tools_dir/store"
node apps/web/android-bundle/build.mjs
node apps/web/android-bundle/verify.mjs
sha256sum apps/web/android-bundle/dist/webapp/manifest.json
