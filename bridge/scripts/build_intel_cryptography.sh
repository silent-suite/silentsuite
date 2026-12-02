#!/usr/bin/env bash
# Run from bridge/ after installing its hash-locked build/runtime requirements.
set -euo pipefail

[[ "$(uname -sm)" == "Darwin x86_64" ]]
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
openssl_dir=$(brew --prefix openssl@3)
test -f "$openssl_dir/lib/libcrypto.a"
test -f "$openssl_dir/lib/libssl.a"
runner_python=$(command -v python)
"$runner_python" -m venv "$build/venv"
python -m pip --python "$build/venv/bin/python" install --disable-pip-version-check \
  --require-hashes --only-binary=:all: -r requirements-cryptography-build.txt
PATH="$build/venv/bin:$PATH" OPENSSL_DIR="$openssl_dir" OPENSSL_STATIC=1 MATURIN_PEP517_ARGS=--locked \
  "$runner_python" -m pip --python "$build/venv/bin/python" wheel --disable-pip-version-check --no-cache-dir \
    --no-deps --no-build-isolation --check-build-dependencies --require-hashes --no-binary=cryptography \
    -w "$build/wheel" -r requirements-cryptography-sdist.txt
python -m pip install --disable-pip-version-check --no-deps --no-index "$build"/wheel/cryptography-*.whl
