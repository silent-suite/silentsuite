package io.silentsuite.sync.externalcaldav

import com.google.gson.GsonBuilder
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.runners.Parameterized
import java.io.File
import java.nio.ByteBuffer
import java.security.MessageDigest

@RunWith(Parameterized::class)
class ExternalCalDavWireTest(@Suppress("UNUSED_PARAMETER") name: String, private val vector: JsonObject) {
    @Test
    fun sharedRecordVector() {
        val rawBody = bodyBytes(vector.getAsJsonObject("body"))
        val header = checkNotNull(ExternalCalDavWire.decodeReplicaHeader(
            collection["type"].asString, collection["text"].asString.toByteArray()
        ))
        val meta = decodeHex(vector["metaHex"].asString)
        val frame = ByteBuffer.allocate(4 + meta.size + rawBody.size)
            .putInt(vector["headerLength"]?.asInt ?: meta.size)
            .put(meta)
            .put(rawBody)
            .array()
        val record = ExternalCalDavWire.decodeReplicaRecord(header, vector["uid"].asString, frame)
        val kind = when (record) {
            is ExternalCalDavWire.Record.Control -> "control"
            is ExternalCalDavWire.Record.Operation -> "operation"
            is ExternalCalDavWire.Record.Event -> "event"
            null -> null
        }
        assertEquals(vector.stringOrNull("kind"), kind)
        val epoch = vector["controlEpoch"]?.asInt ?: 1
        assertEquals(vector["eventList"].asBoolean, ExternalCalDavWire.isListedEvent(record, epoch))
        record ?: return

        assertEquals(vector["meta"], gson.toJsonTree(record.meta))
        when (record) {
            is ExternalCalDavWire.Record.Event -> assertArrayEquals(rawBody, record.body)
            is ExternalCalDavWire.Record.Control -> assertJsonBody(rawBody, record.body)
            is ExternalCalDavWire.Record.Operation -> {
                assertJsonBody(rawBody, record.body)
                val version = if (vector.has("currentVersion")) vector.stringOrNull("currentVersion")
                    else record.body["baseProviderVersion"] as String?
                val capabilities = vector.getAsJsonObject("capabilities")?.entrySet()
                    ?.associate { (key, value) -> key to value.asBoolean }
                    ?: listOf("read", "create", "update", "delete").associateWith { true }
                val expected = vector.stringOrNull("result")
                    ?: if (record.body["state"] == "queued") null else "not-queued"
                assertEquals(expected, ExternalCalDavWire.operationWireBlock(record, epoch, version, capabilities))
            }
        }
    }

    private fun assertJsonBody(raw: ByteArray, body: Map<String, Any?>) {
        assertEquals(JsonParser.parseString(raw.toString(Charsets.UTF_8)), gson.toJsonTree(body))
    }

    private fun bodyBytes(body: JsonObject): ByteArray = when {
        body.has("text") -> body["text"].asString.toByteArray()
        body.has("hex") -> decodeHex(body["hex"].asString)
        body.has("repeat") -> {
            val repeat = body.getAsJsonObject("repeat")
            ByteArray(repeat["count"].asInt) { repeat["byte"].asByte }
        }
        else -> {
            val raw = corpus.resolve(body["fixture"].asString).readBytes()
            assertArrayEquals(decodeHex(body["sha256"].asString), MessageDigest.getInstance("SHA-256").digest(raw))
            raw
        }
    }

    companion object {
        internal val corpus = generateSequence(File(System.getProperty("user.dir"))) { it.parentFile }
            .map { it.resolve("tests/fixtures/external-caldav") }
            .first { it.resolve("wire-v1.json").isFile }
        internal val manifest = JsonParser.parseString(corpus.resolve("wire-v1.json").readText()).asJsonObject
        internal val collection = manifest.getAsJsonObject("collection")
        private val gson = GsonBuilder().serializeNulls().create()

        @JvmStatic
        @Parameterized.Parameters(name = "{0}")
        fun vectors(): List<Array<Any>> = manifest.getAsJsonArray("records").map {
            val vector = it.asJsonObject
            // Put only the short vector name in CI's parameterized test output.
            arrayOf<Any>(vector["name"].asString, vector)
        }
    }
}

class ExternalCalDavCollectionWireTest {
    @Test
    fun collectionTypeAndHeader() {
        val collection = ExternalCalDavWireTest.collection
        val decoded = collection.getAsJsonObject("decoded")
        assertEquals(
            ExternalCalDavWire.ReplicaHeader(decoded["connectionId"].asString, decoded["controlUid"].asString),
            ExternalCalDavWire.decodeReplicaHeader(collection["type"].asString, collection["text"].asString.toByteArray())
        )
        for (invalid in ExternalCalDavWireTest.manifest.getAsJsonArray("invalidCollections")) {
            val candidate = invalid.asJsonObject
            assertNull(ExternalCalDavWire.decodeReplicaHeader(
                candidate["type"].asString, candidate["text"].asString.toByteArray()
            ))
        }
    }
}

private fun decodeHex(value: String): ByteArray = value.chunked(2).map { it.toInt(16).toByte() }.toByteArray()

private fun JsonObject.stringOrNull(key: String): String? =
    get(key)?.takeUnless { it.isJsonNull }?.asString
