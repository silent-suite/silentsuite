/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.syncadapter

import android.accounts.Account
import android.app.UiAutomation
import android.content.ContentResolver
import android.os.ParcelFileDescriptor
import android.os.Process
import android.os.SystemClock
import android.os.UserHandle
import android.provider.CalendarContract
import java.text.SimpleDateFormat
import java.util.Locale

/** Reads only diagnostic evidence for the synthetic upgrade row. Neither dumps nor job IDs are reported. */
internal class CalendarUpgradeDiagnostics(private val account: Account, private val automation: () -> UiAutomation) {
    private val authority = CalendarContract.AUTHORITY
    private val endpoint = " ${account.name}/${account.type} u0 [$authority] "

    internal class State(
        val elapsedMs: Long,
        val wallMs: Long,
        val master: Boolean,
        val pending: Boolean,
        val active: Boolean,
        val hourlySchedule: Boolean,
    ) {
        fun summary() = "elapsedMs=$elapsedMs, wallMs=$wallMs, master=$master, " +
            "pending=$pending, active=$active, hourly=$hourlySchedule"
    }

    internal class Sample(
        val before: State,
        val after: State,
        val activeJobs: Set<Int>?,
        val pendingJobs: Set<Int>?,
        val periodicJobs: Set<Int>?,
        val registeredOneOffs: Set<Int>?,
        val registeredPeriodic: Set<Int>?,
        val completedJobs: Set<Int>?,
        val cancelledJobs: Set<Int>?,
        val history: String,
    )

    fun state(): State? = runCatching {
        // This fixture runs on user 0. Avoid matching another user's endpoint on any other device.
        if (Process.myUserHandle() != UserHandle.getUserHandleForUid(0)) return null
        State(SystemClock.elapsedRealtime(), System.currentTimeMillis(),
            ContentResolver.getMasterSyncAutomatically(), ContentResolver.isSyncPending(account, authority),
            ContentResolver.isSyncActive(account, authority),
            ContentResolver.getPeriodicSyncs(account, authority).any { it.period == 3600L && it.extras.isEmpty })
    }.getOrNull()

    fun capture(historySinceMs: Long? = null): Sample? = runCatching {
        val before = state() ?: return null
        val content = readDump(if (historySinceMs != null) "content -a" else "content")
        val scheduler = readDump("jobscheduler")
        val after = state() ?: return null
        val registered = registeredJobs(scheduler)
        Sample(before, after,
            syncJobs(content, "Active Syncs"), syncJobs(content, "Pending Syncs"), syncJobs(content, "Periodic Syncs"),
            registered?.get(false).orEmpty().takeIf { registered != null },
            registered?.get(true).orEmpty().takeIf { registered != null },
            terminalJobs(scheduler, "Recently completed jobs:"),
            terminalJobs(scheduler, "Recently cancelled jobs:"),
            if (historySinceMs == null) "not-sampled" else history(content, historySinceMs))
    }.getOrNull()

    fun report(before: Sample?, after: Sample?): String {
        val periodicControl = when {
            before == null || before.periodicJobs == null || before.registeredPeriodic == null -> null
            else -> before.before.hourlySchedule && before.periodicJobs.intersect(before.registeredPeriodic).isNotEmpty()
        }
        val terminalSeen = after?.completedJobs.orEmpty() + after?.cancelledJobs.orEmpty()
        val terminalBefore = before?.completedJobs.orEmpty() + before?.cancelledJobs.orEmpty()
        val formerOneOffs = before?.pendingJobs.orEmpty() + before?.activeJobs.orEmpty()
        val priorOneOffsNowTerminal = ((terminalSeen - terminalBefore) intersect formerOneOffs).size
        val inventoryComplete = after != null && listOf(
            after.activeJobs, after.pendingJobs, after.periodicJobs, after.registeredOneOffs, after.registeredPeriodic,
        ).all { it != null }
        val interpretation = when {
            after == null -> "unavailable"
            after.activeJobs.orEmpty().isNotEmpty() || after.pendingJobs.orEmpty().isNotEmpty() -> "live-sync-work-observed"
            after.registeredOneOffs.orEmpty().isNotEmpty() -> "registered-one-off-observed"
            !after.before.pending && !after.after.pending -> "pending-clear"
            periodicControl == true && inventoryComplete && !after.before.active && !after.after.active &&
                after.periodicJobs.orEmpty().isEmpty() && after.registeredPeriodic.orEmpty().isEmpty() &&
                after.before.pending && after.after.pending && formerOneOffs.isNotEmpty() &&
                priorOneOffsNowTerminal == formerOneOffs.size -> "possible-orphaned-pending-flag"
            else -> "inconclusive"
        }
        val elapsed = if (before != null && after != null) after.before.elapsedMs - before.before.elapsedMs else null
        return "calendarUpgrade: hourlyControl=${periodicControl ?: "unavailable"}, msBetweenSamples=$elapsed, " +
            "before={${summary(before)}}, after={${summary(after)}}, " +
            "priorOneOffsNowTerminal=$priorOneOffsNowTerminal, result=$interpretation"
    }

    fun summary(sample: Sample?): String {
        if (sample == null) return "unavailable"
        val live = sample.pendingJobs.orEmpty() + sample.activeJobs.orEmpty() + sample.periodicJobs.orEmpty()
        val registered = sample.registeredOneOffs?.plus(sample.registeredPeriodic.orEmpty())
        return "start={${sample.before.summary()}}, end={${sample.after.summary()}}, syncActive=${count(sample.activeJobs)}, " +
            "syncPending=${count(sample.pendingJobs)}, syncPeriodic=${count(sample.periodicJobs)}, " +
            "registeredOneOff=${count(sample.registeredOneOffs)}, registeredPeriodic=${count(sample.registeredPeriodic)}, " +
            "correlated=${count(registered?.intersect(live))}, " +
            "completed=${count(sample.completedJobs)}, cancelled=${count(sample.cancelledJobs)}, history=${sample.history}"
    }

    // SyncManager's detailed history is held by system_server and survives replacement of the app.
    // Match the exact endpoint before classifying. A job ID alone can belong to another account.
    private fun history(lines: List<String>?, sinceMs: Long): String {
        if (lines == null || sinceMs <= 0) return "unavailable"
        val heading = lines.indexOfFirst { it.trim() == "Detailed Sync History" }
        val end = lines.indexOfFirst { it.trim() == "Observer tree:" }
        if (heading < 0 || end <= heading) return "unavailable"
        val date = SimpleDateFormat("yyyy-MM-dd HH:mm:ss.SSS", Locale.US).apply { isLenient = false }
        val entries = lines.subList(heading + 1, end).filter { HISTORY_LINE.containsMatchIn(it.trimStart()) }
        if (entries.isEmpty()) return "unavailable"
        val events = mutableMapOf<String, MutableList<Long>>()
        val observedStarts = mutableSetOf<Int>()
        val observedTerminalsAfterStart = mutableSetOf<Int>()
        for (line in entries) {
            val row = line.trimStart()
            val match = HISTORY_LINE.find(row) ?: continue
            val timestamp = date.parse(match.groupValues[1])?.time ?: return "unavailable"
            if (timestamp < sinceMs) continue
            val event = match.groupValues[2]
            val op = HISTORY_JOB.find(event) ?: continue
            // A redacted endpoint cannot be attributed to this fixture.
            if (event.startsWith(" ***/${account.type} u0 [$authority] ", op.range.last)) return "unavailable"
            if (!event.startsWith(endpoint, op.range.last)) continue
            val reason = when {
                event.startsWith("onStartJob()") -> "started"
                event.startsWith("onStopJob()") -> "scheduler-stopped"
                event.startsWith("callJobFinished()") && " needsReschedule=true " in event -> "finish-rescheduled"
                event.startsWith("callJobFinished()") && " needsReschedule=false " in event -> when (event.substringAfterLast(" why=", "")) {
                    "invalid op state: 5" -> "rejected-sync-disabled"
                    "invalid op state: 4" -> "rejected-not-syncable"
                    "invalid op state: 2", "invalid op state: 3" -> "rejected-account"
                    else -> "finished-other"
                }
                event.startsWith("removePeriodicSyncInternalH-canceling: ") -> "periodic-removal"
                else -> continue
            }
            val role = if (" (period=" in event.substring(op.range.last)) "periodic" else "one-off"
            val job = op.groupValues[1].toIntOrNull() ?: return "unavailable"
            if (reason == "started") observedStarts.add(job)
            if (event.startsWith("callJobFinished()") && " needsReschedule=false " in event &&
                job in observedStarts) observedTerminalsAfterStart.add(job)
            events.getOrPut("$role/$reason") { mutableListOf() }.add(timestamp)
        }
        if (events.isEmpty()) return "no-matching-events"
        val categories = events.entries.joinToString { (category, times) ->
            "$category=${times.size}@${times.first()}..${times.last()}"
        }
        return "[startedThenTerminal=${observedTerminalsAfterStart.size}, $categories]"
    }

    private fun count(jobs: Set<Int>?): String = jobs?.size?.toString() ?: "unavailable"

    private fun syncJobs(lines: List<String>?, label: String): Set<Int>? {
        if (lines == null) return null
        val heading = lines.indexOfFirst { it.trim().startsWith("$label: ") }
        if (heading < 0) return null
        val count = lines[heading].substringAfter(": ").toIntOrNull()?.takeIf { it in 0..256 } ?: return null
        val rows = lines.drop(heading + 1).takeWhile { it.isNotBlank() }
        if (rows.size != count) return null
        val matches = mutableSetOf<Int>()
        for (row in rows) {
            val job = SYNC_ROW.find(row) ?: return null
            if (" ***/${account.type} u0 [$authority] " in row) return null
            if (endpoint in row) matches += job.groupValues[1].toIntOrNull() ?: return null
        }
        return matches
    }

    private fun registeredJobs(lines: List<String>?): Map<Boolean, Set<Int>>? {
        if (lines == null) return null
        val index = lines.indexOfFirst { REGISTERED.matches(it.trim()) }
        if (index < 0) return null
        val expected = REGISTERED.matchEntire(lines[index].trim())?.groupValues?.get(1)?.toIntOrNull() ?: return null
        val rows = section(lines, index)
        val headings = rows.indices.filter { rows[it].trimStart().startsWith("JOB ") }
        if (headings.size != expected) return null
        val jobs = mapOf(false to mutableSetOf<Int>(), true to mutableSetOf<Int>())
        for ((position, first) in headings.withIndex()) {
            val details = rows.subList(first, headings.getOrNull(position + 1) ?: rows.size)
            if (details.none { "SyncJobService" in it }) continue
            val extras = details.singleOrNull { "SyncManagerJob=true" in it } ?: return null
            if (listOf("accountName", "accountType", "userId", "provider", "jobId").any { field(extras, it) == null }) return null
            if (field(extras, "accountName") in setOf("***", "<redacted>")) return null
            if (matchesEndpoint(extras)) {
                val periodic = field(extras, "isPeriodic")?.toBooleanStrictOrNull() ?: return null
                jobs.getValue(periodic).add(field(extras, "jobId")?.toIntOrNull() ?: return null)
            }
        }
        return jobs
    }

    private fun terminalJobs(lines: List<String>?, heading: String): Set<Int>? {
        if (lines == null) return null
        val index = lines.indexOfFirst { it.trim() == heading }
        if (index < 0) return null
        return section(lines, index).mapNotNull { line ->
            if ("SyncManagerJob=true" in line && matchesEndpoint(line)) field(line, "jobId")?.toIntOrNull() else null
        }.toSet()
    }

    private fun matchesEndpoint(line: String): Boolean =
        field(line, "accountName") == account.name && field(line, "accountType") == account.type &&
            field(line, "userId") == "0" && field(line, "provider") == authority

    private fun field(line: String, key: String): String? =
        Regex("""(?:^|[\s{,])$key=([^,}\s]+)""").findAll(line).singleOrNull()?.groupValues?.get(1)

    private fun section(lines: List<String>, index: Int): List<String> {
        val indent = lines[index].indexOfFirst { !it.isWhitespace() }
        return lines.drop(index + 1).takeWhile { it.isBlank() || it.indexOfFirst { c -> !c.isWhitespace() } > indent }
    }

    private fun readDump(service: String): List<String>? = runCatching {
        val parcel = automation().executeShellCommand("dumpsys -t 2 $service")
        ParcelFileDescriptor.AutoCloseInputStream(parcel).bufferedReader().use { reader ->
            val buffer = CharArray(4096)
            val text = StringBuilder()
            while (true) {
                val count = reader.read(buffer)
                if (count < 0) break
                if (text.length + count > 1_048_576) return null
                text.append(buffer, 0, count)
            }
            if ("DUMP TIMEOUT" in text) null else text.lineSequence().toList()
        }
    }.getOrNull()

    private companion object {
        val SYNC_ROW = Regex("""(?:^| - )JobId=(\d+) """)
        val HISTORY_JOB = Regex("""\bJobId=(\d+) """)
        val HISTORY_LINE = Regex("""^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3})\s+\d+\s+(.+)$""")
        val REGISTERED = Regex("""Registered (\d+) jobs:""")
    }
}
