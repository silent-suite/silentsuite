package io.silentsuite.sync.externalcaldav

import org.junit.Assert.*
import org.junit.Test

class ReplicaChangesTest {
    private fun fixture(name: String) = ExternalCalDavWireTest.corpus.resolve(name).readText()

    @Test fun anOccurrenceEditTargetsTheOriginalTimezoneAndKeepsTheWholeSeries() {
        val provider = fixture("recurring-event.ics")
        val rendered = provider.replace("PRODID:-//example.invalid//Synthetic CalDAV Fixtures//EN", "PRODID:test")
        val edit = requireNotNull(ReplicaChanges.edit(provider, rendered, rendered.replace("workshop moved", "workshop relocated")))
        assertEquals(mapOf("form" to "tzid", "value" to "20260329T090000", "tzid" to "Europe/Vienna"), edit.component.rid)
        assertEquals(listOf(mapOf("field" to "SUMMARY", "before" to "Weekly workshop moved",
            "after" to "Weekly workshop relocated")), edit.changes)
        assertNull(ReplicaChanges.edit(provider, rendered, rendered))
        assertTrue(runCatching { ReplicaChanges.edit(provider, rendered, rendered.replace("COUNT=3", "COUNT=2")) }.isFailure)
    }

    @Test fun clearingTheNativeDirtyFlagKeepsTheDeviceSnapshotEquivalentUntilEventDataChanges() {
        val dirty = listOf("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:client (calendar.app,",
            " another.app)", "BEGIN:VEVENT", "UID:example", "DTSTAMP:20300301T100000Z",
            "DTSTART:20300301T120000Z", "SUMMARY:First proposal", "BEGIN:VALARM",
            "ACTION:DISPLAY", "TRIGGER:-PT15M", "DESCRIPTION:Reminder", "END:VALARM",
            "END:VEVENT", "END:VCALENDAR").joinToString("\r\n", postfix = "\r\n")
        val clean = dirty.replace("client (calendar.app,\r\n another.app)", "client")
            .replace("DTSTAMP:20300301T100000Z", "DTSTAMP:20300301T100001Z")

        assertTrue(ReplicaChanges.sameDeviceSnapshot(dirty, clean))
        assertFalse(ReplicaChanges.sameDeviceSnapshot(dirty, clean.replace("First proposal", "Newer device edit")))
        assertFalse(ReplicaChanges.sameDeviceSnapshot(dirty, clean.replace("-PT15M", "-PT30M")))
        assertFalse(ReplicaChanges.sameDeviceSnapshot(dirty, clean.replace("DTSTART:", "DTSTART;VALUE=DATE-TIME:")))
    }

    @Test fun schedulingAndChangesToTwoComponentsAreHeld() {
        val meeting = fixture("scheduling-event.ics")
        assertTrue(ReplicaChanges.scheduling(meeting))
        assertTrue(runCatching { ReplicaChanges.edit(meeting, meeting, meeting) }.isFailure)
        val recurring = fixture("recurring-event.ics")
        assertTrue(runCatching { ReplicaChanges.edit(recurring, recurring, recurring.replace("Weekly", "Monthly")) }.isFailure)
    }
}
