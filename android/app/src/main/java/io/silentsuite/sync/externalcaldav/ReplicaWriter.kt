package io.silentsuite.sync.externalcaldav

import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.nio.ByteBuffer

/** The SDK allocates the item UID before the frame is built. Validate the finished bytes for that UID. */
internal object ReplicaWriter {
    fun operation(replica: ExternalCalDavWire.ReplicaHeader, uid: String, body: Map<String, Any?>): ByteArray =
        frame(replica, uid, mapOf("externalKind" to "operation", "v" to 1,
            "connectionId" to replica.connectionId, "epoch" to body.getValue("epoch")), json(body).toByteArray())

    fun placeholder(replica: ExternalCalDavWire.ReplicaHeader, uid: String, epoch: Long): ByteArray =
        frame(replica, uid, mapOf("externalKind" to "event", "v" to 1, "connectionId" to replica.connectionId,
            "epoch" to epoch, "visibility" to "pending", "providerVersion" to null,
            "capabilities" to listOf("read", "create", "update", "delete").associateWith { false }), byteArrayOf())

    internal fun frame(replica: ExternalCalDavWire.ReplicaHeader, uid: String, meta: Map<String, Any?>, body: ByteArray): ByteArray {
        val bytes = ByteArrayOutputStream()
        val out = DataOutputStream(bytes)
        fun pack(value: Any?) {
            when (value) {
                is Map<*, *> -> {
                    require(value.size <= 15)
                    out.writeByte(0x80 + value.size)
                    value.forEach { (k, v) -> pack(k as String); pack(v) }
                }
                is String -> {
                    val raw = value.toByteArray()
                    require(raw.size <= 255)
                    if (raw.size < 32) out.writeByte(0xa0 + raw.size)
                    else { out.writeByte(0xd9); out.writeByte(raw.size) }
                    out.write(raw)
                }
                is Number -> { out.writeByte(0xd2); require(value.toLong() in 1..Int.MAX_VALUE.toLong()); out.writeInt(value.toInt()) }
                is Boolean -> out.writeByte(if (value) 0xc3 else 0xc2)
                null -> out.writeByte(0xc0)
                else -> error("Invalid replica header")
            }
        }
        pack(meta)
        val frame = ByteBuffer.allocate(4 + bytes.size() + body.size).putInt(bytes.size()).put(bytes.toByteArray()).put(body).array()
        requireNotNull(ExternalCalDavWire.decodeReplicaRecord(replica, uid, frame)) { "Invalid replica record" }
        return frame
    }

    // JSONObject(Map) on Android omits nulls on some writing paths. Wire nulls must be explicit.
    fun json(value: Any?): String = when (value) {
        null -> "null"
        is String -> JSONObject.quote(value)
        is Long, is Int, is Boolean -> value.toString()
        is Map<*, *> -> value.entries.joinToString(",", "{", "}") { json(it.key as String) + ":" + json(it.value) }
        is List<*> -> value.joinToString(",", "[", "]") { json(it) }
        else -> error("Invalid operation value")
    }
}
