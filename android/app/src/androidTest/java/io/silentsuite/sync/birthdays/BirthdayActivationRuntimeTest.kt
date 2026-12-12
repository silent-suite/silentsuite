package io.silentsuite.sync.birthdays

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentResolver
import android.content.Context
import android.os.Bundle
import android.os.SystemClock
import android.provider.CalendarContract
import android.view.Menu
import android.widget.EditText
import android.widget.TextView
import androidx.appcompat.view.menu.MenuBuilder
import androidx.fragment.app.Fragment
import androidx.fragment.app.FragmentManager
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ViewModelProvider
import androidx.preference.Preference
import androidx.preference.SwitchPreferenceCompat
import androidx.test.core.app.ActivityScenario
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.assertion.ViewAssertions.matches
import androidx.test.espresso.matcher.ViewMatchers.isDisplayed
import androidx.test.espresso.matcher.ViewMatchers.withText
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import at.bitfire.ical4android.TaskProvider
import com.etebase.client.Client
import com.etebase.client.Collection
import com.etebase.client.CollectionAccessLevel
import com.etebase.client.CollectionManager
import com.etebase.client.FetchOptions
import com.etebase.client.Item
import com.etebase.client.ItemMetadata
import com.etebase.client.User
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.Constants
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.notes.FakeEtebaseServer
import io.silentsuite.sync.syncadapter.CollectionListRefresh
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.ContactsWrite
import io.silentsuite.sync.syncadapter.requestSyncDispatchOverride
import io.silentsuite.sync.syncadapter.syncMainIdentity
import io.silentsuite.sync.ui.AccountActivity
import io.silentsuite.sync.ui.AppSettingsActivity
import io.silentsuite.sync.ui.etebase.AddMemberFragment
import io.silentsuite.sync.ui.etebase.CollectionActivity
import io.silentsuite.sync.ui.etebase.CollectionLifecycleIdentity
import io.silentsuite.sync.ui.etebase.CollectionViewModel
import io.silentsuite.sync.ui.etebase.EditCollectionFragment
import io.silentsuite.sync.ui.etebase.LoadingViewModel
import io.silentsuite.sync.ui.etebase.MemberActionViewModel
import io.silentsuite.sync.ui.etebase.ViewCollectionFragment
import io.silentsuite.sync.ui.etebase.runtimeFixtureOverride
import io.silentsuite.sync.utils.AndroidCompat
import androidx.appcompat.widget.Toolbar
import io.silentsuite.sync.R
import io.silentsuite.sync.billing.BillingManager
import io.silentsuite.sync.ui.settings.SettingsCategory
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import okhttp3.OkHttpClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.net.URI
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * The Android Birthdays switch, end to end: the real account Settings switch and its listener (the only
 * control; the dashboard's Calendars menu offers none), the account's real stored session and the pinned SDK
 * against the in-process [FakeEtebaseServer]. Server state is seeded and read back through the SDK.
 */
@RunWith(AndroidJUnit4::class)
class BirthdayActivationRuntimeTest {
    @get:Rule
    val permissions: GrantPermissionRule = GrantPermissionRule.grant(
        Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS,
        Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR,
    )

    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val manager = AccountManager.get(context)
    private val fake = FakeEtebaseServer()
    private val syncRequests = CopyOnWriteArrayList<Account>()
    /** The exact account and generation the current account fixture owns; set by [withActivationAccount]. */
    private var activationIdentity: Pair<Account, String>? = null

    private val server by lazy {
        com.etebase.client.Account.restore(Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl), session, null)
    }

    @Test fun turningOnInSettingsCreatesOnePrivateMarkedCalendarFilledFromContacts() {
        val colMgr = server.collectionManager
        val book = collection(colMgr, Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Contacts", "")
        val contact = uploadItem(book, "contact-alex", VCARD)
        val ordinary = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", "")
        fake.setMembers(ordinary.uid, listOf(username to ADMIN))
        uploadItem(ordinary, "ordinary-dentist", ORDINARY_ICS)
        val shared = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)
        fake.setMembers(shared.uid, listOf(OTHER_MEMBER to ADMIN, username to READ_WRITE))
        uploadItem(shared, "shared-dentist", ORDINARY_ICS)
        uploadItem(shared, "shared-generated", GENERATED_ICS)
        // Received from its owner: this user may write but is not Admin, so C3 rejects it on access alone.
        fake.setAccessLevel(shared.uid, READ_WRITE)
        // Preconditions, read fresh through the SDK: the role the run will see (as BirthdayReconciliationRuntimeTest).
        val listedCalendars = colMgr.list(Constants.ETEBASE_TYPE_CALENDAR)
        assertTrue("PREREQUISITE: the calendar listing is complete", listedCalendars.isDone)
        assertEquals("PREREQUISITE: the received calendar is listed as ReadWrite for this user", CollectionAccessLevel.ReadWrite,
            listedCalendars.data.single { it.uid == shared.uid }.accessLevel)
        assertEquals("PREREQUISITE: the received calendar is fetched as ReadWrite for this user", CollectionAccessLevel.ReadWrite,
            colMgr.fetch(shared.uid).accessLevel)
        val seeded = fake.collectionUids()
        val held = mapOf("address book" to book.uid, "ordinary calendar named Birthdays" to ordinary.uid,
            "received read-write active calendar" to shared.uid).mapValues { (_, uid) -> uid to state(colMgr, uid) }
        val birthday = BirthdayCalendar.birthdayOf(VCARD)
        assertNotNull("PREREQUISITE: the fixture contact has a birthday", birthday)
        val expectedUid = BirthdayCalendar.eventUid(book.uid, contact.uid)
        val expectedIcs = BirthdayCalendar.eventIcs(BirthdayCalendar.BirthdayEvent(expectedUid, birthday!!.name, birthday.month, birthday.day))
        val known = seeded.joinToString("|") { Regex.escape(it) }

        withActivationSettings(seeded) { settings ->
            awaitSwitch(settings, on = false, "PREREQUISITE: the switch reads off: no calendar qualifies")
            val newCalendarMembers = fake.hold("GET", Regex("collection/(?!($known)/)[^/]+/member/"))
            val since = fake.uploadDeps.size
            tapSwitch(settings, on = true)
            assertTrue("FEATURE_ACTIVATION: turning on verifies a new calendar's members before filling it",
                newCalendarMembers.arrivesWithin(60_000))
            val created = MEMBER_PATH.find(newCalendarMembers.request!!)!!.groupValues[1]
            assertTrue("FEATURE_ACTIVATION: the verified calendar is a newly created one", created !in seeded && created in fake.collectionUids())
            assertTrue("nothing is written into it before its members are verified", fake.itemUids(created).isEmpty())
            assertBusy(settings)
            // The server lists a collection's creator as its only, Admin, member.
            fake.setMembers(created, listOf(username to ADMIN))
            newCalendarMembers.release()
            awaitSwitch(settings, on = true, "FEATURE_SETTINGS_SWITCH: the switch to read on after the turn-on")

            assertEquals("FEATURE_ACTIVATION: exactly one calendar is created", seeded + created, fake.collectionUids())
            val fresh = colMgr.fetch(created)
            assertFalse(fresh.isDeleted)
            assertEquals("it is a calendar", Constants.ETEBASE_TYPE_CALENDAR, fresh.collectionType)
            assertEquals("FEATURE_ACTIVATION: it carries the active marker", MARKER_ACTIVE, String(fresh.content, Charsets.UTF_8))
            val itemMgr = colMgr.getItemManager(fresh)
            val live = fake.itemUids(created).map { itemMgr.fetch(it) }.filter { !it.isDeleted }
            assertEquals("FEATURE_ACTIVATION: it holds exactly the contact's generated birthday", listOf(expectedIcs),
                live.map { String(it.content, Charsets.UTF_8) })
            assertTrue("FEATURE_ACTIVATION: written fenced on the new calendar's root", listOf(created) in fake.uploadDeps.drop(since))
            for ((label, entry) in held) assertEquals("the $label is unchanged", entry.second, state(colMgr, entry.first))
        }
    }

    @Test fun turningOffInSettingsRetiresEveryQualifyingCalendarAndRemovesOnlyGeneratedEvents() {
        val colMgr = server.collectionManager
        val qualifying = (1..2).map { collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE) }
        val generated = HashMap<String, Item>()
        val ordinaryBefore = HashMap<String, Pair<String, ItemState>>()
        for (calendar in qualifying) {
            fake.setMembers(calendar.uid, listOf(username to ADMIN))
            generated[calendar.uid] = uploadItem(calendar, "generated", GENERATED_ICS)
            val ordinary = uploadItem(calendar, "ordinary-dentist", ORDINARY_ICS)
            ordinaryBefore[calendar.uid] = ordinary.uid to state(colMgr, calendar.uid).items.getValue(ordinary.uid)
        }
        val shared = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)
        fake.setMembers(shared.uid, listOf(username to ADMIN, OTHER_MEMBER to ADMIN))
        uploadItem(shared, "shared-dentist", ORDINARY_ICS)
        uploadItem(shared, "shared-generated", GENERATED_ICS)
        val sharedBefore = state(colMgr, shared.uid)
        val rootsBefore = qualifying.associate { it.uid to colMgr.fetch(it.uid).etag }
        val seeded = fake.collectionUids()
        val alternatives = qualifying.joinToString("|") { Regex.escape(it.uid) }

        withActivationSettings(seeded) { settings ->
            awaitSwitch(settings, on = true, "PREREQUISITE: the switch reads on: this user's own calendars qualify")
            // Armed after the screen's own state check, which lists the same members.
            val verify = fake.hold("GET", Regex("collection/($alternatives)/member/"))
            val since = fake.uploadDeps.size
            tapSwitch(settings, on = false)
            assertTrue("FEATURE_ACTIVATION: turning off verifies a qualifying calendar's members", verify.arrivesWithin(60_000))
            assertEquals("nothing is written before the members are verified", since, fake.uploadDeps.size)
            assertBusy(settings)
            verify.release()
            awaitSwitch(settings, on = false, "FEATURE_SETTINGS_SWITCH: the switch to read off after the turn-off")

            for (calendar in qualifying) {
                val fresh = colMgr.fetch(calendar.uid)
                assertFalse("FEATURE_ACTIVATION: a turned-off calendar is kept", fresh.isDeleted)
                assertEquals("FEATURE_ACTIVATION: every qualifying calendar is retired", MARKER_RETIRED, String(fresh.content, Charsets.UTF_8))
                assertNotEquals("its root moved", rootsBefore.getValue(calendar.uid), fresh.etag)
                val itemMgr = colMgr.getItemManager(fresh)
                assertTrue("FEATURE_ACTIVATION: its generated event is removed", itemMgr.fetch(generated.getValue(calendar.uid).uid).isDeleted)
                val (ordinaryUid, before) = ordinaryBefore.getValue(calendar.uid)
                assertEquals("its ordinary event and metadata are unchanged", before, state(colMgr, calendar.uid).items.getValue(ordinaryUid))
                assertTrue("FEATURE_ACTIVATION: its cleanup is fenced on its root", listOf(calendar.uid) in fake.uploadDeps.drop(since))
            }
            assertEquals("the extra-member active calendar is untouched", sharedBefore, state(colMgr, shared.uid))
            assertEquals("no calendar is created or removed", seeded, fake.collectionUids())
        }
    }

    @Test fun turningOnAfterARecentCollectionRefreshPublishesTheNewCalendarToTheDashboard() {
        val colMgr = server.collectionManager
        val book = collection(colMgr, Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Contacts", "")
        val contact = uploadItem(book, "contact-alex", VCARD)
        val shared = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)
        fake.setMembers(shared.uid, listOf(OTHER_MEMBER to ADMIN, username to READ_WRITE))
        uploadItem(shared, "shared-dentist", ORDINARY_ICS)
        // Received from its owner: this user may write but is not Admin, so C3 rejects it on access alone.
        fake.setAccessLevel(shared.uid, READ_WRITE)
        // Preconditions, read fresh through the SDK: the role the run will see (as BirthdayReconciliationRuntimeTest).
        val listedCalendars = colMgr.list(Constants.ETEBASE_TYPE_CALENDAR)
        assertTrue("PREREQUISITE: the calendar listing is complete", listedCalendars.isDone)
        assertEquals("PREREQUISITE: the received calendar is listed as ReadWrite for this user", CollectionAccessLevel.ReadWrite,
            listedCalendars.data.single { it.uid == shared.uid }.accessLevel)
        assertEquals("PREREQUISITE: the received calendar is fetched as ReadWrite for this user", CollectionAccessLevel.ReadWrite,
            colMgr.fetch(shared.uid).accessLevel)
        val seeded = fake.collectionUids()
        val birthday = BirthdayCalendar.birthdayOf(VCARD)
        assertNotNull("PREREQUISITE: the fixture contact has a birthday", birthday)
        val expectedUid = BirthdayCalendar.eventUid(book.uid, contact.uid)
        val expectedIcs = BirthdayCalendar.eventIcs(BirthdayCalendar.BirthdayEvent(expectedUid, birthday!!.name, birthday.month, birthday.day))
        val known = seeded.joinToString("|") { Regex.escape(it) }

        withActivationAccount(seeded) {
            val (account, generation) = checkNotNull(activationIdentity)
            val fetchKey = "${account.name}\u0000$generation"
            var created = ""
            withSettings { settings ->
                awaitSwitch(settings, on = false, "PREREQUISITE: the switch reads off: no calendar qualifies")
                val newCalendarMembers = fake.hold("GET", Regex("collection/(?!($known)/)[^/]+/member/"))
                val since = fake.uploadDeps.size
                tapSwitch(settings, on = true)
                assertTrue("FEATURE_ACTIVATION: turning on verifies a new calendar's members before filling it",
                    newCalendarMembers.arrivesWithin(60_000))
                created = MEMBER_PATH.find(newCalendarMembers.request!!)!!.groupValues[1]
                assertTrue("FEATURE_ACTIVATION: the verified calendar is a newly created one", created !in seeded && created in fake.collectionUids())
                assertBusy(settings)
                assertFalse("PREREQUISITE: the new calendar is not in this account's cache yet", created in cachedCalendarUids(account, colMgr))

                // While the action is parked after its create and before its fill: this exact generation has just
                // finished a full collection-list refresh, as CollectionListRefresh.run leaves it.
                assertTrue("PREREQUISITE: the discovery-complete key is written",
                    AccountSettings.writeCollectionListTypes(manager, account, CollectionListRefresh.discoveryTypesKey))
                assertEquals("PREREQUISITE: the discovery-complete key reads back", CollectionListRefresh.discoveryTypesKey,
                    AccountSettings.collectionListTypes(manager, account))
                val recentFetch = System.currentTimeMillis()
                CollectionListRefresh.collectionLastFetchMap[fetchKey] = recentFetch
                // A normal, non-forced refresh of this generation now skips: it sends nothing, caches nothing and leaves
                // the entry. The action is parked, so no other request can arrive meanwhile.
                val requestsBefore = fake.requests.size
                CollectionListRefresh.run(context, account, AccountSettings(context, account),
                    OkHttpClient.Builder().addInterceptor(fake).build(), false, generation)
                assertEquals("PREREQUISITE: a normal refresh of this generation is skipped now", requestsBefore, fake.requests.size)
                assertEquals("PREREQUISITE: the skipped refresh leaves the recent-fetch entry", recentFetch,
                    CollectionListRefresh.collectionLastFetchMap[fetchKey])
                assertFalse("PREREQUISITE: the skipped refresh caches nothing", created in cachedCalendarUids(account, colMgr))

                // The server lists a collection's creator as its only, Admin, member.
                fake.setMembers(created, listOf(username to ADMIN))
                newCalendarMembers.release()
                awaitSwitch(settings, on = true, "FEATURE_SETTINGS_SWITCH: the switch to read on after the turn-on")

                // The server side succeeded before the cache is looked at.
                assertEquals("FEATURE_ACTIVATION: exactly one calendar is created", seeded + created, fake.collectionUids())
                val fresh = colMgr.fetch(created)
                assertFalse(fresh.isDeleted)
                assertEquals("FEATURE_ACTIVATION: it carries the active marker", MARKER_ACTIVE, String(fresh.content, Charsets.UTF_8))
                val itemMgr = colMgr.getItemManager(fresh)
                val live = fake.itemUids(created).map { itemMgr.fetch(it) }.filter { !it.isDeleted }
                assertEquals("FEATURE_ACTIVATION: it holds exactly the contact's generated birthday", listOf(expectedIcs),
                    live.map { String(it.content, Charsets.UTF_8) })
                assertTrue("FEATURE_ACTIVATION: written fenced on the new calendar's root", listOf(created) in fake.uploadDeps.drop(since))

                val entryUnchanged = CollectionListRefresh.collectionLastFetchMap[fetchKey] == recentFetch
                assertTrue("FEATURE_ACTIVATION_CACHE: the new calendar is published in this account's cache after the turn-on " +
                    "[recentFetchEntryUnchanged=$entryUnchanged]", created in cachedCalendarUids(account, colMgr))
            }
            // Back on the dashboard, which loads its Calendars list from this account's cache.
            withDashboard { dashboard ->
                waitUntil("FEATURE_ACTIVATION_CACHE: the dashboard to list the new calendar") { created in dashboardCalendarUids(dashboard) }
            }
        }
    }

    /**
     * C5: a turn-off whose cleanup did not finish leaves the calendar retired, so the switch reads off; the leftover
     * generated event is not touched by passive maintenance (C4), and the next explicit turn-on removes it.
     */
    @Test fun turningOnAgainAfterAnUnfinishedTurnOffRemovesTheRemainingGeneratedEvents() {
        val colMgr = server.collectionManager
        val calendar = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)
        fake.setMembers(calendar.uid, listOf(username to ADMIN))
        val generatedItem = uploadItem(calendar, "generated", GENERATED_ICS)
        val ordinary = uploadItem(calendar, "ordinary-dentist", ORDINARY_ICS)
        val ordinaryBefore = state(colMgr, calendar.uid).items.getValue(ordinary.uid)
        val activeRoot = colMgr.fetch(calendar.uid).etag
        val seeded = fake.collectionUids()
        val writes = Regex("collection/${Regex.escape(calendar.uid)}/item/(batch|transaction)/")
        val known = seeded.joinToString("|") { Regex.escape(it) }

        withActivationSettings(seeded) { settings ->
            val (account, generation) = checkNotNull(activationIdentity)
            awaitSwitch(settings, on = true, "PREREQUISITE: the switch reads on")
            // The retirement (the calendar's own root-item transaction) passes; the cleanup after it is parked.
            val cleanup = fake.hold("POST", writes, skip = 1)
            assertEquals("PREREQUISITE: no scripted answer is armed", 0, fake.pendingAnswers())
            val since = fake.uploadDeps.size
            tapSwitch(settings, on = false)
            assertTrue("PREREQUISITE: the turn-off reaches the cleanup of the retired calendar", cleanup.arrivesWithin(60_000))
            val retired = colMgr.fetch(calendar.uid)
            assertEquals("PREREQUISITE: the calendar is retired before its cleanup", MARKER_RETIRED, String(retired.content, Charsets.UTF_8))
            assertNotEquals("PREREQUISITE: the retirement moved the root", activeRoot, retired.etag)
            assertFalse("PREREQUISITE: its generated event is still there", colMgr.getItemManager(retired).fetch(generatedItem.uid).isDeleted)
            assertBusy(settings)
            try {
                // Only the parked cleanup of this calendar is answered with a server error, and it is not applied.
                fake.answer("POST", writes, 500)
                cleanup.release()
                awaitSwitch(settings, on = false, "FEATURE_SETTINGS_SWITCH: the switch to read off after the unfinished turn-off")
                assertEquals("PREREQUISITE: the armed failure was consumed by that cleanup", 0, fake.pendingAnswers())
            } finally {
                fake.clearAnswers()
            }
            assertNull("FEATURE_SETTINGS_SWITCH: the state read matches the one asked for, so no error is shown", switchState(settings).summary)
            val afterFirst = colMgr.fetch(calendar.uid)
            assertEquals("PREREQUISITE: the calendar stays retired", MARKER_RETIRED, String(afterFirst.content, Charsets.UTF_8))
            assertEquals("PREREQUISITE: the failed cleanup changed no root", retired.etag, afterFirst.etag)
            assertFalse("PREREQUISITE: the failed cleanup left the generated event",
                colMgr.getItemManager(afterFirst).fetch(generatedItem.uid).isDeleted)
            assertFalse("PREREQUISITE: no fenced cleanup was routed", listOf(calendar.uid) in fake.uploadDeps.drop(since))
            assertEquals("PREREQUISITE: the ordinary event and metadata are unchanged", ordinaryBefore,
                state(colMgr, calendar.uid).items.getValue(ordinary.uid))
            assertEquals("PREREQUISITE: no calendar is created or removed", seeded, fake.collectionUids())

            // C4: passive maintenance never cleans up without a qualifying active calendar.
            val passive = fake.uploadDeps.size
            BirthdayMaintenance.run(context, account, SyncStatusStore(context).identity(account, generation), "address-book sync")
            assertEquals("FEATURE_PASSIVE_GATE: a passive run writes nothing while only a retired calendar is left", passive, fake.uploadDeps.size)
            assertFalse("FEATURE_PASSIVE_GATE: the leftover generated event stays after a passive run",
                colMgr.getItemManager(colMgr.fetch(calendar.uid)).fetch(generatedItem.uid).isDeleted)

            // The next explicit turn-on, with every route answering normally.
            val newCalendarMembers = fake.hold("GET", Regex("collection/(?!($known)/)[^/]+/member/"))
            val again = fake.uploadDeps.size
            tapSwitch(settings, on = true)
            assertTrue("PREREQUISITE: the turn-on verifies its new calendar's members", newCalendarMembers.arrivesWithin(60_000))
            val created = MEMBER_PATH.find(newCalendarMembers.request!!)!!.groupValues[1]
            assertBusy(settings)
            fake.setMembers(created, listOf(username to ADMIN))
            newCalendarMembers.release()
            awaitSwitch(settings, on = true, "the switch to read on after the turn-on")

            val after = colMgr.fetch(calendar.uid)
            assertFalse("the retired calendar is kept", after.isDeleted)
            assertEquals("it stays retired", MARKER_RETIRED, String(after.content, Charsets.UTF_8))
            assertEquals("exactly one calendar is created", seeded + created, fake.collectionUids())
            assertEquals("the ordinary event and metadata are unchanged", ordinaryBefore,
                state(colMgr, calendar.uid).items.getValue(ordinary.uid))
            assertTrue("FEATURE_ACTIVATION_RETRY: the turn-on removes the retired calendar's remaining generated event",
                colMgr.getItemManager(after).fetch(generatedItem.uid).isDeleted)
            assertTrue("FEATURE_ACTIVATION_RETRY: that cleanup is fenced on the retired calendar's current root",
                listOf(calendar.uid) in fake.uploadDeps.drop(again))
            assertEquals("the retired calendar itself is not updated again", afterFirst.etag, after.etag)
        }
    }

    /**
     * The real Settings switch (C5, C7): disabled while its read-only state check runs, then showing the server's state;
     * a change never flips it before the server answers; a turn that fails and leaves another state shows one short error
     * as its summary, and the next change that succeeds clears it. Nothing is written by opening the screen.
     */
    @Test fun theSettingsSwitchShowsTheServerStateAndAFailedChangeInline() {
        val colMgr = server.collectionManager
        val book = collection(colMgr, Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Contacts", "")
        uploadItem(book, "contact-alex", VCARD)
        val calendar = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)
        fake.setMembers(calendar.uid, listOf(username to ADMIN))
        uploadItem(calendar, "ordinary-dentist", ORDINARY_ICS)
        val seeded = fake.collectionUids()
        val known = seeded.joinToString("|") { Regex.escape(it) }
        val error = context.getString(R.string.settings_birthdays_failed)
        // The screen's own state check lists this calendar's members; it is parked there.
        val check = fake.hold("GET", Regex("collection/${Regex.escape(calendar.uid)}/member/"))

        withActivationAccount(seeded) {
            val (account, _) = checkNotNull(activationIdentity)
            // An existing install that had the retired per-account opt-in stored as off: the marker decides, and the
            // stored value is never read, migrated or cleared.
            manager.setUserData(account, LEGACY_BIRTHDAYS_FLAG, "false")
            val uploads = fake.uploadDeps.size
            val requests = fake.requests.size
            withSettings(settled = false) { settings ->
                assertTrue("PREREQUISITE: the screen's state check reaches the member list", check.arrivesWithin(60_000))
                switchState(settings).let {
                    assertFalse("FEATURE_SETTINGS_SWITCH: the switch is disabled while the state is unknown", it.enabled)
                    assertFalse("FEATURE_SETTINGS_SWITCH: an unknown state is not shown as on", it.checked)
                    assertNull("FEATURE_SETTINGS_SWITCH: the switch has no summary", it.summary)
                }
                check.release()
                awaitSwitch(settings, on = true, "FEATURE_SETTINGS_SWITCH: the switch to show the checked state")
                assertEquals("FEATURE_SETTINGS_SWITCH: opening the screen writes nothing", uploads, fake.uploadDeps.size)
                assertTrue("FEATURE_SETTINGS_SWITCH: opening the screen creates nothing",
                    fake.requests.drop(requests).none { it.substringBefore('?') == "POST collection/" })

                // Off, as the server then says.
                tapSwitch(settings, on = false)
                awaitSwitch(settings, on = false, "FEATURE_SETTINGS_SWITCH: the switch to read off after the turn-off")
                assertEquals("the calendar is retired", MARKER_RETIRED, String(colMgr.fetch(calendar.uid).content, Charsets.UTF_8))
                assertNull("no error after a turn that reached the state asked for", switchState(settings).summary)

                // On, but the create is answered with a server error and not applied: the switch reads off again.
                try {
                    fake.answer("POST", Regex("collection/"), 500)
                    tapSwitch(settings, on = true)
                    awaitSwitch(settings, on = false, "FEATURE_SETTINGS_SWITCH: the switch to read off after the failed turn-on")
                    assertEquals("PREREQUISITE: the armed failure was consumed by the create", 0, fake.pendingAnswers())
                } finally {
                    fake.clearAnswers()
                }
                assertEquals("FEATURE_SETTINGS_SWITCH: the failed change shows the short error inline", error, switchState(settings).summary)
                assertEquals("no calendar was created", seeded, fake.collectionUids())

                // On again, answered normally: the error goes with the next state read.
                val newCalendarMembers = fake.hold("GET", Regex("collection/(?!($known)/)[^/]+/member/"))
                tapSwitch(settings, on = true)
                assertTrue("PREREQUISITE: the turn-on verifies its new calendar's members", newCalendarMembers.arrivesWithin(60_000))
                assertEquals("FEATURE_SETTINGS_SWITCH: the error stays while the change runs", error, switchState(settings).summary)
                val created = MEMBER_PATH.find(newCalendarMembers.request!!)!!.groupValues[1]
                fake.setMembers(created, listOf(username to ADMIN))
                newCalendarMembers.release()
                awaitSwitch(settings, on = true, "FEATURE_SETTINGS_SWITCH: the switch to read on after the turn-on")
                assertNull("FEATURE_SETTINGS_SWITCH: a known state clears the error", switchState(settings).summary)
            }
            assertEquals("the retired opt-in value is left as stored", "false", manager.getUserData(account, LEGACY_BIRTHDAYS_FLAG))
        }
    }

    @Test fun pausedContactsLeavesBirthdaysCheckedAndLinksToTheSameAccount() {
        val colMgr = server.collectionManager
        val calendar = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)
        fake.setMembers(calendar.uid, listOf(username to ADMIN))
        withActivationAccount(fake.collectionUids()) {
            val (account, generation) = checkNotNull(activationIdentity)
            val policy = SystemSyncPolicy(context)
            val contacts = SystemSyncPolicy.Type.CONTACTS
            policy.setMode(account, generation, contacts, SystemSyncPolicy.Mode.WEB_ONLY)
            waitUntil("Contacts pause settles") {
                policy.reconcile(account, generation, contacts) == SystemSyncPolicy.Result.APPLIED
            }
            val uploads = fake.uploadDeps.size
            withSettings { settings ->
                assertBirthdaysBlocked(settings, R.string.settings_birthdays_contacts_paused, checked = true)
                assertEquals(MARKER_ACTIVE, String(colMgr.fetch(calendar.uid).content, Charsets.UTF_8))
                assertEquals(uploads, fake.uploadDeps.size)
                openContacts(settings)
                policy.setMode(account, generation, contacts, SystemSyncPolicy.Mode.BOTH)
                waitUntil("Contacts enablement settles") {
                    policy.reconcile(account, generation, contacts) == SystemSyncPolicy.Result.APPLIED
                }
                waitUntil("Birthdays rechecks Contacts on the same screen") { switchState(settings).enabled }
                tapSwitch(settings, on = false)
                awaitSwitch(settings, on = false, "Birthdays turns off after Contacts settles")
                assertEquals(MARKER_RETIRED, String(colMgr.fetch(calendar.uid).content, Charsets.UTF_8))
            }
        }
    }

    @Test fun enablingContactsLeavesBirthdaysUncheckedUntilTheTransitionSettles() {
        val colMgr = server.collectionManager
        val calendar = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_RETIRED)
        fake.setMembers(calendar.uid, listOf(username to ADMIN))
        withActivationAccount(fake.collectionUids()) {
            val (account, generation) = checkNotNull(activationIdentity)
            val policy = SystemSyncPolicy(context)
            val contacts = SystemSyncPolicy.Type.CONTACTS
            val previousPermission = SystemSyncPolicy.permissionGrantedForTesting
            SystemSyncPolicy.permissionGrantedForTesting = { false }
            try {
                policy.setMode(account, generation, contacts, SystemSyncPolicy.Mode.WEB_ONLY)
                waitUntil("Contacts pause settles") {
                    policy.reconcile(account, generation, contacts) == SystemSyncPolicy.Result.APPLIED
                }
                assertEquals(SystemSyncPolicy.Result.WAITING,
                    policy.setMode(account, generation, contacts, SystemSyncPolicy.Mode.BOTH))
                val uploads = fake.uploadDeps.size
                withSettings { settings ->
                    assertBirthdaysBlocked(settings, R.string.settings_birthdays_contacts_enabling, checked = false)
                    assertEquals(MARKER_RETIRED, String(colMgr.fetch(calendar.uid).content, Charsets.UTF_8))
                    assertEquals(uploads, fake.uploadDeps.size)
                    openContacts(settings)
                    waitUntil("Birthdays still shows Contacts enabling") {
                        switchState(settings).summary == context.getString(R.string.settings_birthdays_contacts_enabling)
                    }

                    SystemSyncPolicy.permissionGrantedForTesting = { true }
                    waitUntil("Contacts enablement settles") {
                        policy.reconcile(account, generation, contacts) == SystemSyncPolicy.Result.APPLIED
                    }
                    waitUntil("Birthdays refreshes on the visible screen") { switchState(settings).enabled }
                    assertFalse(switchState(settings).checked)
                    assertNull(switchState(settings).summary)
                }
            } finally {
                SystemSyncPolicy.permissionGrantedForTesting = previousPermission
            }
        }
    }

    private fun assertBirthdaysBlocked(settings: ActivityScenario<AppSettingsActivity>, reason: Int, checked: Boolean) {
        waitUntil("Birthdays reads the Contacts blocker") {
            switchState(settings).summary == context.getString(reason)
        }
        settings.onActivity { activity ->
            val switch = birthdaysSwitch(activity)
            assertFalse(switch.isEnabled)
            assertEquals(checked, switch.isChecked)
            switch.performClick()
            assertEquals(checked, switch.isChecked)
            assertFalse(settingsCategory(activity).birthdaysBusy)
        }
    }

    private fun openContacts(settings: ActivityScenario<AppSettingsActivity>) {
        val (account, generation) = checkNotNull(activationIdentity)
        settings.onActivity { activity ->
            val link = checkNotNull(settingsCategory(activity).findPreference<Preference>("open_birthdays_contacts_sync"))
            assertTrue(link.isVisible)
            assertEquals(activity.getString(R.string.settings_birthdays_open_contacts), link.title)
            link.performClick()
            assertEquals(SettingsCategory.SYNC, settingsCategory(activity).category)
            assertEquals(account, activity.selectedAccount)
            assertEquals(generation, activity.selectedCreationId)
        }
        onView(withText(R.string.settings_carddav)).check(matches(isDisplayed()))
    }

    @Test fun anActiveBirthdaysCalendarScreenOffersNeitherImportNorMemberManagement() {
        val colMgr = server.collectionManager
        val active = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)
        val ordinary = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Family", "")
        val retired = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Old birthdays", MARKER_RETIRED)
        val calendars = listOf(active, ordinary, retired)
        for (calendar in calendars) {
            fake.setMembers(calendar.uid, listOf(username to ADMIN))
            uploadItem(calendar, "ordinary-dentist", ORDINARY_ICS)
        }
        val seeded = fake.collectionUids()
        val before = calendars.associate { it.uid to state(colMgr, it.uid) }
        assertNull("PREREQUISITE: no runtime collection fixture replaces the loaded collection", runtimeFixtureOverride)

        withActivationDashboard(seeded) { _ ->
            val (account, generation) = checkNotNull(activationIdentity)
            assertNotEquals("PREREQUISITE: the account name is not the SDK principal", username, account.name)
            assertEquals("PREREQUISITE: the account's settings hold the SDK principal", username, AccountSettings(context, account).username())
            assertEquals("PREREQUISITE: the row holds this generation", generation, manager.getUserData(account, AccountSettings.KEY_CREATION_ID))

            // Positive controls first: an ordinary Admin calendar keeps both actions present, visible and enabled; a
            // retired one keeps Manage members, but like any Birthdays calendar it takes no import.
            withCollectionScreen(account, generation, ordinary.uid, "Family", "") { sample ->
                assertTrue("PREREQUISITE: the Family screen offers Import",
                    sample.getValue(R.id.on_import).let { (visible, enabled) -> visible && enabled })
                assertTrue("PREREQUISITE: the Family screen offers Manage members",
                    sample.getValue(R.id.on_manage_members).let { (visible, enabled) -> visible && enabled })
            }
            withCollectionScreen(account, generation, retired.uid, "Old birthdays", MARKER_RETIRED) { sample ->
                assertTrue("PREREQUISITE: the retired calendar's screen offers Manage members",
                    sample.getValue(R.id.on_manage_members).let { (visible, enabled) -> visible && enabled })
                assertFalse("FEATURE_BIRTHDAY_COLLECTION_ACTIONS: a retired Birthdays calendar does not offer Import",
                    sample.getValue(R.id.on_import).first)
            }

            withCollectionScreen(account, generation, active.uid, "Birthdays", MARKER_ACTIVE) { sample ->
                // While the active screen is live: nothing was changed, and the exact account generation still owns it.
                for (calendar in calendars) assertEquals("calendar ${calendar.uid} is unchanged", before.getValue(calendar.uid), state(colMgr, calendar.uid))
                assertEquals("no calendar is created or removed", seeded, fake.collectionUids())
                assertTrue("this exact account row is still present", account in manager.getAccountsByType(account.type))
                assertEquals("the row still holds this generation", generation, manager.getUserData(account, AccountSettings.KEY_CREATION_ID))
                // plan2 §4: hidden (not visible, or removed), not merely disabled. Enablement of a hidden entry is not asserted.
                assertFalse("FEATURE_BIRTHDAY_MENU_PRIVACY: active Birthdays calendar does not offer Import", sample.getValue(R.id.on_import).first)
                assertFalse("FEATURE_BIRTHDAY_MENU_PRIVACY: active Birthdays calendar does not offer Manage members",
                    sample.getValue(R.id.on_manage_members).first)
            }
        }
    }

    /**
     * Whole-calendar actions refuse a Birthdays calendar, active or retired: the collection screen offers no Edit, and
     * an Edit screen opened anyway (as Android restores one) offers neither Save nor Delete and changes nothing when
     * they are invoked. A Save from a screen that loaded the calendar while it was ordinary is refused once the
     * server's copy is a Birthdays calendar. An ordinary calendar's Edit and Save still work.
     */
    @Test fun aBirthdaysCalendarIsNeverEditedOrDeletedAndAnOrdinaryOneStillIs() {
        val colMgr = server.collectionManager
        val active = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)
        val retired = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Old birthdays", MARKER_RETIRED)
        val ordinary = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Family", "")
        val markedLater = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Later", "")
        for (calendar in listOf(active, retired, ordinary, markedLater)) fake.setMembers(calendar.uid, listOf(username to ADMIN))
        val seeded = fake.collectionUids()
        assertNull("PREREQUISITE: no runtime collection fixture replaces the loaded collection", runtimeFixtureOverride)
        val previousDispatch = requestSyncDispatchOverride
        requestSyncDispatchOverride = { _, _, _ -> }
        try {
            withActivationDashboard(seeded) { _ ->
                val (account, generation) = checkNotNull(activationIdentity)
                withCollectionScreen(account, generation, ordinary.uid, "Family", "") { sample ->
                    assertTrue("PREREQUISITE: an ordinary calendar offers Edit", sample.getValue(R.id.on_edit).first)
                }
                for ((calendar, name, content) in listOf(Triple(active, "Birthdays", MARKER_ACTIVE), Triple(retired, "Old birthdays", MARKER_RETIRED))) {
                    withCollectionScreen(account, generation, calendar.uid, name, content) { sample ->
                        assertFalse("FEATURE_BIRTHDAY_COLLECTION_ACTIONS: the $name calendar does not offer Edit", sample.getValue(R.id.on_edit).first)
                    }
                    val before = state(colMgr, calendar.uid)
                    withEditScreen(account, generation, calendar.uid, name) { scenario, edit, menu ->
                        assertFalse("FEATURE_BIRTHDAY_COLLECTION_ACTIONS: the $name Edit screen does not offer Save", menu.findItem(R.id.on_save).isVisible)
                        assertFalse("FEATURE_BIRTHDAY_COLLECTION_ACTIONS: the $name Edit screen does not offer Delete", menu.findItem(R.id.on_delete).isVisible)
                        scenario.onActivity {
                            edit.requireView().findViewById<EditText>(R.id.display_name).setText("Renamed")
                            edit.onOptionsItemSelected(menu.findItem(R.id.on_save))
                            edit.onOptionsItemSelected(menu.findItem(R.id.on_delete))
                        }
                        assertFalse("FEATURE_BIRTHDAY_COLLECTION_ACTIONS: nothing is saving", loading(scenario))
                    }
                    assertEquals("FEATURE_BIRTHDAY_COLLECTION_ACTIONS: the $name calendar is unchanged", before, state(colMgr, calendar.uid))
                }

                withEditScreen(account, generation, markedLater.uid, "Later") { scenario, edit, menu ->
                    assertTrue("PREREQUISITE: the screen loaded an ordinary calendar and offers Save", menu.findItem(R.id.on_save).isVisible)
                    val marked = colMgr.fetch(markedLater.uid).also { it.setContent(MARKER_ACTIVE) }
                    colMgr.upload(marked)
                    val before = state(colMgr, markedLater.uid)
                    scenario.onActivity {
                        edit.requireView().findViewById<EditText>(R.id.display_name).setText("Renamed")
                        edit.onOptionsItemSelected(menu.findItem(R.id.on_save))
                    }
                    waitUntil("the refused Save to end") { !loading(scenario) }
                    assertEquals("FEATURE_BIRTHDAY_COLLECTION_ACTIONS: a Save is refused once the server's copy is a Birthdays calendar",
                        before, state(colMgr, markedLater.uid))
                }

                withEditScreen(account, generation, ordinary.uid, "Family") { scenario, edit, menu ->
                    assertTrue("an ordinary calendar's Edit screen offers Save", menu.findItem(R.id.on_save).isVisible)
                    assertTrue("and Delete", menu.findItem(R.id.on_delete).isVisible)
                    scenario.onActivity {
                        edit.requireView().findViewById<EditText>(R.id.display_name).setText("Family renamed")
                        edit.onOptionsItemSelected(menu.findItem(R.id.on_save))
                    }
                    waitUntil("an ordinary calendar's Save to reach the server") { colMgr.fetch(ordinary.uid).meta.name == "Family renamed" }
                }
            }
        } finally {
            requestSyncDispatchOverride = previousDispatch
        }
    }

    /**
     * A Save of an ordinary calendar that the server answers after the app was left: the screen is stopped and its
     * state is saved while the upload is parked, so closing the Edit screen at once would throw from the fragment
     * manager. The server already has the save; the Edit screen waits and closes when it is shown again.
     */
    @Test fun aSaveThatFinishesWhileTheScreenIsStoppedClosesTheEditScreenWhenItIsShownAgain() {
        val colMgr = server.collectionManager
        val ordinary = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Family", "")
        fake.setMembers(ordinary.uid, listOf(username to ADMIN))
        val seeded = fake.collectionUids()
        val previousDispatch = requestSyncDispatchOverride
        requestSyncDispatchOverride = { _, _, _ -> }
        try {
            withActivationDashboard(seeded) { _ ->
                val (account, generation) = checkNotNull(activationIdentity)
                withEditScreen(account, generation, ordinary.uid, "Family") { scenario, edit, menu ->
                    val upload = fake.hold("POST", Regex("collection/${Regex.escape(ordinary.uid)}/item/(batch|transaction)/"))
                    var shownBefore: Any? = null
                    scenario.onActivity { activity ->
                        shownBefore = ViewModelProvider(activity).get(CollectionViewModel::class.java).value
                        edit.requireView().findViewById<EditText>(R.id.display_name).setText("Family renamed")
                        edit.onOptionsItemSelected(menu.findItem(R.id.on_save))
                    }
                    check(upload.arrivesWithin(30_000)) { "the Save upload never arrived; requests: " + fake.requests.takeLast(12) }
                    scenario.moveToState(Lifecycle.State.CREATED)
                    var saved = false
                    scenario.onActivity { saved = it.supportFragmentManager.isStateSaved }
                    assertTrue("PREREQUISITE: the screen is stopped and its state is saved while the upload is parked", saved)

                    upload.release()
                    waitUntil("the save to reach the server") { colMgr.fetch(ordinary.uid).meta.name == "Family renamed" }
                    waitUntil("the saved calendar to be read back for the screen") {
                        var replaced = false
                        scenario.onActivity { replaced = ViewModelProvider(it).get(CollectionViewModel::class.java).value !== shownBefore }
                        replaced
                    }
                    // Let the pending navigation run on the main thread while the state is still saved.
                    InstrumentationRegistry.getInstrumentation().waitForIdleSync()
                    scenario.onActivity { activity ->
                        assertTrue("the state is still saved", activity.supportFragmentManager.isStateSaved)
                        assertTrue("the Edit screen waits while the screen is stopped",
                            activity.supportFragmentManager.findFragmentById(R.id.fragment_container) is EditCollectionFragment)
                    }

                    scenario.moveToState(Lifecycle.State.RESUMED)
                    waitUntil("the Edit screen to close once the screen is shown again") {
                        var closed = false
                        scenario.onActivity {
                            closed = it.supportFragmentManager.findFragmentById(R.id.fragment_container) is ViewCollectionFragment
                        }
                        closed
                    }
                    waitUntil("the Save to end") { !loading(scenario) }
                }
            }
        } finally {
            requestSyncDispatchOverride = previousDispatch
        }
    }

    /**
     * The same for a new calendar: the server takes the Create while the screen is stopped, and the new calendar opens
     * when the screen is shown again instead of the Create screen throwing from the fragment manager.
     */
    @Test fun aCreateThatFinishesWhileTheScreenIsStoppedOpensTheNewCalendarWhenItIsShownAgain() {
        val seeded = fake.collectionUids()
        val previousDispatch = requestSyncDispatchOverride
        requestSyncDispatchOverride = { _, _, _ -> }
        try {
            withActivationDashboard(seeded) { _ ->
                val (account, generation) = checkNotNull(activationIdentity)
                ActivityScenario.launch<CollectionActivity>(
                    CollectionActivity.newCreateCollectionIntent(context, account, generation, Constants.ETEBASE_TYPE_CALENDAR)).use { scenario ->
                    waitUntil("PREREQUISITE: the Create screen to hold a new calendar") {
                        var ready = false
                        scenario.onActivity { activity ->
                            val create = activity.supportFragmentManager.findFragmentById(R.id.fragment_container) as? EditCollectionFragment
                            ready = create != null && create.isResumed &&
                                ViewModelProvider(activity).get(CollectionViewModel::class.java).value != null
                        }
                        ready
                    }
                    val upload = fake.hold("POST", Regex("collection/"))
                    var shownBefore: Any? = null
                    scenario.onActivity { activity ->
                        shownBefore = ViewModelProvider(activity).get(CollectionViewModel::class.java).value
                        val create = activity.supportFragmentManager.findFragmentById(R.id.fragment_container) as EditCollectionFragment
                        create.requireView().findViewById<EditText>(R.id.display_name).setText("Created while stopped")
                        create.onOptionsItemSelected(MenuBuilder(activity).add(0, R.id.on_save, 0, "Save"))
                    }
                    check(upload.arrivesWithin(30_000)) { "the Create upload never arrived; requests: " + fake.requests.takeLast(12) }
                    scenario.moveToState(Lifecycle.State.CREATED)
                    var saved = false
                    scenario.onActivity { saved = it.supportFragmentManager.isStateSaved }
                    assertTrue("PREREQUISITE: the screen is stopped and its state is saved while the upload is parked", saved)

                    upload.release()
                    waitUntil("the new calendar to reach the server") { (fake.collectionUids() - seeded).size == 1 }
                    waitUntil("the new calendar to be read back for the screen") {
                        var replaced = false
                        scenario.onActivity { replaced = ViewModelProvider(it).get(CollectionViewModel::class.java).value !== shownBefore }
                        replaced
                    }
                    InstrumentationRegistry.getInstrumentation().waitForIdleSync()
                    scenario.onActivity { activity ->
                        assertTrue("the state is still saved", activity.supportFragmentManager.isStateSaved)
                        assertTrue("the Create screen waits while the screen is stopped",
                            activity.supportFragmentManager.findFragmentById(R.id.fragment_container) is EditCollectionFragment)
                    }

                    scenario.moveToState(Lifecycle.State.RESUMED)
                    waitUntil("the new calendar to open once the screen is shown again") {
                        var opened = false
                        scenario.onActivity {
                            opened = it.supportFragmentManager.findFragmentById(R.id.fragment_container) is ViewCollectionFragment
                        }
                        opened
                    }
                    waitUntil("the Save to end") { !loading(scenario) }
                }
            }
        } finally {
            requestSyncDispatchOverride = previousDispatch
        }
    }

    @Test fun anActiveBirthdaysCalendarSendsNoInvitationRequest() {
        val colMgr = server.collectionManager
        val active = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)
        val ordinary = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Family", "")
        val calendars = listOf(active, ordinary)
        for (calendar in calendars) {
            fake.setMembers(calendar.uid, listOf(username to ADMIN))
            uploadItem(calendar, "ordinary-dentist", ORDINARY_ICS)
        }
        val seeded = fake.collectionUids()
        val before = calendars.associate { it.uid to state(colMgr, it.uid) }
        val membersBefore = calendars.associate { it.uid to members(colMgr, it.uid) }
        assertNull("PREREQUISITE: no runtime collection fixture replaces the loaded collection", runtimeFixtureOverride)

        withActivationDashboard(seeded) { _ ->
            val (account, generation) = checkNotNull(activationIdentity)
            assertNotEquals("PREREQUISITE: the account name is not the SDK principal", username, account.name)
            assertEquals("PREREQUISITE: the account's settings hold the SDK principal", username, AccountSettings(context, account).username())
            assertEquals("PREREQUISITE: the row holds this generation", generation, manager.getUserData(account, AccountSettings.KEY_CREATION_ID))

            // Positive control first: for an ordinary Admin calendar the real add-member step reaches the invitation
            // service (the stand-in answers that user lookup with a not-found error, so nothing is invited).
            withInvitationAttempt(account, generation, ordinary.uid, "Family", OTHER_MEMBER) { requests, _ ->
                assertTrue("PREREQUISITE: the add-member step for the ordinary calendar reaches the invitation service",
                    requests.any(::isInvitationRequest))
            }

            withInvitationAttempt(account, generation, active.uid, "Birthdays", OTHER_MEMBER) { requests, ended ->
                // While the active screen is live: nothing was changed, and the exact account generation still owns it.
                for (calendar in calendars) {
                    assertEquals("calendar ${calendar.uid} is unchanged", before.getValue(calendar.uid), state(colMgr, calendar.uid))
                    assertEquals("the members of ${calendar.uid} are unchanged", membersBefore.getValue(calendar.uid), members(colMgr, calendar.uid))
                }
                assertEquals("no calendar is created or removed", seeded, fake.collectionUids())
                assertTrue("this exact account row is still present", account in manager.getAccountsByType(account.type))
                assertEquals("the row still holds this generation", generation, manager.getUserData(account, AccountSettings.KEY_CREATION_ID))
                assertFalse("FEATURE_BIRTHDAY_INVITE_PRIVACY: active Birthdays calendar sends no invitation request",
                    requests.any(::isInvitationRequest))
                assertTrue("FEATURE_BIRTHDAY_INVITE_PRIVACY: the refused add-member step has ended", ended)
            }
        }
    }

    @Test fun anExplicitTurnOffAndAnOverlappingMaintenanceTriggerRunOnePassAtATime() {
        val colMgr = server.collectionManager
        val qualifying = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)
        fake.setMembers(qualifying.uid, listOf(username to ADMIN))
        uploadItem(qualifying, "ordinary-dentist", ORDINARY_ICS)
        // Active and Admin but shared with another member: every engine pass checks its complete member list (C3) and
        // it never qualifies, so a turn-off leaves it untouched. Its member checks count the passes that were run.
        val witness = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)
        fake.setMembers(witness.uid, listOf(username to ADMIN, OTHER_MEMBER to ADMIN))
        uploadItem(witness, "shared-dentist", ORDINARY_ICS)
        val seeded = fake.collectionUids()
        val witnessBefore = state(colMgr, witness.uid)
        val memberCheck = Regex("collection/${Regex.escape(witness.uid)}/member/")
        val passes = { fake.requests.count { memberCheck.matches(it.substringAfter(' ').substringBefore('?')) } }

        withActivationDashboard(seeded) { _ ->
            val (account, generation) = checkNotNull(activationIdentity)
            val admitted = SyncStatusStore(context).identity(account, generation)

            // Positive control: one uncontended maintenance trigger is exactly one pass.
            val beforeControl = passes()
            BirthdayMaintenance.run(context, account, admitted, "control trigger")
            assertEquals("PREREQUISITE: one uncontended trigger runs exactly one pass", beforeControl + 1, passes())

            // A genuine explicit turn-off pass is parked at its member check; a maintenance trigger arrives meanwhile.
            val turnCheck = fake.hold("GET", memberCheck)
            val start = passes()
            val turnResult = java.util.concurrent.atomic.AtomicReference<SystemSyncPolicy.ContactsWrite<BirthdayReconciler.RunResult?>>()
            val turnRun = Thread { turnResult.set(BirthdayMaintenance.turn(context, account, generation, false) { true }) }
            val maintenance = Thread { BirthdayMaintenance.run(context, account, admitted, "address-book sync") }
            try {
                turnRun.start()
                assertTrue("PREREQUISITE: the turn-off's pass has started and is parked at its member check",
                    turnCheck.arrivesWithin(60_000))
                assertTrue("PREREQUISITE: the parked pass is the turn-off's own", turnCheck.parkedThread === turnRun)
                maintenance.start()
                maintenance.join(60_000)
                assertFalse("PREREQUISITE: the maintenance trigger has returned", maintenance.isAlive)
                assertTrue("PREREQUISITE: the turn-off's pass is still parked", turnRun.isAlive)
                assertEquals("FEATURE_BIRTHDAY_TURN_SERIALIZATION: no maintenance pass for the account starts while an explicit turn is running",
                    start + 1, passes())
                turnCheck.release()
                turnRun.join(60_000)
                assertFalse("the turn-off, with any follow-up, has finished", turnRun.isAlive)
                assertEquals("FEATURE_BIRTHDAY_TURN_SERIALIZATION: the trigger that arrived during the turn is coalesced into exactly one more pass",
                    start + 2, passes())
            } finally {
                // No Birthdays thread may outlive this block: the fixture then removes the account and its transport.
                turnCheck.release()
                listOf(turnRun, maintenance).forEach { it.join(60_000) }
            }
            assertTrue("no Birthdays thread is still running", listOf(turnRun, maintenance).none { it.isAlive })

            // The explicit action's own outcome is kept.
            val result = (turnResult.get() as? ContactsWrite.Admitted)?.result
            assertEquals("the turn-off finished", BirthdayReconciler.RunStatus.DONE, result?.status)
            assertEquals("the turn-off wrote exactly the qualifying calendar", listOf(qualifying.uid), result?.written)
            assertEquals("the qualifying calendar is retired", MARKER_RETIRED, String(colMgr.fetch(qualifying.uid).content, Charsets.UTF_8))
            assertEquals("the shared active calendar is untouched", witnessBefore, state(colMgr, witness.uid))
            assertEquals("no calendar is created or removed", seeded, fake.collectionUids())
            assertEquals("the row still holds this generation", generation, manager.getUserData(account, AccountSettings.KEY_CREATION_ID))
        }
    }

    @Test fun birthdaysWritesRequestACalendarSyncForTheirOwnAccountOnly() {
        val colMgr = server.collectionManager
        val book = collection(colMgr, Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Contacts", "")
        val contact = uploadItem(book, "contact-alex", VCARD)
        val calendar = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)
        fake.setMembers(calendar.uid, listOf(username to ADMIN))
        uploadItem(calendar, "ordinary-dentist", ORDINARY_ICS)
        val seeded = fake.collectionUids()
        assertNotNull("PREREQUISITE: the fixture contact has a birthday", BirthdayCalendar.birthdayOf(VCARD))
        val generatedUid = BirthdayCalendar.eventUid(book.uid, contact.uid)
        fun generatedLive() = state(colMgr, calendar.uid).items.values
            .count { !it.deleted && BirthdayCalendar.eventFields(it.content)?.uid == generatedUid }

        // Every sync request the app dispatches passes this existing test-only hold instead of ContentResolver.
        val previousDispatch = requestSyncDispatchOverride
        val dispatched = CopyOnWriteArrayList<Triple<Account?, String, Bundle>>()
        requestSyncDispatchOverride = { requested, authority, extras -> dispatched += Triple(requested, authority, Bundle(extras)) }
        try {
            withActivationDashboard(seeded) { _ ->
                val (account, generation) = checkNotNull(activationIdentity)
                val store = SyncStatusStore(context)
                fun calendarRequests() = dispatched.filter { it.second == CalendarContract.AUTHORITY }
                // Only requests from here on are this test's subject; whatever the fixture's setup dispatched is not.
                dispatched.clear()

                // Control: while this account's cache holds no active Birthdays calendar, Birthdays is off and a trigger
                // stops at once; it writes and requests nothing. The calendar is then published back for the rest of
                // this test, through the cache's own write path as a collection refresh does.
                val cache = EtebaseLocalCache.getInstance(context, account.name)
                synchronized(cache) { cache.collectionUnset(colMgr, calendar.uid) }
                BirthdayMaintenance.run(context, account, store.identity(account, generation), "address-book sync")
                assertEquals("OFF: nothing is generated while Birthdays is off", 0, generatedLive())
                assertTrue("OFF: no sync is requested while Birthdays is off", dispatched.isEmpty())
                synchronized(cache) { cache.collectionSet(colMgr, colMgr.fetch(calendar.uid)) }

                // Control: a trigger admitted for another generation is skipped; it writes and requests nothing.
                BirthdayMaintenance.run(context, account, store.identity(account, "not-$generation"), "stale trigger")
                assertEquals("PREREQUISITE: a skipped run writes nothing", 0, generatedLive())
                assertTrue("a skipped run requests no sync", dispatched.isEmpty())

                // The real maintenance entry point, admitted as a sync hook admits it, writes the contact's birthday.
                BirthdayMaintenance.run(context, account, store.identity(account, generation), "address-book sync")
                assertEquals("PREREQUISITE: the run wrote the contact's birthday", 1, generatedLive())
                assertEquals("FEATURE_BIRTHDAY_CALENDAR_SYNC: a maintenance run that wrote requests a calendar sync for its own account",
                    listOf(account), calendarRequests().map { it.first })
                assertEquals("the calendar request carries the account's current identity, so a replaced account skips it",
                    store.identity(account), syncMainIdentity(calendarRequests().single().third))
                assertTrue("only the calendar authority is requested (no contacts sync that would trigger Birthdays again)",
                    dispatched.all { it.second == CalendarContract.AUTHORITY })

                // Control: a run with nothing left to write requests no further sync.
                BirthdayMaintenance.run(context, account, store.identity(account, generation), "address-book sync")
                assertEquals("a run with nothing to write leaves the birthday as it was", 1, generatedLive())
                assertEquals("a run that wrote nothing requests no further sync", 1, calendarRequests().size)

                // The explicit turn-off writes (retirement, then cleanup of the generated event).
                val turn = BirthdayMaintenance.turn(context, account, generation, false) { true }
                assertEquals(BirthdayReconciler.RunStatus.DONE, (turn as? ContactsWrite.Admitted)?.result?.status)
                assertEquals("the turn-off removed the generated birthday", 0, generatedLive())
                assertEquals("FEATURE_BIRTHDAY_CALENDAR_SYNC: an explicit turn-off that wrote requests a calendar sync for its own account",
                    listOf(account, account), calendarRequests().map { it.first })
                assertTrue("no sync is requested for any other account", dispatched.all { it.first == account })
                assertEquals("no calendar is created or removed", seeded, fake.collectionUids())
                assertEquals("the row still holds this generation", generation, manager.getUserData(account, AccountSettings.KEY_CREATION_ID))
            }
        } finally {
            requestSyncDispatchOverride = previousDispatch
        }
    }

    @Test fun overlappingMaintenanceTriggersForOneAccountRunOnePassAtATimeAndCoalesceIntoOneRerun() {
        val colMgr = server.collectionManager
        val book = collection(colMgr, Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Contacts", "")
        val contact = uploadItem(book, "contact-alex", VCARD)
        val calendar = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)
        fake.setMembers(calendar.uid, listOf(username to ADMIN))
        uploadItem(calendar, "ordinary-dentist", ORDINARY_ICS)
        val seeded = fake.collectionUids()
        val birthday = BirthdayCalendar.birthdayOf(VCARD)
        assertNotNull("PREREQUISITE: the fixture contact has a birthday", birthday)
        val expectedIcs = BirthdayCalendar.eventIcs(BirthdayCalendar.BirthdayEvent(
            BirthdayCalendar.eventUid(book.uid, contact.uid), birthday!!.name, birthday.month, birthday.day))
        val expectedContents = listOf(ORDINARY_ICS, expectedIcs).sorted()
        // Every engine pass checks the destination's complete member list exactly once (C3); the post-check does not.
        // So the member-list requests for this calendar count the passes that were run.
        val memberCheck = Regex("collection/${Regex.escape(calendar.uid)}/member/")
        val passes = { fake.requests.count { memberCheck.matches(it.substringAfter(' ').substringBefore('?')) } }
        fun liveContents() = state(colMgr, calendar.uid).items.values.filter { !it.deleted }.map { it.content }.sorted()

        withActivationDashboard(seeded) { _ ->
            val (account, generation) = checkNotNull(activationIdentity)
            val admitted = SyncStatusStore(context).identity(account, generation)

            // Positive control: one uncontended trigger through the real maintenance entry point is one pass, and it
            // fills the calendar with the contact's birthday.
            val beforeControl = passes()
            BirthdayMaintenance.run(context, account, admitted, "control trigger")
            assertEquals("PREREQUISITE: one uncontended trigger runs exactly one pass", beforeControl + 1, passes())
            assertEquals("PREREQUISITE: that pass wrote the contact's birthday next to the ordinary event", expectedContents, liveContents())

            // The first trigger's pass is parked at its member check; two more triggers for the same account arrive.
            val firstCheck = fake.hold("GET", memberCheck)
            val start = passes()
            val firstRun = Thread { BirthdayMaintenance.run(context, account, admitted, "first trigger") }
            val overlapping = listOf("second trigger", "third trigger").map { trigger ->
                Thread { BirthdayMaintenance.run(context, account, admitted, trigger) }
            }
            try {
                firstRun.start()
                assertTrue("PREREQUISITE: the first trigger's pass has started and is parked at its member check",
                    firstCheck.arrivesWithin(60_000))
                overlapping.forEach { it.start() }
                overlapping.forEach { it.join(60_000) }
                assertTrue("PREREQUISITE: the overlapping triggers have returned", overlapping.none { it.isAlive })
                assertTrue("PREREQUISITE: the first trigger's pass is still parked", firstRun.isAlive)
                assertEquals("FEATURE_BIRTHDAY_SERIALIZATION: no second Birthdays pass for the account starts while one is running",
                    start + 1, passes())
                firstCheck.release()
                firstRun.join(60_000)
                assertFalse("the first trigger's run, with its follow-up, has finished", firstRun.isAlive)
                assertEquals("FEATURE_BIRTHDAY_SERIALIZATION: the triggers that arrived during the run are coalesced into exactly one more pass",
                    start + 2, passes())
            } finally {
                // No maintenance thread may outlive this block: the fixture then removes the account and its transport.
                firstCheck.release()
                (overlapping + firstRun).forEach { it.join(60_000) }
            }
            assertTrue("no maintenance thread is still running", (overlapping + firstRun).none { it.isAlive })
            assertEquals("the calendar still holds exactly the ordinary event and one generated birthday", expectedContents, liveContents())
            assertEquals("no calendar is created or removed", seeded, fake.collectionUids())
            assertEquals("the row still holds this generation", generation, manager.getUserData(account, AccountSettings.KEY_CREATION_ID))
        }
    }

    // ---- fixture ----

    /**
     * Opens the real collection screen for exactly [uid] of this account generation, waits until its own
     * [ViewCollectionFragment] shows the loaded calendar [name], checks the loaded model, and hands [inspect] the raw
     * (visible, enabled) state of Import and Manage members that the fragment's own onCreateOptionsMenu and
     * onPrepareOptionsMenu leave on its real menu, while the screen is still live. An entry absent from the menu is
     * (false, false). This samples the fragment's menu code, not the rendered action-bar popup. Nothing is invoked.
     */
    private fun withCollectionScreen(account: Account, generation: String, uid: String, name: String, content: String,
        inspect: (Map<Int, Pair<Boolean, Boolean>>) -> Unit) {
        ActivityScenario.launch<CollectionActivity>(CollectionActivity.newIntent(context, account, generation, uid)).use { scenario ->
            waitUntil("PREREQUISITE: the collection screen to show the loaded calendar \"$name\"") {
                var shown = false
                scenario.onActivity { activity ->
                    val screen = activity.supportFragmentManager.findFragmentById(R.id.fragment_container) as? ViewCollectionFragment
                    val loaded = ViewModelProvider(activity).get(CollectionViewModel::class.java).value
                    shown = screen != null && screen.isResumed && loaded?.col?.uid == uid &&
                        screen.view?.findViewById<TextView>(R.id.display_name)?.text?.toString() == name
                }
                shown
            }
            var sample = emptyMap<Int, Pair<Boolean, Boolean>>()
            scenario.onActivity { activity ->
                val screen = activity.supportFragmentManager.findFragmentById(R.id.fragment_container) as ViewCollectionFragment
                val loaded = requireNotNull(ViewModelProvider(activity).get(CollectionViewModel::class.java).value)
                assertEquals("PREREQUISITE: the screen belongs to this account, generation and calendar",
                    CollectionLifecycleIdentity.existing(account, generation, uid, Constants.ETEBASE_TYPE_CALENDAR),
                    CollectionLifecycleIdentity.from(screen.arguments))
                assertEquals("PREREQUISITE: the loaded collection is a calendar", Constants.ETEBASE_TYPE_CALENDAR, loaded.collectionType)
                assertEquals("PREREQUISITE: the loaded calendar is Admin for this user", CollectionAccessLevel.Admin, loaded.col.accessLevel)
                assertEquals("PREREQUISITE: the loaded calendar keeps its content", content, String(loaded.col.content, Charsets.UTF_8))
                val menu = MenuBuilder(activity)
                screen.onCreateOptionsMenu(menu, activity.menuInflater)
                screen.onPrepareOptionsMenu(menu)
                assertNotNull("PREREQUISITE: the screen's own menu is inflated", menu.findItem(R.id.on_export))
                sample = listOf(R.id.on_import, R.id.on_manage_members, R.id.on_edit).associateWith { id ->
                    menu.findItem(id)?.let { it.isVisible to it.isEnabled } ?: (false to false)
                }
            }
            inspect(sample)
        }
    }

    /**
     * Opens the real collection screen for exactly [uid], then its [EditCollectionFragment] on top, as the Edit action
     * or a restored screen shows it, waits until it shows the loaded calendar [name], and hands [inspect] the scenario,
     * the screen and its prepared menu.
     */
    private fun withEditScreen(account: Account, generation: String, uid: String, name: String,
        inspect: (ActivityScenario<CollectionActivity>, EditCollectionFragment, Menu) -> Unit) {
        ActivityScenario.launch<CollectionActivity>(CollectionActivity.newIntent(context, account, generation, uid)).use { scenario ->
            waitUntil("PREREQUISITE: the collection screen to load \"$name\"") {
                var loaded = false
                scenario.onActivity { activity ->
                    loaded = ViewModelProvider(activity).get(CollectionViewModel::class.java).value?.col?.uid == uid
                }
                loaded
            }
            scenario.onActivity { activity ->
                val identity = CollectionLifecycleIdentity.existing(account, generation, uid, Constants.ETEBASE_TYPE_CALENDAR)
                activity.supportFragmentManager.beginTransaction()
                    .replace(R.id.fragment_container, EditCollectionFragment.newInstance(identity, false))
                    .addToBackStack(EditCollectionFragment::class.java.name)
                    .commit()
                activity.supportFragmentManager.executePendingTransactions()
            }
            waitUntil("PREREQUISITE: the Edit screen to show \"$name\"") {
                var shown = false
                scenario.onActivity { activity ->
                    val edit = activity.supportFragmentManager.findFragmentById(R.id.fragment_container) as? EditCollectionFragment
                    shown = edit != null && edit.isResumed &&
                        edit.view?.findViewById<EditText>(R.id.display_name)?.text?.toString() == name
                }
                shown
            }
            lateinit var edit: EditCollectionFragment
            lateinit var menu: Menu
            scenario.onActivity { activity ->
                edit = activity.supportFragmentManager.findFragmentById(R.id.fragment_container) as EditCollectionFragment
                menu = MenuBuilder(activity).also {
                    edit.onCreateOptionsMenu(it, activity.menuInflater)
                    edit.onPrepareOptionsMenu(it)
                }
            }
            inspect(scenario, edit, menu)
        }
    }

    private fun loading(scenario: ActivityScenario<CollectionActivity>): Boolean {
        var loading = false
        scenario.onActivity { loading = ViewModelProvider(it).get(LoadingViewModel::class.java).isLoading }
        return loading
    }

    /**
     * Opens the real collection screen for exactly [uid] of this account generation, waits until its own
     * [ViewCollectionFragment] shows the loaded calendar [name], then starts the real [AddMemberFragment] for
     * [invitee] with a ReadWrite action from the activity's own [MemberActionViewModel], as the members screen's Add
     * dialog does. It waits until an invitation request reaches the stand-in or that step has ended, and hands
     * [inspect] every request sent since the step started and whether the step has ended, while the screen is live.
     */
    private fun withInvitationAttempt(account: Account, generation: String, uid: String, name: String, invitee: String,
        inspect: (List<String>, Boolean) -> Unit) {
        ActivityScenario.launch<CollectionActivity>(CollectionActivity.newIntent(context, account, generation, uid)).use { scenario ->
            waitUntil("PREREQUISITE: the collection screen to show the loaded calendar \"$name\"") {
                var shown = false
                scenario.onActivity { activity ->
                    val screen = activity.supportFragmentManager.findFragmentById(R.id.fragment_container) as? ViewCollectionFragment
                    val loaded = ViewModelProvider(activity).get(CollectionViewModel::class.java).value
                    shown = screen != null && screen.isResumed && loaded?.col?.uid == uid &&
                        screen.view?.findViewById<TextView>(R.id.display_name)?.text?.toString() == name
                }
                shown
            }
            val since = fake.requests.size
            scenario.onActivity { activity ->
                val identity = CollectionLifecycleIdentity.existing(account, generation, uid, Constants.ETEBASE_TYPE_CALENDAR)
                val screen = activity.supportFragmentManager.findFragmentById(R.id.fragment_container) as ViewCollectionFragment
                assertEquals("PREREQUISITE: the screen belongs to this account, generation and calendar",
                    identity, CollectionLifecycleIdentity.from(screen.arguments))
                assertEquals("PREREQUISITE: the loaded calendar is Admin for this user", CollectionAccessLevel.Admin,
                    requireNotNull(ViewModelProvider(activity).get(CollectionViewModel::class.java).value).col.accessLevel)
                val actions = ViewModelProvider(activity).get(MemberActionViewModel::class.java)
                val token = actions.put(invitee, CollectionAccessLevel.ReadWrite)
                // The step may refuse and dismiss itself within this same transaction (its launch runs on the immediate
                // main dispatcher), so it is witnessed through its own lifecycle: the real fragment, under this tag, was
                // created and its onCreate accepted the action (an action it rejects is removed there).
                var started = false
                val fragments = activity.supportFragmentManager
                val witness = object : FragmentManager.FragmentLifecycleCallbacks() {
                    override fun onFragmentCreated(fm: FragmentManager, f: Fragment, savedInstanceState: Bundle?) {
                        if (f is AddMemberFragment && f.tag == ADD_MEMBER_TAG && actions.get(token) != null) started = true
                    }
                }
                fragments.registerFragmentLifecycleCallbacks(witness, false)
                try {
                    AddMemberFragment.newInstance(identity, token).show(fragments, ADD_MEMBER_TAG)
                    fragments.executePendingTransactions()
                } finally {
                    fragments.unregisterFragmentLifecycleCallbacks(witness)
                }
                assertTrue("PREREQUISITE: the add-member step has started", started)
            }
            var ended = false
            waitUntil("the add-member step to send an invitation request or to end") {
                scenario.onActivity { ended = it.supportFragmentManager.findFragmentByTag(ADD_MEMBER_TAG) == null }
                ended || fake.requests.drop(since).any(::isInvitationRequest)
            }
            inspect(fake.requests.drop(since), ended)
        }
    }

    /** A request line ("<method> <path>?<query>") the stand-in recorded for the invitation service. */
    private fun isInvitationRequest(line: String): Boolean = line.substringAfter(' ').startsWith("invitation/")

    /** The member list (username, access level) of [uid], read fresh through the pinned SDK. */
    private fun members(colMgr: CollectionManager, uid: String): List<Pair<String, CollectionAccessLevel>> =
        colMgr.getMemberManager(colMgr.fetch(uid)).list(FetchOptions()).data.map { it.username to it.accessLevel }

    private data class ItemState(val deleted: Boolean, val content: String, val name: String?, val mtime: Long?)
    private data class CollectionState(val root: String, val content: String, val name: String?, val items: Map<String, ItemState>)

    private fun state(colMgr: CollectionManager, uid: String): CollectionState {
        val collection = colMgr.fetch(uid)
        val itemMgr = colMgr.getItemManager(collection)
        return CollectionState(collection.etag, String(collection.content, Charsets.UTF_8), collection.meta.name,
            fake.itemUids(uid).associateWith { itemUid ->
                itemMgr.fetch(itemUid).let { ItemState(it.isDeleted, String(it.content, Charsets.UTF_8), it.meta.name, it.meta.mtime) }
            })
    }

    private fun collection(colMgr: CollectionManager, type: String, name: String, content: String): Collection =
        colMgr.create(type, ItemMetadata().apply { this.name = name }, content).also { colMgr.upload(it) }

    private fun uploadItem(collection: Collection, name: String, content: String): Item {
        val itemMgr = server.collectionManager.getItemManager(collection)
        val item = itemMgr.create(ItemMetadata().apply {
            this.name = name
            mtime = 1_000L
        }, content)
        itemMgr.batch(arrayOf(item))
        return item
    }

    /** The Birthdays switch of the open account Settings screen, and whether its state check or turn is still running. */
    private data class SwitchState(val enabled: Boolean, val checked: Boolean, val summary: String?, val busy: Boolean)

    private fun settingsCategory(activity: AppSettingsActivity): AppSettingsActivity.CategoryFragment {
        activity.supportFragmentManager.executePendingTransactions()
        return activity.supportFragmentManager.findFragmentById(android.R.id.content) as AppSettingsActivity.CategoryFragment
    }

    private fun birthdaysSwitch(activity: AppSettingsActivity): SwitchPreferenceCompat =
        checkNotNull(settingsCategory(activity).findPreference<SwitchPreferenceCompat>(BIRTHDAYS_SWITCH)) {
            "the account Settings screen has the Birthdays switch"
        }

    private fun switchState(settings: ActivityScenario<AppSettingsActivity>): SwitchState {
        var state: SwitchState? = null
        settings.onActivity { activity ->
            val switch = birthdaysSwitch(activity)
            state = SwitchState(switch.isEnabled, switch.isChecked, switch.summary?.toString(), settingsCategory(activity).birthdaysBusy)
        }
        return checkNotNull(state)
    }

    /** Taps the switch as a user does, to [on]; it must be enabled and show the other state, and it does not flip by itself. */
    private fun tapSwitch(settings: ActivityScenario<AppSettingsActivity>, on: Boolean) {
        settings.onActivity { activity ->
            val switch = birthdaysSwitch(activity)
            assertTrue("FEATURE_SETTINGS_SWITCH: the switch is enabled before it is changed", switch.isEnabled)
            assertEquals("FEATURE_SETTINGS_SWITCH: the switch shows the other state before it is changed", !on, switch.isChecked)
            switch.performClick()
            assertEquals("FEATURE_SETTINGS_SWITCH: the switch does not flip before the server answers", !on, switch.isChecked)
        }
    }

    private fun assertBusy(settings: ActivityScenario<AppSettingsActivity>) = switchState(settings).let {
        assertTrue("FEATURE_SETTINGS_SWITCH: the change is still running", it.busy)
        assertFalse("FEATURE_SETTINGS_SWITCH: the switch cannot be changed while a change runs", it.enabled)
    }

    /** Waits until the switch's work has ended, then asserts it is enabled and reads [on]. */
    private fun awaitSwitch(settings: ActivityScenario<AppSettingsActivity>, on: Boolean, description: String) {
        waitUntil(description) { !switchState(settings).busy }
        val state = switchState(settings)
        assertTrue("$description: the switch is enabled with a known state", state.enabled)
        assertEquals("$description: the switch reads ${if (on) "on" else "off"}", on, state.checked)
    }

    /** The calendar uids this account's own collection cache holds now, decoded with the SDK user's keys. */
    private fun cachedCalendarUids(account: Account, colMgr: CollectionManager): Set<String> {
        val cache = EtebaseLocalCache.getInstance(context, account.name)
        return synchronized(cache) { cache.collectionList(colMgr, type = Constants.ETEBASE_TYPE_CALENDAR) }.map { it.col.uid }.toSet()
    }

    /** The cached calendar uids the dashboard shows: all but retired Birthdays calendars. */
    private fun shownCalendarUids(account: Account, colMgr: CollectionManager): Set<String> {
        val cache = EtebaseLocalCache.getInstance(context, account.name)
        return synchronized(cache) { cache.collectionList(colMgr, type = Constants.ETEBASE_TYPE_CALENDAR) }
            .filterNot { BirthdayCollections.isRetired(it.col) }.map { it.col.uid }.toSet()
    }

    /** The calendar uids the dashboard's Calendars list shows now. */
    private fun dashboardCalendarUids(scenario: ActivityScenario<AccountActivity>): Set<String> {
        var uids = emptySet<String>()
        scenario.onActivity { activity ->
            val adapter = activity.listCalDAV?.adapter ?: return@onActivity
            uids = (0 until adapter.count).map { (adapter.getItem(it) as AccountActivity.CollectionListItemInfo).uid }.toSet()
        }
        return uids
    }

    /** Runs [block] on the real dashboard of a fresh account whose cache holds the [published] collections. */
    private fun withActivationDashboard(published: Set<String>, block: (ActivityScenario<AccountActivity>) -> Unit) =
        withActivationAccount(published) { withDashboard(block) }

    /** Runs [block] on the real account Settings screen of a fresh account whose cache holds the [published] collections. */
    private fun withActivationSettings(published: Set<String>, block: (ActivityScenario<AppSettingsActivity>) -> Unit) =
        withActivationAccount(published) { withSettings(block = block) }

    /**
     * Opens the real dashboard of the fixture's account ([activationIdentity]), waits until it has loaded through the
     * stored session, runs [block] and closes it. The dashboard lists the calendars of this account's cache only.
     */
    private fun withDashboard(block: (ActivityScenario<AccountActivity>) -> Unit) {
        val (account, generation) = checkNotNull(activationIdentity)
        // The dashboard lists every cached calendar except a retired Birthdays calendar, which is kept but never shown.
        val shown = shownCalendarUids(account, server.collectionManager)
        ActivityScenario.launch<AccountActivity>(AccountActivity.newIntent(context, account)).use { launched ->
            waitUntil("PREREQUISITE: the dashboard to load this account through its stored session") {
                var delivered = false
                launched.onActivity { delivered = it.hasDeliveredAccountInfo }
                delivered
            }
            launched.onActivity { activity ->
                assertEquals("PREREQUISITE: the dashboard holds this generation", generation,
                    activity.intent.getStringExtra(AccountActivity.EXTRA_CREATION_ID))
                val adapter = activity.listCalDAV!!.adapter
                assertEquals("PREREQUISITE: the dashboard decoded every shown cached calendar through the stored session",
                    shown, (0 until adapter.count).map { (adapter.getItem(it) as AccountActivity.CollectionListItemInfo).uid }.toSet())
                val menu = activity.findViewById<Toolbar>(R.id.caldav_menu).menu
                assertNotNull("PREREQUISITE: the Calendars menu is rendered with Create calendar", menu.findItem(R.id.create_calendar))
                assertTrue("FEATURE_SETTINGS_ONLY: the Calendars menu offers no Birthdays action",
                    (0 until menu.size()).none { menu.getItem(it).title?.toString()?.contains("Birthdays") == true })
            }
            block(launched)
        }
    }

    /**
     * Opens the real account Settings screen (Sync category) of the fixture's account ([activationIdentity]) and,
     * when [settled], waits until the Birthdays switch's state check on open has ended; runs [block]. Every hold is then
     * released and any change still running is waited for before the screen closes, so no Birthdays work outlives it.
     */
    private fun withSettings(settled: Boolean = true, block: (ActivityScenario<AppSettingsActivity>) -> Unit) {
        val (account, generation) = checkNotNull(activationIdentity)
        val launched = ActivityScenario.launch<AppSettingsActivity>(
            AppSettingsActivity.newIntent(context, account, generation, SettingsCategory.SYNC))
        var primary: Throwable? = null
        try {
            launched.onActivity { activity ->
                assertEquals("PREREQUISITE: the screen holds this account", account, activity.selectedAccount)
                assertEquals("PREREQUISITE: the screen holds this generation", generation, activity.selectedCreationId)
                assertEquals("PREREQUISITE: the screen shows the Sync category", SettingsCategory.SYNC, activity.currentCategory)
                assertSame("the switch is a top-level Sync setting", settingsCategory(activity).preferenceScreen,
                    birthdaysSwitch(activity).parent)
            }
            if (settled) waitUntil("PREREQUISITE: the Birthdays switch's state check on open to end") { !switchState(launched).busy }
            block(launched)
        } catch (t: Throwable) {
            primary = t
        }
        val cleanup = ArrayList<Throwable>()
        fun attempt(step: () -> Unit) {
            try {
                step()
            } catch (t: Throwable) {
                cleanup += t
            }
        }
        attempt { fake.releaseAll() }
        attempt { waitUntil("the Birthdays switch's work to end before the screen closes") { !switchState(launched).busy } }
        attempt { launched.close() }
        primary?.let { failure ->
            cleanup.forEach(failure::addSuppressed)
            throw failure
        }
        cleanup.firstOrNull()?.let { failure ->
            cleanup.drop(1).forEach(failure::addSuppressed)
            throw failure
        }
    }

    /** Runs [block] for a fresh account ([activationIdentity]) whose cache holds the [published] collections. */
    private fun withActivationAccount(published: Set<String>, block: () -> Unit) {
        val generation = "birthday-activation-${System.nanoTime()}"
        val account = Account("birthday-activation-${System.nanoTime()}@example.invalid", App.accountType)
        val other = Account("birthday-activation-other-${System.nanoTime()}@example.invalid", App.accountType)
        val otherGeneration = "birthday-activation-other-${System.nanoTime()}"
        activationIdentity = account to generation
        // Everything this fixture changes is captured first and restored from these values, never to a default.
        val previousMasterSync = ContentResolver.getMasterSyncAutomatically()
        val previousInterceptor = HttpClient.testInterceptor
        val previousBootstrap = App.postLoginBootstrapSucceeded
        // ActiveAccountManager's two preference keys exactly as found: absent, or their literal string. One getAll()
        // copy; a stored non-string fails here, before anything is changed, and is never normalized.
        val previousActive: Map<String, String?> = context.getSharedPreferences(ACTIVE_ACCOUNT_PREFS, Context.MODE_PRIVATE).all
            .let { all ->
                ACTIVE_ACCOUNT_KEYS.associateWith { key ->
                    all[key]?.let { value -> value as? String ?: error("PREREQUISITE: the active-account preference $key is not a string") }
                }
            }
        val previousLoader = AccountActivity.AccountInfoViewModel.accountLoaderOverride
        val previousSyncActive = AccountActivity.syncActiveOverride
        val previousSyncRequest = AccountActivity.syncRequestOverride
        val previousCollectionLauncher = AccountActivity.collectionIntentLauncherOverride
        val previousPermissionRequest = AccountActivity.permissionRequestOverride
        val previousBilling = AccountActivity.billingStatusOverride
        var primary: Throwable? = null
        try {
            ContentResolver.setMasterSyncAutomatically(false)
            HttpClient.testInterceptor = fake
            for (row in listOf(account, other)) {
                check(manager.addAccountExplicitly(row, null, null))
                for (authority in TaskProvider.TASK_PROVIDERS.map { it.authority } + CalendarContract.AUTHORITY + App.addressBooksAuthority) {
                    ContentResolver.setIsSyncable(row, authority, 0)
                }
            }
            AccountSettings.setUserData(manager, account, URI(fake.baseUrl), username)
            check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, generation))
            check(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.COMPLETE))
            AccountSettings(context, account).etebaseSession = session
            check(AccountSettings.writeVerified(manager, other, AccountSettings.KEY_CREATION_ID, otherGeneration))
            // The dashboard lists collections from this account's cache only (EtebaseLocalCache.collections), and the
            // passive Birthdays gate reads the calendars there. Publish the seeded server state there through the
            // cache's own write path, as a collection refresh does.
            val colMgr = server.collectionManager
            val cache = EtebaseLocalCache.getInstance(context, account.name)
            synchronized(cache) { published.sorted().map { colMgr.fetch(it) }.forEach { cache.collectionSet(colMgr, it) } }
            App.postLoginBootstrapSucceeded = true
            AccountActivity.AccountInfoViewModel.accountLoaderOverride = null
            AccountActivity.syncActiveOverride = { false }
            AccountActivity.syncRequestOverride = { _, exact -> syncRequests += exact }
            AccountActivity.collectionIntentLauncherOverride = { }
            AccountActivity.permissionRequestOverride = { }
            AccountActivity.billingStatusOverride = { _, _, _ -> BillingManager.SubscriptionStatus.unreachable() }
            assertEquals("PREREQUISITE: the account's stored username is the SDK user", username, AccountSettings(context, account).username())
            assertEquals("PREREQUISITE: the account holds the SDK user's session", session, AccountSettings(context, account).etebaseSession)
            assertTrue("PREREQUISITE: this exact account row is present", account in manager.getAccountsByType(account.type))
            assertEquals("PREREQUISITE: the row holds this generation", generation, manager.getUserData(account, AccountSettings.KEY_CREATION_ID))

            block()

            assertEquals("the account generation is unchanged", generation, manager.getUserData(account, AccountSettings.KEY_CREATION_ID))
            assertTrue("the other account is still present", other in manager.getAccountsByType(other.type))
            assertEquals("the other account's generation is unchanged", otherGeneration,
                manager.getUserData(other, AccountSettings.KEY_CREATION_ID))
            assertFalse("no sync is requested for the other account", other in syncRequests)
        } catch (t: Throwable) {
            primary = t
        }

        // Every step is attempted. Each screen has already closed after its own work finished. A body failure stays
        // the reported failure, with cleanup failures attached.
        val cleanup = ArrayList<Throwable>()
        fun attempt(step: () -> Unit) {
            try {
                step()
            } catch (t: Throwable) {
                cleanup += t
            }
        }
        attempt { fake.releaseAll() }
        attempt {
            AccountActivity.AccountInfoViewModel.accountLoaderOverride = previousLoader
            AccountActivity.syncActiveOverride = previousSyncActive
            AccountActivity.syncRequestOverride = previousSyncRequest
            AccountActivity.collectionIntentLauncherOverride = previousCollectionLauncher
            AccountActivity.permissionRequestOverride = previousPermissionRequest
            AccountActivity.billingStatusOverride = previousBilling
        }
        attempt { removeAccount(account) }
        attempt { removeAccount(other) }
        attempt {
            EtebaseLocalCache.clearUserCache(context, account.name)
            CollectionListRefresh.collectionLastFetchMap.keys.filter { it.startsWith("${account.name}\u0000") }
                .forEach { CollectionListRefresh.collectionLastFetchMap.remove(it) }
        }
        attempt {
            // Exactly the captured keys: each removed or written back as found, committed, then read back.
            val prefs = context.getSharedPreferences(ACTIVE_ACCOUNT_PREFS, Context.MODE_PRIVATE)
            val editor = prefs.edit()
            for ((key, value) in previousActive) {
                if (value == null) editor.remove(key) else editor.putString(key, value)
            }
            check(editor.commit()) { "the active-account preference could not be committed back" }
            val restored = prefs.all
            check(ACTIVE_ACCOUNT_KEYS.all { key -> restored[key] == previousActive[key] }) {
                "the active-account preference was not restored exactly"
            }
        }
        attempt { HttpClient.testInterceptor = previousInterceptor }
        attempt { App.postLoginBootstrapSucceeded = previousBootstrap }
        attempt { ContentResolver.setMasterSyncAutomatically(previousMasterSync) }
        primary?.let { failure ->
            cleanup.forEach(failure::addSuppressed)
            throw failure
        }
        cleanup.firstOrNull()?.let { failure ->
            cleanup.drop(1).forEach(failure::addSuppressed)
            throw failure
        }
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
        assertFalse("the account is still present after its confirmed removal", account in manager.getAccountsByType(account.type))
    }

    private fun waitUntil(description: String, timeoutMillis: Long = 60_000, predicate: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + timeoutMillis
        while (SystemClock.uptimeMillis() < deadline) {
            if (predicate()) return
            SystemClock.sleep(50)
        }
        assertTrue("Timed out waiting for $description", predicate())
    }

    companion object {
        /** The account Settings screen's Birthdays switch. */
        private const val BIRTHDAYS_SWITCH = "birthdays_enabled"
        /** The account data key of the retired per-account Birthdays opt-in; no app code reads or writes it any more. */
        private const val LEGACY_BIRTHDAYS_FLAG = "birthdays_enabled_v1"
        private const val ADMIN = 1L
        /** The server's access level for read-write (Etebase: read-only 0, admin 1, read-write 2). */
        private const val READ_WRITE = 2L
        /** ActiveAccountManager's preference file and its two keys (ActiveAccountManager.kt:11-13), for an exact restore. */
        private const val ACTIVE_ACCOUNT_PREFS = "active_account"
        private val ACTIVE_ACCOUNT_KEYS = listOf("account_name", "creation_id")
        private const val OTHER_MEMBER = "birthday-activation-sharer"
        private const val ADD_MEMBER_TAG = "birthday-activation-add-member"
        private val MEMBER_PATH = Regex("collection/([^/]+)/member/")
        private const val MARKER_ACTIVE = "{\"type\":\"silentsuite.birthdays\",\"v\":1,\"state\":\"active\"}"
        private const val MARKER_RETIRED = "{\"type\":\"silentsuite.birthdays\",\"v\":1,\"state\":\"retired\"}"
        private const val VCARD = "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:contact-alex\r\nFN:Alex Example\r\nBDAY:19900315\r\nEND:VCARD\r\n"
        private const val GENERATED_ICS = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//SilentSuite//Birthdays v1//EN\r\n" +
            "BEGIN:VEVENT\r\nUID:ss-bday1-c8970a5b3457981540f4ee428f84a1f4\r\nDTSTAMP:19720101T000000Z\r\n" +
            "DTSTART;VALUE=DATE:19720315\r\nDTEND;VALUE=DATE:19720316\r\nRRULE:FREQ=YEARLY\r\n" +
            "SUMMARY:🎂 Alex Example\r\nTRANSP:TRANSPARENT\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
        private const val ORDINARY_ICS = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Other client//EN\r\n" +
            "BEGIN:VEVENT\r\nUID:ordinary-dentist\r\nDTSTAMP:20261031T120000Z\r\n" +
            "DTSTART:20261105T090000Z\r\nDTEND:20261105T100000Z\r\nSUMMARY:Dentist\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"

        private val username = "birthday-activation-${System.nanoTime()}"

        /** One Etebase signup for the whole class; the session works against any stand-in server. */
        private val session: String by lazy {
            val fake = FakeEtebaseServer()
            val client = Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl)
            com.etebase.client.Account.signup(client, User(username, "birthday-activation@example.invalid"), "stand-in-server-only").save(null)
        }
    }
}
