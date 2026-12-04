package at.bitfire.ical4android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.ObjectOutputStream
import java.util.Base64

@Suppress("DEPRECATION")
class LegacyPropertyRowTest {

    @Test
    fun ignoresSerializedLegacyValueWithoutReadingIt() {
        val bytes = ByteArrayOutputStream()
        ObjectOutputStream(bytes).use { it.writeObject("legacy value") }
        val encoded = Base64.getEncoder().encodeToString(bytes.toByteArray())
        var valueReads = 0

        val property = readUnknownPropertyRow(AndroidEvent.EXT_UNKNOWN_PROPERTY) {
            valueReads++
            encoded
        }

        assertNull(property)
        assertEquals(0, valueReads)
    }

    @Test
    fun ignoresInvalidBase64LegacyValueWithoutReadingIt() {
        var valueReads = 0

        val property = readUnknownPropertyRow(AndroidEvent.EXT_UNKNOWN_PROPERTY) {
            valueReads++
            "!invalid-base64!"
        }

        assertNull(property)
        assertEquals(0, valueReads)
    }
}
