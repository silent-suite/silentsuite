package io.silentsuite.sync.notes.edit

import com.etebase.client.Collection
import com.etebase.client.CollectionAccessLevel
import com.etebase.client.CollectionManager
import com.etebase.client.Item
import com.etebase.client.ItemManager
import com.etebase.client.ItemMetadata
import com.etebase.client.exceptions.EtebaseException
import io.silentsuite.sync.Constants
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.notes.edit.NotePushPolicy.NotebookCheck
import io.silentsuite.sync.notes.edit.NotePushStep.Built
import io.silentsuite.sync.notes.edit.NotePushStep.NotBuilt
import io.silentsuite.sync.notes.edit.NotePushStep.Notebook
import io.silentsuite.sync.notes.edit.NotePushStep.ServerItem
import io.silentsuite.sync.syncadapter.SyncRunGuard
import java.io.IOException

/**
 * [NotePushStep.Remote] on the Etebase binding, for one run of one account.
 *
 * Every request makes [SyncRunGuard.check] first. Every Etebase cache write takes the cache monitor and,
 * inside it, goes through [SyncRunGuard.write], which takes the cache's write fence. The pending store is
 * only read here (the stored notebook copies), never while the cache monitor is held, so the pending
 * lock is never held together with either (design 3.1).
 *
 * Pending entries are decrypted through the notebook copy the store keeps (design 3.1), and through
 * the cached notebook only when there is no usable copy. Both use the notebook's key, so an item one of
 * them made reads the same through the other.
 */
internal class EtebasePushRemote(
    private val cache: EtebaseLocalCache,
    private val colMgr: CollectionManager,
    private val store: PendingNotesStore,
    private val guard: SyncRunGuard,
    private val now: () -> Long = System::currentTimeMillis,
) : NotePushStep.Remote {

    /** The notebooks as the cache holds them after this run's refresh, deleted ones included; read once. */
    private val cached: MutableMap<String, Collection> by lazy {
        synchronized(cache) {
            cache.collections(colMgr, withDeleted = true, type = Constants.ETEBASE_TYPE_NOTES).associateByTo(HashMap()) { it.uid }
        }
    }

    private val managers = HashMap<String, ItemManager>()

    override fun notebook(notebookUid: String): Notebook {
        val col = cached[notebookUid] ?: return Notebook.MISSING
        return when {
            col.isDeleted -> Notebook.DELETED
            col.accessLevel == CollectionAccessLevel.ReadOnly -> Notebook.READ_ONLY
            else -> Notebook.WRITABLE
        }
    }

    override fun upload(entry: PendingEntry): ServerItem {
        val itemMgr = manager(entry.notebookUid)
        val item = itemMgr.cacheLoad(entry.blob)
        guard.check()
        // One note per call and never a sync token: the binding reports a stale token as the same
        // conflict as a wrong etag, and the etag check is what keeps a newer server copy (design 3.3).
        itemMgr.transaction(arrayOf(item))
        return serverItem(itemMgr, item)
    }

    override fun fetch(entry: PendingEntry): ServerItem {
        val itemMgr = manager(entry.notebookUid)
        guard.check()
        val item = itemMgr.fetch(entry.noteUid)
        // The conflict step can drop the entry on this copy without decrypting it (our own upload),
        // so it has to be this note, and its revision has to name what it holds.
        // Anything else is the entry's failure, and nothing is resolved without the real copy.
        check(item.uid == entry.noteUid && item.verify()) { "the server answered with another note, or one that does not verify" }
        return serverItem(itemMgr, item)
    }

    override fun fetchMoved(move: PendingEntry.Move): ServerItem {
        val itemMgr = manager(move.notebookUid)
        guard.check()
        val item = itemMgr.fetch(move.noteUid)
        requireMovedCopy(move, item.uid, item::verify)
        return serverItem(itemMgr, item)
    }

    override fun fetchNotebook(notebookUid: String): NotebookCheck.Found {
        guard.check()
        val col = colMgr.fetch(notebookUid)
        requireFetchedNotebook(notebookUid, col.uid, { col.collectionType }, col::verify)
        synchronized(cache) { cache.admitCollections(colMgr, listOf(col)) }
        return NotebookCheck.Found(readOnly = col.accessLevel == CollectionAccessLevel.ReadOnly, deleted = col.isDeleted)
    }

    override fun cache(entry: PendingEntry, item: ServerItem) {
        val itemMgr = manager(entry.notebookUid)
        val handle = item.handle as? Item ?: itemMgr.cacheLoad(item.blob)
        synchronized(cache) {
            guard.write(cache) { cache.itemSet(itemMgr, entry.notebookUid, handle) }
        }
    }

    override fun unsetNotebook(notebookUid: String) {
        synchronized(cache) {
            guard.write(cache) { cache.collectionUnset(colMgr, notebookUid) }
        }
        cached.remove(notebookUid)
    }

    /**
     * The server copy with the entry's change on top: its text, with its name and mtime
     * merged into the server copy's metadata, so fields another client wrote there are kept. The result
     * keeps the server copy's revision as its base, so its push names the copy it was built on.
     * For a pending delete, the server copy marked deleted: the step rebases a delete only onto a copy
     * of ours (NotePushPolicy.decide), so it never deletes over another client's change.
     */
    override fun rebase(entry: PendingEntry, onto: ServerItem): Built {
        val itemMgr = manager(entry.notebookUid)
        val target = itemMgr.cacheLoad(onto.blob)
        when (entry.state) {
            PendingEntry.State.UPSERT -> {
                val local = itemMgr.cacheLoad(entry.blob)
                val (name, mtime) = nameAndMtime(local)
                target.setContent(local.content)
                writeNameAndMtime(target, name, mtime)
            }
            PendingEntry.State.DELETE -> markDeleted(target, now())
            PendingEntry.State.HELD -> error("held text is never rebased")
        }
        return Built(target.etag, itemMgr.cacheSaveWithContent(target))
    }

    /**
     * A new note in the entry's notebook with the entry's text and fresh metadata (name and mtime only,
     * as the web's move writes), dated now so it shows at the top of every list (design 3.4).
     */
    override fun newNote(entry: PendingEntry, conflictedCopy: Boolean): PendingEntry {
        val itemMgr = manager(entry.notebookUid)
        val local = itemMgr.cacheLoad(entry.blob)
        val (name, _) = nameAndMtime(local)
        // Stored on the server and read by every client, so in English like the web's own "Untitled".
        val title = if (conflictedCopy) NotePushPolicy.conflictCopyTitle(name, UNTITLED, CONFLICTED_COPY) else name
        val note = itemMgr.create(ItemMetadata(), local.content)
        val mtime = now()
        val fresh = NoteMetaCodec.fresh(title, mtime)
        note.setMetaRaw(fresh.bytes)
        checkReadsBack(note, fresh.name, mtime)
        return PendingEntry(note.uid, entry.notebookUid, PendingEntry.State.UPSERT, version = 0L, revision = note.etag,
            isCreate = true, blob = itemMgr.cacheSaveWithContent(note))
    }

    private fun serverItem(itemMgr: ItemManager, item: Item) =
        ServerItem(item.etag, item.isDeleted, itemMgr.cacheSaveWithContent(item), item)

    /** The notebook's item manager, from the stored copy when there is a usable one, else from the cache. */
    private fun manager(notebookUid: String): ItemManager = managers.getOrPut(notebookUid) {
        val copy = try {
            store.notebook(notebookUid)?.let { colMgr.cacheLoad(it) }
        } catch (e: IOException) {
            Logger.log.warning("The stored copy of a notebook could not be read: ${e.javaClass.name}")
            null
        } catch (e: EtebaseException) {
            Logger.log.warning("The stored copy of a notebook could not be loaded: ${e.javaClass.name}")
            null
        }
        val col = copy ?: cached[notebookUid] ?: throw IllegalStateException("no copy of the notebook to decrypt with")
        colMgr.getItemManager(col)
    }

    /**
     * The name and mtime of a pending edit, from its own raw metadata and never through the typed decoder
     * (design decision 5). Without a usable time of its own it gets the time of the run.
     */
    private fun nameAndMtime(item: Item): Pair<String, Long> = pendingNameAndMtime(item.metaRaw, now)

    /** Merges [name] and [mtime] into [item]'s metadata (design 3.2), or holds the text: see [metadataToWrite]. */
    private fun writeNameAndMtime(item: Item, name: String, mtime: Long) {
        val merged = metadataToWrite(item.metaRaw, name, mtime)
        item.setMetaRaw(merged.bytes)
        checkReadsBack(item, merged.name, mtime)
    }

    /**
     * What was written must read back, or nothing is uploaded and the text is held. The name is compared
     * from the raw bytes, never through a typed string: by the platform source Android 5.0 and 5.1 do not
     * decode characters above U+FFFF there, and a debuggable build on 5.0 aborted (design 3.2, decision
     * 5). The time is the typed decoder's, which also shows that the binding's typed decoder still
     * accepts the map.
     */
    private fun checkReadsBack(item: Item, name: String, mtime: Long) =
        requireReadBack(name, mtime) { readBack(item.metaRaw) { item.meta.mtime } }

    companion object {
        private const val UNTITLED = "Untitled"
        private const val CONFLICTED_COPY = "(conflicted copy)"

        /**
         * [fetchMoved]'s check of the server's answer for [move]'s copy. That answer lets the original be deleted, so it
         * has to be the copy itself ([uid]), as the server signed it ([verifies]): another note of the same notebook
         * verifies as well.
         */
        fun requireMovedCopy(move: PendingEntry.Move, uid: String, verifies: () -> Boolean) {
            check(uid == move.noteUid && verifies()) { "the server answered with another note, or one that does not verify" }
        }

        /**
         * [fetchNotebook]'s check of the server's answer for [notebookUid]. That answer holds or releases every change waiting
         * in the notebook, and lets a move's delete of the original go, so it has to be that notebook ([uid]), as signed
         * ([verifies]), and a notes notebook ([type]). Anything else throws, which the push step takes as no answer.
         */
        fun requireFetchedNotebook(notebookUid: String, uid: String, type: () -> String, verifies: () -> Boolean) {
            check(uid == notebookUid && verifies() && type() == Constants.ETEBASE_TYPE_NOTES) {
                "the server answered with another collection, or one that does not verify"
            }
        }

        /**
         * Marks [item] deleted so that it carries no note text: its content is emptied and its name blanked first, so a
         * delete built on unsynced text the user confirmed for discard sends none of that text, not even encrypted, into
         * the deleted revision the server keeps. The name goes through the raw merge, which keeps every other field
         * another client wrote; metadata the merge refuses is left as it is rather than not deleting the note.
         */
        fun markDeleted(item: Item, now: Long) {
            item.setContent("")
            (NoteMetaCodec.merge(item.metaRaw, "", now) as? NoteMetaCodec.Merge.Merged)?.let { item.setMetaRaw(it.bytes) }
            item.delete()
        }

        /**
         * The metadata to write when [name] and [mtime] go onto a copy whose metadata is [raw]: the raw
         * merge, which keeps every other field byte for byte. Metadata this app cannot write into without
         * losing or changing what is there is left alone, and the text is held ([NotBuilt]): a map with a
         * repeated or aliased key, where the current value cannot be known, and anything else that is
         * not one map. Typed metadata is never written in its place, because it keeps only the fields
         * the typed decoder knows. Only where there is no metadata at all is there nothing to keep, and
         * the result is a fresh map.
         */
        fun metadataToWrite(raw: ByteArray?, name: String, mtime: Long): NoteMetaCodec.Merge.Merged =
            when (val merge = NoteMetaCodec.merge(raw, name, mtime)) {
                is NoteMetaCodec.Merge.Merged -> merge
                is NoteMetaCodec.Merge.Refused ->
                    throw NotBuilt(HeldReason.UNREADABLE_METADATA, "note metadata names ${merge.key} ambiguously (${merge.why})")
                is NoteMetaCodec.Merge.NotAMap ->
                    if (raw == null || raw.isEmpty()) NoteMetaCodec.fresh(name, mtime)
                    else throw NotBuilt(HeldReason.UNREADABLE_METADATA, "note metadata is not one map (${merge.reason})")
            }

        /** The name as the raw bytes hold it, and the time [typedMtime] gives. A typed read that fails is thrown on. */
        fun readBack(raw: ByteArray?, typedMtime: () -> Long?): Pair<String?, Long?> {
            val name = NoteMetaCodec.peek(raw)?.name
            return name to typedMtime()
        }

        /**
         * The name and time of a pending change, from its own raw metadata. Metadata that gives no readable
         * name (not one map, or the name missing, repeated, aliased, not a string or not UTF-8) is not
         * guessed at and not read through the typed decoder: the text is held. The note editor writes such
         * metadata only by keeping, as it is, metadata another client wrote that it cannot merge into
         * (NoteEditing.metadataToWrite).
         * A time that is missing or unusable becomes [now].
         */
        fun pendingNameAndMtime(raw: ByteArray?, now: () -> Long): Pair<String, Long> {
            val peek = NoteMetaCodec.peek(raw)
            val name = peek?.name
                ?: throw NotBuilt(HeldReason.NOT_BUILT, "the pending change's metadata gives no readable name")
            return name to (peek.mtime ?: now())
        }

        /**
         * [NotBuilt] unless [read], what was just written as it reads back (see [readBack]), gives exactly
         * [name] and [mtime]. A read that fails in the binding counts as not read back.
         */
        fun requireReadBack(name: String, mtime: Long, read: () -> Pair<String?, Long?>) {
            val (readName, readMtime) = try {
                read()
            } catch (e: EtebaseException) {
                throw NotBuilt(HeldReason.READ_BACK_FAILED, "note metadata could not be read back (${e.javaClass.simpleName})")
            }
            if (readName != name || readMtime != mtime) {
                throw NotBuilt(HeldReason.READ_BACK_FAILED, "note metadata did not read back as written")
            }
        }
    }
}
