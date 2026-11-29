/*
 * Copyright © 2013 – 2015 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.resource

import android.content.ContentProviderClient
import android.content.ContentValues
import android.net.Uri
import java.util.UUID

class UploadSnapshot(
    val content: String,
    val isPending: () -> Boolean,
    val acknowledge: (String) -> Boolean,
)

interface LocalResource<in TData: Any> {
    val uuid: String?
    val fileName: String?

    /** True if doesn't exist on server yet, false otherwise.  */
    val isLocalOnly: Boolean

    /** Returns a string of how this should be represented for example: vCard.  */
    val content: String

    fun delete(): Int

    fun prepareForUpload(fileName: String, uid: String)

    /** Claim the current live row and read its payload for this specific item. */
    fun captureUpload(itemUid: String): UploadSnapshot?

    fun clearDirty(eTag: String?)

    fun resetDeleted()
}

internal const val UPLOAD_MARKER_PREFIX = "silentsuite.upload.v1."
internal const val UPLOAD_MARKER_PATTERN = "$UPLOAD_MARKER_PREFIX*"

internal fun pendingUpload(dirtyColumn: String, markerColumn: String) =
    "($dirtyColumn!=0 OR $markerColumn GLOB ?)"

internal fun cleanUpload(dirtyColumn: String, markerColumn: String) =
    "($dirtyColumn=0 AND ($markerColumn IS NULL OR $markerColumn NOT GLOB ?))"

internal fun isPendingUpload(dirty: Boolean, marker: String?) =
    dirty || marker?.startsWith(UPLOAD_MARKER_PREFIX) == true

internal data class MarkerState(val marker: String?, val dirty: Boolean, val etag: String?)

/** All writes to this fence use the same live-row and item-identity selection. */
internal class MarkerUpload<T>(
    private val read: () -> MarkerState?,
    private val claimWrite: (previous: String?, marker: String) -> Int,
    private val acknowledgeWrite: (marker: String, dirty: Boolean, etag: String, cleanValues: T) -> Int,
    private val failure: () -> Exception,
    private val allowLegacyContactHash: Boolean = false,
) {
    fun claim(): String? {
        val before = read() ?: return null
        if (!isPendingUpload(before.dirty, before.marker))
            return null
        val previous = before.marker
        if (previous != null && !previous.startsWith(UPLOAD_MARKER_PREFIX)) {
            // Android 7 stored the signed integer contact hash in this column.
            if (!allowLegacyContactHash || previous.toIntOrNull()?.toString() != previous)
                throw failure()
        }
        val marker = UPLOAD_MARKER_PREFIX + UUID.randomUUID()
        val count = claimWrite(previous, marker)
        val after = read() ?: return null
        if (count != 1 || after.marker != marker)
            throw failure()
        return marker
    }

    fun acknowledge(marker: String, etag: String, cleanValues: T): Boolean {
        repeat(3) {
            val before = read() ?: return false
            if (before.marker != marker)
                return false
            val count = acknowledgeWrite(marker, before.dirty, etag, cleanValues)
            val after = read() ?: return false
            if (count == 1 && after.marker == null && after.etag == etag)
                return !before.dirty && !after.dirty
            if (count != 0 || after.marker == marker && before.dirty == after.dirty)
                throw failure()
            if (after.marker != marker)
                return false
        }
        throw failure()
    }
}

internal fun markerUpload(
    provider: ContentProviderClient,
    uri: Uri,
    where: String,
    args: Array<String>,
    markerColumn: String,
    dirtyColumn: String,
    etagColumn: String,
    allowLegacyContactHash: Boolean = false,
    failure: () -> Exception,
): MarkerUpload<ContentValues> = MarkerUpload(
    read = {
        val cursor = provider.query(uri, arrayOf(markerColumn, dirtyColumn, etagColumn), where, args, null)
            ?: throw failure()
        cursor.use {
            if (!it.moveToFirst()) null
            else {
                if (it.count != 1 || it.isNull(1)) throw failure()
                MarkerState(it.getString(0), it.getInt(1) != 0, it.getString(2))
            }
        }
    },
    claimWrite = { previous, marker ->
        val values = ContentValues(2).apply {
            put(markerColumn, marker)
            put(dirtyColumn, 0)
        }
        val markerWhere = when {
            previous == null -> "$markerColumn IS NULL AND $dirtyColumn!=0"
            previous.startsWith(UPLOAD_MARKER_PREFIX) -> "$markerColumn=?"
            else -> "$markerColumn=? AND $dirtyColumn!=0"
        }
        provider.update(uri, values, "$where AND $markerWhere", if (previous == null) args else args + previous)
    },
    acknowledgeWrite = { marker, dirty, etag, cleanValues ->
        val values = if (dirty) ContentValues(2) else ContentValues(cleanValues)
        values.putNull(markerColumn)
        values.put(etagColumn, etag)
        val dirtyWhere = if (dirty) "$dirtyColumn!=0" else "$dirtyColumn=0"
        provider.update(uri, values, "$where AND $markerColumn=? AND $dirtyWhere", args + marker)
    },
    failure = failure,
    allowLegacyContactHash = allowLegacyContactHash,
)

internal data class GroupUploadState(val version: Long, val dirty: Boolean, val etag: String?)

internal class GroupUploadGuard(
    private val read: () -> GroupUploadState?,
    private val write: (state: GroupUploadState, dirty: Boolean, etag: String?) -> Int,
    private val failure: () -> Exception,
) {
    fun current(): GroupUploadState? = read()

    /** A held guard tests a conditional write without changing the queued group's content or flags. */
    fun probe(): GroupUploadState? {
        val before = read() ?: return null
        val count = write(before, before.dirty, before.etag)
        val after = read() ?: return null
        if (count == 1 && after.version != before.version)
            return after
        if (count == 0 && after.version != before.version)
            return null
        throw failure()
    }

    fun acknowledge(original: GroupUploadState, etag: String): Boolean {
        repeat(2) {
            val count = write(original, false, etag)
            val after = read() ?: return false
            if (count == 1 && after.version != original.version && after.etag == etag)
                return !after.dirty
            if (count == 0 && after.version != original.version)
                return false
            if (count != 0)
                throw failure()
        }
        throw failure()
    }
}

internal class GroupUploadCapability(
    private val held: () -> Boolean,
    private val saveHold: (Boolean) -> Unit,
) {
    fun admit(guard: GroupUploadGuard): GroupUploadState? {
        if (!held())
            return guard.current()
        val state = guard.probe() ?: return null
        saveHold(false)
        return state
    }

    fun acknowledge(guard: GroupUploadGuard, original: GroupUploadState, etag: String): Boolean =
        try {
            guard.acknowledge(original, etag)
        } catch (e: Exception) {
            if (e is InterruptedException || e is android.os.RemoteException)
                throw e
            saveHold(true)
            throw e
        }
}
