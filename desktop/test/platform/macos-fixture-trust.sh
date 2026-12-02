#!/usr/bin/env bash
# Run the fixture suite with a fresh TLS root on a disposable GitHub runner.
set -euo pipefail

if [[ $# -lt 2 ]]; then
  printf 'Usage: %s CA_CERT COMMAND [ARGS...]\n' "${0##*/}" >&2
  exit 2
fi
if [[ $(uname -s) != Darwin || ${GITHUB_ACTIONS:-} != true || ${RUNNER_ENVIRONMENT:-} != github-hosted ]]; then
  printf 'Fixture trust requires a GitHub-hosted macOS runner.\n' >&2
  exit 2
fi

source_cert=$1
shift
scratch=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/ss-fixture-trust.XXXXXXXX")
ca_cert=$scratch/fixture-ca.pem
keychain=$scratch/fixture.keychain-db
child_pid=
trust_attempted=0
search_list_changed=0

run_trust_command() {
  # SecurityAgent authorization can wait for interaction on some runner images.
  perl -e 'alarm 30; exec @ARGV or die "exec security: $!\n"' security "$@"
}

cleanup() {
  local status=$? cleanup_failed=0
  trap - EXIT
  trap '' HUP INT TERM
  if [[ $trust_attempted == 1 ]]; then
    run_trust_command remove-trusted-cert "$ca_cert" || cleanup_failed=1
  fi
  if [[ $search_list_changed == 1 ]]; then
    security list-keychains -d user -s ${original_keychains[@]+"${original_keychains[@]}"} || cleanup_failed=1
  fi
  if [[ -e $keychain ]]; then
    security delete-keychain "$keychain" || cleanup_failed=1
  fi
  rm -f -- "$ca_cert" || cleanup_failed=1
  rmdir -- "$scratch" || cleanup_failed=1
  if [[ $cleanup_failed == 1 ]]; then
    printf 'macOS fixture trust cleanup failed.\n' >&2
    if [[ $status == 0 ]]; then
      status=1
    fi
  fi
  exit "$status"
}

interrupted() {
  trap '' HUP INT TERM
  if [[ -n $child_pid ]]; then
    kill -TERM "$child_pid" 2>/dev/null || true
    wait "$child_pid" || true
  fi
  exit "$1"
}

trap cleanup EXIT
trap 'interrupted 129' HUP
trap 'interrupted 130' INT
trap 'interrupted 143' TERM

# Copy only the public X.509 certificate, so cleanup uses the same bytes even
# if the command deletes the original fixture directory.
openssl x509 -in "$source_cert" -out "$ca_cert"
if ! openssl x509 -in "$ca_cert" -noout -text | grep 'CA:TRUE' >/dev/null; then
  printf 'The fixture certificate must be a CA.\n' >&2
  exit 2
fi
fingerprint=$(openssl x509 -in "$ca_cert" -noout -sha256 -fingerprint)
fingerprint=$(printf '%s' "${fingerprint#*=}" | tr -d ':' | tr '[:lower:]' '[:upper:]')
[[ $fingerprint =~ ^[0-9A-F]{64}$ ]]

# A fixture invocation owns a newly generated CA. Never replace or delete an
# existing certificate with the same fingerprint.
existing_certificates=$(security find-certificate -a -Z)
if grep -Fqx "SHA-256 hash: $fingerprint" <<< "$existing_certificates"; then
  printf 'The fixture CA is already on the keychain search list.\n' >&2
  exit 2
fi

# Preserve each quoted path as one argument; never evaluate the CLI output.
search_list=$(security list-keychains -d user)
original_keychains=()
quoted_path='^[[:space:]]*"(.+)"[[:space:]]*$'
while IFS= read -r line; do
  [[ -n $line ]] || continue
  if [[ ! $line =~ $quoted_path ]]; then
    printf 'Could not parse the user keychain search list.\n' >&2
    exit 2
  fi
  original_keychains+=("${BASH_REMATCH[1]}")
done <<< "$search_list"

keychain_password=$(openssl rand -hex 16)
security create-keychain -p "$keychain_password" "$keychain"
security unlock-keychain -p "$keychain_password" "$keychain"
security set-keychain-settings "$keychain"
search_list_changed=1
security list-keychains -d user -s ${original_keychains[@]+"${original_keychains[@]}"} "$keychain"

trust_attempted=1
run_trust_command add-trusted-cert -r trustRoot -p ssl -k "$keychain" "$ca_cert"
"$@" <&0 &
child_pid=$!
wait "$child_pid"
