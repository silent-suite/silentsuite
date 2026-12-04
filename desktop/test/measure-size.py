"""Measure runtime files and a gzip archive without writing an archive to disk."""
import argparse
import gzip
import json
from pathlib import Path
import tarfile


def file_bytes(path):
    if path.is_file():
        return path.stat().st_size
    return sum(file.stat().st_size for file in path.rglob("*")
               if file.is_file() and not file.is_symlink())


class ByteCounter:
    size = 0

    def write(self, data):
        self.size += len(data)
        return len(data)

    def flush(self):
        pass


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("electron_dir", type=Path, help="directory unpacked by Electron's installer")
parser.add_argument("bundle_dir", type=Path, help="output of the production packager")
args = parser.parse_args()
desktop = Path(__file__).resolve().parents[1]
parts = {
    "electron": args.electron_dir,
    "app/main.mjs": desktop / "main.mjs",
    "app/destinations.mjs": desktop / "destinations.mjs",
    "app/package.json": desktop / "package.json",
    "app/bundle": args.bundle_dir,
}
for name, part in parts.items():
    if not part.exists():
        parser.error(f"{name} does not exist: {part}")

counter = ByteCounter()
with gzip.GzipFile(fileobj=counter, mode="wb", compresslevel=6, mtime=0) as compressed:
    with tarfile.open(fileobj=compressed, mode="w|") as archive:
        for name, part in parts.items():
            archive.add(part, arcname=name)

sizes = {name: file_bytes(part) for name, part in parts.items()}
print(json.dumps({
    "fileBytesByComponent": sizes,
    "unpackedFileBytes": sum(sizes.values()),
    "gzipArchiveBytes": counter.size,
}, indent=2))
