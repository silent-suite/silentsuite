#!/usr/bin/env bash
set -euo pipefail

if [[ "$(id -u)" == 0 ]]; then
  echo "Run the bundle build as an unprivileged user." >&2
  exit 1
fi

# Next's generated entry modules can depend on the absolute workspace path.
# Reserve a fresh root before copying the workspace and installing dependencies.
source_root="$(pwd -P)"
test -z "$(git rev-parse --show-prefix)"
build_root=/tmp/silentsuite-reproducible-web-build
mkdir -m 700 "$build_root"
trap 'rm -rf -- "$build_root"' EXIT
tools_dir="$build_root/tools"
mkdir "$tools_dir" "$build_root/source"
git ls-files -z -- LICENSE .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml apps packages patches \
  | tar -c --null -T - \
  | tar -xf - -C "$build_root/source"
cd "$build_root/source"
printf 'Building web bundle in %s\n' "$PWD"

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
pnpm install --frozen-lockfile --store-dir "$build_root/store"
node apps/web/android-bundle/build.mjs
node apps/web/android-bundle/verify.mjs

bundle_dist="$source_root/apps/web/android-bundle/dist"
mkdir -p "$bundle_dist"
rm -rf -- "$bundle_dist/webapp"
cp -a apps/web/android-bundle/dist/webapp "$bundle_dist/"
sha256sum "$bundle_dist/webapp/manifest.json"
