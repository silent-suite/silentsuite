/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.syncadapter

import android.accounts.AccountManager
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.CalendarContract
import android.provider.CalendarContract.Calendars
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.billing.BillingManager
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Mode
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Result
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Type
import io.silentsuite.sync.ui.AccountActivity
import io.silentsuite.sync.ui.ActiveAccountManager
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.webapp.WebAppActivity
import io.silentsuite.sync.ui.webapp.WebCalendar
import io.silentsuite.sync.ui.webapp.WebCalendarProfileState
import io.silentsuite.sync.ui.webapp.WebHome
import io.silentsuite.sync.ui.webapp.WebHomeGateOverride
import io.silentsuite.sync.ui.webapp.offer
import io.silentsuite.sync.utils.NotificationUtils
import io.silentsuite.sync.widgets.WidgetSettings
import org.junit.Assert.*
import org.junit.Test

/** Separate process invocations in the registry process-boundary CI job. */
class SystemSyncUpgradeRuntimeTest {
    private val context = systemSyncFixtureContext()
    private val manager = AccountManager.get(context)
    private val account = systemSyncFixtureAccount()
    private val generation = SYSTEM_SYNC_FIXTURE_GENERATION
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val hosted = webHomeUpgradeFixtureAccount()
    private val hostedRow = ExactAccountIdentity(hosted.type, hosted.name, WEB_HOME_UPGRADE_GENERATION)
    private val policy = SystemSyncPolicy(context)
    private val prefs = context.getSharedPreferences("system_sync_upgrade_fixture", Context.MODE_PRIVATE)
    private val calendar get() = Uri.parse(requireNotNull(prefs.getString("calendar", null)))

    @Test fun upgradedRowPreservesExistingSwitchesAndCanPauseCalendar() {
        val diagnostics = CalendarUpgradeDiagnostics(account) { instrumentation.uiAutomation }
        val historySince = prefs.getLong(CALENDAR_UPGRADE_HISTORY_SINCE, 0)
        instrumentation.addResults(Bundle().apply {
            putString("calendarUpgradeCandidateEntry", diagnostics.summary(diagnostics.capture()))
        })
        assertTrue(account in manager.getAccountsByType(account.type))
        assertNull(manager.getUserData(account, SystemSyncPolicy.KEY))
        val before = requireNotNull(policy.read(account, generation))
        assertTrue(before.readable)
        assertTrue(before.types.values.all { it.mode == Mode.BOTH })
        assertTrue(before.types.getValue(Type.CALENDAR).manual)
        assertTrue(ContentResolver.getSyncAutomatically(account, CalendarContract.AUTHORITY))
        assertFalse(ContentResolver.getSyncAutomatically(account, App.addressBooksAuthority))
        assertEquals(3600L, before.interval)
        assertTrue(account in WidgetSettings.access(context).accounts)
        assertCalendarStillPresent()

        manager.setUserData(account, SystemSyncPolicy.KEY, "unreadable-fixture")
        assertFalse(requireNotNull(policy.read(account, generation)).readable)
        assertTrue(policy.begin(account, CalendarContract.AUTHORITY, Bundle()))
        SystemSyncPolicy.end()
        assertEquals(Result.UNAVAILABLE, policy.setMode(account, generation, Type.CALENDAR, Mode.WEB_ONLY))
        assertEquals("unreadable-fixture", manager.getUserData(account, SystemSyncPolicy.KEY))
        assertTrue(ContentResolver.getSyncAutomatically(account, CalendarContract.AUTHORITY))
        manager.setUserData(account, SystemSyncPolicy.KEY, null)

        val beforePause = diagnostics.capture()
        instrumentation.addResults(Bundle().apply {
            putString("calendarUpgradePrePause", diagnostics.summary(beforePause))
        })
        try {
            val pause = policy.setMode(account, generation, Type.CALENDAR, Mode.WEB_ONLY)
            assertTrue(pause in setOf(Result.APPLIED, Result.WAITING))
            awaitSystemSync("the upgraded calendar pause to settle") {
                val result = policy.reconcile(account, generation, Type.CALENDAR)
                assertTrue(result.toString(), result in setOf(Result.APPLIED, Result.WAITING))
                result == Result.APPLIED
            }
        } catch (failure: AssertionError) {
            val authority = CalendarContract.AUTHORITY
            val waiting = policy.read(account, generation)?.types?.mapValues { it.value.waiting }
            throw AssertionError(
                "Calendar pause failed: syncable=${ContentResolver.getIsSyncable(account, authority)}, " +
                    "automatic=${ContentResolver.getSyncAutomatically(account, authority)}, " +
                    "pending=${ContentResolver.isSyncPending(account, authority)}, " +
                    "active=${ContentResolver.isSyncActive(account, authority)}, " +
                    "periodic=${ContentResolver.getPeriodicSyncs(account, authority).size}, waiting=$waiting; " +
                    diagnostics.report(beforePause, diagnostics.capture(historySince)),
                failure,
            )
        }
        instrumentation.addResults(Bundle().apply {
            putString("calendarUpgradeDiagnostics", diagnostics.report(beforePause, diagnostics.capture(historySince)))
        })
        assertCalendarStillPresent()

        // This hosted row came from the predecessor just like the Calendar row.
        assertTrue(hosted in manager.getAccountsByType(hosted.type))
        assertEquals(WEB_HOME_UPGRADE_GENERATION, manager.getUserData(hosted, AccountSettings.KEY_CREATION_ID))
        assertNull(WebHome.choice(context, hostedRow))
        assertLaunchDestination(expectWeb = false)
        withWebHomeAssets {
            instrumentation.runOnMainSync {
                assertTrue(WebHome.eligible(hostedRow))
                assertTrue(WebHome.setChoice(context, hostedRow, enabled = true))
            }
            assertLaunchDestination(expectWeb = true)
            WebHomeGateOverride.forceOff = true
            assertLaunchDestination(expectWeb = false)
            assertEquals(true, WebHome.choice(context, hostedRow))
        }
    }

    @Test fun freshProcessRetainsThePauseUntilExplicitReenable() {
        try {
            val after = requireNotNull(policy.read(account, generation))
            assertEquals(Mode.WEB_ONLY, after.types.getValue(Type.CALENDAR).mode)
            assertFalse(after.types.getValue(Type.CALENDAR).manual)
            assertEquals(3600L, after.interval)
            assertFalse(account in WidgetSettings.access(context).accounts)
            assertFalse(ContentResolver.getSyncAutomatically(account, CalendarContract.AUTHORITY))
            assertFalse(ContentResolver.getSyncAutomatically(account, App.addressBooksAuthority))
            assertCalendarStillPresent()
            assertEquals(Result.APPLIED, policy.setMode(account, generation, Type.CALENDAR, Mode.BOTH))
            assertTrue(ContentResolver.getSyncAutomatically(account, CalendarContract.AUTHORITY))
            assertFalse(ContentResolver.getMasterSyncAutomatically())
            assertTrue(requireNotNull(policy.read(account, generation)).types.getValue(Type.CALENDAR).manual)
            // The product's system sync observer restores the retained interval.
            ContentResolver.setMasterSyncAutomatically(true)
            awaitSystemSync("Android to restore the calendar's one-hour schedule") {
                ContentResolver.getPeriodicSyncs(account, CalendarContract.AUTHORITY).any { it.period == 3600L }
            }
            assertTrue(account in WidgetSettings.access(context).accounts)
            assertCalendarStillPresent()
            // The marker is durable, but a fresh process without a bundled home
            // can still open the exact native dashboard.
            assertEquals(true, WebHome.choice(context, hostedRow))
            assertLaunchDestination(expectWeb = false)
        } finally {
            context.contentResolver.delete(systemSyncFixtureCalendars(calendar), null, null)
            SyncStatusStore(context).clear(account)
            instrumentation.runOnMainSync {
                val web = WebCalendar.get()
                val profile = web.ownProfile(hostedRow)
                if (profile?.state == WebCalendarProfileState.KEPT)
                    assertTrue(web.deleteKept(profile.offer()))
            }
            ActiveAccountManager.clearIfActive(context, hostedRow.name, hostedRow.creationId)
            if (hosted in manager.getAccountsByType(hosted.type)) manager.removeAccountExplicitly(hosted)
            if (account in manager.getAccountsByType(account.type)) manager.removeAccountExplicitly(account)
            ContentResolver.setMasterSyncAutomatically(prefs.getBoolean("master", false))
            prefs.edit().clear().commit()
        }
    }

    private fun withWebHomeAssets(block: () -> Unit) {
        WebAppActivity.assetsOverride = instrumentation.context.assets
        try {
            block()
        } finally {
            WebAppActivity.assetsOverride = null
            WebHomeGateOverride.forceOff = false
        }
    }

    private fun assertLaunchDestination(expectWeb: Boolean) {
        NotificationUtils.markPermissionRequested(context)
        val getBilling = AccountActivity.billingStatusOverride
        AccountActivity.billingStatusOverride = { _, _, _ ->
            BillingManager.SubscriptionStatus("active", null, null, null, null)
        }
        try {
            assertTrue(ActiveAccountManager.setActiveAccount(context, hostedRow))
            val launcher = checkNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName))
            instrumentation.runOnMainSync { context.startActivity(launcher.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
            awaitSystemSync(if (expectWeb) "the upgraded web home" else "the exact Android dashboard") {
                var matched = false
                instrumentation.runOnMainSync {
                    val current = ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                    val destination = if (expectWeb)
                        current.filterIsInstance<WebAppActivity>().singleOrNull { it.matchesBoundRow(hostedRow) }
                    else current.filterIsInstance<AccountActivity>().singleOrNull { it.title == hosted.name }
                    if (destination != null) {
                        matched = true
                        destination.finish()
                    }
                }
                matched
            }
            instrumentation.waitForIdleSync()
        } finally {
            AccountActivity.billingStatusOverride = getBilling
        }
    }

    private fun assertCalendarStillPresent() {
        assertTrue(context.contentResolver.query(calendar, arrayOf(Calendars._ID), null, null, null)
            ?.use { it.moveToFirst() } == true)
    }
}
