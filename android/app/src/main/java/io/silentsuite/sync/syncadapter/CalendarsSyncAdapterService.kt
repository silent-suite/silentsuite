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

            val inventory = updateLocalCalendars(context, provider, account, settings)

            val principal = settings.uri?.toHttpUrlOrNull() ?: run {
                Logger.log.warning("Calendar sync skipped: no valid URI")
                return Completion.SKIPPED
            }

            var providerOutcome = DirectProviderAggregate.NONE
            for (calendar in calendarsToSync(account, provider, inventory)) {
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

    }
}

internal data class CalendarInventory(val synced: Set<String>, val retired: Set<String>)

internal fun updateLocalCalendars(context: Context, provider: ContentProviderClient, account: Account, settings: AccountSettings): CalendarInventory {
    val remote = HashMap<String, CachedCollection>()
    val etebaseLocalCache = EtebaseLocalCache.getInstance(context, account.name)
    val collections: List<CachedCollection>
    synchronized(etebaseLocalCache) {
        SystemSyncPolicy.checkRun()
        HttpClient.Builder(context, settings).setForeground(false).build().use { httpClient ->
            val etebase = EtebaseLocalCache.getEtebase(context, httpClient.okHttpClient, settings)
            val colMgr = etebase.collectionManager

            collections = etebaseLocalCache.collectionList(colMgr, type = Constants.ETEBASE_TYPE_CALENDAR) +
                etebaseLocalCache.collectionList(colMgr, type = io.silentsuite.sync.externalcaldav.ExternalCalDavWire.COLLECTION_TYPE)
        }
    }

    for (collection in collections) {
        remote[collection.col.uid] = collection
    }

    val retired = collections.filter { it.collectionType == Constants.ETEBASE_TYPE_CALENDAR && BirthdayCollections.isRetired(it.col) }
        .mapTo(HashSet<String>()) { it.col.uid }
    val local = AndroidCalendar.find(account, provider, LocalCalendar.Factory, null, null)

    val updateColors = settings.manageCalendarColors

    // delete obsolete local calendar
    for (calendar in local) {
        SystemSyncPolicy.checkRun()
        val url = calendar.name
        val collection = remote[url]
        if (collection == null && calendar.linked) {
            // Access loss or disconnect is not a request to discard an unsent native edit.
            calendar.update(ContentValues().apply {
                put(CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL, CalendarContract.Calendars.CAL_ACCESS_READ)
            })
        } else if (collection == null) {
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

    // create new local calendars
    for (url in remote.keys) {
        SystemSyncPolicy.checkRun()
        if (url in retired) continue
        val cachedCollection = remote[url]!!
        Logger.log.info("Adding local calendar")
        LocalCalendar.create(account, provider, cachedCollection)
    }
    return CalendarInventory(collections.mapTo(mutableSetOf()) { it.col.uid }, retired)
}

internal fun calendarsToSync(account: Account, provider: ContentProviderClient, inventory: CalendarInventory): List<LocalCalendar> =
    AndroidCalendar.find(account, provider, LocalCalendar.Factory, CalendarContract.Calendars.SYNC_EVENTS + "!=0", null)
        .filter { it.name !in inventory.retired && (!it.linked || it.name in inventory.synced) }
