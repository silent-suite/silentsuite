#!/usr/bin/env bash
set -euo pipefail

# Run the tests etebase-rs-chunk-index.patch adds to etebase-rs, on the host,
# against the patched source and the locked dependency versions that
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
ETEBASE_RS_PATCH="$SCRIPT_DIR/etebase-rs-chunk-index.patch"
PATCH_SECTION='[patch."https://github.com/etesync/etebase-rs"]'
EXPECTED_TESTS=4

if ! grep -qxF "$PATCH_SECTION" "$ETEBASE_SOURCE/Cargo.toml" 2>/dev/null; then
  ss_die "no patched etebase-rs build in $ETEBASE_SOURCE; run build-etebase-client-16kb.sh first"
fi
if ! grep -qxF "etebase = { path = \"$ETEBASE_RS_SOURCE\" }" "$ETEBASE_SOURCE/Cargo.toml"; then
  ss_die "$ETEBASE_SOURCE/Cargo.toml does not point etebase-rs at $ETEBASE_RS_SOURCE"
fi

# The checkout must be the pinned revision with exactly this patch applied, so
# that a stale or edited workspace cannot pass for the one the build used.
pins="$(grep -cE '^ETEBASE_RS_EXPECTED_COMMIT="[0-9a-f]{40}"$' "$SCRIPT_DIR/build-etebase-client-16kb.sh" || true)"
[[ "$pins" == 1 ]] || ss_die "expected one ETEBASE_RS_EXPECTED_COMMIT in build-etebase-client-16kb.sh, found $pins"
expected_commit="$(sed -nE 's/^ETEBASE_RS_EXPECTED_COMMIT="([0-9a-f]{40})"$/\1/p' "$SCRIPT_DIR/build-etebase-client-16kb.sh")"
actual_commit="$(git -C "$ETEBASE_RS_SOURCE" rev-parse HEAD)"
[[ "$actual_commit" == "$expected_commit" ]] \
  || ss_die "$ETEBASE_RS_SOURCE is at $actual_commit, expected $expected_commit"
changed="$(git -C "$ETEBASE_RS_SOURCE" status --porcelain --untracked-files=all)"
[[ "$changed" == " M src/encrypted_models.rs" ]] \
  || ss_die "$ETEBASE_RS_SOURCE has changes other than the patch: $changed"
git -C "$ETEBASE_RS_SOURCE" apply --reverse --check "$ETEBASE_RS_PATCH" \
  || ss_die "$ETEBASE_RS_SOURCE does not carry $ETEBASE_RS_PATCH as it is now"
# The patch names the full blob of the file it produces, so the file must be
# exactly that, with no edit outside the patch's hunks either.
patched_blob="$(sed -nE 's/^index [0-9a-f]{40}\.\.([0-9a-f]{40}) 100644$/\1/p' "$ETEBASE_RS_PATCH")"
[[ "$patched_blob" =~ ^[0-9a-f]{40}$ ]] || ss_die "expected one full index line in $ETEBASE_RS_PATCH"
actual_blob="$(git -C "$ETEBASE_RS_SOURCE" hash-object src/encrypted_models.rs)"
[[ "$actual_blob" == "$patched_blob" ]] \
  || ss_die "src/encrypted_models.rs in $ETEBASE_RS_SOURCE is $actual_blob, not the patched $patched_blob"

cd "$ETEBASE_SOURCE"
log="$(mktemp)"
trap 'rm -f "$log"' EXIT
cargo "+$SILENTSUITE_RELEASE_RUST_TOOLCHAIN" test --locked -p etebase --lib chunk_index_tests 2>&1 | tee "$log"

# A test filter that matches nothing still passes, so the count is checked too.
if ! grep -q "^test result: ok\. $EXPECTED_TESTS passed; 0 failed" "$log"; then
  ss_die "expected the patch's $EXPECTED_TESTS chunk_index_tests to run and pass"
fi
