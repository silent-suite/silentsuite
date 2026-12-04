/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.syncadapter

import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentResolver
import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Bundle
import android.os.SystemClock
import android.provider.CalendarContract
import android.provider.CalendarContract.Calendars
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Test

/**
 * Runs on the preceding APK, using only Android SDK interfaces. The candidate runs the companion
 * check in separate instrumentations after the shell installs over that APK.
 */
class SystemSyncPriorInstallRuntimeTest {
    @Test fun seedCalendarAndAndroidSwitchesOnThePriorBuild() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = systemSyncFixtureContext()
        val manager = AccountManager.get(context)
        val account = systemSyncFixtureAccount()
        val prefs = context.getSharedPreferences("system_sync_upgrade_fixture", Context.MODE_PRIVATE)
        val previousMaster = ContentResolver.getMasterSyncAutomatically()
        val historySince = System.currentTimeMillis()
        assertTrue(prefs.edit().putBoolean("master", previousMaster)
            .putLong(CALENDAR_UPGRADE_HISTORY_SINCE, historySince).commit())
        ContentResolver.setMasterSyncAutomatically(false)
        assertTrue(manager.addAccountExplicitly(account, null, Bundle().apply {
            putString("version", "2")
            putString("uri", "https://example.invalid")
            putString("user_name", account.name)
            putString("post_login_creation_id", SYSTEM_SYNC_FIXTURE_GENERATION)
            putString("post_login_setup_state_v1", "COMPLETE")
            putString("home_screen_widgets_enabled_v1", "true")
        }))
        val hosted = webHomeUpgradeFixtureAccount()
        assertTrue(manager.addAccountExplicitly(hosted, null, Bundle().apply {
            putString("version", "2")
            putString("uri", "https://server.silentsuite.io")
            putString("user_name", hosted.name)
            putString("post_login_creation_id", WEB_HOME_UPGRADE_GENERATION)
            putString("post_login_setup_state_v1", "COMPLETE")
            putString("post_login_limited_integrations_v1", "true")
        }))
        val calendar = requireNotNull(context.contentResolver.insert(systemSyncFixtureCalendars(), ContentValues().apply {
            put(Calendars.ACCOUNT_NAME, account.name)
            put(Calendars.ACCOUNT_TYPE, account.type)
            put(Calendars.NAME, "system-sync-upgrade-calendar")
            put(Calendars.CALENDAR_DISPLAY_NAME, "Existing calendar")
            put(Calendars.CALENDAR_COLOR, 0xff225566.toInt())
            put(Calendars.OWNER_ACCOUNT, account.name)
            put(Calendars.CALENDAR_ACCESS_LEVEL, Calendars.CAL_ACCESS_OWNER)
            put(Calendars.SYNC_EVENTS, 1)
        }))
        assertTrue(prefs.edit().putString("calendar", calendar.toString()).commit())
        ContentResolver.setIsSyncable(account, CalendarContract.AUTHORITY, 1)
        ContentResolver.setSyncAutomatically(account, CalendarContract.AUTHORITY, true)
        ContentResolver.setIsSyncable(account, "io.silentsuite.android.addressbooks", 1)
        ContentResolver.setSyncAutomatically(account, "io.silentsuite.android.addressbooks", false)
        assertTrue(ContentResolver.getSyncAutomatically(account, CalendarContract.AUTHORITY))
        // Android only creates a new periodic job with both automatic switches on.
        val diagnostics = CalendarUpgradeDiagnostics(account) { instrumentation.uiAutomation }
        var hourlyRegistered: CalendarUpgradeDiagnostics.State? = null
        ContentResolver.setMasterSyncAutomatically(true)
        try {
            awaitSystemSync("the predecessor's one-hour calendar schedule") {
                ContentResolver.addPeriodicSync(account, CalendarContract.AUTHORITY, Bundle(), 3600)
                ContentResolver.getPeriodicSyncs(account, CalendarContract.AUTHORITY).any { it.period == 3600L }
            }
            // Read only SDK state here so two dumps do not hold master sync open.
            hourlyRegistered = diagnostics.state()
        } finally {
            ContentResolver.setMasterSyncAutomatically(false)
            val masterOff = diagnostics.state()
            instrumentation.addResults(Bundle().apply {
                putString("calendarUpgradeHourlyRegistered", hourlyRegistered?.summary() ?: "unavailable")
                putString("calendarUpgradeMasterOff", masterOff?.summary() ?: "unavailable")
                putString("calendarUpgradeSeederExit", diagnostics.summary(diagnostics.capture(historySince)))
            })
        }
    }
}

internal const val SYSTEM_SYNC_FIXTURE_GENERATION = "system-sync-prior-install"
internal const val CALENDAR_UPGRADE_HISTORY_SINCE = "calendar_upgrade_history_since"
internal fun systemSyncFixtureContext(): Context = InstrumentationRegistry.getInstrumentation().targetContext
internal fun systemSyncFixtureAccount() = Account("system-sync-upgrade@example.invalid", "io.silentsuite.android")

internal const val WEB_HOME_UPGRADE_GENERATION = "web-home-prior-install"
internal fun webHomeUpgradeFixtureAccount() = Account("web-home-upgrade@example.invalid", "io.silentsuite.android")

internal fun systemSyncFixtureCalendars(uri: Uri = Calendars.CONTENT_URI): Uri {
    val account = systemSyncFixtureAccount()
    return uri.buildUpon()
        .appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
        .appendQueryParameter(Calendars.ACCOUNT_NAME, account.name)
        .appendQueryParameter(Calendars.ACCOUNT_TYPE, account.type).build()
}

internal fun awaitSystemSync(description: String, condition: () -> Boolean) {
    val deadline = SystemClock.elapsedRealtime() + 10_000
    while (!condition()) {
        assertTrue("Timed out waiting for $description", SystemClock.elapsedRealtime() < deadline)
        SystemClock.sleep(50)
    }
}
