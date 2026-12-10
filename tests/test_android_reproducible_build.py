"""Focused contracts for the Android reproducible-build normalisation.

F-Droid publishes the developer-signed APK only if it can rebuild the same
bytes from this source on its own machine. The 0.5.4-beta attempt failed that
check after the release was already cut: BoringSSL had compiled 201
environment-specific __FILE__ paths into libconscrypt_jni.so, the Etebase
libraries carried CARGO_HOME/OUT_DIR paths and path-derived ThinLTO
identifiers, and classes.dex differed by a single MethodParameters attribute
between Temurin and Debian's OpenJDK.

These tests hold the fixes in place and, more importantly, hold the *failure*
behaviour in place: the normalisation must be provably applied, and the
pre-signing gate must not be able to degrade into comparing a build with
itself, which would pass forever while proving nothing.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import re
import runpy
import subprocess
import sys
import zipfile
from pathlib import Path

import pytest
import yaml


ROOT = Path(__file__).resolve().parents[1]
CONTRACT = ROOT / "android/scripts/reproducible-build-contract.sh"
CONSCRYPT_SCRIPT = ROOT / "android/scripts/build-conscrypt-android-r28.sh"
ETEBASE_SCRIPT = ROOT / "android/scripts/build-etebase-client-16kb.sh"
ETEBASE_RS_PATCH = ROOT / "android/scripts/etebase-rs-chunk-index.patch"
ETEBASE_RS_MAC_PATCH = ROOT / "android/scripts/etebase-rs-collection-mac.patch"
ETEBASE_JAVA_MAC_PATCH = ROOT / "android/scripts/etebase-java-collection-mac.patch"
APP_COLLECTION_CRYPTO = ROOT / "android/app/src/main/java/com/etebase/client/CollectionCrypto.java"
ETEBASE_RS_PATCH_TESTS = ROOT / "android/scripts/test-etebase-rs-patch.sh"
COMPARISON = ROOT / "scripts/verify-android-build-reproducibility.py"
BOUNDARY_CHECKER = ROOT / "scripts/check-android-signing-boundary.py"
ROOT_GRADLE = ROOT / "android/build.gradle"
RELEASE_WORKFLOW = ROOT / ".github/workflows/release-android.yml"
CI_WORKFLOW = ROOT / ".github/workflows/build-android.yml"

PINNED_JDK_RELEASE = "jdk-17.0.20.1+1"
PINNED_JDK_JAVA_VERSION = "17.0.20.1"
PINNED_JDK_IMPLEMENTOR_VERSION = "Temurin-17.0.20.1+1"
PINNED_RUST_TOOLCHAIN = "1.98.0"
PINNED_FLAPIGEN_COMMIT = "d2fbb9bd8ecb4ead986c295bffcfe889d9f47e8c"
PINNED_ETEBASE_RS_COMMIT = "b3aad3e01fd602f3547e0af82d3bf1b5701b79a2"
CANONICAL_ROOT = "/tmp/silentsuite-reproducible-build"
VIRTUAL_ROOT = "/silentsuite-build"
REBUILD_JOB = "rebuild-fdroid-environment"
GATE_JOB = "reproducibility-gate"


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def workflow(path: Path) -> dict:
    return yaml.safe_load(read(path))


def steps(job: dict) -> dict[str, dict]:
    return {step["name"]: step for step in job["steps"]}


def load_boundary_checker():
    spec = importlib.util.spec_from_file_location("boundary_checker", BOUNDARY_CHECKER)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def heredoc_blocks(script: str, marker: str = "PY") -> list[str]:
    """Every `python3 - ... <<'PY' … PY` body embedded in a build script."""

    blocks: list[str] = []
    current: list[str] | None = None
    for line in script.splitlines():
        if current is None:
            if line.rstrip().endswith(f"<<'{marker}'"):
                current = []
            continue
        if line.strip() == marker:
            blocks.append("\n".join(current))
            current = None
        else:
            current.append(line)
    assert current is None, "unterminated heredoc in build script"
    return blocks


def block_containing(script: str, needle: str) -> str:
    matching = [block for block in heredoc_blocks(script) if needle in block]
    assert len(matching) == 1, f"expected exactly one embedded block containing {needle!r}"
    return matching[0]


def run_block(block: str, *arguments: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-c", block, *arguments],
        capture_output=True,
        text=True,
        check=False,
    )


def source_contract(snippet: str, env: dict[str, str] | None = None):
    script = f"set -euo pipefail\nsource {CONTRACT}\n{snippet}\n"
    return subprocess.run(
        ["bash", "-c", script],
        capture_output=True,
        text=True,
        check=False,
        env={"PATH": "/usr/bin:/bin", "HOME": "/home/probe", **(env or {})},
    )


# ── the pinned contract ──────────────────────────────────────────────────


def test_contract_pins_an_exact_compiler_toolchain_and_canonical_root():
    contract = read(CONTRACT)

    assert f'SILENTSUITE_RELEASE_JDK_RELEASE="{PINNED_JDK_RELEASE}"' in contract
    assert f'SILENTSUITE_RELEASE_JDK_JAVA_VERSION="{PINNED_JDK_JAVA_VERSION}"' in contract
    assert (
        f'SILENTSUITE_RELEASE_JDK_IMPLEMENTOR_VERSION="{PINNED_JDK_IMPLEMENTOR_VERSION}"'
        in contract
    )
    assert f'SILENTSUITE_RELEASE_RUST_TOOLCHAIN="{PINNED_RUST_TOOLCHAIN}"' in contract
    assert f'SILENTSUITE_CANONICAL_ROOT="{CANONICAL_ROOT}"' in contract
    assert (
        'SILENTSUITE_REPRODUCIBLE_ROOT="${SILENTSUITE_REPRODUCIBLE_ROOT:-'
        '$SILENTSUITE_CANONICAL_ROOT}"' in contract
    )
    assert f'SILENTSUITE_VIRTUAL_ROOT="{VIRTUAL_ROOT}"' in contract

    # `stable` moves; a release that used it could not be rebuilt a week later.
    executable = "\n".join(
        line for line in contract.splitlines() if not line.lstrip().startswith("#")
    )
    assert "rustup default stable" not in executable
    assert 'rustup toolchain install --profile minimal --no-self-update "$SILENTSUITE_RELEASE_RUST_TOOLCHAIN"' in contract

    # Every download that becomes compiler input is checksum-pinned.
    checksums = re.findall(r'SILENTSUITE_RELEASE_JDK_SHA256_[A-Z0-9]+="([0-9a-f]+)"', contract)
    assert len(checksums) == 2
    assert all(len(value) == 64 for value in checksums)
    assert "sha256sum --check --strict" in contract


def test_gradle_and_shell_contracts_pin_the_same_compiler():
    gradle = read(ROOT_GRADLE)

    assert f"ext.reproducibleJdkRelease = '{PINNED_JDK_RELEASE}'" in gradle
    assert f"ext.reproducibleJdkJavaVersion = '{PINNED_JDK_JAVA_VERSION}'" in gradle
    assert (
        f"ext.reproducibleJdkImplementorVersion = '{PINNED_JDK_IMPLEMENTOR_VERSION}'" in gradle
    )
    assert f"ext.reproducibleBuildRoot = '{CANONICAL_ROOT}'" in gradle


def test_release_java_compilation_forks_to_the_pinned_jdk_and_fails_closed():
    gradle = read(ROOT_GRADLE)

    # Bound to the compile task, not to the requested task name. `gradle build`,
    # `gradle assemble` and the abbreviation `aR` all reach the same
    # JavaCompile, and an external recipe may spell any of them.
    assert "tasks.withType(JavaCompile).configureEach { compileTask ->" in gradle
    assert "!compileTask.name.toLowerCase().contains('release')" in gradle
    assert "compileTask.options.fork = true" in gradle
    assert (
        "compileTask.options.forkOptions.javaHome = rootProject.ext.reproducibleJdkHome" in gradle
    )
    # Verified when a release class file is about to be compiled, so a missing
    # or wrong-vendor JDK fails the build rather than silently changing bytes.
    assert "compileTask.doFirst {" in gradle
    assert "verifyReproducibleJdk(rootProject.ext.reproducibleJdkHome)" in gradle
    assert 'throw new GradleException("Missing pinned release JDK' in gradle
    assert "IMPLEMENTOR_VERSION: rootProject.ext.reproducibleJdkImplementorVersion" in gradle
    assert "JAVA_VERSION: rootProject.ext.reproducibleJdkJavaVersion" in gradle
    # The superseded heuristic must not come back.
    assert "gradle.startParameter.taskNames" not in gradle


@pytest.mark.parametrize(
    "variable", ["RUSTFLAGS", "CARGO_ENCODED_RUSTFLAGS", "CFLAGS", "CXXFLAGS", "JAVA_TOOL_OPTIONS"]
)
def test_ambient_toolchain_flags_fail_the_build_closed(variable: str):
    result = source_contract("ss_require_clean_toolchain_env", {variable: "-O0"})

    assert result.returncode != 0
    assert f"{variable} is set in the environment" in result.stderr


def test_a_clean_environment_passes_the_ambient_flag_check():
    result = source_contract("ss_require_clean_toolchain_env && echo clean")

    assert result.returncode == 0, result.stderr
    assert "clean" in result.stdout


def test_prefix_maps_are_emitted_most_specific_first():
    # Ordering is load-bearing and silent when wrong: clang keeps the first
    # matching -ffile-prefix-map, and on F-Droid's builder the NDK lives under
    # $HOME, so a $HOME rule matching first would rewrite NDK header paths onto
    # a different virtual prefix than a runner whose SDK sits in /usr/local.
    result = source_contract(
        'ss_prefix_map_pairs "/home/probe/android-sdk/ndk/28" "/home/probe/.cargo" '
        f'"{CANONICAL_ROOT}/etebase/etebase-java"'
    )

    assert result.returncode == 0, result.stderr
    real_paths = [line.split("=", 1)[0] for line in result.stdout.strip().splitlines()]
    assert real_paths == [
        f"{CANONICAL_ROOT}/etebase/etebase-java",
        "/home/probe/.cargo",
        "/home/probe/android-sdk/ndk/28",
        CANONICAL_ROOT,
        "/home/probe",
    ]
    # Every more specific path precedes any prefix of it.
    for index, path in enumerate(real_paths):
        for later in real_paths[index + 1 :]:
            assert not path.startswith(later + "/") or real_paths.index(later) > index


# ── Conscrypt: Java toolchains and C/C++ source-path normalisation ───────


def conscrypt_gradle_fixture(directory: Path, *, with_anchor: bool = True) -> Path:
    (directory / "build.gradle").write_text('version = "2.9.0"\n', encoding="utf-8")
    conventions = directory / "build-logic/src/main/groovy/conventions.jvm.gradle"
    conventions.parent.mkdir(parents=True)
    conventions.write_text(
        "java {\n"
        "    toolchain { languageVersion = JavaLanguageVersion.of(11) }\n"
        "    sourceCompatibility = JavaVersion.VERSION_1_8\n"
        "    targetCompatibility = JavaVersion.VERSION_1_8\n"
        "}\n",
        encoding="utf-8",
    )
    doclet = directory / "api-doclet/build.gradle"
    doclet.parent.mkdir()
    doclet.write_text("kotlin {\n    jvmToolchain(11)\n}\n", encoding="utf-8")
    android = directory / "android"
    android.mkdir()
    flags = "cFlags '-fvisibility=hidden'," if with_anchor else "cFlags '-DSOMETHING_ELSE',"
    (android / "build.gradle").write_text(
        "    androidNdkVersion = '27.3.13750724'\n"
        "    externalNativeBuild {\n"
        "        cmake {\n"
        "            arguments '-DCMAKE_SHARED_LINKER_FLAGS=-z max-page-size=16384 "
        "-z common-page-size=16384'\n"
        f"                {flags}\n"
        "        }\n"
        "    }\n",
        encoding="utf-8",
    )
    return android / "build.gradle"


def test_conscrypt_build_patches_both_java_toolchains_to_jdk17(tmp_path: Path):
    patch = block_containing(read(CONSCRYPT_SCRIPT), "cFlags '-fvisibility=hidden',")
    conscrypt_gradle_fixture(tmp_path)

    result = run_block(
        patch, str(tmp_path), "2.9.0", "28.2.13676358", f"{CANONICAL_ROOT}={VIRTUAL_ROOT}"
    )

    assert result.returncode == 0, result.stderr
    assert read(tmp_path / "build-logic/src/main/groovy/conventions.jvm.gradle") == (
        "java {\n"
        "    toolchain { languageVersion = JavaLanguageVersion.of(17) }\n"
        "    sourceCompatibility = JavaVersion.VERSION_1_8\n"
        "    targetCompatibility = JavaVersion.VERSION_1_8\n"
        "}\n"
    )
    assert read(tmp_path / "api-doclet/build.gradle") == "kotlin {\n    jvmToolchain(17)\n}\n"


@pytest.mark.parametrize(
    ("relative", "declaration"),
    [
        ("build-logic/src/main/groovy/conventions.jvm.gradle", "JavaLanguageVersion.of(11)"),
        ("api-doclet/build.gradle", "jvmToolchain(11)"),
    ],
    ids=("jvm-conventions", "api-doclet"),
)
@pytest.mark.parametrize("fault", ("missing", "duplicate", "changed", "missing-file"))
def test_conscrypt_java_toolchain_drift_fails_before_any_source_mutation(
    tmp_path: Path, relative: str, declaration: str, fault: str
):
    patch = block_containing(read(CONSCRYPT_SCRIPT), "cFlags '-fvisibility=hidden',")
    conscrypt_gradle_fixture(tmp_path)
    target = tmp_path / relative
    if fault == "missing-file":
        target.unlink()
    else:
        replacement = {
            "missing": "",
            "duplicate": f"{declaration}\n{declaration}",
            "changed": declaration.replace("(11)", "(17)"),
        }[fault]
        target.write_text(read(target).replace(declaration, replacement), encoding="utf-8")
    before = {path.relative_to(tmp_path): path.read_bytes() for path in tmp_path.rglob("*.gradle")}

    result = run_block(
        patch, str(tmp_path), "2.9.0", "28.2.13676358", f"{CANONICAL_ROOT}={VIRTUAL_ROOT}"
    )

    assert result.returncode != 0
    assert relative in result.stderr
    if fault != "missing-file":
        assert "expected exactly one upstream Java toolchain declaration" in result.stderr
        assert repr(declaration) in result.stderr
    after = {path.relative_to(tmp_path): path.read_bytes() for path in tmp_path.rglob("*.gradle")}
    assert after == before, "invalid sibling toolchain must leave all source files untouched"


def test_conscrypt_build_injects_file_prefix_maps_into_c_and_cxx_flags(tmp_path: Path):
    patch = block_containing(read(CONSCRYPT_SCRIPT), "cFlags '-fvisibility=hidden',")
    android_gradle = conscrypt_gradle_fixture(tmp_path)

    result = run_block(
        patch,
        str(tmp_path),
        "2.9.0",
        "28.2.13676358",
        f"{CANONICAL_ROOT}={VIRTUAL_ROOT}",
        f"/opt/ndk={VIRTUAL_ROOT}/ndk",
    )

    assert result.returncode == 0, result.stderr
    patched = android_gradle.read_text(encoding="utf-8")
    # Both languages: conscrypt_jni is C++ and BoringSSL is mostly C, and only
    # the C flags existed upstream.
    assert f"cppFlags '-ffile-prefix-map={CANONICAL_ROOT}={VIRTUAL_ROOT}'" in patched
    assert f"cFlags '-ffile-prefix-map={CANONICAL_ROOT}={VIRTUAL_ROOT}'" in patched
    assert f"-ffile-prefix-map=/opt/ndk={VIRTUAL_ROOT}/ndk" in patched
    assert "'-fvisibility=hidden'," in patched
    assert "androidNdkVersion = '28.2.13676358'" in patched


def test_conscrypt_build_fails_closed_when_the_upstream_flag_anchor_moves(tmp_path: Path):
    patch = block_containing(read(CONSCRYPT_SCRIPT), "cFlags '-fvisibility=hidden',")
    conscrypt_gradle_fixture(tmp_path, with_anchor=False)

    result = run_block(
        patch, str(tmp_path), "2.9.0", "28.2.13676358", f"{CANONICAL_ROOT}={VIRTUAL_ROOT}"
    )

    assert result.returncode != 0
    assert "expected exactly one upstream flag declaration" in result.stderr


def test_conscrypt_build_fails_closed_when_the_upstream_version_differs(tmp_path: Path):
    patch = block_containing(read(CONSCRYPT_SCRIPT), "cFlags '-fvisibility=hidden',")
    conscrypt_gradle_fixture(tmp_path)
    (tmp_path / "build.gradle").write_text('version = "2.10-SNAPSHOT"\n', encoding="utf-8")

    result = run_block(
        patch, str(tmp_path), "2.9.0", "28.2.13676358", f"{CANONICAL_ROOT}={VIRTUAL_ROOT}"
    )

    assert result.returncode != 0
    assert "expected exactly one upstream version declaration" in result.stderr
    assert read(tmp_path / "build.gradle") == 'version = "2.10-SNAPSHOT"\n'


def test_conscrypt_build_fails_closed_without_any_prefix_map(tmp_path: Path):
    patch = block_containing(read(CONSCRYPT_SCRIPT), "cFlags '-fvisibility=hidden',")
    conscrypt_gradle_fixture(tmp_path)

    result = run_block(patch, str(tmp_path), "2.9.0", "28.2.13676358")

    assert result.returncode != 0
    assert "produced no prefix maps" in result.stderr


def make_aar(path: Path, payloads: dict[str, bytes]) -> Path:
    with zipfile.ZipFile(path, "w") as archive:
        for name, data in payloads.items():
            archive.writestr(name, data)
    return path


def test_conscrypt_leak_scan_rejects_a_library_that_names_the_build_machine(tmp_path: Path):
    scan = block_containing(read(CONSCRYPT_SCRIPT), "embed host-specific build paths")
    aar = make_aar(
        tmp_path / "leaky.aar",
        {"jni/arm64-v8a/libconscrypt_jni.so": b"\x7fELF/home/runner/work/boringssl/crypto/x.c"},
    )

    result = run_block(scan, str(aar), VIRTUAL_ROOT, CANONICAL_ROOT, "/opt/ndk", "/home/runner")

    assert result.returncode != 0
    assert "embed host-specific build paths" in result.stderr
    assert "/home/runner" in result.stderr


def test_conscrypt_leak_scan_requires_proof_the_prefix_map_took_effect(tmp_path: Path):
    scan = block_containing(read(CONSCRYPT_SCRIPT), "embed host-specific build paths")
    aar = make_aar(
        tmp_path / "unmapped.aar",
        {"jni/arm64-v8a/libconscrypt_jni.so": b"\x7fELF no source paths at all"},
    )

    result = run_block(scan, str(aar), VIRTUAL_ROOT, CANONICAL_ROOT, "/opt/ndk", "/home/runner")

    assert result.returncode != 0
    assert "-ffile-prefix-map did not reach the native compile" in result.stderr


def test_conscrypt_leak_scan_accepts_a_fully_normalised_library(tmp_path: Path):
    scan = block_containing(read(CONSCRYPT_SCRIPT), "embed host-specific build paths")
    aar = make_aar(
        tmp_path / "clean.aar",
        {
            "jni/arm64-v8a/libconscrypt_jni.so": (
                f"\x7fELF{VIRTUAL_ROOT}/boringssl/crypto/x.c".encode()
            )
        },
    )

    result = run_block(scan, str(aar), VIRTUAL_ROOT, CANONICAL_ROOT, "/opt/ndk", "/home/runner")

    assert result.returncode == 0, result.stderr
    assert "Normalised source paths" in result.stdout


def test_conscrypt_build_runs_under_the_pinned_toolchain_and_canonical_root():
    script = read(CONSCRYPT_SCRIPT)

    assert 'source "$SCRIPT_DIR/reproducible-build-contract.sh"' in script
    assert "ss_require_clean_toolchain_env" in script
    assert 'workspace="$(ss_reproducible_workspace conscrypt)"' in script
    assert 'JAVA_HOME="$(ss_provision_release_jdk)"' in script
    # The pre-normalisation script derived its workspace from the runner's
    # temporary directory, which is exactly the path that differed.
    assert "RUNNER_TEMP" not in script


# ── Etebase: Rust/Cargo path and toolchain normalisation ─────────────────


def test_etebase_build_pins_the_rust_toolchain_and_remaps_every_host_path():
    script = read(ETEBASE_SCRIPT)

    assert 'source "$SCRIPT_DIR/reproducible-build-contract.sh"' in script
    assert "ss_require_clean_toolchain_env" in script
    assert 'ss_provision_rust_toolchain "${TARGETS[@]}"' in script
    assert 'cargo "+$SILENTSUITE_RELEASE_RUST_TOOLCHAIN" build --target "$target" --release --locked' in script
    assert "cargo build --target" not in script

    # ThinLTO hashes real object-file paths into module identifiers, and no
    # flag rewrites those, so the build root itself has to be canonical.
    assert 'BUILD_DIR="$(ss_reproducible_workspace etebase)"' in script
    assert "RUNNER_TEMP" not in script

    assert 'export CARGO_ENCODED_RUSTFLAGS="$encoded"' in script
    assert "--remap-path-prefix=${PREFIX_MAPS[$index]}" in script
    assert "-ffile-prefix-map=$pair" in script
    assert 'ss_prefix_map_pairs "$NDK_DIR" "$CARGO_HOME" "$ETEBASE_SOURCE"' in script
    # The cc crate reads the hyphenated target spelling, which is not a shell
    # identifier and therefore cannot be `export`ed.
    assert '"CFLAGS_$target=${CC_PREFIX_FLAGS[*]} $clang_target"' in script
    assert '"TARGET_CFLAGS=${CC_PREFIX_FLAGS[*]} $clang_target"' in script


def test_etebase_rustflags_are_reversed_because_rustc_keeps_the_last_match():
    script = read(ETEBASE_SCRIPT)
    reversal = "for (( index = ${#PREFIX_MAPS[@]} - 1; index >= 0; index-- )); do"

    assert reversal in script
    # clang keeps the first match, so its list must not be reversed.
    clang_loop = script.index('CC_PREFIX_FLAGS+=("-ffile-prefix-map=$pair")')
    assert clang_loop < script.index(reversal)


def test_contract_owns_the_cargo_and_rustup_roots_rather_than_the_environment():
    """The runner puts them in $HOME, the rebuild container in /opt."""
    contract = read(CONTRACT)

    assert 'SILENTSUITE_CARGO_HOME="$SILENTSUITE_REPRODUCIBLE_ROOT/cargo"' in contract
    assert 'SILENTSUITE_RUSTUP_HOME="$SILENTSUITE_REPRODUCIBLE_ROOT/rustup"' in contract
    assert 'export CARGO_HOME="$SILENTSUITE_CARGO_HOME"' in contract
    assert 'export RUSTUP_HOME="$SILENTSUITE_RUSTUP_HOME"' in contract

    # Provisioning is the one entry point every Rust build already calls, so
    # the canonical roots cannot be forgotten by a future caller.
    provision = contract.index("ss_provision_rust_toolchain() {")
    canonical = contract.index("ss_canonical_rust_env", provision)
    assert canonical < contract.index("rustup toolchain install", provision)


def test_etebase_build_does_not_inherit_cargo_home_from_the_runner():
    script = read(ETEBASE_SCRIPT)

    assert "ss_canonical_rust_env" in script
    assert 'CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}"' not in script


def test_etebase_build_orders_the_generated_jni_bindings():
    """flapigen emits JNI_OnLoad in std HashMap order, which is seeded randomly."""
    script = read(ETEBASE_SCRIPT)

    assert f'FLAPIGEN_EXPECTED_COMMIT="{PINNED_FLAPIGEN_COMMIT}"' in script
    assert 'if [[ "$flapigen_commit" != "$FLAPIGEN_EXPECTED_COMMIT" ]]; then' in script
    assert '"pub calls: BTreeMap<String, JniFindClass>,"' in script
    assert '"use std::collections::BTreeMap;"' in script
    # The generator is redirected, not merely checked out.
    assert '[patch."https://github.com/tasn/flapigen-rs"]' in script
    # Redirecting it must not become an excuse to unpin everything else.
    assert 'build --target "$target" --release --locked' in script


def test_etebase_flapigen_patch_fails_closed_when_the_cache_moves(tmp_path: Path):
    patch = block_containing(read(ETEBASE_SCRIPT), "randomly ordered HashMap")
    find_cache = tmp_path / "flapigen" / "macroslib/src/java_jni"
    find_cache.mkdir(parents=True)
    (find_cache / "find_cache.rs").write_text(
        "use rustc_hash::FxHashMap;\npub calls: FxHashMap<String, JniFindClass>,\n",
        encoding="utf-8",
    )
    source = tmp_path / "source"
    source.mkdir()

    result = run_block(patch, str(tmp_path / "flapigen"), str(source), PINNED_FLAPIGEN_COMMIT)

    assert result.returncode != 0
    assert "no longer known to be ordered" in result.stderr


# ── Etebase: the etebase-rs chunk-index fix (etebase-rs #52) ─────────────


def etebase_rs_fixture(tmp_path: Path, commit: str) -> Path:
    source = tmp_path / "etebase-java"
    source.mkdir()
    (source / "Cargo.toml").write_text(
        '[dependencies]\n'
        f'etebase = {{ git = "https://github.com/etesync/etebase-rs", rev = "{commit}", default-features = false }}\n'
        '\n[patch."https://github.com/tasn/flapigen-rs"]\n'
        'flapigen = { path = "/flapigen/macroslib" }\n',
        encoding="utf-8",
    )
    (source / "Cargo.lock").write_text(
        '[[package]]\nname = "etebase"\nversion = "0.1.0"\n'
        f'source = "git+https://github.com/etesync/etebase-rs?rev={PINNED_ETEBASE_RS_COMMIT}#{PINNED_ETEBASE_RS_COMMIT}"\n'
        '\n[[package]]\nname = "log"\n',
        encoding="utf-8",
    )
    return source


def test_etebase_build_applies_the_etebase_rs_fix_before_building():
    script = read(ETEBASE_SCRIPT)

    assert f'ETEBASE_RS_EXPECTED_COMMIT="{PINNED_ETEBASE_RS_COMMIT}"' in script
    assert 'if [[ "$etebase_rs_commit" != "$ETEBASE_RS_EXPECTED_COMMIT" ]]; then' in script
    assert 'if [[ "$etebase_rs_patch_sha256" != "$ETEBASE_RS_PATCH_SHA256" ]]; then' in script
    apply = script.index('git -C "$ETEBASE_RS_SOURCE" apply "$ETEBASE_RS_PATCH"')
    assert script.index('if [[ "$etebase_rs_patch_sha256"') < apply
    assert apply < script.index('cargo "+$SILENTSUITE_RELEASE_RUST_TOOLCHAIN" build')
    # The dependency is redirected to the patched checkout, still built --locked.
    assert '[patch."https://github.com/etesync/etebase-rs"]' in script


def test_etebase_build_rebuilds_every_shipped_abi():
    """The fix has to reach 32-bit devices too, not only the 16 KB-bound 64-bit ABIs."""
    script = read(ETEBASE_SCRIPT)

    assert "ABIS=(arm64-v8a armeabi-v7a x86 x86_64)" in script
    assert "TARGETS=(aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android)" in script
    assert (
        "CLANGS=(aarch64-linux-android21-clang armv7a-linux-androideabi21-clang "
        "i686-linux-android21-clang x86_64-linux-android21-clang)"
    ) in script


def test_etebase_c_flags_end_with_the_ndk_wrappers_own_target():
    """cc 1.0.58 knows the r21 wrapper names only and adds a bare --target for
    the r28 32-bit ones, which drops API level 21. The wrapper's own target has
    to come last in the flags the crate appends after its own."""
    script = read(ETEBASE_SCRIPT)

    assert 'clang_target="--target=${clang%-clang}"' in script
    for name in ("CFLAGS_$target", "CFLAGS_$target_underscored", "TARGET_CFLAGS"):
        assert f'"{name}=${{CC_PREFIX_FLAGS[*]}} $clang_target" \\' in script
    expansion = subprocess.run(
        ["bash", "-c", 'for clang in "$@"; do echo "--target=${clang%-clang}"; done', "bash",
         "armv7a-linux-androideabi21-clang", "i686-linux-android21-clang"],
        check=True, capture_output=True, text=True,
    )
    assert expansion.stdout.split() == [
        "--target=armv7a-linux-androideabi21",
        "--target=i686-linux-android21",
    ]


def test_etebase_rs_patch_matches_the_hash_the_build_checks():
    pinned = re.findall(r'^ETEBASE_RS_PATCH_SHA256="([0-9a-f]{64})"$', read(ETEBASE_SCRIPT), re.M)

    assert pinned == [hashlib.sha256(ETEBASE_RS_PATCH.read_bytes()).hexdigest()]


@pytest.mark.parametrize(
    ("patch", "pin"),
    [(ETEBASE_RS_MAC_PATCH, "ETEBASE_RS_MAC_PATCH_SHA256"), (ETEBASE_JAVA_MAC_PATCH, "ETEBASE_JAVA_MAC_PATCH_SHA256")],
)
def test_etebase_collection_mac_patches_match_the_hashes_the_build_checks(patch: Path, pin: str):
    pinned = re.findall(rf'^{pin}="([0-9a-f]{{64}})"$', read(ETEBASE_SCRIPT), re.M)

    assert pinned == [hashlib.sha256(patch.read_bytes()).hexdigest()]


def test_etebase_build_applies_the_collection_mac_patches_after_the_fix_and_before_building():
    script = read(ETEBASE_SCRIPT)

    fix = script.index('git -C "$ETEBASE_RS_SOURCE" apply "$ETEBASE_RS_PATCH"')
    rs_check = script.index('require_sha256 "$ETEBASE_RS_MAC_PATCH" "$ETEBASE_RS_MAC_PATCH_SHA256"')
    rs_apply = script.index('git -C "$ETEBASE_RS_SOURCE" apply "$ETEBASE_RS_MAC_PATCH"')
    java_check = script.index('require_sha256 "$ETEBASE_JAVA_MAC_PATCH" "$ETEBASE_JAVA_MAC_PATCH_SHA256"')
    java_apply = script.index('git -C "$ETEBASE_SOURCE" apply "$ETEBASE_JAVA_MAC_PATCH"')
    build = script.index('cargo "+$SILENTSUITE_RELEASE_RUST_TOOLCHAIN" build')
    assert fix < rs_check < rs_apply < java_check < java_apply < build


def test_etebase_rs_collection_mac_patch_adds_the_mac_and_carries_its_tests():
    patch = read(ETEBASE_RS_MAC_PATCH)

    assert re.findall(r"^diff --git a/(\S+) b/", patch, re.M) == ["src/encrypted_models.rs", "src/service.rs"]
    assert "+    pub fn calculate_mac(&self, msg: &[u8]) -> Result<Vec<u8>> {\n+        self.0.calculate_mac(msg)" in patch
    assert "+    pub fn calculate_mac(&self, msg: &[u8]) -> Result<Vec<u8>> {\n+        self.cm.calculate_mac(msg)" in patch
    tests = re.findall(r"^\+    fn (\w+)\(\) \{$", patch, re.M)
    assert tests == ["calculate_mac_matches_etebase_js", "calculate_mac_does_not_depend_on_the_version"]
    assert patch.count("+    #[test]\n") == len(tests)
    assert "run_patch_tests collection_mac_tests 2" in read(ETEBASE_RS_PATCH_TESTS)
    # The same label the web client pins with (packages/core/src/etebase/collection-key-pins.ts).
    assert 'const LABEL: &[u8] = b"silentsuite.collection-key-pin.v1";' in patch
    assert "'silentsuite.collection-key-pin.v1'" in read(ROOT / "packages/core/src/etebase/collection-key-pins.ts")
    # LGPL-2.1 section 2(b): each changed file says it was changed, and when.
    assert patch.count("+// Changed for SilentSuite on 2026-12-09 (android/scripts/etebase-rs-collection-mac.patch):") == 2


def test_etebase_java_collection_mac_patch_binds_the_class_the_app_carries():
    patch = read(ETEBASE_JAVA_MAC_PATCH)

    assert re.findall(r"^diff --git a/(\S+) b/", patch, re.M) == ["src/java_glue.rs.in"]
    assert "+foreign_class!(class CollectionCrypto {" in patch
    assert "+    fn collection_calculate_mac(col: &Collection, message: &[u8]) -> Result<Vec<u8>>; alias calculateMac;" in patch
    assert "+// Changed for SilentSuite on 2026-12-09 (android/scripts/etebase-java-collection-mac.patch):" in patch
    carried = read(APP_COLLECTION_CRYPTO)
    assert carried.startswith("package com.etebase.client;\n")
    assert "private static native byte[] do_calculateMac(long col, byte[] message);" in carried


GENERATED_COLLECTION_CRYPTO = """// Automatically generated by flapigen
package com.etebase.client;
import androidx.annotation.NonNull;

public final class CollectionCrypto {

    public static byte [] calculateMac(@NonNull Collection col, @NonNull byte [] message) {
        long a0 = col.mNativeObj;
        byte [] ret = do_calculateMac(a0, message);
        JNIReachabilityFence.reachabilityFence1(col);
        return ret;
    }
    private static native byte [] do_calculateMac(long col, byte [] message);

    private CollectionCrypto() {}
}"""


def test_etebase_build_accepts_the_apps_copy_of_the_generated_native_method(tmp_path: Path):
    check = block_containing(read(ETEBASE_SCRIPT), "the binding declares")
    generated = tmp_path / "CollectionCrypto.java"
    generated.write_text(GENERATED_COLLECTION_CRYPTO, encoding="utf-8")

    result = run_block(check, str(generated), str(APP_COLLECTION_CRYPTO))

    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize(
    ("declaration", "error"),
    [
        ("private static native byte [] do_calculateMac(long col, long message);", "but the binding declares"),
        ("private static native byte [] do_calculateMac(long col);", "but the binding declares"),
        ("", "expected one native do_calculateMac"),
    ],
)
def test_etebase_build_refuses_an_app_copy_that_differs_from_the_binding(tmp_path: Path, declaration: str, error: str):
    check = block_containing(read(ETEBASE_SCRIPT), "the binding declares")
    generated = tmp_path / "CollectionCrypto.java"
    generated.write_text(GENERATED_COLLECTION_CRYPTO.replace(
        "private static native byte [] do_calculateMac(long col, byte [] message);", declaration), encoding="utf-8")

    result = run_block(check, str(generated), str(APP_COLLECTION_CRYPTO))

    assert result.returncode != 0
    assert error in result.stderr


def test_etebase_rs_patch_fixes_the_write_and_the_read_and_carries_its_tests():
    patch = read(ETEBASE_RS_PATCH)

    assert re.findall(r"^diff --git a/(\S+) b/", patch, re.M) == ["src/encrypted_models.rs"]
    # Write: no index is overwritten at a shuffled position; every original
    # position maps to its chunk among the kept ones.
    assert "-                            indices[i] = *previous_index;" in patch
    assert "+                .map(|shuffled_index| kept_indices[shuffled_index])" in patch
    # Read: an index outside the stored chunks is an error.
    assert "-                        .map(|index| &decrypted_chunks[index])" in patch
    assert '+                            None => return Err(Error::Encryption("Got an invalid chunk index")),' in patch
    tests = re.findall(r"^\+    fn (\w+)\(\) \{$", patch, re.M)
    assert tests == [
        "repeated_chunks_are_read_back",
        "repeated_chunks_point_at_one_stored_chunk",
        "content_without_repeated_chunks_is_unchanged",
        "invalid_chunk_index_is_an_error",
    ]
    assert patch.count("+    #[test]\n") == len(tests)
    assert "run_patch_tests chunk_index_tests 4" in read(ETEBASE_RS_PATCH_TESTS)
    # LGPL-2.1 section 2(b): the changed file says it was changed, and when.
    assert " // SPDX-License-Identifier: LGPL-2.1-only\n+//\n+// Changed for SilentSuite on 2026-12-07" in patch


def test_etebase_rs_redirect_points_cargo_at_the_patched_checkout(tmp_path: Path):
    redirect = block_containing(read(ETEBASE_SCRIPT), "already patches etebase-rs")
    source = etebase_rs_fixture(tmp_path, PINNED_ETEBASE_RS_COMMIT)
    patched = tmp_path / "etebase-rs"

    result = run_block(redirect, str(patched), str(source), PINNED_ETEBASE_RS_COMMIT)

    assert result.returncode == 0, result.stderr
    manifest = read(source / "Cargo.toml")
    assert manifest.endswith(f'\n[patch."https://github.com/etesync/etebase-rs"]\netebase = {{ path = "{patched}" }}\n')
    assert '[patch."https://github.com/tasn/flapigen-rs"]' in manifest
    lock = read(source / "Cargo.lock")
    assert "etesync/etebase-rs" not in lock
    assert 'name = "etebase"\nversion = "0.1.0"\n\n[[package]]\nname = "log"\n' in lock


def test_etebase_rs_redirect_fails_closed_when_the_pin_moves(tmp_path: Path):
    redirect = block_containing(read(ETEBASE_SCRIPT), "already patches etebase-rs")
    source = etebase_rs_fixture(tmp_path, "0" * 40)
    manifest_before = read(source / "Cargo.toml")
    lock_before = read(source / "Cargo.lock")

    result = run_block(redirect, str(tmp_path / "etebase-rs"), str(source), PINNED_ETEBASE_RS_COMMIT)

    assert result.returncode != 0
    assert "expected exactly one pinned etebase-rs dependency" in result.stderr
    assert read(source / "Cargo.toml") == manifest_before
    assert read(source / "Cargo.lock") == lock_before


@pytest.mark.parametrize(
    ("change", "error"),
    [
        ("lock", "expected exactly one locked etebase-rs source"),
        ("manifest", "the upstream manifest already patches etebase-rs"),
    ],
)
def test_etebase_rs_redirect_leaves_both_files_alone_when_it_refuses(tmp_path: Path, change: str, error: str):
    redirect = block_containing(read(ETEBASE_SCRIPT), "already patches etebase-rs")
    source = etebase_rs_fixture(tmp_path, PINNED_ETEBASE_RS_COMMIT)
    if change == "lock":
        lock = source / "Cargo.lock"
        lock.write_text(read(lock).replace(f"?rev={PINNED_ETEBASE_RS_COMMIT}#", "?rev=" + "0" * 40 + "#"), encoding="utf-8")
    else:
        manifest = source / "Cargo.toml"
        manifest.write_text(read(manifest) + '\n[patch."https://github.com/etesync/etebase-rs"]\n', encoding="utf-8")
    manifest_before = read(source / "Cargo.toml")
    lock_before = read(source / "Cargo.lock")

    result = run_block(redirect, str(tmp_path / "etebase-rs"), str(source), PINNED_ETEBASE_RS_COMMIT)

    assert result.returncode != 0
    assert error in result.stderr
    assert read(source / "Cargo.toml") == manifest_before
    assert read(source / "Cargo.lock") == lock_before


ETEBASE_FIX_MARKER = b"Got an invalid chunk index"
ETEBASE_MAC_EXPORT = b"Java_com_etebase_client_CollectionCrypto_do_1calculateMac"
REBUILT = ETEBASE_FIX_MARKER + b" " + ETEBASE_MAC_EXPORT


def etebase_repack_fixture(tmp_path: Path, rebuilt: dict[str, bytes]) -> tuple[Path, Path, Path]:
    original = tmp_path / "client-2.3.2.aar"
    with zipfile.ZipFile(original, "w") as archive:
        archive.writestr("classes.jar", b"classes")
        for abi in ("arm64-v8a", "armeabi-v7a", "x86", "x86_64"):
            archive.writestr(f"jni/{abi}/libetebase_android.so", b"upstream " + abi.encode())
    native = tmp_path / "native"
    for abi, payload in rebuilt.items():
        (native / "jni" / abi).mkdir(parents=True)
        (native / "jni" / abi / "libetebase_android.so").write_bytes(payload)
    return original, native, tmp_path / "out.aar"


def test_etebase_repack_replaces_every_shipped_copy_with_a_fixed_one(tmp_path: Path):
    repack = block_containing(read(ETEBASE_SCRIPT), "built without the etebase-rs fix")
    abis = ("arm64-v8a", "armeabi-v7a", "x86", "x86_64")
    original, native, out = etebase_repack_fixture(
        tmp_path, {abi: b"elf " + abi.encode() + b" " + REBUILT for abi in abis}
    )

    result = run_block(repack, str(original), str(native), str(out))

    assert result.returncode == 0, result.stderr
    with zipfile.ZipFile(out) as archive:
        for abi in abis:
            assert REBUILT in archive.read(f"jni/{abi}/libetebase_android.so")
        assert archive.read("classes.jar") == b"classes"


@pytest.mark.parametrize(
    ("rebuilt", "error"),
    [
        # A copy left as upstream's (here the 32-bit ones) keeps the bug.
        ({"arm64-v8a": REBUILT, "x86_64": REBUILT},
         "not rebuilt: ['jni/armeabi-v7a/libetebase_android.so', 'jni/x86/libetebase_android.so']"),
        # A rebuilt copy whose reader is not the fixed one.
        ({"arm64-v8a": REBUILT, "armeabi-v7a": b"stock reader " + ETEBASE_MAC_EXPORT, "x86": REBUILT,
          "x86_64": REBUILT},
         "built without the etebase-rs fix: ['jni/armeabi-v7a/libetebase_android.so']"),
        # A rebuilt copy without the collection MAC binding.
        ({"arm64-v8a": REBUILT, "armeabi-v7a": REBUILT, "x86": ETEBASE_FIX_MARKER, "x86_64": REBUILT},
         "built without CollectionCrypto.calculateMac: ['jni/x86/libetebase_android.so']"),
    ],
)
def test_etebase_repack_fails_closed_without_the_fix_in_every_copy(tmp_path: Path, rebuilt: dict[str, bytes], error: str):
    repack = block_containing(read(ETEBASE_SCRIPT), "built without the etebase-rs fix")
    original, native, out = etebase_repack_fixture(tmp_path, rebuilt)

    result = run_block(repack, str(original), str(native), str(out))

    assert result.returncode != 0
    assert error in result.stderr
    assert not out.exists()


def test_ci_runs_the_etebase_rs_patch_tests_after_building_it():
    producer = workflow(CI_WORKFLOW)["jobs"]["etebase-16kb"]
    runs = [str(step.get("run", "")).strip() for step in producer["steps"]]

    build = runs.index("scripts/build-etebase-client-16kb.sh")
    assert runs.index("scripts/test-etebase-rs-patch.sh") == build + 1
    patch_tests = read(ETEBASE_RS_PATCH_TESTS)
    assert 'test --locked -p etebase --lib "$filter"' in patch_tests
    assert "run_patch_tests chunk_index_tests 4" in patch_tests
    assert "run_patch_tests collection_mac_tests 2" in patch_tests
    # A filter that matches nothing passes, so the script checks the count.
    assert '"^test result: ok\\. $expected_tests passed; 0 failed"' in patch_tests
    # It tests the checkout the build used: the pinned revision with exactly
    # these patches applied, in the build's order, and the manifest pointing at it.
    assert 'git -C "$ETEBASE_RS_SOURCE" rev-parse HEAD' in patch_tests
    assert (
        'ETEBASE_RS_PATCHES=("$SCRIPT_DIR/etebase-rs-chunk-index.patch" "$SCRIPT_DIR/etebase-rs-collection-mac.patch")'
        in patch_tests
    )
    assert """[[ "$changed" == $' M src/encrypted_models.rs\\n M src/service.rs' ]]""" in patch_tests
    assert 'etebase = { path = \\"$ETEBASE_RS_SOURCE\\" }' in patch_tests
    # The patched files must be exactly the pinned source with the patches
    # applied, with no edit outside their hunks.
    assert 'git -C "$ETEBASE_RS_SOURCE" archive "$expected_commit" src | tar -x -C "$expected"' in patch_tests
    assert 'diff -r "$expected/src" "$ETEBASE_RS_SOURCE/src"' in patch_tests
    checks = patch_tests.index('diff -r "$expected/src" "$ETEBASE_RS_SOURCE/src"')
    assert checks < patch_tests.index('cargo "+$SILENTSUITE_RELEASE_RUST_TOOLCHAIN" test')


def test_conscrypt_build_drops_the_debug_information_the_build_id_hashes():
    """The GNU build ID covers sections AGP strips back out of the AAR."""
    script = read(CONSCRYPT_SCRIPT)

    assert "'-DCMAKE_C_FLAGS_RELWITHDEBINFO={debug_free_flags}'" in script
    assert "'-DCMAKE_CXX_FLAGS_RELWITHDEBINFO={debug_free_flags}'" in script
    assert 'debug_free_flags = "-O2 -DNDEBUG -g0"' in script
    # Overriding the configuration's own flags is the point: CMake appends them
    # after the flags AGP passes, so a -g0 in cFlags would lose to their -g.
    assert "cFlags '-g0'" not in script


def test_conscrypt_debug_suppression_fails_closed_when_the_anchor_moves(tmp_path: Path):
    patch = block_containing(read(CONSCRYPT_SCRIPT), "cFlags '-fvisibility=hidden',")
    android_gradle = conscrypt_gradle_fixture(tmp_path)
    android_gradle.write_text(
        android_gradle.read_text(encoding="utf-8").replace(
            "-DCMAKE_SHARED_LINKER_FLAGS=-z max-page-size=16384 -z common-page-size=16384",
            "-DCMAKE_SHARED_LINKER_FLAGS=-z max-page-size=4096",
        ),
        encoding="utf-8",
    )

    result = run_block(
        patch, str(tmp_path), "2.9.0", "28.2.13676358", f"{CANONICAL_ROOT}={VIRTUAL_ROOT}"
    )

    assert result.returncode != 0


def test_etebase_leak_scan_rejects_cargo_home_and_accepts_normalised_paths(tmp_path: Path):
    scan = block_containing(read(ETEBASE_SCRIPT), "embed host-specific build paths")
    native = tmp_path / "jni" / "arm64-v8a"
    native.mkdir(parents=True)
    library = native / "libetebase_android.so"

    library.write_bytes(b"\x7fELF/home/vagrant/.cargo/registry/src/crate/lib.rs")
    leaked = run_block(
        scan, str(tmp_path), VIRTUAL_ROOT, "/home/vagrant/.cargo", "/opt/ndk",
        CANONICAL_ROOT, "/home/vagrant",
    )
    assert leaked.returncode != 0
    assert "/home/vagrant/.cargo" in leaked.stderr

    library.write_bytes(f"\x7fELF{VIRTUAL_ROOT}/cargo/registry/src/crate/lib.rs".encode())
    clean = run_block(
        scan, str(tmp_path), VIRTUAL_ROOT, "/home/vagrant/.cargo", "/opt/ndk",
        CANONICAL_ROOT, "/home/vagrant",
    )
    assert clean.returncode == 0, clean.stderr


# ── the byte comparison itself ───────────────────────────────────────────


def build_apk(path: Path, entries: list[tuple[str, bytes]]) -> Path:
    with zipfile.ZipFile(path, "w") as archive:
        for name, data in entries:
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(info, data)
    return path


BASE_ENTRIES = [
    ("AndroidManifest.xml", b"manifest"),
    ("classes.dex", b"dex-payload"),
    ("lib/arm64-v8a/libetebase_android.so", b"\x7fELFetebase"),
]


def compare_apks(reference: Path, candidate: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(COMPARISON), "--reference", str(reference), "--candidate", str(candidate)],
        capture_output=True,
        text=True,
        check=False,
    )


def test_identical_builds_satisfy_the_comparison_contract(tmp_path: Path):
    reference = build_apk(tmp_path / "a.apk", BASE_ENTRIES)
    candidate = build_apk(tmp_path / "b.apk", BASE_ENTRIES)

    result = compare_apks(reference, candidate)

    assert result.returncode == 0, result.stdout + result.stderr
    assert "3/3 matched" in result.stdout


def test_a_single_differing_entry_fails_the_comparison_and_is_named(tmp_path: Path):
    # This is the 0.5.4-beta failure in miniature: everything matched except
    # classes.dex, and "everything else matched" is still a failed publication.
    reference = build_apk(tmp_path / "a.apk", BASE_ENTRIES)
    divergent = [(name, data + b"!" if name == "classes.dex" else data) for name, data in BASE_ENTRIES]
    candidate = build_apk(tmp_path / "b.apk", divergent)

    result = compare_apks(reference, candidate)

    assert result.returncode == 1
    assert "2/3 matched" in result.stdout
    assert "classes.dex" in result.stdout


def test_comparison_excludes_signature_material_like_apksigcopier(tmp_path: Path):
    signed = build_apk(
        tmp_path / "signed.apk",
        BASE_ENTRIES
        + [
            ("META-INF/MANIFEST.MF", b"manifest-digest"),
            ("META-INF/CERT.SF", b"signature-file"),
            ("META-INF/CERT.RSA", b"pkcs7"),
        ],
    )
    unsigned = build_apk(tmp_path / "unsigned.apk", BASE_ENTRIES)

    result = compare_apks(signed, unsigned)

    assert result.returncode == 0, result.stdout + result.stderr
    assert "3/3 matched" in result.stdout


def test_comparison_recognises_a_v2_only_signing_block(tmp_path: Path):
    # A v2/v3-signed APK carries no META-INF signature entry. Missing that
    # would leave the whole-file digest compared across a signing block the
    # rebuild cannot contain, failing a byte-identical pair.
    reference = build_apk(tmp_path / "v2.apk", BASE_ENTRIES)
    reference.write_bytes(reference.read_bytes() + b"APK Sig Block 42")
    candidate = build_apk(tmp_path / "unsigned.apk", BASE_ENTRIES)

    result = compare_apks(reference, candidate)

    assert result.returncode == 0, result.stdout + result.stderr
    assert "3/3 matched" in result.stdout


def test_comparison_requires_container_equality_between_two_unsigned_builds(tmp_path: Path):
    reference = build_apk(tmp_path / "a.apk", BASE_ENTRIES)
    candidate = build_apk(tmp_path / "b.apk", list(reversed(BASE_ENTRIES)))

    result = compare_apks(reference, candidate)

    assert result.returncode == 1
    assert "archive entry order differs" in result.stdout


# ── the pre-signing gate ─────────────────────────────────────────────────


def test_independent_rebuild_runs_in_a_different_pinned_environment():
    job = workflow(RELEASE_WORKFLOW)["jobs"][REBUILD_JOB]

    assert job["permissions"] == {"contents": "read"}
    assert "environment" not in job
    image = job["container"]["image"]
    assert image.startswith("debian:bookworm-slim@sha256:")
    assert re.search(r"@sha256:[0-9a-f]{64}$", image)

    # Different distribution, different HOME, different CARGO_HOME, and Gradle
    # running on Debian's OpenJDK rather than the pinned compiler — the axes
    # the contract has to survive.
    assert job["env"]["CARGO_HOME"] == "/opt/rust/cargo"
    assert job["env"]["ANDROID_HOME"] == "/opt/android-sdk"
    assert job["env"]["JAVA_HOME"] == "/usr/lib/jvm/java-17-openjdk-amd64"

    body = yaml.safe_dump(job)
    # `yes | sdkmanager` returns 141 under pipefail once sdkmanager stops
    # reading, which would fail this job on essentially every run.
    executed = "\n".join(
        line
        for step in job["steps"]
        for line in str(step.get("run", "")).splitlines()
        if not line.lstrip().startswith("#")
    )
    assert "yes |" not in executed
    assert "< /tmp/sdk-license-acceptance" in executed
    assert "scripts/reproducible-build-contract.sh provision-jdk" in body
    assert "scripts/build-conscrypt-android-r28.sh" in body
    assert "scripts/build-etebase-client-16kb.sh" in body
    assert "-PrequireReproducibleJdk=true" in body
    # Consuming the release lane's Conscrypt artifact would import the very
    # bytes this job exists to reproduce independently.
    assert "conscrypt-r28-${{ inputs.source_sha }}" not in body
    assert "silentsuite-android-fdroid-rebuild-${{ inputs.source_sha }}" in body


def test_gate_compares_two_independent_builds_and_blocks_signing():
    jobs = workflow(RELEASE_WORKFLOW)["jobs"]
    gate = jobs[GATE_JOB]

    assert gate["permissions"] == {"contents": "read"}
    assert gate["needs"] == ["build-unsigned-release", REBUILD_JOB]

    gate_steps = steps(gate)
    assert (
        gate_steps["Download the release lane's unsigned build"]["with"]["name"]
        == "silentsuite-android-unsigned-${{ inputs.source_sha }}"
    )
    assert (
        gate_steps["Download the independent rebuild"]["with"]["name"]
        == "silentsuite-android-fdroid-rebuild-${{ inputs.source_sha }}"
    )
    comparison = gate_steps["Compare both builds under the F-Droid byte contract"]["run"]
    # Out of the trusted checkout: the check that decides whether a release may
    # be signed must not be defined by the tree being released.
    assert '"$GITHUB_WORKSPACE/scripts/verify-android-build-reproducibility.py"' in comparison
    assert "--reference" in comparison and "--candidate" in comparison
    assert '--aab "$GITHUB_WORKSPACE/release-lane/app-release.aab"' in comparison
    assert '--web-bundle "$GITHUB_WORKSPACE/fdroid-rebuild/webapp"' in comparison
    assert '--check-web-home-disabled "$ANDROID_HOME/build-tools/36.0.0/dexdump"' in comparison
    assert (
        gate_steps["Check out the trusted controller revision"]["with"]["ref"] == "${{ github.sha }}"
    )

    assert GATE_JOB in jobs["sign-release"]["needs"]


def test_release_and_ci_release_assemblies_use_the_pinned_compiler():
    release_steps = steps(workflow(RELEASE_WORKFLOW)["jobs"]["build-unsigned-release"])
    assert (
        release_steps["Provision the pinned reproducible JDK"]["run"].strip()
        == "scripts/reproducible-build-contract.sh provision-jdk"
    )
    assert "-PrequireReproducibleJdk=true" in release_steps["Build the unsigned release APK and AAB"]["run"]

    ci_steps = steps(workflow(CI_WORKFLOW)["jobs"]["build-pr"])
    assert (
        ci_steps["Provision the pinned reproducible JDK"]["run"].strip()
        == "scripts/reproducible-build-contract.sh provision-jdk"
    )
    assert "-PrequireReproducibleJdk=true" in ci_steps["Build debug APK and unsigned release APK/AAB"]["run"]


def test_release_producers_build_web_assets_outside_signing():
    jobs = workflow(RELEASE_WORKFLOW)["jobs"]
    ubuntu = steps(jobs["build-unsigned-release"])["Build the reproducible web bundle"]
    debian = steps(jobs[REBUILD_JOB])["Build the reproducible web bundle"]
    ci = steps(workflow(CI_WORKFLOW)["jobs"]["build-pr"])
    drill = workflow(DRILL_WORKFLOW)["jobs"]
    assert ci["Build the reproducible web bundle"] == ubuntu
    assert steps(drill["build-unsigned-ubuntu"])["Build the reproducible web bundle"] == ubuntu
    assert steps(drill[REBUILD_JOB])["Build the reproducible web bundle"] == debian
    assert ubuntu["run"] == "bash android/scripts/build-web-bundle.sh"
    assert "runuser -u nobody" in debian["run"]
    assert "build-web-bundle.sh" not in yaml.safe_dump(jobs["sign-release"])
    assert "--check-web-assets" in ci["Verify the web bundle in the APKs and AAB"]["run"]


def test_debian_gradle_can_read_the_bundle_inputs_in_the_mounted_checkout():
    safe_directory = (
        'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0="$GITHUB_WORKSPACE"'
    )
    for path in (RELEASE_WORKFLOW, DRILL_WORKFLOW):
        rebuild = steps(workflow(path)["jobs"][REBUILD_JOB])
        assert safe_directory in rebuild["Build the reproducible web bundle"]["run"]
        assert (
            f"{safe_directory} \\\n./gradlew assembleRelease --no-daemon"
            in rebuild["Build the unsigned release APK"]["run"]
        )


def test_web_assets_comparator_requires_the_same_manifest_payload_and_notices(tmp_path):
    bundle = tmp_path / "webapp"
    (bundle / "files").mkdir(parents=True)
    payload = b"fixture"
    digest = hashlib.sha256(payload).hexdigest()
    name = f"files/{digest}.txt"
    manifest = {"files": {"/fixture.txt": {"asset": name, "sha256": digest}}}
    entries = {"manifest.json": json.dumps(manifest).encode(), name: payload,
               "LICENSE-AGPL-3.0.txt": b"AGPL", "OFL.txt": b"OFL", "THIRD-PARTY-NOTICES.txt": b"notices"}
    for entry, content in entries.items():
        (bundle / entry).write_bytes(content)
    apk = tmp_path / "test.apk"
    aab = tmp_path / "test.aab"

    def archive(target, prefix, data):
        with zipfile.ZipFile(target, "w") as output:
            for entry, content in data.items():
                output.writestr(f"{prefix}assets/webapp/{entry}", content)

    cmd = [sys.executable, str(COMPARISON), "--reference", str(apk), "--candidate", str(apk),
           "--aab", str(aab), "--web-bundle", str(bundle)]
    archive(apk, "", entries)
    archive(aab, "base/", entries)
    result = subprocess.run(cmd, text=True, capture_output=True)
    assert result.returncode == 0, result.stdout + result.stderr

    for missing in entries:
        archive(aab, "base/", {entry: data for entry, data in entries.items() if entry != missing})
        result = subprocess.run(cmd, text=True, capture_output=True)
        assert result.returncode == 1
        assert f"base/assets/webapp/{missing}" in result.stdout

    archive(aab, "base/", {**entries, name: b"changed"})
    result = subprocess.run(cmd, text=True, capture_output=True)
    assert result.returncode == 1
    assert f"base/assets/webapp/{name}" in result.stdout


# ── the gate cannot be softened without failing the policy check ─────────


def reviewed_jobs() -> dict:
    checker = load_boundary_checker()
    return checker, checker.load_workflow(RELEASE_WORKFLOW)["jobs"]


def test_signing_boundary_accepts_the_reviewed_reproducibility_contract():
    checker, jobs = reviewed_jobs()
    violations: list[str] = []

    checker.check_reproducibility_contract(jobs, violations)

    assert violations == []


def test_signing_boundary_rejects_a_rebuild_that_is_not_an_independent_environment():
    checker, jobs = reviewed_jobs()
    jobs = dict(jobs)
    jobs[REBUILD_JOB] = {k: v for k, v in jobs[REBUILD_JOB].items() if k != "container"}
    violations: list[str] = []

    checker.check_reproducibility_contract(jobs, violations)

    assert any("self-comparison" in violation for violation in violations)


def test_signing_boundary_rejects_a_rebuild_that_reuses_the_release_conscrypt_artifact():
    checker, jobs = reviewed_jobs()
    jobs = dict(jobs)
    rebuild = dict(jobs[REBUILD_JOB])
    rebuild["steps"] = list(rebuild["steps"]) + [
        {"name": "Shortcut", "run": "echo conscrypt-r28-${{ inputs.source_sha }}"}
    ]
    jobs[REBUILD_JOB] = rebuild
    violations: list[str] = []

    checker.check_reproducibility_contract(jobs, violations)

    assert any("must build Conscrypt itself" in violation for violation in violations)


def test_signing_boundary_rejects_a_gate_that_compares_a_build_with_itself():
    checker, jobs = reviewed_jobs()
    jobs = dict(jobs)
    gate = dict(jobs[GATE_JOB])
    gate["needs"] = ["build-unsigned-release", "build-unsigned-release"]
    jobs[GATE_JOB] = gate
    violations: list[str] = []

    checker.check_reproducibility_contract(jobs, violations)

    assert any("must compare exactly" in violation for violation in violations)


# ── the dispatch-only drill that rehearses the gate ──────────────────────


DRILL_WORKFLOW = ROOT / ".github/workflows/android-reproducibility-drill.yml"


def drill_state():
    checker = load_boundary_checker()
    loaded = {
        checker.ROOT_WORKFLOW: checker.load_workflow(RELEASE_WORKFLOW),
        checker.DRILL_WORKFLOW: checker.load_workflow(DRILL_WORKFLOW),
    }
    return checker, loaded


def drill_violations(mutate=None) -> list[str]:
    checker, loaded = drill_state()
    if mutate is not None:
        mutate(loaded[checker.DRILL_WORKFLOW])
    violations: list[str] = []
    checker.check_reproducibility_drill(loaded, violations)
    return violations


def test_drill_is_dispatch_only_and_bound_to_an_exact_commit():
    drill = workflow(DRILL_WORKFLOW)
    events = drill[True] if True in drill else drill["on"]

    # push/pull_request would run a three-hour container build on every change;
    # workflow_call or repository_dispatch would make this a second entry point
    # into release-shaped work.
    assert set(events) == {"workflow_dispatch"}
    source = events["workflow_dispatch"]["inputs"]["source_sha"]
    assert source["required"] is True
    assert "default" not in source

    validate = steps(drill["jobs"]["validate-source"])["Require an exact commit"]
    assert validate["env"] == {"SOURCE_SHA": "${{ inputs.source_sha }}"}
    assert '[ "${#SOURCE_SHA}" -eq 40 ]' in validate["run"]


def test_drill_holds_no_signing_capability_and_no_write():
    drill = workflow(DRILL_WORKFLOW)

    assert drill["permissions"] == {}
    for name, job in drill["jobs"].items():
        assert job["permissions"] == {"contents": "read"}, name
        assert "environment" not in job, name

    body = read(DRILL_WORKFLOW)
    assert "secrets." not in body
    assert "ANDROID_KEYSTORE" not in body
    assert "android-release" not in body
    assert "contents: write" not in body


def test_drill_artifacts_cannot_be_confused_with_a_release_run():
    body = read(DRILL_WORKFLOW)

    assert "silentsuite-android-drill-ubuntu-${{ inputs.source_sha }}" in body
    assert "silentsuite-android-drill-rebuild-${{ inputs.source_sha }}" in body
    assert "silentsuite-android-unsigned-${{ inputs.source_sha }}" not in body
    assert "silentsuite-android-fdroid-rebuild-${{ inputs.source_sha }}" not in body


def test_drill_rebuild_steps_are_byte_identical_to_the_release_lane():
    checker, loaded = drill_state()
    release = loaded[checker.ROOT_WORKFLOW]["jobs"][REBUILD_JOB]
    drill = loaded[checker.DRILL_WORKFLOW]["jobs"][REBUILD_JOB]

    assert drill["container"] == release["container"]
    assert drill["env"] == release["env"]

    release_steps = {str(s.get("name")): s for s in release["steps"]}
    drill_steps = {str(s.get("name")): s for s in drill["steps"]}
    for name in checker.DRILL_SHARED_REBUILD_STEPS:
        assert drill_steps[name] == release_steps[name], name


def test_drill_comparison_runs_the_trusted_verifier_on_both_builds():
    drill = workflow(DRILL_WORKFLOW)
    comparison = drill["jobs"]["drill-comparison"]

    assert comparison["needs"] == ["build-unsigned-ubuntu", REBUILD_JOB]
    comparison_steps = steps(comparison)
    assert (
        comparison_steps["Check out the dispatched revision"]["with"]["ref"] == "${{ github.sha }}"
    )
    run = comparison_steps["Compare both builds under the F-Droid byte contract"]["run"]
    assert '"$GITHUB_WORKSPACE/scripts/verify-android-build-reproducibility.py"' in run
    assert "ubuntu-build/app-release-unsigned.apk" in run
    assert "fdroid-rebuild/app-release-unsigned.apk" in run
    assert '--check-web-home-disabled "$ANDROID_HOME/build-tools/36.0.0/dexdump"' in run


@pytest.mark.parametrize(
    ("body", "expected"),
    [
        ("000110: 1200 |0000: const/4 v0, #int 0 // #0\n000112: 0f00 |0001: return v0", [False]),
        ("000110: 1210 |0000: const/4 v0, #int 1 // #1\n000112: 0f00 |0001: return v0", [True]),
        ("000110: 1200 |0000: const/4 v0, #int 0 // #0\n000112: 0f01 |0001: return v1", None),
        ("", None),
    ],
)
def test_compiled_web_home_flag_reads_the_exact_constant_return(body, expected):
    parser = runpy.run_path(str(COMPARISON))["compiled_web_home_values"]
    dump = [
        "  Class descriptor  : 'Lio/silentsuite/sync/ui/webapp/WebHomeBuildFlag;'",
        "      name          : 'compiledEnabled'",
        "      type          : '()Z'",
        *body.splitlines(),
        "      catches       : (none)",
    ]
    if expected is None:
        with pytest.raises(ValueError):
            parser(dump)
    else:
        assert parser(dump) == expected


def test_android_ci_checks_the_release_apk_and_aab_gate():
    ci = workflow(CI_WORKFLOW)
    command = steps(ci["jobs"]["build-pr"])["Verify the web bundle in the APKs and AAB"]["run"]
    # The version in the preceding SDK-level step's env is out of scope here.
    assert '--check-web-home-disabled "$ANDROID_HOME/build-tools/36.0.0/dexdump"' in command
    assert "--check-web-assets app/build/outputs/apk/release/*.apk app/build/outputs/bundle/release/*.aab" in command


def test_signing_boundary_accepts_the_reviewed_drill():
    assert drill_violations() == []


@pytest.mark.parametrize(
    ("mutation", "expected"),
    [
        (
            lambda drill: drill["on"].update({"pull_request": None}),
            "must be reachable only by workflow_dispatch",
        ),
        (
            lambda drill: drill["on"]["workflow_dispatch"]["inputs"]["source_sha"].update(
                {"required": "false"}
            ),
            "source_sha must be required",
        ),
        (
            lambda drill: drill["jobs"]["drill-comparison"].update(
                {"permissions": {"contents": "write"}}
            ),
            "permissions must be exactly contents: read",
        ),
        (
            lambda drill: drill["jobs"]["build-unsigned-ubuntu"]["steps"].append(
                {"name": "Leak", "run": "echo ${{ secrets.ANDROID_KEYSTORE_BASE64 }}"}
            ),
            "must never reference Android signing secrets",
        ),
        (
            lambda drill: drill["jobs"]["drill-comparison"]["steps"].append(
                {"name": "Reuse", "run": "echo silentsuite-android-unsigned-${{ inputs.source_sha }}"}
            ),
            "must not produce or consume the release lane artifact",
        ),
        (
            lambda drill: drill["jobs"][REBUILD_JOB]["steps"].__setitem__(
                0, {"name": "Install the Debian build environment", "run": "apt-get install -y curl"}
            ),
            "has drifted from the release lane's",
        ),
        (
            lambda drill: drill["jobs"]["build-unsigned-ubuntu"].update(
                {"environment": "android-release"}
            ),
            "must not bind a deployment environment",
        ),
    ],
    ids=(
        "extra-trigger",
        "optional-source",
        "write-permission",
        "signing-secret",
        "release-artifact",
        "drifted-step",
        "protected-environment",
    ),
)
def test_signing_boundary_fails_closed_on_a_weakened_drill(mutation, expected):
    violations = drill_violations(mutation)

    assert any(expected in violation for violation in violations), violations


def test_release_lane_stays_workflow_call_only():
    release = workflow(RELEASE_WORKFLOW)
    events = release[True] if True in release else release["on"]

    # The drill exists so this never has to gain a dispatch trigger.
    assert set(events) == {"workflow_call"}


def test_signing_boundary_pins_the_comparison_helper_bytes():
    checker = load_boundary_checker()

    assert "verify-android-build-reproducibility.py" in checker.TRUSTED_HELPERS
    assert (
        checker.EXPECTED_REPRODUCIBILITY_HELPER_SHA256
        == hashlib.sha256(COMPARISON.read_bytes()).hexdigest()
    )


def test_signing_boundary_still_passes_end_to_end():
    checker = load_boundary_checker()

    assert checker.check(ROOT) == []
