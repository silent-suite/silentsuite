"""Check that a frozen Bridge binary carries the etebase native module this build tested.

Usage: python scripts/check_frozen_etebase.py <frozen-binary> [--verify-linux-openssl]

Run in the release build environment after PyInstaller. It reads the binary's
PyInstaller archive and asserts that the bundled etebase extension is the one
installed here (which the SDK continuity lanes exercise), and on Windows that
python3.dll, which abi3 extensions link against, is bundled too. Loading the module
inside the binary is checked separately by running it with --list-accounts.

On Linux and Windows PyInstaller bundles the file unchanged, so the whole file must
match. On macOS it rewrites load paths and re-signs the copy it bundles, so there the
machine code (the __TEXT,__text section) must match instead. Linux release builds
also check the OpenSSL version and linkage in the packaged Etebase ELF and
the GLIBC requirements of the standalone executable and every bundled ELF.
"""

import argparse
import hashlib
import os
import platform
import re
import struct
import subprocess
import sys
import tempfile
from pathlib import Path

import etebase.etebase_python as native
from PyInstaller.archive.readers import CArchiveReader


def macho_text(data: bytes) -> bytes:
    """The __TEXT,__text section of a thin 64-bit Mach-O."""
    magic, _, _, _, ncmds = struct.unpack_from("<IiiII", data, 0)
    if magic != 0xFEEDFACF:
        sys.exit(f"ERROR: not a thin 64-bit Mach-O (magic {magic:#x})")
    offset = 32
    for _ in range(ncmds):
        cmd, size = struct.unpack_from("<II", data, offset)
        if cmd == 0x19:  # LC_SEGMENT_64
            nsects = struct.unpack_from("<I", data, offset + 64)[0]
            for index in range(nsects):
                section = offset + 72 + index * 80
                name, segment = data[section : section + 16], data[section + 16 : section + 32]
                if name.rstrip(b"\0") == b"__text" and segment.rstrip(b"\0") == b"__TEXT":
                    length = struct.unpack_from("<Q", data, section + 40)[0]
                    start = struct.unpack_from("<I", data, section + 48)[0]
                    return data[start : start + length]
        offset += size
    sys.exit("ERROR: no __TEXT,__text section")


def fingerprint(data: bytes) -> str:
    return hashlib.sha256(macho_text(data) if sys.platform == "darwin" else data).hexdigest()


def check_linux_openssl(installed: Path, frozen: bytes) -> None:
    expected_version = b"3.5.10"
    # OpenSSL exposes the bare release string and the full version text. Check the
    # bytes in this extension, where the private static library is linked.
    if not re.search(rb"(?:\x00|OpenSSL )" + re.escape(expected_version) + rb"(?:\x00| )", frozen):
        sys.exit(f"ERROR: frozen etebase lacks the OpenSSL {expected_version.decode()} version marker")
    # The caller already proved the installed file and archive member are identical.
    dynamic = subprocess.check_output(["readelf", "--dynamic", str(installed)], text=True)
    if re.search(r"\(NEEDED\).*\[lib(?:ssl|crypto)(?:-[^\]]+)?\.so(?:[.\]])", dynamic):
        sys.exit("ERROR: frozen etebase dynamically links OpenSSL")
    print(f"frozen etebase contains static OpenSSL {expected_version.decode()}")



def glibc_requirement(elf: Path) -> tuple[int, ...]:
    versions = subprocess.check_output(
        ["readelf", "--version-info", str(elf)], env={**os.environ, "LC_ALL": "C"}, text=True
    )
    names = re.findall(r"\bName: GLIBC_(\d+(?:\.\d+)+)\b", versions)
    return max((tuple(map(int, name.split("."))) for name in names), default=(0,))


def check_linux_glibc(binary: Path, archive: CArchiveReader) -> None:
    # Maximum version needed by the previous standalone release on each architecture.
    floors = {"x86_64": (2, 35), "aarch64": (2, 38)}
    machine = platform.machine()
    if machine not in floors:
        sys.exit(f"ERROR: no frozen Bridge GLIBC floor is recorded for {machine}")
    floor = floors[machine]
    highest = glibc_requirement(binary)
    if highest == (0,):
        sys.exit("ERROR: no GLIBC version requirements found for the frozen executable")
    highest_member = binary.name
    with tempfile.TemporaryDirectory() as scratch:
        # Keep one member at a time. This also covers feature-specific native
        # libraries PyInstaller may load after the basic CLI smoke.
        elf = Path(scratch) / "member.elf"
        for name, (_, _, _, _, kind) in archive.toc.items():
            if kind not in {"b", "x"}:
                continue
            data = archive.extract(name)
            if not data.startswith(b"\x7fELF"):
                continue
            elf.write_bytes(data)
            needed = glibc_requirement(elf)
            if needed > highest:
                highest, highest_member = needed, name
    highest_text = ".".join(map(str, highest))
    floor_text = ".".join(map(str, floor))
    if highest > floor:
        sys.exit(f"ERROR: {highest_member} requires GLIBC {highest_text}, above {machine} floor {floor_text}")
    print(f"frozen Bridge requires at most GLIBC {highest_text} on {machine} (limit {floor_text})")

def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary")
    parser.add_argument("--verify-linux-openssl", action="store_true")
    args = parser.parse_args()
    if args.verify_linux_openssl and sys.platform != "linux":
        parser.error("--verify-linux-openssl requires a Linux release build")
    binary = args.binary
    archive = CArchiveReader(binary)
    pyz = archive.open_embedded_archive("PYZ.pyz")
    backend = {
        "linux": "keyring.backends.SecretService",
        "darwin": "keyring.backends.macOS",
        "win32": "keyring.backends.Windows",
    }[sys.platform]
    for module in (backend, "silentsuite_bridge.external_host_store", "cryptography.hazmat.primitives.ciphers.aead"):
        if module not in pyz.toc:
            sys.exit(f"ERROR: frozen Bridge lacks {module}")
    if not any(name.replace("\\", "/").startswith("cryptography/hazmat/bindings/_rust.") for name in archive.toc):
        sys.exit("ERROR: frozen Bridge lacks the cryptography native binding")
    bundled = [name for name in archive.toc if Path(name).name.startswith("etebase_python.")]
    if len(bundled) != 1:
        sys.exit(f"ERROR: expected one bundled etebase extension, found {bundled}")
    installed = Path(native.__file__)
    what = "__TEXT,__text sha256" if sys.platform == "darwin" else "sha256"
    frozen = archive.extract(bundled[0])
    frozen_sha = fingerprint(frozen)
    installed_sha = fingerprint(installed.read_bytes())
    print(f"bundled {bundled[0]} {what} {frozen_sha}")
    print(f"installed {installed} {what} {installed_sha}")
    if frozen_sha != installed_sha:
        sys.exit("ERROR: the bundled etebase extension is not the installed one")
    if args.verify_linux_openssl:
        check_linux_openssl(installed, frozen)
        check_linux_glibc(Path(binary), archive)
    if sys.platform == "win32" and not any(Path(name).name.lower() == "python3.dll" for name in archive.toc):
        sys.exit("ERROR: python3.dll (needed by the abi3 etebase extension) is not bundled")
    print("frozen etebase extension check passed")


if __name__ == "__main__":
    main()
