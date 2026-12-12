import base64
import binascii
import re
from datetime import datetime, timezone
from typing import Annotated, Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from etebase_server.fastapi.routers.collection import CollectionItemIn, CollectionItemRevisionInOut

from .config import (
    MAX_BUSY_ADD_CHANGED,
    MAX_BUSY_ADD_INTERVALS,
    MAX_BUSY_INTERVALS,
    MAX_FULL_SOURCES,
    MAX_OBJECTS,
    MAX_SCHEDULER_SOURCES,
)

NativeId = Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{20,43}$")]
Generation = Annotated[int, Field(ge=0, le=2**53 - 1)]
UTC_SECOND = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.000)?Z")
UUID4 = r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
SourceKind = Literal["events", "tasks", "contacts", "notes"]
AccessLevel = Literal["read_write", "read_only"]
PublishFailure = Literal["item_too_large", "share_too_large", "invalid_item", "source_unavailable"]


def utc_instant(value: str) -> datetime:
    if not UTC_SECOND.fullmatch(value):
        raise ValueError("invalid instant")
    return datetime.fromisoformat(value[:-1]).replace(tzinfo=timezone.utc)


def utc_string(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


class StrictInput(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", hide_input_in_errors=True)


class SourceSelection(StrictInput):
    uid: NativeId
    kind: SourceKind


class CreateGrant(StrictInput):
    sourceUid: NativeId | None = None
    mode: Literal["full", "scheduler"]
    sources: Annotated[list[SourceSelection], Field(min_length=1, max_length=MAX_FULL_SOURCES)] | None = None
    accessLevel: AccessLevel = "read_write"
    label: Annotated[str, Field(min_length=1, max_length=100)]
    zone: Annotated[str, Field(min_length=1, max_length=100)]
    # Scheduler only: extra calendars whose busy time the share also covers.
    busySourceUids: Annotated[list[NativeId], Field(max_length=MAX_SCHEDULER_SOURCES - 1)] | None = None

    @field_validator("label")
    @classmethod
    def validate_label(cls, value):
        value = value.strip()
        if not value or not all(char.isprintable() for char in value):
            raise ValueError("invalid label")
        return value

    @field_validator("zone")
    @classmethod
    def validate_zone(cls, value):
        try:
            ZoneInfo(value)
        except (ValueError, ZoneInfoNotFoundError):
            raise ValueError("invalid zone") from None
        # The tzdata implementation also has local/internal zone files.
        if value not in ("UTC", "GMT") and ("/" not in value or value.startswith(("right/", "posix/"))):
            raise ValueError("invalid zone")
        return value


class RevisionGuard(StrictInput):
    generation: Generation
    sourceToken: NativeId


class NativeBinding(StrictInput):
    nativeUid: NativeId
    nativeEtag: NativeId
    sourceUid: NativeId | None = None


class FullResource(NativeBinding):
    href: Annotated[str, Field(min_length=1, max_length=128)]
    ics: str | None = None
    content: str | None = None

    @model_validator(mode="after")
    def one_body(self):
        if (self.ics is None) == (self.content is None):
            raise ValueError("one body required")
        return self


class FullPublication(RevisionGuard):
    full: Annotated[list[FullResource], Field(max_length=MAX_OBJECTS)]
    skipped: Annotated[list[NativeBinding], Field(max_length=MAX_OBJECTS)] = Field(default_factory=list)


class Unavailable(RevisionGuard):
    reason: PublishFailure | None = None


class BusyInterval(StrictInput):
    id: Annotated[str, Field(pattern=UUID4)]
    start: Annotated[str, Field(max_length=24)]
    end: Annotated[str, Field(max_length=24)]


class BusyPublication(RevisionGuard):
    coverageStart: Annotated[str, Field(max_length=24)]
    coverageEnd: Annotated[str, Field(max_length=24)]
    busy: Annotated[list[BusyInterval], Field(max_length=MAX_BUSY_INTERVALS)]


class BusySpan(StrictInput):
    start: Annotated[str, Field(max_length=24)]
    end: Annotated[str, Field(max_length=24)]


class ChangedItem(StrictInput):
    sourceUid: NativeId
    nativeUid: NativeId


class BusyAdd(RevisionGuard):
    changed: Annotated[list[ChangedItem], Field(max_length=MAX_BUSY_ADD_CHANGED)]
    intervals: Annotated[list[BusySpan], Field(max_length=MAX_BUSY_ADD_INTERVALS)]


def decode_binary(value: str) -> bytes:
    try:
        decoded = base64.b64decode(value, validate=True)
    except (ValueError, binascii.Error):
        raise ValueError("invalid base64") from None
    if not decoded or base64.b64encode(decoded).decode("ascii") != value:
        raise ValueError("invalid base64")
    return decoded


class NativeRevision(StrictInput):
    uid: NativeId
    meta: Annotated[str, Field(min_length=4, max_length=256 * 1024)]
    deleted: bool
    # JSON arrays are required. Validate their length/element types without
    # enabling Pydantic's general JSON-to-Python coercions.
    chunks: Annotated[list[Annotated[list, Field(min_length=2, max_length=2)]], Field(max_length=128)]

    @field_validator("chunks")
    @classmethod
    def validate_chunks(cls, chunks):
        for uid, body in chunks:
            if not isinstance(uid, str) or not re.fullmatch(r"[A-Za-z0-9_-]{20,60}", uid):
                raise ValueError("invalid chunk uid")
            if body is not None and (not isinstance(body, str) or len(body) > 1024 * 1024):
                raise ValueError("invalid chunk body")
        return chunks


class NativeItem(StrictInput):
    uid: NativeId
    version: Annotated[int, Field(ge=1, le=32767)]
    encryptionKey: Annotated[str, Field(max_length=1024)] | None
    etag: NativeId | None
    content: NativeRevision

    def decoded(self) -> CollectionItemIn:
        return CollectionItemIn(
            uid=self.uid,
            version=self.version,
            encryptionKey=decode_binary(self.encryptionKey) if self.encryptionKey is not None else None,
            etag=self.etag,
            content=CollectionItemRevisionInOut(
                uid=self.content.uid,
                meta=decode_binary(self.content.meta),
                deleted=self.content.deleted,
                chunks=[(uid, decode_binary(body) if body is not None else None) for uid, body in self.content.chunks],
            ),
        )


class Commit(RevisionGuard):
    sourceUid: NativeId | None = None
    item: NativeItem


class Reject(StrictInput):
    generation: Generation
    sourceUid: NativeId | None = None
    reason: Literal["conflict", "unsupported", "unavailable"]
