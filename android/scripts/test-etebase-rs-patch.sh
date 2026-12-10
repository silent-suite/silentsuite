#!/usr/bin/env bash
set -euo pipefail

# Run the tests the etebase-rs patches add to etebase-rs, on the host, against
# the patched source and the locked dependency versions that
# build-etebase-client-16kb.sh just built the Android libraries from. Run it
# after that script, in the same canonical workspace.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT_DIR="$ROOT_DIR/scripts"
# shellcheck source=android/scripts/reproducible-build-contract.sh
source "$SCRIPT_DIR/reproducible-build-contract.sh"
ss_require_clean_toolchain_env
ss_canonical_rust_env

ETEBASE_SOURCE="$SILENTSUITE_REPRODUCIBLE_ROOT/etebase/etebase-java"
ETEBASE_RS_SOURCE="$SILENTSUITE_REPRODUCIBLE_ROOT/etebase/etebase-rs"
# In the order the build applies them.
ETEBASE_RS_PATCHES=("$SCRIPT_DIR/etebase-rs-chunk-index.patch" "$SCRIPT_DIR/etebase-rs-collection-mac.patch")
PATCH_SECTION='[patch."https://github.com/etesync/etebase-rs"]'

if ! grep -qxF "$PATCH_SECTION" "$ETEBASE_SOURCE/Cargo.toml" 2>/dev/null; then
  ss_die "no patched etebase-rs build in $ETEBASE_SOURCE; run build-etebase-client-16kb.sh first"
fi
if ! grep -qxF "etebase = { path = \"$ETEBASE_RS_SOURCE\" }" "$ETEBASE_SOURCE/Cargo.toml"; then
  ss_die "$ETEBASE_SOURCE/Cargo.toml does not point etebase-rs at $ETEBASE_RS_SOURCE"
fi

# The checkout must be the pinned revision with exactly these patches applied,
# so that a stale or edited workspace cannot pass for the one the build used.
pins="$(grep -cE '^ETEBASE_RS_EXPECTED_COMMIT="[0-9a-f]{40}"$' "$SCRIPT_DIR/build-etebase-client-16kb.sh" || true)"
[[ "$pins" == 1 ]] || ss_die "expected one ETEBASE_RS_EXPECTED_COMMIT in build-etebase-client-16kb.sh, found $pins"
expected_commit="$(sed -nE 's/^ETEBASE_RS_EXPECTED_COMMIT="([0-9a-f]{40})"$/\1/p' "$SCRIPT_DIR/build-etebase-client-16kb.sh")"
actual_commit="$(git -C "$ETEBASE_RS_SOURCE" rev-parse HEAD)"
[[ "$actual_commit" == "$expected_commit" ]] \
  || ss_die "$ETEBASE_RS_SOURCE is at $actual_commit, expected $expected_commit"
changed="$(git -C "$ETEBASE_RS_SOURCE" status --porcelain --untracked-files=all)"
[[ "$changed" == $' M src/encrypted_models.rs\n M src/service.rs' ]] \
  || ss_die "$ETEBASE_RS_SOURCE has changes other than the patches: $changed"

expected="$(mktemp -d)"
log="$(mktemp)"
trap 'rm -rf "$expected" "$log"' EXIT
# The pinned source with the patches applied in order, outside any repository,
# must be exactly what was built, with no edit outside the patches' hunks.
git -C "$ETEBASE_RS_SOURCE" archive "$expected_commit" src | tar -x -C "$expected"
for patch in "${ETEBASE_RS_PATCHES[@]}"; do
  (cd "$expected" && git apply "$patch") || ss_die "$patch does not apply in order to $expected_commit"
done
diff -r "$expected/src" "$ETEBASE_RS_SOURCE/src" >/dev/null \
  || ss_die "$ETEBASE_RS_SOURCE/src is not $expected_commit with exactly the patches applied"

cd "$ETEBASE_SOURCE"

# A test filter that matches nothing still passes, so the count is checked too.
run_patch_tests() {
  local filter="$1" expected_tests="$2"
  cargo "+$SILENTSUITE_RELEASE_RUST_TOOLCHAIN" test --locked -p etebase --lib "$filter" 2>&1 | tee "$log"
  if ! grep -q "^test result: ok\. $expected_tests passed; 0 failed" "$log"; then
    ss_die "expected the patch's $expected_tests $filter to run and pass"
  fi
}

run_patch_tests chunk_index_tests 4
run_patch_tests collection_mac_tests 2
