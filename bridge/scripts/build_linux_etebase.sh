#!/usr/bin/env bash
# Run from bridge/ in the release build environment.
set -euo pipefail

build_dir=$(mktemp -d)
trap 'rm -rf "$build_dir"' EXIT
openssl_release=openssl-3.5.10
openssl_sha256=809c73022dfbda5dc7c6c6908cb838d59cbbace61c02f4e6b5cbf0b3c456ca03

curl --fail --silent --show-error --location --retry 3 \
    "https://github.com/openssl/openssl/releases/download/$openssl_release/$openssl_release.tar.gz" \
    --output "$build_dir/$openssl_release.tar.gz"
(
    cd "$build_dir"
    printf '%s  %s.tar.gz\n' "$openssl_sha256" "$openssl_release" | sha256sum --check --strict
    tar -xzf "$openssl_release.tar.gz"
    cd "$openssl_release"
    # Match the Linux defaults of the SDK's locked openssl-src builder. The
    # openssl-sys enables the legacy Cargo feature, so retain that provider.
    # The native-tls CA discovery and environment overrides are unchanged.
    ./Configure no-dso no-shared no-ssl3 no-tests no-comp no-zlib no-zlib-dynamic \
        no-md2 no-rc5 no-weak-ssl-ciphers no-camellia no-idea no-seed \
        -fPIC -O2 --prefix="$build_dir/openssl" --openssldir=/usr/local/ssl --libdir=lib
    make -j"$(nproc)"
    make install_sw
)

python -m venv "$build_dir/venv"
"$build_dir/venv/bin/python" -m pip install --disable-pip-version-check --require-hashes \
    --only-binary=:all: -r requirements-etebase-build.txt

# Use the sdist's Cargo.lock and select only the OpenSSL we just built.
PATH="$build_dir/venv/bin:$PATH" OPENSSL_NO_VENDOR=1 OPENSSL_STATIC=1 \
    OPENSSL_DIR="$build_dir/openssl" MATURIN_PEP517_ARGS=--locked \
    "$build_dir/venv/bin/python" -m pip wheel --disable-pip-version-check --no-cache-dir \
    --no-deps --no-build-isolation --check-build-dependencies --require-hashes \
    --no-binary=etebase -w "$build_dir/wheel" -r requirements-etebase-sdist.txt

python -m pip install --disable-pip-version-check --force-reinstall --no-deps --no-index \
    "$build_dir"/wheel/etebase-*.whl
