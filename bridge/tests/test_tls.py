"""The Bridge's outbound TLS context and its frozen-Linux CA fallback."""

import ssl
import sys
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from silentsuite_bridge import tls


class _Context:
    def __init__(self, ca_count):
        self._ca_count = ca_count
        self.loaded = []

    def cert_store_stats(self):
        return {"x509_ca": self._ca_count}

    def load_verify_locations(self, cafile=None):
        if cafile.endswith("broken.pem"):
            raise ssl.SSLError("unreadable bundle")
        self.loaded.append(cafile)


@pytest.fixture()
def frozen_linux(monkeypatch):
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.delenv("SSL_CERT_FILE", raising=False)
    monkeypatch.delenv("SSL_CERT_DIR", raising=False)
    monkeypatch.setattr(
        tls.ssl, "get_default_verify_paths",
        lambda: SimpleNamespace(cafile=None, capath=None),
    )

    def install(ca_count):
        context = _Context(ca_count)
        monkeypatch.setattr(tls.ssl, "create_default_context", lambda: context)
        return context

    return install


def test_default_context_verifies_certificates():
    context = tls.https_context()

    assert isinstance(context, ssl.SSLContext)
    assert context.verify_mode == ssl.CERT_REQUIRED
    assert context.check_hostname is True


def test_frozen_linux_without_default_cas_loads_the_first_usable_host_bundle(
    frozen_linux, tmp_path
):
    context = frozen_linux(0)
    missing = tmp_path / "missing.pem"
    broken = tmp_path / "broken.pem"
    broken.write_text("x")
    usable = tmp_path / "usable.pem"
    usable.write_text("x")
    later = tmp_path / "later.pem"
    later.write_text("x")

    result = tls.https_context(ca_files=(str(missing), str(broken), str(usable), str(later)))

    assert result is context
    assert context.loaded == [str(usable)]


def test_frozen_linux_with_default_cas_is_unchanged(frozen_linux, tmp_path):
    context = frozen_linux(140)
    bundle = tmp_path / "bundle.pem"
    bundle.write_text("x")

    tls.https_context(ca_files=(str(bundle),))

    assert context.loaded == []


def _default_ca_dir(monkeypatch, directory):
    monkeypatch.setattr(
        tls.ssl, "get_default_verify_paths",
        lambda: SimpleNamespace(cafile=None, capath=str(directory)),
    )


@pytest.mark.parametrize(
    "entries",
    [[], ["unhashed-bundle.pem"], ["0123abcd.r0"], ["dangling:0123abcd.0"], "missing"],
    ids=["empty", "unhashed", "crl_only", "dangling_link", "missing_dir"],
)
def test_frozen_linux_with_an_unusable_default_ca_directory_loads_the_host_bundle(
    frozen_linux, monkeypatch, tmp_path, entries
):
    """A default directory without lookup-able certificates supplies no roots."""
    context = frozen_linux(0)
    default_dir = tmp_path / "usr-lib-ssl-certs"
    if entries != "missing":
        default_dir.mkdir()
        for entry in entries:
            if entry.startswith("dangling:"):
                (default_dir / entry.split(":", 1)[1]).symlink_to(tmp_path / "gone.pem")
            else:
                (default_dir / entry).write_text("x")
    _default_ca_dir(monkeypatch, default_dir)
    bundle = tmp_path / "bundle.pem"
    bundle.write_text("x")

    tls.https_context(ca_files=(str(bundle),))

    assert context.loaded == [str(bundle)]


def test_frozen_linux_with_an_unlistable_default_ca_directory_is_unchanged(
    frozen_linux, monkeypatch, tmp_path
):
    """OpenSSL needs no listing permission, so an unlistable directory may work."""
    context = frozen_linux(0)
    default_dir = tmp_path / "usr-lib-ssl-certs"
    default_dir.mkdir()
    _default_ca_dir(monkeypatch, default_dir)

    def denied(path):
        raise PermissionError("listing denied")

    monkeypatch.setattr(tls.os, "listdir", denied)
    bundle = tmp_path / "bundle.pem"
    bundle.write_text("x")

    tls.https_context(ca_files=(str(bundle),))

    assert context.loaded == []


def test_frozen_linux_with_a_hashed_default_ca_directory_is_unchanged(
    frozen_linux, monkeypatch, tmp_path
):
    """A working hashed directory loads lazily and counts zero CAs; keep it alone."""
    context = frozen_linux(0)
    default_dir = tmp_path / "usr-lib-ssl-certs"
    default_dir.mkdir()
    (default_dir / "narrow-root.pem").write_text("x")
    (default_dir / "0123abcd.0").symlink_to(default_dir / "narrow-root.pem")
    _default_ca_dir(monkeypatch, default_dir)
    bundle = tmp_path / "bundle.pem"
    bundle.write_text("x")

    tls.https_context(ca_files=(str(bundle),))

    assert context.loaded == []


@pytest.mark.parametrize("variable", ["SSL_CERT_FILE", "SSL_CERT_DIR"])
@pytest.mark.parametrize("value", ["chosen", ""], ids=["path", "empty"])
def test_an_explicit_ca_setting_is_respected(
    frozen_linux, monkeypatch, tmp_path, variable, value
):
    """Any value, even an empty one, is the caller's choice of trust store."""
    context = frozen_linux(0)
    monkeypatch.setenv(variable, str(tmp_path / value) if value else "")
    bundle = tmp_path / "bundle.pem"
    bundle.write_text("x")

    tls.https_context(ca_files=(str(bundle),))

    assert context.loaded == []


@pytest.mark.parametrize("platform, frozen", [("linux", False), ("darwin", True), ("win32", True)])
def test_fallback_only_applies_to_frozen_linux(monkeypatch, tmp_path, platform, frozen):
    monkeypatch.setattr(sys, "platform", platform)
    monkeypatch.setattr(sys, "frozen", frozen, raising=False)
    context = _Context(0)
    monkeypatch.setattr(tls.ssl, "create_default_context", lambda: context)
    bundle = tmp_path / "bundle.pem"
    bundle.write_text("x")

    tls.https_context(ca_files=(str(bundle),))

    assert context.loaded == []


def test_report_relay_uses_the_bridge_tls_context(monkeypatch):
    import urllib.request

    from silentsuite_bridge.web import report

    context = ssl.create_default_context()
    monkeypatch.setattr(tls, "https_context", lambda: context)
    handlers = []

    def build_opener(*given):
        handlers.extend(given)
        opener = MagicMock()
        opener.open.side_effect = OSError("offline")
        return opener

    monkeypatch.setattr(report.urllib.request, "build_opener", build_opener)

    assert report.send_report(b"{}") == report.OUTCOME_UNKNOWN

    https = [h for h in handlers if isinstance(h, urllib.request.HTTPSHandler)]
    assert len(https) == 1
    assert https[0]._context is context
