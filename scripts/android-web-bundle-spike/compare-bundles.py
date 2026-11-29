#!/usr/bin/env python3
"""Compare file inventories and decompressed APK web asset contents."""

import argparse
import hashlib
from pathlib import Path
from zipfile import ZipFile


def read_bundle(directory):
    return {
        path.relative_to(directory).as_posix(): path.read_bytes()
        for path in directory.rglob("*")
        if path.is_file()
    }


def read_apk(apk):
    prefix = "assets/webapp/"
    assets = {}
    with apk.open("rb") as stream:
        print(f"{apk} sha256 {hashlib.file_digest(stream, 'sha256').hexdigest()}")
    with ZipFile(apk) as archive:
        for entry in archive.infolist():
            if entry.is_dir() or not entry.filename.startswith(prefix):
                continue
            name = entry.filename.removeprefix(prefix)
            if name in assets:
                raise SystemExit(f"{apk}: duplicate web asset {name}")
            assets[name] = archive.read(entry)
    return assets


def compare(reference_label, reference, label, candidate):
    differences = sorted(
        path for path in reference.keys() | candidate.keys()
        if reference.get(path) != candidate.get(path)
    )
    if differences:
        print(f"{label} vs {reference_label}: {len(differences)} differences (first 15: {differences[:15]})")
        return False
    print(f"{label} vs {reference_label}: all {len(reference)} files match byte for byte")
    return True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ubuntu", type=Path)
    parser.add_argument("debian", type=Path)
    parser.add_argument("--apk", type=Path)
    args = parser.parse_args()

    bundles = {"Ubuntu": read_bundle(args.ubuntu), "Debian": read_bundle(args.debian)}
    if args.apk:
        bundles["F-Droid APK"] = read_apk(args.apk)
    for label, bundle in bundles.items():
        if not bundle.get("manifest.json"):
            raise SystemExit(f"{label}: missing or empty manifest.json")
        print(f"{label}: {len(bundle)} files, manifest sha256 {hashlib.sha256(bundle['manifest.json']).hexdigest()}")

    matches = [compare("Ubuntu", bundles["Ubuntu"], "Debian", bundles["Debian"])]
    if args.apk:
        matches.extend(
            compare(label, bundles[label], "F-Droid APK", bundles["F-Droid APK"])
            for label in ("Ubuntu", "Debian")
        )
    return int(not all(matches))


if __name__ == "__main__":
    raise SystemExit(main())
