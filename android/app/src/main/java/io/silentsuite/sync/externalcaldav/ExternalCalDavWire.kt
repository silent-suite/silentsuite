package io.silentsuite.sync.externalcaldav

import com.etebase.client.Collection
import com.etebase.client.Item
import java.nio.BufferUnderflowException
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.time.DateTimeException
import java.time.LocalDate
import java.util.Base64
import java.util.Locale

internal object ExternalCalDavWire {
    const val COLLECTION_TYPE = "silentsuite.external.vevent.v1"
    private const val MAX_HEADER = 2048
    private const val MAX_OPERATION = 96 * 1024
    private const val MAX_CREATE = 64 * 1024
    private const val MAX_RESOURCE = 1024 * 1024
    private val capabilityKeys = arrayOf("read", "create", "update", "delete")
    private val uidPattern = Regex("[A-Za-z0-9_-]{1,128}")
    private val uuidPattern = Regex("[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
    private val sourceKeyPattern = Regex("[0-9a-f]{64}")
    private val timestampPattern = Regex("[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\\.[0-9]{1,3})?Z")
    private val datePattern = Regex("[0-9]{8}")
    private val utcPattern = Regex("[0-9]{8}T[0-9]{6}Z")
    private val localPattern = Regex("[0-9]{8}T[0-9]{6}")
    private val controls = Regex("[\\x00-\\x1f\\x7f]")
    private val multilineControls = Regex("[\\x00-\\x08\\x0b-\\x1f\\x7f]")
    private val calendarControls = Regex("[\\x00-\\x08\\x0a-\\x1f\\x7f]")
    private val marker = Regex("(?i)(BEGIN|END):([A-Z0-9-]+)")
    private val markerPrefix = Regex("(?i)^(?:BEGIN|END)[:;]")
    private val parameter = Regex("[;:]")
    private val structuralComponents = setOf("VEVENT", "VCALENDAR", "VTIMEZONE", "VTODO", "VJOURNAL", "VFREEBUSY")
    private val createKeys = setOf("UID", "DTSTART", "DTSTAMP")
    private val actions = setOf("create", "update", "delete")
    private val controlStates = setOf("initializing", "active", "paused", "disconnected")
    private val states = setOf("queued", "needs-confirmation", "applied", "conflict", "denied", "unsupported", "discarded")
    private val editableFields = setOf("SUMMARY", "DESCRIPTION", "LOCATION", "DTSTART", "DTEND")

    data class ReplicaHeader(val connectionId: String, val controlUid: String)

    sealed interface Record {
        val uid: String
        val meta: Map<String, Any?>

        data class Control(
            override val uid: String,
            override val meta: Map<String, Any?>,
            val body: Map<String, Any?>
        ) : Record

        data class Operation(
            override val uid: String,
            override val meta: Map<String, Any?>,
            val body: Map<String, Any?>
        ) : Record

        class Event(
            override val uid: String,
            override val meta: Map<String, Any?>,
            val body: ByteArray
        ) : Record
    }

    @Suppress("UNCHECKED_CAST")
    private fun map(value: Any?): Map<String, Any?> =
        value as? Map<String, Any?> ?: throw IllegalArgumentException()

    private fun fields(data: Map<String, Any?>, vararg keys: String) {
        wireRequire(data.keys == keys.toSet())
    }

    private fun matches(value: Any?, pattern: Regex): Boolean =
        value is String && pattern.matches(value)

    private fun text(value: Any?, limit: Int, multiline: Boolean = false): Boolean {
        val forbidden = if (multiline) multilineControls else controls
        return value is String && !forbidden.containsMatchIn(value) &&
            value.toByteArray(Charsets.UTF_8).size <= limit
    }

    private fun capabilities(value: Any?) {
        val data = map(value)
        fields(data, *capabilityKeys)
        wireRequire(data.values.all { it is Boolean })
    }

    private fun calendarDate(value: String) {
        val year = value.substring(0, 4).toInt()
        wireRequire(year > 0)
        LocalDate.of(year, value.substring(4, 6).toInt(), value.substring(6, 8).toInt())
    }

    private fun calendarTime(value: String, maxSeconds: Int) {
        wireRequire(value.substring(0, 2).toInt() <= 23 &&
            value.substring(2, 4).toInt() <= 59 && value.substring(4, 6).toInt() <= maxSeconds)
    }

    private fun timestamp(value: Any?) {
        wireRequire(matches(value, timestampPattern))
        val stamp = value as String
        calendarDate(stamp.substring(0, 10).replace("-", ""))
        calendarTime(stamp.substring(11, 19).replace(":", ""), 59)
    }

    private fun temporal(value: Any?) {
        val data = map(value)
        val form = data["form"]
        val pattern = when (form) {
            "date" -> datePattern
            "utc" -> utcPattern
            "floating", "tzid" -> localPattern
            else -> throw IllegalArgumentException()
        }
        if (form == "tzid") {
            fields(data, "form", "value", "tzid")
            wireRequire(text(data["tzid"], 256) && data["tzid"] != "")
        } else {
            fields(data, "form", "value")
        }
        val stamp = data["value"] as? String ?: throw IllegalArgumentException()
        wireRequire(pattern.matches(stamp))
        calendarDate(stamp)
        if (form != "date") calendarTime(stamp.substring(9), 60)
    }

    private fun generation(data: Map<String, Any?>, connectionId: String) {
        val epoch = data["epoch"]
        wireRequire(data["v"] == 1L && data["connectionId"] == connectionId &&
            epoch is Long && epoch in 1L..Int.MAX_VALUE.toLong())
    }

    /** A fold can split a UTF-8 character, so remove folds at the byte boundary. */
    internal fun calendarText(bytes: ByteArray): String {
        var unfolded: ByteArray? = null
        var start = 0
        var length = 0
        for (index in 0 until bytes.lastIndex) {
            val next = bytes[index + 1].toInt()
            if (bytes[index].toInt() != 0x0a || (next != 0x20 && next != 0x09)) continue
            val end = if (index > start && bytes[index - 1].toInt() == 0x0d) index - 1 else index
            val output = unfolded ?: ByteArray(bytes.size).also { unfolded = it }
            bytes.copyInto(output, length, start, end)
            length += end - start
            start = index + 2
        }
        val output = unfolded ?: return wireUtf8(bytes)
        bytes.copyInto(output, length, start)
        return wireUtf8(output, length = length + bytes.size - start)
    }

    /** Check component framing while keeping the original octets for the fidelity parser. */
    private fun calendarEnvelope(bytes: ByteArray, createUid: String? = null) {
        val root = if (createUid == null) "VCALENDAR" else "VEVENT"
        val lines = calendarText(bytes).replace("\r\n", "\n").removeSuffix("\n").splitToSequence('\n')
        val stack = mutableListOf<String>()
        val createFields = mutableSetOf<String>()
        var events = 0
        var completed = false
        for (line in lines) {
            wireRequire(!completed && line.isNotEmpty() && !calendarControls.containsMatchIn(line))
            val match = marker.matchEntire(line)
            if (match == null) {
                wireRequire(stack.isNotEmpty() && ':' in line && !markerPrefix.containsMatchIn(line))
                if (createUid != null && stack.size == 1) {
                    val name = parameter.split(line, limit = 2).first().uppercase(Locale.ROOT)
                    wireRequire(name != "RECURRENCE-ID")
                    if (name in createKeys) {
                        wireRequire(createFields.add(name) && !line.endsWith(':'))
                        if (name == "UID") wireRequire(line[3] == ':' && line.substring(4) == createUid)
                    }
                }
                continue
            }

            val (direction, rawComponent) = match.destructured
            val component = rawComponent.uppercase(Locale.ROOT)
            if (direction.equals("BEGIN", ignoreCase = true)) {
                wireRequire(stack.size < 8)
                when {
                    stack.isEmpty() -> wireRequire(component == root)
                    stack.size == 1 && root == "VCALENDAR" -> {
                        wireRequire(component == "VEVENT" || component == "VTIMEZONE")
                        if (component == "VEVENT") events++
                    }
                    else -> wireRequire(component !in structuralComponents)
                }
                stack.add(component)
            } else {
                wireRequire(stack.lastOrNull() == component)
                stack.removeAt(stack.lastIndex)
                completed = stack.isEmpty()
            }
        }
        wireRequire(completed && (if (createUid == null) events > 0 else createFields == createKeys))
    }

    private fun control(data: Map<String, Any?>) {
        fields(data, "v", "connectionId", "epoch", "ownerHostId", "state", "capabilities", "lastConfirmedExchange", "sourceKey")
        wireRequire(matches(data["ownerHostId"], uuidPattern) && matches(data["sourceKey"], sourceKeyPattern))
        val state = data["state"]
        wireRequire(state is String && state in controlStates)
        data["lastConfirmedExchange"]?.let(::timestamp)
        capabilities(data["capabilities"])
    }

    private fun operation(data: Map<String, Any?>, uid: String, controlUid: String) {
        val action = data["action"]
        val state = data["state"]
        wireRequire(action is String && action in actions && state is String && state in states)
        val keys = mutableListOf("v", "connectionId", "epoch", "eventUid", "baseProviderVersion",
            "predecessorOpUid", "action", "componentKey", "changes", "state")
        if (action == "create") keys.add("createVevent")
        if (state == "applied") keys.addAll(listOf("resultProviderVersion", "appliedAt"))
        fields(data, *keys.toTypedArray())
        val eventUid = data["eventUid"]
        val baseVersion = data["baseProviderVersion"]
        val predecessor = data["predecessorOpUid"]
        wireRequire(matches(eventUid, uidPattern) && eventUid != uid && eventUid != controlUid)
        wireRequire(if (action == "create") baseVersion == null else matches(baseVersion, uuidPattern))
        wireRequire(predecessor == null || (matches(predecessor, uidPattern) &&
            predecessor != uid && predecessor != controlUid && predecessor != eventUid && action != "create"))

        val key = map(data["componentKey"])
        fields(key, "uid", "recurrenceId")
        wireRequire(text(key["uid"], 1024) && key["uid"] != "")
        key["recurrenceId"]?.let(::temporal)

        val changes = data["changes"] as? List<*> ?: throw IllegalArgumentException()
        wireRequire(if (action == "update") changes.size in 1..5 else changes.isEmpty())
        val seen = mutableSetOf<String>()
        for (value in changes) {
            val change = map(value)
            fields(change, "field", "before", "after")
            val field = change["field"]
            wireRequire(field is String && field in editableFields && seen.add(field))
            for (endpoint in listOf(change["before"], change["after"])) {
                when (field) {
                    "DTSTART" -> temporal(endpoint)
                    "DTEND" -> endpoint?.let(::temporal)
                    else -> wireRequire(endpoint == null || text(endpoint, 4096, multiline = true))
                }
            }
            wireRequire(change["before"] != change["after"])
        }

        if (action == "create") {
            val encoded = data["createVevent"]
            wireRequire(key["recurrenceId"] == null && encoded is String &&
                encoded.length in 1..(4 * ((MAX_CREATE + 2) / 3)))
            val decoded = Base64.getDecoder().decode(encoded as String)
            wireRequire(decoded.size <= MAX_CREATE && Base64.getEncoder().encodeToString(decoded) == encoded)
            calendarEnvelope(decoded, key["uid"] as String)
        }
        if (state == "applied") {
            val resultVersion = data["resultProviderVersion"]
            wireRequire(matches(resultVersion, uuidPattern) && resultVersion != baseVersion)
            timestamp(data["appliedAt"])
        }
    }

    fun decodeReplicaHeader(type: String, raw: ByteArray): ReplicaHeader? {
        if (type != COLLECTION_TYPE || raw.size > MAX_HEADER) return null
        return rejectMalformed {
            val data = map(ExternalCalDavJson(raw).read())
            fields(data, "v", "connectionId", "controlUid")
            wireRequire(data["v"] == 1L && matches(data["connectionId"], uuidPattern) && matches(data["controlUid"], uidPattern))
            ReplicaHeader(data["connectionId"] as String, data["controlUid"] as String)
        }
    }

    fun decodeReplicaRecord(replica: ReplicaHeader, uid: String, raw: ByteArray,
        malformedCalendar: ((Map<String, Any?>) -> Unit)? = null): Record? {
        if (!uidPattern.matches(uid) || raw.size !in 5..(4 + MAX_HEADER + MAX_RESOURCE)) return null
        return rejectMalformed {
            val headerLength = ByteBuffer.wrap(raw).int
            wireRequire(headerLength in 1..minOf(MAX_HEADER, raw.size - 4))
            val meta = map(ExternalCalDavMessagePack(raw, 4, headerLength).read())
            generation(meta, replica.connectionId)
            val kind = meta["externalKind"]
            val offset = 4 + headerLength
            val length = raw.size - offset
            val keys = arrayOf("v", "connectionId", "epoch", "externalKind")
            if (kind == "event") {
                wireRequire(uid != replica.controlUid && length <= MAX_RESOURCE)
                fields(meta, *keys, "visibility", "providerVersion", "capabilities")
                capabilities(meta["capabilities"])
                val bytes = raw.copyOfRange(offset, raw.size)
                when (meta["visibility"]) {
                    "pending" -> wireRequire(meta["providerVersion"] == null && bytes.isEmpty())
                    "live", "deleted" -> {
                        wireRequire(matches(meta["providerVersion"], uuidPattern))
                        if (rejectMalformed { calendarEnvelope(bytes); true } != true) {
                            malformedCalendar?.invoke(meta)
                            return@rejectMalformed null
                        }
                    }
                    else -> throw IllegalArgumentException()
                }
                return@rejectMalformed Record.Event(uid, meta, bytes)
            }

            wireRequire(kind == "control" || kind == "operation")
            wireRequire((kind == "control") == (uid == replica.controlUid))
            wireRequire(length <= (if (kind == "control") MAX_HEADER else MAX_OPERATION))
            fields(meta, *keys)
            val body = map(ExternalCalDavJson(raw.copyOfRange(offset, raw.size)).read())
            generation(body, replica.connectionId)
            wireRequire(body["epoch"] == meta["epoch"])
            if (kind == "control") {
                control(body)
                Record.Control(uid, meta, body)
            } else {
                operation(body, uid, replica.controlUid)
                Record.Operation(uid, meta, body)
            }
        }
    }

    // SDK verification or missing content errors propagate to the caller's sync handling.
    fun readReplicaHeader(collection: Collection): ReplicaHeader? {
        if (collection.isDeleted || collection.collectionType != COLLECTION_TYPE) return null
        return decodeReplicaHeader(COLLECTION_TYPE, collection.content)
    }

    fun readReplicaRecord(replica: ReplicaHeader, item: Item,
        malformedCalendar: ((Map<String, Any?>) -> Unit)? = null): Record? {
        if (item.isDeleted) return null
        return decodeReplicaRecord(replica, item.uid, item.content, malformedCalendar)
    }

    fun isListedEvent(record: Record?, currentEpoch: Int): Boolean =
        record is Record.Event && record.meta["epoch"] == currentEpoch.toLong() && record.meta["visibility"] == "live"

    /** A null result only means this wire-level precheck found no blocker. */
    fun operationWireBlock(
        record: Record.Operation,
        currentEpoch: Int,
        currentVersion: String?,
        effectiveCapabilities: Map<String, Boolean>
    ): String? {
        if (record.meta["epoch"] != currentEpoch.toLong()) return "paused"
        if (record.body["state"] != "queued") return "not-queued"
        if (effectiveCapabilities["read"] != true || effectiveCapabilities[record.body["action"] as String] != true) return "denied"
        return if (record.body["baseProviderVersion"] == currentVersion) null else "conflict"
    }

    private inline fun <T> rejectMalformed(read: () -> T): T? = try {
        read()
    } catch (_: IllegalArgumentException) {
        null
    } catch (_: CharacterCodingException) {
        null
    } catch (_: BufferUnderflowException) {
        null
    } catch (_: DateTimeException) {
        null
    }
}
