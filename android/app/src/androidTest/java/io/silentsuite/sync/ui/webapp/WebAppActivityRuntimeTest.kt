/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import android.os.Bundle
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import android.widget.TextView
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.preference.PreferenceCategory
import androidx.preference.SwitchPreferenceCompat
import androidx.test.core.app.ActivityScenario
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.action.ViewActions.click
import androidx.test.espresso.matcher.RootMatchers.isDialog
import androidx.test.espresso.matcher.ViewMatchers.withId
import androidx.test.espresso.matcher.ViewMatchers.withText
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import androidx.test.uiautomator.UiDevice
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewFeature
import com.google.android.material.navigation.NavigationView
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.R
import io.silentsuite.sync.notes.edit.PendingNotesStore
import io.silentsuite.sync.ui.AccountActivity
import io.silentsuite.sync.ui.ActiveAccountManager
import io.silentsuite.sync.ui.AndroidCurrentAccountSignOut
import io.silentsuite.sync.ui.AppSettingsActivity
import io.silentsuite.sync.ui.CurrentAccountSignOutCoordinator
import io.silentsuite.sync.ui.CurrentAccountSignOutViewModel
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.UnsyncedNotesDialogFragment
import io.silentsuite.sync.ui.UnsyncedNotesSignOutPolicy
import io.silentsuite.sync.ui.settings.SettingsCategory
import io.silentsuite.sync.ui.setup.AccountCreationRegistry
import io.silentsuite.sync.ui.setup.GuardedRecoveryRemoval
import io.silentsuite.sync.ui.setup.PostLoginSetupActivity
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import io.silentsuite.sync.utils.AndroidCompat
import io.silentsuite.sync.utils.NotificationUtils
import org.json.JSONObject
import org.json.JSONTokener
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * The debug web screen on the device's real WebView, showing a small fixture
 * bundle from this test APK (`src/androidTest/assets/webapp`, written by
 * `src/androidTest/webapp-fixture/generate.mjs`) instead of the web app. No
 * test needs the network: every page and script is answered from the fixture.
 *
 * A WebView without storage profiles (the API 29 emulator image) refuses the
 * screen; there each test checks that refusal instead of being skipped.
 */
@RunWith(AndroidJUnit4::class)
class WebAppActivityRuntimeTest {
    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val context: Context get() = instrumentation.targetContext
    private val manager: AccountManager get() = AccountManager.get(context)
    // Every launch names its account, so rows that exist on the device already are
    // neither needed nor touched: the test removes only the rows it added.
    private val added = LinkedHashMap<Account, String?>()

    @Before
    fun setUp() {
        WebAppActivity.assetsOverride = instrumentation.context.assets
    }

    @After
    fun tearDown() {
        WebHomeGateOverride.forceOff = false
        var failure: Throwable? = null
        try { markFixtureProfilesForDeletion() } catch (t: Throwable) { failure = t }
        WebAppActivity.assetsOverride = null
        for (account in added.keys) {
            try { removeAccountAndWait(account) } catch (t: Throwable) { if (failure == null) failure = t }
        }
        failure?.let { throw it }
    }

    @Test
    fun theStartPageLoadsFromTheBundleAndNamesItsAccount() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("start")
        launch(account).use { scenario ->
            awaitPage(scenario, START_TITLE)
            val expected = "$ORIGIN/login/#android-account=" + Uri.encode(account.name)
            assertEquals(expected, url(scenario))
            assertEquals(expected, evaluate(scenario, "location.href"))
            assertEquals(account.name, evaluate(scenario, "decodeURIComponent(location.hash.slice('#android-account='.length))"))
            assertEquals("The page's own script file comes from the fixture bundle", "object", evaluate(scenario, "typeof window.fixture"))
        }
    }

    @Test
    fun thePagePolicyRunsOnlyListedInlineScriptsRefusesEvalAndKeepsWebCryptoAndIndexedDb() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("policy")
        launch(account).use { scenario ->
            awaitPage(scenario, START_TITLE)
            val policy = probe(scenario, "policy")
            assertTrue("The inline script whose hash the policy lists must run: $policy", policy.optBoolean("hashedInline", false))
            assertFalse("An inline script the policy does not list must not run: $policy", policy.optBoolean("unhashedInline", true))
            assertEquals("eval must be refused: $policy", "EvalError", policy.optString("eval"))
            assertEquals("new Function must be refused: $policy", "EvalError", policy.optString("newFunction"))
            assertEquals("WebCrypto must work: $policy", SHA256_OF_ABC, policy.optString("digest"))
            assertEquals("IndexedDB must store and return a value: $policy", "stored", policy.optString("indexedDb"))
        }
    }

    @Test
    fun requestsOutsideTheBundleAreAnsweredLocallyOrRefused() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("boundary")
        launch(account).use { scenario ->
            awaitPage(scenario, START_TITLE)
            val boundary = probe(scenario, "boundary")

            val missing = boundary.getJSONObject("missing")
            assertEquals("A path the bundle lacks answers 404: $boundary", 404, missing.optInt("status", -1))
            assertTrue("A path the bundle lacks shows the bundled not-found page: $boundary",
                missing.optString("body").contains("<title>$NOT_FOUND_TITLE</title>"))

            val foreign = boundary.getJSONObject("foreign")
            assertFalse("A request to another host must get no answer: $boundary", foreign.has("status"))
            assertTrue("A request to another host must fail: $boundary", foreign.has("error"))

            assertEquals("A POST to the app's own address answers 405: $boundary",
                405, boundary.getJSONObject("post").optInt("status", -1))

            assertNotEquals("A frame must not load, not even a bundled page: $boundary",
                SECOND_TITLE, boundary.getJSONObject("frame").optString("title"))

            val worker = boundary.optString("serviceWorker")
            assertTrue("A service worker must not register: $boundary", worker == "unavailable" || worker.startsWith("rejected:"))

            assertEquals("The page is still the start page", START_TITLE, evaluate(scenario, "document.title"))
        }
    }

    @Test
    fun aScriptCannotNavigateToAnotherAddressButCanOpenABundledPage() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("navigation")
        launch(account).use { scenario ->
            awaitPage(scenario, START_TITLE)
            val start = url(scenario)
            evaluate(scenario, "window.fixtureMarker = 'kept'; location.href = 'https://foreign.invalid/away'; 'asked'")
            // One more request through the app gives the refused navigation time to be decided.
            assertEquals(200, probe(scenario, "ping").optInt("status", -1))
            assertEquals("The page that asked is still loaded", "kept", evaluate(scenario, "window.fixtureMarker"))
            assertEquals(START_TITLE, evaluate(scenario, "document.title"))
            assertEquals(start, url(scenario))

            evaluate(scenario, "location.href = '/calendar/'; 'asked'")
            awaitPage(scenario, SECOND_TITLE)
            assertEquals("$ORIGIN/calendar/", url(scenario))
        }
    }

    @Test
    fun eachAccountHasItsOwnStorageAndOpeningOneKeepsTheOthers() {
        if (refusedByAWebViewWithoutProfiles()) return
        val first = addHostedAccount("storage-first")
        val second = addHostedAccount("storage-second")
        launch(first).use { scenario ->
            awaitPage(scenario, START_TITLE)
            assertStored(scenario, null)
            store(scenario, "first")
        }
        launch(second).use { scenario ->
            awaitPage(scenario, START_TITLE)
            assertStored(scenario, null)
            store(scenario, "second")
        }
        launch(first).use { scenario ->
            awaitPage(scenario, START_TITLE)
            assertStored(scenario, "first")
        }
        launch(second).use { scenario ->
            awaitPage(scenario, START_TITLE)
            assertStored(scenario, "second")
        }
    }

    @Test
    fun removingTheAccountOfAnOpenScreenClosesIt() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("removed")
        launch(account).use { scenario ->
            awaitPage(scenario, START_TITLE)
            removeAccountAndWait(account)
            await("the screen to close after its account was removed") {
                if (scenario.state == Lifecycle.State.DESTROYED) true else null
            }
        }
    }

    @Test
    fun anAccountAddedAgainUnderItsOldNameStartsWithEmptyStorage() {
        if (refusedByAWebViewWithoutProfiles()) return
        val original = addHostedAccount("again", creationId = "first-row")
        launch(original).use { scenario ->
            awaitPage(scenario, START_TITLE)
            store(scenario, "original")
        }
        removeAccountAndWait(original)
        onMain {
            val calendar = WebCalendar.get()
            calendar.reconcileRows()
            val kept = calendar.records()!!.single { it.owner?.name == original.name }
            check(calendar.deleteKept(kept.offer()))
        }
        val replacement = addAccount(original.name, "second-row", HOSTED_SERVER)
        assertEquals(original, replacement)
        launch(replacement).use { scenario ->
            awaitPage(scenario, START_TITLE)
            assertStored(scenario, null)
        }
    }

    @Test
    fun launchesWithoutOneUsableHostedAccountShowTheMessageAndKeepRegisteredAccountsData() {
        if (refusedByAWebViewWithoutProfiles()) return
        val kept = addHostedAccount("kept")
        launch(kept).use { scenario ->
            awaitPage(scenario, START_TITLE)
            store(scenario, "kept")
        }

        val selfHosted = addAccount(uniqueName("self-hosted"), "self-hosted-row", "https://etebase.example.invalid/")
        launch(selfHosted).use { scenario -> assertShowsOnlyTheMessage(scenario, NEEDS_ACCOUNT) }

        val withoutCreationId = addAccount(uniqueName("no-creation-id"), null, HOSTED_SERVER)
        assertNull(manager.getUserData(withoutCreationId, AccountSettings.KEY_CREATION_ID))
        launch(withoutCreationId).use { scenario -> assertEquals(Lifecycle.State.DESTROYED, scenario.state) }

        launch(Account(uniqueName("never-added"), App.accountType)).use { scenario ->
            assertEquals(Lifecycle.State.DESTROYED, scenario.state)
        }

        // No refused launch touched stored web data: the registered account kept its own.
        launch(kept).use { scenario ->
            awaitPage(scenario, START_TITLE)
            assertStored(scenario, "kept")
        }
    }

    @Test
    fun recreationKeepsTheCurrentPageForTheSameAccount() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("recreation")
        launch(account).use { scenario ->
            awaitPage(scenario, START_TITLE)
            evaluate(scenario, "location.href = '/calendar/'; 'asked'")
            awaitPage(scenario, SECOND_TITLE)

            for ((path, title) in listOf("calendar" to SECOND_TITLE, "tasks" to "fixture tasks", "contacts" to "fixture contacts")) {
                if (path != "calendar") {
                    evaluate(scenario, "location.href = '/$path/'; 'asked'")
                    awaitPage(scenario, title)
                }
                scenario.recreate()
                awaitPage(scenario, title)
                assertEquals("$ORIGIN/$path/", url(scenario))
            }
            var canGoBack = false
            scenario.onActivity { activity -> canGoBack = activity.webViewForTesting?.canGoBack() == true }
            assertTrue("The restored history still has the start page behind the current one", canGoBack)
        }
    }

    @Test
    fun settingsOptInAndDashboardEntryAreExactAccountScoped() {
        val account = addHostedAccount("settings", optIn = false)
        val sibling = addHostedAccount("settings-sibling", optIn = false)
        val profileSupport = onMain { WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) }
        assertCalendarEntry(account, visible = false)
        settings(account).use { scenario ->
            scenario.onActivity { activity ->
                val preference = calendarSwitch(activity)
                assertFalse(preference.isChecked)
                assertEquals(profileSupport, preference.isEnabled)
                if (profileSupport) {
                    preference.performClick()
                    assertTrue(preference.isChecked)
                } else {
                    assertEquals(NEEDS_NEWER_WEBVIEW, preference.summary.toString())
                }
            }
        }
        assertCalendarEntry(account, visible = profileSupport)
        assertCalendarEntry(sibling, visible = false)
        assertNull(manager.getUserData(sibling, AccountSettings.KEY_WEB_CALENDAR_ENABLED))
        if (profileSupport) {
            launch(account).use { awaitPage(it, START_TITLE) }
            launch(sibling).use { assertEquals(Lifecycle.State.DESTROYED, it.state) }
        }
    }

    @Test
    fun aBuildWithoutTheBundleDisablesTheSwitchAndDoesNotOpenAWebView() {
        val appAssets = WebAppActivity.assetsOverride
        WebAppActivity.assetsOverride = context.createPackageContext("android", 0).assets
        try {
            val row = addHostedAccount("no-bundle", optIn = false)
            settings(row).use { settings ->
                settings.onActivity {
                    val preference = calendarSwitch(it)
                    assertFalse(preference.isChecked)
                    assertFalse(preference.isEnabled)
                    assertEquals(it.getString(R.string.web_calendar_missing_bundle), preference.summary)
                }
            }
            launch(row).use { assertShowsOnlyTheMessage(it, context.getString(R.string.web_calendar_missing_bundle)) }
            assertNull(manager.getUserData(row, AccountSettings.KEY_WEB_CALENDAR_ENABLED))
        } finally {
            WebAppActivity.assetsOverride = appAssets
        }
    }

    @Test
    fun buildGateHidesEntryAndRejectsDirectAndRestoredLaunches() {
        val fresh = addHostedAccount("gate-fresh", optIn = false)
        val withProfile = onMain { WebCalendar.supportsProfiles() }
        val seeded = if (withProfile) addHostedAccount("gate-seeded") else null
        val accounts = listOfNotNull(fresh, seeded)

        WebHomeGateOverride.forceOff = true
        for (account in accounts) {
            val row = identity(account)
            settings(account).use { page ->
                page.onActivity { assertFalse(calendarSwitch(it).isVisible) }
            }
            assertCalendarEntry(account, visible = false)
            onMain {
                val calendar = WebCalendar.get()
                assertEquals(WebCalendar.Availability.BUILD_DISABLED, calendar.availability(row))
                assertFalse(calendar.enable(row))
                assertNull(calendar.enabledProfile(row))
            }
            launch(account).use { assertShowsOnlyTheMessage(it, context.getString(R.string.web_calendar_missing_bundle)) }
        }
        assertNull(manager.getUserData(fresh, AccountSettings.KEY_WEB_CALENDAR_ENABLED))

        if (seeded != null) {
            WebHomeGateOverride.forceOff = false
            launch(seeded).use { page ->
                awaitPage(page, START_TITLE)
                WebHomeGateOverride.forceOff = true
                page.recreate()
                assertShowsOnlyTheMessage(page, context.getString(R.string.web_calendar_missing_bundle))
            }
            onMain {
                assertEquals(WebCalendarProfileState.ACTIVE, WebCalendar.get().ownProfile(identity(seeded))?.state)
            }
        }
    }

    @Test
    fun buildGateStillAllowsConfirmedSignOutOfAnAccountWithLiveWebData() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("gate-sign-out")
        val row = identity(account)
        val profile = onMain {
            checkNotNull(WebCalendar.get().enabledProfile(row)).also {
                ProfileStore.getInstance().getOrCreateProfile(it.name)
            }
        }
        WebHomeGateOverride.forceOff = true

        withDashboard(account) { dashboard ->
            fun startSignOut() = dashboard.onActivity {
                val menu = it.findViewById<NavigationView>(R.id.nav_view).menu
                assertTrue(it.onNavigationItemSelected(menu.findItem(R.id.nav_logout)))
            }
            fun assertOpenUnavailable() {
                onView(withId(R.id.web_calendar_choice_open)).inRoot(isDialog()).check { view, missing ->
                    if (missing != null) throw missing
                    assertEquals(View.GONE, checkNotNull(view).visibility)
                }
            }

            startSignOut()
            assertOpenUnavailable()
            onView(withId(R.id.web_calendar_choice_keep)).inRoot(isDialog()).perform(click())
            assertEquals(row, identity(account))
            onMain {
                assertEquals(WebCalendarProfileState.ACTIVE, WebCalendar.get().ownProfile(row)?.state)
                assertFalse(WebCalendar.get().allowsRemoval(row))
            }

            startSignOut()
            assertOpenUnavailable()
            onView(withId(R.id.web_calendar_choice_delete)).inRoot(isDialog()).perform(click())
            onMain {
                assertEquals(WebCalendarProfileState.DELETE,
                    WebCalendar.get().records()!!.single { it.name == profile.name }.state)
            }
            assertEquals(row, identity(account))
            onView(withText(R.string.navigation_drawer_logout)).inRoot(isDialog()).perform(click())
            await("the exact account to be removed") {
                Unit.takeIf { account !in manager.getAccountsByType(account.type) }
            }
        }
    }

    @Test
    fun cancelKeepsTheLiveViewAndDeleteRequiresANewGeneration() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("disable")
        val unrelated = addHostedAccount("disable-sibling", optIn = false)
        val row = identity(account)
        val original = onMain { checkNotNull(WebCalendar.get().enabledProfile(row)) }
        launch(account).use { page ->
            awaitPage(page, START_TITLE)
            store(page, "before-disable")
            // A second ActivityScenario launch clears the task. Open Settings from the live view instead.
            page.onActivity { it.startActivity(settingsIntent(account)) }
            val preferences = await("Settings to resume above the live web calendar") {
                onMain {
                    ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                        .filterIsInstance<AppSettingsActivity>().singleOrNull()
                }
            }
            try {
                onMain { calendarSwitch(preferences).performClick() }
                removeAccountAndWait(unrelated)
                onMain {
                    WebCalendar.get().reconcileRows()
                    assertEquals(WebCalendarProfileState.ASKING_ACTIVE, WebCalendar.get().enabledProfile(row)?.state)
                }
                page.onActivity { assertTrue(it.webViewForTesting != null) }
                assertCalendarChoiceActions()
                onView(withId(R.id.web_calendar_choice_keep)).inRoot(isDialog()).perform(click())
                onMain { assertEquals(original, WebCalendar.get().enabledProfile(row)) }
                onMain { calendarSwitch(preferences).performClick() }
                onView(withId(R.id.web_calendar_choice_delete)).inRoot(isDialog()).perform(click())
                await("the deleted profile's view to close") {
                    true.takeIf { page.state == Lifecycle.State.DESTROYED }
                }
                onMain {
                    val calendar = WebCalendar.get()
                    assertNull(calendar.enabledProfile(row))
                    assertEquals(WebCalendarProfileState.DELETE,
                        calendar.records()!!.single { it.name == original.name }.state)
                    assertTrue(original.name in ProfileStore.getInstance().allProfileNames)
                }
                onMain { calendarSwitch(preferences).performClick() }
            } finally {
                onMain { preferences.finish() }
            }
        }
        launch(account).use { page ->
            awaitPage(page, START_TITLE)
            assertStored(page, null)
        }
        onMain { assertNotEquals(original.name, WebCalendar.get().enabledProfile(row)?.name) }
    }

    @Test
    fun readdedRowInThisProcessOffersKeptDataAndRejectsAStaleDelete() {
        if (refusedByAWebViewWithoutProfiles()) return
        val old = addHostedAccount("recover")
        val originalRow = identity(old)
        val staleLaunch = WebAppActivity.newIntent(context, old, originalRow.creationId)
        launch(old).use { page ->
            awaitPage(page, START_TITLE)
            store(page, "kept-data")
        }
        removeAccountAndWait(old)
        val different = addHostedAccount("different-address", optIn = false)
        settings(different).use { preferences ->
            preferences.onActivity {
                assertTrue(calendarSwitch(it).isEnabled)
                assertTrue(keptPreferences(it).isEmpty())
            }
        }
        val selfHosted = addAccount(old.name, "self-hosted-row", "https://etebase.example.invalid/", optIn = false)
        settings(selfHosted).use { preferences ->
            preferences.onActivity {
                assertFalse(calendarSwitch(it).isEnabled)
                assertTrue(keptPreferences(it).isEmpty())
            }
        }
        removeAccountAndWait(selfHosted)
        val replacement = addAccount(old.name, "replacement-row", HOSTED_SERVER, optIn = false)
        ActivityScenario.launch<WebAppActivity>(staleLaunch).use {
            assertEquals(Lifecycle.State.DESTROYED, it.state)
        }
        val offer = onMain {
            WebCalendar.get().reconcileRows()
            WebCalendar.get().records()!!.single { it.owner == originalRow }.offer()
        }
        settings(replacement).use { preferences ->
            preferences.onActivity {
                assertFalse(calendarSwitch(it).isEnabled)
                keptPreferences(it).single().performClick()
            }
            assertCalendarChoiceActions(kept = true)
            onView(withId(R.id.web_calendar_choice_open)).inRoot(isDialog()).perform(click())
            onView(withId(android.R.id.button1)).inRoot(isDialog()).perform(click())
            onMain {
                val calendar = WebCalendar.get()
                assertEquals(offer.profileName, calendar.enabledProfile(identity(replacement))?.name)
                assertFalse(calendar.deleteKept(offer))
            }
            UiDevice.getInstance(instrumentation).pressBack()
        }
        launch(replacement).use { page ->
            awaitPage(page, START_TITLE)
            assertStored(page, "kept-data")
        }
    }

    @Test
    fun dashboardSignOutAsksAboutTheOpenCalendarBeforePendingNotesOrSyncCancellation() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("sign-out")
        val row = identity(account)
        val profile = onMain { checkNotNull(WebCalendar.get().enabledProfile(row)) }
        val notes = PendingNotesStore.forIdentity(context, row.type, row.name, row.creationId)
        assertTrue(notes.saveLocal("fixture-note", "b1", "r1", byteArrayOf(1, 2, 3, 4),
            isCreate = false, notebookCopy = ByteArray(4)) is PendingNotesStore.SaveOutcome.Saved)
        val pending = notes.unsynced()
        assertEquals(1, pending.count)

        val active = ActiveAccountManager.getActiveIdentity(context)
        val bootstrap = App.postLoginBootstrapSucceeded
        val factory = CurrentAccountSignOutViewModel.seamsFactory
        val notifications = context.getSharedPreferences("notification_permissions", Context.MODE_PRIVATE)
        val requested = "post_notifications_requested"
        val permissionMarker = notifications.all[requested] as? Boolean
        val cancellations = CopyOnWriteArrayList<Pair<String, String>>()
        CurrentAccountSignOutViewModel.seamsFactory = { appContext, exact, generation ->
            val android = AndroidCurrentAccountSignOut(appContext, exact, generation)
            object : CurrentAccountSignOutCoordinator.Seams by android {
                override fun cancelSync(identity: Pair<String, String>) {
                    cancellations += identity
                    android.cancelSync(identity)
                }
            }
        }
        try {
            App.postLoginBootstrapSucceeded = true
            NotificationUtils.markPermissionRequested(context)
            launch(account).use { page ->
                awaitPage(page, START_TITLE)
                page.onActivity { it.startActivity(AccountActivity.newIntent(context, account, row.creationId)) }
                val dashboard = await("the dashboard to resume above the live web calendar") {
                    onMain {
                        ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                            .filterIsInstance<AccountActivity>().singleOrNull()
                    }
                }
                try {
                    onMain {
                        val menu = dashboard.findViewById<NavigationView>(R.id.nav_view).menu
                        assertTrue(dashboard.onNavigationItemSelected(menu.findItem(R.id.nav_logout)))
                        assertEquals(WebCalendarProfileState.ASKING_ACTIVE, WebCalendar.get().enabledProfile(row)?.state)
                    }
                    page.onActivity { assertTrue(it.webViewForTesting != null) }
                    assertEquals(row, identity(account))
                    assertEquals(pending, notes.unsynced())
                    assertTrue(cancellations.isEmpty())

                    assertCalendarChoiceActions()
                    onView(withId(R.id.web_calendar_choice_delete)).inRoot(isDialog()).perform(click())
                    await("the calendar view to close") { true.takeIf { page.state == Lifecycle.State.DESTROYED } }
                    onMain {
                        assertEquals(WebCalendarProfileState.DELETE,
                            WebCalendar.get().records()!!.single { it.name == profile.name }.state)
                    }
                    awaitNotesDialog(dashboard, UnsyncedNotesSignOutPolicy.Step.COUNT)
                    onView(withText(R.string.notes_sign_out_without_syncing)).inRoot(isDialog()).perform(click())
                    assertEquals(row, identity(account))
                    assertEquals(pending, notes.unsynced())
                    assertTrue(cancellations.isEmpty())
                    awaitNotesDialog(dashboard, UnsyncedNotesSignOutPolicy.Step.DISCARD)
                    onView(withText(R.string.notes_discard_and_sign_out)).inRoot(isDialog()).perform(click())
                    await("sign-out to remove the account") {
                        true.takeIf { account !in manager.getAccountsByType(account.type) }
                    }
                    assertEquals(listOf(row.type to row.name), cancellations.toList())
                    await("sign-out to discard the pending Note") {
                        true.takeIf { !PendingNotesStore.forIdentity(context, row.type, row.name, row.creationId)
                            .unsynced().anything }
                    }
                } finally {
                    onMain { dashboard.finish() }
                }
            }
        } finally {
            CurrentAccountSignOutViewModel.seamsFactory = factory
            App.postLoginBootstrapSucceeded = bootstrap
            notifications.edit().apply {
                if (permissionMarker == null) remove(requested) else putBoolean(requested, permissionMarker)
            }.commit()
            if (active != null) ActiveAccountManager.setActiveAccount(context, active)
            else ActiveAccountManager.clearIfActive(context, row.name, row.creationId)
            if (account in manager.getAccountsByType(account.type)) notes.discardStore(pending)
        }
    }

    @Test
    fun systemAndSetupRemovalBothVetoBeforeDeletingTheProfileOrAccount() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("guard")
        val row = identity(account)
        val original = onMain { checkNotNull(WebCalendar.get().enabledProfile(row)) }
        val hold = PendingNotesStore.RemovalHold()
        try {
            assertFalse(GuardedRecoveryRemoval.allowsOnDevice(context, account, hold))
        } finally {
            hold.release()
        }
        val accepted = manager.removeAccount(account, null, null, null).getResult(20, TimeUnit.SECONDS)
        assertFalse(accepted.getBoolean(AccountManager.KEY_BOOLEAN_RESULT))
        assertTrue(account in manager.getAccountsByType(account.type))
        onMain { assertEquals(original, WebCalendar.get().enabledProfile(row)) }
        launch(account).use { awaitPage(it, START_TITLE) }
    }

    @Test
    fun setupRemovalAlreadyAdmittedKeepsTheProfileEnabledBeforeRemoval() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("guard-first", optIn = false)
        val row = identity(account)
        assertTrue(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.RECOVERY_REQUIRED))
        val registry = AccountCreationRegistry.open(context)
        assertTrue(registry.prepare(AccountCreationRegistry.Record(row.name, row.creationId,
            AccountCreationRegistry.Phase.RECOVERY_REQUIRED, System.currentTimeMillis(), row.type)))
        val hook = GuardedRecoveryRemoval.afterGuardForTest
        val enabled = AtomicReference<Result<String>>()
        val cookie = "admitted-removal=kept"
        GuardedRecoveryRemoval.afterGuardForTest = {
            enabled.set(runCatching {
                val written = CountDownLatch(1)
                val accepted = AtomicReference<Boolean>()
                val profile = onMain {
                    val calendar = WebCalendar.get()
                    check(calendar.current(row))
                    check(calendar.enabledProfile(row) == null)
                    check(calendar.enable(row))
                    checkNotNull(calendar.enabledProfile(row)).also {
                        ProfileStore.getInstance().getOrCreateProfile(it.name).cookieManager.setCookie(
                            ORIGIN, "$cookie; Path=/; Secure",
                        ) { result ->
                            accepted.set(result)
                            written.countDown()
                        }
                    }
                }
                check(written.await(10, TimeUnit.SECONDS) && accepted.get())
                profile.name
            })
        }
        try {
            ActivityScenario.launch<PostLoginSetupActivity>(
                PostLoginSetupActivity.newIntent(context, account, row.creationId),
            ).use { setup ->
                setup.onActivity {
                    val remove = it.findViewById<View>(R.id.setup_remove_incomplete)
                    assertTrue(remove.isShown)
                    assertTrue(remove.performClick())
                }
                val name = await("setup to admit removal and enable the profile before removing the row") {
                    enabled.get()
                }.getOrThrow()
                await("setup to complete the admitted removal") {
                    true.takeIf { account !in manager.getAccountsByType(account.type) &&
                        registry.get(row.type, row.name) == null }
                }
                onMain {
                    val calendar = WebCalendar.get()
                    calendar.reconcileRows()
                    assertNull(calendar.enabledProfile(row))
                    val kept = calendar.ownProfile(row)
                    assertEquals(name, kept?.name)
                    assertEquals(WebCalendarProfileState.KEPT, kept?.state)
                    val stored = ProfileStore.getInstance().getProfile(name)?.cookieManager?.getCookie(ORIGIN)
                    assertEquals(cookie, stored)
                }
            }
        } finally {
            GuardedRecoveryRemoval.afterGuardForTest = hook
            registry.clearOwned(row.type, row.name, row.creationId)
        }
    }

    @Test
    fun realSystemBackClosesTheFixtureDialogBeforeLeavingTheCalendar() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("back")
        launch(account).use { page ->
            awaitPage(page, START_TITLE)
            val original = url(page)
            val button = JSONObject(evaluate(page, """
                const editor = document.createElement('dialog');
                editor.id = 'fixture-editor';
                document.body.appendChild(editor);
                const open = document.createElement('button');
                open.textContent = 'Open fixture editor';
                document.body.prepend(open);
                open.addEventListener('click', () => {
                    history.pushState({editor: true}, '', '#fixture-editor');
                    window.addEventListener('popstate', () => editor.close(), {once: true});
                    editor.showModal();
                });
                const bounds = open.getBoundingClientRect();
                JSON.stringify({x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2,
                    viewportWidth: window.innerWidth});
            """.trimIndent()) as String)
            val point = IntArray(2)
            page.onActivity { activity ->
                val view = checkNotNull(activity.webViewForTesting)
                view.getLocationOnScreen(point)
                val scale = view.width / button.getDouble("viewportWidth")
                point[0] += (button.getDouble("x") * scale).toInt()
                point[1] += (button.getDouble("y") * scale).toInt()
            }
            val device = UiDevice.getInstance(instrumentation)
            device.click(point[0], point[1])
            await("a real tap to open the fixture editor") {
                true.takeIf { evaluateOrNull(page, "document.getElementById('fixture-editor').open") == true }
            }
            page.onActivity { assertTrue("the editor added a history entry", it.webViewForTesting?.canGoBack() == true) }
            device.pressBack()
            await("system Back to close the fixture editor") {
                assertNotEquals("system Back closed the entire activity", Lifecycle.State.DESTROYED, page.state)
                true.takeIf { evaluateOrNull(page, "document.getElementById('fixture-editor').open") == false }
            }
            assertEquals(original, url(page))
            assertEquals(START_TITLE, evaluate(page, "document.title"))
        }
    }

    @Test
    fun realSystemBackClosesNestedDialogsThenTraversesTasksAndContacts() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("tabs-back")
        val device = UiDevice.getInstance(instrumentation)
        launch(account).use { page ->
            awaitPage(page, START_TITLE)
            // Login replaces its history entry when it opens Calendar.
            evaluate(page, "location.replace('/calendar/'); 'asked'")
            awaitPage(page, SECOND_TITLE)
            for ((path, title) in listOf("tasks" to "fixture tasks", "contacts" to "fixture contacts")) {
                // Chromium can skip entries made by pages that navigate without a user gesture.
                evaluate(page, """
                    const link = document.createElement('a');
                    link.id = 'fixture-tab';
                    link.href = '/$path/';
                    link.textContent = '$title';
                    document.body.prepend(link);
                    'ready';
                """.trimIndent())
                tapFixtureElement(page, device, "fixture-tab")
                awaitPage(page, title)
                assertEquals("$ORIGIN/$path/", url(page))
            }
            evaluate(page, """
                const editor = document.createElement('dialog');
                const confirm = document.createElement('dialog');
                editor.id = 'fixture-editor';
                confirm.id = 'fixture-confirm';
                document.body.append(editor, confirm);
                function addOpenButton(parent, id, dialog, depth) {
                    const button = document.createElement('button');
                    button.id = id;
                    button.textContent = id;
                    parent.prepend(button);
                    button.addEventListener('click', () => {
                        history.pushState({depth}, '');
                        dialog.showModal();
                    });
                }
                addOpenButton(document.body, 'open-editor', editor, 1);
                addOpenButton(editor, 'open-confirm', confirm, 2);
                confirm.textContent = 'Confirm';
                window.addEventListener('popstate', (event) => {
                    const depth = event.state?.depth ?? 0;
                    if (depth < 2) confirm.close();
                    if (depth < 1) editor.close();
                });
                'ready';
            """.trimIndent())
            tapFixtureElement(page, device, "open-editor")
            await("the fixture editor to open") {
                true.takeIf {
                    evaluateOrNull(page, "document.getElementById('fixture-editor')?.open && history.state?.depth === 1") == true
                }
            }
            tapFixtureElement(page, device, "open-confirm")
            await("the fixture confirmation to open") {
                true.takeIf {
                    evaluateOrNull(page, "document.getElementById('fixture-confirm')?.open && history.state?.depth === 2") == true
                }
            }
            device.pressBack()
            await("Back to close only the confirmation") {
                assertNotEquals("Back from the confirmation closed the activity", Lifecycle.State.DESTROYED, page.state)
                true.takeIf { evaluateOrNull(page, "document.getElementById('fixture-editor')?.open === true && document.getElementById('fixture-confirm')?.open === false") == true }
            }
            device.pressBack()
            await("Back to close the editor") {
                assertNotEquals("Back from the editor closed the activity", Lifecycle.State.DESTROYED, page.state)
                true.takeIf { evaluateOrNull(page, "document.getElementById('fixture-editor')?.open === false") == true }
            }
            assertEquals("$ORIGIN/contacts/", url(page))
            device.pressBack()
            awaitPage(page, "fixture tasks")
            assertEquals("$ORIGIN/tasks/", url(page))
            device.pressBack()
            awaitPage(page, SECOND_TITLE)
            assertEquals("$ORIGIN/calendar/", url(page))
            device.pressBack()
            await("Back from Calendar to close the activity") {
                true.takeIf { page.state == Lifecycle.State.DESTROYED }
            }
        }
    }

    @Test
    fun realSystemBackTwiceKeepsTheEditorAndDraftWhileSaving() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("busy-back")
        val device = UiDevice.getInstance(instrumentation)
        launch(account).use { page ->
            awaitPage(page, START_TITLE)
            evaluate(page, "location.replace('/tasks/'); 'asked'")
            awaitPage(page, "fixture tasks")
            await("the React fixture and production Back hook to load") {
                true.takeIf { evaluateOrNull(page, "typeof window.overlayBackFixture?.mount === 'function'") == true }
            }
            evaluate(page, "window.overlayBackFixture.mount(); 'mounted'")
            await("the editor button to render") {
                true.takeIf { evaluateOrNull(page, "!!document.getElementById('fixture-open')") == true }
            }
            tapFixtureElement(page, device, "fixture-open")
            val overlay = await("the editor to register its history entry") {
                evaluateOrNull(page, "history.state?.silentsuiteAndroidOverlays?.[0]") as? String
            }
            evaluate(page, """
                window.originalEditor = document.getElementById('fixture-editor');
                document.getElementById('fixture-draft').value = 'Pending draft';
                window.fixtureBacks = 0;
                window.addEventListener('popstate', (event) => {
                    if (!event.state?.silentsuiteAndroidOverlays?.length) window.fixtureBacks++;
                });
                'ready';
            """.trimIndent())
            tapFixtureElement(page, device, "fixture-save")
            await("the save to start") {
                true.takeIf { evaluateOrNull(page, "window.originalEditor.getAttribute('aria-busy')") == "true" }
            }
            for (press in 1..2) {
                device.pressBack()
                await("Back $press to return to the editor entry") {
                    assertNotEquals("Back $press closed the activity during save", Lifecycle.State.DESTROYED, page.state)
                    true.takeIf {
                        evaluateOrNull(page, """
                            window.fixtureBacks === $press &&
                                history.state?.silentsuiteAndroidOverlays?.[0] === '$overlay'
                        """.trimIndent()) == true
                    }
                }
                assertEquals(true, evaluate(page, "document.getElementById('fixture-editor') === window.originalEditor"))
                assertEquals("Pending draft", evaluate(page, "document.getElementById('fixture-draft').value"))
                assertEquals("true", evaluate(page, "window.originalEditor.getAttribute('aria-busy')"))
                assertEquals("$ORIGIN/tasks/", url(page))
                assertEquals(Lifecycle.State.RESUMED, page.state)
            }
            evaluate(page, "window.overlayBackFixture.finishSave(); 'finished'")
            await("the save to finish") {
                true.takeIf { evaluateOrNull(page, "window.originalEditor.getAttribute('aria-busy')") == "false" }
            }
            device.pressBack()
            await("Back to dismiss the editor after the save") {
                assertNotEquals("Back closed the activity before dismissing the editor", Lifecycle.State.DESTROYED, page.state)
                true.takeIf { evaluateOrNull(page, "document.getElementById('fixture-editor') === null") == true }
            }
            assertEquals("$ORIGIN/tasks/", url(page))
            device.pressBack()
            await("Back from Tasks to close the activity") {
                true.takeIf { page.state == Lifecycle.State.DESTROYED }
            }
        }
    }

    private fun tapFixtureElement(page: ActivityScenario<WebAppActivity>, device: UiDevice, id: String) {
        val bounds = JSONObject(evaluate(page, """
            (() => {
                const rect = document.getElementById('$id').getBoundingClientRect();
                return JSON.stringify({x: rect.x + rect.width / 2, y: rect.y + rect.height / 2,
                    viewportWidth: window.innerWidth});
            })();
        """.trimIndent()) as String)
        val point = IntArray(2)
        page.onActivity { activity ->
            val view = checkNotNull(activity.webViewForTesting)
            view.getLocationOnScreen(point)
            val scale = view.width / bounds.getDouble("viewportWidth")
            point[0] += (bounds.getDouble("x") * scale).toInt()
            point[1] += (bounds.getDouble("y") * scale).toInt()
        }
        assertTrue(device.click(point[0], point[1]))
    }

    private fun assertCalendarChoiceActions(kept: Boolean = false) {
        val actions = listOf(
            R.id.web_calendar_choice_open to if (kept) R.string.web_calendar_open_kept else R.string.web_calendar_open_to_sync,
            R.id.web_calendar_choice_keep to if (kept) R.string.web_calendar_keep else android.R.string.cancel,
            R.id.web_calendar_choice_delete to if (kept) R.string.web_calendar_delete_kept else R.string.web_calendar_delete_data,
        )
        var previousBottom = 0
        for ((id, label) in actions) {
            onView(withId(id)).inRoot(isDialog()).check { view, missing ->
                if (missing != null) throw missing
                val button = view as TextView
                assertTrue(button.isShown)
                val text = button.transformationMethod?.getTransformation(button.text, button) ?: button.text
                assertEquals(button.context.getString(label), text.toString())
                val layout = checkNotNull(button.layout)
                assertEquals("The full $text label must fit", text.length, layout.getLineEnd(layout.lineCount - 1))
                for (line in 0 until layout.lineCount) {
                    assertEquals("$text must not be ellipsized", 0, layout.getEllipsisCount(line))
                }
                assertTrue("$text must be below the preceding action", button.top >= previousBottom)
                previousBottom = button.bottom
                val color = if (id == R.id.web_calendar_choice_delete) R.color.semantic_error else R.color.semantic_action_text
                assertEquals(ContextCompat.getColor(button.context, color), button.currentTextColor)
            }
        }
    }

    // --- WebViews without storage profiles ---

    /**
     * On a WebView without storage profiles, checks that the screen refuses a
     * usable account with its message and creates no web view, and returns true.
     */
    private fun refusedByAWebViewWithoutProfiles(): Boolean {
        if (onMain { WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) }) return false
        val account = addHostedAccount("old-webview")
        launch(account).use { scenario -> assertShowsOnlyTheMessage(scenario, NEEDS_NEWER_WEBVIEW) }
        return true
    }

    // --- accounts ---

    private fun uniqueName(prefix: String) = "webapp-$prefix-${System.nanoTime()}@example.invalid"

    private fun addHostedAccount(prefix: String, creationId: String = "$prefix-row", optIn: Boolean = true): Account =
        addAccount(uniqueName(prefix), creationId, HOSTED_SERVER, optIn)

    private fun addAccount(name: String, creationId: String?, server: String, optIn: Boolean = true): Account {
        val account = Account(name, App.accountType)
        check(manager.addAccountExplicitly(account, null, null)) { "could not add $name" }
        added[account] = creationId
        // Fixture rows are not synced: no adapter may schedule work for them.
        ContentResolver.getSyncAdapterTypes()
            .filter { it.accountType == account.type }
            .forEach { adapter ->
                ContentResolver.setSyncAutomatically(account, adapter.authority, false)
                ContentResolver.setIsSyncable(account, adapter.authority, 0)
                ContentResolver.removePeriodicSync(account, adapter.authority, Bundle())
            }
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_SETTINGS_VERSION, AccountSettings.CURRENT_VERSION.toString()))
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_URI, server))
        if (creationId != null) check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, creationId))
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_LIMITED_INTEGRATIONS, "true"))
        check(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.COMPLETE))
        if (optIn && server == HOSTED_SERVER && creationId != null) onMain {
            val calendar = WebCalendar.get()
            val row = ExactAccountIdentity(account.type, account.name, creationId)
            if (calendar.availability(row) == WebCalendar.Availability.AVAILABLE) {
                check(calendar.enable(row)) { "could not enable fixture web calendar" }
                checkNotNull(calendar.enabledProfile(row))
            }
        }
        return account
    }

    private fun identity(account: Account) = ExactAccountIdentity(account.type, account.name,
        checkNotNull(manager.getUserData(account, AccountSettings.KEY_CREATION_ID)))

    private fun settings(account: Account): ActivityScenario<AppSettingsActivity> =
        ActivityScenario.launch(settingsIntent(account))

    private fun settingsIntent(account: Account) =
        AppSettingsActivity.newIntent(context, account, identity(account).creationId, SettingsCategory.ACCOUNT)

    private fun category(activity: AppSettingsActivity): AppSettingsActivity.CategoryFragment {
        activity.supportFragmentManager.executePendingTransactions()
        return activity.supportFragmentManager.findFragmentById(android.R.id.content) as AppSettingsActivity.CategoryFragment
    }

    private fun calendarSwitch(activity: AppSettingsActivity) =
        checkNotNull(category(activity).findPreference<SwitchPreferenceCompat>("web_calendar_enabled"))

    private fun keptPreferences(activity: AppSettingsActivity): List<androidx.preference.Preference> {
        val experimental = checkNotNull(category(activity).findPreference<PreferenceCategory>("experimental"))
        return (0 until experimental.preferenceCount).map(experimental::getPreference)
            .filter { it.title == activity.getString(R.string.web_calendar_data_title) }
    }

    private fun assertCalendarEntry(account: Account, visible: Boolean) {
        withDashboard(account) { dashboard ->
            dashboard.onActivity { activity ->
                val menu = activity.findViewById<NavigationView>(R.id.nav_view).menu
                assertEquals(visible, menu.findItem(R.id.nav_web_calendar).isVisible)
            }
        }
    }

    private fun withDashboard(account: Account, block: (ActivityScenario<AccountActivity>) -> Unit) {
        val active = ActiveAccountManager.getActiveIdentity(context)
        val bootstrap = App.postLoginBootstrapSucceeded
        val row = identity(account)
        val route = AccountActivity.newIntent(context, account, row.creationId)
        val notifications = context.getSharedPreferences("notification_permissions", Context.MODE_PRIVATE)
        val requested = "post_notifications_requested"
        val permissionMarker = notifications.all[requested] as? Boolean
        try {
            App.postLoginBootstrapSucceeded = true
            NotificationUtils.markPermissionRequested(context)
            ActivityScenario.launch<AccountActivity>(route).use(block)
        } finally {
            App.postLoginBootstrapSucceeded = bootstrap
            notifications.edit().apply {
                if (permissionMarker == null) remove(requested) else putBoolean(requested, permissionMarker)
            }.commit()
            if (active != null) ActiveAccountManager.setActiveAccount(context, active)
            else ActiveAccountManager.clearIfActive(context, row.name, row.creationId)
        }
    }

    private fun removeAccountAndWait(account: Account) {
        if (account !in manager.getAccountsByType(account.type)) return
        check(account in added && manager.getUserData(account, AccountSettings.KEY_CREATION_ID) == added[account])
        val completed = CountDownLatch(1)
        AndroidCompat.removeAccount(manager, account) { completed.countDown() }
        assertTrue("Timed out removing ${account.name}", completed.await(10, TimeUnit.SECONDS))
        await("account ${account.name} to be gone", 5_000) {
            if (account !in manager.getAccountsByType(account.type)) true else null
        }
    }

    private fun markFixtureProfilesForDeletion() {
        onMain {
            val calendar = WebCalendar.get()
            calendar.reconcileRows()
            for (profile in calendar.records().orEmpty()) {
                val owner = profile.owner ?: continue
                if (Account(owner.name, owner.type) !in added) continue
                when (profile.state) {
                    WebCalendarProfileState.KEPT -> check(calendar.deleteKept(profile.offer()))
                    WebCalendarProfileState.ACTIVE -> {
                        val choice = checkNotNull(calendar.beginChoice(owner))
                        checkNotNull(calendar.settleChoice(choice, delete = true))
                    }
                    else -> Unit
                }
            }
        }
    }

    // --- the screen ---

    private fun launch(account: Account): ActivityScenario<WebAppActivity> {
        val creationId = manager.getUserData(account, AccountSettings.KEY_CREATION_ID)
        val intent = WebAppActivity.newIntent(context, account, creationId)
        return ActivityScenario.launch<WebAppActivity>(intent)
    }

    private fun assertShowsOnlyTheMessage(scenario: ActivityScenario<WebAppActivity>, message: String) {
        val texts = ArrayList<String>()
        var webViews = 0
        var held: WebView? = null
        scenario.onActivity { activity ->
            held = activity.webViewForTesting
            walk(activity.window.decorView) { view ->
                if (view is TextView) texts += view.text.toString()
                if (view is WebView) webViews++
            }
        }
        assertTrue("Expected the message \"$message\" on screen, found $texts", message in texts)
        assertNull("The screen must hold no web view", held)
        assertEquals("The screen must show no web view", 0, webViews)
    }

    private fun walk(view: View, visit: (View) -> Unit) {
        visit(view)
        if (view is ViewGroup) for (index in 0 until view.childCount) walk(view.getChildAt(index), visit)
    }

    private fun url(scenario: ActivityScenario<WebAppActivity>): String? {
        var url: String? = null
        scenario.onActivity { activity -> url = activity.webViewForTesting?.url }
        return url
    }

    // --- the page ---

    /** Waits until the fixture page with this title has loaded and its script file has run. */
    private fun awaitPage(scenario: ActivityScenario<WebAppActivity>, title: String) {
        val script = "document.readyState === 'complete' && window.fixture ? document.title : null"
        var last: Any? = null
        try {
            await("the page titled \"$title\"") {
                last = evaluateOrNull(scenario, script)
                if (last == title) true else null
            }
        } catch (e: AssertionError) {
            throw AssertionError("${e.message}; last title: $last, address: ${url(scenario)}", e)
        }
    }

    /** Starts a probe of the fixture's script file and returns what it found. */
    private fun probe(scenario: ActivityScenario<WebAppActivity>, name: String): JSONObject {
        evaluate(scenario, "window.fixture.run('$name')")
        val result = JSONObject(await("the $name probe") { evaluateOrNull(scenario, "window.fixture.result('$name')") as? String })
        assertFalse("The $name probe failed: $result", result.has("error"))
        return result.getJSONObject("value")
    }

    private fun store(scenario: ActivityScenario<WebAppActivity>, value: String) {
        val stored = JSONObject(evaluate(scenario, "window.fixture.store('$value')") as String)
        assertEquals("localStorage keeps what was written: $stored", value, stored.optString("local"))
        assertEquals("The cookie that was set is readable: $stored", value, stored.optString("cookie"))
    }

    /** Asserts what localStorage and the cookie hold; null means neither holds anything. */
    private fun assertStored(scenario: ActivityScenario<WebAppActivity>, value: String?) {
        val stored = JSONObject(evaluate(scenario, "window.fixture.stored()") as String)
        val local = if (stored.isNull("local")) null else stored.getString("local")
        val cookie = if (stored.isNull("cookie")) null else stored.getString("cookie")
        assertEquals("localStorage: $stored", value, local)
        assertEquals("cookie: $stored", value, cookie)
    }

    /** Runs a script in the page and returns its decoded value; fails when the page does not answer. */
    private fun evaluate(scenario: ActivityScenario<WebAppActivity>, script: String): Any? {
        val answer = evaluateRaw(scenario, script, 15_000)
        assertTrue("The page did not answer: $script", answer != null)
        return decode(answer!!)
    }

    /** Like [evaluate], but null when the page does not answer, as can happen while a page is replaced. */
    private fun evaluateOrNull(scenario: ActivityScenario<WebAppActivity>, script: String): Any? =
        evaluateRaw(scenario, script, 5_000)?.let { decode(it) }

    private fun decode(json: String): Any? {
        val value = JSONTokener(json).nextValue()
        return if (value == JSONObject.NULL) null else value
    }

    private fun evaluateRaw(scenario: ActivityScenario<WebAppActivity>, script: String, timeoutMillis: Long): String? {
        val answered = CountDownLatch(1)
        val answer = AtomicReference<String?>()
        var present = false
        scenario.onActivity { activity ->
            val view = activity.webViewForTesting ?: return@onActivity
            present = true
            view.evaluateJavascript(script) { value ->
                answer.set(value ?: "null")
                answered.countDown()
            }
        }
        assertTrue("The screen shows no web view", present)
        return if (answered.await(timeoutMillis, TimeUnit.MILLISECONDS)) answer.get() else null
    }

    // --- waiting ---

    private fun awaitNotesDialog(dashboard: AccountActivity, step: UnsyncedNotesSignOutPolicy.Step) {
        await("the Notes $step prompt") {
            onMain {
                val fragment = dashboard.supportFragmentManager.findFragmentByTag(UnsyncedNotesDialogFragment.tag(step))
                    as? UnsyncedNotesDialogFragment
                true.takeIf { fragment?.dialog?.isShowing == true }
            }
        }
    }

    private fun <T : Any> await(description: String, timeoutMillis: Long = 30_000, attempt: () -> T?): T {
        val deadline = SystemClock.uptimeMillis() + timeoutMillis
        while (true) {
            attempt()?.let { return it }
            if (SystemClock.uptimeMillis() >= deadline) throw AssertionError("Timed out waiting for $description")
            SystemClock.sleep(50)
        }
    }

    private fun <T> onMain(block: () -> T): T {
        val result = AtomicReference<Result<T>>()
        instrumentation.runOnMainSync { result.set(runCatching(block)) }
        return result.get().getOrThrow()
    }

    private companion object {
        const val ORIGIN = "https://app.silentsuite.io"
        const val HOSTED_SERVER = "https://server.silentsuite.io/"
        const val START_TITLE = "fixture start"
        const val SECOND_TITLE = "fixture second"
        const val NOT_FOUND_TITLE = "fixture not found"
        const val NEEDS_ACCOUNT = "These screens require a hosted SilentSuite account."
        const val NEEDS_NEWER_WEBVIEW = "This screen needs a newer Android System WebView."
        const val SHA256_OF_ABC = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    }
}
