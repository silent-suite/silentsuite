import hmac
import logging
import secrets
import typing as t
from datetime import datetime

import msgpack
import nacl
import nacl.encoding
import nacl.hash
import nacl.secret
import nacl.signing
from django.conf import settings
from django.contrib.auth import user_logged_in, user_logged_out
from django.core import exceptions as django_exceptions
from django.db import OperationalError, transaction
from django.db.models import Exists, F, OuterRef, Q
from django.utils import timezone
from django.utils.functional import cached_property
from fastapi import APIRouter, Depends, Request, status
from fastapi.responses import JSONResponse
from typing_extensions import Literal

from etebase_server.django import app_settings, models
from etebase_server.django.models import HeldUsername, LoginEmailChange, SignupPass, UserInfo, sha256_hex
from etebase_server.django.signals import user_signed_up
from etebase_server.django.token_auth.models import REFRESH_GRACE_PERIOD, AuthToken, generate_key, get_default_expiry
from etebase_server.django.utils import CallbackContext, create_user, get_user_queryset
from etebase_server.myauth.models import UserType, get_typed_user_model

from ..db_hack import django_db_cleanup_decorator
from ..dependencies import AuthData, get_auth_data, get_authenticated_user, token_scheme
from ..exceptions import AuthenticationFailed, HttpError, transform_validation_error
from ..msgpack import AuthMsgpackRoute, MsgpackResponse
from ..utils import (
    BaseModel,
    claim_names,
    get_user_by_username_or_email,
    identity_snapshot,
    msgpack_decode,
    msgpack_encode,
    normalize_login_name,
    permission_responses,
)
from .owner import owner_mode_enabled, signup_grant_valid

User = get_typed_user_model()
authentication_router = APIRouter(route_class=AuthMsgpackRoute)
logger = logging.getLogger("etebase_server.fastapi.authentication")
REFRESH_TOKEN_BYTES = 32
SESSION_RESPONSE_HEADERS = {"Cache-Control": "no-store"}


class LoginChallengeIn(BaseModel):
    username: str


class LoginChallengeOut(BaseModel):
    salt: bytes
    challenge: bytes
    version: int


class LoginResponse(BaseModel):
    username: str
    challenge: bytes
    host: str
    action: Literal["login", "changePassword", "changeLoginEmail"]


class UserOut(BaseModel):
    username: str
    email: str
    pubkey: bytes
    encryptedContent: bytes

    @classmethod
    def from_orm(cls: t.Type["UserOut"], obj: UserType) -> "UserOut":
        return cls(
            username=obj.username,
            email=obj.email,
            pubkey=bytes(obj.userinfo.pubkey),
            encryptedContent=bytes(obj.userinfo.encryptedContent),
        )


class LoginOut(BaseModel):
    token: str
    user: UserOut

    @classmethod
    def from_orm(cls: t.Type["LoginOut"], obj: UserType, *, refreshable: bool = False) -> "LoginOut":
        user = UserOut.from_orm(obj)
        if refreshable:
            refresh_token = secrets.token_urlsafe(REFRESH_TOKEN_BYTES)
            token = AuthToken.objects.create(user=obj, refresh_digest=sha256_hex(refresh_token)).key
            return RefreshableLoginOut(token=token, user=user, refreshToken=refresh_token)
        return cls(token=AuthToken.objects.create(user=obj).key, user=user)


class RefreshableLoginOut(LoginOut):
    refreshToken: str


class RefreshOut(BaseModel):
    token: str
    refreshToken: str


def _refreshable_sessions(authorization: str, user_queryset):
    parts = authorization.split()
    # The 32-byte secret is encoded as 43 unpadded base64url characters.
    if len(parts) != 2 or parts[0].lower() != "refresh" or len(parts[1]) != 43 or not parts[1].isascii():
        raise AuthenticationFailed(detail="Invalid refresh token.")
    return AuthToken.objects.filter(
        Exists(user_queryset.filter(pk=OuterRef("user_id"), is_active=True)),
        refresh_digest=sha256_hex(parts[1]),
        expiry__gt=timezone.now() - REFRESH_GRACE_PERIOD,
    )


class Authentication(BaseModel):
    class Config:
        ignored_types = (cached_property,)

    response: bytes
    signature: bytes


class Login(Authentication):
    @cached_property
    def response_data(self) -> LoginResponse:
        try:
            return LoginResponse(**msgpack_decode(self.response))
        except (msgpack.UnpackException, ValueError, TypeError):
            # Pydantic validation errors are ValueErrors too.
            raise HttpError("invalid_response", "Invalid authentication response.") from None


class ChangePasswordResponse(LoginResponse):
    loginPubkey: bytes
    encryptedContent: bytes


class ChangePassword(Authentication):
    @cached_property
    def response_data(self) -> ChangePasswordResponse:
        try:
            return ChangePasswordResponse(**msgpack_decode(self.response))
        except (msgpack.UnpackException, ValueError, TypeError):
            raise HttpError("invalid_response", "Invalid authentication response.") from None


class ChangeLoginEmailResponse(LoginResponse):
    newUsername: str


class ChangeLoginEmail(Authentication):
    @cached_property
    def response_data(self) -> ChangeLoginEmailResponse:
        try:
            return ChangeLoginEmailResponse(**msgpack_decode(self.response))
        except (msgpack.UnpackException, ValueError, TypeError):
            raise HttpError("invalid_response", "Invalid authentication response.") from None


class UserSignup(BaseModel):
    username: str
    email: str


class SignupIn(BaseModel):
    user: UserSignup
    salt: bytes
    loginPubkey: bytes
    pubkey: bytes
    encryptedContent: bytes


@django_db_cleanup_decorator
def get_login_user(request: Request, challenge: LoginChallengeIn) -> UserType:
    username = challenge.username

    try:
        user_queryset = get_user_queryset(User.objects.all(), CallbackContext(request.path_params))
        user = get_user_by_username_or_email(user_queryset, username)
        if not hasattr(user, "userinfo"):
            raise AuthenticationFailed(code="user_not_init", detail="User not properly init")
        return user
    except User.DoesNotExist:
        raise AuthenticationFailed(code="user_not_found", detail="User not found")


def get_encryption_key(salt: bytes):
    key = nacl.hash.blake2b(settings.SECRET_KEY.encode(), encoder=nacl.encoding.RawEncoder)
    return nacl.hash.blake2b(
        b"",
        key=key,
        salt=salt[: nacl.hash.BLAKE2B_SALTBYTES],
        person=b"etebase-auth",
        encoder=nacl.encoding.RawEncoder,
    )


def save_changed_password(data: ChangePassword, user: UserType):
    response_data = data.response_data
    user_info: UserInfo = user.userinfo
    user_info.loginPubkey = response_data.loginPubkey
    user_info.encryptedContent = response_data.encryptedContent
    user_info.save()


def validate_login_request(
    validated_data: LoginResponse,
    challenge_sent_to_user: Authentication,
    user: UserType,
    expected_action: str,
    host_from_request: str,
):
    enc_key = get_encryption_key(bytes(user.userinfo.salt))
    box = nacl.secret.SecretBox(enc_key)
    try:
        challenge_data = msgpack_decode(box.decrypt(validated_data.challenge))
    except nacl.exceptions.CryptoError:
        raise HttpError("invalid_challenge", "Invalid challenge data.", status.HTTP_400_BAD_REQUEST)
    now = int(datetime.now().timestamp())
    if validated_data.action != expected_action:
        raise HttpError("wrong_action", f'Expected "{expected_action}" but got something else')
    elif now - challenge_data["timestamp"] > app_settings.CHALLENGE_VALID_SECONDS:
        raise HttpError("challenge_expired", "Login challenge has expired")
    elif challenge_data["userId"] != user.id:
        raise HttpError("wrong_user", "This challenge is for the wrong user")
    elif not settings.DEBUG and validated_data.host.split(":", 1)[0] != host_from_request.split(":", 1)[0]:
        raise HttpError(
            "wrong_host", f'Found wrong host name. Got: "{validated_data.host}" expected: "{host_from_request}"'
        )
    verify_key = nacl.signing.VerifyKey(bytes(user.userinfo.loginPubkey), encoder=nacl.encoding.RawEncoder)
    try:
        verify_key.verify(challenge_sent_to_user.response, challenge_sent_to_user.signature)
    except nacl.exceptions.BadSignatureError:
        raise HttpError("login_bad_signature", "Wrong password for user.", status.HTTP_401_UNAUTHORIZED)
    except ValueError:
        # nacl raises ValueError for a signature of the wrong length.
        raise HttpError("invalid_signature", "Invalid signature.", status.HTTP_401_UNAUTHORIZED)


@authentication_router.get("/is_etebase/")
async def is_etebase():
    pass


@authentication_router.post("/login_challenge/", response_model=LoginChallengeOut)
def login_challenge(user: UserType = Depends(get_login_user)):
    salt = bytes(user.userinfo.salt)
    enc_key = get_encryption_key(salt)
    box = nacl.secret.SecretBox(enc_key)
    challenge_data = {
        "timestamp": int(datetime.now().timestamp()),
        "userId": user.id,
    }
    challenge = bytes(box.encrypt(msgpack_encode(challenge_data), encoder=nacl.encoding.RawEncoder))
    return MsgpackResponse(LoginChallengeOut(salt=salt, challenge=challenge, version=user.userinfo.version))


@authentication_router.post("/login/", response_model=RefreshableLoginOut | LoginOut)
def login(data: Login, request: Request, refreshable: bool = False):
    user = get_login_user(request, LoginChallengeIn(username=data.response_data.username))
    host = request.headers.get("Host")
    # Reject bad proofs without queuing unauthenticated traffic on the row lock.
    validate_login_request(data.response_data, data, user, "login", host)
    with transaction.atomic():
        # Password changes take the same lock. Replace get_login_user's cached
        # reverse relation before checking again and issuing a token.
        user.userinfo = UserInfo.objects.select_for_update().get(owner=user)
        validate_login_request(data.response_data, data, user, "login", host)
        if refreshable and not User.objects.filter(pk=user.pk, is_active=True).exists():
            raise AuthenticationFailed(detail="User inactive or deleted.")
        ret = LoginOut.from_orm(user, refreshable=refreshable)
    user_logged_in.send(sender=user.__class__, request=None, user=user)
    return MsgpackResponse(ret, headers=SESSION_RESPONSE_HEADERS)


@authentication_router.post("/refresh_session/", response_model=RefreshOut, responses=permission_responses)
def refresh_session(request: Request, authorization: str = Depends(token_scheme)):
    user_queryset = get_user_queryset(User.objects.all(), CallbackContext(request.path_params))
    sessions = _refreshable_sessions(authorization, user_queryset)
    access_token = generate_key()
    refresh_token = secrets.token_urlsafe(REFRESH_TOKEN_BYTES)
    # A single conditional update consumes the grant and keeps the row's
    # identity stable for logout and administrative revocation.
    if not sessions.update(
        key=access_token,
        expiry=get_default_expiry(),
        refresh_digest=sha256_hex(refresh_token),
        generation=F("generation") + 1,
    ):
        raise AuthenticationFailed(detail="Invalid refresh token.")
    return MsgpackResponse(RefreshOut(token=access_token, refreshToken=refresh_token), headers=SESSION_RESPONSE_HEADERS)


@authentication_router.post("/logout/", status_code=status.HTTP_204_NO_CONTENT, responses=permission_responses)
def logout(authorization: str = Depends(token_scheme)):
    parts = authorization.split(maxsplit=1)
    if parts and parts[0].lower() == "refresh":
        # Users excluded from renewal can still revoke their session.
        token = _refreshable_sessions(authorization, User.objects.all()).select_related("user").first()
        if token is None:
            raise AuthenticationFailed(detail="Invalid refresh token.")
        auth_data = AuthData(token.user, token)
    else:
        auth_data = get_auth_data(authorization)
    auth_data.token.delete()
    user_logged_out.send(sender=auth_data.user.__class__, request=None, user=auth_data.user)


@authentication_router.post("/change_password/", status_code=status.HTTP_204_NO_CONTENT, responses=permission_responses)
def change_password(data: ChangePassword, request: Request, auth_data: AuthData = Depends(get_auth_data)):
    user = auth_data.user
    host = request.headers.get("Host")
    with transaction.atomic():
        user.userinfo = UserInfo.objects.select_for_update().get(owner=user)
        validate_login_request(data.response_data, data, user, "changePassword", host)
        save_changed_password(data, user)
        sessions = AuthToken.objects.filter(user=user)
        caller = auth_data.token
        # Disable renewal before deleting other sessions. If renewal won the row lock,
        # the caller's key has changed and that row must be deleted too.
        sessions.filter(pk=caller.pk, key=caller.key, refresh_digest__isnull=False).update(refresh_digest=None)
        sessions.exclude(pk=caller.pk, key=caller.key).delete()
        # A login change signed with the old credentials must not commit after a password change.
        LoginEmailChange.objects.filter(user=user, status__in=LoginEmailChange.OPEN_STATUSES).update(
            status=LoginEmailChange.SUPERSEDED, ended_at=timezone.now()
        )


@authentication_router.get("/whoami/", responses=permission_responses)
def whoami(user: UserType = Depends(get_authenticated_user)):
    """The caller's current identity `{id, username, loginVersion}` from one consistent read (JSON)."""
    return JSONResponse(identity_snapshot(user.pk))


@authentication_router.post("/dashboard_url/", responses=permission_responses)
def dashboard_url(request: Request, user: UserType = Depends(get_authenticated_user)):
    get_dashboard_url = app_settings.DASHBOARD_URL_FUNC
    if get_dashboard_url is None:
        raise HttpError("not_supported", "This server doesn't have a user dashboard.")

    ret = {
        "url": get_dashboard_url(CallbackContext(request.path_params, user=user)),
    }
    return MsgpackResponse(ret)


REGISTRATION_TOKEN_HEADER = "x-silentsuite-registration-token"


def check_registration_token(request: Request, username: str):
    """Require the owner registration token header for every signup when configured.

    Only the request header is accepted: never a query parameter, forwarded identity,
    or the bootstrap token. The supplied value is never logged or echoed. In owner mode
    only a valid signed owner grant for this username and Host is accepted."""
    if owner_mode_enabled():
        valid = signup_grant_valid(request, username)
    else:
        registration_token = settings.ETEBASE_REGISTRATION_TOKEN
        if not registration_token:
            return
        supplied = request.headers.getlist(REGISTRATION_TOKEN_HEADER)
        supplied_token = supplied[0] if len(supplied) == 1 else ""
        matches = hmac.compare_digest(registration_token.encode("utf-8"), supplied_token.encode("utf-8"))
        valid = bool(supplied_token) and matches
    if not valid:
        raise HttpError(
            "registration_token_required",
            "A valid registration token is required to create an account on this server.",
            status.HTTP_403_FORBIDDEN,
        )


def signup_identity_taken(user_queryset, user_data: UserSignup) -> bool:
    """Whether the new username or email already identifies another user.

    Logins and invitations look a name containing '@' up by username or by email,
    so a new account must not reuse another user's username, nor turn an existing
    email or username into an ambiguous lookup (all compared case-insensitively).
    Both values are normalized the way create_user stores them (NFKC and lower
    case for the username), so look-alike characters can't slip past the check.
    """
    username = User.normalize_username(user_data.username)
    email = User.objects.normalize_email(user_data.email)
    taken = Q(**{User.USERNAME_FIELD: username})
    if "@" in username:
        taken |= Q(**{User.EMAIL_FIELD + "__iexact": username})
    if email:
        taken |= Q(**{User.USERNAME_FIELD + "__iexact": email}) | Q(**{User.EMAIL_FIELD + "__iexact": email})
    if user_queryset.filter(taken).exists():
        return True
    # Checked after the users: a rename that commits in between is then seen by one of the two
    # reads (the old name is either still a username or already held).
    held_names = {normalize_login_name(username)} | ({normalize_login_name(email)} if email else set())
    return HeldUsername.objects.filter(name__in=held_names).exists()


def refuse_hosted_signup(reason: str) -> t.NoReturn:
    # The reason code only, never the pass or the address. WARNING so it shows without a logging setup.
    logger.warning("hosted signup refused: reason=%s", reason)
    raise HttpError(
        "registration_token_required",
        "A valid registration token is required to create an account on this server.",
        status.HTTP_403_FORBIDDEN,
    )


def supplied_signup_pass(request: Request) -> str:
    """Hosted pass mode: the one signup pass header, or refuse."""
    supplied = request.headers.getlist(REGISTRATION_TOKEN_HEADER)
    if not supplied or supplied == [""]:
        refuse_hosted_signup("missing")
    if len(supplied) != 1:
        refuse_hosted_signup("invalid")
    return supplied[0]


def consume_signup_pass(signup_pass: str, user_data: UserSignup) -> None:
    """Use up a live pass issued for exactly this username and email, inside the signup transaction.

    The raw values must already be the canonical address the pass was issued for, so the stored
    username and email are both that address. A later refusal in the transaction rolls this back.
    """
    digest = sha256_hex(signup_pass)
    now = timezone.now()
    if user_data.username == user_data.email:
        claimed = SignupPass.objects.filter(
            pass_hash=digest, email=user_data.username, consumed_at__isnull=True, expires_at__gt=now
        ).update(consumed_at=now)
        if claimed == 1:
            return
    row = SignupPass.objects.filter(pass_hash=digest).first()
    if row is None:
        refuse_hosted_signup("invalid")
    if row.email != user_data.username or user_data.username != user_data.email:
        refuse_hosted_signup("mismatch")
    refuse_hosted_signup("consumed" if row.consumed_at is not None else "expired")


def signup_save(data: SignupIn, request: Request) -> UserType:
    user_data = data.user
    signup_pass = None
    if settings.ETEBASE_HOSTED_SIGNUP_PASS_REQUIRED:
        signup_pass = supplied_signup_pass(request)
    else:
        check_registration_token(request, user_data.username)
    try:
        return _signup_save_atomic(data, request, signup_pass)
    except OperationalError:
        # SQLite: a concurrent writer claimed the database between our checks and our insert.
        raise HttpError(
            "try_again", "The server is busy. Please try again.", status.HTTP_503_SERVICE_UNAVAILABLE
        ) from None


def _signup_save_atomic(data: SignupIn, request: Request, signup_pass: t.Optional[str] = None) -> UserType:
    user_data = data.user
    with transaction.atomic():
        bootstrap_token = settings.ETEBASE_BOOTSTRAP_ADMIN_TOKEN
        if bootstrap_token and not models.UserInfo.objects.exists():
            supplied_token = request.query_params.get("bootstrap_token", "")
            if not hmac.compare_digest(bootstrap_token.encode("utf-8"), supplied_token.encode("utf-8")):
                raise HttpError(
                    "bootstrap_token_required",
                    "A valid bootstrap token is required for the first account on this server.",
                    status.HTTP_403_FORBIDDEN,
                )

        # Serializes against renames and other signups claiming the same names (PostgreSQL). Lock the
        # values create_user stores (normalized username, normalized and trimmed email), so a signup
        # and a rename claiming the same stored address always take the same lock.
        claim_names([User.normalize_username(user_data.username), User.objects.normalize_email(user_data.email)])
        user_queryset = get_user_queryset(User.objects.all(), CallbackContext(request.path_params))
        if signup_identity_taken(user_queryset, user_data):
            raise HttpError("user_exists", "User already exists", status_code=status.HTTP_409_CONFLICT)
        if signup_pass is not None:
            consume_signup_pass(signup_pass, user_data)

        # Create the user and save the casing the user chose as the first name
        try:
            instance = create_user(
                CallbackContext(request.path_params),
                **user_data.dict(),
                password=None,
                first_name=user_data.username,
            )
            instance.full_clean()
        except HttpError as e:
            raise e
        except django_exceptions.ValidationError as e:
            transform_validation_error("user", e)
        except django_exceptions.PermissionDenied as e:
            raise HttpError("signup_disabled", str(e), status.HTTP_403_FORBIDDEN) from None
        except OperationalError:
            raise
        except Exception:
            logger.exception("Unexpected signup error while creating user")
            raise HttpError("generic", "An error occurred during signup. Please try again.")

        models.UserInfo.objects.create(**data.dict(exclude={"user"}), owner=instance)
    return instance


@authentication_router.post("/signup/", response_model=LoginOut, status_code=status.HTTP_201_CREATED)
def signup(data: SignupIn, request: Request):
    user = signup_save(data, request)
    ret = LoginOut.from_orm(user)
    user_signed_up.send(sender=user.__class__, request=None, user=user)
    return MsgpackResponse(ret)
