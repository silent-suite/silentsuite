package io.silentsuite.sync.externalcaldav

import android.Manifest
import android.accounts.Account
import android.content.ContentProviderClient
import android.content.ContentValues
import android.content.Context
import android.content.pm.PackageManager
import android.database.sqlite.SQLiteDatabase
import android.provider.CalendarContract
import android.provider.CalendarContract.Calendars
import android.provider.CalendarContract.Events
import at.bitfire.ical4android.AndroidCalendar
import com.etebase.client.Collection
import com.etebase.client.CollectionManager
import com.etebase.client.ItemMetadata
import com.etebase.client.exceptions.EtebaseException
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.resource.LocalEvent
import java.io.Closeable
import java.io.File

/** Account, server and account-generation scoped. The SDK wraps collection keys for this account.
 * A removed membership keeps its local key solely to archive and dispose of device proposals. */
internal class ReplicaMembership(private val directory: File) : Closeable {
    private val db = SQLiteDatabase.openOrCreateDatabase(File(directory, "membership.sqlite"), null)
    init {
        // 0 is enrolled, 1 is removed, 2 is positively relisted with retirement still owed.
        db.execSQL("""CREATE TABLE IF NOT EXISTS links(uid TEXT PRIMARY KEY, envelope BLOB NOT NULL,
            removed INTEGER NOT NULL, revision INTEGER NOT NULL, nextEnvelope BLOB)""")
    }

    fun listed(manager: CollectionManager, col: Collection) {
        val type = try { col.collectionType } catch (_: EtebaseException) { return }
        if (type != ExternalCalDavWire.COLLECTION_TYPE || col.isDeleted) return
        // A subsequent positive listing can resume only after the old native rows/outbox retire.
        if (removed(col.uid)) {
            db.execSQL("UPDATE links SET removed=2,nextEnvelope=? WHERE uid=?", arrayOf(manager.cacheSave(col), col.uid))
        } else if (revision(col.uid) == null) db.execSQL("INSERT INTO links VALUES(?,?,0,0,NULL)", arrayOf(col.uid, manager.cacheSave(col)))
    }

    fun confirmRemoval(cache: EtebaseLocalCache, manager: CollectionManager, uid: String) {
        // Upgrade path for a projection created before this index existed. The cache is
        // still intact at this point, and the proof is committed before unset/cursor advance.
        if (revision(uid) != null) {
            db.execSQL("UPDATE links SET removed=1, nextEnvelope=NULL, revision=revision+1 WHERE uid=?", arrayOf(uid))
            return
        }
        val old = cache.collections(manager, withDeleted = true, type = ExternalCalDavWire.COLLECTION_TYPE)
            .firstOrNull { it.uid == uid }
        // A pre-index journal can outlive an already evicted collection. Its encrypted
        // proposals remain disposable. Seal outstanding native edits with a local-only
        // SDK collection key until a positive listing returns the original key.
        val key = old ?: if (uid.matches(Regex("[A-Za-z0-9_-]+")) && File(directory, "$uid.db").isFile)
            manager.create(ExternalCalDavWire.COLLECTION_TYPE, ItemMetadata(), "") else return
        db.execSQL("INSERT INTO links VALUES(?,?,1,1,NULL)", arrayOf(uid, manager.cacheSave(key)))
    }

    fun revision(uid: String): Long? = db.rawQuery("SELECT revision FROM links WHERE uid=?", arrayOf(uid)).use {
        if (it.moveToFirst()) it.getLong(0) else null
    }

    fun removed(uid: String) = db.rawQuery("SELECT 1 FROM links WHERE uid=? AND removed!=0", arrayOf(uid)).use { it.moveToFirst() }
    fun removals() = db.rawQuery("SELECT uid FROM links WHERE removed!=0 ORDER BY uid", null).use {
        buildList { while (it.moveToNext()) add(it.getString(0)) }
    }

    fun recoveryCollection(manager: CollectionManager, uid: String): Collection? =
        db.rawQuery("SELECT envelope FROM links WHERE uid=? AND removed!=0", arrayOf(uid)).use {
            if (it.moveToFirst()) manager.cacheLoad(it.getBlob(0)) else null
        }

    fun retireIfPermitted(context: Context, account: Account, manager: () -> CollectionManager) {
        if (removals().isEmpty() ||
            context.checkSelfPermission(Manifest.permission.READ_CALENDAR) != PackageManager.PERMISSION_GRANTED ||
            context.checkSelfPermission(Manifest.permission.WRITE_CALENDAR) != PackageManager.PERMISSION_GRANTED) return
        requireNotNull(context.contentResolver.acquireContentProviderClient(CalendarContract.AUTHORITY)).use {
            retire(account, it, manager())
        }
    }

    /** All calls run inside the account's generation/write fence. No network operations. */
    fun retire(account: Account, client: ContentProviderClient, manager: CollectionManager) {
        val removed = removals()
        if (removed.isEmpty()) return
        val calendars = AndroidCalendar.find(account, client, LocalCalendar.Factory,
            "${Calendars.ACCOUNT_NAME}=? AND ${Calendars.ACCOUNT_TYPE}=?", arrayOf(account.name, account.type))
        var failure: Exception? = null
        for (uid in removed) {
            val collection = requireNotNull(recoveryCollection(manager, uid))
            ReplicaJournal(File(directory, "$uid.db"), manager.getItemManager(collection), collection.uid != uid).use { journal ->
                var captureFailure: Exception? = null
                for (calendar in calendars) {
                    val source = calendar.linked && calendar.name == uid
                    val rows = if (source) {
                        setRemovedVisibility(calendar, true)
                        calendar.linkedMasters()
                    } else calendar.queryEvents("${Events.ORIGINAL_ID} IS NULL AND ${LocalEvent.COLUMN_LINKED_ORIGIN}=?",
                        arrayOf("linked-v1:$uid"))
                    for (row in rows) try {
                        retireRow(calendar, row, uid, journal)
                    } catch (e: Exception) {
                        // Retain a row whose snapshot could not be saved and finish retiring its siblings.
                        if (captureFailure == null) captureFailure = e
                    }
                }
                if (captureFailure != null) {
                    if (failure == null) failure = captureFailure
                    return@use
                }
                journal.retire()
                db.rawQuery("SELECT nextEnvelope FROM links WHERE uid=? AND removed=2", arrayOf(uid)).use { next ->
                    if (next.moveToFirst()) {
                        if (collection.uid != uid) journal.restoreCollectionKey(manager.getItemManager(manager.cacheLoad(next.getBlob(0))))
                        for (calendar in calendars.filter { it.linked && it.name == uid }) setRemovedVisibility(calendar, false)
                    }
                }
                // Only an authenticated positive listing permits this transition.
                db.execSQL("UPDATE links SET removed=0,envelope=nextEnvelope,nextEnvelope=NULL WHERE uid=? AND removed=2", arrayOf(uid))
            }
        }
        failure?.let { throw it }
    }

    // CAL_SYNC4 remembers the user's calendar visibility only while removal is in force.
    private fun setRemovedVisibility(calendar: LocalCalendar, removed: Boolean) {
        val uri = calendar.calendarSyncURI()
        requireNotNull(calendar.provider.query(uri, arrayOf(Calendars.VISIBLE, Calendars.CAL_SYNC4), null, null, null)).use {
            if (!it.moveToFirst()) return
            val previous = it.getString(1)
            val values = ContentValues().apply {
                if (removed) {
                    if (previous == null) put(Calendars.CAL_SYNC4, it.getInt(0).toString())
                    put(Calendars.VISIBLE, 0)
                    put(Calendars.CALENDAR_ACCESS_LEVEL, Calendars.CAL_ACCESS_READ)
                } else {
                    if (previous == null) return
                    put(Calendars.VISIBLE, previous.toInt())
                    putNull(Calendars.CAL_SYNC4)
                }
            }
            calendar.update(values)
        }
    }

    private fun retireRow(calendar: LocalCalendar, row: LocalEvent, source: String, journal: ReplicaJournal) {
        val id = requireNotNull(row.id)
        // Moved rows can carry new, local-only content even if the destination app cleared DIRTY.
        val archive = row.linkedOrigin != "linked-v1:$source" || calendar.name != source ||
            calendar.hasPendingChange(id) || journal.editAt(id) != null || journal.attachedDraftAt(id) != null
        var deletedIds = emptyList<Long>()
        if (archive) {
            fun saveSnapshot(): List<Long> {
                val current = calendar.findById(id)
                current.event?.let { if (it.uid.isNullOrBlank()) it.uid = "device-$id" }
                val deleted = calendar.queryEvents("(${Events._ID}=? OR ${Events.ORIGINAL_ID}=?) AND ${Events.DELETED}!=0",
                    arrayOf(id.toString(), id.toString())).mapNotNull { it.id }.sorted()
                val deletions = if (id in deleted) "master" else deleted.joinToString(",")
                journal.holdRemoved(id, current.fileName, current.content, deletions)
                return deleted
            }
            saveSnapshot()
            calendar.claimLinkedChanges(id, source)
            // A write just before the claim is captured here. A later one leaves DIRTY set
            // and aborts the atomic provider delete. The attached draft survives either crash.
            deletedIds = saveSnapshot()
        }
        calendar.replaceLinkedIfClean(row, null, allowDeleted = archive, retiredSource = source, retiredDeleted = deletedIds)
        journal.attachedDraftAt(id)?.let(journal::detachDraft)
    }

    override fun close() = db.close()
}
