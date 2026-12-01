"""Credential storage for SilentSuite Bridge.

Stores Etebase session tokens and server URLs in a JSON file.
Credentials are created during the browser-based auth flow.

Forked and adapted from etesync-dav (AGPL-3.0).
"""

import json
import logging
import os
import tempfile
import threading
from functools import wraps

from .. import config

logger = logging.getLogger("silentsuite-bridge.creds")
CREDENTIALS_LOCK = threading.RLock()


def credentials_locked(function):
    @wraps(function)
    def locked(*args, **kwargs):
        with CREDENTIALS_LOCK:
            return function(*args, **kwargs)

    return locked


class Credentials:
    """JSON-based credential store for Etebase sessions."""

    def __init__(self, filename=None):
        self.filename = filename or config.CREDS_FILE
        self.last_mtime = 0
        self.content = {"users": {}}
        self.load()

    def load(self):
        """Load credentials from disk if the file has been modified."""
        if os.path.exists(self.filename):
            mtime = os.path.getmtime(self.filename)
            if mtime != self.last_mtime:
                with open(self.filename, "r") as f:
                    try:
                        self.content = json.load(f)
                    except json.JSONDecodeError:
                        logger.warning(
                            "Corrupted credentials file; resetting",
                        )
                        self.content = {"users": {}}
            self.last_mtime = mtime

    def save(self):
        """Persist credentials to disk atomically."""
        directory = os.path.dirname(self.filename)
        if directory and not os.path.exists(directory):
            os.makedirs(directory, mode=0o700)

        fd, tmp_path = tempfile.mkstemp(dir=directory or ".", suffix=".tmp")
        try:
            with os.fdopen(fd, "w") as f:
                json.dump(self.content, f)
            # Restrict file permissions (not effective on Windows)
            try:
                os.chmod(tmp_path, 0o600)
            except OSError:
                pass
            # os.replace overwrites an existing file on Windows too; os.rename does not.
            os.replace(tmp_path, self.filename)
        except BaseException:
            os.unlink(tmp_path)
            raise

    def get_server_url(self, username):
        """Get the Etebase server URL for a user."""
        users = self.content.get("users", {})
        if username not in users:
            return config.ETEBASE_SERVER_URL

        return users[username].get("serverUrl", config.ETEBASE_SERVER_URL)

    def get_etebase(self, username):
        """Get stored Etebase session for a user."""
        users = self.content.get("users", {})
        if username not in users:
            return None

        return users[username].get("storedSession", None)

    def set_etebase(self, username, stored_session, server_url=None):
        """Store an Etebase session for a user."""
        if server_url is None:
            server_url = config.ETEBASE_SERVER_URL

        users = self.content.setdefault("users", {})
        if username not in users:
            users[username] = {}
        users[username]["storedSession"] = stored_session
        users[username]["serverUrl"] = server_url

    def get_password_hash(self, username):
        """Get the locally stored password hash for CalDAV auth."""
        users = self.content.get("users", {})
        if username not in users:
            return None

        return users[username].get("passwordHash", None)

    def set_password_hash(self, username, password_hash):
        """Store the password hash for CalDAV auth."""
        users = self.content.setdefault("users", {})
        if username not in users:
            users[username] = {}
        users[username]["passwordHash"] = password_hash

    def get_password_salt(self, username):
        """Get the password salt for PBKDF2 auth."""
        users = self.content.get("users", {})
        if username not in users:
            return None

        return users[username].get("passwordSalt", None)

    def set_password_salt(self, username, salt_hex):
        """Store the password salt for PBKDF2 auth."""
        users = self.content.setdefault("users", {})
        if username not in users:
            users[username] = {}
        users[username]["passwordSalt"] = salt_hex

    def has_dedicated_dav_password(self, username):
        """Recognize accounts that use a bridge-generated DAV password."""
        return self.content.get("users", {}).get(username, {}).get("dedicatedDavPassword") is True

    def set_dav_password(self, username, salt_hex, password_hash):
        """Replace the local password verifier without retaining the old one."""
        self.set_password_salt(username, salt_hex)
        self.set_password_hash(username, password_hash)
        self.content["users"][username]["dedicatedDavPassword"] = True

    def delete(self, username):
        """Remove a user's credentials."""
        users = self.content.get("users", {})
        users.pop(username, None)

    def mark_cache_cleanup(self, username):
        """Persist cache deletion intent independently of account credentials."""
        pending = self.content.setdefault("pendingCacheCleanup", [])
        if username not in pending:
            pending.append(username)

    def clear_cache_cleanup(self, username):
        """Clear a completed cache deletion intent."""
        pending = self.content.get("pendingCacheCleanup", [])
        self.content["pendingCacheCleanup"] = [
            candidate for candidate in pending if candidate != username
        ]

    def list_cache_cleanups(self):
        """List accounts whose local cache still requires deletion."""
        return list(self.content.get("pendingCacheCleanup", []))

    def list_users(self):
        """List all stored usernames."""
        return list(self.content.get("users", {}).keys())
