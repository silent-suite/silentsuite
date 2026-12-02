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
import android.provider.CalendarContract
import at.bitfire.ical4android.AndroidCalendar
import io.silentsuite.sync.*
import io.silentsuite.sync.birthdays.BirthdayCollections
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.model.CollectionInfo
import io.silentsuite.sync.resource.LocalCalendar
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.util.*

class CalendarsSyncAdapterService : SyncAdapterService() {
    override fun syncAdapter(): AbstractThreadedSyncAdapter {
        return SyncAdapter(this)
    }


    private class SyncAdapter(context: Context) : SyncAdapterService.SyncAdapter(context) {
        override val outcomeService = SyncStatusStore.Service.CALENDAR

        override fun onPerformSyncDo(account: Account, extras: Bundle, authority: String, provider: ContentProviderClient, syncResult: SyncResult): Completion {
            val settings = AccountSettings(context, account)
            if (!extras.containsKey(ContentResolver.SYNC_EXTRAS_MANUAL) && !checkSyncConditions(settings))
                return Completion.SKIPPED

            RefreshCollections(
                account,
                CollectionInfo.Type.CALENDAR,
                extras.getBoolean(EXTRA_FORCE_COLLECTION_REFRESH, false),
            ).run()

            val retired = updateLocalCalendars(provider, account, settings)

            val principal = settings.uri?.toHttpUrlOrNull() ?: run {
                Logger.log.warning("Calendar sync skipped: no valid URI")
                return Completion.SKIPPED
            }

            var providerOutcome = DirectProviderAggregate.NONE
            for (calendar in calendarsToSync(account, provider, retired)) {
                Logger.log.info("Synchronizing calendar #" + calendar.id)
                CalendarSyncManager(context, account, settings, extras, authority, syncResult, calendar, principal).use {
                    val outcome = it.performSync()
                    providerOutcome = aggregateDirectProviderOutcome(providerOutcome, outcome)
                    if (providerOutcome == DirectProviderAggregate.CANCELLED)
                        return Completion.SKIPPED
                }
            }

            Logger.log.info("Calendar sync complete")
            return when (providerOutcome) {
                DirectProviderAggregate.FAILURE -> Completion.FAILURE
                DirectProviderAggregate.SUCCESS -> Completion.SUCCESS
                else -> Completion.SKIPPED
            }
        }

        private fun updateLocalCalendars(provider: ContentProviderClient, account: Account, settings: AccountSettings): Set<String> =
            reconcileLocalCalendars(context, provider, account, settings)
    }

}

/**
 * Brings the provider's calendars in line with the cached calendar collections and returns the UIDs of
 * the retired Birthdays calendars among them. A retired Birthdays calendar is kept read-only and hidden
 * ([LocalCalendar.update]); on a device without a provider row for it, none is made. No provider row or
 * event is removed for it.
 */
internal fun reconcileLocalCalendars(context: Context, provider: ContentProviderClient, account: Account, settings: AccountSettings): Set<String> {
    val remote = HashMap<String, CachedCollection>()
    val etebaseLocalCache = EtebaseLocalCache.getInstance(context, account.name)
    val collections: List<CachedCollection>
    synchronized(etebaseLocalCache) {
        HttpClient.Builder(context, settings).setForeground(false).build().use { httpClient ->
            val etebase = EtebaseLocalCache.getEtebase(context, httpClient.okHttpClient, settings)
            val colMgr = etebase.collectionManager

            collections = etebaseLocalCache.collectionList(colMgr, type = Constants.ETEBASE_TYPE_CALENDAR)
        }
    }

    for (collection in collections) {
        remote[collection.col.uid] = collection
    }
    val retired = collections.filter { BirthdayCollections.isRetired(it.col) }.mapTo(HashSet<String>()) { it.col.uid }

    val local = AndroidCalendar.find(account, provider, LocalCalendar.Factory, null, null)

    val updateColors = settings.manageCalendarColors

    // delete obsolete local calendar
    for (calendar in local) {
        val url = calendar.name
        val collection = remote[url]
        if (collection == null) {
            Logger.log.fine("Deleting obsolete local calendar")
            calendar.delete()
        } else {
            // remote CollectionInfo found for this local collection, update data
            Logger.log.fine("Updating local calendar")
            calendar.update(collection, updateColors)
            // we already have a local calendar for this remote collection, don't take into consideration anymore
            remote.remove(url)
        }
    }

    // create new local calendars; a retired Birthdays calendar gets none
    for (url in remote.keys) {
        if (url in retired)
            continue
        val cachedCollection = remote[url]!!
        Logger.log.info("Adding local calendar")
        LocalCalendar.create(account, provider, cachedCollection)
    }
    return retired
}

/**
 * The provider calendars the calendar sync runs on: those with SYNC_EVENTS set, except a retired
 * Birthdays calendar ([retired]), which is not synced at all. Its SYNC_EVENTS is left as it is.
 */
internal fun calendarsToSync(account: Account, provider: ContentProviderClient, retired: Set<String>): List<LocalCalendar> =
    AndroidCalendar.find(account, provider, LocalCalendar.Factory, CalendarContract.Calendars.SYNC_EVENTS + "!=0", null)
        .filter { calendar ->
            (calendar.name !in retired).also { if (!it) Logger.log.info("Skipping a retired Birthdays calendar") }
        }
