"""Private state for a designated external-calendar host. Open for one cycle at a time."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import sqlite3
import sys
from collections.abc import Iterator
from contextlib import AbstractContextManager, ExitStack, closing, contextmanager
from dataclasses import dataclass
from functools import cache
from importlib import import_module
from pathlib import Path
from uuid import UUID

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from .config import SettingsLockError, exclusive_settings_lock

_VERSION = b"SilentSuite.external-host.v1\0"
_VALUE_LIMIT = 8 * 1024 * 1024
_STATE = b"lifecycle"


class StoreError(Exception):
    """Fixed diagnostic safe for local status. Never include a path, secret or row."""


class StoreBusy(StoreError):  # noqa: N818
    """Another process owns this connection or account setup."""


class StoreUnavailable(StoreError):  # noqa: N818
    """The native credential store or sealed state is unavailable."""


@dataclass(frozen=True, repr=False)
class HostScope:
    server: str
    account: str
    replica_uid: str
    connection_id: str

    def __post_init__(self):
        if not self.server or not self.account or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", self.replica_uid):
            raise ValueError("Invalid host scope")
        try:
            identifier = UUID(self.connection_id)
        except (ValueError, TypeError, AttributeError):
            raise ValueError("Invalid connection ID") from None
        if identifier.version != 4 or str(identifier) != self.connection_id:
            raise ValueError("Invalid connection ID")


def _digest(*parts: str) -> bytes:
    return hashlib.sha256(_VERSION + json.dumps(parts, ensure_ascii=True).encode("ascii")).digest()


@cache
def _native_backend():
    # Select the actual OS implementation without keyringrc, plugin discovery or a chainer.
    if sys.platform == "linux":
        import secretstorage

        keyring = import_module("keyring.backends.SecretService")

        class UnlockedSecretService(keyring.Keyring):
            def get_preferred_collection(self):
                bus = secretstorage.dbus_init()
                try:
                    collection = secretstorage.Collection(bus)  # Existing default only.
                    self.unlock(collection)
                    return collection
                except BaseException:
                    bus.close()
                    raise

            def unlock(self, item):
                if item.is_locked():
                    raise StoreUnavailable("Unlock the operating system credential store")

        return UnlockedSecretService()
    if sys.platform == "darwin":
        return import_module("keyring.backends.macOS").Keyring()
    if sys.platform == "win32":
        backend = import_module("keyring.backends.Windows").WinVaultKeyring()
        backend.persist = "local machine"
        return backend
    raise StoreUnavailable("This platform has no supported operating system credential store")


@contextmanager
def _native_errors():
    try:
        yield
    except Exception:
        # Backends can put an OS account, target name or other inputs into their errors.
        raise StoreUnavailable("Operating system credential store unavailable or locked") from None


class _Secrets:
    def __init__(self, identity: bytes):
        self.prefix = "io.silentsuite.bridge.external.v1." + identity.hex()
        with _native_errors():
            self.backend = _native_backend()

    def get(self, kind: str) -> str | None:
        with _native_errors():
            return self.backend.get_password(self.prefix + "." + kind, "bridge")

    def set(self, kind: str, secret: str) -> None:
        with _native_errors():
            self.backend.set_password(self.prefix + "." + kind, "bridge", secret)
            if self.get(kind) != secret:
                raise StoreUnavailable("Operating system credential was not saved")

    def forget_password(self) -> None:
        if self.get("password") is not None:
            with _native_errors():
                self.backend.delete_password(self.prefix + ".password", "bridge")
        if self.get("password") is not None:
            raise StoreUnavailable("Provider credential removal is pending")


@contextmanager
def _storage_errors():
    try:
        yield
    except (sqlite3.Error, OSError):
        raise StoreUnavailable("Local host journal unavailable") from None


@contextmanager
def _lock(path: Path):
    with ExitStack() as stack:
        with _storage_errors():
            path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
            try:
                stack.enter_context(exclusive_settings_lock(str(path), timeout=0))
            except SettingsLockError:
                raise StoreBusy("Local host journal is busy") from None
        yield


def _identifier(value: str, limit: int) -> bytes:
    data = value.encode("utf-8")
    if not 0 < len(data) <= limit:
        raise ValueError("Invalid host journal identifier")
    return data


class HostJournal:
    """A scoped, exclusively held journal. Public namespaces cannot address lifecycle state."""

    def __init__(self, db: sqlite3.Connection, identity: bytes, master: bytes, secrets: _Secrets):
        self._db = db
        self._aad = _VERSION + identity
        self._cipher = AESGCM(hmac.digest(master, b"encryption", "sha256"))
        self._index = hmac.digest(master, b"index", "sha256")
        self._secrets = secrets
        self._damaged = False

    def _namespace(self, name: bytes) -> bytes:
        return hmac.digest(self._index, b"ns\0" + name, "sha256")

    def _row_id(self, namespace: bytes, key: bytes) -> bytes:
        return hmac.digest(self._index, b"row\0" + namespace + key, "sha256")

    def _unseal(self, ns: bytes, row_id: bytes, blob: bytes) -> tuple[str, bytes]:
        try:
            clear = self._cipher.decrypt(blob[:12], blob[12:], self._aad + ns + row_id)
            key_size = int.from_bytes(clear[:2], "big")
            key = clear[2 : 2 + key_size]
            if not key_size or len(key) != key_size or not hmac.compare_digest(self._row_id(ns, key), row_id):
                raise ValueError
            return key.decode("utf-8"), clear[2 + key_size :]
        except (InvalidTag, ValueError, TypeError):
            self._damaged = True
            raise StoreUnavailable("Local host journal authentication failed") from None

    def _check(self):
        if self._damaged:
            raise StoreUnavailable("Local host journal authentication failed")

    @_storage_errors()
    def _get(self, namespace: bytes, key: bytes) -> bytes | None:
        self._check()
        ns = self._namespace(namespace)
        row_id = self._row_id(ns, key)
        row = self._db.execute("SELECT payload FROM records WHERE ns=? AND id=?", (ns, row_id)).fetchone()
        return self._unseal(ns, row_id, row[0])[1] if row is not None else None

    @_storage_errors()
    def _put(self, namespace: bytes, key: bytes, value: bytes):
        self._check()
        ns = self._namespace(namespace)
        row_id = self._row_id(ns, key)
        nonce = os.urandom(12)
        clear = len(key).to_bytes(2, "big") + key + value
        blob = nonce + self._cipher.encrypt(nonce, clear, self._aad + ns + row_id)
        self._db.execute("INSERT OR REPLACE INTO records VALUES (?,?,?)", (ns, row_id, blob))

    def get(self, namespace: str, key: str) -> bytes | None:
        return self._get(_identifier(namespace, 128), _identifier(key, 8192))

    def put(self, namespace: str, key: str, value: bytes) -> None:
        if not isinstance(value, bytes) or len(value) > _VALUE_LIMIT:
            raise ValueError("Invalid host journal value")
        self._put(_identifier(namespace, 128), _identifier(key, 8192), value)

    @_storage_errors()
    def delete(self, namespace: str, key: str) -> None:
        self._check()
        ns = self._namespace(_identifier(namespace, 128))
        self._db.execute("DELETE FROM records WHERE ns=? AND id=?", (ns, self._row_id(ns, _identifier(key, 8192))))

    @_storage_errors()
    def enumerate(self, namespace: str) -> tuple[tuple[str, bytes], ...]:
        self._check()
        ns = self._namespace(_identifier(namespace, 128))
        rows = self._db.execute("SELECT id, payload FROM records WHERE ns=?", (ns,))
        return tuple(self._unseal(ns, row_id, payload) for row_id, payload in rows)

    @contextmanager
    def transaction(self) -> Iterator[None]:
        self._check()
        with _storage_errors():
            self._db.execute("SAVEPOINT batch")
        try:
            yield
            self._check()
        except BaseException:
            with _storage_errors():
                if self._db.in_transaction:
                    self._db.execute("ROLLBACK TO batch")
                    self._db.execute("RELEASE batch")
            raise
        try:
            self._db.execute("RELEASE batch")
        except sqlite3.Error:
            # Leave any unresolved transaction to connection.close(). Reopen before retry.
            self._damaged = True
            raise StoreUnavailable("Local host journal commit failed") from None

    def password(self) -> str:
        if self._get(b"", _STATE) != b"active":
            raise StoreUnavailable("External host disconnected")
        password = self._secrets.get("password")
        if not password:
            raise StoreUnavailable("Provider credential unavailable")
        return password

    def disconnect(self) -> None:
        """Fence durably before touching the native password. Retry unfinished removal on open."""
        if self._db.in_transaction:
            raise StoreError("Disconnect requires a committed journal")
        self._put(b"", _STATE, b"disconnecting")
        self._secrets.forget_password()
        self._put(b"", _STATE, b"disconnected")

    def _resume(self):
        # Authenticate all records before admitting a cycle, including rows the engine might overwrite.
        for ns, row_id, blob in self._db.execute("SELECT ns, id, payload FROM records"):
            self._unseal(ns, row_id, blob)
        state = self._get(b"", _STATE)
        if state in (b"preparing", b"disconnecting"):
            self.disconnect()
        elif state not in (b"active", b"disconnected"):
            raise StoreUnavailable("Local host journal has no verified lifecycle state")


class HostStore:
    def __init__(self, root: Path):
        self.root = Path(root) / "external-host-v1"

    def _directory(self, server: str, account: str) -> Path:
        return self.root / _digest(server, account).hex()

    def _path(self, scope: HostScope) -> Path:
        # Base32 keeps case-sensitive SDK UIDs distinct on case-insensitive filesystems.
        token = base64.b32encode(scope.replica_uid.encode("ascii")).decode("ascii").rstrip("=").lower()
        return self._directory(scope.server, scope.account) / f"{scope.connection_id}.{token}.db"

    def scopes(self, server: str, account: str) -> tuple[HostScope, ...]:
        directory = self._directory(server, account)
        with _storage_errors():
            try:
                entries = sorted(directory.iterdir())
            except FileNotFoundError:
                return ()
            scopes = []
            for entry in entries:
                if entry.suffix != ".db":
                    continue
                try:
                    connection, token = entry.stem.split(".")
                    uid = base64.b32decode(token.upper() + "=" * (-len(token) % 8)).decode("ascii")
                    scope = HostScope(server, account, uid, connection)
                    if self._path(scope).name != entry.name:
                        raise ValueError
                except ValueError:
                    raise StoreUnavailable("Local host journal identity is invalid") from None
                scopes.append(scope)
            return tuple(scopes)

    def account_lock(self, server: str, account: str) -> AbstractContextManager[None]:
        """Serialize local source admission and setup for the same signed-in account."""
        return _lock(self._directory(server, account) / "admission")

    @contextmanager
    def _journal(self, scope: HostScope, *, create: bool) -> Iterator[HostJournal]:
        path = self._path(scope)
        # A copied data directory has a different lock inode. It must not be able to
        # resume the same writer with the original installation's native credentials.
        installation = os.path.normcase(str(self.root.resolve()))
        identity = _digest(installation, scope.server, scope.account, scope.replica_uid, scope.connection_id)
        with _lock(path), ExitStack() as stack:
            with _storage_errors():
                secrets = _Secrets(identity)
                stored = secrets.get("key")
                if create:
                    if path.exists() or stored is not None or secrets.get("password") is not None:
                        raise StoreError("Host scope already exists")
                    master = os.urandom(32)
                    secrets.set("key", base64.b64encode(master).decode("ascii"))
                    # An existing OS key also prevents an empty journal being created over a lost file.
                    path.touch(mode=0o600, exist_ok=False)
                else:
                    if not stored:
                        raise StoreUnavailable("Host journal key unavailable")
                    try:
                        master = base64.b64decode(stored, validate=True)
                        if len(master) != 32:
                            raise ValueError
                    except ValueError:
                        raise StoreUnavailable("Host journal key unavailable") from None
                # mode=rw is important: an absent journal must never silently become an empty one.
                db = sqlite3.connect(path.resolve().as_uri() + "?mode=rw", uri=True, isolation_level=None)
                stack.enter_context(closing(db))
                db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, _VALUE_LIMIT + 16 * 1024)
                db.execute("PRAGMA trusted_schema=OFF")
                db.execute("PRAGMA synchronous=EXTRA")
                db.execute("PRAGMA fullfsync=ON")
                journal = HostJournal(db, identity, master, secrets)
                if create:
                    with journal.transaction():
                        db.execute(
                            "CREATE TABLE records (ns BLOB, id BLOB, payload BLOB NOT NULL, "
                            "PRIMARY KEY(ns,id)) WITHOUT ROWID"
                        )
                        journal._put(b"", _STATE, b"preparing")
                else:
                    journal._resume()
            yield journal

    @contextmanager
    def create(self, scope: HostScope, password: str) -> Iterator[HostJournal]:
        if not isinstance(password, str) or not password:
            raise ValueError("A provider credential is required")
        with self._journal(scope, create=True) as journal:
            try:
                journal._secrets.set("password", password)
                with journal.transaction():
                    journal._put(b"", _STATE, b"active")
                    yield journal
            except BaseException:
                # The durable preparing state also covers process death before this cleanup.
                journal.disconnect()
                raise

    def open(self, scope: HostScope) -> AbstractContextManager[HostJournal]:
        return self._journal(scope, create=False)
