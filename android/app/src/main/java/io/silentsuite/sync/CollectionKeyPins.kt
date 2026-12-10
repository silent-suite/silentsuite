package io.silentsuite.sync

import com.etebase.client.Collection
import com.etebase.client.CollectionCrypto
import com.etebase.client.exceptions.EncryptionException
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.Base64

/**
 * Collection key pins, by the same rules as the web app's (packages/core/src/etebase/collection-key-pins.ts).
 *
 * Etebase never rotates a collection key, and every collection is created with its own random key. So one
 * collection UID presenting a different key than before, or two UIDs presenting the same key, never happens
 * legitimately. This device remembers a fingerprint of each collection's key and refuses any collection that
 * breaks either rule, so items are never encrypted under a key that belongs to another collection.
 *
 * Pins are only added, never replaced or removed: a deleted collection, or one whose membership was removed,
 * keeps its pin, so the same UID coming back with another key is still refused. They are kept apart from the
 * Etebase cache so that signing out and in again does not forget them.
 *
 * One file per account, one `uid fingerprint` line per pin, replaced whole on each change.
 */
internal class CollectionKeyPins(private val file: File) {
    /** Whether nothing is pinned for this account on this device yet. */
    val isEmpty: Boolean
        @Synchronized get() = !file.exists()

    /**
     * Refuses [batch] (UID to fingerprint) with [CollectionKeyPinException] if a UID's fingerprint differs from its
     * pin or from its other entries in the batch, or a fingerprint belongs to another UID in the batch or in the
     * pins; otherwise pins the UIDs not pinned yet. The whole batch is checked before anything is written, so a
     * collection that comes before another one with the same key is refused too.
     */
    @Synchronized
    fun admit(batch: List<Pair<String, String>>) {
        val fingerprints = LinkedHashMap<String, String>()
        val owners = HashMap<String, String>()
        for ((uid, fingerprint) in batch) {
            val known = fingerprints[uid]
            val owner = owners[fingerprint]
            if ((known != null && known != fingerprint) || (owner != null && owner != uid)) throw CollectionKeyPinException()
            fingerprints[uid] = fingerprint
            owners[fingerprint] = uid
        }
        if (fingerprints.isEmpty()) return

        val pins = read()
        val pinnedOwners = HashMap<String, String>()
        for ((uid, fingerprint) in pins) pinnedOwners[fingerprint] = uid
        val added = LinkedHashMap<String, String>()
        for ((uid, fingerprint) in fingerprints) {
            val pinned = pins[uid]
            if (pinned != null) {
                if (pinned != fingerprint) throw CollectionKeyPinException()
                continue
            }
            val owner = pinnedOwners[fingerprint]
            if (owner != null && owner != uid) throw CollectionKeyPinException()
            added[uid] = fingerprint
        }
        if (added.isNotEmpty()) write(pins + added)
    }

    /** The stored pins. A file this class did not write is an error, not an empty set of pins. */
    private fun read(): Map<String, String> {
        if (!file.exists()) return emptyMap()
        val pins = LinkedHashMap<String, String>()
        for (line in file.readLines(Charsets.UTF_8)) {
            val fields = line.split(' ')
            if (fields.size != 2 || !TOKEN.matches(fields[0]) || !TOKEN.matches(fields[1]) || pins.put(fields[0], fields[1]) != null)
                throw IOException("The collection key pins are unreadable")
        }
        return pins
    }

    /** Written to a temporary file, synced and then renamed, so a crash leaves the old pins or the new ones. */
    private fun write(pins: Map<String, String>) {
        val directory = requireNotNull(file.parentFile)
        if (!directory.mkdirs() && !directory.isDirectory) throw IOException("Could not keep the collection key pins")
        val temp = File(directory, "${file.name}.tmp")
        FileOutputStream(temp).use { out ->
            out.write(pins.entries.joinToString("") { (uid, fingerprint) -> "$uid $fingerprint\n" }.toByteArray(Charsets.UTF_8))
            out.fd.sync()
        }
        if (!temp.renameTo(file)) {
            temp.delete()
            throw IOException("Could not keep the collection key pins")
        }
    }

    companion object {
        private val TOKEN = Regex("[A-Za-z0-9_-]+")

        /** The web app's label: the same key gives the same fingerprint on every client. */
        private val PIN_LABEL = "silentsuite.collection-key-pin.v1".toByteArray(Charsets.UTF_8)

        /**
         * A MAC of a fixed label under the collection's key, so it reveals nothing about the key. It is not the
         * wrapped key bytes: those change whenever the same key is wrapped again (for example after a re-invite).
         * The MAC does not depend on the crypto manager's version, so it matches the web app's, which asks for
         * version 1 explicitly.
         */
        fun fingerprint(collection: Collection): String {
            val mac = try {
                CollectionCrypto.calculateMac(collection, PIN_LABEL)
            } catch (e: UnsatisfiedLinkError) {
                // A local build on the upstream Maven library has no such method: refuse rather than skip the check.
                throw EncryptionException("This build's Etebase library cannot check collection keys")
            }
            return Base64.getUrlEncoder().withoutPadding().encodeToString(mac)
        }
    }
}

/**
 * A collection's key changed, or it matches another collection's key. An [EncryptionException], like a collection
 * that fails its own integrity check, so every caller treats it the same way: nothing is written for it and nothing
 * local is dropped.
 */
internal class CollectionKeyPinException : EncryptionException("Collection key does not match the key known for this collection")
