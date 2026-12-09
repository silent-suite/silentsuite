package io.silentsuite.sync

import com.etebase.client.exceptions.EncryptionException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException

/** The pin rules on fingerprints alone; the fingerprint itself comes from the native binding. */
class CollectionKeyPinsTest {
    @get:Rule val folder = TemporaryFolder()

    private val file by lazy { File(folder.root, "pins/account") }
    private val pins by lazy { CollectionKeyPins(file) }

    private fun refused(batch: List<Pair<String, String>>) {
        val before = if (file.exists()) file.readBytes() else null
        assertThrows(CollectionKeyPinException::class.java) { pins.admit(batch) }
        assertEquals("a refused batch writes nothing", before?.toList(), if (file.exists()) file.readBytes().toList() else null)
    }

    @Test fun `new collections are pinned and the same keys pass again`() {
        assertTrue(pins.isEmpty)
        pins.admit(listOf("x" to "kx", "y" to "ky"))
        assertFalse(pins.isEmpty)
        pins.admit(listOf("y" to "ky", "x" to "kx"))
        assertEquals("x kx\ny ky\n", file.readText())
        // Another instance reads what this one wrote.
        assertThrows(CollectionKeyPinException::class.java) { CollectionKeyPins(file).admit(listOf("x" to "ky")) }
    }

    @Test fun `a collection whose key changed is refused and keeps its pin`() {
        pins.admit(listOf("x" to "kx"))
        refused(listOf("x" to "other"))
        pins.admit(listOf("x" to "kx"))
    }

    @Test fun `a collection with another collection's key is refused, even before it was ever pinned`() {
        pins.admit(listOf("y" to "ky"))
        refused(listOf("x" to "ky"))
    }

    @Test fun `the whole batch is checked first, so order in it does not matter`() {
        refused(listOf("x" to "k", "y" to "k"))
        refused(listOf("x" to "k1", "x" to "k2"))
        // Nothing of a refused batch was pinned: X can still be pinned with its own key.
        assertTrue(pins.isEmpty)
        pins.admit(listOf("x" to "k", "z" to "kz"))
        refused(listOf("new" to "kn", "y" to "k"))
        pins.admit(listOf("new" to "kn"))
    }

    @Test fun `a deleted collection keeps its pin, because pins are never removed`() {
        pins.admit(listOf("x" to "kx"))
        pins.admit(listOf("y" to "ky"))
        refused(listOf("x" to "ky"))
        assertEquals("x kx\ny ky\n", file.readText())
    }

    @Test fun `an empty batch pins nothing`() {
        pins.admit(emptyList())
        assertTrue(pins.isEmpty)
    }

    @Test fun `pins that cannot be read refuse everything instead of counting as none`() {
        file.parentFile!!.mkdirs()
        file.writeText("x kx\nnot a pin line\n")
        assertThrows(IOException::class.java) { pins.admit(listOf("y" to "ky")) }
        file.writeText("x kx\nx ky\n")
        assertThrows(IOException::class.java) { pins.admit(listOf("y" to "ky")) }
    }

    @Test fun `a refusal is an integrity failure like any other`() {
        val refusal: Exception = CollectionKeyPinException()
        assertTrue(refusal is EncryptionException)
    }
}
