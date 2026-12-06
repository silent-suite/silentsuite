package io.silentsuite.sync.syncadapter

import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentResolver
import android.content.Context
import android.os.Bundle
import android.provider.CalendarContract
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.notes.NativeNotesCustody
import io.silentsuite.sync.notes.NotesSyncCoordinator
import io.silentsuite.sync.notes.NotesSyncPolicy
import io.silentsuite.sync.utils.TaskProviderHandling
import java.util.UUID
import androidx.annotation.VisibleForTesting


const val EXTRA_FORCE_COLLECTION_REFRESH = "io.silentsuite.sync.FORCE_COLLECTION_REFRESH"
const val EXTRA_SYNC_REQUEST_ID = "io.silentsuite.sync.SYNC_REQUEST_ID"

/** Test-only dispatch hold; production always delegates to ContentResolver. */
@VisibleForTesting
internal var requestSyncDispatchOverride: ((Account?, String, Bundle) -> Unit)? = null

fun putSyncRequestId(extras: Bundle, requestId: String) = extras.putString(EXTRA_SYNC_REQUEST_ID, requestId)
fun syncRequestId(extras: Bundle): String? = extras.getString(EXTRA_SYNC_REQUEST_ID)?.takeIf { it.isNotBlank() }

fun requestSync(
    context: Context,
    account: Account?,
    forceCollectionRefresh: Boolean = false,
    explicitRequestId: String? = null,
    notesOnly: Boolean = false,
    userInitiated: Boolean = true,
) {
    // Notes alone, with no adapter recorded or dispatched: Sync now while an adapter sync runs.
    val authorities = if (notesOnly) linkedMapOf<String, SyncStatusStore.Service>() else linkedMapOf(
        App.addressBooksAuthority to SyncStatusStore.Service.CONTACTS,
        CalendarContract.AUTHORITY to SyncStatusStore.Service.CALENDAR,
    ).apply {
        TaskProviderHandling.getWantedTaskSyncProvider(context)?.authority?.let {
            put(it, SyncStatusStore.Service.TASKS)
        }
    }
    val policy = SystemSyncPolicy(context)
    val requestId = explicitRequestId ?: UUID.randomUUID().toString()
    val statusStore = account?.let { SyncStatusStore(context) }
    val requestedIdentity = account?.let { statusStore?.identity(it) }
    // Notes is an in-app job without an authority; it joins the request only while enabled.
    val accountManager = AccountManager.get(context)
    val notesEnabled = account != null && AccountSettings.notesEnabled(accountManager, account)
    val notesCreationId = account?.takeIf { notesEnabled }
        ?.let { accountManager.getUserData(it, AccountSettings.KEY_CREATION_ID) }
        ?.takeIf { account != null && NativeNotesCustody.canWrite(accountManager, account, it) }

    policy.whileScheduling {
        if (account != null)
            authorities.keys.retainAll { policy.allowsRequest(account, it, userInitiated) }

        // Durable UI evidence must lead scheduling, but a storage failure never blocks real sync.
        requestedIdentity?.let {
            statusStore?.recordRequested(it, authorities.values.toSet(), requestId, System.currentTimeMillis())
            if (notesCreationId != null)
                statusStore?.recordRequested(it, setOf(SyncStatusStore.Service.NOTES), requestId, System.currentTimeMillis())
        }

        for ((authority, _) in authorities) {
            val extras = Bundle()
            if (userInitiated || account == null || !policy.hasManagedModes(account))
                extras.putBoolean(ContentResolver.SYNC_EXTRAS_MANUAL, true)
            extras.putBoolean(ContentResolver.SYNC_EXTRAS_EXPEDITED, true)     // run immediately (don't queue)
            if (forceCollectionRefresh) {
                extras.putBoolean(EXTRA_FORCE_COLLECTION_REFRESH, true)
            }
            requestedIdentity?.let {
                putSyncRequestId(extras, requestId)
                putSyncMainIdentity(extras, it)
            }
            val dispatch = {
                requestSyncDispatchOverride?.invoke(account, authority, extras)
                    ?: ContentResolver.requestSync(account, authority, extras)
            }
            if (account == null) dispatch()
            else policy.dispatch(account, authority, extras, userInitiated, dispatch)
        }
    }

    if (account != null && notesCreationId != null) {
        NotesSyncCoordinator.request(context, account, notesCreationId, NotesSyncPolicy.Trigger.MANUAL, requestId,
            forceRefresh = forceCollectionRefresh)
    }
}
