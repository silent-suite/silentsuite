package io.silentsuite.sync.syncadapter

import at.bitfire.ical4android.ICalendar
import io.silentsuite.sync.log.Logger
import net.fortuna.ical4j.model.Component
import net.fortuna.ical4j.model.DateTime
import net.fortuna.ical4j.model.Parameter
import net.fortuna.ical4j.model.component.VEvent
import net.fortuna.ical4j.model.property.DateProperty
import okhttp3.HttpUrl
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONObject
import java.io.IOException
import java.io.StringReader
import java.security.MessageDigest
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit
import java.util.Base64
import java.util.concurrent.TimeUnit

/** What an uploaded item replaced on the server. */
internal sealed interface UploadBase {
    /** Nothing that occupied time: a new item, or one whose server copy was deleted. */
    object None : UploadBase
    /** An earlier upload that was never confirmed: what the server held is not known. */
    object Unknown : UploadBase
    /** The server's copy this upload replaced. */
    class Content(val ics: String) : UploadBase
}

/** An item one sync uploaded to a calendar; [content] is null for a deletion. */
internal class UploadedChange(val uid: String, val content: String?, val base: UploadBase)

/** The owner's view of one share, as the owner API lists it. [sources] lists (calendar uid, revision), destination first. */
internal class SchedulingGrant(
    val id: String,
    val mode: String,
    val generation: Long,
    val zone: String,
    val sourceToken: String?,
    val sources: List<Pair<String, String?>>,
)

internal interface SchedulingControl {
    /** The owner's shares; throws on any failure. */
    fun grants(): List<SchedulingGrant>
    /** Sends one busy-add [body] and returns the HTTP status. */
    fun busyAdd(grantId: String, body: String): Int
}

/**
 * Keeps the owner's scheduling shares current after this device uploads calendar changes.
 *
 * A scheduling share serves the busy time last published for its calendars. Any write to one of
 * them makes the share out of date, and an out-of-date share shows every slot as busy. The web app
 * publishes again after its own writes; this app instead sends the server the busy time of exactly
 * the events it uploaded (busy-add). The server accepts that only if those items are the only
 * changes since the last publication, and it only ever adds busy time.
 *
 * The server trusts these intervals, so a wrong one could hide busy time. Whatever can't be
 * computed for certain sends nothing for that share: recurring events, a replaced version that
 * isn't known, an item another device changed again after this upload. The share then stays out of
 * date (all busy) until a full publication. Every failure is silent and never affects the sync.
 */
internal object SchedulingBusyAdd {
    // Server limits (outbound CalDAV config: MAX_BUSY_ADD_CHANGED, MAX_BUSY_ADD_INTERVALS).
    const val MAX_CHANGED = 32
    const val MAX_INTERVALS = 2000

    private val nativeId = Regex("[A-Za-z0-9_-]{20,43}")
    private val opaque = Regex("[A-Za-z0-9_-]{1,128}")
    private val utcSecond = Regex("[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z")
    private val durationValue = Regex("\\+?P(?:([0-9]{1,6})W)?(?:([0-9]{1,6})D)?(?:T(?:([0-9]{1,9})H)?(?:([0-9]{1,9})M)?(?:([0-9]{1,9})S)?)?",
        RegexOption.IGNORE_CASE)
    private val floating = DateTimeFormatter.ofPattern("uuuuMMdd'T'HHmmss")
    private val recurrence = setOf("RRULE", "RDATE", "EXDATE", "EXRULE", "RECURRENCE-ID")
    private val fold = Regex("\\r?\\n[ \\t]")
    private val dateParameters = Regex("^(?:DTSTART|DTEND)((?:;(?:\"[^\"]*\"|[^\":\\r\\n])*)?):",
        setOf(RegexOption.IGNORE_CASE, RegexOption.MULTILINE))
    private val tzidParameter = Regex(";TZID=(\"[^\"]*\"|[^;:]*)", RegexOption.IGNORE_CASE)

    fun afterUpload(
        sourceUid: String,
        changes: List<UploadedChange>,
        control: SchedulingControl,
        currentToken: () -> String?,
        overwritten: () -> Boolean,
    ) {
        try {
            send(sourceUid, changes, control, currentToken, overwritten)
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
        } catch (e: Exception) {
            Logger.log.info("Scheduling shares: busy time not sent (${e.javaClass.simpleName})")
        }
    }

    private fun send(
        sourceUid: String,
        changes: List<UploadedChange>,
        control: SchedulingControl,
        currentToken: () -> String?,
        overwritten: () -> Boolean,
    ) {
        if (changes.isEmpty())
            return
        val covering = control.grants().filter { covers(it, sourceUid) }
        if (covering.isEmpty())
            return
        // Computed before any further request, so a share with nothing to send costs nothing more.
        val busy = covering.mapNotNull { grant -> writtenBusy(changes, grant.zone)?.let { grant.id to it } }.toMap()
        if (busy.size < covering.size)
            Logger.log.info("Scheduling shares: busy time of these changes can't be computed; the share stays out of date")
        if (busy.isEmpty())
            return
        // The calendar's revision now, then a check that no uploaded item changed again since this
        // upload. A share listed below at that same revision still holds exactly these uploads.
        val token = currentToken() ?: return
        if (overwritten()) {
            Logger.log.info("Scheduling shares: an uploaded item changed again; busy time not sent")
            return
        }
        for (grant in control.grants()) {
            val intervals = busy[grant.id] ?: continue
            if (!covers(grant, sourceUid) || grant.sources.first { it.first == sourceUid }.second != token ||
                    compositeToken(grant.sources) != grant.sourceToken) {
                Logger.log.info("Scheduling shares: calendar changed since the upload; busy time not sent")
                continue
            }
            val body = busyAddBody(grant, sourceUid, changes, intervals) ?: continue
            val status = try {
                control.busyAdd(grant.id, body)
            } catch (e: IOException) {
                Logger.log.info("Scheduling shares: busy time not sent (${e.javaClass.simpleName})")
                continue
            }
            Logger.log.info("Scheduling shares: busy time sent, HTTP $status")
        }
    }

    private fun covers(grant: SchedulingGrant, sourceUid: String) =
        grant.mode == "scheduler" && grant.sources.any { it.first == sourceUid }

    /**
     * The share's revision token over its calendars, as the server computes it: the raw revision
     * for one calendar, else a hash over every (calendar, revision), destination first. Null when a
     * calendar is gone.
     */
    fun compositeToken(sources: List<Pair<String, String?>>): String? {
        if (sources.isEmpty() || sources.any { (uid, token) -> token == null || !opaque.matches(uid) || !opaque.matches(token) })
            return null
        if (sources.size == 1)
            return sources[0].second
        // Compact JSON; the characters checked above need no escaping.
        val payload = sources.joinToString(",", "[", "]") { (uid, token) -> "[\"$uid\",\"$token\"]" }
        val digest = MessageDigest.getInstance("SHA-256")
        digest.update("silentsuite-outbound-sources-v1\u0000".toByteArray(Charsets.UTF_8))
        val hash = digest.digest(payload.toByteArray(Charsets.UTF_8))
        return Base64.getUrlEncoder().withoutPadding().encodeToString(hash).take(43)
    }

    /**
     * UTC intervals of the uploaded events in the share's [zone]: the new version of every created
     * or edited event and the version it replaced; nothing for a deletion (the time it frees stays
     * busy until a full publication). Null when any of them can't be computed for certain.
     */
    fun writtenBusy(changes: List<UploadedChange>, zone: String): List<Pair<Instant, Instant>>? {
        val zoneId = try { ZoneId.of(zone) } catch (e: Exception) { return null }
        val result = ArrayList<Pair<Instant, Instant>>()
        for (change in changes) {
            val content = change.content ?: continue
            result += intervals(content, zoneId) ?: return null
            when (val base = change.base) {
                UploadBase.None -> {}
                UploadBase.Unknown -> return null
                is UploadBase.Content -> result += intervals(base.ics, zoneId) ?: return null
            }
        }
        return result
    }

    fun busyAddBody(grant: SchedulingGrant, sourceUid: String, changes: List<UploadedChange>,
                    intervals: List<Pair<Instant, Instant>>): String? {
        val token = grant.sourceToken
        val uids = changes.map { it.uid }.distinct()
        if (token == null || !nativeId.matches(token) || !nativeId.matches(sourceUid) || grant.generation < 0 ||
                uids.isEmpty() || uids.size > MAX_CHANGED || uids.any { !nativeId.matches(it) } ||
                intervals.size > MAX_INTERVALS)
            return null
        val spans = intervals.map { (start, end) ->
            val from = start.truncatedTo(ChronoUnit.SECONDS)
            val to = end.truncatedTo(ChronoUnit.SECONDS).let { if (it < end) it.plusSeconds(1) else it }
            val text = DateTimeFormatter.ISO_INSTANT.format(from) to DateTimeFormatter.ISO_INSTANT.format(to)
            if (!utcSecond.matches(text.first) || !utcSecond.matches(text.second))
                return null
            text
        }
        // Every value is checked against a plain character set above, so none needs escaping.
        return buildString {
            append("{\"generation\":").append(grant.generation)
            append(",\"sourceToken\":\"").append(token).append('"')
            append(",\"changed\":")
            append(uids.joinToString(",", "[", "]") { "{\"sourceUid\":\"$sourceUid\",\"nativeUid\":\"$it\"}" })
            append(",\"intervals\":")
            append(spans.joinToString(",", "[", "]") { (start, end) -> "{\"start\":\"$start\",\"end\":\"$end\"}" })
            append('}')
        }
    }

    /** Intervals of the events in [ics]; null for a recurring event or one whose time can't be read for certain. */
    fun intervals(ics: String, zone: ZoneId): List<Pair<Instant, Instant>>? {
        // Checked on the raw text: when parsing, ical4j's DatePropertyRule (TzHelper) drops a TZID
        // its registry doesn't know and reads the wall time as UTC, so the parsed event no longer
        // shows that its zone was unknown.
        if (!knownZones(ics))
            return null
        val events = try {
            ICalendar.fromReader(StringReader(ics)).getComponents<VEvent>(Component.VEVENT)
        } catch (e: Exception) {
            return null
        }
        val result = ArrayList<Pair<Instant, Instant>>()
        for (event in events) {
            val interval = try { interval(event, zone) } catch (e: Exception) { null }
            when (interval) {
                null -> return null
                Unoccupied -> {}
                is Occupied -> result += interval.start to interval.end
            }
        }
        return result
    }

    /** Whether every TZID on a DTSTART or DTEND line of [ics] is a tz database zone. */
    private fun knownZones(ics: String): Boolean {
        val unfolded = ics.replace(fold, "")
        return dateParameters.findAll(unfolded).all { line ->
            tzidParameter.findAll(line.groupValues[1]).all { tzid ->
                try { ZoneId.of(tzid.groupValues[1].removeSurrounding("\"")); true } catch (e: Exception) { false }
            }
        }
    }

    private sealed interface Timing
    private object Unoccupied : Timing
    private class Occupied(val start: Instant, val end: Instant) : Timing

    private sealed interface Moment
    private class Day(val date: LocalDate) : Moment
    private class Floating(val time: LocalDateTime) : Moment
    /** [zone] is the zone for adding whole days. */
    private class Fixed(val instant: Instant, val zone: ZoneId) : Moment

    private fun interval(event: VEvent, zone: ZoneId): Timing? {
        var start: DateProperty? = null
        var end: DateProperty? = null
        var duration: String? = null
        for (property in event.properties) {
            // A property given twice is unreadable, like a recurrence.
            when (property.name.uppercase()) {
                in recurrence -> return null
                "DTSTART" -> {
                    if (start != null) return null
                    start = property as? DateProperty ?: return null
                }
                "DTEND" -> {
                    if (end != null) return null
                    end = property as? DateProperty ?: return null
                }
                "DURATION" -> {
                    if (duration != null) return null
                    duration = property.value ?: return null
                }
            }
        }
        if (start == null || (end != null && duration != null))
            return null
        val begin = moment(start) ?: return null
        val length = duration?.let { parseDuration(it) ?: return null }
        val finish = end?.let { moment(it) ?: return null }
        return when (begin) {
            is Day -> {
                val last = when {
                    finish != null -> (finish as? Day ?: return null).date
                    length != null -> if (length.second == 0L) begin.date.plusDays(length.first) else return null
                    else -> begin.date.plusDays(1)
                }
                occupied(begin.date.atStartOfDay(zone).toInstant(), last.atStartOfDay(zone).toInstant())
            }
            is Floating -> {
                val from = begin.time.atZone(zone).toInstant()
                when {
                    finish != null -> occupied(from, (finish as? Floating ?: return null).time.atZone(zone).toInstant())
                    length != null -> occupied(from, laterOf(
                        begin.time.plusDays(length.first).atZone(zone).toInstant().plusSeconds(length.second),
                        from.plusSeconds(length.first * 86_400 + length.second)))
                    else -> Unoccupied
                }
            }
            is Fixed -> when {
                finish != null -> occupied(begin.instant, (finish as? Fixed ?: return null).instant)
                length != null -> {
                    val exact = begin.instant.plusSeconds(length.first * 86_400 + length.second)
                    if (length.first == 0L) occupied(begin.instant, exact)
                    else occupied(begin.instant, laterOf(exact,
                        begin.instant.atZone(begin.zone).plusDays(length.first).toInstant().plusSeconds(length.second)))
                }
                else -> Unoccupied
            }
        }
    }

    // A DURATION's whole days are nominal (wall-clock) days in RFC 5545, but the parser may have
    // rewritten exact hours as days. Taking the later of both readings can only over-report.
    private fun laterOf(a: Instant, b: Instant) = if (a > b) a else b

    /** A DTEND must lie after the start, and a DURATION must be positive (as the web projection requires). */
    private fun occupied(start: Instant, end: Instant): Timing? = if (end > start) Occupied(start, end) else null

    private fun moment(property: DateProperty): Moment? {
        val date = property.date ?: return null
        val value = property.value ?: return null
        if (date !is DateTime)
            return Day(LocalDate.parse(value, DateTimeFormatter.BASIC_ISO_DATE))
        if (date.isUtc)
            return Fixed(Instant.ofEpochMilli(date.time), ZoneOffset.UTC)
        val timeZone = date.timeZone
        val tzid = property.getParameter<Parameter>(Parameter.TZID)?.value
        if (tzid == null && timeZone == null)
            return Floating(LocalDateTime.parse(value, floating))
        // The lenient parser still gives a TZID it can't resolve a zone of that name, with some
        // other zone's offsets. Only a tz database zone is trusted; for those the patched ical4j
        // takes offsets from the platform rules, as java.time does.
        if (tzid == null || timeZone?.id != tzid)
            return null
        val zoneId = try { ZoneId.of(tzid) } catch (e: Exception) { return null }
        return Fixed(Instant.ofEpochMilli(date.time), zoneId)
    }

    /** (whole days, seconds) of a positive DURATION value; null for anything else. */
    private fun parseDuration(value: String): Pair<Long, Long>? {
        val match = durationValue.matchEntire(value.trim()) ?: return null
        val (weeks, days, hours, minutes, seconds) = match.destructured
        if (value.contains('T', ignoreCase = true) && hours.isEmpty() && minutes.isEmpty() && seconds.isEmpty())
            return null
        val wholeDays = (weeks.toLongOrNull() ?: 0L) * 7 + (days.toLongOrNull() ?: 0L)
        val rest = (hours.toLongOrNull() ?: 0L) * 3600 + (minutes.toLongOrNull() ?: 0L) * 60 + (seconds.toLongOrNull() ?: 0L)
        return if (wholeDays > 0 || rest > 0) wholeDays to rest else null
    }
}

/** The owner API a scheduling share is managed through, called with the account's session token. */
internal class SchedulingControlHttp(
    client: OkHttpClient,
    private val origin: HttpUrl,
    private val token: String,
) : SchedulingControl {
    private val client = client.newBuilder()
        .callTimeout(8, TimeUnit.SECONDS)
        .followRedirects(false)
        .followSslRedirects(false)
        .build()

    override fun grants(): List<SchedulingGrant> {
        val text = call(request("grants").get().build()) { response ->
            if (response.code != 200)
                throw IOException("HTTP ${response.code}")
            val source = requireNotNull(response.body).source()
            if (source.request(MAX_RESPONSE + 1L))
                throw IOException("Response too large")
            source.buffer.readUtf8()
        }
        val list = JSONObject(text).getJSONArray("grants")
        return (0 until list.length()).map { index ->
            val grant = list.getJSONObject(index)
            val sourceUid = grant.getString("sourceUid")
            val sourceToken = if (grant.isNull("sourceToken")) null else grant.getString("sourceToken")
            // A server without several calendars per share lists only the destination.
            val sources = grant.optJSONArray("sources")?.let { array ->
                (0 until array.length()).map { i ->
                    val source = array.getJSONObject(i)
                    source.getString("uid") to (if (source.isNull("token")) null else source.getString("token"))
                }
            } ?: listOf(sourceUid to sourceToken)
            SchedulingGrant(grant.getString("id"), grant.getString("mode"), grant.getLong("generation"),
                grant.getString("zone"), sourceToken, sources)
        }
    }

    override fun busyAdd(grantId: String, body: String): Int {
        require(OPAQUE.matches(grantId))
        // Exactly "application/json": a String body would get a charset parameter the server refuses.
        val request = request("grants/$grantId/busy-add")
            .post(body.toByteArray(Charsets.UTF_8).toRequestBody("application/json".toMediaType()))
            .build()
        return call(request) { it.code }
    }

    private fun request(path: String) = Request.Builder()
        .url(origin.newBuilder().addPathSegments("api/v1/outbound-caldav/$path").build())
        .header("Authorization", "Token $token")
        .header("Accept", "application/json")
        .header("Cache-Control", "no-store")

    private fun <T> call(request: Request, read: (Response) -> T): T = client.newCall(request).execute().use(read)

    companion object {
        private const val MAX_RESPONSE = 1024 * 1024
        private val OPAQUE = Regex("[A-Za-z0-9_-]{1,128}")

        /** The server's origin, only for an https URL at its root (as the web app requires). */
        fun origin(url: HttpUrl): HttpUrl? =
            url.takeIf { it.isHttps && it.username.isEmpty() && it.password.isEmpty() && it.encodedPath == "/" &&
                    it.query == null && it.fragment == null }
                ?.newBuilder()?.encodedPath("/")?.build()
    }
}

/**
 * Remembers the session token the Etebase SDK last sent and where to; the SDK has no getter for
 * it. Kept in memory only, for owner API calls to that same server.
 */
internal class SessionTokenCapture : Interceptor {
    @Volatile
    private var seen: Pair<HttpUrl, String>? = null

    override fun intercept(chain: Interceptor.Chain): Response {
        val request = chain.request()
        val header = request.header("Authorization")
        if (header != null && TOKEN.matches(header)) {
            val url = request.url
            seen = HttpUrl.Builder().scheme(url.scheme).host(url.host).port(url.port).build() to header.removePrefix("Token ")
        }
        return chain.proceed(request)
    }

    fun tokenFor(origin: HttpUrl): String? = seen?.takeIf { it.first == origin }?.second

    private companion object {
        val TOKEN = Regex("Token [A-Za-z0-9]{40}")
    }
}
