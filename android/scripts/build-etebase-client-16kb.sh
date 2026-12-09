#!/usr/bin/env bash
set -euo pipefail

# Rebuild Etebase Android 2.3.2 native libraries with 16 KB ELF LOAD
# segment alignment, then repack the upstream Maven AAR as a local drop-in
# artifact for SilentSuite Android builds.
#
# The libraries also have to come out byte-identical when F-Droid rebuilds them
# on its own machine. Three things previously prevented that and are pinned or
# normalised here:
#
#   * a moving `stable` toolchain. The Rust release is pinned by the contract,
#     installed by this script rather than inherited from the runner.
#   * CARGO_HOME, OUT_DIR and $HOME paths compiled into the library through
#     file!() and the cc crate. --remap-path-prefix and -ffile-prefix-map
#     rewrite them onto the contract's virtual root.
#   * ThinLTO module identifiers, which LLVM derives from the real object-file
#     paths and no flag rewrites. Cargo therefore runs at the contract's fixed
#     canonical root, so those paths are identical everywhere to begin with.
#
# A fourth cause is not a path at all. flapigen, the build-time JNI binding
# generator, keeps its find-class cache in a std HashMap, whose iteration order
# is seeded from OS randomness once per process. It emits JNI_OnLoad's
# FindClass calls and their global handles in that order, so every run produced
# a differently ordered java_glue.rs, a differently sized JNI_OnLoad and a
# different LLVM module hash in the promoted `.llvm.*` symbol names. The
# generator is therefore checked out at its pinned commit here and its cache is
# rewritten to a BTreeMap, so the generated bindings are ordered by class id.
#
# The libraries are also patched. etebase-rs, at the revision etebase-java
# pins, stores content with repeated chunks with a wrong chunk index list
# (etebase-rs #52). It is checked out here, etebase-rs-chunk-index.patch is
# applied, and the build is pointed at it the same way as at flapigen. Every
# ABI the app ships needs that fix, so all four libraries are rebuilt, not only
# the 64-bit ones the 16 KB requirement covers.
#
# Two more patches add CollectionCrypto.calculateMac, the MAC of a message under
# a collection's key, which the app uses to pin each collection key without the
# key leaving the library: etebase-rs-collection-mac.patch in etebase-rs and
# etebase-java-collection-mac.patch in the bindings. The repacked AAR keeps the
# upstream classes.jar, so the app carries the Java side of that one class.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT_DIR="$ROOT_DIR/scripts"
# shellcheck source=android/scripts/reproducible-build-contract.sh
source "$SCRIPT_DIR/reproducible-build-contract.sh"
ss_require_clean_toolchain_env

APP_LIBS_DIR="$ROOT_DIR/app/libs"
OUT_AAR="${OUT_AAR:-$APP_LIBS_DIR/client-2.3.2-16kb.aar}"
ETEBASE_REPO_URL="${ETEBASE_REPO_URL:-https://github.com/etesync/etebase-java.git}"
ETEBASE_REF="${ETEBASE_REF:-v2.3.2}"
ETEBASE_EXPECTED_COMMIT="${ETEBASE_EXPECTED_COMMIT:-365f7af82b5e2cb39ec59c9711fd11096ee127a7}"
BUILD_DIR="$(ss_reproducible_workspace etebase)"
ORIGINAL_AAR_URL="${ORIGINAL_AAR_URL:-https://repo1.maven.org/maven2/com/etebase/client/2.3.2/client-2.3.2.aar}"
ORIGINAL_AAR_SHA256="${ORIGINAL_AAR_SHA256:-1d1ff77036911852b74f18f2854f86a731766f58138f87e1ac151f641291ede3}"
ORIGINAL_AAR="$BUILD_DIR/client-2.3.2.aar"
FLAPIGEN_REPO_URL="${FLAPIGEN_REPO_URL:-https://github.com/tasn/flapigen-rs.git}"
# The exact revision the upstream Cargo.toml already pins as a build dependency.
FLAPIGEN_EXPECTED_COMMIT="d2fbb9bd8ecb4ead986c295bffcfe889d9f47e8c"
FLAPIGEN_SOURCE="$BUILD_DIR/flapigen-rs"
ETEBASE_RS_REPO_URL="${ETEBASE_RS_REPO_URL:-https://github.com/etesync/etebase-rs.git}"
# The exact revision the upstream Cargo.toml pins, and the fix applied to it.
ETEBASE_RS_EXPECTED_COMMIT="b3aad3e01fd602f3547e0af82d3bf1b5701b79a2"
ETEBASE_RS_PATCH="$SCRIPT_DIR/etebase-rs-chunk-index.patch"
ETEBASE_RS_PATCH_SHA256="944f15e52194592dfece1fc27864d7eaa1814604fd0d1f2d674123649b20cbd7"
ETEBASE_RS_MAC_PATCH="$SCRIPT_DIR/etebase-rs-collection-mac.patch"
ETEBASE_RS_MAC_PATCH_SHA256="24cdb0afc527e75192d9f408b30eed1f6e7cf96b8c0e1cf0555661241a4fd39a"
ETEBASE_JAVA_MAC_PATCH="$SCRIPT_DIR/etebase-java-collection-mac.patch"
ETEBASE_JAVA_MAC_PATCH_SHA256="449b64996e08016a600903442bf49b8b9c778487345f6da84c49824fd8319cce"
# The app's copy of the Java class etebase-java-collection-mac.patch generates.
APP_COLLECTION_CRYPTO="$ROOT_DIR/app/src/main/java/com/etebase/client/CollectionCrypto.java"
ETEBASE_RS_SOURCE="$BUILD_DIR/etebase-rs"
NATIVE_OUT="$BUILD_DIR/native"
ETEBASE_SOURCE="$BUILD_DIR/etebase-java"

# Google Play's 16 KB page-size requirement applies to 64-bit Android
# devices; the 32-bit libraries are rebuilt too so that they carry the
# etebase-rs fix. All four replace the upstream ones in the repacked AAR.
ABIS=(arm64-v8a armeabi-v7a x86 x86_64)
TARGETS=(aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android)
CLANGS=(aarch64-linux-android21-clang armv7a-linux-androideabi21-clang i686-linux-android21-clang x86_64-linux-android21-clang)

need_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "error: required command '$1' was not found" >&2
    exit 1
  fi
}

find_ndk() {
  if [[ -n "${ANDROID_NDK_HOME:-}" && -d "${ANDROID_NDK_HOME}" ]]; then
    printf '%s\n' "$ANDROID_NDK_HOME"
    return
  fi
  if [[ -n "${ANDROID_NDK_ROOT:-}" && -d "${ANDROID_NDK_ROOT}" ]]; then
    printf '%s\n' "$ANDROID_NDK_ROOT"
    return
  fi
  if [[ -n "${ANDROID_HOME:-}" && -d "${ANDROID_HOME}/ndk" ]]; then
    find "${ANDROID_HOME}/ndk" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -n 1
    return
  fi
  if [[ -n "${ANDROID_SDK_ROOT:-}" && -d "${ANDROID_SDK_ROOT}/ndk" ]]; then
    find "${ANDROID_SDK_ROOT}/ndk" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -n 1
    return
  fi
  echo "error: could not locate Android NDK; set ANDROID_NDK_HOME or ANDROID_HOME" >&2
  exit 1
}

require_sha256() {
  local actual
  actual="$(python3 -c 'import hashlib, sys; print(hashlib.sha256(open(sys.argv[1], "rb").read()).hexdigest())' "$1")"
  if [[ "$actual" != "$2" ]]; then
    echo "error: $1 sha256 $actual did not match expected $2" >&2
    exit 1
  fi
}

upper_target_env() {
  printf '%s' "$1" | tr '[:lower:]-' '[:upper:]_'
}

need_cmd git
need_cmd python3
need_cmd readelf
need_cmd cargo
need_cmd rustup

NDK_DIR="$(find_ndk)"
HOST_TAG="linux-x86_64"
TOOLCHAIN_BIN="$NDK_DIR/toolchains/llvm/prebuilt/$HOST_TAG/bin"
if [[ ! -d "$TOOLCHAIN_BIN" ]]; then
  echo "error: NDK LLVM toolchain not found at $TOOLCHAIN_BIN" >&2
  exit 1
fi

ss_canonical_rust_env

mkdir -p "$BUILD_DIR" "$NATIVE_OUT" "$APP_LIBS_DIR"
rm -rf "$ETEBASE_SOURCE" "$FLAPIGEN_SOURCE" "$ETEBASE_RS_SOURCE" "$NATIVE_OUT"
mkdir -p "$NATIVE_OUT"

printf 'Using NDK: %s\n' "$NDK_DIR"
if [[ -f "$NDK_DIR/source.properties" ]]; then
  sed -n 's/^Pkg.Revision *= */NDK revision: /p' "$NDK_DIR/source.properties"
fi

git clone --quiet --branch "$ETEBASE_REF" --depth 1 "$ETEBASE_REPO_URL" "$ETEBASE_SOURCE"
cd "$ETEBASE_SOURCE"
actual_commit="$(git rev-parse HEAD)"
if [[ "$actual_commit" != "$ETEBASE_EXPECTED_COMMIT" ]]; then
  echo "error: $ETEBASE_REF resolved to $actual_commit, expected $ETEBASE_EXPECTED_COMMIT" >&2
  exit 1
fi

ss_provision_rust_toolchain "${TARGETS[@]}"

git clone --quiet "$FLAPIGEN_REPO_URL" "$FLAPIGEN_SOURCE"
git -C "$FLAPIGEN_SOURCE" checkout --quiet --detach "$FLAPIGEN_EXPECTED_COMMIT"
flapigen_commit="$(git -C "$FLAPIGEN_SOURCE" rev-parse HEAD)"
if [[ "$flapigen_commit" != "$FLAPIGEN_EXPECTED_COMMIT" ]]; then
  echo "error: flapigen resolved to $flapigen_commit, expected $FLAPIGEN_EXPECTED_COMMIT" >&2
  exit 1
fi

# Order the generated JNI bindings, and point the build dependency at the
# ordered generator. Cargo.lock is edited in step with the patch — a path patch
# carries no source of its own — so the build still runs `--locked` and every
# other dependency stays at the revision upstream resolved.
python3 - "$FLAPIGEN_SOURCE" "$ETEBASE_SOURCE" "$FLAPIGEN_EXPECTED_COMMIT" <<'PY'
import pathlib
import sys

flapigen = pathlib.Path(sys.argv[1])
source = pathlib.Path(sys.argv[2])
commit = sys.argv[3]

find_cache = flapigen / "macroslib/src/java_jni/find_cache.rs"
text = find_cache.read_text(encoding="utf-8")
for old, new in (
    ("use std::collections::HashMap;", "use std::collections::BTreeMap;"),
    (
        "pub calls: HashMap<String, JniFindClass>,",
        "pub calls: BTreeMap<String, JniFindClass>,",
    ),
):
    if text.count(old) != 1:
        raise SystemExit(
            f"error: expected exactly one {old!r} in {find_cache}; flapigen's find-class "
            "cache has moved and its iteration order is no longer known to be ordered"
        )
    text = text.replace(old, new)
find_cache.write_text(text, encoding="utf-8")
if "HashMap" in text:
    raise SystemExit(f"error: {find_cache} still uses a randomly ordered HashMap")

manifest = source / "Cargo.toml"
manifest_text = manifest.read_text(encoding="utf-8")
dependency = (
    'flapigen = { git = "https://github.com/tasn/flapigen-rs", '
    f'rev = "{commit}" }}'
)
if manifest_text.count(dependency) != 1:
    raise SystemExit(f"error: expected exactly one pinned flapigen dependency {dependency!r}")
if "[patch." in manifest_text:
    raise SystemExit("error: the upstream manifest already patches a dependency source")
manifest.write_text(
    manifest_text
    + '\n[patch."https://github.com/tasn/flapigen-rs"]\n'
    + f'flapigen = {{ path = "{flapigen}/macroslib" }}\n',
    encoding="utf-8",
)

lock = source / "Cargo.lock"
lock_text = lock.read_text(encoding="utf-8")
locked_source = f'source = "git+https://github.com/tasn/flapigen-rs?rev={commit}#{commit}"\n'
if lock_text.count(locked_source) != 1:
    raise SystemExit(f"error: expected exactly one locked flapigen source {locked_source!r}")
lock.write_text(lock_text.replace(locked_source, ""), encoding="utf-8")
print(f"Ordered the flapigen JNI binding generator at {commit}")
PY

# Patch etebase-rs (etebase-rs #52) and point the dependency at the patched
# checkout, with Cargo.lock edited in step as for flapigen above. git apply
# changes nothing unless the whole patch applies to the pinned revision.
git clone --quiet "$ETEBASE_RS_REPO_URL" "$ETEBASE_RS_SOURCE"
git -C "$ETEBASE_RS_SOURCE" checkout --quiet --detach "$ETEBASE_RS_EXPECTED_COMMIT"
etebase_rs_commit="$(git -C "$ETEBASE_RS_SOURCE" rev-parse HEAD)"
if [[ "$etebase_rs_commit" != "$ETEBASE_RS_EXPECTED_COMMIT" ]]; then
  echo "error: etebase-rs resolved to $etebase_rs_commit, expected $ETEBASE_RS_EXPECTED_COMMIT" >&2
  exit 1
fi
etebase_rs_patch_sha256="$(python3 -c 'import hashlib, sys; print(hashlib.sha256(open(sys.argv[1], "rb").read()).hexdigest())' "$ETEBASE_RS_PATCH")"
if [[ "$etebase_rs_patch_sha256" != "$ETEBASE_RS_PATCH_SHA256" ]]; then
  echo "error: $ETEBASE_RS_PATCH sha256 $etebase_rs_patch_sha256 did not match expected $ETEBASE_RS_PATCH_SHA256" >&2
  exit 1
fi
git -C "$ETEBASE_RS_SOURCE" apply "$ETEBASE_RS_PATCH"
# Collection::calculate_mac, on top of the fix above, and its binding.
require_sha256 "$ETEBASE_RS_MAC_PATCH" "$ETEBASE_RS_MAC_PATCH_SHA256"
git -C "$ETEBASE_RS_SOURCE" apply "$ETEBASE_RS_MAC_PATCH"
require_sha256 "$ETEBASE_JAVA_MAC_PATCH" "$ETEBASE_JAVA_MAC_PATCH_SHA256"
git -C "$ETEBASE_SOURCE" apply "$ETEBASE_JAVA_MAC_PATCH"

python3 - "$ETEBASE_RS_SOURCE" "$ETEBASE_SOURCE" "$ETEBASE_RS_EXPECTED_COMMIT" <<'PY'
import pathlib
import sys

etebase_rs = pathlib.Path(sys.argv[1])
source = pathlib.Path(sys.argv[2])
commit = sys.argv[3]

manifest = source / "Cargo.toml"
manifest_text = manifest.read_text(encoding="utf-8")
dependency = (
    'etebase = { git = "https://github.com/etesync/etebase-rs", '
    f'rev = "{commit}", default-features = false }}'
)
if manifest_text.count(dependency) != 1:
    raise SystemExit(f"error: expected exactly one pinned etebase-rs dependency {dependency!r}")
section = '[patch."https://github.com/etesync/etebase-rs"]'
if section in manifest_text:
    raise SystemExit("error: the upstream manifest already patches etebase-rs")

lock = source / "Cargo.lock"
lock_text = lock.read_text(encoding="utf-8")
locked_source = f'source = "git+https://github.com/etesync/etebase-rs?rev={commit}#{commit}"\n'
if lock_text.count(locked_source) != 1:
    raise SystemExit(f"error: expected exactly one locked etebase-rs source {locked_source!r}")

# Both files are checked before either is written.
manifest.write_text(
    manifest_text + f'\n{section}\netebase = {{ path = "{etebase_rs}" }}\n',
    encoding="utf-8",
)
lock.write_text(lock_text.replace(locked_source, ""), encoding="utf-8")
print(f"Patched etebase-rs at {commit} (etebase-rs #52)")
PY

PREFIX_MAPS=()
while IFS= read -r pair; do
  [[ -n "$pair" ]] && PREFIX_MAPS+=("$pair")
done < <(ss_prefix_map_pairs "$NDK_DIR" "$CARGO_HOME" "$ETEBASE_SOURCE")

# NDK r28+ emits 16 KB-aligned Android shared libraries by default, but
# these flags keep the build correct if CI ever runs an older NDK. Android's
# 16 KB page-size guidance requires both flags for old NDK/linker versions.
#
# CARGO_ENCODED_RUSTFLAGS rather than RUSTFLAGS: the remapped paths are
# separator-sensitive, and the ASCII-unit-separator form cannot be re-split by
# a path that happens to contain a space.
RUST_FLAGS=(
  -C link-arg=-Wl,-z,max-page-size=16384
  -C link-arg=-Wl,-z,common-page-size=16384
)
CC_PREFIX_FLAGS=()
for pair in "${PREFIX_MAPS[@]}"; do
  CC_PREFIX_FLAGS+=("-ffile-prefix-map=$pair")
done
# rustc keeps the last matching remap rather than the first, so the contract's
# most-specific-first order is reversed for it and preserved for clang.
for (( index = ${#PREFIX_MAPS[@]} - 1; index >= 0; index-- )); do
  RUST_FLAGS+=("--remap-path-prefix=${PREFIX_MAPS[$index]}")
done
encoded=""
for flag in "${RUST_FLAGS[@]}"; do
  if [[ -z "$encoded" ]]; then
    encoded="$flag"
  else
    encoded="$encoded"$'\x1f'"$flag"
  fi
done
export CARGO_ENCODED_RUSTFLAGS="$encoded"

for i in "${!ABIS[@]}"; do
  abi="${ABIS[$i]}"
  target="${TARGETS[$i]}"
  clang="${CLANGS[$i]}"
  linker="$TOOLCHAIN_BIN/$clang"
  if [[ ! -x "$linker" ]]; then
    echo "error: missing NDK linker $linker" >&2
    exit 1
  fi

  export CC="$linker"
  env_name="CARGO_TARGET_$(upper_target_env "$target")_LINKER"
  export "$env_name=$linker"
  # The cc crate compiles the vendored C dependencies of the Etebase crate and
  # appends these to its own flags. It looks the variable up under the target
  # triple in both spellings; the hyphenated one is not a shell identifier, so
  # the whole set is passed through `env` rather than exported.
  target_underscored="$(printf '%s' "$target" | tr '-' '_')"
  # The cc crate the upstream lockfile pins (1.0.58) knows the NDK's clang
  # wrappers only by their r21 names, such as armv7a-linux-androideabi16-clang.
  # For the r28 32-bit wrappers it adds its own --target without an API level,
  # which replaces the wrapper's and leaves the C dependencies without API
  # level 21 (libsodium's configure then cannot link). These flags come after
  # the crate's own, so the wrapper's target wins again; for the 64-bit
  # wrappers it repeats what they already pass.
  clang_target="--target=${clang%-clang}"

  echo "Building Etebase native library for $abi ($target)"
  env \
    "CFLAGS_$target=${CC_PREFIX_FLAGS[*]} $clang_target" \
    "CFLAGS_$target_underscored=${CC_PREFIX_FLAGS[*]} $clang_target" \
    "TARGET_CFLAGS=${CC_PREFIX_FLAGS[*]} $clang_target" \
    cargo "+$SILENTSUITE_RELEASE_RUST_TOOLCHAIN" build --target "$target" --release --locked

  built="target/$target/release/libetebase_android.so"
  if [[ ! -f "$built" ]]; then
    echo "error: expected native library was not produced: $built" >&2
    exit 1
  fi
  mkdir -p "$NATIVE_OUT/jni/$abi"
  cp "$built" "$NATIVE_OUT/jni/$abi/libetebase_android.so"
done

# The app calls the native method of the Java class flapigen generated for
# CollectionCrypto through its own copy of that class. A copy whose native
# method differs would reach the library with the wrong arguments.
python3 - "$ETEBASE_SOURCE/client/src/main/java/com/etebase/client/CollectionCrypto.java" "$APP_COLLECTION_CRYPTO" <<'PY'
import pathlib
import re
import sys


def native(path):
    text = pathlib.Path(path).read_text(encoding='utf-8')
    found = re.findall(r'static\s+native\s[^;(]*\bdo_calculateMac\s*\([^)]*\)', text)
    if len(found) != 1:
        raise SystemExit(f'error: expected one native do_calculateMac in {path}, found {len(found)}')
    return re.sub(r'\s+', '', found[0])


generated, carried = (native(path) for path in sys.argv[1:])
if carried != generated:
    raise SystemExit(f'error: {sys.argv[2]} declares {carried}, but the binding declares {generated}')
print(f'The app declares the generated CollectionCrypto native method: {generated}')
PY

python3 - "$NATIVE_OUT" <<'PY'
import pathlib
import subprocess
import sys

root = pathlib.Path(sys.argv[1])
failed = False
for so in sorted(root.glob('jni/*/*.so')):
    abi = so.parts[-2]
    output = subprocess.check_output(['readelf', '-lW', str(so)], text=True)
    alignments = []
    lines = output.splitlines()
    for index, line in enumerate(lines):
        stripped = line.strip()
        if not stripped.startswith('LOAD'):
            continue
        fields = stripped.split()
        if fields[-1].startswith('0x'):
            alignments.append(int(fields[-1], 16))
        elif index + 1 < len(lines):
            alignments.append(int(lines[index + 1].split()[-1], 16))
    print(f'{so}: LOAD alignments {[hex(value) for value in alignments]}')
    if abi in {'arm64-v8a', 'x86_64'} and any(value < 0x4000 for value in alignments):
        failed = True
if failed:
    raise SystemExit('error: rebuilt Etebase 64-bit library is not 16 KB aligned')
PY

# A library that still names CARGO_HOME, the NDK or this account's home
# directory cannot be rebuilt byte-for-byte anywhere else, so the build fails
# here rather than after the release is signed.
host_specific_paths=()
while IFS= read -r host_path; do
  [[ -n "$host_path" ]] && host_specific_paths+=("$host_path")
done < <(ss_host_specific_paths "$NDK_DIR" "$CARGO_HOME")

python3 - "$NATIVE_OUT" "$SILENTSUITE_VIRTUAL_ROOT" "${host_specific_paths[@]}" <<'PY'
import pathlib
import sys

root = pathlib.Path(sys.argv[1])
virtual_root = sys.argv[2].encode()
host_paths = [value for value in sys.argv[3:] if value and value != '/']

leaked = []
normalised = 0
for so in sorted(root.glob('jni/*/*.so')):
    payload = so.read_bytes()
    normalised += payload.count(virtual_root)
    for host_path in host_paths:
        occurrences = payload.count(host_path.encode())
        if occurrences:
            leaked.append(f'{so.name} ({so.parts[-2]}): {occurrences} reference(s) to {host_path}')

if leaked:
    raise SystemExit(
        'error: rebuilt Etebase libraries embed host-specific build paths:\n  '
        + '\n  '.join(leaked)
    )
if not normalised:
    raise SystemExit(
        'error: no normalised source path was found in the rebuilt Etebase libraries; '
        '--remap-path-prefix did not reach the Rust compile'
    )
print(f'Normalised source paths in rebuilt Etebase libraries: {normalised}')
PY

python3 - "$ORIGINAL_AAR_URL" "$ORIGINAL_AAR" "$ORIGINAL_AAR_SHA256" <<'PY'
import hashlib
import pathlib
import sys
import urllib.request

url = sys.argv[1]
out = pathlib.Path(sys.argv[2])
expected = sys.argv[3]
out.parent.mkdir(parents=True, exist_ok=True)
if not out.exists():
    print(f'Downloading {url}')
    urllib.request.urlretrieve(url, out)
actual = hashlib.sha256(out.read_bytes()).hexdigest()
if actual != expected:
    raise SystemExit(f'error: {out} sha256 {actual} did not match expected {expected}')
print(out)
PY

python3 - "$ORIGINAL_AAR" "$NATIVE_OUT" "$OUT_AAR" <<'PY'
import pathlib
import sys
import zipfile

original = pathlib.Path(sys.argv[1])
native_root = pathlib.Path(sys.argv[2])
out = pathlib.Path(sys.argv[3])
replacements = {
    f'jni/{path.parts[-2]}/{path.name}': path
    for path in native_root.glob('jni/*/libetebase_android.so')
}

# Every copy the AAR ships must be a rebuilt one with the etebase-rs fix: a
# copy left as upstream's keeps etebase-rs #52. The fixed reader's error text
# is in each rebuilt library and in none of upstream's.
with zipfile.ZipFile(original, 'r') as zin:
    shipped = {
        name for name in zin.namelist()
        if name.startswith('jni/') and name.endswith('/libetebase_android.so')
    }
not_rebuilt = sorted(shipped - set(replacements))
if not shipped or not_rebuilt:
    raise SystemExit(f'error: Etebase libraries in the AAR that were not rebuilt: {not_rebuilt or "all"}')
unpatched = sorted(
    name for name, path in replacements.items()
    if b'Got an invalid chunk index' not in path.read_bytes()
)
if unpatched:
    raise SystemExit(f'error: Etebase libraries built without the etebase-rs fix: {unpatched}')
# The app pins collection keys through this export; a copy without it fails every pin check.
without_mac = sorted(
    name for name, path in replacements.items()
    if b'Java_com_etebase_client_CollectionCrypto_do_1calculateMac' not in path.read_bytes()
)
if without_mac:
    raise SystemExit(f'error: Etebase libraries built without CollectionCrypto.calculateMac: {without_mac}')

tmp = out.with_suffix(out.suffix + '.tmp')
out.parent.mkdir(parents=True, exist_ok=True)
with zipfile.ZipFile(original, 'r') as zin, zipfile.ZipFile(tmp, 'w') as zout:
    seen = set()
    for info in zin.infolist():
        data = zin.read(info.filename)
        if info.filename in replacements:
            data = replacements[info.filename].read_bytes()
            seen.add(info.filename)
        zi = zipfile.ZipInfo(info.filename, date_time=info.date_time)
        zi.compress_type = info.compress_type
        zi.external_attr = info.external_attr
        zi.comment = info.comment
        zi.extra = info.extra
        zout.writestr(zi, data)
    missing = sorted(set(replacements) - seen)
    if missing:
        raise SystemExit(f'error: original AAR did not contain expected entries: {missing}')
tmp.replace(out)
print(f'Wrote {out}')
PY

python3 "$ROOT_DIR/scripts/verify-native-16kb.py" \
  --require-lib libetebase_android.so \
  "$OUT_AAR"
