package io.silentsuite.sync.externalcaldav

import android.content.ContentValues
import android.database.sqlite.SQLiteDatabase
import com.etebase.client.Item
import com.etebase.client.ItemManager
import com.etebase.client.ItemMetadata
import java.io.Closeable
import java.io.File

/**
 * One account generation, server and collection. All event content, projections and proposed
 * operations are SDK ciphertext. The scan cursor advances in the same transaction as its page.
 */
internal class ReplicaJournal(file: File, private val manager: ItemManager, private val localKey: Boolean = false) : Closeable {
    private val db = SQLiteDatabase.openOrCreateDatabase(file, null)
    init {
        db.execSQL("CREATE TABLE IF NOT EXISTS records (uid TEXT PRIMARY KEY, blob BLOB NOT NULL)")
        db.execSQL("CREATE TABLE IF NOT EXISTS markers (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
        db.execSQL("CREATE TABLE IF NOT EXISTS bases (uid TEXT PRIMARY KEY, source BLOB NOT NULL, projection BLOB NOT NULL)")
        db.execSQL("""CREATE TABLE IF NOT EXISTS drafts (uid TEXT PRIMARY KEY, rowId INTEGER UNIQUE,
            eventUid TEXT, proposal BLOB NOT NULL, deletions TEXT NOT NULL, reason TEXT NOT NULL, base BLOB)""")
        db.execSQL("""CREATE TABLE IF NOT EXISTS edits (uid TEXT PRIMARY KEY, rowId INTEGER NOT NULL,
            op BLOB NOT NULL, placeholder BLOB, proposal BLOB NOT NULL, status TEXT NOT NULL, deletions TEXT NOT NULL)""")
    }

    private fun blob(item: Item) = manager.cacheSaveWithContent(item)
    private fun seal(text: String) = blob(manager.create(ItemMetadata(), text))
    private fun unseal(bytes: ByteArray) = manager.cacheLoad(bytes).contentString

    fun marker(key: String) = db.rawQuery("SELECT value FROM markers WHERE key=?", arrayOf(key)).use {
        if (it.moveToFirst()) it.getString(0) else null
    }
    fun mark(key: String, value: String) = db.execSQL("INSERT OR REPLACE INTO markers VALUES(?,?)", arrayOf(key, value))

    fun page(items: List<Item>, cursor: String?) {
        db.beginTransaction()
        try {
            for (item in items) {
                if (item.isDeleted) db.delete("records", "uid=?", arrayOf(item.uid))
                else db.execSQL("INSERT OR REPLACE INTO records VALUES(?,?)", arrayOf(item.uid, blob(item)))
            }
            cursor?.let { mark("cursor", it) }
            db.setTransactionSuccessful()
        } finally { db.endTransaction() }
    }

    fun keys(table: String): List<String> {
        require(table in setOf("records", "edits", "drafts"))
        return db.rawQuery("SELECT uid FROM $table ORDER BY uid", null).use { rows ->
            buildList { while (rows.moveToNext()) add(rows.getString(0)) }
        }
    }

    fun record(uid: String): Item? = db.rawQuery("SELECT blob FROM records WHERE uid=?", arrayOf(uid)).use {
        if (it.moveToFirst()) manager.cacheLoad(it.getBlob(0)) else null
    }

    data class Base(val source: Item, val projection: String)
    fun base(uid: String): Base? = db.rawQuery("SELECT source FROM bases WHERE uid=?", arrayOf(uid)).use {
        if (!it.moveToFirst()) null else {
            val source = manager.cacheLoad(it.getBlob(0))
            // A full-size source and its rendered projection together can exceed a CursorWindow.
            val projection = db.rawQuery("SELECT projection FROM bases WHERE uid=?", arrayOf(uid)).use { row ->
                check(row.moveToFirst())
                unseal(row.getBlob(0))
            }
            Base(source, projection)
        }
    }

    fun saveBase(item: Item, projection: String) = db.execSQL("INSERT OR REPLACE INTO bases VALUES(?,?,?)",
        arrayOf(item.uid, blob(item), seal(projection)))

    // Keep the row binding until the matching native projection has been restored.
    data class Draft(val row: Long?, val target: String?, val proposal: String, val deletions: String, val reason: String)

    fun hold(row: Long, target: String?, proposal: String, deletions: String, reason: String): String {
        val uid = java.util.UUID.randomUUID().toString()
        db.execSQL("INSERT INTO drafts VALUES(?,?,?,?,?,?,(SELECT source FROM bases WHERE uid=?))",
            arrayOf(uid, row, target, seal(proposal), deletions, reason, target))
        return uid
    }

    fun draft(uid: String): Draft? = db.rawQuery(
        "SELECT rowId,eventUid,proposal,deletions,reason FROM drafts WHERE uid=?", arrayOf(uid)).use {
        if (it.moveToFirst()) Draft(if (it.isNull(0)) null else it.getLong(0), it.getString(1),
            if (localKey && it.getString(4) != LOCAL_DRAFT) "" else unseal(it.getBlob(2)),
            it.getString(3), it.getString(4)) else null
    }

    fun detachDraft(uid: String) = db.execSQL("UPDATE drafts SET rowId=NULL WHERE uid=?", arrayOf(uid))
    fun attachedDrafts() = db.rawQuery("SELECT uid FROM drafts WHERE rowId IS NOT NULL", null).use {
        buildList { while (it.moveToNext()) add(it.getString(0)) }
    }
    fun attachedDraftAt(row: Long): String? = db.rawQuery("SELECT uid FROM drafts WHERE rowId=?", arrayOf(row.toString())).use {
        if (it.moveToFirst()) it.getString(0) else null
    }

    fun holdRemoved(row: Long, target: String?, proposal: String, deletions: String) {
        val existing = attachedDraftAt(row)
        val previous = existing?.let(::draft)
        if (previous != null && previous.deletions == deletions && ReplicaChanges.sameDeviceSnapshot(previous.proposal, proposal)) return
        db.beginTransaction()
        try {
            existing?.let(::detachDraft)
            hold(row, target, proposal, deletions, if (localKey) LOCAL_DRAFT else "removed")
            db.setTransactionSuccessful()
        } finally { db.endTransaction() }
    }

    fun retire() {
        if (marker("state") == "removed" && keys("edits").isEmpty() && attachedDrafts().isEmpty()) return
        db.beginTransaction()
        try {
            // Copy encrypted device proposals directly, including ones no longer bound to native rows.
            db.execSQL("""INSERT INTO drafts(uid,proposal,deletions,reason)
                SELECT uid,proposal,deletions,'removed' FROM edits""")
            db.execSQL("UPDATE drafts SET rowId=NULL,base=NULL,reason=CASE WHEN reason=? THEN reason ELSE 'removed' END", arrayOf(LOCAL_DRAFT))
            for (table in listOf("edits", "records", "bases", "markers")) db.delete(table, null, null)
            mark("state", "removed")
            db.setTransactionSuccessful()
        } finally { db.endTransaction() }
    }

    // Only drafts sealed with the temporary local key move to the returned collection key.
    // The transaction can be retried if the membership index still says removal is pending.
    fun restoreCollectionKey(restored: ItemManager) {
        db.beginTransaction()
        try {
            val ids = db.rawQuery("SELECT uid FROM drafts WHERE reason=?", arrayOf(LOCAL_DRAFT)).use {
                buildList { while (it.moveToNext()) add(it.getString(0)) }
            }
            for (uid in ids) {
                val text = requireNotNull(draft(uid)).proposal
                val encrypted = restored.cacheSaveWithContent(restored.create(ItemMetadata(), text))
                db.execSQL("UPDATE drafts SET proposal=?,reason='removed' WHERE uid=?", arrayOf(encrypted, uid))
            }
            db.setTransactionSuccessful()
        } finally { db.endTransaction() }
    }

    private companion object { const val LOCAL_DRAFT = "removed-local-key" }

    fun discardDraft(uid: String) = db.delete("drafts", "uid=? AND rowId IS NULL", arrayOf(uid)) == 1

    fun holdAfterReceipt(op: String, row: Long, target: String, proposal: String, deletions: String): String {
        db.beginTransaction()
        try {
            val draft = hold(row, target, proposal, deletions, "conflict")
            finish(op)
            db.setTransactionSuccessful()
            return draft
        } finally { db.endTransaction() }
    }

    data class Edit(val row: Long, val op: Item, val placeholder: Item?, val proposal: String, val status: String, val deletions: String)
    fun edit(uid: String) = db.rawQuery("SELECT rowId,op,placeholder,proposal,status,deletions FROM edits WHERE uid=?", arrayOf(uid)).use {
        if (it.moveToFirst()) Edit(it.getLong(0), manager.cacheLoad(it.getBlob(1)),
            if (it.isNull(2)) null else manager.cacheLoad(it.getBlob(2)), unseal(it.getBlob(3)), it.getString(4), it.getString(5)) else null
    }

    fun editAt(row: Long): String? = db.rawQuery("SELECT uid FROM edits WHERE rowId=?", arrayOf(row.toString())).use {
        if (it.moveToFirst()) it.getString(0) else null
    }

    fun stage(row: Long, op: Item, placeholder: Item?, proposal: String, deletions: String) {
        db.insertOrThrow("edits", null, ContentValues().apply {
            put("uid", op.uid); put("rowId", row); put("op", blob(op))
            placeholder?.let { put("placeholder", blob(it)) }
            put("deletions", deletions); put("proposal", seal(proposal)); put("status", "device-pending")
        })
    }

    fun replaceEdit(uid: String, edit: Edit, replacement: Item) {
        db.beginTransaction()
        try {
            // Retain the rejected proposal and its base even when it never reached the replica.
            status(uid, "superseded")
            db.execSQL("UPDATE edits SET rowId=-1 WHERE uid=?", arrayOf(uid))
            stage(edit.row, replacement, null, edit.proposal, edit.deletions)
            db.setTransactionSuccessful()
        } finally { db.endTransaction() }
    }

    fun status(uid: String, state: String) =
        db.execSQL("UPDATE edits SET status=? WHERE uid=?", arrayOf(state, uid))

    fun statusIf(uid: String, expected: String, next: String): Boolean =
        db.update("edits", ContentValues().apply { put("status", next) }, "uid=? AND status=?", arrayOf(uid, expected)) == 1

    fun finish(uid: String) = db.delete("edits", "uid=?", arrayOf(uid))
    override fun close() = db.close()
}
