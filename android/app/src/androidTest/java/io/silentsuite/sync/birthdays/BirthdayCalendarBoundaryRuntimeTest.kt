package io.silentsuite.sync.birthdays

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentProviderClient
import android.content.ContentResolver
import android.content.ContentUris
import android.content.ContentValues
import android.content.SyncResult
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.CalendarContract
import android.provider.CalendarContract.Calendars
import android.provider.CalendarContract.Events
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import at.bitfire.ical4android.TaskProvider
import com.etebase.client.Client
import com.etebase.client.Collection
import com.etebase.client.CollectionAccessLevel
import com.etebase.client.ItemMetadata
import com.etebase.client.User
import com.etebase.client.exceptions.ConflictException
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.Constants
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.notes.FakeEtebaseServer
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.syncadapter.CalendarSyncManager
import io.silentsuite.sync.syncadapter.CollectionListRefresh
import io.silentsuite.sync.syncadapter.SyncManager
import io.silentsuite.sync.syncadapter.calendarsToSync
import io.silentsuite.sync.syncadapter.reconcileLocalCalendars
import io.silentsuite.sync.syncadapter.requestSyncDispatchOverride
import io.silentsuite.sync.utils.AndroidCompat
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.net.URI
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * The Birthdays calendar at its real boundaries: the pinned Etebase Java binding (real JNI), the
 * shared collection refresh, the account's local cache, `LocalCalendar` in the platform
 * CalendarProvider and the calendar adapter's own `CalendarSyncManager.performSync()`, against the
 * in-process [FakeEtebaseServer] the Notes boundary test uses. Its root-dependency check mirrors the
 * project server's `ItemBatchIn.validate_db` (`server/etebase_server/fastapi/routers/collection.py:158-200`),
 * already proven against the real server in S0.
 *
 * Methods documented as CONTROL exercise primitives that already exist and are expected to pass. Every
 * other method is a FEATURE regression whose first failing assertion names missing Birthdays
 * behaviour (message prefix "FEATURE"); its fixture steps and preconditions are plain assertions that
 * must pass first, so a fixture problem never reads as a feature RED.
 *
 * Each method registers its own uniquely named account (where it needs one) with every adapter
 * unsyncable and master sync off, so no platform sync reaches the stand-in server, and removes it,
 * its calendars and its cache afterwards whatever fails.
 */
@RunWith(AndroidJUnit4::class)
class BirthdayCalendarBoundaryRuntimeTest {
    @get:Rule
    val permissions: GrantPermissionRule = GrantPermissionRule.grant(
        Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR,
        Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS,
    )

    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val manager = AccountManager.get(context)
    private val fake = FakeEtebaseServer()
    private val names = mutableSetOf<String>()
    private var previousMasterSync = true
    private var provider: ContentProviderClient? = null
    private val adapterAuthorities = TaskProvider.TASK_PROVIDERS.map { it.authority } +
        listOf(CalendarContract.AUTHORITY, App.addressBooksAuthority)

    /** The server side as the test sees it: the same Etebase user, talking to the same stand-in. */
    private val server by lazy {
        com.etebase.client.Account.restore(Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl), session, null)
    }

    @Before fun setUp() {
        previousMasterSync = ContentResolver.getMasterSyncAutomatically()
        ContentResolver.setMasterSyncAutomatically(false)
        HttpClient.testInterceptor = fake
        requestSyncDispatchOverride = { _, _, _ -> }
        provider = checkNotNull(context.contentResolver.acquireContentProviderClient(CalendarContract.AUTHORITY))
    }

    @After fun tearDown() {
        fake.releaseAll()
        val problems = mutableListOf<Throwable>()
        try {
            for (name in names) {
                val account = Account(name, App.accountType)
                runCatching {
                    provider?.delete(asSyncAdapter(Calendars.CONTENT_URI, account),
                        "${Calendars.ACCOUNT_NAME}=? AND ${Calendars.ACCOUNT_TYPE}=?", arrayOf(account.name, account.type))
                }.exceptionOrNull()?.let(problems::add)
                runCatching { removeAccount(account) }.exceptionOrNull()?.let(problems::add)
                runCatching {
                    EtebaseLocalCache.clearUserCache(context, name)
                    CollectionListRefresh.collectionLastFetchMap.keys.filter { it.startsWith("$name\u0000") }
                        .forEach { CollectionListRefresh.collectionLastFetchMap.remove(it) }
                }.exceptionOrNull()?.let(problems::add)
            }
        } finally {
            runCatching { provider?.let { if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) it.close() else @Suppress("DEPRECATION") it.release() } }
                .exceptionOrNull()?.let(problems::add)
            HttpClient.testInterceptor = null
            requestSyncDispatchOverride = null
            ContentResolver.setMasterSyncAutomatically(previousMasterSync)
        }
        problems.firstOrNull()?.let { throw it }
    }

    // ---- (a) the marker through the pinned SDK ----

    /** CONTROL: the pinned SDK keeps a calendar's collection content through a fresh listing and a fetch. */
    @Test fun aMarkedCalendarCreatedWithThePinnedSdkKeepsItsMarkerThroughAFreshListing() {
        val active = uploadCalendar("Birthdays", MARKER_ACTIVE)
        val retired = uploadCalendar("Birthdays (old)", MARKER_RETIRED)
        val listed = freshListing()
        assertArrayEquals(MARKER_ACTIVE.toByteArray(Charsets.UTF_8), listed.getValue(active.uid).content)
        assertArrayEquals(MARKER_RETIRED.toByteArray(Charsets.UTF_8), listed.getValue(retired.uid).content)
        assertArrayEquals(MARKER_ACTIVE.toByteArray(Charsets.UTF_8), server.collectionManager.fetch(active.uid).content)
    }

    @Test fun anActiveMarkerFromAFreshListingIsRecognisedAndARetiredOneIsNot() {
        val active = uploadCalendar("Birthdays", MARKER_ACTIVE)
        val retired = uploadCalendar("Birthdays (old)", MARKER_RETIRED)
        val ordinary = uploadCalendar("Work", "")
        val listed = freshListing()
        assertEquals("FEATURE: an active marker read through the SDK is recognised",
            BirthdayCalendar.MarkerState.ACTIVE, BirthdayCalendar.markerState(listed.getValue(active.uid).content))
        assertEquals("FEATURE: a retired marker is retired, not active",
            BirthdayCalendar.MarkerState.RETIRED, BirthdayCalendar.markerState(listed.getValue(retired.uid).content))
        assertNull("an ordinary calendar is not a Birthdays calendar", BirthdayCalendar.markerState(listed.getValue(ordinary.uid).content))
    }

    // ---- (b) and (c) the calendar provider and the calendar adapter's own sync ----

    @Test fun aLocalCalendarForAnActiveBirthdaysCalendarIsReadOnlyInTheCalendarProvider() {
        val account = newAccount("gen-bday-access")
        val retired = uploadCalendar("Birthdays (old)", MARKER_RETIRED)
        val active = uploadCalendar("Birthdays", MARKER_ACTIVE)
        val ordinary = uploadCalendar("Birthdays", "")
        refresh(account, "gen-bday-access")
        val retiredLocal = createLocal(account, retired.uid)
        val activeLocal = createLocal(account, active.uid)
        val ordinaryLocal = createLocal(account, ordinary.uid)
        assertEquals("FEATURE: a retired Birthdays calendar is read-only too", Calendars.CAL_ACCESS_READ, accessLevel(retiredLocal))
        assertEquals("FEATURE: the active Birthdays calendar is read-only in the calendar provider",
            Calendars.CAL_ACCESS_READ, accessLevel(activeLocal))
        assertEquals("an ordinary calendar named Birthdays is an ordinary owned calendar", Calendars.CAL_ACCESS_OWNER, accessLevel(ordinaryLocal))
    }

    @Test fun anEditOfABirthdayEventInTheCalendarProviderIsRestoredFromTheServerWithoutAnUpload() {
        val account = newAccount("gen-bday-edit")
        val calendar = uploadCalendar("Birthdays", MARKER_ACTIVE)
        val itemUid = uploadEvent(calendar, EVENT_UID, SUMMARY)
        val local = syncedLocal(account, "gen-bday-edit", calendar)
        val row = checkNotNull(eventRow(account, local, itemUid)) { "the server's event reached the provider" }
        assertEquals(SUMMARY, row.title)
        assertEquals(0L, row.dirty)

        assertEquals("the edit reached the provider", 1, editAsCalendarApp(row.id, EDITED))
        assertEquals("a calendar app's edit marks the event dirty", 1L, eventRow(account, local, itemUid)?.dirty)

        val since = fake.requests.size
        val outcome = sync(account, local)
        assertEquals("FEATURE: an edit in the active Birthdays calendar uploads nothing", emptyList<String>(), uploadsTo(calendar.uid, since))
        val restored = checkNotNull(eventRow(account, local, itemUid)) { "the event is still in the provider" }
        assertEquals("FEATURE: the server's content is back in the provider", SUMMARY, restored.title)
        assertEquals("FEATURE: the restored event is no longer dirty", 0L, restored.dirty)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, outcome)
        assertTrue("the server copy is unchanged", serverEvent(calendar, itemUid).contains("SUMMARY:$SUMMARY"))
    }

    @Test fun aDeleteOfABirthdayEventInTheCalendarProviderIsRestoredFromTheServerWithoutAnUpload() {
        val account = newAccount("gen-bday-delete")
        val calendar = uploadCalendar("Birthdays", MARKER_ACTIVE)
        val itemUid = uploadEvent(calendar, EVENT_UID, SUMMARY)
        val local = syncedLocal(account, "gen-bday-delete", calendar)
        val row = checkNotNull(eventRow(account, local, itemUid)) { "the server's event reached the provider" }

        assertEquals("the delete reached the provider", 1,
            context.contentResolver.delete(ContentUris.withAppendedId(Events.CONTENT_URI, row.id), null, null))
        assertEquals("a calendar app's delete leaves a deleted row for the adapter", 1L, eventRow(account, local, itemUid)?.deleted)

        val since = fake.requests.size
        val outcome = sync(account, local)
        assertEquals("FEATURE: a delete in the active Birthdays calendar uploads nothing", emptyList<String>(), uploadsTo(calendar.uid, since))
        val restored = eventRow(account, local, itemUid)
        assertTrue("FEATURE: the event is back in the provider", restored != null && restored.deleted == 0L)
        assertEquals("FEATURE: with the server's content", SUMMARY, restored?.title)
        assertEquals("FEATURE: and not dirty", 0L, restored?.dirty)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, outcome)
        assertFalse("the server copy is not deleted", server.collectionManager.getItemManager(calendar).fetch(itemUid).isDeleted)
    }

    /** CONTROL: an edit of an ordinary owned calendar is still uploaded, so the protection is not blanket. */
    @Test fun anEditOfAnEventInAnOrdinaryCalendarIsStillUploaded() {
        val account = newAccount("gen-bday-ordinary")
        val calendar = uploadCalendar("Work", "")
        val itemUid = uploadEvent(calendar, "ordinary-event-1", "Dentist")
        val local = syncedLocal(account, "gen-bday-ordinary", calendar)
        val row = checkNotNull(eventRow(account, local, itemUid)) { "the server's event reached the provider" }
        assertEquals(1, editAsCalendarApp(row.id, EDITED))

        val since = fake.requests.size
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(account, local))
        assertTrue("the edit was uploaded", uploadsTo(calendar.uid, since).isNotEmpty())
        assertTrue("the server holds the edit", serverEvent(calendar, itemUid).contains("SUMMARY:$EDITED"))
        assertEquals(0L, eventRow(account, local, itemUid)?.dirty)
    }

    /**
     * The same restore covers a calendar shared with this account read-only, which is not a Birthdays
     * calendar: before, its local edit was only marked clean and stayed in the provider.
     */
    @Test fun anEditOfAnEventInAReadOnlySharedCalendarIsRestoredFromTheServerWithoutAnUpload() {
        val account = newAccount("gen-readonly-edit")
        val calendar = uploadCalendar("Shared", "")
        val itemUid = uploadEvent(calendar, "readonly-event-1", "Team offsite")
        fake.setAccessLevel(calendar.uid, 0L)
        val local = syncedLocal(account, "gen-readonly-edit", calendar)
        assertEquals("a read-only collection is read-only in the calendar provider", Calendars.CAL_ACCESS_READ, accessLevel(local))
        val row = checkNotNull(eventRow(account, local, itemUid)) { "the server's event reached the provider" }
        assertEquals("Team offsite", row.title)

        assertEquals("the edit reached the provider", 1, editAsCalendarApp(row.id, EDITED))
        assertEquals("a calendar app's edit marks the event dirty", 1L, eventRow(account, local, itemUid)?.dirty)

        val since = fake.requests.size
        val outcome = sync(account, local)
        assertEquals("an edit in a read-only calendar uploads nothing", emptyList<String>(), uploadsTo(calendar.uid, since))
        val restored = checkNotNull(eventRow(account, local, itemUid)) { "the event is still in the provider" }
        assertEquals("FEATURE: the server's content is back in the provider", "Team offsite", restored.title)
        assertEquals("FEATURE: the restored event is no longer dirty", 0L, restored.dirty)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, outcome)
        assertTrue("the server copy is unchanged", serverEvent(calendar, itemUid).contains("SUMMARY:Team offsite"))
    }

    // ---- (d) the root fence ----

    /**
     * CONTROL (existing primitive, passes): the pinned SDK sends the calendar's root item as an item
     * transaction's dependency; a retirement by another client moves the root, the old fence is then
     * rejected with a conflict and writes nothing, and a fence on the fresh root lands.
     */
    @Test fun thePinnedSdkFencesAnItemWriteOnTheCalendarRootAndARetirementMakesTheFenceStale() {
        val colMgr = server.collectionManager
        val calendar = uploadCalendar("Birthdays", MARKER_ACTIVE)
        val itemMgr = colMgr.getItemManager(calendar)
        val first = itemMgr.create(eventMeta(EVENT_UID), ics(EVENT_UID, SUMMARY))
        var since = fake.uploadDeps.size
        itemMgr.transaction(arrayOf(first), arrayOf(calendar.asItem()))
        assertEquals("the root item is the dependency", listOf(listOf(calendar.uid)), fake.uploadDeps.drop(since))
        assertTrue(first.uid in fake.itemUids(calendar.uid))

        retireElsewhere(calendar.uid)
        val second = itemMgr.create(eventMeta(OTHER_EVENT_UID), ics(OTHER_EVENT_UID, OTHER_SUMMARY))
        try {
            itemMgr.transaction(arrayOf(second), arrayOf(calendar.asItem()))
            fail("a write fenced on the root from before the retirement was accepted")
        } catch (expected: ConflictException) {
        }
        assertFalse("the rejected write left nothing", second.uid in fake.itemUids(calendar.uid))

        since = fake.uploadDeps.size
        itemMgr.transaction(arrayOf(second), arrayOf(colMgr.fetch(calendar.uid).asItem()))
        assertEquals(listOf(listOf(calendar.uid)), fake.uploadDeps.drop(since))
        assertTrue("a fence on the current root lands", second.uid in fake.itemUids(calendar.uid))
    }

    @Test fun aFencedBirthdayWriteLandsWithTheCalendarRootAsItsDependency() {
        val calendar = uploadCalendar("Birthdays", MARKER_ACTIVE)
        val itemMgr = server.collectionManager.getItemManager(calendar)
        val event = itemMgr.create(eventMeta(EVENT_UID), ics(EVENT_UID, SUMMARY))
        val since = fake.uploadDeps.size
        val outcome = BirthdayReconciler.writeFenced(itemMgr, calendar, listOf(event))
        assertEquals("FEATURE: the fenced Birthdays write commits", BirthdayReconciler.WriteOutcome.COMMITTED, outcome)
        assertEquals("FEATURE: in one transaction depending on the calendar root", listOf(listOf(calendar.uid)), fake.uploadDeps.drop(since))
        assertTrue("FEATURE: the event is on the server", event.uid in fake.itemUids(calendar.uid))
    }

    @Test fun aFencedBirthdayWriteAfterRetirementIsRejectedAndWritesNothing() {
        val calendar = uploadCalendar("Birthdays", MARKER_ACTIVE)
        val itemMgr = server.collectionManager.getItemManager(calendar)
        val event = itemMgr.create(eventMeta(EVENT_UID), ics(EVENT_UID, SUMMARY))
        retireElsewhere(calendar.uid)
        val since = fake.uploadDeps.size
        val outcome = BirthdayReconciler.writeFenced(itemMgr, calendar, listOf(event))
        assertEquals("FEATURE: a write fenced on the pre-retirement root reports a conflict",
            BirthdayReconciler.WriteOutcome.CONFLICT, outcome)
        assertEquals("FEATURE: it was sent fenced on the calendar root", listOf(listOf(calendar.uid)), fake.uploadDeps.drop(since))
        assertFalse("nothing was written", event.uid in fake.itemUids(calendar.uid))
    }

    /** CONTROL (existing primitive, passes): the pinned SDK reads a calendar's complete member list. */
    @Test fun theMemberListOfAnOwnedCalendarIsReadCompletelyThroughThePinnedSdk() {
        val calendar = uploadCalendar("Birthdays", MARKER_ACTIVE)
        fake.setMembers(calendar.uid, listOf(username to 1L))
        val members = server.collectionManager.getMemberManager(calendar).list()
        assertTrue(members.isDone)
        assertEquals(listOf(username to CollectionAccessLevel.Admin), members.data.map { it.username to it.accessLevel })
    }


    // ---- (f) the active Birthdays calendar presents contact birthdays only ----

    /**
     * An item that is not a generated birthday (a legacy record stored in the active calendar) gets no local row; the
     * generated birthday does. The server keeps both, and nothing is sent.
     */
    @Test fun anActiveBirthdaysCalendarDownloadsOnlyGeneratedBirthdays() {
        val account = newAccount("gen-bday-generated-only")
        val calendar = uploadCalendar("Birthdays", MARKER_ACTIVE)
        val generated = uploadEvent(calendar, EVENT_UID, SUMMARY)
        val legacy = uploadEvent(calendar, LEGACY_EVENT_UID, LEGACY_SUMMARY)
        val since = fake.requests.size
        val local = syncedLocal(account, "gen-bday-generated-only", calendar)

        assertEquals("FEATURE: the generated birthday is in the provider", SUMMARY, eventRow(account, local, generated)?.title)
        assertNull("FEATURE: the legacy item gets no local row", eventRow(account, local, legacy))
        assertEquals("FEATURE: the provider holds only the generated birthday", 1, allRows(account, local).size)
        assertEquals("nothing is sent", emptyList<String>(), uploadsTo(calendar.uid, since))
        assertEquals("the server keeps both items", setOf(generated, legacy), fake.itemUids(calendar.uid).toSet())
        assertTrue("the server keeps the legacy bytes", serverEvent(calendar, legacy).contains("SUMMARY:$LEGACY_SUMMARY"))
    }

    /**
     * A calendar the phone synced while it was ordinary becomes the active Birthdays calendar: the local copy of its
     * legacy item is removed on the next sync, though the item itself is unchanged; the server keeps it.
     */
    @Test fun anExistingLocalCopyOfALegacyItemIsRemovedWhenTheCalendarIsTheActiveBirthdaysCalendar() {
        val account = newAccount("gen-bday-legacy-row")
        val calendar = uploadCalendar("Birthdays", "")
        val generated = uploadEvent(calendar, EVENT_UID, SUMMARY)
        val legacy = uploadEvent(calendar, LEGACY_EVENT_UID, LEGACY_SUMMARY)
        val local = syncedLocal(account, "gen-bday-legacy-row", calendar)
        assertNotNull("PREREQUISITE: the legacy item has a local row", eventRow(account, local, legacy))

        markElsewhere(calendar.uid, MARKER_ACTIVE)
        refresh(account, "gen-bday-legacy-row")
        val since = fake.requests.size
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(account, local))

        assertNull("FEATURE: the legacy item's local row is removed", eventRow(account, local, legacy))
        assertEquals("FEATURE: the generated birthday stays", SUMMARY, eventRow(account, local, generated)?.title)
        assertEquals("nothing is sent", emptyList<String>(), uploadsTo(calendar.uid, since))
        assertEquals("the server keeps both items", setOf(generated, legacy), fake.itemUids(calendar.uid).toSet())
        assertFalse("the legacy item is not deleted on the server", server.collectionManager.getItemManager(calendar).fetch(legacy).isDeleted)
    }

    /** CONTROL: an ordinary calendar, also one named "Birthdays", keeps every item whatever its UID. */
    @Test fun anOrdinaryCalendarNamedBirthdaysKeepsEveryItem() {
        val account = newAccount("gen-bday-ordinary-items")
        val calendar = uploadCalendar("Birthdays", "")
        val generated = uploadEvent(calendar, EVENT_UID, SUMMARY)
        val legacy = uploadEvent(calendar, LEGACY_EVENT_UID, LEGACY_SUMMARY)
        val local = syncedLocal(account, "gen-bday-ordinary-items", calendar)
        assertEquals(SUMMARY, eventRow(account, local, generated)?.title)
        assertEquals(LEGACY_SUMMARY, eventRow(account, local, legacy)?.title)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(account, local))
        assertEquals("both rows stay after a second sync", 2, allRows(account, local).size)
    }

    // ---- (e) a retired Birthdays calendar on the phone: never synced, read-only and hidden, nothing removed ----

    /**
     * Local changes of every kind are pending when the calendar is retired, more follow afterwards, and the server
     * changes the edited series and removes the deleted event: the calendar is left out of the sync, so the local
     * rows, their content and flags stay exactly as they were, nothing is sent and the server keeps its own state.
     */
    @Test fun aRetiredBirthdaysCalendarIsNotSyncedAndKeepsEveryLocalRowAndFlag() {
        val account = newAccount("gen-bday-retired")
        val calendar = uploadCalendar("Birthdays", MARKER_ACTIVE)
        val series = uploadEvent(calendar, EVENT_UID, SUMMARY)
        val other = uploadEvent(calendar, OTHER_EVENT_UID, OTHER_SUMMARY)
        val local = syncedLocal(account, "gen-bday-retired", calendar)
        val seriesRow = checkNotNull(eventRow(account, local, series)) { "the series reached the provider" }
        val otherRow = checkNotNull(eventRow(account, local, other)) { "the other event reached the provider" }

        // Pending at retirement: an edit, a delete, an insert, and a changed and a deleted exception of the series.
        assertEquals(1, editAsCalendarApp(seriesRow.id, EDITED))
        assertEquals(1, context.contentResolver.delete(ContentUris.withAppendedId(Events.CONTENT_URI, otherRow.id), null, null))
        insertAsCalendarApp(local, "Added on the phone")
        insertException(account, local, seriesRow.id, series, FIRST_INSTANCE, "Changed exception", dirty = 1, deleted = 0)
        insertException(account, local, seriesRow.id, series, SECOND_INSTANCE, SUMMARY, dirty = 1, deleted = 1)

        retireElsewhere(calendar.uid)
        changeOnServer(calendar, series, EVENT_UID, "Changed on the server")
        deleteOnServer(calendar, other)
        val serverItems = fake.itemUids(calendar.uid)
        refresh(account, "gen-bday-retired")

        val since = fake.requests.size
        val before = allRows(account, local)
        assertTrue("PREREQUISITE: the local changes are pending", before.count { it.dirty != 0L || it.deleted != 0L } >= 4)
        assertFalse("FEATURE: a retired Birthdays calendar is not synced", syncList(account).any { it.id == local.id })
        assertEquals("FEATURE: its rows, content and flags stay as they were", before, allRows(account, local))

        // Changes made after the retirement stay on the phone too.
        assertEquals(1, editAsCalendarApp(seriesRow.id, "Edited after the retirement"))
        insertAsCalendarApp(local, "Added after the retirement")
        val later = allRows(account, local)
        assertFalse("FEATURE: still not synced", syncList(account).any { it.id == local.id })
        assertEquals("FEATURE: later changes stay as they were", later, allRows(account, local))

        assertEquals("FEATURE: nothing about its items reaches the server", emptyList<String>(), itemRequests(calendar.uid, since))
        assertEquals("the server keeps its items", serverItems, fake.itemUids(calendar.uid))
        assertTrue("the server keeps its own update", serverEvent(calendar, series).contains("SUMMARY:Changed on the server"))
        assertTrue("the server keeps its tombstone", server.collectionManager.getItemManager(calendar).fetch(other).isDeleted)
        val row = calendarRow(local)
        assertEquals("FEATURE: hidden", 0, row.visible)
        assertEquals("FEATURE: the shown state is kept to restore", "1", row.hiddenVisible)
        assertEquals("FEATURE: read-only", Calendars.CAL_ACCESS_READ, row.access)
        assertEquals("SYNC_EVENTS is left as it is", 1, row.syncEvents)
    }

    /**
     * The phone's calendar list still reads the calendar as active when the server already has it retired, and a
     * local edit is pending: the calendar sync stops at its fresh marker read, before anything about the items.
     */
    @Test fun aCalendarRetiredOnlyOnTheServerStopsAtTheFreshMarkerReadWithItsPendingEditKept() {
        val account = newAccount("gen-bday-stale")
        val calendar = uploadCalendar("Birthdays", MARKER_ACTIVE)
        val itemUid = uploadEvent(calendar, EVENT_UID, SUMMARY)
        val local = syncedLocal(account, "gen-bday-stale", calendar)
        val row = checkNotNull(eventRow(account, local, itemUid)) { "the server's event reached the provider" }
        assertEquals(1, editAsCalendarApp(row.id, EDITED))
        retireElsewhere(calendar.uid)
        assertTrue("PREREQUISITE: the phone's listing still offers it to the sync", syncList(account).any { it.id == local.id })
        assertEquals("PREREQUISITE: and shows it", 1, calendarRow(local).visible)

        val before = allRows(account, local)
        val since = fake.requests.size
        assertEquals("FEATURE: the sync of a calendar retired on the server is skipped",
            SyncManager.ProviderOutcome.SKIPPED, sync(account, local))
        assertEquals("FEATURE: nothing about its items is read or sent", emptyList<String>(), itemRequests(calendar.uid, since))
        assertEquals("FEATURE: the pending edit, content and flags are kept", before, allRows(account, local))
        assertEquals(EDITED, eventRow(account, local, itemUid)?.title)
        assertEquals(1L, eventRow(account, local, itemUid)?.dirty)
        val calendarAfter = calendarRow(local)
        assertEquals("FEATURE: read-only", Calendars.CAL_ACCESS_READ, calendarAfter.access)
        assertEquals("FEATURE: hidden", 0, calendarAfter.visible)
        assertTrue("the server copy is unchanged", serverEvent(calendar, itemUid).contains("SUMMARY:$SUMMARY"))
    }

    /**
     * An ordinary calendar's sync processes only its own exception rows: a retired Birthdays calendar's dirty and
     * deleted exceptions stay exactly as they are. The ordinary calendar, named "Birthdays" without a marker, syncs
     * both ways and stays shown and writable.
     */
    @Test fun anOrdinaryCalendarSyncLeavesARetiredCalendarsExceptionRowsAndSyncsBothWays() {
        val account = newAccount("gen-bday-scoped")
        val birthdays = uploadCalendar("Birthdays", MARKER_ACTIVE)
        val birthdaySeries = uploadEvent(birthdays, EVENT_UID, SUMMARY)
        val ordinary = uploadCalendar("Birthdays", "")
        val ordinarySeries = uploadEvent(ordinary, "ordinary-series-1", "Book club")
        val ordinaryOther = uploadEvent(ordinary, "ordinary-event-2", "Dentist")
        val birthdaysLocal = syncedLocal(account, "gen-bday-scoped", birthdays)
        val ordinaryLocal = createLocal(account, ordinary.uid)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(account, ordinaryLocal))

        val birthdayRow = checkNotNull(eventRow(account, birthdaysLocal, birthdaySeries))
        insertException(account, birthdaysLocal, birthdayRow.id, birthdaySeries, FIRST_INSTANCE, "Changed exception", dirty = 1, deleted = 0)
        insertException(account, birthdaysLocal, birthdayRow.id, birthdaySeries, SECOND_INSTANCE, SUMMARY, dirty = 1, deleted = 1)
        retireElsewhere(birthdays.uid)

        val seriesRow = checkNotNull(eventRow(account, ordinaryLocal, ordinarySeries))
        assertEquals(1, editAsCalendarApp(seriesRow.id, EDITED))
        insertException(account, ordinaryLocal, seriesRow.id, ordinarySeries, FIRST_INSTANCE, "Moved once", dirty = 1, deleted = 0)
        changeOnServer(ordinary, ordinaryOther, "ordinary-event-2", "Dentist, moved")
        refresh(account, "gen-bday-scoped")

        val birthdaysBefore = allRows(account, birthdaysLocal)
        val toSync = syncList(account)
        assertFalse("PREREQUISITE: the retired calendar is not synced", toSync.any { it.id == birthdaysLocal.id })
        assertTrue("PREREQUISITE: the ordinary calendar is", toSync.any { it.id == ordinaryLocal.id })
        val since = fake.requests.size
        for (calendar in toSync) assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(account, calendar))

        assertEquals("FEATURE: the retired calendar's exception rows and flags are untouched", birthdaysBefore, allRows(account, birthdaysLocal))
        assertEquals("nothing about the retired calendar's items is sent", emptyList<String>(), itemRequests(birthdays.uid, since))
        assertTrue("the ordinary edit was uploaded", serverEvent(ordinary, ordinarySeries).contains("SUMMARY:$EDITED"))
        // The upload sends the series with its exception; the download of that same revision then writes the
        // exception row again (AndroidEvent.update deletes a series' exception rows and inserts them anew), so it is
        // found by its series and content, not by its old row id.
        val uploaded = serverEvent(ordinary, ordinarySeries)
        assertTrue("the ordinary exception was uploaded with its series",
            uploaded.contains("RECURRENCE-ID") && uploaded.contains("SUMMARY:Moved once"))
        val series = checkNotNull(eventRow(account, ordinaryLocal, ordinarySeries)) { "the ordinary series is still in the provider" }
        val exceptions = allRows(account, ordinaryLocal).filter { it.originalId == series.id }
        assertEquals("the ordinary series keeps exactly its one exception", listOf("Moved once"), exceptions.map { it.title })
        assertEquals("the ordinary exception is no longer dirty", 0L, exceptions.single().dirty)
        assertEquals("the server's change reached the ordinary calendar", "Dentist, moved", eventRow(account, ordinaryLocal, ordinaryOther)?.title)
        val ordinaryRow = calendarRow(ordinaryLocal)
        assertEquals("an ordinary calendar named Birthdays stays shown", 1, ordinaryRow.visible)
        assertNull(ordinaryRow.hiddenVisible)
        assertEquals("and writable", Calendars.CAL_ACCESS_OWNER, ordinaryRow.access)
    }

    /**
     * The shown state a retired calendar had comes back once it no longer reads as retired, but only while the row
     * still has the 0 written for it: a calendar shown again in a calendar app in the meantime stays shown.
     */
    @Test fun theShownStateOfARetiredCalendarComesBackOnlyWhileItIsStillTheHiddenStateWritten() {
        val account = newAccount("gen-bday-visible")
        val untouched = uploadCalendar("Birthdays", MARKER_ACTIVE)
        val reshown = uploadCalendar("Birthdays", MARKER_ACTIVE)
        refresh(account, "gen-bday-visible")
        syncList(account)
        val untouchedLocal = checkNotNull(LocalCalendar.findByName(account, checkNotNull(provider), LocalCalendar.Factory, untouched.uid))
        val reshownLocal = checkNotNull(LocalCalendar.findByName(account, checkNotNull(provider), LocalCalendar.Factory, reshown.uid))
        // The user had hidden this one in a calendar app before it was retired.
        setVisibleAsCalendarApp(reshownLocal, 0)

        retireElsewhere(untouched.uid)
        retireElsewhere(reshown.uid)
        refresh(account, "gen-bday-visible")
        syncList(account)
        assertEquals("FEATURE: hidden", 0, calendarRow(untouchedLocal).visible)
        assertEquals("FEATURE: its shown state is kept", "1", calendarRow(untouchedLocal).hiddenVisible)
        assertEquals("FEATURE: hidden", 0, calendarRow(reshownLocal).visible)
        assertEquals("FEATURE: its hidden state is kept", "0", calendarRow(reshownLocal).hiddenVisible)
        // Shown again in a calendar app while retired.
        setVisibleAsCalendarApp(reshownLocal, 1)

        // Another client leaves both without the marker; they are ordinary calendars again.
        for (uid in listOf(untouched.uid, reshown.uid)) markElsewhere(uid, "")
        refresh(account, "gen-bday-visible")
        syncList(account)
        assertEquals("FEATURE: the kept shown state comes back", 1, calendarRow(untouchedLocal).visible)
        assertEquals("FEATURE: the choice made since is kept", 1, calendarRow(reshownLocal).visible)
        assertNull(calendarRow(untouchedLocal).hiddenVisible)
        assertNull(calendarRow(reshownLocal).hiddenVisible)
    }

    /**
     * Existing install (G1): an earlier build treated a retired Birthdays calendar as ordinary, so the phone has its
     * provider row (owned, shown) with a downloaded event and a pending edit. After the upgrade the calendar is
     * hidden and read-only with every row kept, nothing is sent, and a retired calendar without a row gets none.
     */
    @Test fun anExistingInstallWithARetiredBirthdaysCalendarHidesItAndKeepsItsRows() {
        val account = newAccount("gen-bday-upgrade")
        val withRow = uploadCalendar("Birthdays", MARKER_RETIRED)
        val itemUid = uploadEvent(withRow, EVENT_UID, SUMMARY)
        val withoutRow = uploadCalendar("Birthdays", MARKER_RETIRED)
        refresh(account, "gen-bday-upgrade")
        val legacy = legacyCalendarRow(account, withRow.uid)
        val eventId = legacyEventRow(account, legacy, itemUid)
        assertEquals(1, editAsCalendarApp(eventId, EDITED))
        assertEquals("PREREQUISITE: the earlier build's row is shown", 1, calendarRow(legacy).visible)
        assertEquals("PREREQUISITE: and owned", Calendars.CAL_ACCESS_OWNER, calendarRow(legacy).access)

        val before = allRows(account, legacy)
        val since = fake.requests.size
        assertFalse("FEATURE: the retired calendar is not synced after the upgrade", syncList(account).any { it.id == legacy.id })
        assertEquals("FEATURE: its rows, content and flags are kept", before, allRows(account, legacy))
        val row = calendarRow(legacy)
        assertEquals("FEATURE: hidden", 0, row.visible)
        assertEquals("FEATURE: read-only", Calendars.CAL_ACCESS_READ, row.access)
        assertEquals("1", row.hiddenVisible)
        assertEquals("SYNC_EVENTS is left as it is", 1, row.syncEvents)
        assertNull("FEATURE: no row is made for a retired calendar the phone does not have",
            LocalCalendar.findByName(account, checkNotNull(provider), LocalCalendar.Factory, withoutRow.uid))
        assertEquals("nothing about its items reaches the server", emptyList<String>(), itemRequests(withRow.uid, since))
        assertTrue("the server copy is unchanged", serverEvent(withRow, itemUid).contains("SUMMARY:$SUMMARY"))
    }

    // ---- fixture ----

    private class Row(val id: Long, val title: String?, val dirty: Long, val deleted: Long)

    /** One provider event row with the columns the sync reads or writes. */
    private data class FullRow(val id: Long, val title: String?, val dirty: Long, val deleted: Long, val syncId: String?,
        val originalId: Long?, val sequence: String?, val etag: String?)

    private data class CalendarRow(val visible: Int, val access: Int, val hiddenVisible: String?, val syncEvents: Int)

    private fun uploadCalendar(name: String, content: String): Collection {
        val colMgr = server.collectionManager
        val calendar = colMgr.create(Constants.ETEBASE_TYPE_CALENDAR, ItemMetadata().apply { this.name = name }, content)
        colMgr.upload(calendar)
        return calendar
    }

    private fun eventMeta(eventUid: String) = ItemMetadata().apply {
        name = eventUid
        mtime = 1_000L
    }

    private fun uploadEvent(calendar: Collection, eventUid: String, summary: String): String {
        val itemMgr = server.collectionManager.getItemManager(calendar)
        val item = itemMgr.create(eventMeta(eventUid), ics(eventUid, summary))
        itemMgr.batch(arrayOf(item))
        return item.uid
    }

    /** Another client switches the marker to retired with a collection update, which moves the root revision. */
    private fun retireElsewhere(calendarUid: String) = markElsewhere(calendarUid, MARKER_RETIRED)

    private fun markElsewhere(calendarUid: String, content: String) {
        val colMgr = server.collectionManager
        val other = colMgr.fetch(calendarUid)
        other.setContent(content)
        colMgr.upload(other)
    }

    private fun changeOnServer(calendar: Collection, itemUid: String, eventUid: String, summary: String) {
        val itemMgr = server.collectionManager.getItemManager(calendar)
        val item = itemMgr.fetch(itemUid)
        item.setContent(ics(eventUid, summary))
        itemMgr.batch(arrayOf(item))
    }

    private fun deleteOnServer(calendar: Collection, itemUid: String) {
        val itemMgr = server.collectionManager.getItemManager(calendar)
        val item = itemMgr.fetch(itemUid)
        item.delete()
        itemMgr.batch(arrayOf(item))
    }

    /** Every request about the items of [calendarUid] since [since]: reads and writes. */
    private fun itemRequests(calendarUid: String, since: Int) = fake.requests.drop(since).filter { it.contains("collection/$calendarUid/item") }

    /** The calendar sync service's own steps before its per-calendar loop: reconcile the provider, pick the calendars. */
    private fun syncList(account: Account): List<LocalCalendar> {
        val provider = checkNotNull(provider)
        val retired = reconcileLocalCalendars(context, provider, account, AccountSettings(context, account))
        return calendarsToSync(account, provider, retired)
    }

    private fun freshListing(): Map<String, Collection> {
        val listed = server.collectionManager.list(Constants.ETEBASE_TYPE_CALENDAR)
        assertTrue("the listing is complete", listed.isDone)
        return listed.data.associateBy { it.uid }
    }

    private fun serverEvent(calendar: Collection, itemUid: String) =
        String(server.collectionManager.getItemManager(calendar).fetch(itemUid).content, Charsets.UTF_8)

    private fun uploadsTo(calendarUid: String, since: Int) = fake.requests.drop(since).filter {
        it.startsWith("POST collection/$calendarUid/item/transaction/") || it.startsWith("POST collection/$calendarUid/item/batch/")
    }

    private fun newAccount(generation: String): Account {
        val account = Account("birthday-boundary-${System.nanoTime()}@example.invalid", App.accountType)
        names += account.name
        check(manager.addAccountExplicitly(account, null, null))
        for (authority in adapterAuthorities) ContentResolver.setIsSyncable(account, authority, 0)
        AccountSettings.setUserData(manager, account, URI(fake.baseUrl), account.name)
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, generation))
        AccountSettings(context, account).etebaseSession = session
        return account
    }

    private fun removeAccount(account: Account) {
        if (account !in manager.getAccountsByType(account.type)) return
        val removed = CountDownLatch(1)
        var confirmed = false
        AndroidCompat.removeAccount(manager, account) {
            confirmed = it
            removed.countDown()
        }
        assertTrue("account removal callback timed out", removed.await(10, TimeUnit.SECONDS))
        assertTrue("account removal was not confirmed", confirmed)
    }

    private fun cache(account: Account) = EtebaseLocalCache.getInstance(context, account.name)

    /** The shared collection refresh, from scratch, as the app runs it. */
    private fun refresh(account: Account, generation: String) {
        val settings = AccountSettings(context, account)
        HttpClient.Builder(context, settings).setForeground(false).build().use {
            CollectionListRefresh.run(context, account, settings, it.okHttpClient, forceRefresh = true, creationId = generation)
        }
    }

    private fun createLocal(account: Account, calendarUid: String): LocalCalendar {
        val provider = checkNotNull(provider)
        val cached = cache(account).let { synchronized(it) { it.collectionGet(server.collectionManager, calendarUid) } }
        LocalCalendar.create(account, provider, cached)
        return checkNotNull(LocalCalendar.findByName(account, provider, LocalCalendar.Factory, calendarUid))
    }

    /** Refresh, local calendar, and a first successful adapter sync that brings the server's events in. */
    private fun syncedLocal(account: Account, generation: String, calendar: Collection): LocalCalendar {
        refresh(account, generation)
        val local = createLocal(account, calendar.uid)
        assertEquals("the first sync succeeds", SyncManager.ProviderOutcome.SUCCESS, sync(account, local))
        return local
    }

    /** The calendar adapter's own sync, as its sync service runs it. */
    private fun sync(account: Account, calendar: LocalCalendar): SyncManager.ProviderOutcome =
        CalendarSyncManager(context, account, AccountSettings(context, account), Bundle(), CalendarContract.AUTHORITY, SyncResult(),
            calendar, fake.baseUrl.toHttpUrl()).use { it.performSync() }

    private fun insertAsCalendarApp(calendar: LocalCalendar, title: String): Long =
        ContentUris.parseId(checkNotNull(context.contentResolver.insert(Events.CONTENT_URI, ContentValues().apply {
            put(Events.CALENDAR_ID, calendar.id)
            put(Events.TITLE, title)
            put(Events.DTSTART, FIRST_INSTANCE)
            put(Events.DTEND, FIRST_INSTANCE + DAY)
            put(Events.ALL_DAY, 1)
            put(Events.EVENT_TIMEZONE, "UTC")
        })))

    /** An exception row of the series [seriesId], written with the given flags as they stand in the provider. */
    private fun insertException(account: Account, calendar: LocalCalendar, seriesId: Long, seriesFileName: String, instance: Long,
        title: String, dirty: Int, deleted: Int): Long =
        ContentUris.parseId(checkNotNull(checkNotNull(provider).insert(asSyncAdapter(Events.CONTENT_URI, account), ContentValues().apply {
            put(Events.CALENDAR_ID, calendar.id)
            put(Events.ORIGINAL_ID, seriesId)
            put(Events.ORIGINAL_SYNC_ID, seriesFileName)
            put(Events.ORIGINAL_INSTANCE_TIME, instance)
            put(Events.ORIGINAL_ALL_DAY, 1)
            put(Events.TITLE, title)
            put(Events.DTSTART, instance)
            put(Events.DTEND, instance + DAY)
            put(Events.ALL_DAY, 1)
            put(Events.EVENT_TIMEZONE, "UTC")
            put(Events.DIRTY, dirty)
            put(Events.DELETED, deleted)
        })))

    /** The calendar row an earlier build wrote for a collection: owned, shown and synced. */
    private fun legacyCalendarRow(account: Account, calendarUid: String): LocalCalendar {
        val provider = checkNotNull(provider)
        provider.insert(asSyncAdapter(Calendars.CONTENT_URI, account), ContentValues().apply {
            put(Calendars.NAME, calendarUid)
            put(Calendars.CALENDAR_DISPLAY_NAME, "Birthdays")
            put(Calendars.ACCOUNT_NAME, account.name)
            put(Calendars.ACCOUNT_TYPE, account.type)
            put(Calendars.OWNER_ACCOUNT, account.name)
            put(Calendars.CALENDAR_COLOR, LocalCalendar.defaultColor)
            put(Calendars.CALENDAR_ACCESS_LEVEL, Calendars.CAL_ACCESS_OWNER)
            put(Calendars.VISIBLE, 1)
            put(Calendars.SYNC_EVENTS, 1)
        })
        return checkNotNull(LocalCalendar.findByName(account, provider, LocalCalendar.Factory, calendarUid))
    }

    /** A downloaded event as an earlier build's sync stored it. */
    private fun legacyEventRow(account: Account, calendar: LocalCalendar, fileName: String): Long =
        ContentUris.parseId(checkNotNull(checkNotNull(provider).insert(asSyncAdapter(Events.CONTENT_URI, account), ContentValues().apply {
            put(Events.CALENDAR_ID, calendar.id)
            put(Events._SYNC_ID, fileName)
            put(Events.UID_2445, EVENT_UID)
            put(Events.TITLE, SUMMARY)
            put(Events.DTSTART, FIRST_INSTANCE)
            put(Events.DTEND, FIRST_INSTANCE + DAY)
            put(Events.ALL_DAY, 1)
            put(Events.EVENT_TIMEZONE, "UTC")
            put(Events.DIRTY, 0)
        })))

    private fun setVisibleAsCalendarApp(calendar: LocalCalendar, visible: Int) = assertEquals(1, context.contentResolver.update(
        ContentUris.withAppendedId(Calendars.CONTENT_URI, calendar.id), ContentValues().apply { put(Calendars.VISIBLE, visible) }, null, null))

    private fun calendarRow(calendar: LocalCalendar): CalendarRow =
        checkNotNull(checkNotNull(provider).query(ContentUris.withAppendedId(Calendars.CONTENT_URI, calendar.id),
            arrayOf(Calendars.VISIBLE, Calendars.CALENDAR_ACCESS_LEVEL, LocalCalendar.COLUMN_HIDDEN_VISIBLE, Calendars.SYNC_EVENTS),
            null, null, null)).use {
            check(it.moveToFirst()) { "the calendar row exists" }
            CalendarRow(it.getInt(0), it.getInt(1), it.getString(2), it.getInt(3))
        }

    /** Every event row of [calendar], exceptions and deleted rows included, read as the sync adapter. */
    private fun allRows(account: Account, calendar: LocalCalendar): List<FullRow> =
        checkNotNull(checkNotNull(provider).query(asSyncAdapter(Events.CONTENT_URI, account),
            arrayOf(Events._ID, Events.TITLE, Events.DIRTY, Events.DELETED, Events._SYNC_ID, Events.ORIGINAL_ID, Events.SYNC_DATA3, Events.SYNC_DATA1),
            "${Events.CALENDAR_ID}=?", arrayOf(calendar.id.toString()), "${Events._ID} ASC")).use {
            val rows = mutableListOf<FullRow>()
            while (it.moveToNext())
                rows += FullRow(it.getLong(0), it.getString(1), it.getLong(2), it.getLong(3), it.getString(4),
                    if (it.isNull(5)) null else it.getLong(5), it.getString(6), it.getString(7))
            rows
        }

    /** An edit through the plain provider URI, as a calendar app makes it (not as the sync adapter). */
    private fun editAsCalendarApp(eventId: Long, title: String) = context.contentResolver.update(
        ContentUris.withAppendedId(Events.CONTENT_URI, eventId), ContentValues().apply { put(Events.TITLE, title) }, null, null)

    private fun accessLevel(calendar: LocalCalendar): Int =
        checkNotNull(checkNotNull(provider).query(ContentUris.withAppendedId(Calendars.CONTENT_URI, calendar.id),
            arrayOf(Calendars.CALENDAR_ACCESS_LEVEL), null, null, null)).use {
            check(it.moveToFirst()) { "the calendar row exists" }
            it.getInt(0)
        }

    /** The event row for [fileName], deleted rows included, read as the sync adapter so nothing is hidden. */
    private fun eventRow(account: Account, calendar: LocalCalendar, fileName: String): Row? =
        checkNotNull(checkNotNull(provider).query(asSyncAdapter(Events.CONTENT_URI, account),
            arrayOf(Events._ID, Events.TITLE, Events.DIRTY, Events.DELETED),
            "${Events.CALENDAR_ID}=? AND ${Events._SYNC_ID}=?", arrayOf(calendar.id.toString(), fileName), null)).use {
            check(it.count <= 1) { "one row per event file name" }
            if (it.moveToFirst()) Row(it.getLong(0), it.getString(1), it.getLong(2), it.getLong(3)) else null
        }

    private fun asSyncAdapter(uri: Uri, account: Account): Uri = uri.buildUpon()
        .appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
        .appendQueryParameter(Calendars.ACCOUNT_NAME, account.name)
        .appendQueryParameter(Calendars.ACCOUNT_TYPE, account.type)
        .build()

    companion object {
        /** The shared-v1 marker bytes (`contracts/birthday-calendar/v1-vectors.json`, marker vectors 1 and 2). */
        private const val MARKER_ACTIVE = "{\"type\":\"silentsuite.birthdays\",\"v\":1,\"state\":\"active\"}"
        private const val MARKER_RETIRED = "{\"type\":\"silentsuite.birthdays\",\"v\":1,\"state\":\"retired\"}"

        /** Identity vector 1 and 2 UIDs; the event texts are fixtures, not generator output. */
        private const val EVENT_UID = "ss-bday1-c8970a5b3457981540f4ee428f84a1f4"
        private const val OTHER_EVENT_UID = "ss-bday1-1615be37fbc2437021b9d4f73fdac5e2"
        private const val SUMMARY = "🎂 Ada Lovelace"
        private const val OTHER_SUMMARY = "🎂 Lee"
        private const val EDITED = "Edited by a calendar app"
        /** A record that is not a generated birthday, as an earlier client could store in the calendar. */
        private const val LEGACY_EVENT_UID = "legacy-dentist-1"
        private const val LEGACY_SUMMARY = "Dentist"

        /** Two yearly instances of the fixture series (10 December 1973 and 1974, UTC midnight). */
        private const val FIRST_INSTANCE = 124_329_600_000L
        private const val DAY = 86_400_000L
        private const val SECOND_INSTANCE = FIRST_INSTANCE + 365 * DAY

        private fun ics(uid: String, summary: String) =
            "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//SilentSuite//Birthdays v1//EN\r\nBEGIN:VEVENT\r\nUID:$uid\r\n" +
                "DTSTAMP:19720101T000000Z\r\nDTSTART;VALUE=DATE:19721210\r\nDTEND;VALUE=DATE:19721211\r\nRRULE:FREQ=YEARLY\r\n" +
                "SUMMARY:$summary\r\nTRANSP:TRANSPARENT\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"

        private val username = "birthday-boundary-${System.nanoTime()}"

        /** One Etebase signup for the whole class; the session works against any stand-in server. */
        private val session: String by lazy {
            val fake = FakeEtebaseServer()
            val client = Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl)
            com.etebase.client.Account.signup(client, User(username, "birthday-boundary@example.invalid"), "stand-in-server-only").save(null)
        }
    }
}
