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

/** Reads only diagnostic evidence for the synthetic upgrade row. Neither dumps nor job IDs are reported. */
internal class CalendarUpgradeDiagnostics(private val automation: UiAutomation, private val account: Account) {
    private val authority = CalendarContract.AUTHORITY
    private val endpoint = " ${account.name}/${account.type} u0 [$authority] "

    internal class Sample(
        val timestampMs: Long,
        val pendingBefore: Boolean,
        val pendingAfter: Boolean,
        val active: Boolean,
        val hourlySchedule: Boolean,
        val activeJobs: Set<Int>?,
        val pendingJobs: Set<Int>?,
        val periodicJobs: Set<Int>?,
        val registeredOneOffs: Set<Int>?,
        val registeredPeriodic: Set<Int>?,
        val completedJobs: Set<Int>?,
        val cancelledJobs: Set<Int>?,
    )

    fun capture(): Sample? = runCatching {
        // This fixture runs on user 0. Avoid matching another user's endpoint on any other device.
        if (Process.myUserHandle() != UserHandle.getUserHandleForUid(0)) return null
        val timestamp = SystemClock.elapsedRealtime()
        val pendingBefore = ContentResolver.isSyncPending(account, authority)
        val active = ContentResolver.isSyncActive(account, authority)
        val hourly = ContentResolver.getPeriodicSyncs(account, authority).any { it.period == 3600L && it.extras.isEmpty }
        val content = readDump("content")
        val scheduler = readDump("jobscheduler")
        val registered = registeredJobs(scheduler)
        Sample(timestamp, pendingBefore, ContentResolver.isSyncPending(account, authority), active, hourly,
            syncJobs(content, "Active Syncs"), syncJobs(content, "Pending Syncs"), syncJobs(content, "Periodic Syncs"),
            registered?.get(false).orEmpty().takeIf { registered != null },
            registered?.get(true).orEmpty().takeIf { registered != null },
            terminalJobs(scheduler, "Recently completed jobs:"),
            terminalJobs(scheduler, "Recently cancelled jobs:"))
    }.getOrNull()

    fun report(before: Sample?, after: Sample?): String {
        val periodicControl = before?.hourlySchedule == true &&
            before.periodicJobs.orEmpty().intersect(before.registeredPeriodic.orEmpty()).isNotEmpty()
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
            !after.pendingBefore && !after.pendingAfter -> "pending-clear"
            periodicControl && inventoryComplete && !after.active &&
                after.periodicJobs.orEmpty().isEmpty() && after.registeredPeriodic.orEmpty().isEmpty() &&
                after.pendingBefore && after.pendingAfter && formerOneOffs.isNotEmpty() &&
                priorOneOffsNowTerminal == formerOneOffs.size -> "possible-orphaned-pending-flag"
            else -> "inconclusive"
        }
        val elapsed = if (before != null && after != null) after.timestampMs - before.timestampMs else null
        return "calendarUpgrade: hourlyControl=$periodicControl, msBetweenSamples=$elapsed, " +
            "before={${summary(before)}}, after={${summary(after)}}, " +
            "priorOneOffsNowTerminal=$priorOneOffsNowTerminal, result=$interpretation"
    }

    private fun summary(sample: Sample?): String {
        if (sample == null) return "unavailable"
        val live = sample.pendingJobs.orEmpty() + sample.activeJobs.orEmpty() + sample.periodicJobs.orEmpty()
        val registered = sample.registeredOneOffs?.plus(sample.registeredPeriodic.orEmpty())
        return "pending=${sample.pendingBefore}/${sample.pendingAfter}, active=${sample.active}, " +
            "hourly=${sample.hourlySchedule}, syncActive=${sample.activeJobs?.size}, " +
            "syncPending=${sample.pendingJobs?.size}, syncPeriodic=${sample.periodicJobs?.size}, " +
            "registeredOneOff=${sample.registeredOneOffs?.size}, registeredPeriodic=${sample.registeredPeriodic?.size}, " +
            "correlated=${registered?.intersect(live)?.size}, " +
            "completed=${sample.completedJobs?.size}, cancelled=${sample.cancelledJobs?.size}"
    }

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
        val parcel = automation.executeShellCommand("dumpsys -t 2 $service")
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
        val REGISTERED = Regex("""Registered (\d+) jobs:""")
    }
}
