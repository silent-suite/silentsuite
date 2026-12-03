package io.silentsuite.sync.birthdays

import android.accounts.Account
import android.content.ContextWrapper
import io.silentsuite.sync.log.Logger
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.util.logging.Handler
import java.util.logging.LogRecord

/**
 * The account-wide Birthdays setting is the synced calendar marker itself; no per-device or per-account flag is kept.
 * A passive maintenance run ([BirthdayMaintenance.run]) starts its reads only while this account's cached calendar list
 * holds a calendar this user is Admin of whose content is the active marker ([birthdaysOnInCache]); absent, retired,
 * unreadable or non-Admin calendars, and a cache that cannot be read at all, are off. The explicit Settings switch is
 * the only way to turn it on or off.
 *
 * On the JVM the platform stubs answer every call with a default, so the account's settings and cache cannot be read
 * here; the maintenance entry point must treat that as off.
 */
class BirthdayOptInTest {
    private val main = File("src/main")
    private val context = ContextWrapper(null)
    private val account = Account("birthdays-opt-in@example.invalid", "io.silentsuite.sync")

    private val active = "{\"type\":\"silentsuite.birthdays\",\"v\":1,\"state\":\"active\"}".toByteArray(Charsets.UTF_8)
    private val retired = "{\"type\":\"silentsuite.birthdays\",\"v\":1,\"state\":\"retired\"}".toByteArray(Charsets.UTF_8)

    private fun calendar(admin: Boolean, content: ByteArray) = CachedCalendar({ admin }, { content })

    private fun logged(block: () -> Unit): List<String> {
        val lines = mutableListOf<String>()
        val handler = object : Handler() {
            override fun publish(record: LogRecord) { lines += record.message }
            override fun flush() = Unit
            override fun close() = Unit
        }
        Logger.log.addHandler(handler)
        try {
            block()
        } finally {
            Logger.log.removeHandler(handler)
        }
        return lines
    }

    @Test fun aMaintenanceTriggerStopsAtItsEntryWhileTheCacheCannotBeRead() {
        val lines = logged { BirthdayMaintenance.run(context, account, null, "address-book sync") }
        assertEquals("only the gate's skip is logged; no pass started", listOf("Birthdays after the address-book sync skipped (off)"), lines)
    }

    @Test fun onlyAnAdminCalendarWithTheActiveMarkerOpensThePassiveGate() {
        assertTrue("an Admin calendar with the active marker", birthdaysOnInCache(listOf(calendar(true, active))))
        assertTrue("one qualifying calendar among others", birthdaysOnInCache(listOf(
            calendar(true, ByteArray(0)), calendar(false, active), calendar(true, active))))
    }

    @Test fun absentRetiredUnreadableAndNonAdminCalendarsKeepThePassiveGateClosed() {
        assertFalse("no cached calendar", birthdaysOnInCache(emptyList()))
        assertFalse("an ordinary calendar", birthdaysOnInCache(listOf(calendar(true, ByteArray(0)))))
        assertFalse("a retired marker", birthdaysOnInCache(listOf(calendar(true, retired))))
        assertFalse("an active marker this user is not Admin of", birthdaysOnInCache(listOf(calendar(false, active))))
        assertFalse("content that is not a marker", birthdaysOnInCache(listOf(calendar(true, "{\"type\":\"other\"}".toByteArray()))))
        assertFalse("content that is not UTF-8", birthdaysOnInCache(listOf(calendar(true, byteArrayOf(0xff.toByte(), 0xfe.toByte())))))
        assertFalse("content that cannot be read", birthdaysOnInCache(listOf(CachedCalendar({ true }, { throw IllegalStateException("undecodable") }))))
        assertFalse("an access level that cannot be read", birthdaysOnInCache(listOf(CachedCalendar({ throw IllegalStateException("undecodable") }, { active }))))
    }

    @Test fun noFlagIsReadOrWrittenAndOnlyTheSettingsSwitchTurnsTheCalendarOnOrOff() {
        val sources = File(main, "java").walkTopDown().filter { it.isFile && it.name.endsWith(".kt") }.toList()
        for (removed in listOf("birthdays_enabled_v1", "KEY_BIRTHDAYS_ENABLED", "birthdaysEnabled(", "writeBirthdaysEnabled")) {
            assertEquals("nothing uses $removed", emptyList<String>(), sources.filter { it.readText().contains(removed) }.map { it.name })
        }
        // The explicit turn and the read-only check are called from the account Settings switch only.
        val callers = sources.filter { it.name != "BirthdayMaintenance.kt" }
            .filter { it.readText().let { text -> text.contains("BirthdayMaintenance.turn(") || text.contains("BirthdayMaintenance.check(") } }
            .map { it.name }
        assertEquals(listOf("AppSettingsActivity.kt"), callers)
        val maintenance = File(main, "java/io/silentsuite/sync/birthdays/BirthdayMaintenance.kt").readText()
        val turn = maintenance.substringAfter("fun turn(").substringBefore("fun check(")
        assertFalse("an explicit turn is not gated by the cached state", turn.contains("optedIn("))
        val runOnce = maintenance.substringAfter("private fun runOnce(").substringBefore("fun turn(")
        assertTrue("every passive pass checks the cached gate first", runOnce.contains("if (!optedIn(context, main))"))
    }

    @Test fun theSwitchIsATopLevelAccountSettingWithATitleOnly() {
        val xml = File(main, "res/xml/settings_account.xml").readText()
        val row = xml.substringAfter("android:key=\"birthdays_enabled\"").substringBefore("/>")
        assertTrue("the switch is present", xml.contains("android:key=\"birthdays_enabled\""))
        assertTrue("the switch stores nothing itself", row.contains("android:persistent=\"false\""))
        assertFalse("the switch has no summary", row.contains("android:summary"))
        val experimental = xml.substringAfter("@string/settings_experimental_title").substringBefore("</PreferenceCategory>")
        assertFalse("the switch is not in the Experimental category", experimental.contains("birthdays_enabled"))
        val strings = File(main, "res/values/strings.xml").readText()
        fun text(name: String) = strings.substringAfter("<string name=\"$name\">").substringBefore("</string>")
        assertEquals("Birthdays calendar", text("settings_birthdays_enabled"))
        for (gone in listOf("settings_birthdays_enabled_summary", "birthdays_turn_on", "birthdays_turn_off")) {
            assertFalse("$gone is removed", strings.contains("<string name=\"$gone\">"))
        }
    }

    @Test fun theCalendarsMenuOffersNoBirthdaysAction() {
        val menu = File(main, "res/menu/caldav_actions.xml").readText()
        assertFalse(menu.contains("birthdays"))
        val activity = File(main, "java/io/silentsuite/sync/ui/AccountActivity.kt").readText()
        for (gone in listOf("renderBirthdaysActions", "setBirthdaysActionsEnabled", "switchBirthdays", "birthdaysBusy", "BirthdayMaintenance")) {
            assertFalse("$gone is removed from the dashboard", activity.contains(gone))
        }
    }

    @Test fun aFailedChangeShowsOnlyAShortInlineErrorWithNoToastOrSnackbar() {
        val settings = File(main, "java/io/silentsuite/sync/ui/AppSettingsActivity.kt").readText()
        val birthdays = settings.substringAfter("private fun runBirthdays(").substringBefore("private fun webCalendarRow(")
        assertTrue(birthdays.contains("switch.summary = getString(R.string.settings_birthdays_failed)"))
        assertFalse(birthdays.contains("Toast"))
        assertFalse(birthdays.contains("Snackbar"))
        val strings = File(main, "res/values/strings.xml").readText()
        val error = strings.substringAfter("<string name=\"settings_birthdays_failed\">").substringBefore("</string>")
        assertTrue("the error is short: $error", error.isNotEmpty() && error.length <= 60)
    }
}
