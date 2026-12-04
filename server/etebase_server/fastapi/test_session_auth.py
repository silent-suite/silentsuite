"""Tests for session/token authentication on the FastAPI side.

Drives `get_authenticated_user` and `get_auth_data` (the dependencies that
gate every authenticated endpoint) by attaching a small protected route
to a test app and asserting how missing / invalid / revoked / expired
tokens are handled.
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
from django.utils import timezone
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient

from etebase_server.django import app_settings
from etebase_server.django.models import sha256_hex
from etebase_server.django.token_auth.models import REFRESH_GRACE_PERIOD, AuthToken
from etebase_server.fastapi.conftest import (
    AUTH_PREFIX,
    build_signed_response,
    decode_response,
    login_challenge,
    msgpack_post,
    perform_login,
)
from etebase_server.fastapi.dependencies import get_auth_data, get_authenticated_user
from etebase_server.fastapi.exceptions import CustomHttpException
from etebase_server.fastapi.msgpack import MsgpackResponse


@pytest.fixture
def session_app():
    """A FastAPI app with both the auth router (so we can log in / log out)
    and a small protected probe endpoint that exercises `get_authenticated_user`."""
    from etebase_server.fastapi.routers.authentication import authentication_router

    app = FastAPI()
    app.include_router(authentication_router, prefix=AUTH_PREFIX)

    @app.get("/whoami")
    def whoami(user=Depends(get_authenticated_user)):
        return {"username": user.username}

    @app.get("/whoami_with_token")
    def whoami_with_token(auth=Depends(get_auth_data)):
        return {"username": auth.user.username, "token_key": auth.token.key}

    @app.exception_handler(CustomHttpException)
    async def _custom_exception_handler(_request, exc: CustomHttpException):  # noqa: RUF029
        return MsgpackResponse(status_code=exc.status_code, content=exc.as_dict)

    return app


@pytest.fixture
def session_client(session_app: FastAPI) -> TestClient:
    return TestClient(session_app)


def _login_and_get_token(client, signing_key, username="test_user_alice"):
    response = perform_login(client, username=username, signing_key=signing_key)
    assert response.status_code == 200, decode_response(response)
    return decode_response(response)["token"]


def _refresh(client, token):
    return msgpack_post(client, f"{AUTH_PREFIX}/refresh_session/", None, headers={"Authorization": f"Refresh {token}"})


@pytest.mark.django_db(transaction=True)
class TestSessionRefresh:
    def test_old_server_worker_can_create_a_token_after_migration(self, user_factory):
        from django.db import connection
        from django.db.migrations.executor import MigrationExecutor

        user = user_factory()
        old_apps = MigrationExecutor(connection).loader.project_state([("token_auth", "0001_initial")]).apps
        previous_model = old_apps.get_model("token_auth", "AuthToken")
        previous = previous_model.objects.create(user_id=user.pk)

        token = AuthToken.objects.get(pk=previous.pk)
        assert token.generation == 0
        assert token.refresh_digest is None

    def test_legacy_login_keeps_its_response_shape(self, session_client, user_factory, signing_key):
        user = user_factory()
        response = perform_login(session_client, username=user.username, signing_key=signing_key)

        assert response.status_code == 200
        session = decode_response(response)
        assert set(session) == {"token", "user"}
        assert AuthToken.objects.get(key=session["token"]).refresh_digest is None
        assert _refresh(session_client, session["token"]).status_code == 401

    def test_expired_access_can_be_replaced_with_its_refresh_token(self, session_client, user_factory, signing_key):
        user = user_factory()
        response = perform_login(session_client, username=user.username, signing_key=signing_key, refreshable=True)
        assert response.status_code == 200
        assert response.headers["Cache-Control"] == "no-store"
        session = decode_response(response)
        token = AuthToken.objects.get(key=session["token"])
        assert token.refresh_digest == sha256_hex(session["refreshToken"])
        AuthToken.objects.filter(pk=token.pk).update(expiry=timezone.now() - timezone.timedelta(seconds=10))

        assert session_client.get("/whoami", headers={"Authorization": f"Token {session['token']}"}).status_code == 401
        assert AuthToken.objects.filter(pk=token.pk).exists()
        assert session_client.get("/whoami", headers={"Authorization": f"Refresh {session['refreshToken']}"}).status_code == 401

        refreshed = _refresh(session_client, session["refreshToken"])
        assert refreshed.status_code == 200
        assert refreshed.headers["Cache-Control"] == "no-store"
        replacement = decode_response(refreshed)
        assert set(replacement) == {"token", "refreshToken"}
        assert replacement["token"] != session["token"]
        assert replacement["refreshToken"] != session["refreshToken"]
        token.refresh_from_db()
        assert token.key == replacement["token"]
        assert token.refresh_digest == sha256_hex(replacement["refreshToken"])
        assert token.generation == 1
        assert token.expiry > timezone.now()

        replay = _refresh(session_client, session["refreshToken"])
        assert replay.status_code == 401
        assert decode_response(replay)["detail"] == "Invalid refresh token."
        assert session_client.get("/whoami", headers={"Authorization": f"Token {replacement['token']}"}).status_code == 200
        assert session_client.get("/whoami", headers={"Authorization": f"Token {session['token']}"}).status_code == 401

    def test_excluded_user_can_revoke_but_cannot_renew_session(
        self, session_client, user_factory, signing_key, monkeypatch,
    ):
        user = user_factory()
        response = perform_login(session_client, username=user.username, signing_key=signing_key, refreshable=True)
        assert response.status_code == 200
        session = decode_response(response)
        rows = AuthToken.objects.filter(user=user)
        original = rows.values().get()

        def exclude_user(queryset, _context):
            return queryset.exclude(pk=user.pk)

        monkeypatch.setattr(app_settings, "GET_USER_QUERYSET_FUNC", exclude_user)
        rejected = _refresh(session_client, session["refreshToken"])
        assert rejected.status_code == 401
        assert rows.values().get() == original

        logout = msgpack_post(
            session_client,
            f"{AUTH_PREFIX}/logout/",
            None,
            headers={"Authorization": f"Refresh {session['refreshToken']}"},
        )
        assert logout.status_code == 204
        assert not rows.exists()

    @pytest.mark.parametrize("action", ["logout", "expired_logout", "administrative_revocation", "deactivation", "expiry"])
    def test_refresh_requires_an_active_session_within_the_grace_period(
        self, session_client, user_factory, signing_key, action,
    ):
        user = user_factory()
        response = perform_login(session_client, username=user.username, signing_key=signing_key, refreshable=True)
        assert response.status_code == 200
        session = decode_response(response)
        token = AuthToken.objects.get(key=session["token"])
        if action == "logout":
            assert msgpack_post(session_client, f"{AUTH_PREFIX}/logout/", None,
                                headers={"Authorization": f"Token {token.key}"}).status_code == 204
        elif action == "expired_logout":
            AuthToken.objects.filter(pk=token.pk).update(expiry=timezone.now() - timezone.timedelta(seconds=1))
            assert msgpack_post(session_client, f"{AUTH_PREFIX}/logout/", None,
                                headers={"Authorization": f"Refresh {session['refreshToken']}"}).status_code == 204
        elif action == "administrative_revocation":
            AuthToken.objects.filter(pk=token.pk).delete()
        elif action == "deactivation":
            type(user).objects.filter(pk=user.pk).update(is_active=False)
        else:
            AuthToken.objects.filter(pk=token.pk).update(expiry=timezone.now() - REFRESH_GRACE_PERIOD)

        rejected = _refresh(session_client, session["refreshToken"])
        assert rejected.status_code == 401
        assert decode_response(rejected)["detail"] == "Invalid refresh token."
        assert not AuthToken.objects.filter(user=user, generation__gt=0).exists()
        if action == "expiry":
            assert session_client.get("/whoami", headers={"Authorization": f"Token {token.key}"}).status_code == 401
            assert not AuthToken.objects.filter(pk=token.pk).exists()

    @pytest.mark.postgres_only
    def test_concurrent_refresh_only_rotates_one_time(self, session_app, session_client, user_factory, signing_key):
        user = user_factory()
        response = perform_login(session_client, username=user.username, signing_key=signing_key, refreshable=True)
        assert response.status_code == 200
        session = decode_response(response)
        barrier = Barrier(2, timeout=5)

        def refresh():
            with TestClient(session_app) as client:
                barrier.wait()
                return _refresh(client, session["refreshToken"])

        with ThreadPoolExecutor(max_workers=2) as pool:
            responses = list(pool.map(lambda _: refresh(), range(2)))

        assert sorted(result.status_code for result in responses) == [200, 401]
        token = AuthToken.objects.get(user=user)
        assert token.generation == 1
        assert token.key == decode_response(next(result for result in responses if result.status_code == 200))["token"]


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("valid_proof", [True, False])
@pytest.mark.parametrize("refreshable", [False, True])
def test_password_change_preserves_caller_and_other_user_sessions(
    session_client, user_factory, signing_key, valid_proof, refreshable,
):
    from nacl.signing import SigningKey

    from etebase_server.django.models import UserInfo

    owner = user_factory(username="test_user_password_sessions")
    other = user_factory(username="test_user_password_other")
    def login(user):
        reply = perform_login(session_client, username=user.username, signing_key=signing_key, refreshable=refreshable)
        assert reply.status_code == 200
        return decode_response(reply)

    caller = login(owner)
    second = login(owner)
    unrelated = login(other)
    replacement = SigningKey.generate()
    _, challenge = login_challenge(session_client, owner.username)
    body = build_signed_response(
        username=owner.username, challenge_bytes=challenge["challenge"],
        signing_key=signing_key if valid_proof else replacement, action="changePassword",
        extra={"loginPubkey": bytes(replacement.verify_key), "encryptedContent": b"synthetic-new-content"},
    )
    response = msgpack_post(session_client, f"{AUTH_PREFIX}/change_password/", body,
                            headers={"Authorization": f"Token {caller['token']}"})
    assert response.status_code == (204 if valid_proof else 401)
    info = UserInfo.objects.get(owner=owner)
    assert bytes(info.loginPubkey) == bytes((replacement if valid_proof else signing_key).verify_key)
    for session, expected in [(caller, 200), (second, 401 if valid_proof else 200), (unrelated, 200)]:
        assert session_client.get("/whoami", headers={"Authorization": f"Token {session['token']}"}).status_code == expected

    if refreshable:
        assert _refresh(session_client, caller["refreshToken"]).status_code == (401 if valid_proof else 200)
        assert _refresh(session_client, second["refreshToken"]).status_code == (401 if valid_proof else 200)
        assert _refresh(session_client, unrelated["refreshToken"]).status_code == 200


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("renewal_first", [True, False], ids=["renewal-first", "password-change-first"])
def test_password_change_during_session_renewal(session_client, user_factory, signing_key, monkeypatch, renewal_first):
    from django.db.models.query import QuerySet
    from nacl.signing import SigningKey

    user = user_factory()
    caller = AuthToken.objects.create(user=user, refresh_digest=sha256_hex("original-grant"))
    _, challenge = login_challenge(session_client, user.username)
    body = build_signed_response(
        username=user.username, challenge_bytes=challenge["challenge"], signing_key=signing_key,
        action="changePassword",
        extra={"loginPubkey": bytes(SigningKey.generate().verify_key), "encryptedContent": b"synthetic-new-content"},
    )
    original_update = QuerySet.update
    grant = AuthToken.objects.filter(pk=caller.pk, refresh_digest=caller.refresh_digest)

    def renew():
        return original_update(grant, key="renewed-key", refresh_digest=sha256_hex("renewed-grant"))

    def update(queryset, **fields):
        if queryset.model is not AuthToken or fields != {"refresh_digest": None}:
            return original_update(queryset, **fields)
        # Model both row-lock orderings at the conditional write, after authentication.
        if renewal_first:
            assert renew() == 1
        count = original_update(queryset, **fields)
        if not renewal_first:
            assert renew() == 0
        return count

    monkeypatch.setattr(QuerySet, "update", update)
    response = msgpack_post(session_client, f"{AUTH_PREFIX}/change_password/", body,
                            headers={"Authorization": f"Token {caller.key}"})
    assert response.status_code == 204
    if renewal_first:
        assert not AuthToken.objects.filter(pk=caller.pk).exists()
    else:
        assert AuthToken.objects.filter(pk=caller.pk, key=caller.key, refresh_digest__isnull=True).exists()


@pytest.mark.django_db(transaction=True)
def test_password_save_rolls_back_if_session_revocation_fails(session_client, user_factory, signing_key, monkeypatch):
    from django.db.models.query import QuerySet
    from nacl.signing import SigningKey

    from etebase_server.django.models import UserInfo
    from etebase_server.django.token_auth.models import AuthToken

    user = user_factory(username="test_user_password_rollback")
    caller = _login_and_get_token(session_client, signing_key, user.username)
    other = _login_and_get_token(session_client, signing_key, user.username)
    original_info = UserInfo.objects.get(owner=user)
    _, challenge = login_challenge(session_client, user.username)
    body = build_signed_response(
        username=user.username, challenge_bytes=challenge["challenge"], signing_key=signing_key,
        action="changePassword",
        extra={"loginPubkey": bytes(SigningKey.generate().verify_key), "encryptedContent": b"synthetic-replacement"},
    )
    original_delete = QuerySet.delete

    def failed_delete(queryset):
        if queryset.model is AuthToken:
            # Make a real deletion before failing, so the transaction must
            # roll back both the password save and the token deletion.
            original_delete(queryset)
            raise RuntimeError("synthetic revocation failure")
        return original_delete(queryset)

    monkeypatch.setattr(QuerySet, "delete", failed_delete)
    with pytest.raises(RuntimeError, match="synthetic revocation failure"):
        msgpack_post(session_client, f"{AUTH_PREFIX}/change_password/", body,
                     headers={"Authorization": f"Token {caller}"})
    info = UserInfo.objects.get(owner=user)
    assert bytes(info.loginPubkey) == bytes(original_info.loginPubkey)
    assert bytes(info.encryptedContent) == bytes(original_info.encryptedContent)
    assert set(AuthToken.objects.filter(user=user).values_list("key", flat=True)) == {caller, other}


@pytest.mark.django_db(transaction=True)
class TestTokenAuth:
    def test_request_with_valid_token_succeeds(
        self, session_client, user_factory, signing_key
    ):
        user_factory(username="test_user_alice")
        token = _login_and_get_token(session_client, signing_key)

        response = session_client.get(
            "/whoami", headers={"Authorization": f"Token {token}"}
        )

        assert response.status_code == 200
        assert response.json() == {"username": "test_user_alice"}

    def test_request_without_authorization_header_is_rejected(self, session_client):
        response = session_client.get("/whoami")

        # FastAPI's APIKeyHeader returns 403 when the header is missing.
        assert response.status_code in (401, 403)

    def test_request_with_invalid_token_is_rejected(self, session_client):
        response = session_client.get(
            "/whoami", headers={"Authorization": "Token not-a-real-token"}
        )

        assert response.status_code == 401
        assert decode_response(response)["detail"] == "Invalid token."

    def test_logout_invalidates_the_token(
        self, session_client, user_factory, signing_key
    ):
        user_factory(username="test_user_alice")
        token = _login_and_get_token(session_client, signing_key)
        auth_header = {"Authorization": f"Token {token}"}

        # First call works — token is valid.
        before = session_client.get("/whoami", headers=auth_header)
        assert before.status_code == 200

        logout = msgpack_post(
            session_client, f"{AUTH_PREFIX}/logout/", None, headers=auth_header
        )
        assert logout.status_code == 204

        # Same token, post-logout — must be rejected.
        after = session_client.get("/whoami", headers=auth_header)
        assert after.status_code == 401
        assert decode_response(after)["detail"] == "Invalid token."

    def test_each_login_issues_a_unique_token(
        self, session_client, user_factory, signing_key
    ):
        user_factory(username="test_user_alice")

        first = _login_and_get_token(session_client, signing_key)
        second = _login_and_get_token(session_client, signing_key)

        # Distinct logins must mint distinct tokens — a shared key would
        # mean revoking one session revokes the other.
        assert first != second

        # And both tokens are independently valid.
        for tok in (first, second):
            response = session_client.get(
                "/whoami", headers={"Authorization": f"Token {tok}"}
            )
            assert response.status_code == 200

    def test_expired_token_is_rejected_and_deleted(
        self, session_client, user_factory, signing_key
    ):
        from django.utils import timezone

        from etebase_server.django.token_auth.models import AuthToken

        user_factory(username="test_user_alice")
        token = _login_and_get_token(session_client, signing_key)

        # Force the token to be expired in the DB.
        AuthToken.objects.filter(key=token).update(
            expiry=timezone.now() - timezone.timedelta(seconds=10)
        )

        response = session_client.get(
            "/whoami", headers={"Authorization": f"Token {token}"}
        )

        assert response.status_code == 401
        assert decode_response(response)["detail"] == "Invalid token."
        # And the expired record must be cleaned up so it can't linger in the DB.
        assert not AuthToken.objects.filter(key=token).exists()

    def test_inactive_user_cannot_use_existing_token(
        self, session_client, user_factory, signing_key
    ):
        user_factory(username="test_user_alice")
        token = _login_and_get_token(session_client, signing_key)

        # Disable the account after the token was issued — outstanding
        # tokens for inactive users must stop working.
        from etebase_server.myauth.models import get_typed_user_model

        User = get_typed_user_model()
        u = User.objects.get(username="test_user_alice")
        u.is_active = False
        u.save(update_fields=["is_active"])

        response = session_client.get(
            "/whoami", headers={"Authorization": f"Token {token}"}
        )

        assert response.status_code == 401
        assert decode_response(response)["detail"] == "User inactive or deleted."


@pytest.mark.django_db(transaction=True)
class TestSessionLifecycle:
    def test_full_signup_login_logout_round_trip(
        self, session_client, signing_key, login_pubkey, encryption_pubkey, user_salt
    ):
        # Signup mints a fresh token in the response — confirm we can use it
        # immediately, then log out, then log back in with the same key, and
        # that *that* token also works.
        signup = msgpack_post(
            session_client,
            f"{AUTH_PREFIX}/signup/",
            {
                "user": {"username": "test_user_signup", "email": "signup@example.com"},
                "salt": user_salt,
                "loginPubkey": login_pubkey,
                "pubkey": encryption_pubkey,
                "encryptedContent": b"\x00" * 64,
            },
        )
        # See the matching note in test_authentication.py — declared 201,
        # actual 200 due to MsgpackRoute's response handling.
        assert signup.status_code in (200, 201)
        token1 = decode_response(signup)["token"]

        whoami1 = session_client.get(
            "/whoami_with_token", headers={"Authorization": f"Token {token1}"}
        )
        assert whoami1.status_code == 200
        assert whoami1.json()["username"] == "test_user_signup"

        logout = msgpack_post(
            session_client,
            f"{AUTH_PREFIX}/logout/",
            None,
            headers={"Authorization": f"Token {token1}"},
        )
        assert logout.status_code == 204

        token2 = _login_and_get_token(session_client, signing_key, username="test_user_signup")
        assert token2 != token1

        whoami2 = session_client.get(
            "/whoami_with_token", headers={"Authorization": f"Token {token2}"}
        )
        assert whoami2.status_code == 200
