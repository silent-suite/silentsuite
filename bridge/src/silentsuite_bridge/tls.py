"""Verifying TLS context for the Bridge's own outbound HTTPS requests.

The frozen Linux release bundles the OpenSSL of its Ubuntu build host, which
looks for CA certificates under /usr/lib/ssl. Distributions such as Arch,
Fedora and openSUSE have no such directory, so every certificate check from
that bundle failed. When the default locations hold no CA certificates and
neither SSL_CERT_FILE nor SSL_CERT_DIR is set (an empty value counts as set),
the host's CA bundle is loaded from its usual path. Verification itself is
never relaxed.
"""

from __future__ import annotations

import os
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
    # A default CA directory is loaded lazily and may be empty or unhashed.
    # Adding the host bundle on top of a working one adds the same roots.
    for path in ca_files:
        if not os.path.isfile(path):
            continue
        try:
            context.load_verify_locations(cafile=path)
        except (OSError, ssl.SSLError):
            continue
        return context
    return context
