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
keychain=/Library/Keychains/System.keychain
child_pid=
trust_state=untouched
fixture_dir=${RUNNER_TEMP:?}/desktop-ca
disposable_fixture=false
if [[ $source_cert == "$fixture_dir/ca.pem" && ! -L $fixture_dir &&
      $# == 2 && $1 == node && $2 == desktop/test/platform-suite.mjs ]]; then
  disposable_fixture=true
  for file in ca.pem ca.key leaf.key; do
    [[ -f $fixture_dir/$file && ! -L $fixture_dir/$file ]] || exit 2
  done
fi

run_trust_command() {
  sudo -n /usr/bin/perl -e 'alarm 30; exec @ARGV or die "exec security: $!\n"' /usr/bin/security "$@"
}

cleanup() {
  local status=$? cleanup_failed=0 output certificates remove_status trust_timed_out=false
  trap - EXIT
  trap '' HUP INT TERM
  if [[ $trust_state != untouched ]]; then
    output=$(run_trust_command remove-trusted-cert -d "$ca_cert" 2>&1) || {
      remove_status=$?
      if [[ $remove_status == 142 && $status == 0 && $trust_state == added && $disposable_fixture == true ]]; then
        trust_timed_out=true
      elif [[ $trust_state != attempted || $output != 'SecTrustSettingsRemoveTrustSettings: The specified item could not be found in the keychain.' ]]; then
        printf 'Removing the fixture CA from admin trust returned %s. %s\n' "$remove_status" "$output" >&2
        cleanup_failed=1
      fi
    }
    # The certificate can be imported even when adding its trust setting fails.
    if certificates=$(security find-certificate -a -Z "$keychain"); then
      if [[ $trust_timed_out == true ]] && ! grep -Fqx "SHA-256 hash: $fingerprint" <<< "$certificates"; then
        cleanup_failed=1
      fi
      if [[ $trust_state == added ]] || grep -Fqx "SHA-256 hash: $fingerprint" <<< "$certificates"; then
        run_trust_command delete-certificate -Z "$fingerprint" "$keychain" || cleanup_failed=1
      fi
    else
      cleanup_failed=1
    fi
  fi
  if [[ $trust_timed_out == true ]]; then
    # The hosted VM is discarded after the job. Verify that only its admin
    # trust entry can remain before accepting the removal timeout.
    if [[ ! -d $fixture_dir || -L $fixture_dir ]] ||
       ! rm -f -- "$fixture_dir/ca.key" "$fixture_dir/leaf.key" ||
       [[ -e $fixture_dir/ca.key || -L $fixture_dir/ca.key ||
          -e $fixture_dir/leaf.key || -L $fixture_dir/leaf.key ]] ||
       ! certificates=$(security find-certificate -a -Z "$keychain") ||
       [[ $certificates == *"SHA-256 hash: $fingerprint"* ]]; then
      cleanup_failed=1
    fi
    if [[ $cleanup_failed == 0 ]]; then
      printf 'Admin trust removal timed out. Verified fixture keys and keychain certificate are gone before VM disposal.\n' >&2
    fi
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
existing_certificates=$(security find-certificate -a -Z "$keychain")
if grep -Fqx "SHA-256 hash: $fingerprint" <<< "$existing_certificates"; then
  printf 'The fixture CA is already in the system keychain.\n' >&2
  exit 2
fi

# Root can set admin trust on the hosted runner without a SecurityAgent prompt.
trust_state=attempted
run_trust_command add-trusted-cert -d -r trustRoot -p ssl -k "$keychain" "$ca_cert"
trust_state=added
"$@" <&0 &
child_pid=$!
wait "$child_pid"
