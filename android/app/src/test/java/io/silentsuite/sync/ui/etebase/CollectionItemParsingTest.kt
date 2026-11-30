package io.silentsuite.sync.ui.etebase

import at.bitfire.ical4android.Task
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class CollectionItemParsingTest {
    private fun calendar(vararg components: String) =
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\n" +
            components.joinToString("") + "END:VCALENDAR\r\n"

    private fun event(uid: String, recurrence: String = "") =
        "BEGIN:VEVENT\r\nUID:$uid\r\nDTSTAMP:20300101T000000Z\r\nDTSTART:20300101T100000Z\r\n" +
            recurrence + "SUMMARY:Event $uid\r\nEND:VEVENT\r\n"

    private fun task(uid: String?) =
        "BEGIN:VTODO\r\n" + (uid?.let { "UID:$it\r\n" } ?: "") +
            "DTSTAMP:20300101T000000Z\r\nSUMMARY:Task\r\nEND:VTODO\r\n"

    private fun card(uid: String) =
        "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:$uid\r\nFN:Contact $uid\r\nEND:VCARD\r\n"

    @Test fun emptyAndUnreadablePayloadsHaveNoPrettyEntry() {
        for (payload in listOf("", "Malformed entry\r\n")) {
            assertNull(CollectionItemParsing.event(payload))
            assertNull(CollectionItemParsing.task(payload))
            assertNull(CollectionItemParsing.contact(payload))
        }
        assertNull(CollectionItemParsing.event(calendar(task("task-only"))))
        assertNull(CollectionItemParsing.task(calendar(event("event-only"))))
    }

    @Test fun calendarWithOnlyARecurrenceOverrideHasNoMainEvent() {
        assertNull(CollectionItemParsing.event(calendar(event("recurrence", "RECURRENCE-ID:20300101T100000Z\r\n"))))
    }

    @Test fun validPayloadsUseTheFirstParsedEntry() {
        assertEquals("event-a", CollectionItemParsing.event(calendar(event("event-a"), event("event-b")))?.uid)
        assertEquals("task-a", CollectionItemParsing.task(calendar(task("task-a"), task("task-b")))?.uid)
        assertEquals("contact-a", CollectionItemParsing.contact(card("contact-a") + card("contact-b"))?.uid)
    }

    @Test fun aMissingOrBlankEffectiveTaskUidNeverReachesTheWriter() {
        var writes = 0
        for (parsed in listOf(null, Task(), Task().apply { uid = "" }, Task().apply { uid = "  " })) {
            assertEquals(JournalRestoreResult.UNREADABLE, restoreParsedEntry(parsed, Task::uid) { _, _ ->
                writes++
                JournalRestoreResult.RESTORED
            })
        }
        assertEquals(0, writes)
    }

    @Test fun aTaskWhoseParserGeneratedItsUidRemainsRestorable() {
        val parsed = checkNotNull(CollectionItemParsing.task(calendar(task(null))))
        var writtenUid: String? = null
        assertEquals(JournalRestoreResult.RESTORED, restoreParsedEntry(parsed, Task::uid) { _, uid ->
            writtenUid = uid
            JournalRestoreResult.RESTORED
        })
        assertEquals(checkNotNull(parsed.uid), writtenUid)
    }

    @Test fun aWriterFailurePropagates() {
        val parsed = Task().apply { uid = "task-a" }
        assertThrows(IllegalStateException::class.java) {
            restoreParsedEntry(parsed, Task::uid) { _, _ -> error("Provider write failed") }
        }
    }
}
