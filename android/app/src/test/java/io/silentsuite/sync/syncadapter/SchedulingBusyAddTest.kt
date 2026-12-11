package io.silentsuite.sync.syncadapter

import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.time.Instant
import java.time.ZoneId

class SchedulingBusyAddTest {
    private val calendar = "calendarAAAAAAAAAAAAAAAAAAAAAAAA"
    private val other = "calendarBBBBBBBBBBBBBBBBBBBBBBBB"
    private val item = "itemAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
    private val berlin = ZoneId.of("Europe/Berlin")

    private fun ics(vararg lines: String) =
        (listOf("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", "BEGIN:VEVENT", "UID:event-1", "DTSTAMP:20261201T000000Z") +
            lines + listOf("END:VEVENT", "END:VCALENDAR")).joinToString("\r\n", postfix = "\r\n")

    private fun span(start: String, end: String) = Instant.parse(start) to Instant.parse(end)

    private fun intervals(vararg lines: String, zone: ZoneId = berlin) = SchedulingBusyAdd.intervals(ics(*lines), zone)

    // Interval computation

    @Test fun `a UTC event is its own interval`() {
        assertEquals(listOf(span("2026-12-10T09:00:00Z", "2026-12-10T10:30:00Z")),
            intervals("DTSTART:20261210T090000Z", "DTEND:20261210T103000Z"))
    }

    @Test fun `a zoned event uses its own zone`() {
        assertEquals(listOf(span("2026-07-01T08:00:00Z", "2026-07-01T09:00:00Z")),
            intervals("DTSTART;TZID=Europe/Berlin:20260701T100000", "DTEND;TZID=Europe/Berlin:20260701T110000",
                zone = ZoneId.of("America/New_York")))
    }

    @Test fun `floating times are read in the share's zone`() {
        assertEquals(listOf(span("2026-01-15T14:00:00Z", "2026-01-15T15:00:00Z")),
            intervals("DTSTART:20260115T090000", "DTEND:20260115T100000", zone = ZoneId.of("America/New_York")))
    }

    @Test fun `an all-day event is whole local days in the share's zone`() {
        assertEquals(listOf(span("2026-12-09T23:00:00Z", "2026-12-10T23:00:00Z")),
            intervals("DTSTART;VALUE=DATE:20261210"))
        assertEquals(listOf(span("2026-12-09T23:00:00Z", "2026-12-11T23:00:00Z")),
            intervals("DTSTART;VALUE=DATE:20261210", "DTEND;VALUE=DATE:20261212"))
        assertEquals(listOf(span("2026-12-09T23:00:00Z", "2026-12-12T23:00:00Z")),
            intervals("DTSTART;VALUE=DATE:20261210", "DURATION:P3D"))
    }

    @Test fun `a duration ends the event`() {
        assertEquals(listOf(span("2026-12-10T09:00:00Z", "2026-12-10T10:30:00Z")),
            intervals("DTSTART:20261210T090000Z", "DURATION:PT1H30M"))
    }

    @Test fun `a duration in days over a time change takes the later end`() {
        // New York moves to summer time on 8 March 2026: a nominal day is 23 hours there.
        assertEquals(listOf(span("2026-03-07T17:00:00Z", "2026-03-08T17:00:00Z")),
            intervals("DTSTART:20260307T120000", "DURATION:P1D", zone = ZoneId.of("America/New_York")))
    }

    @Test fun `a timed event without an end occupies no time`() {
        assertEquals(emptyList<Pair<Instant, Instant>>(), intervals("DTSTART:20261210T090000Z"))
    }

    @Test fun `times that can't be read for certain give nothing`() {
        assertNull("end before start", intervals("DTSTART:20261210T090000Z", "DTEND:20261210T080000Z"))
        assertNull("both an end and a duration", intervals("DTSTART:20261210T090000Z", "DTEND:20261210T100000Z", "DURATION:PT1H"))
        assertNull("no start", intervals("DTEND:20261210T100000Z"))
        assertNull("all-day start with a timed end", intervals("DTSTART;VALUE=DATE:20261210", "DTEND:20261211T100000Z"))
        assertNull("floating start with a fixed end", intervals("DTSTART:20261210T090000", "DTEND:20261210T100000Z"))
        assertNull("unknown zone", intervals("DTSTART;TZID=Mars/Olympus:20261210T090000", "DTEND;TZID=Mars/Olympus:20261210T100000"))
        assertNull("not a calendar", SchedulingBusyAdd.intervals("not a calendar", berlin))
    }

    @Test fun `recurring events give nothing`() {
        assertNull(intervals("DTSTART:20261210T090000Z", "DTEND:20261210T100000Z", "RRULE:FREQ=WEEKLY"))
        assertNull(intervals("DTSTART:20261210T090000Z", "DTEND:20261210T100000Z", "RDATE:20261217T090000Z"))
        assertNull(intervals("DTSTART:20261210T090000Z", "DTEND:20261210T100000Z", "EXDATE:20261217T090000Z"))
        assertNull(intervals("RECURRENCE-ID:20261217T090000Z", "DTSTART:20261217T100000Z", "DTEND:20261217T110000Z"))
    }

    // Which intervals a set of uploads claims

    private val event = ics("DTSTART:20261210T090000Z", "DTEND:20261210T100000Z")
    private val earlier = ics("DTSTART:20261209T090000Z", "DTEND:20261209T100000Z")
    private val weekly = ics("DTSTART:20261209T090000Z", "DTEND:20261209T100000Z", "RRULE:FREQ=WEEKLY")

    @Test fun `an edit claims both versions, a creation the new one, a deletion none`() {
        assertEquals(listOf(span("2026-12-10T09:00:00Z", "2026-12-10T10:00:00Z"), span("2026-12-09T09:00:00Z", "2026-12-09T10:00:00Z")),
            SchedulingBusyAdd.writtenBusy(listOf(UploadedChange(item, event, UploadBase.Content(earlier))), "UTC"))
        assertEquals(listOf(span("2026-12-10T09:00:00Z", "2026-12-10T10:00:00Z")),
            SchedulingBusyAdd.writtenBusy(listOf(UploadedChange(item, event, UploadBase.None)), "UTC"))
        assertEquals(emptyList<Pair<Instant, Instant>>(),
            SchedulingBusyAdd.writtenBusy(listOf(UploadedChange(item, null, UploadBase.Content(weekly))), "UTC"))
    }

    @Test fun `an unknown or recurring version, or an unknown zone, gives nothing`() {
        assertNull(SchedulingBusyAdd.writtenBusy(listOf(UploadedChange(item, event, UploadBase.Unknown)), "UTC"))
        assertNull(SchedulingBusyAdd.writtenBusy(listOf(UploadedChange(item, event, UploadBase.Content(weekly))), "UTC"))
        assertNull(SchedulingBusyAdd.writtenBusy(listOf(UploadedChange(item, weekly, UploadBase.None)), "UTC"))
        assertNull(SchedulingBusyAdd.writtenBusy(listOf(UploadedChange(item, event, UploadBase.None)), "Not/AZone"))
    }

    // Revision token and request body

    @Test fun `the revision token matches the server's`() {
        assertEquals("stoken-raw", SchedulingBusyAdd.compositeToken(listOf(calendar to "stoken-raw")))
        // Vector from the server's composite_token for the same input.
        assertEquals("iZNqxjcp4DHkHXsUtPgxf-w5Ie620U41XG8IwGusrEU", SchedulingBusyAdd.compositeToken(listOf(
            "dest0000000000000000000000000000" to "stokenA_aaaaaaaaaaaaaaaaaaaaaaaaa",
            "busy1111111111111111111111111111" to "stokenB-bbbbbbbbbbbbbbbbbbbbbbbbb")))
        assertNull(SchedulingBusyAdd.compositeToken(listOf(calendar to "stoken-raw", other to null)))
        assertNull(SchedulingBusyAdd.compositeToken(emptyList()))
    }

    private fun grant(id: String = "grant-1", generation: Long = 4, mode: String = "scheduler", zone: String = "UTC",
                      sources: List<Pair<String, String?>> = listOf(calendar to "stokenAAAAAAAAAAAAAAAAAAAAAAAAAA")) =
        SchedulingGrant(id, mode, generation, zone, SchedulingBusyAdd.compositeToken(sources), sources)

    @Test fun `the body claims each uploaded item once, with whole-second UTC intervals`() {
        val body = SchedulingBusyAdd.busyAddBody(grant(), calendar,
            listOf(UploadedChange(item, event, UploadBase.None), UploadedChange(item, null, UploadBase.None)),
            listOf(Instant.parse("2026-12-10T09:00:00.500Z") to Instant.parse("2026-12-10T10:00:00.250Z")))
        assertEquals("{\"generation\":4,\"sourceToken\":\"stokenAAAAAAAAAAAAAAAAAAAAAAAAAA\"," +
            "\"changed\":[{\"sourceUid\":\"$calendar\",\"nativeUid\":\"$item\"}]," +
            "\"intervals\":[{\"start\":\"2026-12-10T09:00:00Z\",\"end\":\"2026-12-10T10:00:01Z\"}]}", body)
    }

    @Test fun `a body the server would refuse is not built`() {
        val one = listOf(UploadedChange(item, null, UploadBase.None))
        assertNull("too many items", SchedulingBusyAdd.busyAddBody(grant(), calendar,
            (0..SchedulingBusyAdd.MAX_CHANGED).map { UploadedChange("item${it.toString().padStart(28, 'A')}", null, UploadBase.None) }, emptyList()))
        assertNull("odd item uid", SchedulingBusyAdd.busyAddBody(grant(), calendar, listOf(UploadedChange("x\"y", null, UploadBase.None)), emptyList()))
        assertNull("calendar gone", SchedulingBusyAdd.busyAddBody(grant(sources = listOf(calendar to null)), calendar, one, emptyList()))
        assertNull("too many intervals", SchedulingBusyAdd.busyAddBody(grant(), calendar, one,
            List(SchedulingBusyAdd.MAX_INTERVALS + 1) { span("2026-12-10T09:00:00Z", "2026-12-10T10:00:00Z") }))
    }

    // The whole run, with a stand-in owner API

    private class FakeControl(var listed: List<List<SchedulingGrant>>, val failSend: Set<String> = emptySet()) : SchedulingControl {
        val sent = mutableListOf<Pair<String, String>>()
        var listings = 0
        override fun grants(): List<SchedulingGrant> {
            if (listed.isEmpty()) throw IOException("offline")
            return listed[minOf(listings++, listed.size - 1)]
        }
        override fun busyAdd(grantId: String, body: String): Int {
            if (grantId in failSend) throw IOException("offline")
            sent += grantId to body
            return 200
        }
    }

    private val revision = "stokenAAAAAAAAAAAAAAAAAAAAAAAAAA"
    private val edit = listOf(UploadedChange(item, event, UploadBase.Content(earlier)))

    private fun run(control: FakeControl, changes: List<UploadedChange> = edit, token: String? = revision,
                    overwritten: Boolean = false): Int {
        var reads = 0
        SchedulingBusyAdd.afterUpload(calendar, changes, control,
            currentToken = { reads++; token }, overwritten = { reads++; overwritten })
        return reads
    }

    @Test fun `a covering share gets one busy-add with the generation it lists after the checks`() {
        val control = FakeControl(listOf(listOf(grant(generation = 4)), listOf(grant(generation = 5))))
        run(control)
        assertEquals(1, control.sent.size)
        val (id, body) = control.sent[0]
        assertEquals("grant-1", id)
        assertTrue(body.startsWith("{\"generation\":5,"))
        assertTrue(body.contains("{\"start\":\"2026-12-10T09:00:00Z\",\"end\":\"2026-12-10T10:00:00Z\"}"))
        assertTrue(body.contains("{\"start\":\"2026-12-09T09:00:00Z\",\"end\":\"2026-12-09T10:00:00Z\"}"))
    }

    @Test fun `shares that don't cover the calendar cost no further request`() {
        val control = FakeControl(listOf(listOf(grant(mode = "full"), grant(sources = listOf(other to revision)))))
        assertEquals(0, run(control))
        assertEquals(1, control.listings)
        assertTrue(control.sent.isEmpty())
    }

    @Test fun `busy time that can't be computed sends nothing`() {
        val control = FakeControl(listOf(listOf(grant())))
        assertEquals(0, run(control, listOf(UploadedChange(item, weekly, UploadBase.None))))
        assertEquals(0, run(control, listOf(UploadedChange(item, event, UploadBase.Unknown))))
        assertTrue(control.sent.isEmpty())
    }

    @Test fun `another write to the calendar or the item sends nothing`() {
        val moved = FakeControl(listOf(listOf(grant()), listOf(grant(sources = listOf(calendar to "stokenZZZZZZZZZZZZZZZZZZZZZZZZZZ")))))
        run(moved)
        assertTrue(moved.sent.isEmpty())
        val overwritten = FakeControl(listOf(listOf(grant())))
        run(overwritten, overwritten = true)
        assertTrue(overwritten.sent.isEmpty())
        val unreadable = FakeControl(listOf(listOf(grant())))
        run(unreadable, token = null)
        assertTrue(unreadable.sent.isEmpty())
    }

    @Test fun `a multi-calendar share is checked against its whole revision token`() {
        val sources = listOf(other to "stokenBBBBBBBBBBBBBBBBBBBBBBBBBB", calendar to revision)
        val control = FakeControl(listOf(listOf(grant(sources = sources))))
        run(control)
        assertEquals(1, control.sent.size)
        assertTrue(control.sent[0].second.contains("\"sourceToken\":\"${SchedulingBusyAdd.compositeToken(sources)}\""))

        val forged = FakeControl(listOf(listOf(SchedulingGrant("grant-1", "scheduler", 4, "UTC", "stokenXXXXXXXXXXXXXXXXXXXXXXXXXX", sources))))
        run(forged)
        assertTrue(forged.sent.isEmpty())
    }

    @Test fun `failures are silent and one failed share doesn't stop the next`() {
        run(FakeControl(emptyList()))
        val control = FakeControl(listOf(listOf(grant(id = "grant-1"), grant(id = "grant-2"))), failSend = setOf("grant-1"))
        run(control)
        assertEquals(listOf("grant-2"), control.sent.map { it.first })
    }

    // HTTP

    @Test fun `the owner API is used only at an https server root`() {
        assertEquals("https://example.com/".toHttpUrl(), SchedulingControlHttp.origin("https://example.com".toHttpUrl()))
        assertNull(SchedulingControlHttp.origin("http://example.com/".toHttpUrl()))
        assertNull(SchedulingControlHttp.origin("https://example.com/etebase/".toHttpUrl()))
        assertNull(SchedulingControlHttp.origin("https://user:pass@example.com/".toHttpUrl()))
    }

    @Test fun `busy-add posts exact JSON with the session token`() {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setResponseCode(409).setBody("{\"code\":\"stale\"}"))
            val token = "a".repeat(40)
            val status = SchedulingControlHttp(OkHttpClient(), server.url("/"), token).busyAdd("grant-1", "{}")
            assertEquals(409, status)
            val request = server.takeRequest()
            assertEquals("POST", request.method)
            assertEquals("/api/v1/outbound-caldav/grants/grant-1/busy-add", request.path)
            assertEquals(listOf("application/json"), request.headers.values("Content-Type"))
            assertEquals("Token $token", request.getHeader("Authorization"))
            assertEquals("{}", request.body.readUtf8())
        }
    }

    @Test fun `the session token is kept only for the server it was sent to`() {
        MockWebServer().use { server ->
            server.enqueue(MockResponse())
            server.enqueue(MockResponse())
            val capture = SessionTokenCapture()
            val client = OkHttpClient.Builder().addInterceptor(capture).build()
            val origin = server.url("/")
            client.newCall(Request.Builder().url(server.url("/api/v1/authentication/")).build()).execute().close()
            assertNull(capture.tokenFor(origin))
            val token = "b".repeat(40)
            client.newCall(Request.Builder().url(server.url("/api/v1/collection/")).header("Authorization", "Token $token").build())
                .execute().close()
            assertEquals(token, capture.tokenFor(origin))
            assertNull(capture.tokenFor("https://elsewhere.example/".toHttpUrl()))
        }
    }
}
