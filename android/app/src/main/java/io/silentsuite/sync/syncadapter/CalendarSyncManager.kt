/*
 * Copyright © 2013 – 2015 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.syncadapter

import android.accounts.Account
import android.content.Context
import android.content.SyncResult
import android.os.Bundle
import at.bitfire.ical4android.CalendarStorageException
import at.bitfire.ical4android.Event
import at.bitfire.ical4android.InvalidCalendarException
import at.bitfire.vcard4android.ContactsStorageException
import com.etebase.client.Item
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.Constants
import io.silentsuite.sync.R
import io.silentsuite.sync.birthdays.BirthdayCalendar
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.model.CollectionInfo
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.resource.LocalEvent
import io.silentsuite.sync.utils.EventEmailInvitation
import okhttp3.HttpUrl
import java.io.IOException
import java.io.StringReader

/**
 *
 * Synchronization manager for CalDAV collections; handles calendars.
 */
class CalendarSyncManager
constructor(context: Context, account: Account, settings: AccountSettings, extras: Bundle, authority: String, result: SyncResult, calendar: LocalCalendar, private val remote: HttpUrl) : SyncManager<LocalEvent>(context, account, settings, extras, authority, result, calendar.name!!, CollectionInfo.Type.CALENDAR, account.name) {

    override val syncErrorTitle: String
        get() = context.getString(R.string.sync_error_calendar, account.name)

    override val syncSuccessfullyTitle: String
        get() = context.getString(R.string.sync_successfully_calendar, localCalendar().displayName,
                account.name)

    init {
        localCollection = calendar
    }

    override fun notificationId(): Int {
        return Constants.NOTIFICATION_CALENDAR_SYNC
    }

    override fun specializedSync(): ProviderOutcome? {
        val type = io.silentsuite.sync.externalcaldav.ExternalCalDavWire.COLLECTION_TYPE
        if (!localCalendar().linked && cachedCollection.collectionType == Constants.ETEBASE_TYPE_CALENDAR) return null
        if (!localCalendar().linked || cachedCollection.collectionType != type) return ProviderOutcome.SKIPPED
        val file = etebaseLocalCache.replicaJournalFile(remote.toString(), accountCreationId, cachedCollection.col.uid)
        return io.silentsuite.sync.externalcaldav.ReplicaMembership(requireNotNull(file.parentFile)).use { links ->
            val revision = links.revision(cachedCollection.col.uid)
            val guard = SyncRunGuard(context, account, accountCreationId) {
                !Thread.currentThread().isInterrupted && !links.removed(cachedCollection.col.uid) &&
                    links.revision(cachedCollection.col.uid) == revision
            }
            io.silentsuite.sync.externalcaldav.ReplicaJournal(file, itemMgr).use { journal ->
                io.silentsuite.sync.externalcaldav.ReplicaCalendarSync(localCalendar(), colMgr, itemMgr,
                    journal, settings.username(), etebase.invitationManager, guard, etebaseLocalCache).run()
            }
        }
    }

    /** Whether this calendar is the active Birthdays calendar, as read afresh in [prepare]. */
    private var birthdaysActive = false

    @Throws(ContactsStorageException::class, CalendarStorageException::class)
    override fun prepare(): Boolean {
        if (!super.prepare())
            return false

        // The Birthdays marker is the collection's own content, which the cached collection need not
        // hold. It is read afresh before any local change is pushed; a read that fails ends the sync
        // before anything is uploaded, so an unreadable marker never makes the calendar writable.
        val fresh = colMgr.fetch(cachedCollection.col.uid)
        synchronized(etebaseLocalCache) { etebaseLocalCache.admitCollections(colMgr, listOf(fresh)) }
        val content = fresh.content
        val marker = BirthdayCalendar.markerState(content)
        if (marker == BirthdayCalendar.MarkerState.RETIRED) {
            // A retired Birthdays calendar is never synced; the calendar list skips it, and this catches a
            // listing that was not yet up to date. Nothing is downloaded, uploaded or replayed, and local
            // rows and their flags stay as they are: the calendar is only made read-only and hidden.
            Logger.log.info("Retired Birthdays calendar: not synced, kept read-only and hidden")
            localCalendar().updateAccessLevel(cachedCollection.col.accessLevel, birthdays = true)
            localCalendar().updateRetiredVisibility(true)
            return false
        }
        birthdaysActive = marker == BirthdayCalendar.MarkerState.ACTIVE
        localCalendar().updateAccessLevel(cachedCollection.col.accessLevel, birthdaysActive)
        // The active Birthdays calendar presents contact birthdays only: a local copy of anything else
        // stored in it (an older build downloaded every item) is removed. The server keeps its bytes.
        if (birthdaysActive) {
            val removed = localCalendar().removeNonGeneratedEvents()
            if (removed > 0)
                Logger.log.info("Removed $removed non-birthday events from the active Birthdays calendar")
        }
        if (birthdaysActive)
            Logger.log.info("Active Birthdays calendar: local changes are restored from the server, never uploaded")

        return true
    }

    /**
     * Keeps the owner's scheduling shares that cover this calendar current after this upload
     * ([SchedulingBusyAdd]). Hooked here, right after the upload, because the calendar's revision
     * is then still the one the upload produced unless another device wrote meanwhile, which the
     * checks there detect. Never fails or delays the sync beyond the requests' short timeouts.
     */
    override fun afterUpload(uploaded: List<Pair<Item, UploadedChange>>) {
        val origin = SchedulingControlHttp.origin(remote) ?: return
        val token = sessionToken.tokenFor(origin) ?: return
        val calendar = cachedCollection.col.uid
        SchedulingBusyAdd.afterUpload(calendar, uploaded.map { it.second },
            SchedulingControlHttp(httpClient.okHttpClient, origin, token),
            currentToken = { colMgr.fetch(calendar).stoken },
            overwritten = { itemMgr.fetchUpdates(uploaded.map { it.first }.toTypedArray(), null).data.isNotEmpty() })
    }

    /** The active Birthdays calendar's local edits and deletions are restored, never uploaded. */
    override fun discardsLocalChanges(): Boolean = birthdaysActive || super.discardsLocalChanges()

    /**
     * For a calendar whose local changes are discarded (read-only, or the active Birthdays
     * calendar), reapplies the cached server event (already downloaded by an earlier sync) over a
     * discarded local change, keeping its file name, so the provider shows the server's content
     * again before the dirty flag is cleared.
     */
    @Throws(CalendarStorageException::class, ContactsStorageException::class)
    override fun restoreLocalFromRemote(local: LocalEvent): String? {
        // The Etebase cache is keyed by the item/file UID, not the iCalendar UID.
        val itemUid = local.fileName
            ?: throw CalendarStorageException("Cannot restore an event without its cached item UID")

        val cached = synchronized(etebaseLocalCache) {
            etebaseLocalCache.itemGet(itemMgr, cachedCollection.col.uid, itemUid)
        }
        if (cached == null || cached.item.isDeleted)
            throw CalendarStorageException("The server copy of a read-only event is unavailable")

        val remote = Event.eventsFromReader(StringReader(cached.content))
        if (remote.isEmpty())
            throw CalendarStorageException("The server copy of a read-only event is invalid")

        Logger.log.info("Reapplying the server's event over a discarded local change")
        local.eTag = cached.item.etag
        local.update(remote[0])
        return cached.item.etag
    }

    // helpers

    private fun localCalendar(): LocalCalendar {
        return localCollection as LocalCalendar
    }

    /**
     * Events stored before the time-zone patch were resolved with ical4j's 2020 rules, so some are
     * an hour off (America/Vancouver since November 2026). The server copies are unaffected, but
     * an incremental sync never fetches an unchanged item again: list the calendar from the start
     * once to store every event again with the current rules.
     */
    @Throws(CalendarStorageException::class, ContactsStorageException::class)
    override fun replayFromStart(): Boolean {
        if (localCalendar().timeZoneRereadDone())
            return false
        Logger.log.info("Reading this calendar from the start once, to store its events with the current time-zone rules")
        return true
    }

    @Throws(CalendarStorageException::class, ContactsStorageException::class)
    override fun onReplayCompleted() {
        localCalendar().markTimeZoneRereadDone()
    }

    /** What this run does with [item] given a local change of it that isn't uploaded yet. */
    private fun replayLocalChange(item: Item, local: LocalEvent?): ReplayLocalChange {
        val pending = replaying && local?.id?.let { localCalendar().hasPendingUpload(it) } == true
        return replayLocalChange(replaying, item.isDeleted, pending)
    }

    override fun keepsLocalChange(item: Item): Boolean {
        if (!replaying || !item.isDeleted)
            return false
        val keep = replayLocalChange(item, localCollection!!.findByFilename(item.uid)) == ReplayLocalChange.SKIP_APPLY_AND_CACHE
        if (keep)
            Logger.log.info("Keeping a local change over a server deletion during this re-read")
        return keep
    }

    override fun processItem(item: Item) {
        val local = localCollection!!.findByFilename(item.uid)

        if (replayLocalChange(item, local) == ReplayLocalChange.SKIP_APPLY) {
            Logger.log.info("Keeping a local change made during this re-read for the next upload")
            return
        }

        if (!item.isDeleted) {
            val inputReader = StringReader(String(item.content))

            val events = Event.eventsFromReader(inputReader)
            if (events.size == 0) {
                Logger.log.warning("Received VCard without data, ignoring")
                return
            } else if (events.size > 1) {
                Logger.log.warning("Received multiple VCALs, using first one")
            }

            val event = events[0]
            if (birthdaysActive && !BirthdayCalendar.isGeneratedUid(event.uid)) {
                // Only generated birthdays are shown in the active Birthdays calendar; the item stays on the server.
                if (local != null) {
                    Logger.log.info("Removing a non-birthday event from the active Birthdays calendar")
                    local.delete()
                }
                return
            }
            processEvent(item, event, local)
        } else {
            if (local != null) {
                Logger.log.info("Removing local event resource which has been deleted on the server")
                local.delete()
            } else {
                Logger.log.warning("Tried deleting a non-existent local event resource")
            }
        }
    }

    @Throws(CalendarStorageException::class, ContactsStorageException::class, IOException::class)
    override fun prepareLocal() {
        localCalendar().processDirtyExceptions()
        super.prepareLocal()

        createInviteAttendeesNotification()
    }

    @Throws(CalendarStorageException::class, ContactsStorageException::class, IOException::class)
    private fun createInviteAttendeesNotification() {
        for (local in localDirty) {
            val event = local.event

            if (event?.attendees.isNullOrEmpty() || event?.organizer?.value?.replace("mailto:", "") != account.name) {
                continue
            }
            local.prepareOutgoingSequence()
            createInviteAttendeesNotification(event, local.content)
        }
    }

    private fun createInviteAttendeesNotification(event: Event, icsContent: String) {
        val intent = EventEmailInvitation(context, account).createIntent(event, icsContent)
        if (intent != null) {
            val notificationHelper = SyncNotification(context, icsContent, event.hashCode())
            notificationHelper.notify(
                    context.getString(
                            R.string.sync_calendar_attendees_notification_title, event.summary),
                    context.getString(R.string.sync_calendar_attendees_notification_content), null,
                    intent,
                    R.drawable.ic_email_black)
        }
    }

    private fun processEvent(item: Item, newData: Event, _localEvent: LocalEvent?): LocalEvent {
        var localEvent = _localEvent
        // delete local event, if it exists
        if (localEvent != null) {
            Logger.log.info("Updating local event resource")
            localEvent.eTag = item.etag
            localEvent.update(newData)
            syncResult.stats.numUpdates++
        } else {
            Logger.log.info("Adding local event resource")
            localEvent = LocalEvent(localCalendar(), newData, item.uid, item.etag)
            localEvent.add()
            syncResult.stats.numInserts++
        }

        return localEvent
    }
}

/** How a calendar re-read treats a listed item whose local event has a change still to upload. */
internal enum class ReplayLocalChange {
    /** Apply and cache the listed item as usual. */
    APPLY,
    /** Keep the local event; cache the server's revision, which the local upload then replaces. */
    SKIP_APPLY,
    /** Keep the local event and don't cache a server deletion, so the cached live revision stays the upload's base. */
    SKIP_APPLY_AND_CACHE
}

/**
 * A re-read lists every item, also ones the server didn't change, so a local change made while it
 * runs (to the event or any of its exceptions) would otherwise be overwritten. Outside a re-read
 * items are applied as before.
 */
internal fun replayLocalChange(replaying: Boolean, remoteDeleted: Boolean, localPending: Boolean): ReplayLocalChange =
    when {
        !replaying || !localPending -> ReplayLocalChange.APPLY
        remoteDeleted -> ReplayLocalChange.SKIP_APPLY_AND_CACHE
        else -> ReplayLocalChange.SKIP_APPLY
    }
