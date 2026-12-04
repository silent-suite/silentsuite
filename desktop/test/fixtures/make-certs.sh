#!/usr/bin/env bash
# Throwaway fixture CA and one leaf certificate for *.ss-fixture.test and
# *.other-fixture.test. Desktop fixtures only; the key never leaves the machine.
#   make-certs.sh <dir>   writes <dir>/ca.pem, ca.key, leaf.pem, leaf.key
set -euo pipefail
dir=${1:?usage: make-certs.sh <dir>}
mkdir -p "$dir"
cd "$dir"
openssl req -x509 -newkey rsa:2048 -nodes -days 7 -sha256 \
  -keyout ca.key -out ca.pem \
  -subj "/CN=SilentSuite desktop fixture CA" \
  -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
  -addext "keyUsage=critical,keyCertSign,cRLSign" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -keyout leaf.key -out leaf.csr \
  -subj "/CN=ss-fixture.test" 2>/dev/null
cat > leaf.ext <<'EXT'
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:*.ss-fixture.test,DNS:*.other-fixture.test
EXT
openssl x509 -req -in leaf.csr -CA ca.pem -CAkey ca.key -CAcreateserial \
  -days 7 -sha256 -extfile leaf.ext -out leaf.pem 2>/dev/null
rm -f leaf.csr leaf.ext ca.srl
chmod 600 ca.key leaf.key
echo "fixture CA: $dir/ca.pem"
