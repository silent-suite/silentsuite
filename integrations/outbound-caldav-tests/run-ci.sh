#!/usr/bin/env bash
set -euo pipefail

root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
cd "$root"
candidate=${1:?Pass the exact candidate SHA}
test "$(git rev-parse HEAD)" = "$candidate"
test -z "$(git status --porcelain --untracked-files=normal)"

fixture=integrations/outbound-caldav-tests
scratch=$(mktemp -d)
image="silentsuite-caldav-interop:$candidate"
trap 'rm -rf "$scratch"' EXIT

# Keep the offline runtime checkout free of .git and local configuration files.
prepared="$scratch/build/prepared"
mkdir -p "$scratch/repo" "$scratch/tls" "$prepared"
git archive "$candidate" server packages/core apps/web/app/lib/outbound-caldav "$fixture" patches/etebase@0.43.1.patch \
  | tar -xf - -C "$scratch/repo"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
  -subj '/CN=127.0.0.1' -addext 'subjectAltName=IP:127.0.0.1' \
  -keyout "$scratch/tls/key.pem" -out "$scratch/tls/cert.pem" > /dev/null 2>&1

# The fixture loads the SDK's CommonJS entry. Apply that part of the production patch.
cp "$scratch/repo/$fixture/"{package.json,package-lock.json,upstream.mjs,run-adapter.mjs,scenario.mjs} "$prepared/"
cp -r "$scratch/repo/$fixture/caldiy-plumbing" "$prepared/"
npm --prefix "$prepared" ci --ignore-scripts --no-audit --no-fund
sdk="$prepared/node_modules/etebase"
sdk_patch="$scratch/repo/patches/etebase@0.43.1.patch"
sdk_entry="$sdk/dist/lib-cjs/Etebase.js"
test "$(node -p 'require.resolve("etebase", { paths: [process.argv[1]] })' "$prepared")" = "$sdk_entry"
unpatched_entry=$(git hash-object "$sdk_entry")
git -C "$sdk" apply --include='dist/lib-cjs/*' -- "$sdk_patch"
git -C "$sdk" apply --reverse --check --include='dist/lib-cjs/*' -- "$sdk_patch"
test "$(git hash-object "$sdk_entry")" != "$unpatched_entry"
node "$prepared/upstream.mjs" "$prepared/caldiy"

# Only dependency preparation has network access.
cp "$scratch/repo/server/"{requirements.txt,requirements-dev.txt} "$scratch/build/"
docker build --file "$scratch/repo/$fixture/Dockerfile" \
  --build-arg "CANDIDATE_SHA=$candidate" --tag "$image" "$scratch/build"
test "$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$image")" = "$candidate"

docker run --rm --init --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --user "$(id -u):$(id -g)" \
  --memory 1g --cpus 2 --pids-limit 128 \
  --tmpfs /tmp:rw,nosuid,nodev,noexec,size=128m,mode=1777 \
  --mount "type=bind,source=$scratch/repo,target=/repo,readonly" \
  --mount "type=bind,source=$scratch/tls,target=/tls,readonly" \
  "$image"
