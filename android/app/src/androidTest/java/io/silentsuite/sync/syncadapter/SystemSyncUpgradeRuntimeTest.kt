/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.syncadapter

import android.accounts.AccountManager
import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import android.os.Bundle
import android.provider.CalendarContract
import android.provider.CalendarContract.Calendars
import io.silentsuite.sync.App
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Mode
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Result
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Type
import io.silentsuite.sync.widgets.WidgetSettings
import org.junit.Assert.*
import org.junit.Test

/** Separate process invocations in the registry process-boundary CI job. */
class SystemSyncUpgradeRuntimeTest {
    private val context = systemSyncFixtureContext()
    private val manager = AccountManager.get(context)
    private val account = systemSyncFixtureAccount()
    private val generation = SYSTEM_SYNC_FIXTURE_GENERATION
    private val policy = SystemSyncPolicy(context)
    private val prefs = context.getSharedPreferences("system_sync_upgrade_fixture", Context.MODE_PRIVATE)
    private val calendar get() = Uri.parse(requireNotNull(prefs.getString("calendar", null)))

    @Test fun upgradedRowPreservesExistingSwitchesAndCanPauseCalendar() {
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

        val pause = policy.setMode(account, generation, Type.CALENDAR, Mode.WEB_ONLY)
        assertTrue(pause in setOf(Result.APPLIED, Result.WAITING))
        awaitSystemSync("Android to remove the calendar's periodic job") {
            val result = policy.reconcile(account, generation)
            assertTrue(result in setOf(Result.APPLIED, Result.WAITING))
            result == Result.APPLIED
        }
        assertCalendarStillPresent()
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
        } finally {
            context.contentResolver.delete(systemSyncFixtureCalendars(calendar), null, null)
            SyncStatusStore(context).clear(account)
            if (account in manager.getAccountsByType(account.type)) manager.removeAccountExplicitly(account)
            ContentResolver.setMasterSyncAutomatically(prefs.getBoolean("master", false))
            prefs.edit().clear().commit()
        }
    }

    private fun assertCalendarStillPresent() {
        assertTrue(context.contentResolver.query(calendar, arrayOf(Calendars._ID), null, null, null)
            ?.use { it.moveToFirst() } == true)
    }
}
