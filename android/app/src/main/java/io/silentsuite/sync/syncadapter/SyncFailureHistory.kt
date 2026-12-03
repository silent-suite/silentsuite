package io.silentsuite.sync.syncadapter

import io.silentsuite.sync.syncadapter.SyncStatusStore.FailureCategory
import io.silentsuite.sync.syncadapter.SyncStatusStore.MainIdentity
import io.silentsuite.sync.syncadapter.SyncStatusStore.Service
import java.util.Locale
import java.util.UUID

/**
 * Local report evidence. The codec keeps ownership and correlation metadata out of the report.
 * SyncStatusStore serializes every operation with its status lock.
 */
internal class SyncFailureHistory(private val storage: SyncStatusStore.Storage) {
    enum class Stage { SCHEDULED, RUNNING, STATUS_CHECK }
    enum class Started { YES, NO, UNKNOWN }

    data class FailedStatus(val at: Long, val reason: FailureCategory)

    data class Ref(val owner: MainIdentity, val service: Service, val event: UUID)

    data class Observation(
        val service: Service,
        val stage: Stage,
        val reason: FailureCategory?,
        val requestStarted: Started? = null,
    ) {
        fun valid(): Boolean = when (reason) {
            FailureCategory.INTERRUPTED ->
                stage == Stage.SCHEDULED && requestStarted == Started.NO ||
                    stage == Stage.STATUS_CHECK && requestStarted in listOf(Started.YES, Started.UNKNOWN)
            else -> stage == Stage.RUNNING && requestStarted == null
        }
    }

    data class Row(
        val id: UUID,
        val at: Long,
        val revision: Long,
        val observation: Observation,
        val recoveredFailure: UUID? = null,
    )

    data class Snapshot(val owner: MainIdentity, val epoch: UUID, val previewedAt: Long, val rows: List<Row>, val failure: Row) {
        fun json(): String = buildString {
            append("{\n  \"version\": 1,\n  \"failure\": ")
            append(renderRow(failure, previewedAt, "  "))
            if (rows.isNotEmpty()) {
                append(",\n  \"history\": [\n")
                append(rows.joinToString(",\n") { "    " + renderRow(it, previewedAt, "    ") })
                append("\n  ]")
            }
            append("\n}")
        }

        fun encode(): String = buildString {
            append(owner.storageKey).append('|').append(epoch).append('|').append(previewedAt).append('\n')
            append(encodeRow(failure))
            rows.forEach { append('\n').append(encodeRow(it)) }
        }

        companion object {
            fun decode(raw: String): Snapshot? {
                if (raw.length > MAX_ENCODED) return null
                val lines = raw.lines()
                if (lines.size !in 2..MAX_ROWS + 2) return null
                val header = lines.first().split('|')
                if (header.size != 3) return null
                val owner = SyncStatusStore.identityFromStorageKey(header[0]) ?: return null
                val epoch = parseUuid(header[1]) ?: return null
                val previewedAt = header[2].toLongOrNull()?.takeIf { it >= 0 } ?: return null
                val failure = decodeRow(lines[1])?.takeIf { it.observation.reason != null && isFresh(it.at, previewedAt) }
                    ?: return null
                val rows = lines.drop(2).map { decodeRow(it)?.takeIf { row -> isFresh(row.at, previewedAt) } ?: return null }
                return Snapshot(owner, epoch, previewedAt, rows, failure)
            }
        }
    }

    private data class Record(val epoch: UUID, val cleared: Set<String>, val rows: List<Row>)

    fun sweep(now: Long, owners: Set<MainIdentity>?) {
        val puts = mutableMapOf<String, String>()
        val removes = mutableSetOf<String>()
        storage.keys().filter { it.startsWith(PREFIX) }.forEach { key ->
            val owner = SyncStatusStore.identityFromStorageKey(key.removePrefix(PREFIX))
            val raw = storage.get(key)
            val record = raw?.let(::decode)
            when {
                owner == null || (owners != null && owner !in owners) || record == null -> removes += key
                else -> {
                    val retained = record.rows.filter { isFresh(it.at, now) }
                    if (retained.isEmpty() && record.cleared.isEmpty()) removes += key
                    else if (retained != record.rows) puts[key] = encode(record.copy(rows = retained))
                }
            }
        }
        if (puts.isNotEmpty() || removes.isNotEmpty()) storage.commit(puts, removes)
    }

    fun append(owner: MainIdentity, observation: Observation, revision: Long, at: Long, now: Long,
        lifecycleIds: Set<String>, priorFailure: FailedStatus?) {
        if (!observation.valid() || !isFresh(at, now)) return
        val current = read(owner) ?: Record(UUID.randomUUID(), emptySet(), emptyList())
        val scope = observation.service
        if (lifecycleIds.any { correlation(scope, it) in current.cleared }) return
        val retained = current.rows.filter { isFresh(it.at, now) }
        val recoveredFailure = if (observation.reason == null) {
            val previous = retained.lastOrNull { it.observation.service == scope } ?: return
            if (priorFailure == null || !previous.matches(priorFailure) || previous.revision >= revision) return
            previous.id
        } else null
        val row = Row(UUID.randomUUID(), at, revision, observation, recoveredFailure)
        val next = current.copy(rows = (retained + row).takeLast(MAX_ROWS))
        storage.commit(puts = mapOf(key(owner) to encode(next)))
    }

    fun reference(owner: MainIdentity, service: Service, revision: Long, at: Long,
        recovered: Boolean, failure: FailedStatus, now: Long): Ref? {
        val rows = read(owner)?.rows?.filter { it.observation.service == service && isFresh(it.at, now) } ?: return null
        val latest = rows.lastOrNull() ?: return null
        if (!recovered) {
            if (latest.revision != revision || latest.at != at || !latest.matches(failure)) return null
        } else {
            // An ordinary later success still leaves the same last failure in v2 status.
            val preceding = rows.getOrNull(rows.lastIndex - 1) ?: return null
            if (latest.observation.reason != null || latest.revision > revision ||
                (latest.revision == revision && latest.at != at) ||
                preceding.id != latest.recoveredFailure || !preceding.matches(failure)) return null
        }
        return Ref(owner, service, latest.id)
    }

    fun snapshot(ref: Ref, now: Long): Snapshot? {
        val current = read(ref.owner) ?: return null
        val rows = current.rows.filter { isFresh(it.at, now) }
        val serviceRows = rows.filter { it.observation.service == ref.service }
        val terminalIndex = serviceRows.indexOfFirst { it.id == ref.event }
        val terminal = serviceRows.getOrNull(terminalIndex) ?: return null
        val failure = if (terminal.observation.reason != null) terminal
            else serviceRows.getOrNull(terminalIndex - 1)?.takeIf {
                it.id == terminal.recoveredFailure && it.observation.reason != null
            } ?: return null
        return Snapshot(ref.owner, current.epoch, now, rows, failure)
    }

    private fun Row.matches(failure: FailedStatus) = at == failure.at && observation.reason == failure.reason

    fun valid(snapshot: Snapshot, now: Long): Boolean =
        now >= snapshot.previewedAt && read(snapshot.owner)?.epoch == snapshot.epoch &&
            isFresh(snapshot.failure.at, now) && snapshot.rows.all { isFresh(it.at, now) }

    fun clear(owner: MainIdentity, active: Set<String>): Boolean =
        storage.commit(puts = mapOf(key(owner) to encode(Record(UUID.randomUUID(), active, emptyList()))))

    fun remove(owner: MainIdentity) {
        storage.commit(removes = setOf(key(owner)))
    }

    private fun read(owner: MainIdentity): Record? = storage.get(key(owner))?.let(::decode)
    private fun key(owner: MainIdentity) = PREFIX + owner.storageKey

    companion object {
        private const val PREFIX = "sync_report."
        private const val MAX_ROWS = 32
        private const val MAX_ENCODED = 8192
        private const val HOUR = 3_600_000L
        private const val WEEK = 168 * HOUR

        fun correlation(service: Service, id: String) = "${service.name}:$id"

        private fun isFresh(at: Long, now: Long) = at in 0..now && now - at < WEEK

        private fun renderRow(row: Row, now: Long, indent: String): String = buildString {
            val value = row.observation
            append("{\n")
            append(indent).append("  \"kind\": \"").append(if (value.reason == null) "recovered" else "failed").append("\",\n")
            append(indent).append("  \"hours_ago\": ").append((now - row.at) / HOUR).append(",\n")
            append(indent).append("  \"stage\": \"").append(value.stage.wire()).append("\",\n")
            value.reason?.let { append(indent).append("  \"reason\": \"").append(it.wire()).append("\",\n") }
            append(indent).append("  \"service\": \"").append(value.service.wire()).append('"')
            value.requestStarted?.let {
                append(",\n").append(indent).append("  \"request_started\": \"").append(it.wire()).append('"')
            }
            append('\n').append(indent).append('}')
        }

        private fun Enum<*>.wire() = name.lowercase(Locale.ROOT)

        private fun encode(record: Record) = buildString {
            append("1|").append(record.epoch).append('|').append(record.cleared.joinToString(","))
            record.rows.forEach { append('\n').append(encodeRow(it)) }
        }

        private fun decode(raw: String): Record? {
            if (raw.length > MAX_ENCODED) return null
            val lines = raw.lines()
            if (lines.size > MAX_ROWS + 1) return null
            val head = lines.first().split('|')
            if (head.size != 3 || head[0] != "1") return null
            val epoch = parseUuid(head[1]) ?: return null
            val cleared = if (head[2].isEmpty()) emptySet() else head[2].split(',').toSet()
            if (cleared.size > Service.values().size * 2 || cleared.any { !CORRELATION.matches(it) }) return null
            return Record(epoch, cleared, lines.drop(1).mapNotNull(::decodeRow))
        }

        private val CORRELATION = Regex("(CALENDAR|CONTACTS|TASKS|NOTES):[A-Za-z0-9._-]{1,128}")

        private fun encodeRow(row: Row): String {
            val value = row.observation
            return listOf(row.id, row.at, row.revision, value.service.name, value.stage.name,
                value.reason?.name.orEmpty(), value.requestStarted?.name.orEmpty(), row.recoveredFailure?.toString().orEmpty())
                .joinToString("|")
        }

        private fun decodeRow(raw: String): Row? {
            val fields = raw.split('|')
            if (fields.size !in 7..8) return null
            val id = parseUuid(fields[0]) ?: return null
            val at = fields[1].toLongOrNull()?.takeIf { it >= 0 } ?: return null
            val revision = fields[2].toLongOrNull()?.takeIf { it >= 0 } ?: return null
            val service = parseEnum(Service.entries, fields[3]) ?: return null
            val stage = parseEnum(Stage.entries, fields[4]) ?: return null
            val reason = if (fields[5].isEmpty()) null else parseEnum(FailureCategory.entries, fields[5]) ?: return null
            val started = if (fields[6].isEmpty()) null else parseEnum(Started.entries, fields[6]) ?: return null
            val observation = Observation(service, stage, reason, started)
            val recoveredFailure = fields.getOrNull(7)?.takeIf { it.isNotEmpty() }?.let {
                parseUuid(it) ?: return null
            }
            if (recoveredFailure != null && reason != null) return null
            return Row(id, at, revision, observation, recoveredFailure).takeIf { observation.valid() }
        }

        fun parseUuid(raw: String): UUID? =
            runCatching { UUID.fromString(raw) }.getOrNull()?.takeIf { it.toString() == raw }

        private fun <T : Enum<T>> parseEnum(entries: List<T>, raw: String) =
            entries.firstOrNull { it.name == raw }
    }
}
