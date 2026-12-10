package io.silentsuite.sync

import android.content.Context
import com.etebase.client.*
import com.etebase.client.Collection
import com.etebase.client.exceptions.EtebaseException
import com.etebase.client.exceptions.UrlParseException
import io.silentsuite.sync.log.Logger
import okhttp3.OkHttpClient
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.*
import java.util.concurrent.atomic.AtomicLong

class EtebaseLocalCache private constructor(context: Context, username: String) {
    // Issue #119: log the resolved filesDir before the JNI FileSystemCache.create call.
    // Native errors here don't propagate as EtebaseException, so keep a non-secret breadcrumb.
    private val fsCache: FileSystemCache = run {
        val filesDirPath = context.filesDir.absolutePath
        Logger.log.info("FileSystemCache.create filesDir=$filesDirPath usernameProvided=${username.isNotEmpty()}")
        FileSystemCache.create(filesDirPath, username)
    }
    private val filesDir: File = File(context.filesDir, username)
    private val colsDir: File = File(filesDir, "cols")

    /**
     * Items this device created whose upload is not confirmed yet, one file per item, kept apart
     * from the cache above so nothing reads them as the server's copy. The folder is named by a hash
     * of the username, so no username can point it elsewhere.
     */
    private val pendingCreatesDir: File = File(File(context.noBackupFilesDir, PENDING_CREATES), sha256Hex(username))

    /**
     * This device's collection key pins for the account ([CollectionKeyPins]). Outside the cache folders, so
     * [clearUserCache] at sign-out keeps them; named by a hash of the username like [pendingCreatesDir].
     */
    private val keyPins = CollectionKeyPins(File(File(context.noBackupFilesDir, KEY_PINS), sha256Hex(username)))

    internal fun replicaDirectory(server: String, generation: String?): File {
        val directory = File(pendingCreatesDir, "linked/" + sha256Hex(server + "\u0000" + generation.orEmpty()))
        check(directory.mkdirs() || directory.isDirectory)
        return directory
    }

    internal fun replicaJournalFile(server: String, generation: String?, collection: String): File {
        require(isUid(collection))
        return File(replicaDirectory(server, generation), "$collection.db")
    }

    private fun getCollectionItemsDir(colUid: String): File {
        val colsDir = File(filesDir, "cols")
        val colDir = File(colsDir, colUid)
        return File(colDir, "items")
    }

    /**
     * Held for each check-then-write of a sync run ([writeIfCurrent]) and by [clearUserCache], so
     * a sign-out cleanup never falls between a run's generation check and its write. Never held
     * across a network call, so cleanup never waits on one. Taken after this instance's monitor
     * where both are held, and never the other way round.
     */
    private val writeFence = Any()

    /** Runs [write] and returns true only if [mayWrite] still holds, with no cleanup in between. */
    fun writeIfCurrent(mayWrite: () -> Boolean, write: () -> Unit): Boolean = synchronized(writeFence) {
        if (!mayWrite()) return@synchronized false
        write()
        true
    }

    /**
     * Moves on around every collection write, whoever makes it. The collection list refresh waits
     * for its answers without holding this cache, so an answer can be older than an edit, a
     * deletion or a new collection cached here meanwhile, and the SDK's cache overwrites whatever is
     * there. The refresh therefore notes this before each request and writes the answer only if it
     * has not moved since ([collectionWrites]).
     */
    private val collectionWrites = AtomicLong()

    /** Changes whenever a collection is written to or removed from this cache, or is being so. */
    fun collectionWrites(): Long = collectionWrites.get()

    private inline fun writingCollection(write: () -> Unit) {
        // Counted on both sides, so a reader never sees the same value before and after a write.
        collectionWrites.incrementAndGet()
        try {
            write()
        } finally {
            collectionWrites.incrementAndGet()
        }
    }

    private fun clearUserCache() {
        synchronized(writeFence) {
            fsCache.clearUserCache()
            pendingCreatesDir.deleteRecursively()
        }
    }

    fun saveStoken(stoken: String) {
        fsCache.saveStoken(stoken)
    }

    fun loadStoken(): String? {
        return fsCache.loadStoken()
    }

    fun collectionSaveStoken(colUid: String, stoken: String) {
        fsCache.collectionSaveStoken(colUid, stoken)
    }

    fun collectionLoadStoken(colUid: String): String? {
        return fsCache.collectionLoadStoken(colUid)
    }

    /**
     * Cached collections, optionally of one [type], without decoding their metadata. Filtering by
     * type here means a collection of another type whose metadata this client cannot decode (for
     * example a notebook written by another app) never reaches a caller that only wants its own type.
     */
    fun collections(colMgr: CollectionManager, withDeleted: Boolean = false, type: String? = null): List<Collection> {
        return fsCache._unstable_collectionList(colMgr).filter {
            (withDeleted || !it.isDeleted) && (type == null || it.collectionType == type)
        }
    }

    fun collectionList(colMgr: CollectionManager, withDeleted: Boolean = false, type: String? = null): List<CachedCollection> {
        return collections(colMgr, withDeleted, type).map {
            CachedCollection(it, it.meta, it.collectionType)
        }
    }

    /**
     * For display only: like [collectionList], but a collection whose metadata cannot be decoded is
     * reported and left out instead of failing the whole list. Sync code that reconciles local data
     * against the list must keep using [collectionList], where a missing entry means a removal.
     */
    fun decodableCollectionList(
        colMgr: CollectionManager,
        type: String,
        onUndecodable: (uid: String, error: EtebaseException) -> Unit,
    ): List<CachedCollection> =
        decodeEach(collections(colMgr, type = type), { it.uid }, { CachedCollection(it, it.meta, it.collectionType) }, onUndecodable)

    fun collectionGet(colMgr: CollectionManager, colUid: String): CachedCollection {
        return fsCache.collectionGet(colMgr, colUid).let {
            CachedCollection(it, it.meta, it.collectionType)
        }
    }

    /**
     * Refuses [collections] with [CollectionKeyPinException] when a key fails its pin, and pins the new ones; the
     * whole list is checked before anything is pinned. Every collection read from the server goes through here
     * before it is used or cached. Called with this cache's monitor held, like its other reads and writes.
     *
     * Before anything is pinned, every collection already in this cache (deleted ones too) is pinned along with
     * [collections], so collections cached before pins existed are checked like the rest.
     */
    fun admitCollections(colMgr: CollectionManager, collections: List<Collection>) {
        // No cache folder (one cleared at sign-out) means nothing cached to seed from.
        val cached = if (keyPins.isEmpty && colsDir.isDirectory) collections(colMgr, withDeleted = true) else emptyList()
        keyPins.admit((cached + collections).map { it.uid to CollectionKeyPins.fingerprint(it) })
    }

    /** Caches [collection] once its key passes its pin ([admitCollections]). */
    fun collectionSet(colMgr: CollectionManager, collection: Collection) {
        admitCollections(colMgr, listOf(collection))
        writingCollection { setCollection(colMgr, collection) }
    }

    private fun setCollection(colMgr: CollectionManager, collection: Collection) {
        // A calendar's own content is its Birthdays marker, which the calendar provider's access
        // level is read from after a cache reload, so calendars keep their content here. Every other
        // type, and a collection whose type cannot be read, keeps the existing route.
        val calendar = try {
            collection.collectionType == Constants.ETEBASE_TYPE_CALENDAR
        } catch (e: EtebaseException) {
            false
        }
        if (calendar)
            fsCache.collectionSetWithContent(colMgr, collection)
        else
            fsCache.collectionSet(colMgr, collection)
    }

    fun collectionUnset(colMgr: CollectionManager, colUid: String) = writingCollection {
        try {
            fsCache.collectionUnset(colMgr, colUid)
        } catch (e: UrlParseException) {
            // Ignore, as it just means the file doesn't exist
        }
        if (isUid(colUid)) File(pendingCreatesDir, colUid).deleteRecursively()
    }

    fun itemList(itemMgr: ItemManager, colUid: String, withDeleted: Boolean = false): List<CachedItem> {
        return fsCache._unstable_itemList(itemMgr, colUid).filter {
            withDeleted || !it.isDeleted
        }.map {
            CachedItem(it, it.meta, it.contentString)
        }
    }

    /**
     * For display only: like [itemList], but an item whose metadata or content cannot be decoded
     * (for example a note another app wrote with a fractional mtime) is reported and left out
     * instead of failing the whole list.
     */
    fun decodableItemList(
        itemMgr: ItemManager,
        colUid: String,
        withDeleted: Boolean = false,
        onUndecodable: (uid: String, error: EtebaseException) -> Unit,
    ): List<CachedItem> {
        val items = fsCache._unstable_itemList(itemMgr, colUid).filter { withDeleted || !it.isDeleted }
        return decodeEach(items, { it.uid }, { CachedItem(it, it.meta, it.contentString) }, onUndecodable)
    }

    /** The cached revision of an item, read without decoding it; null when the item is not cached. */
    fun itemEtag(itemMgr: ItemManager, colUid: String, itemUid: String): String? {
        return try {
            fsCache.itemGet(itemMgr, colUid, itemUid).etag
        } catch (e: EtebaseException) {
            null
        }
    }

    fun itemGet(itemMgr: ItemManager, colUid: String, itemUid: String): CachedItem? {
        // Need the try because the inner call doesn't return null on missing, but an error
        val ret = try {
            fsCache.itemGet(itemMgr, colUid, itemUid)
        } catch (e: EtebaseException) {
            return null
        }
        return ret.let {
            CachedItem(it, it.meta, it.contentString)
        }
    }

    fun itemSet(itemMgr: ItemManager, colUid: String, item: Item) {
        fsCache.itemSet(itemMgr, colUid, item)
    }

    fun itemUnset(itemMgr: ItemManager, colUid: String, itemUid: String) {
        fsCache.itemUnset(itemMgr, colUid, itemUid)
    }

    private fun pendingCreateFile(colUid: String, itemUid: String): File? =
        if (isUid(colUid) && isUid(itemUid)) File(File(pendingCreatesDir, colUid), itemUid) else null

    /**
     * Keeps a new item, as [ItemManager.cacheSave] wrote it, until its upload is confirmed. Written
     * to a temporary file, synced and then renamed, so a crash leaves the old state or the new one.
     */
    fun pendingCreateSave(colUid: String, itemUid: String, cached: ByteArray) {
        val file = pendingCreateFile(colUid, itemUid) ?: return
        file.parentFile?.mkdirs()
        val temp = File(file.parentFile, "${file.name}.tmp")
        FileOutputStream(temp).use {
            it.write(cached)
            it.fd.sync()
        }
        if (!temp.renameTo(file)) {
            temp.delete()
            throw java.io.IOException("Could not keep a new item until its upload is confirmed")
        }
    }

    /** The new item kept by [pendingCreateSave], or null when there is none. */
    fun pendingCreateLoad(colUid: String, itemUid: String): ByteArray? =
        pendingCreateFile(colUid, itemUid)?.takeIf { it.isFile }?.readBytes()

    fun pendingCreateRemove(colUid: String, itemUid: String) {
        pendingCreateFile(colUid, itemUid)?.delete()
    }

    companion object {
        private const val PENDING_CREATES = "etebase-pending-creates"
        private const val KEY_PINS = "etebase-collection-key-pins"
        private val UID = Regex("[A-Za-z0-9_-]+")

        private fun isUid(value: String) = UID.matches(value)

        private fun sha256Hex(value: String): String = MessageDigest.getInstance("SHA-256")
            .digest(value.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }

        private val localCacheCache: HashMap<String, EtebaseLocalCache> = HashMap()

        fun getInstance(context: Context, username: String): EtebaseLocalCache {
            synchronized(localCacheCache) {
                val cached = localCacheCache.get(username)
                if (cached != null) {
                    return cached
                } else {
                    val ret = EtebaseLocalCache(context, username)
                    localCacheCache.set(username, ret)
                    return ret
                }
            }
        }

        fun clearUserCache(context: Context, username: String) {
            val localCache = getInstance(context, username)
            localCache.clearUserCache()
            localCacheCache.remove(username)
        }

        // FIXME: If we ever cache this we need to cache bust on changePassword
        fun getEtebase(
            context: Context,
            httpClient: OkHttpClient,
            settings: AccountSettings,
            sessionOverride: String? = null,
        ): Account {
            val client = EtebaseClientCertificates.client(context, httpClient, settings.uri?.toString())
            // On first login AccountManager.setUserData hasn't always landed by the time
            // the next activity reads it back, so accept an in-memory override from the
            // caller and fall back to the persisted value only if one wasn't supplied.
            val session = sessionOverride
                ?: settings.etebaseSession
                ?: run {
                    // Issue #119: distinguish "userData not yet flushed" (sessionOverride was
                    // not provided AND persisted session is missing) from "session genuinely
                    // missing." Logging the userData keys also surfaces partial-state account
                    // collisions where the Android account row exists but setUserData hasn't
                    // landed yet.
                    // AccountSettings's key constants are private; keep this list in sync with
                    // AccountSettings.companion. Logging only the *names* of keys present (not
                    // values) avoids leaking session tokens or URIs into the log file.
                    val accountManager = android.accounts.AccountManager.get(context)
                    val userDataKeys = listOf(
                        "version",
                        "uri",
                        "user_name",
                        "etebase_session",
                    ).filter { accountManager.getUserData(settings.account, it) != null }
                    Logger.log.severe(
                        "Etebase session is null: " +
                                "sessionOverrideProvided=${sessionOverride != null} " +
                                "userDataKeys=$userDataKeys"
                    )
                    throw IllegalStateException("Etebase session is null")
                }
            return Account.restore(client, session, null)
        }
    }
}

data class CachedCollection(val col: Collection, val meta: ItemMetadata, val collectionType: String)

data class CachedItem(val item: Item, val meta: ItemMetadata, val content: String)

/**
 * Decodes each entry on its own: an entry the binding cannot decode is reported and left out, and
 * the rest still come back. Only [EtebaseException] is treated as undecodable data; anything else
 * is a real failure and propagates.
 */
internal inline fun <T, R : Any> decodeEach(
    entries: List<T>,
    uidOf: (T) -> String,
    decode: (T) -> R,
    onUndecodable: (uid: String, error: EtebaseException) -> Unit,
): List<R> = entries.mapNotNull { entry ->
    try {
        decode(entry)
    } catch (e: EtebaseException) {
        onUndecodable(uidOf(entry), e)
        null
    }
}
