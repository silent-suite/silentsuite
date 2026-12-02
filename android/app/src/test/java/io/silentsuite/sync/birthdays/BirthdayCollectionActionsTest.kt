package io.silentsuite.sync.birthdays

import com.etebase.client.exceptions.EtebaseException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * A Birthdays calendar, active or retired, takes no whole-calendar action (edit, delete, restoring an entry into it),
 * and a retired one is never synced, kept read-only and hidden. The rule itself runs here on content readers; the
 * runtime tests (BirthdayActivationRuntimeTest, BirthdayCalendarBoundaryRuntimeTest) cover the screens and the
 * calendar provider, and the source checks below keep each guard where it acts.
 */
class BirthdayCollectionActionsTest {
    private val main = File("src/main/java/io/silentsuite/sync")
    private val active = "{\"type\":\"silentsuite.birthdays\",\"v\":1,\"state\":\"active\"}".toByteArray(Charsets.UTF_8)
    private val retired = "{\"type\":\"silentsuite.birthdays\",\"v\":1,\"state\":\"retired\"}".toByteArray(Charsets.UTF_8)

    private fun source(path: String) = File(main, path).readText()

    @Test fun onlyAReadableCalendarWithoutAMarkerTakesWholeCalendarActions() {
        assertTrue(BirthdayCollections.allowsCollectionActions { ByteArray(0) })
        assertTrue("an ordinary calendar named Birthdays carries no marker",
            BirthdayCollections.allowsCollectionActions { "Birthdays".toByteArray(Charsets.UTF_8) })
        assertFalse(BirthdayCollections.allowsCollectionActions { active })
        assertFalse(BirthdayCollections.allowsCollectionActions { retired })
        assertFalse("content that cannot be read refuses", BirthdayCollections.allowsCollectionActions { throw EtebaseException("unreadable") })
    }

    @Test fun contentThatCannotBeReadIsNoMarkerSoTheCalendarStaysShown() {
        assertEquals(BirthdayCalendar.MarkerState.RETIRED, BirthdayCollections.marker { retired })
        assertEquals(BirthdayCalendar.MarkerState.ACTIVE, BirthdayCollections.marker { active })
        assertNull(BirthdayCollections.marker { ByteArray(0) })
        assertNull(BirthdayCollections.marker { throw EtebaseException("unreadable") })
    }

    @Test fun onlyTheGeneratedBirthdayUidFormCountsAsGenerated() {
        assertTrue(BirthdayCalendar.isGeneratedUid(BirthdayCalendar.eventUid("book", "item")))
        assertTrue(BirthdayCalendar.isGeneratedUid("ss-bday1-c8970a5b3457981540f4ee428f84a1f4"))
        assertFalse(BirthdayCalendar.isGeneratedUid(null))
        assertFalse(BirthdayCalendar.isGeneratedUid("legacy-dentist-1"))
        assertFalse("uppercase hex is not the generated form", BirthdayCalendar.isGeneratedUid("ss-bday1-C8970A5B3457981540F4EE428F84A1F4"))
        assertFalse("too short", BirthdayCalendar.isGeneratedUid("ss-bday1-c8970a5b"))
        assertFalse("nothing around it", BirthdayCalendar.isGeneratedUid(" ss-bday1-c8970a5b3457981540f4ee428f84a1f4"))
    }

    @Test fun theAppListsAndExportsOnlyGeneratedBirthdaysOfTheActiveCalendar() {
        val generated = ics("ss-bday1-c8970a5b3457981540f4ee428f84a1f4", "🎂 Ada Lovelace")
        val legacy = ics("legacy-dentist-1", "Dentist")
        val cached = listOf(generated, legacy)
        assertEquals("the active Birthdays calendar presents its generated birthday only",
            listOf(generated), BirthdayCollections.presentedItems(BirthdayCalendar.MarkerState.ACTIVE, cached) { it })
        assertEquals("an ordinary calendar, also one named Birthdays, presents both",
            cached, BirthdayCollections.presentedItems(null, cached) { it })
        assertEquals(cached, BirthdayCollections.presentedItems(BirthdayCalendar.MarkerState.RETIRED, cached) { it })
        assertEquals("content without an event UID is not a generated birthday", emptyList<String>(),
            BirthdayCollections.presentedItems(BirthdayCalendar.MarkerState.ACTIVE, listOf("")) { it })

        val list = source("ui/etebase/CollectionActivity.kt").substringAfter("internal fun loadItems(").substringBefore("fun observe(")
        assertTrue("the collection screen's item list is filtered before it is published",
            list.indexOf("presentedItems(BirthdayCollections.marker(col), selected)") in 0 until list.indexOf("cachedItems.value = items"))
        val export = source("ui/etebase/ViewCollectionFragment.kt")
        assertTrue("the collection export is filtered the same way",
            export.contains("BirthdayCollections.presentedItems(BirthdayCollections.marker(collection.col), contents) { it }"))
    }

    private fun ics(uid: String, summary: String) =
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:$uid\r\nDTSTART;VALUE=DATE:19721210\r\n" +
            "SUMMARY:$summary\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"

    @Test fun theActiveCalendarSyncKeepsOnlyGeneratedBirthdaysLocally() {
        val manager = source("syncadapter/CalendarSyncManager.kt")
        val prepare = manager.substringAfter("override fun prepare()").substringBefore("override fun discardsLocalChanges")
        assertTrue("existing non-birthday rows go before any local change is read",
            prepare.contains("if (birthdaysActive) {") && prepare.contains("removeNonGeneratedEvents()"))
        val process = manager.substringAfter("override fun processItem(item: Item)").substringBefore("override fun prepareLocal()")
        assertTrue("a non-birthday item gets no row", process.indexOf("isGeneratedUid(event.uid)") in 0 until process.indexOf("processEvent(item, event, local)"))
    }

    @Test fun eachWholeCalendarActionIsHiddenAndRefused() {
        val view = source("ui/etebase/ViewCollectionFragment.kt")
        assertTrue(view.contains("menu.findItem(R.id.on_edit)?.isVisible = calendar == LoadedCalendar.ORDINARY"))
        val onEdit = view.substringAfter("R.id.on_edit -> {").substringBefore("R.id.on_manage_members ->")
        assertTrue("Edit is refused for a Birthdays calendar", onEdit.indexOf("allowsCollectionActions") in 0 until onEdit.indexOf("EditCollectionFragment.newInstance"))

        val edit = source("ui/etebase/EditCollectionFragment.kt")
        val prepare = edit.substringAfter("override fun onPrepareOptionsMenu").substringBefore("private fun editsBirthdaysCalendar")
        assertTrue(prepare.contains("R.id.on_delete)?.isVisible = false") && prepare.contains("R.id.on_save)?.isVisible = false"))
        val delete = edit.substringAfter("private fun doDeleteCollection()").substringBefore("private fun saveCollection()")
        assertTrue("Delete is refused before the collection is marked deleted",
            delete.indexOf("allowsCollectionActions(onScreen)") in 0 until delete.indexOf("col.delete()"))
        val save = edit.substringAfter("private fun saveCollection()").substringBefore("private fun showCollectionSaveError")
        assertTrue("Save is refused on the server's current copy before it is uploaded",
            save.indexOf("colMgr.fetch(onScreen.uid)") < save.indexOf("allowsCollectionActions(col)") &&
                save.indexOf("allowsCollectionActions(col)") < save.indexOf("uploadCollection(identity, applicationContext, col)"))

        val item = source("ui/etebase/CollectionItemFragment.kt")
        val menu = item.substringAfter("override fun onCreateOptionsMenu").substringBefore("override fun onOptionsItemSelected")
        assertTrue(menu.contains("!birthdays &&"))
        val restore = item.substringAfter("fun restoreItem(").substringAfter("Constants.ETEBASE_TYPE_CALENDAR -> {")
        assertTrue("restoring into a Birthdays calendar is refused before the provider is touched",
            restore.indexOf("allowsCollectionActions(cachedCol.col)") in 0 until restore.indexOf("acquireContentProviderClient"))
    }

    @Test fun aRetiredCalendarIsNeitherSyncedNorListedAndExceptionQueriesStayInTheirCalendar() {
        val adapter = source("syncadapter/CalendarsSyncAdapterService.kt")
        assertTrue(adapter.contains("for (calendar in calendarsToSync(account, provider, inventory))"))
        assertFalse("SYNC_EVENTS is never written", adapter.contains("put(CalendarContract.Calendars.SYNC_EVENTS"))

        val manager = source("syncadapter/CalendarSyncManager.kt")
        val prepare = manager.substringAfter("override fun prepare()").substringBefore("override fun discardsLocalChanges")
        val retiredStop = prepare.indexOf("MarkerState.RETIRED")
        assertTrue("the fresh marker read stops a retired calendar before the access update for an active one",
            retiredStop in 0 until prepare.indexOf("updateAccessLevel(cachedCollection.col.accessLevel, birthdaysActive)"))
        assertTrue(prepare.substring(retiredStop).substringBefore("birthdaysActive =").contains("return false"))

        val calendar = source("resource/LocalCalendar.kt")
        val exceptions = calendar.substringAfter("fun processDirtyExceptions()").substringBefore("override fun count()")
        assertEquals("both exception queries are scoped to this calendar", 2,
            exceptions.lineSequence().count { it.contains("\${Events.CALENDAR_ID}=? AND ") })

        val account = source("ui/AccountActivity.kt")
        assertTrue(account.contains(".filterNot { type == CollectionInfo.Type.CALENDAR && BirthdayCollections.isRetired(it.col) }"))
    }
}
