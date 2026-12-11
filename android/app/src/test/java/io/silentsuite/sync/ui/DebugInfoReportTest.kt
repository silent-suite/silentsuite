package io.silentsuite.sync.ui

import android.provider.CalendarContract
import android.provider.ContactsContract
import at.bitfire.ical4android.TaskProvider.ProviderName
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.IOException

class DebugInfoReportTest {

    private class SyntheticException(message: String, cause: Throwable) : Exception(message, cause)

    /** Its cause can be set after construction, which lets a test build a cause cycle. */
    private class CyclicException(message: String) : Exception(message) {
        var next: Throwable? = null
        override val cause: Throwable? get() = next
    }

    @Test
    fun exceptionDetailsIncludeCappedFramesForEachThrowableAndOmitMessages() {
        val root = IOException("root@example.invalid https://example.invalid/root").apply {
            stackTrace = frames("root", 1)
        }
        val cause = IllegalStateException("cause@example.invalid https://example.invalid/cause", root).apply {
            stackTrace = frames("cause", 41)
        }
        val error = SyntheticException("outer@example.invalid https://example.invalid/outer", cause).apply {
            stackTrace = frames("outer", 42)
            addSuppressed(UnsupportedOperationException("suppressed@example.invalid https://example.invalid/suppressed"))
        }

        val details = exceptionDetails(error)

        assertEquals(
            buildList {
                add(SyntheticException::class.java.name)
                for (line in 1..40)
                    add("  at ExampleSync.outer(ExampleSync.kt:$line)")
                add("  ... 2 more")
                add("Caused by: java.lang.IllegalStateException")
                for (line in 1..40)
                    add("  at ExampleSync.cause(ExampleSync.kt:$line)")
                add("  ... 1 more")
                add("Caused by: java.io.IOException")
                add("  at ExampleSync.root(ExampleSync.kt:1)")
            },
            details.lines(),
        )
        assertFalse(details.contains("@example.invalid"))
        assertFalse(details.contains("https://example.invalid/"))
    }

    private fun frames(method: String, count: Int): Array<StackTraceElement> =
        Array(count) { StackTraceElement("ExampleSync", method, "ExampleSync.kt", it + 1) }

    @Test
    fun exceptionChainStopsOnCauseCycle() {
        val first = CyclicException("a").apply { stackTrace = emptyArray() }
        val second = IllegalStateException("b", first).apply { stackTrace = emptyArray() }
        first.next = second

        assertEquals(
            listOf(CyclicException::class.java.name, "Caused by: java.lang.IllegalStateException"),
            exceptionDetails(first).lines(),
        )
    }

    @Test
    fun synchronizationInfoShowsOnlyPublicSyncTypeLabelsAfterThePhase() {
        val addressBooksAuthority = "example.invalid.addressbooks"
        val labels = mapOf(
            addressBooksAuthority to "Contacts",
            ContactsContract.AUTHORITY to "Contacts",
            CalendarContract.AUTHORITY to "Calendar",
            ProviderName.TasksOrg.authority to "Tasks (Tasks.org)",
            ProviderName.OpenTasks.authority to "Tasks (OpenTasks)",
            "example.invalid.unknown" to "Other",
        )
        for ((authority, label) in labels) {
            val info = synchronizationInfo("Creating local entries", authority, addressBooksAuthority)

            assertEquals("SYNCHRONIZATION INFO\nSynchronization phase: Creating local entries\nSync type: $label\n", info)
            assertFalse(info.contains(authority))
        }
        assertEquals(
            "SYNCHRONIZATION INFO\nSync type: Calendar\n",
            synchronizationInfo(null, CalendarContract.AUTHORITY, addressBooksAuthority),
        )
        assertEquals(
            "SYNCHRONIZATION INFO\nSynchronization phase: Creating local entries\n",
            synchronizationInfo("Creating local entries", null, addressBooksAuthority),
        )
        assertEquals("", synchronizationInfo(null, null, addressBooksAuthority))
    }

    @Test
    fun reportSourceLeavesOutDeviceInstallerAuthorityAndCaller() {
        val source = File("src/main/java/io/silentsuite/sync/ui/DebugInfoActivity.kt").readText()

        for (forbidden in listOf(
                "Build.MODEL", "Build.DEVICE", "Build.DISPLAY", "Build.MANUFACTURER",
                "getInstallerPackageName", "getInstallSourceInfo",
                "KEY_AUTHORITY", "KEY_CALLER", "Sentry",
        ))
            assertFalse("DebugInfoActivity must not use $forbidden", source.contains(forbidden))
    }

    @Test
    fun screenTextDescribesWhatSharingDoes() {
        // Sharing hands only the report text to an app the user picks: nothing goes to developers
        // automatically and nothing is attached.
        val share = File("src/main/java/io/silentsuite/sync/ui/DebugInfoActivity.kt").readText()
                .substringAfter("fun onShare(").substringBefore("class ReportViewModel")
        assertFalse(share.contains("EXTRA_STREAM"))
        assertTrue(share.contains("Intent.createChooser("))

        val strings = File("src/main/res/values/strings.xml").readText()
        val text = Regex("""<string name="debug_info_more_data_shared">([^<]*)</string>""")
                .find(strings)?.groupValues?.get(1) ?: throw AssertionError("debug_info_more_data_shared not found")
        assertFalse(text.contains("developers"))
        assertTrue(text.contains("Nothing else is attached"))
        assertTrue(text.contains("app you choose"))
    }
}
