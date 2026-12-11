/*
 * Copyright © 2013 – 2015 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */
package io.silentsuite.sync.syncadapter

import android.accounts.Account
import android.content.*
import android.os.Bundle
import android.provider.ContactsContract
import io.silentsuite.sync.*
import io.silentsuite.sync.birthdays.BirthdayMaintenance
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.model.CollectionInfo
import io.silentsuite.sync.resource.LocalAddressBook
import java.util.*

private const val EXTRA_CONTACTS_PARENT_INCOMPLETE = "io.silentsuite.sync.CONTACTS_PARENT_INCOMPLETE"

/**
 * Contacts parent failures keep the causes the dashboard can explain (connection, sign-in,
 * local storage, permission); anything else reads as a Contacts refresh problem. An incomplete
 * parent (missing attempt or child identity) retries through an I/O count, which must not read
 * as a connection failure.
 */
internal fun contactsParentFailureCategory(category: SyncStatusStore.FailureCategory, parentIncomplete: Boolean) = when {
    parentIncomplete -> SyncStatusStore.FailureCategory.PARENT_REFRESH
    else -> when (category) {
        SyncStatusStore.FailureCategory.PERMISSION,
        SyncStatusStore.FailureCategory.NETWORK,
        SyncStatusStore.FailureCategory.AUTHENTICATION,
        SyncStatusStore.FailureCategory.STORAGE -> category
        else -> SyncStatusStore.FailureCategory.PARENT_REFRESH
    }
}

class AddressBooksSyncAdapterService : SyncAdapterService() {

    override fun syncAdapter(): AbstractThreadedSyncAdapter {
        return AddressBooksSyncAdapter(this)
    }


    private class AddressBooksSyncAdapter(context: Context) : SyncAdapterService.SyncAdapter(context) {
        override val outcomeService = SyncStatusStore.Service.CONTACTS

        override fun onPerformSyncDo(account: Account, extras: Bundle, authority: String, provider: ContentProviderClient, syncResult: SyncResult): Completion {
            val contactsProvider = context.contentResolver.acquireContentProviderClient(ContactsContract.AUTHORITY)
            if (contactsProvider == null) {
                Logger.log.severe("Couldn't access contacts provider")
                syncResult.databaseError = true
                return Completion.FAILURE
            }

            val settings = AccountSettings(context, account)
            if (!extras.containsKey(ContentResolver.SYNC_EXTRAS_MANUAL) && !checkSyncConditions(settings))
                return Completion.SKIPPED

            try {
                RefreshCollections(
                    account,
                    CollectionInfo.Type.ADDRESS_BOOK,
                    extras.getBoolean(EXTRA_FORCE_COLLECTION_REFRESH, false),
                ).run()

                SystemSyncPolicy.checkRun()
                updateLocalAddressBooks(contactsProvider, account, settings)
            } finally {
                // An incomplete refresh exits before child discovery but must release the client.
                contactsProvider.release()
            }

            // Birthdays (#738): after a completed collection refresh and local address-book update,
            // also when no address book remains, so removing the last one removes its birthdays.
            SystemSyncPolicy.checkRun()
            BirthdayMaintenance.run(context, account, contactsMainIdentity(extras), "address-book refresh")

            val childAccounts = LocalAddressBook.find(context, null, account).map { it.androidAccount }.toSet()
            val attemptId = contactsAttempt(extras)
            val statusStore = SyncStatusStore(context)
            val mainIdentity = contactsMainIdentity(extras)
            val childTargets = childAccounts.mapNotNull { child ->
                statusStore.childIdentity(child)?.let { child to it }
            }.toMap()
            if (attemptId == null || mainIdentity == null || childTargets.size != childAccounts.size) {
                // The I/O count only asks Android to retry; the flag keeps this out of the connection category.
                extras.putBoolean(EXTRA_CONTACTS_PARENT_INCOMPLETE, true)
                syncResult.stats.numIoExceptions++
                syncResult.delayUntil = maxOf(syncResult.delayUntil, Constants.DEFAULT_RETRY_DELAY)
                return Completion.FAILURE
            } else {
                when (attachContactsChildrenAtAdapterBoundary(statusStore,
                    mainIdentity, attemptId, childTargets.values.toSet(), System.currentTimeMillis(), syncRequestId(extras))) {
                    is SyncStatusStore.ContactsStart.Started,
                    SyncStatusStore.ContactsStart.SetupRequired -> Unit
                    SyncStatusStore.ContactsStart.StorageFailure -> signalPersistenceRetry(syncResult)
                }
            }
            for ((addressBookAccount, childIdentity) in childTargets) {
                Logger.log.info("Running sync for address book")
                val syncExtras = Bundle(extras)
                syncExtras.putBoolean(ContentResolver.SYNC_EXTRAS_IGNORE_SETTINGS, true)
                syncExtras.putBoolean(ContentResolver.SYNC_EXTRAS_IGNORE_BACKOFF, true)
                syncExtras.putBoolean(ContentResolver.SYNC_EXTRAS_EXPEDITED, true)     // run immediately (don't queue)
                attemptId?.let { putContactsTarget(syncExtras, mainIdentity, it, childIdentity) }
                val dispatched = SystemSyncPolicy(context).dispatch(account, ContactsContract.AUTHORITY, syncExtras,
                    extras.getBoolean(SystemSyncPolicy.EXTRA_USER_REQUEST)) {
                    ContentResolver.requestSync(addressBookAccount, ContactsContract.AUTHORITY, syncExtras)
                }
                if (!dispatched) return Completion.SKIPPED
            }

            Logger.log.info("Address book sync complete")
            return Completion.DISPATCHED
        }

        override fun recordFailure(account: Account, extras: Bundle, category: SyncStatusStore.FailureCategory): SyncStatusStore.MutationResult {
            val safeCategory = contactsParentFailureCategory(category, extras.getBoolean(EXTRA_CONTACTS_PARENT_INCOMPLETE))
            val attemptId = syncAttempt(extras) ?: return SyncStatusStore.MutationResult.REJECTED
            val mainIdentity = contactsMainIdentity(extras) ?: return SyncStatusStore.MutationResult.REJECTED
            return SyncStatusStore(context).failContactsParentResult(mainIdentity, attemptId, syncRequestId(extras), safeCategory)
        }

        override fun finishWithoutOutcome(account: Account, extras: Bundle): SyncStatusStore.MutationResult {
            val attemptId = syncAttempt(extras) ?: return SyncStatusStore.MutationResult.REJECTED
            val mainIdentity = contactsMainIdentity(extras) ?: return SyncStatusStore.MutationResult.REJECTED
            return SyncStatusStore(context).finishWithoutOutcomeResult(
                mainIdentity, SyncStatusStore.Service.CONTACTS, attemptId)
        }

        private fun updateLocalAddressBooks(provider: ContentProviderClient, account: Account, settings: AccountSettings) {
            val remote = HashMap<String, CachedCollection>()
            val etebaseLocalCache = EtebaseLocalCache.getInstance(context, account.name)
            val collections: List<CachedCollection>
            synchronized(etebaseLocalCache) {
                HttpClient.Builder(context, settings).setForeground(false).build().use { httpClient ->
                    val etebase = EtebaseLocalCache.getEtebase(context, httpClient.okHttpClient, settings)
                    val colMgr = etebase.collectionManager

                    collections = etebaseLocalCache.collectionList(colMgr, type = Constants.ETEBASE_TYPE_ADDRESS_BOOK)
                }
            }

            for (collection in collections) {
                remote[collection.col.uid] = collection
            }

            val local = LocalAddressBook.find(context, provider, account)

            // delete obsolete local calendar
            for (addressBook in local) {
                SystemSyncPolicy.checkRun()
                val url = addressBook.url
                val collection = remote[url]
                if (collection == null) {
                    Logger.log.fine("Deleting obsolete local address book")
                    addressBook.delete()
                } else {
                    // remote CollectionInfo found for this local collection, update data
                    Logger.log.fine("Updating local address book")
                    addressBook.update(collection)
                    // we already have a local addressBook for this remote collection, don't take into consideration anymore
                    remote.remove(url)
                }
            }

            // create new local calendars
            for (url in remote.keys) {
                SystemSyncPolicy.checkRun()
                val cachedCollection = remote[url]!!
                Logger.log.info("Adding local address book")
                LocalAddressBook.create(context, provider, account, cachedCollection)
            }
        }
    }

}
