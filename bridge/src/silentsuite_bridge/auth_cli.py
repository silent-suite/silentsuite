"""Temporary CLI authentication for development and testing.

This will be replaced by browser-based auth in Story 13.3.
Provides a simple terminal-based login flow for early development.
"""

import getpass
import logging
import sys

from etebase import Account, Client

from . import config, etebase_transport
from .accounts import rotate_dav_password, store_authenticated_account
from .local_cache import CacheServerIdentityError

logger = logging.getLogger("silentsuite-bridge.auth")


def _display_dav_password(password):
    print(f"DAV password: {password}")
    print("Save it now and use it in your calendar and contacts apps.")


def reset_dav_password(username):
    """Rotate one local DAV password and show it on an interactive terminal."""
    if not sys.stdout.isatty():
        print("Error: use an interactive terminal to receive the new DAV password.")
        return 1
    try:
        password = rotate_dav_password(username)
    except (OSError, ValueError):
        print("Error: could not save the new DAV password.")
        return 1
    if password is None:
        print("Error: account is not configured.")
        return 1
    _display_dav_password(password)
    return 0


def manual_login():
    """Interactive CLI login for development/testing.

    Authenticates with the Etebase server and stores the session and
    a verifier for the dedicated DAV password.
    """
    config.ensure_data_dir()

    print("SilentSuite Bridge — Manual Login")
    print("=" * 40)
    print("Server configured.")
    print()

    username = input("Email: ").strip()
    if not username:
        print("Error: Email is required.")
        sys.exit(1)

    password = getpass.getpass("Password: ")
    if not password:
        print("Error: Password is required.")
        sys.exit(1)

    print()
    print("Authenticating with server...")

    try:
        stored_session = etebase_transport.login_session(Account, Client, config.ETEBASE_SERVER_URL, username, password)
    except etebase_transport.ClientCertificateError as exc:
        print(f"Error: {exc.user_message}")
        sys.exit(1)
    except Exception:
        print("Error: Authentication failed.")
        sys.exit(1)

    print("Authentication successful!")
    print("Saving credentials...")

    try:
        result = store_authenticated_account(
            username,
            stored_session,
            config.ETEBASE_SERVER_URL,
        )
    except CacheServerIdentityError as exc:
        print(f"Error: {exc}")
        print("Use silentsuite-bridge --list-accounts for local account removal options.")
        sys.exit(1)
    except Exception:
        print("Error: Could not save the authenticated account.")
        sys.exit(1)

    print()
    print("Account saved! Existing accounts were left unchanged.")
    print("Etebase server configured.")
    print("CalDAV/CardDAV account configured.")
    if result.dav_password is not None and sys.stdout.isatty():
        _display_dav_password(result.dav_password)
    elif result.dav_password is not None:
        print("Use Reset DAV password in the dashboard or run --reset-dav-password ACCOUNT in a terminal.")
    else:
        print("Use your existing DAV password in your calendar and contacts apps.")
    print()
    print("Start the bridge with: silentsuite-bridge")
