#!/usr/bin/env python3
"""Compare two Android builds under F-Droid's signature-copy byte contract.

F-Droid publishes a developer-signed APK only when it can rebuild the same
bytes from the public source. Its check is not "both APKs install and work": it
strips the signature files from the published APK, rebuilds from source, and
requires every remaining entry to match byte for byte. The 0.5.4-beta attempt
failed that way — 2509 of 2517 unsigned entries matched — which is a pass for
every other kind of test and a hard failure for this one.

This implements the same comparison so it can run *before* a release is signed,
between two independent source builds, instead of being discovered afterwards
by someone else's CI:

  * entry inventory and archive order;
  * per-entry compression method, CRC-32, uncompressed length and content;
  * the whole-file digest, when neither side carries a signature.

Signature material is excluded exactly as apksigcopier excludes it, so a
published signed APK can be compared against a fresh unsigned build: the v1
entries under META-INF are skipped, and an APK carrying a v2/v3 signing block
is recognised by that block's magic so the container digest — which the block
necessarily changes — is reported rather than compared. Local header extra
fields are never compared: they carry zipalign's padding, which is applied
after the build this gate is about.

Exits non-zero on any difference, and prints the mismatching entries rather
than only a verdict, because "which 8 of 2517" is the whole diagnosis.
"""

from __future__ import annotations

import argparse
from collections.abc import Iterable
import hashlib
import json
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from dataclasses import dataclass
from pathlib import Path

# Exactly what apksigcopier treats as signature material.
SIGNATURE_ENTRY = re.compile(
    r"^META-INF/(MANIFEST\.MF|[^/]+\.(SF|RSA|DSA|EC))$", re.IGNORECASE
)
# A v2/v3-signed APK need carry no META-INF entry at all: its signature lives in
# the APK Signing Block, between the last entry and the central directory. The
# block's magic is the only way to see it without parsing the whole container.
APK_SIGNING_BLOCK_MAGIC = b"APK Sig Block 42"
WEB_NOTICES = {"LICENSE-AGPL-3.0.txt", "OFL.txt", "THIRD-PARTY-NOTICES.txt"}


@dataclass(frozen=True)
class Entry:
    name: str
    compress_type: int
    crc: int
    size: int
    content: bytes

    def metadata(self) -> tuple[int, int, int]:
        return (self.compress_type, self.crc, self.size)


@dataclass
class Archive:
    path: Path
    digest: str
    signed: bool
    entries: list[Entry]

    @property
    def by_name(self) -> dict[str, Entry]:
        return {entry.name: entry for entry in self.entries}

    @property
    def order(self) -> list[str]:
        return [entry.name for entry in self.entries]


def read_archive(path: Path) -> Archive:
    if not path.is_file():
        raise SystemExit(f"error: {path} is not a file")
    raw = path.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    entries: list[Entry] = []
    signed = APK_SIGNING_BLOCK_MAGIC in raw
    with zipfile.ZipFile(path) as archive:
        for info in archive.infolist():
            if SIGNATURE_ENTRY.match(info.filename):
                signed = True
                continue
            entries.append(
                Entry(
                    name=info.filename,
                    compress_type=info.compress_type,
                    crc=info.CRC,
                    size=info.file_size,
                    content=archive.read(info.filename),
                )
            )
    return Archive(path=path, digest=digest, signed=signed, entries=entries)


def compare(reference: Archive, candidate: Archive) -> tuple[list[str], int, int]:
    """Return (differences, matched, total-considered)."""
    differences: list[str] = []
    reference_entries = reference.by_name
    candidate_entries = candidate.by_name

    missing = sorted(set(reference_entries) - set(candidate_entries))
    extra = sorted(set(candidate_entries) - set(reference_entries))
    for name in missing:
        differences.append(f"{name}: present in the reference build, absent from the candidate")
    for name in extra:
        differences.append(f"{name}: present in the candidate build, absent from the reference")

    shared = sorted(set(reference_entries) & set(candidate_entries))
    matched = 0
    for name in shared:
        left = reference_entries[name]
        right = candidate_entries[name]
        if left.metadata() != right.metadata():
            differences.append(
                f"{name}: entry metadata differs "
                f"(method/crc/size {left.metadata()} vs {right.metadata()})"
            )
        elif left.content != right.content:
            differences.append(
                f"{name}: content differs ({len(left.content)} bytes, "
                f"sha256 {hashlib.sha256(left.content).hexdigest()[:16]} vs "
                f"{hashlib.sha256(right.content).hexdigest()[:16]})"
            )
        else:
            matched += 1

    if reference.order != candidate.order:
        differences.append(
            "archive entry order differs; APK entry order is part of the compared bytes"
        )

    total = len(set(reference_entries) | set(candidate_entries))
    return differences, matched, total


def read_web_bundle(root: Path) -> dict[str, bytes]:
    files = {path.relative_to(root).as_posix(): path.read_bytes()
             for path in root.rglob("*") if path.is_file()}
    try:
        manifest = json.loads(files["manifest.json"])
        expected = {"manifest.json", *WEB_NOTICES}
        for entry in manifest["files"].values():
            name = entry["asset"]
            digest = entry["sha256"]
            if not re.fullmatch(r"[0-9a-f]{64}", digest) or not re.fullmatch(rf"files/{digest}\.[a-z0-9]+", name):
                raise ValueError(f"invalid manifest asset {name}")
            if hashlib.sha256(files[name]).hexdigest() != digest:
                raise ValueError(f"{name} does not match the manifest digest")
            expected.add(name)
        if expected != set(files) or not manifest["files"] or not all(files[name] for name in WEB_NOTICES):
            raise ValueError("bundle inventory or notices do not match the manifest contract")
    except (KeyError, TypeError, ValueError, AttributeError) as exc:
        raise ValueError(f"invalid web bundle at {root}: {exc}") from exc
    return files


def compare_packaged_web_bundle(path: Path, expected: dict[str, bytes]) -> list[str]:
    prefix = "base/assets/webapp/" if path.suffix == ".aab" else "assets/webapp/"
    actual = {}
    differences = []
    with zipfile.ZipFile(path) as archive:
        for info in archive.infolist():
            if not info.filename.startswith(prefix) or info.is_dir():
                continue
            name = info.filename.removeprefix(prefix)
            if name in actual:
                differences.append(f"{path}: duplicate {prefix}{name}")
            actual[name] = archive.read(info)
    for name in sorted(expected.keys() | actual.keys()):
        if expected.get(name) != actual.get(name):
            differences.append(f"{path}: {prefix}{name} differs from the built web bundle or is missing")
    return differences


WEB_HOME_FLAG_CLASS = "  Class descriptor  : 'Lio/silentsuite/sync/ui/webapp/WebHomeBuildFlag;'"
WEB_HOME_FLAG_METHOD = "      name          : 'compiledEnabled'"
WEB_HOME_FLAG_TYPE = "      type          : '()Z'"
DEX_INSTRUCTION = re.compile(r"^[0-9a-f]+: [0-9a-f. ]+\|[0-9a-f]+: (.*)$")
BOOLEAN_CONSTANT = re.compile(r"const/(?:4|16) (v[0-9]+), #int ([01])(?: // #[0-9a-f]+)?")


def compiled_web_home_values(lines: Iterable[str]) -> list[bool]:
    """Read the kept static Boolean accessor from the SDK dexdump disassembly."""
    in_class = False
    classes = 0
    methods: list[list[str]] = []
    method: list[str] | None = None
    for raw_line in lines:
        line = raw_line.rstrip("\r\n")
        if line.startswith("  Class descriptor"):
            in_class = line == WEB_HOME_FLAG_CLASS
            classes += int(in_class)
            method = None
        elif in_class and line.startswith("      name"):
            method = [] if line == WEB_HOME_FLAG_METHOD else None
            if method is not None:
                methods.append(method)
        elif method is not None:
            if line == WEB_HOME_FLAG_TYPE or line == "      catches       : (none)":
                method.append(line)
            instruction = DEX_INSTRUCTION.fullmatch(line)
            if instruction:
                method.append(instruction[1])

    if classes != len(methods):
        raise ValueError("missing or duplicate web home flag method")
    values = []
    for method in methods:
        if len(method) != 4 or method[0] != WEB_HOME_FLAG_TYPE or method[3] != "      catches       : (none)":
            raise ValueError("unexpected web home flag method layout")
        constant = BOOLEAN_CONSTANT.fullmatch(method[1])
        if not constant or method[2] != f"return {constant[1]}":
            raise ValueError("web home flag must return a Boolean constant")
        values.append(constant[2] == "1")
    return values


def check_web_home_enabled(package: Path, dexdump: Path) -> str | None:
    directory = "base/dex/" if package.suffix == ".aab" else ""
    dex_entry = re.compile(re.escape(directory) + r"classes[0-9]*\.dex")
    try:
        with zipfile.ZipFile(package) as archive, tempfile.TemporaryDirectory() as workdir:
            dex_files = [entry for entry in archive.infolist() if dex_entry.fullmatch(entry.filename)]
            if not dex_files or len({entry.filename for entry in dex_files}) != len(dex_files):
                raise ValueError("missing or duplicate DEX entries")
            dex_path = Path(workdir) / "classes.dex"
            values = []
            for entry in dex_files:
                with archive.open(entry) as source, dex_path.open("wb") as target:
                    shutil.copyfileobj(source, target)
                with subprocess.Popen(
                    [str(dexdump), "-d", str(dex_path)],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    encoding="utf-8",
                    errors="replace",
                ) as dump:
                    values.extend(compiled_web_home_values(dump.stdout))
                    if dump.wait() != 0:
                        raise ValueError("dexdump failed")
            if values != [True]:
                raise ValueError("expected exactly one compiled web home flag with value true")
    except (OSError, ValueError, zipfile.BadZipFile) as exc:
        return f"{package}: {exc}"
    print(f"{package}: compiled web home flag is true")
    return None


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reference", type=Path, help="Baseline APK")
    parser.add_argument("--candidate", type=Path, help="Independently rebuilt APK")
    parser.add_argument("--web-bundle", type=Path, help="Generated webapp directory used to verify package entries")
    parser.add_argument("--aab", type=Path, help="Release AAB to compare with both APKs and the independent web bundle")
    parser.add_argument("--check-web-assets", type=Path, nargs="+", help="Check web assets only in these APKs and AABs")
    parser.add_argument("--check-web-home-enabled", type=Path, metavar="DEXDUMP",
                        help="Use this SDK dexdump to require the compiled flag on in release packages "
                             "(web home ships; users opt in under Settings > Experimental)")
    parser.add_argument("--report", type=Path, help="Write a JSON verdict here")
    parser.add_argument(
        "--max-reported",
        type=int,
        default=40,
        help="Cap the printed difference list (the report keeps all of them)",
    )
    arguments = parser.parse_args()

    if arguments.check_web_assets:
        if not arguments.web_bundle or any((arguments.reference, arguments.candidate, arguments.aab, arguments.report)):
            parser.error("--check-web-assets requires --web-bundle and cannot be combined with APK comparison")
    elif not arguments.reference or not arguments.candidate or bool(arguments.aab) != bool(arguments.web_bundle):
        parser.error("APK comparison requires --reference and --candidate, with --aab and --web-bundle together")

    web_differences = []
    if arguments.check_web_home_enabled:
        if not arguments.aab and not arguments.check_web_assets:
            parser.error("--check-web-home-enabled requires an APK/AAB packaging check")
        packages = arguments.check_web_assets or [arguments.reference, arguments.candidate, arguments.aab]
        for package in packages:
            difference = check_web_home_enabled(package, arguments.check_web_home_enabled)
            if difference:
                web_differences.append(difference)
    if arguments.web_bundle:
        packages = arguments.check_web_assets or [arguments.reference, arguments.candidate, arguments.aab]
        try:
            bundle = read_web_bundle(arguments.web_bundle)
            for package in packages:
                web_differences.extend(compare_packaged_web_bundle(package, bundle))
        except (OSError, ValueError, zipfile.BadZipFile) as exc:
            web_differences.append(str(exc))
        if not web_differences:
            print(f"Web bundle verified: {len(bundle)} entries match in {len(packages)} packages")
    if arguments.check_web_assets:
        for difference in web_differences:
            print(difference, file=sys.stderr)
        return int(bool(web_differences))

    reference = read_archive(arguments.reference)
    candidate = read_archive(arguments.candidate)

    differences, matched, total = compare(reference, candidate)
    differences.extend(web_differences)

    # Two unsigned builds have nothing legitimate to differ by. Only when a
    # signature is involved does the container carry bytes this contract does
    # not own — the signing block, and zipalign's padding around it.
    container_compared = not reference.signed and not candidate.signed
    if container_compared and reference.digest != candidate.digest:
        differences.append(
            f"whole-file sha256 differs: {reference.digest} vs {candidate.digest}"
        )

    verdict = {
        "reference": str(reference.path),
        "candidate": str(candidate.path),
        "reference_sha256": reference.digest,
        "candidate_sha256": candidate.digest,
        "reference_signed": reference.signed,
        "candidate_signed": candidate.signed,
        "container_compared": container_compared,
        "entries_total": total,
        "entries_matched": matched,
        "differences": differences,
        "reproducible": not differences,
    }
    if arguments.report:
        arguments.report.parent.mkdir(parents=True, exist_ok=True)
        arguments.report.write_text(json.dumps(verdict, indent=2) + "\n", encoding="utf-8")

    print(f"reference: {reference.path} sha256 {reference.digest}")
    print(f"candidate: {candidate.path} sha256 {candidate.digest}")
    print(f"unsigned entries: {matched}/{total} matched")
    if not differences:
        print("Reproducibility contract satisfied: the two builds are byte-identical")
        return 0

    print(f"Reproducibility contract FAILED: {len(differences)} difference(s)")
    for difference in differences[: arguments.max_reported]:
        print(f"- {difference}")
    if len(differences) > arguments.max_reported:
        print(f"- … {len(differences) - arguments.max_reported} more")
    return 1


if __name__ == "__main__":
    sys.exit(main())
