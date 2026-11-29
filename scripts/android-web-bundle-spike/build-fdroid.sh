#!/usr/bin/env bash
# Run inside fdroiddata CI's buildserver image. /experiment is a fresh bind mount.
set -euo pipefail

source /etc/profile.d/bsenv.sh
readonly fdroiddata_revision=ace7cba239dec264e32ddd65f1b5e714e5a05cd6
readonly fdroidserver_revision=fa7b54e637963337877cd31645d364a467f490f7
readonly app=io.silentsuite.android

# Match the base SDK setup used by fdroiddata CI. fdroid build runs the recipe's
# own sudo commands and removes sudo before checking out and building the app.
apt-get update
apt-get install -y --no-install-recommends python3-yaml sudo openjdk-21-jdk-headless
sdkmanager "platform-tools" "build-tools;31.0.0"
git init -q "$fdroidserver"
git -C "$fdroidserver" fetch --depth=1 https://gitlab.com/fdroid/fdroidserver.git "$fdroidserver_revision"
git -C "$fdroidserver" checkout --detach FETCH_HEAD

cd /experiment
install -d -o vagrant -g vagrant metadata srclibs
recipe_base="https://gitlab.com/fdroid/fdroiddata/-/raw/$fdroiddata_revision"
curl --fail --silent --show-error --location --retry 3 \
  "$recipe_base/metadata/$app.yml" -o metadata-upstream.yml
curl --fail --silent --show-error --location --retry 3 \
  "$recipe_base/srclibs/reproducible-apk-tools.yml" -o srclibs/reproducible-apk-tools.yml
sha256sum --check --strict <<'SUMS'
f28aaf770c1211803625fc1d04ffac48082c549fe09da1dc42d4425ee9196781  metadata-upstream.yml
fc0150bf5fbef95ad6d7d590a3b33e0c34b51e4f874d39f4ac2a7554055362aa  srclibs/reproducible-apk-tools.yml
SUMS

python3 - "$app" "$SOURCE_SHA" <<'PY'
import re
import sys
from pathlib import Path

import yaml

app, source = sys.argv[1:]
if not re.fullmatch(r"[0-9a-f]{40}", source):
    raise SystemExit("Expected an exact source commit")
recipe = yaml.safe_load(Path("metadata-upstream.yml").read_text())
latest = recipe["Builds"][-1]
assert latest["versionCode"] == 38 and latest["versionName"] == "0.5.21-beta.2"
latest.update(commit=source, versionName="0.5.22-beta", versionCode=39)
# PyYAML reads bare "yes" as a boolean. F-Droid expects the literal Gradle mode.
latest["gradle"] = ["yes"]
# The image provisioning removes xz-utils. The verified Node tarball needs it.
latest["sudo"].append("apt-get install -y xz-utils")
latest["build"].append("(cd ../.. && bash scripts/android-web-bundle-spike/build-bundle.sh)")
recipe["Builds"] = [latest]
recipe.update(CurrentVersion=latest["versionName"], CurrentVersionCode=latest["versionCode"])
# This experimental commit has no published APK to verify or publish.
del recipe["Binaries"]
del recipe["AllowedAPKSigningKeys"]
Path(f"metadata/{app}.yml").write_text(yaml.safe_dump(recipe, sort_keys=False))
PY

cat > config.yml <<'YAML'
sdk_path: /opt/android-sdk
gradle: /usr/local/bin/gradle
YAML
chown -R vagrant:vagrant /experiment "$fdroidserver"
chmod 0600 config.yml

runuser -u vagrant -- env \
  PATH="$fdroidserver:$PATH" PYTHONPATH="$fdroidserver:$fdroidserver/examples" \
  HOME="$home_vagrant" GRADLE_USER_HOME="$home_vagrant/.gradle" PYTHONUNBUFFERED=1 \
  bash -e -c '
    unset CI
    fdroid fetchsrclibs "$1" --verbose
    fdroid build --verbose --test --refresh-scanner --on-server --no-tarball "$1"
  ' _ "$app:39"
test -s "tmp/${app}_39.apk"
