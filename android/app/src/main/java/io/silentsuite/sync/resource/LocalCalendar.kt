/*
 * Copyright © 2013 – 2015 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.resource

import android.accounts.Account
import android.content.ContentProviderClient
import android.content.ContentUris
import android.content.ContentValues
import android.net.Uri
import android.os.RemoteException
import android.provider.CalendarContract
import android.provider.CalendarContract.*
import at.bitfire.ical4android.*
import com.etebase.client.CollectionAccessLevel
import io.silentsuite.sync.CachedCollection
import io.silentsuite.sync.Constants
import io.silentsuite.sync.birthdays.BirthdayCalendar
import io.silentsuite.sync.birthdays.BirthdayCollections
import io.silentsuite.sync.log.Logger

import io.silentsuite.sync.resource.LocalEvent.Companion.COLUMN_UID
import org.apache.commons.lang3.StringUtils
import java.util.*
import java.util.logging.Level

class LocalCalendar private constructor(
        account: Account,
        provider: ContentProviderClient,
        id: Long
): AndroidCalendar<LocalEvent>(account, provider, LocalEvent.Factory, id), LocalCollection<LocalEvent> {

    var linked = false
        private set

    override fun populate(info: ContentValues) {
        super.populate(info)
        val marker = if (info.containsKey(Calendars.CAL_SYNC3)) info.getAsString(Calendars.CAL_SYNC3)
            else provider.query(calendarSyncURI(), arrayOf(Calendars.CAL_SYNC3), null, null, null)?.use {
                if (!it.moveToFirst()) throw CalendarStorageException("Calendar is no longer available")
                it.getString(0)
            }
        linked = marker == io.silentsuite.sync.externalcaldav.ExternalCalDavWire.COLLECTION_TYPE
    }

    companion object {
        val defaultColor = -0x743cb6     // light green 500 - should be "8BC349"?

        fun parseColor(color_: String?): Int {
            if (color_.isNullOrBlank()) {
                return defaultColor
            }
            val color = color_.replaceFirst("^#".toRegex(), "")
            if (color.length == 8) {
                return (color.substring(0, 6).toLong(16) or (color.substring(6, 8).toLong(16) shl 24)).toInt()
            } else if (color.length == 6) {
                return (color.toLong(16) or (0xFF000000)).toInt()
            } else {
                return defaultColor
            }
        }

        /**
         * [parseColor] for screens. Other clients write collection colors, and a value that is not
         * hex, such as "orange", reads as no color here instead of throwing and failing the screen.
         */
        fun parseColorOrNull(color: String?): Int? {
            if (color.isNullOrBlank()) return null
            return try {
                parseColor(color)
            } catch (_: NumberFormatException) {
                null
            }
        }

        val COLUMN_CTAG = Calendars.CAL_SYNC1

        /** The [TIME_ZONE_REREAD] marker once this calendar's events were re-read with it. */
        val COLUMN_TIME_ZONE_REREAD = Calendars.CAL_SYNC2

        /**
         * Changes when stored events have to be read from the server again because the way time
         * zones are resolved changed. Version 1: the patched ical4j resolves tz database IDs with
         * the device's rules (time-zone patch in ical4android, ICAL4J-PATCH.md).
         */
        const val TIME_ZONE_REREAD = "system-zone-rules-1"

        /**
         * The VISIBLE value a retired Birthdays calendar had before it was hidden here
         * ([updateRetiredVisibility]); null while it is not hidden by this app.
         */
        val COLUMN_HIDDEN_VISIBLE = Calendars.CAL_SYNC5

        fun create(account: Account, provider: ContentProviderClient, cachedCollection: CachedCollection): Uri {
            val values = valuesFromCachedCollection(cachedCollection, true)

            // ACCOUNT_NAME and ACCOUNT_TYPE are required (see docs)! If it's missing, other apps will crash.
            values.put(Calendars.ACCOUNT_NAME, account.name)
            values.put(Calendars.ACCOUNT_TYPE, account.type)
            values.put(Calendars.OWNER_ACCOUNT, account.name)

            // flag as visible & synchronizable at creation, might be changed by user at any time
            values.put(Calendars.VISIBLE, 1)
            values.put(Calendars.SYNC_EVENTS, 1)

            return AndroidCalendar.create(account, provider, values)
        }

        fun findByName(account: Account, provider: ContentProviderClient, factory: Factory, name: String): LocalCalendar?
            = AndroidCalendar.find(account, provider, factory, Calendars.NAME + "==?", arrayOf(name)).firstOrNull()

        internal fun valuesFromCachedCollection(cachedCollection: CachedCollection, withColor: Boolean): ContentValues {
            val values = ContentValues()
            val col = cachedCollection.col
            val meta = cachedCollection.meta
            values.put(Calendars.NAME, col.uid)
            values.put(Calendars.CALENDAR_DISPLAY_NAME, meta.name)

            if (withColor)
                values.put(Calendars.CALENDAR_COLOR, parseColorOrNull(meta.color) ?: defaultColor)

            if (cachedCollection.collectionType == io.silentsuite.sync.externalcaldav.ExternalCalDavWire.COLLECTION_TYPE) {
                values.put(Calendars.CAL_SYNC3, cachedCollection.collectionType)
                values.put(Calendars.IS_PRIMARY, 0)
                values.put(Calendars.CALENDAR_ACCESS_LEVEL, Calendars.CAL_ACCESS_READ)
                values.put(Calendars.CAN_MODIFY_TIME_ZONE, 0)
                values.put(Calendars.CAN_ORGANIZER_RESPOND, 0)
            } else putAccessLevel(values, col.accessLevel, cachedMarker(cachedCollection) != null)

            values.put(Calendars.ALLOWED_REMINDERS, Reminders.METHOD_ALERT)
            values.put(Calendars.ALLOWED_AVAILABILITY, StringUtils.join(intArrayOf(Reminders.AVAILABILITY_TENTATIVE, Reminders.AVAILABILITY_FREE, Reminders.AVAILABILITY_BUSY), ","))
            values.put(Calendars.ALLOWED_ATTENDEE_TYPES, StringUtils.join(intArrayOf(CalendarContract.Attendees.TYPE_OPTIONAL, CalendarContract.Attendees.TYPE_REQUIRED, CalendarContract.Attendees.TYPE_RESOURCE), ", "))
            return values
        }

        /**
         * Read-only for a read-only collection and for a Birthdays calendar, whose events are
         * generated from contacts: calendar apps then offer no edits. The calendar sync restores any
         * change made anyway to the active one instead of uploading it, and never syncs a retired one.
         */
        private fun putAccessLevel(values: ContentValues, collectionAccess: CollectionAccessLevel, birthdays: Boolean) {
            if (collectionAccess == CollectionAccessLevel.ReadOnly || birthdays)
                values.put(Calendars.CALENDAR_ACCESS_LEVEL, Calendars.CAL_ACCESS_READ)
            else {
                values.put(Calendars.CALENDAR_ACCESS_LEVEL, Calendars.CAL_ACCESS_OWNER)
                values.put(Calendars.CAN_MODIFY_TIME_ZONE, 1)
                values.put(Calendars.CAN_ORGANIZER_RESPOND, 1)
            }
        }

        /**
         * The Birthdays marker of the cached collection's own content. Content the cache does not
         * hold reads as no marker here; the calendar sync reads the marker afresh before it pushes
         * anything and corrects the access level ([updateAccessLevel]).
         */
        internal fun cachedMarker(cachedCollection: CachedCollection): BirthdayCalendar.MarkerState? =
            BirthdayCollections.marker(cachedCollection.col)
    }

    override val url: String?
        get() = name

    fun update(cachedCollection: CachedCollection, updateColor: Boolean) {
        update(valuesFromCachedCollection(cachedCollection, updateColor))
        if (cachedCollection.collectionType == Constants.ETEBASE_TYPE_CALENDAR)
            updateRetiredVisibility(cachedMarker(cachedCollection) == BirthdayCalendar.MarkerState.RETIRED)
    }

    /**
     * Brings the provider's access level in line with the collection's access and whether it is
     * a Birthdays calendar (active or retired), as read by the calendar sync. Writes only on a change.
     */
    @Throws(CalendarStorageException::class)
    fun updateAccessLevel(collectionAccess: CollectionAccessLevel, birthdays: Boolean) {
        val values = ContentValues()
        putAccessLevel(values, collectionAccess, birthdays)
        val current = try {
            provider.query(syncAdapterURI(ContentUris.withAppendedId(Calendars.CONTENT_URI, id)),
                    arrayOf(Calendars.CALENDAR_ACCESS_LEVEL), null, null, null)?.use { cursor ->
                if (cursor.moveToFirst() && !cursor.isNull(0)) cursor.getInt(0) else null
            }
        } catch (e: RemoteException) {
            throw CalendarStorageException("Couldn't read the calendar's access level", e)
        }
        if (current != values.getAsInteger(Calendars.CALENDAR_ACCESS_LEVEL))
            update(values)
    }

    /**
     * A retired Birthdays calendar is hidden in calendar apps: VISIBLE becomes 0 and the value it
     * had is kept in [COLUMN_HIDDEN_VISIBLE]. Once the calendar no longer reads as retired, that
     * value comes back, but only while the row still has the 0 written here, so a choice made in a
     * calendar app since is kept. Nothing else of the calendar or its events changes. Writes only on
     * a change.
     */
    @Throws(CalendarStorageException::class)
    fun updateRetiredVisibility(retired: Boolean) {
        val (visible, recorded) = try {
            provider.query(calendarSyncURI(), arrayOf(Calendars.VISIBLE, COLUMN_HIDDEN_VISIBLE), null, null, null)?.use { cursor ->
                if (!cursor.moveToFirst()) return
                (if (cursor.isNull(0)) null else cursor.getInt(0)) to cursor.getString(1)
            } ?: return
        } catch (e: RemoteException) {
            throw CalendarStorageException("Couldn't read the calendar's visibility", e)
        }
        val values = ContentValues()
        if (retired) {
            if (recorded == null)
                values.put(COLUMN_HIDDEN_VISIBLE, (visible ?: 1).toString())
            if (visible != 0)
                values.put(Calendars.VISIBLE, 0)
        } else if (recorded != null) {
            if (visible == 0)
                values.put(Calendars.VISIBLE, recorded.toIntOrNull() ?: 1)
            values.putNull(COLUMN_HIDDEN_VISIBLE)
        }
        if (values.size() > 0)
            update(values)
    }


    /** Whether this calendar's events were already re-read with the current [TIME_ZONE_REREAD]. */
    fun timeZoneRereadDone(): Boolean =
        provider.query(calendarSyncURI(), arrayOf(COLUMN_TIME_ZONE_REREAD), null, null, null)?.use { cursor ->
            cursor.moveToNext() && cursor.getString(0) == TIME_ZONE_REREAD
        } ?: false

    fun markTimeZoneRereadDone() {
        update(ContentValues(1).apply { put(COLUMN_TIME_ZONE_REREAD, TIME_ZONE_REREAD) })
    }

    /** Replacing a complete series is one provider transaction. A concurrent edit aborts it. */
    internal fun replaceLinkedIfClean(row: LocalEvent?, replacement: LocalEvent?, allowDeleted: Boolean = false,
        retiredSource: String? = null, retiredDeleted: List<Long> = emptyList()) {
        require(linked || (retiredSource != null && row != null && replacement == null))
        val batch = BatchOperation(provider, atomic = true)
        val events = eventsSyncURI()
        if (row != null) {
            val rowId = requireNotNull(row.id).toString()
            val args = arrayOf(id.toString(), rowId, rowId)
            val series = "${Events.CALENDAR_ID}=? AND (${Events._ID}=? OR ${Events.ORIGINAL_ID}=?)"
            val changed = if (allowDeleted) "${Events.DIRTY}!=0" else "(${Events.DIRTY}!=0 OR ${Events.DELETED}!=0)"
            batch.enqueue(BatchOperation.CpoBuilder.newAssert(events, 0).withSelection("$series AND $changed", args))
            batch.enqueue(BatchOperation.CpoBuilder.newAssert(events, 1).withSelection(
                "${Events.CALENDAR_ID}=? AND ${Events._ID}=?", arrayOf(id.toString(), rowId)))
            if (retiredSource != null) {
                assertRetiringMaster(batch, rowId, retiredSource)
                batch.enqueue(BatchOperation.CpoBuilder.newAssert(events, retiredDeleted.size)
                    .withSelection("$series AND ${Events.DELETED}!=0", args))
                if (retiredDeleted.isNotEmpty())
                    batch.enqueue(BatchOperation.CpoBuilder.newAssert(events, retiredDeleted.size).withSelection(
                        "$series AND ${Events.DELETED}!=0 AND ${Events._ID} IN (${retiredDeleted.joinToString(",")})", args))
            }
            batch.enqueue(BatchOperation.CpoBuilder.newDelete(events).withSelection(series, args))
        }
        replacement?.let {
            batch.enqueue(BatchOperation.CpoBuilder.newAssert(events, 0).withSelection(
                "${Events.CALENDAR_ID}=? AND ${Events._SYNC_ID}=?", arrayOf(id.toString(), requireNotNull(it.fileName))))
            it.addOrUpdateRows(batch)
        }
        batch.commit()
    }

    internal fun claimLinkedChanges(master: Long, retiredSource: String? = null) {
        require(linked || retiredSource != null)
        val series = "${Events.CALENDAR_ID}=? AND (${Events._ID}=? OR ${Events.ORIGINAL_ID}=?) AND ${Events.DIRTY}!=0"
        val args = arrayOf(id.toString(), master.toString(), master.toString())
        if (retiredSource == null) {
            provider.update(eventsSyncURI(), ContentValues().apply { put(Events.DIRTY, 0) }, series, args)
        } else {
            val batch = BatchOperation(provider, atomic = true)
            assertRetiringMaster(batch, master.toString(), retiredSource)
            batch.enqueue(BatchOperation.CpoBuilder.newUpdate(eventsSyncURI()).withValue(Events.DIRTY, 0).withSelection(series, args))
            batch.commit()
        }
    }

    private fun assertRetiringMaster(batch: BatchOperation, row: String, source: String) {
        val origin = if (linked && name == source) "($nativeOrigin OR ${LocalEvent.COLUMN_LINKED_ORIGIN}=?)"
            else "${LocalEvent.COLUMN_LINKED_ORIGIN}=?"
        batch.enqueue(BatchOperation.CpoBuilder.newAssert(eventsSyncURI(), 1).withSelection(
            "${Events._ID}=? AND ${Events.CALENDAR_ID}=? AND $origin", arrayOf(row, id.toString(), "linked-v1:$source")))
    }

    // Some calendar apps move an existing row across calendars in place. Its replica marker
    // survives that move. An ordinary calendar must never serialize it into an unrelated item.
    private val nativeOrigin get() = "(${LocalEvent.COLUMN_LINKED_ORIGIN} IS NULL OR ${LocalEvent.COLUMN_LINKED_ORIGIN} NOT LIKE 'linked-v1:%')"

    // A row moved in place still carries its source collection's marker. Its new
    // calendar does not own it, even when the destination is another linked calendar.
    internal fun linkedMasters() = queryEvents(
        "${Events.ORIGINAL_ID} IS NULL AND ($nativeOrigin OR ${LocalEvent.COLUMN_LINKED_ORIGIN}=?)",
        arrayOf("linked-v1:$name"))

    internal fun hasMovedLinkedRows(): Boolean = provider.query(eventsSyncURI(), arrayOf(Events._ID),
        "${LocalEvent.COLUMN_LINKED_ORIGIN}=? AND ${Events.CALENDAR_ID}!=? AND ${Events.DELETED}=0 AND ${Events.ORIGINAL_ID} IS NULL",
        arrayOf("linked-v1:$name", id.toString()), null)?.use { it.moveToFirst() } == true

    override fun findDeleted() =
            queryEvents("$nativeOrigin AND ${Events.DELETED}!=0 AND ${Events.ORIGINAL_ID} IS NULL", null)

    override fun findDirty(limit: Int?): List<LocalEvent> {
        val sortOrder = if (limit != null) "${Events._ID} ASC LIMIT $limit" else null
        return queryEvents(
            "$nativeOrigin AND ${pendingUpload(Events.DIRTY, LocalEvent.COLUMN_UPLOAD)} AND ${Events.DELETED}=0 AND ${Events.ORIGINAL_ID} IS NULL",
            arrayOf(UPLOAD_MARKER_PATTERN), sortOrder,
        )
    }

    fun hasPendingUpload(id: Long): Boolean =
        provider.query(syncAdapterURI(Events.CONTENT_URI), arrayOf(Events._ID),
            "${Events.CALENDAR_ID}=? AND (${Events._ID}=? OR ${Events.ORIGINAL_ID}=?) AND " +
                "(${Events.DELETED}!=0 OR ${pendingUpload(Events.DIRTY, LocalEvent.COLUMN_UPLOAD)})",
            arrayOf(this.id.toString(), id.toString(), id.toString(), UPLOAD_MARKER_PATTERN), null)?.use { it.moveToFirst() }
            ?: throw CalendarStorageException("Couldn't read pending calendar changes")

    override fun findWithoutFileName(): List<LocalEvent>
            = queryEvents("$nativeOrigin AND " + Events._SYNC_ID + " IS NULL AND " + Events.ORIGINAL_ID + " IS NULL", null)

    override fun findAll(): List<LocalEvent>
            = queryEvents(null, null)

    override fun findByUid(uid: String): LocalEvent?
        = queryEvents(COLUMN_UID + " =? ", arrayOf(uid)).firstOrNull()

    override fun findByFilename(filename: String): LocalEvent? {
        val own = if (linked) "($nativeOrigin OR ${LocalEvent.COLUMN_LINKED_ORIGIN}=?)" else nativeOrigin
        val args = if (linked) arrayOf(filename, "linked-v1:$name") else arrayOf(filename)
        return queryEvents("${Events._SYNC_ID}=? AND $own", args).firstOrNull()
    }

    /**
     * Removes this calendar's events whose UID is not the generated birthday form, with their exception
     * rows, for the active Birthdays calendar, which presents contact birthdays only. Its local changes
     * are never uploaded and the server keeps every item, so nothing is lost. Returns how many were removed.
     */
    @Throws(CalendarStorageException::class)
    fun removeNonGeneratedEvents(): Int {
        val ids = try {
            provider.query(syncAdapterURI(Events.CONTENT_URI), arrayOf(Events._ID, COLUMN_UID),
                    "${Events.CALENDAR_ID}=? AND ${Events.ORIGINAL_ID} IS NULL", arrayOf(id.toString()), null)?.use { cursor ->
                val found = mutableListOf<Long>()
                while (cursor.moveToNext())
                    if (!BirthdayCalendar.isGeneratedUid(cursor.getString(1)))
                        found += cursor.getLong(0)
                found
            } ?: throw CalendarStorageException("Couldn't read the calendar's events")
        } catch (e: RemoteException) {
            throw CalendarStorageException("Couldn't read the calendar's events", e)
        }
        for (eventId in ids) {
            val batch = BatchOperation(provider)
            batch.enqueue(BatchOperation.CpoBuilder.newDelete(syncAdapterURI(Events.CONTENT_URI))
                    .withSelection("${Events.CALENDAR_ID}=? AND ${Events.ORIGINAL_ID}=?", arrayOf(id.toString(), eventId.toString())))
            batch.enqueue(BatchOperation.CpoBuilder.newDelete(syncAdapterURI(ContentUris.withAppendedId(Events.CONTENT_URI, eventId))))
            batch.commit()
        }
        return ids.size
    }

    /** Only this calendar's exception rows: another calendar's, such as a retired one's, stay as they are. */
    fun processDirtyExceptions() {
        // process deleted exceptions
        Logger.log.info("Processing deleted exceptions")
        try {
            provider.query(
                    syncAdapterURI(Events.CONTENT_URI),
                    arrayOf(Events._ID, Events.ORIGINAL_ID, LocalEvent.COLUMN_SEQUENCE),
                    "$nativeOrigin AND ${Events.CALENDAR_ID}=? AND ${Events.DELETED}!=0 AND ${Events.ORIGINAL_ID} IS NOT NULL",
                    arrayOf(id.toString()), null)?.use { cursor ->
                while (cursor.moveToNext()) {
                    Logger.log.fine("Found deleted exception, removing; then re-schuling original event")
                    val id = cursor.getLong(0)
                    // can't be null (by definition)
                    val originalID = cursor.getLong(1)     // can't be null (by query)

                    // get original event's SEQUENCE
                    val originalSequence = provider.query(
                            syncAdapterURI(ContentUris.withAppendedId(Events.CONTENT_URI, originalID)),
                            arrayOf(LocalEvent.COLUMN_SEQUENCE), null, null, null)?.use { cursor2 ->
                        if (cursor2.moveToFirst() && !cursor2.isNull(0)) cursor2.getInt(0) else 0
                    } ?: 0
                    val batch = BatchOperation(provider)
                    // re-schedule original event and set it to DIRTY
                    batch.enqueue(
                            BatchOperation.CpoBuilder.newUpdate(syncAdapterURI(ContentUris.withAppendedId(Events.CONTENT_URI, originalID)))
                                    .withValue(LocalEvent.COLUMN_SEQUENCE, originalSequence + 1)
                                    .withValue(Events.DIRTY, 1)
                    )
                    // remove exception
                    batch.enqueue(
                            BatchOperation.CpoBuilder.newDelete(syncAdapterURI(ContentUris.withAppendedId(Events.CONTENT_URI, id)))
                    )
                    batch.commit()
                }
            }
        } catch (e: RemoteException) {
            throw CalendarStorageException("Couldn't process locally modified exception", e)
        }

        // process dirty exceptions
        Logger.log.info("Processing dirty exceptions")
        try {
            provider.query(
                    syncAdapterURI(Events.CONTENT_URI),
                    arrayOf(Events._ID, Events.ORIGINAL_ID, LocalEvent.COLUMN_SEQUENCE),
                    "$nativeOrigin AND ${Events.CALENDAR_ID}=? AND ${Events.DIRTY}!=0 AND ${Events.ORIGINAL_ID} IS NOT NULL",
                    arrayOf(id.toString()), null)?.use { cursor ->
                while (cursor.moveToNext()) {
                    Logger.log.fine("Found dirty exception, increasing SEQUENCE to re-schedule")
                    val id = cursor.getLong(0)
                    // can't be null (by definition)
                    val originalID = cursor.getLong(1)     // can't be null (by query)
                    val sequence = if (cursor.isNull(2)) 0 else cursor.getInt(2)

                    val batch = BatchOperation(provider)
                    // original event to DIRTY
                    batch.enqueue(BatchOperation.CpoBuilder.newUpdate(syncAdapterURI(ContentUris.withAppendedId(Events.CONTENT_URI, originalID)))
                                    .withValue(Events.DIRTY, 1)
                    )
                    // increase SEQUENCE and set DIRTY to 0
                    batch.enqueue(BatchOperation.CpoBuilder.newUpdate(syncAdapterURI(ContentUris.withAppendedId(Events.CONTENT_URI, id)))
                                    .withValue(LocalEvent.COLUMN_SEQUENCE, sequence + 1)
                                    .withValue(Events.DIRTY, 0)
                    )
                    batch.commit()
                }
            }
        } catch (e: RemoteException) {
            throw CalendarStorageException("Couldn't process locally modified exception", e)
        }

    }

    override fun count(): Long {
        try {
            val cursor = provider.query(
                    syncAdapterURI(Events.CONTENT_URI), null,
                    Events.CALENDAR_ID + "=?", arrayOf(id.toString()), null)
            try {
                return cursor?.count?.toLong()!!
            } finally {
                cursor?.close()
            }
        } catch (e: RemoteException) {
            throw CalendarStorageException("Couldn't query calendar events", e)
        }

    }


    /** Fix all of the etags of all of the non-dirty events to be non-null.
     * Currently set to all ones..  */
    @Throws(CalendarStorageException::class)
    fun fixEtags() {
        val newEtag = "1111111111111111111111111111111111111111111111111111111111111111"
        val where = "${Events.CALENDAR_ID}=? AND ${cleanUpload(Events.DIRTY, LocalEvent.COLUMN_UPLOAD)} AND ${LocalEvent.COLUMN_ETAG} IS NULL"
        val whereArgs = arrayOf(id.toString(), UPLOAD_MARKER_PATTERN)

        val values = ContentValues(1)
        values.put(LocalEvent.COLUMN_ETAG, newEtag)
        try {
            val fixed = provider.update(syncAdapterURI(Events.CONTENT_URI),
                    values, where, whereArgs)
            Logger.log.info("Fixed entries: " + fixed.toString())
        } catch (e: RemoteException) {
            throw CalendarStorageException("Couldn't fix etags", e)
        }

    }

    object Factory: AndroidCalendarFactory<LocalCalendar> {

        override fun newInstance(account: Account, provider: ContentProviderClient, id: Long) =
                LocalCalendar(account, provider, id)
    }
}
