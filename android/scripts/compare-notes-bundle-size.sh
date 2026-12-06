#!/usr/bin/env bash
# Run after the unsigned CI build, from a clean repository checkout.
set -euo pipefail

pages=apps/web/app/lib/android-pages.json
route='apps/web/app/(app)/notes/page.tsx'
dist=apps/web/android-bundle/dist/webapp
base="${1-}"
if [[ -z "$base" ]]; then
  exit 0
fi
base_pages="$(git show "$base:$pages")"
if [[ "$base_pages" == *'"/notes/"'* ]]; then
  exit 0
fi

git diff --exit-code HEAD -- "$pages" "$route"
scratch="$(mktemp -d)"
cp "$pages" "$scratch/pages.json"
cp "$route" "$scratch/notes.tsx"
cleanup() {
  cp "$scratch/pages.json" "$pages"
  cp "$scratch/notes.tsx" "$route"
  if [[ -d "$scratch/webapp" ]]; then
    rm -rf -- "$dist"
    mv "$scratch/webapp" "$dist"
  fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT

packages=(android/app/build/outputs/apk/release/*.apk android/app/build/outputs/bundle/release/*.aab)
package_sizes() {
  python3 - "$@" <<'PY'
import sys
from pathlib import Path
from zipfile import ZipFile

for argument in sys.argv[1:]:
    path = Path(argument)
    prefixes = ("assets/webapp/", "base/assets/webapp/")
    with ZipFile(path) as archive:
        web_bytes = sum(entry.compress_size for entry in archive.infolist() if entry.filename.startswith(prefixes))
    print(f"{path.suffix[1:]}: {path.stat().st_size} total bytes, {web_bytes} compressed web entry bytes")
PY
}

echo 'With Notes'
package_sizes "${packages[@]}"
cp "$(git rev-parse --git-path index)" "$scratch/index"
export GIT_INDEX_FILE="$scratch/index"
git update-index --force-remove -- "$route"
rm -- "$route"
sed -i '\|^  "/notes/",$|d' "$pages"
mv "$dist" "$scratch/webapp"

echo 'Without the Notes route and its editor graph'
bash android/scripts/build-web-bundle.sh
(
  cd android
  ./gradlew assembleRelease bundleRelease --no-daemon \
    -PrequireEtebase16Kb=true -PrequireConscryptR28=true -PrequireReproducibleJdk=true
)
python3 scripts/verify-android-build-reproducibility.py --web-bundle "$dist" --check-web-assets "${packages[@]}"
package_sizes "${packages[@]}"
