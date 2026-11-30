#!/usr/bin/env bash
# Shared source inventory for the fixed-path builder and Gradle freshness check.
set -euo pipefail

bundle_git_prefix="$(git rev-parse --show-prefix)"
if [[ -n "$bundle_git_prefix" ]]; then
  echo 'Run the web bundle tools from the repository root.' >&2
  exit 1
fi
bundle_source_root="$(pwd -P)"

web_bundle_inputs() {
  git -C "$bundle_source_root" ls-files --cached -z -- \
    LICENSE .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml apps packages patches \
    android/scripts/build-web-bundle.sh android/scripts/reproducible-build-contract.sh \
    android/scripts/web-bundle-inputs.sh
}

# NUL-delimited sha256sum records bind the tracked path and file bytes in
# Git's index order. No timestamps, checkout paths, or commit IDs are hashed.
web_bundle_input_stamp() {
  web_bundle_inputs | xargs -0 -r sha256sum --zero -- | sha256sum | cut -d ' ' -f 1
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  web_bundle_input_stamp
fi
