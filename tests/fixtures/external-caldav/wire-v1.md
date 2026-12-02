# Encrypted external CalDAV wire v1

The collection type is `silentsuite.external.vevent.v1`. Its binary SDK content
is UTF-8 JSON with exactly `v`, `connectionId` and `controlUid`. Collection
display metadata still uses the SDK's standard fields.

Each item's encrypted binary SDK content has three consecutive parts.

| Bytes | Meaning |
| --- | --- |
| 0–3 | Unsigned big-endian metadata length, 1–2048 bytes |
| Next metadata-length bytes | Exactly one MessagePack map |
| Remaining bytes | Control JSON, operation JSON, or original event bytes |

Readers use the SDK's public binary content getter. The item metadata in the
SDK is outside the contract. In particular `getMeta()` in the pinned JS SDK
returns a decoded map and cannot detect repeated keys in the original bytes.
Framing the map inside content keeps it available as bytes on every client.
An event body is the original VCALENDAR byte sequence. Passing the frame or
reserializing the event body would change what the consumer reads.

Every map has an exact set of case-sensitive string keys. Unknown kinds,
versions, keys or enum values leave the record untouched and hidden. Duplicate
keys are rejected before object materialization, even when differently encoded
keys decode to the same string. All wire text is strict UTF-8. JSON uses
integer number tokens and rejects a BOM, duplicate keys and trailing data.
MessagePack numbers use integer markers. JSON collection and control bodies
are capped at 2048 bytes, operations at 96 KiB and event bodies at 1 MiB.
JSON is bounded to eight levels of nesting. The metadata schema has one
nested map and permits only string keys and scalar values there. Each v1
object has at most 16 properties.

All item headers carry `externalKind`, `v`, `connectionId` and `epoch`.
Versions are the integer 1. Epochs are positive signed 32-bit integers.
Connection, host and provider-version IDs are lowercase UUIDv4 strings.
Storage UIDs are opaque 1–128 byte base64url-alphabet tokens. Timestamps
are UTC with seconds, optionally followed by 1–3 fractional digits. Control
identity also needs to match the collection's `controlUid`. Control and
operation bodies repeat the connection and epoch from the header.

Event headers also carry `providerVersion`, `visibility` and `capabilities`.
The four capability keys are `read`, `create`, `update` and `delete`, each a
boolean. Live and deleted events carry a version and a VCALENDAR body.
Pending events carry a null version and no body. A record is eligible for
listing when its envelope is a live event and its epoch matches. Account
access, control availability and full iCalendar interpretation belong to
the consumers. The decoder checks component framing and size while returning
the original bytes. It accepts CRLF or LF and allows an omitted final line
terminator.

An operation carries a component key with an iCalendar UID, up to 1024
UTF-8 bytes, and a nullable `recurrenceId`. A temporal value has `form` and
`value`, plus `tzid` only for the `tzid` form. TZIDs are bounded to 256
UTF-8 bytes. The value is respectively `YYYYMMDD` for `date`,
`YYYYMMDDTHHMMSSZ` for `utc`, and `YYYYMMDDTHHMMSS` for `floating` or
`tzid`. Calendar dates must exist. The original form is preserved.

| Action | Body constraints |
| --- | --- |
| Create | Null base version and predecessor, master component key, no changes. `createVevent` has the standard padded base64 of one new VEVENT up to 64 KiB with the declared UID, DTSTART and DTSTAMP. |
| Update | Non-null base version and at least one change. Each field can appear once. |
| Delete | Non-null base version and no changes. An override key identifies an occurrence of the resource, subject to the consumer's fidelity and scheduling checks. |

The only patch fields are `SUMMARY`, `DESCRIPTION`, `LOCATION`, `DTSTART`
and `DTEND`. Before and after must differ. Text uses decoded strings up to
4096 UTF-8 bytes, allowing tabs and LF, or null to represent absence.
DTSTART uses temporal values. DTEND
also allows null. Content-line escaping, preservation of parameters and
provider-specific editing semantics belong to the fidelity layer.

States are `queued`, `needs-confirmation`, `applied`, `conflict`, `denied`,
`unsupported` and `discarded`. Each retains the operation's original proposal
and base. Only `applied` has `resultProviderVersion` and `appliedAt`, and the
result version differs from the base. Epoch mismatch, missing effective
capabilities or a stale base can block queued work at the wire precheck.
Passing that check grants no authority to write upstream. The host still
checks control ownership, access, predecessor order and the latest provider
preconditions.

`wire-v1.json` contains raw metadata hex and exact body inputs. Construct the
four-byte prefix from the header size unless a negative vector supplies
`headerLength`. Body input is encoded as literal UTF-8 text, hex, a repeated
byte for size limits, or a filename with its SHA-256. The same bytes feed the
core, Bridge and Android tests. The ICS files retain their original CRLF bytes.
