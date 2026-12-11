/*
 * Copyright © 2013 – 2015 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.resource

import android.content.ContentProviderOperation
import android.content.ContentValues
import android.net.Uri
import android.text.TextUtils
import at.bitfire.ical4android.*
import io.silentsuite.sync.log.Logger
import org.dmfs.tasks.contract.TaskContract
import org.dmfs.tasks.contract.TaskContract.Tasks
import java.io.ByteArrayOutputStream
import java.util.*

class LocalTask : AndroidTask, LocalResource<Task> {
    companion object {
        internal const val COLUMN_ETAG = TaskContract.Tasks.SYNC1
        internal const val COLUMN_UID = TaskContract.Tasks.SYNC2
        internal const val COLUMN_SEQUENCE = TaskContract.Tasks.SYNC3
        internal const val COLUMN_UPLOAD = TaskContract.Tasks.SYNC4
    }

    private var saveAsDirty = false // When true, the resource will be saved as dirty

    override var fileName: String? = null
    var eTag: String? = null

    override val content: String
        get() {
            Logger.log.fine("Preparing upload of task resource")

            val os = ByteArrayOutputStream()
            task?.write(os)

            return os.toString()
        }

    override val isLocalOnly: Boolean
        get() = TextUtils.isEmpty(eTag)

    override// Now the same
    val uuid: String?
        get() = task?.uid

    constructor(taskList: AndroidTaskList<*>, task: Task, fileName: String?, eTag: String?)
            : super(taskList, task) {
        this.fileName = fileName
        this.eTag = eTag
    }

    private constructor(taskList: AndroidTaskList<*>, values: ContentValues): super(taskList) {
        id = values.getAsLong(TaskContract.Tasks._ID)
        fileName = values.getAsString(TaskContract.Tasks._SYNC_ID)
        eTag = values.getAsString(COLUMN_ETAG)
    }


    /* process LocalTask-specific fields */

    override fun populateTask(values: ContentValues) {
        super.populateTask(values)
        fileName = values.getAsString(TaskContract.Tasks._SYNC_ID)
        eTag = values.getAsString(COLUMN_ETAG)
        task?.uid = values.getAsString(COLUMN_UID)

        task?.sequence = values.getAsInteger(COLUMN_SEQUENCE)
    }

    override fun buildTask(builder: BatchOperation.CpoBuilder, update: Boolean) {
        super.buildTask(builder, update)
        builder.withValue(TaskContract.Tasks._SYNC_ID, fileName)
                .withValue(COLUMN_UID, task?.uid)
                .withValue(COLUMN_SEQUENCE, task?.sequence)
                .withValue(TaskContract.Tasks._DIRTY, if (saveAsDirty) 1 else 0)
                .withValue(COLUMN_ETAG, eTag)
    }

    fun updateAsDirty(task: Task): Uri {
        saveAsDirty = true
        return this.update(task)
    }

    fun addAsDirty(): Uri {
        saveAsDirty = true
        return this.add()
    }

    /* custom queries */

    override fun prepareForUpload(fileName: String, uid: String) {
        val values = ContentValues(2)
        values.put(TaskContract.Tasks._SYNC_ID, fileName)
        values.put(COLUMN_UID, uid)
        taskList.provider.client.update(taskSyncURI(), values, null, null)

        task?.uid = uid
        this.fileName = fileName
    }

    override fun resetDeleted() {
        val values = ContentValues(1)
        values.put(TaskContract.Tasks._DELETED, 0)
        taskList.provider.client.update(taskSyncURI(), values, null, null)
    }

    override fun captureUpload(itemUid: String): UploadSnapshot? {
        val rowId = requireNotNull(id)
        // The guard selects the row by _id on the task-list URI, not on taskSyncURI(): the task
        // provider bundled with Tasks.org joins a task-id URI and a selection without a space
        // ("_id=8AND (...)"), so any update with both fails there with an SQLiteException.
        val guard = markerUpload(
            taskList.provider.client, taskList.tasksSyncUri(),
            "${Tasks._ID}=? AND ${Tasks.LIST_ID}=? AND ${Tasks._DELETED}=0 AND ${Tasks._SYNC_ID}=?",
            arrayOf(rowId.toString(), taskList.id.toString(), itemUid),
            COLUMN_UPLOAD, Tasks._DIRTY, COLUMN_ETAG,
        ) { CalendarStorageException("The task provider rejected the upload guard") }
        val marker = guard.claim() ?: return null
        val fresh = (taskList as LocalTaskList).findById(rowId)
        val data = requireNotNull(fresh.task)
        data.sequence = (data.sequence ?: -1) + 1
        val content = fresh.content
        val cleanValues = ContentValues(1).apply { put(COLUMN_SEQUENCE, data.sequence) }
        return UploadSnapshot(content, { (taskList as LocalTaskList).hasPendingChange(rowId) }) { etag -> guard.acknowledge(marker, etag, cleanValues) }
    }

    override fun clearDirty(eTag: String?) {
        val values = ContentValues(2)
        values.put(TaskContract.Tasks._DIRTY, 0)
        values.putNull(COLUMN_UPLOAD)
        if (eTag != null) {
            values.put(COLUMN_ETAG, eTag)
        }
        if (task != null)
            values.put(COLUMN_SEQUENCE, task?.sequence)
        taskList.provider.client.update(taskSyncURI(), values, null, null)

        this.eTag = eTag
    }


    object Factory: AndroidTaskFactory<LocalTask> {
        override fun fromProvider(taskList: AndroidTaskList<*>, values: ContentValues) =
                LocalTask(taskList, values)
    }
}
