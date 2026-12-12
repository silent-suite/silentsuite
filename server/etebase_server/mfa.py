"""Cryptographic primitives for the first MFA release.

The router layer owns authentication, rate limiting and transactions.  This
module is deliberately side-effect free so the security-critical transforms
are easy to test in isolation.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import secrets
import struct
import time

import nacl.secret
from django.core.exceptions import ImproperlyConfigured


TOTP_SECRET_BYTES = 20
TOTP_DIGITS = 6
TOTP_PERIOD_SECONDS = 30
RECOVERY_CODE_COUNT = 10
# 26 Crockford-base32 characters carry 130 bits, satisfying the 128-bit
# target without ambiguous characters.
RECOVERY_CODE_LENGTH = 26
_RECOVERY_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


def decode_encryption_key(value: str | None) -> bytes:
    if not value:
        raise ImproperlyConfigured("ETEBASE_MFA_ENCRYPTION_KEY must be configured before enabling MFA.")
    try:
        key = base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))
    except (ValueError, binascii.Error) as exc:
        raise ImproperlyConfigured("ETEBASE_MFA_ENCRYPTION_KEY must be base64url-encoded.") from exc
    if len(key) != nacl.secret.SecretBox.KEY_SIZE:
        raise ImproperlyConfigured("ETEBASE_MFA_ENCRYPTION_KEY must decode to exactly 32 bytes.")
    return key


def encrypt_totp_secret(secret: bytes, key: bytes) -> bytes:
    if len(secret) != TOTP_SECRET_BYTES:
        raise ValueError("Invalid TOTP secret length.")
    return bytes(nacl.secret.SecretBox(key).encrypt(secret))


def decrypt_totp_secret(ciphertext: bytes, key: bytes) -> bytes:
    secret = bytes(nacl.secret.SecretBox(key).decrypt(ciphertext))
    if len(secret) != TOTP_SECRET_BYTES:
        raise ValueError("Invalid decrypted TOTP secret length.")
    return secret


def generate_totp_secret() -> bytes:
    return secrets.token_bytes(TOTP_SECRET_BYTES)


def totp_at(secret: bytes, step: int) -> str:
    if step < 0:
        raise ValueError("TOTP step cannot be negative.")
    digest = hmac.new(secret, struct.pack(">Q", step), hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    value = (struct.unpack(">I", digest[offset : offset + 4])[0] & 0x7FFFFFFF) % (10**TOTP_DIGITS)
    return f"{value:0{TOTP_DIGITS}d}"


def current_totp_step(now: float | None = None) -> int:
    return int((time.time() if now is None else now) // TOTP_PERIOD_SECONDS)


def verify_totp(secret: bytes, code: str, *, now: float | None = None, skew_steps: int = 1) -> int | None:
    if not isinstance(code, str) or len(code) != TOTP_DIGITS or not code.isascii() or not code.isdecimal():
        return None
    step = current_totp_step(now)
    for candidate in range(step - skew_steps, step + skew_steps + 1):
        if candidate >= 0 and hmac.compare_digest(totp_at(secret, candidate), code):
            return candidate
    return None


def generate_recovery_code() -> str:
    raw = int.from_bytes(secrets.token_bytes(17), "big") >> 6
    return "".join(_RECOVERY_ALPHABET[(raw >> (5 * index)) & 31] for index in range(RECOVERY_CODE_LENGTH - 1, -1, -1))


def generate_recovery_codes() -> list[str]:
    return [generate_recovery_code() for _ in range(RECOVERY_CODE_COUNT)]


def normalize_recovery_code(value: str) -> str:
    return "".join(char for char in value.upper() if char not in " -")


def recovery_code_hash(code: str) -> str:
    normalized = normalize_recovery_code(code)
    if len(normalized) != RECOVERY_CODE_LENGTH or any(char not in _RECOVERY_ALPHABET for char in normalized):
        raise ValueError("Invalid recovery code format.")
    # Codes carry enough entropy that a SHA-256 lookup digest is safe and lets
    # the database atomically locate and consume one code. It is never used
    # for a user-selected password.
    return hashlib.sha256(normalized.encode("ascii")).hexdigest()
