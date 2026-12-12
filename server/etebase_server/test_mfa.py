import base64

import pytest
from django.core.exceptions import ImproperlyConfigured

from etebase_server import mfa


def test_totp_matches_rfc_6238_sha1_vector():
    secret = b"12345678901234567890"
    assert mfa.totp_at(secret, 1) == "287082"
    assert mfa.verify_totp(secret, "287082", now=30) == 1


def test_totp_allows_one_step_of_clock_skew_only():
    secret = mfa.generate_totp_secret()
    now = 300.0
    assert mfa.verify_totp(secret, mfa.totp_at(secret, 9), now=now) == 9
    assert mfa.verify_totp(secret, mfa.totp_at(secret, 11), now=now) == 11
    assert mfa.verify_totp(secret, mfa.totp_at(secret, 8), now=now) is None


def test_totp_secret_is_authenticated_encryption_round_trip():
    key = b"k" * 32
    secret = mfa.generate_totp_secret()
    ciphertext = mfa.encrypt_totp_secret(secret, key)
    assert secret not in ciphertext
    assert mfa.decrypt_totp_secret(ciphertext, key) == secret
    with pytest.raises(Exception):
        mfa.decrypt_totp_secret(ciphertext[:-1] + bytes([ciphertext[-1] ^ 1]), key)


def test_mfa_key_must_be_a_32_byte_base64url_value():
    key = b"x" * 32
    assert mfa.decode_encryption_key(base64.urlsafe_b64encode(key).decode().rstrip("=")) == key
    with pytest.raises(ImproperlyConfigured):
        mfa.decode_encryption_key(None)
    with pytest.raises(ImproperlyConfigured):
        mfa.decode_encryption_key("invalid")


def test_recovery_codes_are_128_bit_unique_and_normalized():
    codes = mfa.generate_recovery_codes()
    assert len(codes) == mfa.RECOVERY_CODE_COUNT
    assert len(set(codes)) == len(codes)
    assert all(len(code) == 26 for code in codes)
    assert mfa.recovery_code_hash(codes[0]) == mfa.recovery_code_hash(f"{codes[0][:13]}-{codes[0][13:].lower()}")
    with pytest.raises(ValueError):
        mfa.recovery_code_hash("abcd")
