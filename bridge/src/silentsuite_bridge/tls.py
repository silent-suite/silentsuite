"""Verifying TLS context for the Bridge's own outbound HTTPS requests.

The frozen Linux release bundles the OpenSSL of its Ubuntu build host, which
looks for CA certificates under /usr/lib/ssl. Distributions such as Arch,
Fedora and openSUSE have no such directory, so every certificate check from
that bundle failed. When neither SSL_CERT_FILE nor SSL_CERT_DIR is set (an
empty value counts as set), the default CA file supplied no certificates and
the default CA directory has no certificates OpenSSL can look up, the host's
CA bundle is loaded from its usual path. Verification itself is never
relaxed.
"""

from __future__ import annotations

import os
import re
import ssl
import sys

# Common system CA bundles, checked in order.
SYSTEM_CA_FILES = (
    "/etc/ssl/certs/ca-certificates.crt",  # Debian/Ubuntu, Arch, Gentoo, Alpine
    "/etc/pki/tls/certs/ca-bundle.crt",  # Fedora, RHEL
    "/etc/ssl/ca-bundle.pem",  # openSUSE
    "/etc/ssl/cert.pem",  # Arch, Alpine
    "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",  # Fedora, RHEL
)


def https_context(ca_files=SYSTEM_CA_FILES) -> ssl.SSLContext:
    """Return a default verifying context, with the host CA bundle if needed."""
    context = ssl.create_default_context()
    if not (sys.platform.startswith("linux") and getattr(sys, "frozen", False)):
        return context
    if "SSL_CERT_FILE" in os.environ or "SSL_CERT_DIR" in os.environ:
        # The caller chose the trust store, even an empty one.
        return context
    if context.cert_store_stats().get("x509_ca"):
        return context
    if _has_hashed_certificates(ssl.get_default_verify_paths().capath):
        # A working CA directory loads lazily, so it counts zero CAs here.
        return context
    for path in ca_files:
        if not os.path.isfile(path):
            continue
        try:
            context.load_verify_locations(cafile=path)
        except (OSError, ssl.SSLError):
            continue
        return context
    return context


# The names OpenSSL's directory lookup opens: subject hash, ".", index.
# CRL entries (".r0") are not certificates.
_HASHED_CERT_NAME = re.compile(r"^[0-9a-f]{8}\.[0-9]+$")


def _has_hashed_certificates(directory) -> bool:
    """Return whether ``directory`` holds a certificate OpenSSL can look up."""
    if not directory:
        return False
    try:
        names = os.listdir(directory)
    except (FileNotFoundError, NotADirectoryError):
        return False
    except OSError:
        # OpenSSL opens hash names directly and needs no listing permission,
        # so an unlistable directory may still work: keep the default store.
        return True
    return any(
        _HASHED_CERT_NAME.match(name) and os.path.exists(os.path.join(directory, name))
        for name in names
    )
