"""Verifying TLS context for the Bridge's own outbound HTTPS requests.

The frozen Linux release bundles the OpenSSL of its Ubuntu build host, which
looks for CA certificates under /usr/lib/ssl. Distributions such as Arch,
Fedora and openSUSE have no such directory, so every certificate check from
that bundle failed. When the default locations hold no CA certificates and
neither SSL_CERT_FILE nor SSL_CERT_DIR is set, the host's CA bundle is
loaded from its usual path. Verification itself is never relaxed.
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
    if os.environ.get("SSL_CERT_FILE") or os.environ.get("SSL_CERT_DIR"):
        return context
    if context.cert_store_stats().get("x509_ca"):
        return context
    defaults = ssl.get_default_verify_paths()
    if defaults.capath and os.path.isdir(defaults.capath):
        # A hashed certificate directory loads lazily; it is usable as is.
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
