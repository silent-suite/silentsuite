package io.silentsuite.sync.ui

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.app.Activity
import android.app.Instrumentation
import android.content.ActivityNotFoundException
import android.content.ClipboardManager
import android.content.Intent
import android.content.Context
import android.content.DialogInterface
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.Editable
import android.text.TextWatcher
import android.view.View
import android.widget.CheckBox
import android.widget.EditText
import android.widget.TextView
import androidx.appcompat.widget.Toolbar
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import com.google.android.material.navigation.NavigationView
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.Constants
import io.silentsuite.sync.R
import io.silentsuite.sync.dataexport.AndroidExportKind
import io.silentsuite.sync.model.CollectionInfo
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.ui.etebase.CollectionActivity
import io.silentsuite.sync.ui.account.SyncLifecycleWindows
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import io.silentsuite.sync.ui.report.ProblemReportTransport
import io.silentsuite.sync.ui.report.ReportProblemActivity
import io.silentsuite.sync.ui.report.ReportProblemViewModel
import io.silentsuite.sync.ui.settings.AppPreferences
import io.silentsuite.sync.utils.AndroidCompat
import java.net.URI
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class AccountDashboardRuntimeTest {
    @Test
    fun currentFailedServiceOpensReportWithExactPreviewAndExplicitLegacyFallback() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val launched = instrumentation.addMonitor(ReportProblemActivity::class.java.name, null, false)
        val capturedEmail = AtomicReference<Intent>()
        val emailMonitor = object : Instrumentation.ActivityMonitor() {
            override fun onStartActivity(intent: Intent): Instrumentation.ActivityResult? {
                if (intent.action != Intent.ACTION_SENDTO || intent.data?.scheme != "mailto") return null
                capturedEmail.set(Intent(intent))
                return Instrumentation.ActivityResult(Activity.RESULT_CANCELED, null)
            }
        }
        instrumentation.addMonitor(emailMonitor)
        val outgoing = CopyOnWriteArrayList<String>()
        ReportProblemViewModel.detailedTransportForTest = { body ->
            outgoing += body.toString(Charsets.UTF_8)
            if (outgoing.size == 1) ProblemReportTransport.Result.INVALID else ProblemReportTransport.Result.ACCEPTED
        }
        try {
            withDashboardAccount(beforeLaunch = { context, account ->
                val store = SyncStatusStore(context)
                val now = System.currentTimeMillis()
                assertTrue(store.recordRequested(account, setOf(SyncStatusStore.Service.CALENDAR), "runtime-private-request", now - 1_000))
                assertTrue(store.expireStale(account, SyncStatusStore.Service.CALENDAR, now,
                    platformActive = false, platformPending = false, interruptionAfterMillis = 1))
            }) { context, account, scenario ->
                val dashboardRef = AtomicReference<AccountActivity>()
                scenario.onActivity { activity ->
                    dashboardRef.set(activity)
                    val report = activity.findViewById<View>(R.id.caldav_report_failure)
                    assertTrue(report.isShown)
                    report.performClick()
                }
                val report = instrumentation.waitForMonitorWithTimeout(launched, 10_000) as ReportProblemActivity
                try {
                    waitUntil("focused report") { reportOnMain { report.hasWindowFocus() } }
                    val preview = reportOnMain {
                        val previewText = report.findViewById<TextView>(R.id.report_sync_preview).text.toString()
                        assertTrue(previewText.startsWith("--- Sync context ---\n"))
                        assertTrue(previewText.contains("\"service\": \"calendar\""))
                        assertTrue(previewText.contains("\"request_started\": \"no\""))
                        assertFalse(previewText.contains("runtime-private-request"))
                        assertFalse(previewText.contains(account.name))
                        assertEquals("", report.findViewById<EditText>(R.id.report_description).text.toString())
                        report.findViewById<View>(R.id.report_send).performClick()
                        previewText
                    }
                    waitUntil("relay validation rejection") {
                        reportOnMain {
                            report.findViewById<TextView>(R.id.report_status).text.toString() ==
                                report.getString(R.string.report_sync_rejected)
                        }
                    }
                    val attachment = preview.substringAfter('\n')
                    assertTrue(outgoing.single().contains(",\"sync_context\":$attachment"))
                    assertTrue(outgoing.single().contains("\"description\":\"(No description provided)\""))
                    reportOnMain {
                        val send = report.findViewById<View>(R.id.report_send)
                        assertFalse(send.isEnabled)
                        report.findViewById<View>(R.id.report_copy).performClick()
                        val clipboard = requireNotNull(report.getSystemService(ClipboardManager::class.java))
                        val copied = clipboard.primaryClip!!.getItemAt(0).text.toString()
                        assertTrue(copied.contains("(No description provided)"))
                        assertTrue(copied.endsWith(preview))
                        report.findViewById<View>(R.id.report_email_instead).performClick()
                        val email = capturedEmail.get().getStringExtra(Intent.EXTRA_TEXT).orEmpty()
                        assertTrue(email.contains("(No description provided)"))
                        assertTrue(email.endsWith(preview))
                        report.findViewById<CheckBox>(R.id.report_include_sync_context).performClick()
                        assertEquals(View.GONE, report.findViewById<View>(R.id.report_sync_preview).visibility)
                        report.findViewById<View>(R.id.report_copy).performClick()
                        assertFalse(clipboard.primaryClip!!.getItemAt(0).text.toString().contains(preview))
                        report.findViewById<View>(R.id.report_email_instead).performClick()
                        assertFalse(capturedEmail.get().getStringExtra(Intent.EXTRA_TEXT).orEmpty().contains(preview))
                        assertTrue(send.isEnabled)
                        send.performClick()
                    }
                    waitUntil("explicit legacy delivery") { outgoing.size == 2 }
                    assertFalse(outgoing.last().contains("sync_context"))
                    assertTrue(outgoing.last().contains("(No description provided)"))
                } finally {
                    reportOnMain { report.finish() }
                    waitUntil("report activity destroyed") { reportOnMain { report.isDestroyed } }
                }

                val dashboard = dashboardRef.get()
                val store = SyncStatusStore(context)
                val service = SyncStatusStore.Service.CALENDAR
                val retryAt = System.currentTimeMillis()
                assertTrue(store.beginAttempt(account, service, "runtime-retry", retryAt, null))
                assertTrue(store.recordSuccess(account, service, "runtime-retry", retryAt))
                reportOnMain { dashboard.refresh() }
                waitUntil("report action after recovery") {
                    reportOnMain {
                        val action = dashboard.findViewById<TextView>(R.id.caldav_report_failure)
                        action.isShown && action.text.toString() == context.getString(R.string.report_recent_failure)
                    }
                }
                val recoveredLaunch = instrumentation.addMonitor(ReportProblemActivity::class.java.name, null, false)
                try {
                    reportOnMain { dashboard.findViewById<View>(R.id.caldav_report_failure).performClick() }
                    val recoveredReport =
                        instrumentation.waitForMonitorWithTimeout(recoveredLaunch, 10_000) as ReportProblemActivity
                    try {
                        reportOnMain {
                            val preview = recoveredReport.findViewById<TextView>(R.id.report_sync_preview).text.toString()
                            assertTrue(preview.contains("\"failure\":"))
                            assertTrue(preview.contains("\"reason\": \"interrupted\""))
                            assertTrue(preview.contains("\"kind\": \"recovered\""))
                            recoveredReport.findViewById<View>(R.id.report_clear_sync_history).performClick()
                            assertFalse(recoveredReport.findViewById<View>(R.id.report_sync_preview).isShown)
                        }
                        assertEquals(SyncStatusStore.TerminalResult.SUCCESS, store.status(account, service).lastTerminalResult)
                        assertEquals(2, outgoing.size)
                    } finally {
                        reportOnMain { recoveredReport.finish() }
                        waitUntil("recovered report activity destroyed") { reportOnMain { recoveredReport.isDestroyed } }
                    }
                } finally {
                    instrumentation.removeMonitor(recoveredLaunch)
                }
                reportOnMain { dashboard.refresh() }
                waitUntil("recovered report action cleared") {
                    reportOnMain { !dashboard.findViewById<View>(R.id.caldav_report_failure).isShown }
                }
            }
        } finally {
            instrumentation.removeMonitor(launched)
            instrumentation.removeMonitor(emailMonitor)
            ReportProblemViewModel.detailedTransportForTest = null
        }
    }

    private fun <T> reportOnMain(block: () -> T): T {
        val result = AtomicReference<Result<T>>()
        val completed = CountDownLatch(1)
        check(Handler(Looper.getMainLooper()).post {
            result.set(runCatching(block))
            completed.countDown()
        })
        assertTrue("Report main-thread action did not finish", completed.await(10, TimeUnit.SECONDS))
        return result.get().getOrThrow()
    }

    @Test fun requestedQueuedRunningSettlingAndTerminalStatesNeverFlashGenericAttention() {
        val phase = AtomicInteger(0)
        AccountActivity.AccountInfoViewModel.lifecycleWindowsOverride =
            SyncLifecycleWindows(interruptionAfterMillis = Long.MAX_VALUE)
        withDashboardAccount(loaderOverride = { loaderContext, exact, _ ->
            val store = SyncStatusStore(loaderContext)
            AccountActivity.AccountInfo().apply {
                caldav = service(CollectionInfo.Type.CALENDAR, store.status(exact, SyncStatusStore.Service.CALENDAR)).also {
                    it.pending = phase.get() == 1
                    it.refreshing = phase.get() == 2
                }
                carddav = service(CollectionInfo.Type.ADDRESS_BOOK, store.status(exact, SyncStatusStore.Service.CONTACTS))
                taskdav = service(CollectionInfo.Type.TASKS, store.status(exact, SyncStatusStore.Service.TASKS))
            }
        }) { context, account, scenario ->
            val overallText = AtomicReference<String>("")
            val caldavText = AtomicReference<String>("")
            scenario.onActivity { activity ->
                val systemBars = requireNotNull(ViewCompat.getRootWindowInsets(activity.window.decorView))
                    .getInsets(WindowInsetsCompat.Type.systemBars())
                val dashboard = activity.findViewById<View>(R.id.parent)
                val location = IntArray(2)
                dashboard.getLocationOnScreen(location)
                assertTrue("Dashboard starts under the status bar", location[1] >= systemBars.top)
                assertTrue(
                    "Dashboard ends under the navigation bar",
                    location[1] + dashboard.height <= activity.window.decorView.height - systemBars.bottom,
                )
                fun observe(viewId: Int, observed: AtomicReference<String>) {
                    val view = activity.findViewById<TextView>(viewId)
                    observed.set(view.text.toString())
                    view.addTextChangedListener(object : TextWatcher {
                        override fun beforeTextChanged(text: CharSequence?, start: Int, count: Int, after: Int) = Unit
                        override fun onTextChanged(text: CharSequence?, start: Int, before: Int, count: Int) {
                            observed.set(text?.toString().orEmpty())
                        }
                        override fun afterTextChanged(text: Editable?) = Unit
                    })
                }
                observe(R.id.dashboard_overall_status, overallText)
                observe(R.id.caldav_status, caldavText)
            }
            val store = SyncStatusStore(context)
            val now = System.currentTimeMillis()
            assertTrue(store.recordRequested(account, setOf(SyncStatusStore.Service.TASKS), "old-pending", 1))
            assertTrue(store.beginAttempt(account, SyncStatusStore.Service.CONTACTS, "old-active", 1, null))
            assertTrue(store.expireStale(account, SyncStatusStore.Service.TASKS, now,
                platformActive = false, platformPending = true, interruptionAfterMillis = 1))
            assertTrue(store.expireStale(account, SyncStatusStore.Service.CONTACTS, now,
                platformActive = true, platformPending = false, interruptionAfterMillis = 1))
            assertEquals("old-pending", store.status(account, SyncStatusStore.Service.TASKS).activeRequestId)
            assertEquals("old-active", store.status(account, SyncStatusStore.Service.CONTACTS).activeAttemptId)
            // The assertions above prove platform-authoritative stale retention. Clear that
            // independent fixture before verifying the dashboard's Calendar phase projection.
            assertTrue(store.clear(account))
            assertTrue(store.recordRequested(account, setOf(SyncStatusStore.Service.CALENDAR), "runtime-request", now))
            scenario.onActivity { it.refresh() }
            val requested = context.getString(R.string.dashboard_status_requested)
            assertEquals(requested, waitForObservedText(overallText, requested))
            assertFalse(overallText.get().contains("Needs attention", ignoreCase = true))
            phase.set(1)
            scenario.onActivity { it.refresh() }
            val queued = context.getString(R.string.dashboard_status_queued)
            assertEquals(queued, waitForObservedText(overallText, queued))
            assertFalse(overallText.get().contains("Needs attention", ignoreCase = true))
            phase.set(2)
            scenario.onActivity { it.refresh() }
            val syncing = context.getString(R.string.dashboard_status_syncing)
            assertEquals(syncing, waitForObservedText(overallText, syncing))
            assertFalse(overallText.get().contains("Needs attention", ignoreCase = true))
            assertTrue(store.beginAttempt(account, SyncStatusStore.Service.CALENDAR, "runtime-attempt", now + 1, "runtime-request"))
            phase.set(3)
            scenario.onActivity { it.refresh() }
            val settling = context.getString(R.string.dashboard_status_settling)
            assertEquals(settling, waitForObservedText(overallText, settling))
            assertFalse(overallText.get().contains("Needs attention", ignoreCase = true))
            assertTrue(store.recordSuccess(account, SyncStatusStore.Service.CALENDAR, "runtime-attempt", now + 2))
            scenario.onActivity { it.refresh() }
            val synced = context.getString(R.string.dashboard_status_synced)
            assertEquals(synced, waitForObservedText(caldavText, synced))
            assertFalse(overallText.get().contains("Needs attention", ignoreCase = true))
        }
    }

    @Test fun missingTaskProviderOutranksTaskLifecycleWithoutChangingSiblingsOrEvidence() {
        assertMaintenanceDoesNotBackdateNewerRequests()
        assertMaintenancePreservesRollbackInterruptionWindow()
        val phase = AtomicInteger(0)
        AccountActivity.AccountInfoViewModel.lifecycleWindowsOverride =
            SyncLifecycleWindows(interruptionAfterMillis = Long.MAX_VALUE)
        withDashboardAccount(loaderOverride = { loaderContext, exact, _ ->
            val store = SyncStatusStore(loaderContext)
            AccountActivity.AccountInfo().apply {
                caldav = service(CollectionInfo.Type.CALENDAR, store.status(exact, SyncStatusStore.Service.CALENDAR))
                carddav = service(CollectionInfo.Type.ADDRESS_BOOK, store.status(exact, SyncStatusStore.Service.CONTACTS))
                taskdav = service(CollectionInfo.Type.TASKS, store.status(exact, SyncStatusStore.Service.TASKS)).also {
                    it.pending = phase.get() == 2
                    it.refreshing = phase.get() == 3
                }
            }
        }) { context, account, scenario ->
            assertEquals("this check needs a device without a task provider", null,
                io.silentsuite.sync.utils.TaskProviderHandling.getWantedTaskSyncProvider(context))
            val store = SyncStatusStore(context)
            val now = System.currentTimeMillis()
            assertTrue(store.recordRequested(account, setOf(SyncStatusStore.Service.TASKS), "tasks-request", now - 2))
            assertTrue(store.recordRequested(account, setOf(SyncStatusStore.Service.CALENDAR), "calendar-request", now - 2))
            val appNeeded = context.getString(R.string.dashboard_status_task_app_needed)
            val appDetail = context.getString(R.string.dashboard_detail_task_provider)
            val calendarRequested = context.getString(R.string.dashboard_status_requested)
            // The running phase shows the Tasks row's indeterminate ProgressBar. Like the mixed test,
            // take the Activity once before that row renders and read it through bounded main-thread
            // posts: scenario.onActivity first waits for a main queue the spinner keeps busy on API 21.
            val dashboardActivity = AtomicReference<AccountActivity>()
            scenario.onActivity { dashboardActivity.set(it) }
            val activity = dashboardActivity.get()
            fun <T> onMain(read: () -> T): T {
                val value = AtomicReference<T>()
                val done = CountDownLatch(1)
                activity.runOnUiThread { try { value.set(read()) } finally { done.countDown() } }
                assertTrue("dashboard main thread did not run the read", done.await(10, TimeUnit.SECONDS))
                return value.get()
            }
            fun refreshAndWaitForDelivery() {
                val before = onMain { activity.accountInfoDeliveryCount.also { activity.refresh() } }
                waitUntil("dashboard model delivered again") { onMain { activity.accountInfoDeliveryCount } > before }
            }
            var contactsShown: String? = null
            var failure: Throwable? = null
            try {
                listOf("open request", "open attempt", "pending", "running").forEachIndexed { index, name ->
                    if (index == 1) assertTrue(store.beginAttempt(account, SyncStatusStore.Service.TASKS, "tasks-attempt", now - 1, "tasks-request"))
                    phase.set(index)
                    val stored = store.status(account, SyncStatusStore.Service.TASKS)
                    refreshAndWaitForDelivery()
                    val (tasks, tasksDetail, overall, contacts) = onMain {
                        listOf(R.id.taskdav_status, R.id.taskdav_status_detail, R.id.dashboard_overall_status, R.id.carddav_status)
                            .map { activity.findViewById<TextView>(it).text.toString() }
                    }
                    assertEquals("Tasks without a task app, $name", appNeeded, tasks)
                    assertEquals(appDetail, tasksDetail)
                    assertEquals(calendarRequested, overall)
                    contactsShown?.let { assertEquals(it, contacts) } ?: run { contactsShown = contacts }
                    assertEquals("rendering leaves the stored Tasks evidence as it was", stored,
                        store.status(account, SyncStatusStore.Service.TASKS))
                }
            } catch (e: Throwable) {
                failure = e
                throw e
            } finally {
                // Leave the running row before ActivityScenario.close() waits for the main queue, also
                // when a phase failed. A cleanup failure never replaces the phase's own failure.
                phase.set(-1)
                try {
                    refreshAndWaitForDelivery()
                    assertEquals(View.GONE, onMain { activity.findViewById<View>(R.id.taskdav_refreshing).visibility })
                } catch (cleanup: Throwable) {
                    failure?.addSuppressed(cleanup) ?: throw cleanup
                }
            }
        }
    }

    @Test fun taskAppReminderCancelKeepsItAndTemporaryHideLastsOnlyForThisVisitAcrossRecreation() {
        withDashboardAccount { context, account, scenario ->
            assertEquals("this check needs a device without a task provider", null,
                io.silentsuite.sync.utils.TaskProviderHandling.getWantedTaskSyncProvider(context))
            val oldDialog = AtomicReference<androidx.appcompat.app.AlertDialog>()
            scenario.onActivity { activity ->
                assertTaskReminder(activity, shown = true)
                activity.findViewById<View>(R.id.dashboard_task_reminder_dismiss).performClick()
                oldDialog.set(requireNotNull(activity.taskReminderDismissDialog))
            }
            scenario.recreate()
            waitForModel(scenario)
            scenario.onActivity { activity ->
                assertFalse(oldDialog.get().isShowing)
                assertTaskReminder(activity, shown = true)
                assertFalse(AppPreferences(activity).hideTaskAppReminder)
            }
            // Dialog buttons dispatch through the dialog's handler, so each outcome is read in the next
            // main-thread turn.
            scenario.onActivity { activity ->
                assertTaskReminder(activity, shown = true)
                // Cancel and system back both leave the reminder and the preference untouched.
                activity.findViewById<View>(R.id.dashboard_task_reminder_dismiss).performClick()
                val dialog = requireNotNull(activity.taskReminderDismissDialog)
                assertTrue(dialog.isShowing)
                assertFalse(requireNotNull(dialog.findViewById<CheckBox>(R.id.task_reminder_dont_show_again)).isChecked)
                dialog.getButton(DialogInterface.BUTTON_NEGATIVE).performClick()
            }
            scenario.onActivity { activity ->
                assertFalse(requireNotNull(activity.taskReminderDismissDialog).isShowing)
                assertTaskReminder(activity, shown = true)
                activity.findViewById<View>(R.id.dashboard_task_reminder_dismiss).performClick()
                val dialog = requireNotNull(activity.taskReminderDismissDialog)
                assertTrue(dialog.isShowing)
                @Suppress("DEPRECATION") dialog.onBackPressed()
            }
            scenario.onActivity { activity ->
                assertFalse(requireNotNull(activity.taskReminderDismissDialog).isShowing)
                assertTaskReminder(activity, shown = true)
                assertFalse(AppPreferences(activity).hideTaskAppReminder)

                // Hide without "Don't show again": siblings keep their honest headline and action.
                activity.findViewById<View>(R.id.dashboard_task_reminder_dismiss).performClick()
                requireNotNull(activity.taskReminderDismissDialog).getButton(DialogInterface.BUTTON_POSITIVE).performClick()
            }
            scenario.onActivity { activity ->
                assertFalse(requireNotNull(activity.taskReminderDismissDialog).isShowing)
                assertTaskReminder(activity, shown = false)
                assertEquals(activity.getString(R.string.dashboard_status_never_synced), dashboardText(activity, R.id.dashboard_overall_status))
                assertEquals(activity.getString(R.string.account_synchronize_now), dashboardText(activity, R.id.dashboard_context_action))
                assertFalse(AppPreferences(activity).hideTaskAppReminder)
            }
            assertEquals(null, SyncStatusStore(context).status(account, SyncStatusStore.Service.TASKS).lastFailureCategory)

            scenario.recreate()
            waitForModel(scenario)
            scenario.onActivity { assertTaskReminder(it, shown = false) }

            // A fresh launch of the account screen carries no visit state, so the reminder returns.
            ActivityScenario.launch<AccountActivity>(AccountActivity.newIntent(context, account)).use { fresh ->
                waitForModel(fresh)
                fresh.onActivity { assertTaskReminder(it, shown = true) }
            }
        }
    }

    @Test fun taskAppReminderDontShowAgainPersistsLocallyAndNeverHidesOtherIssuesOrTasksStatus() {
        // Contacts outcomes are generation-scoped and cannot be recorded directly, so its row mirrors the Calendar
        // evidence here: that lets every non-Tasks service reach success through the real dashboard.
        withDashboardAccount(loaderOverride = { loaderContext, exact, _ ->
            val store = SyncStatusStore(loaderContext)
            AccountActivity.AccountInfo().apply {
                caldav = service(CollectionInfo.Type.CALENDAR, store.status(exact, SyncStatusStore.Service.CALENDAR))
                carddav = service(CollectionInfo.Type.ADDRESS_BOOK, store.status(exact, SyncStatusStore.Service.CALENDAR))
                taskdav = service(CollectionInfo.Type.TASKS, store.status(exact, SyncStatusStore.Service.TASKS))
            }
        }) { context, account, scenario ->
            assertEquals("this check needs a device without a task provider", null,
                io.silentsuite.sync.utils.TaskProviderHandling.getWantedTaskSyncProvider(context))
            val store = SyncStatusStore(context)
            val now = System.currentTimeMillis()
            fun refreshAndWait() {
                var before = 0
                scenario.onActivity { before = it.accountInfoDeliveryCount; it.refresh() }
                waitForDeliveryAfter(scenario, before)
            }

            // A different headline never offers the task app dismissal.
            assertTrue(store.recordFailure(account, SyncStatusStore.Service.CALENDAR,
                SyncStatusStore.FailureCategory.AUTHENTICATION, now))
            refreshAndWait()
            scenario.onActivity { activity ->
                assertEquals(activity.getString(R.string.dashboard_status_authentication), dashboardText(activity, R.id.dashboard_overall_status))
                assertEquals(View.GONE, activity.findViewById<View>(R.id.dashboard_task_reminder_dismiss).visibility)
            }
            assertTrue(store.clear(account))
            refreshAndWait()

            scenario.onActivity { activity ->
                assertTaskReminder(activity, shown = true)
                activity.findViewById<View>(R.id.dashboard_task_reminder_dismiss).performClick()
                val dialog = requireNotNull(activity.taskReminderDismissDialog)
                requireNotNull(dialog.findViewById<CheckBox>(R.id.task_reminder_dont_show_again)).performClick()
                dialog.getButton(DialogInterface.BUTTON_POSITIVE).performClick()
            }
            scenario.onActivity { activity ->
                assertTaskReminder(activity, shown = false)
                assertTrue(AppPreferences(activity).hideTaskAppReminder)
            }

            // A higher-priority issue must not bring back the hidden reminder as secondary text.
            assertTrue(store.recordFailure(account, SyncStatusStore.Service.CALENDAR,
                SyncStatusStore.FailureCategory.AUTHENTICATION, now + 1))
            refreshAndWait()
            scenario.onActivity { activity ->
                assertTaskReminder(activity, shown = false)
                assertEquals(activity.getString(R.string.dashboard_status_authentication), dashboardText(activity, R.id.dashboard_overall_status))
                assertFalse(dashboardText(activity, R.id.dashboard_last_result).contains(
                    activity.getString(R.string.dashboard_status_task_app_needed)))
                assertTrue(activity.findViewById<View>(R.id.dashboard_context_action).isShown)
            }

            // Another service's issue keeps its headline and action while the reminder stays hidden.
            assertTrue(store.recordFailure(account, SyncStatusStore.Service.CALENDAR,
                SyncStatusStore.FailureCategory.NETWORK, now + 2))
            refreshAndWait()
            scenario.onActivity { activity ->
                assertTaskReminder(activity, shown = false)
                assertTrue(activity.findViewById<View>(R.id.dashboard_status_row).isShown)
                assertEquals(activity.getString(R.string.dashboard_status_network), dashboardText(activity, R.id.dashboard_overall_status))
                assertEquals(activity.getString(R.string.dashboard_retry_sync), dashboardText(activity, R.id.dashboard_context_action))
                assertTrue(activity.findViewById<View>(R.id.dashboard_context_action).isShown)
            }

            // Hiding the reminder never turns the other services' success into an account-wide one.
            assertTrue(store.recordSuccess(account, SyncStatusStore.Service.CALENDAR, now + 3))
            refreshAndWait()
            scenario.onActivity { activity ->
                assertEquals(activity.getString(R.string.dashboard_status_synced), dashboardText(activity, R.id.caldav_status))
                assertEquals(activity.getString(R.string.dashboard_status_synced), dashboardText(activity, R.id.carddav_status))
                assertTaskReminder(activity, shown = false)
                assertEquals(View.GONE, activity.findViewById<View>(R.id.dashboard_status_row).visibility)
                assertEquals(View.GONE, activity.findViewById<View>(R.id.dashboard_context_action).visibility)
                assertEquals(account.name, dashboardText(activity, R.id.dashboard_account_identity))
            }

            // Launch last: ActivityScenario's fresh task can destroy the original Activity.
            // All assertions on the original scenario must finish before this cold screen visit.
            ActivityScenario.launch<AccountActivity>(AccountActivity.newIntent(context, account)).use { fresh ->
                waitForModel(fresh)
                fresh.onActivity { assertTaskReminder(it, shown = false) }
            }
        }
    }

    private fun dashboardText(activity: AccountActivity, viewId: Int) =
        activity.findViewById<TextView>(viewId).text.toString()

    private fun assertTaskReminder(activity: AccountActivity, shown: Boolean) {
        val appNeeded = activity.getString(R.string.dashboard_status_task_app_needed)
        val appDetail = activity.getString(R.string.dashboard_detail_task_provider)
        val learn = activity.getString(R.string.dashboard_install_task_app)
        // The Tasks service row keeps its status whether or not the reminder is shown; the
        // explanation appears once, in the headline while it shows the reminder.
        assertEquals(appNeeded, dashboardText(activity, R.id.taskdav_status))
        assertEquals(appDetail, dashboardText(activity, R.id.taskdav_status_detail))
        assertEquals(if (shown) View.GONE else View.VISIBLE,
            activity.findViewById<View>(R.id.taskdav_status_detail).visibility)
        val dismiss = activity.findViewById<View>(R.id.dashboard_task_reminder_dismiss)
        val primary = activity.findViewById<TextView>(R.id.dashboard_context_action)
        val action = activity.findViewById<TextView>(R.id.dashboard_task_app_action)
        if (shown) {
            assertTrue(dismiss.isShown)
            assertEquals(activity.getString(R.string.dashboard_task_reminder_dismiss), dismiss.contentDescription.toString())
            val minTarget = (48 * activity.resources.displayMetrics.density).toInt()
            assertTrue(dismiss.layoutParams.width >= minTarget && dismiss.layoutParams.height >= minTarget)
            assertEquals(appNeeded, dashboardText(activity, R.id.dashboard_overall_status))
            assertEquals(appDetail, dashboardText(activity, R.id.dashboard_last_result))
            assertTrue(action.isShown)
            assertEquals(learn, action.text.toString())
            assertFalse(primary.isShown)
        } else {
            assertEquals(View.GONE, dismiss.visibility)
            val row = activity.findViewById<View>(R.id.dashboard_status_row)
            assertFalse(row.isShown && dashboardText(activity, R.id.dashboard_overall_status) == appNeeded)
            assertFalse(row.isShown && dashboardText(activity, R.id.dashboard_last_result) == appDetail)
            assertFalse(action.isShown)
            assertFalse(primary.isShown && primary.text.toString() == learn)
        }
    }

    @Test fun freshContactsGenerationFinishesBeforeChildDispatchOrCompletion() {
        withDashboardAccount(loaderOverride = { loaderContext, exact, _ ->
            val store = SyncStatusStore(loaderContext)
            AccountActivity.AccountInfo().apply {
                caldav = service(CollectionInfo.Type.CALENDAR, store.status(exact, SyncStatusStore.Service.CALENDAR))
                carddav = service(CollectionInfo.Type.ADDRESS_BOOK, store.status(exact, SyncStatusStore.Service.CONTACTS))
                taskdav = service(CollectionInfo.Type.TASKS, store.status(exact, SyncStatusStore.Service.TASKS))
            }
        }) { context, account, scenario ->
            val child = Account("runtime-pending-child", "child")
            val store = SyncStatusStore(context)
            val startedAt = System.currentTimeMillis()
            val attemptId = "runtime-pending-parent"
            assertTrue(store.beginAttempt(account, SyncStatusStore.Service.CONTACTS, attemptId, startedAt, null))
            val started = store.attachContactsChildren(store.identity(account), attemptId,
                setOf(store.childIdentity(child, "runtime-pending-child-generation")), startedAt)
            assertTrue(started is SyncStatusStore.ContactsStart.Started)
            scenario.onActivity { it.refresh() }
            waitForText(scenario, R.id.carddav_status) {
                it == context.getString(R.string.dashboard_status_settling)
            }
        }
    }

    @Test fun mixedActiveAndSiblingActionableOrTransientIssuesKeepCurrentHeadlineAndSecondaryIssue() {
        val calendarRefreshing = AtomicBoolean(false)
        withDashboardAccount(loaderOverride = { loaderContext, exact, _ ->
            val store = SyncStatusStore(loaderContext)
            AccountActivity.AccountInfo().apply {
                caldav = service(CollectionInfo.Type.CALENDAR, store.status(exact, SyncStatusStore.Service.CALENDAR))
                    .also { it.refreshing = calendarRefreshing.get() }
                carddav = service(CollectionInfo.Type.ADDRESS_BOOK, store.status(exact, SyncStatusStore.Service.CONTACTS))
                taskdav = service(CollectionInfo.Type.TASKS, store.status(exact, SyncStatusStore.Service.TASKS))
            }
        }) { context, account, scenario ->
            val overallText = AtomicReference<String>("")
            val caldavText = AtomicReference<String>("")
            val carddavText = AtomicReference<String>("")
            val dashboardActivity = AtomicReference<AccountActivity>()
            scenario.onActivity { activity ->
                dashboardActivity.set(activity)
                fun observe(viewId: Int, observed: AtomicReference<String>) {
                    val view = activity.findViewById<TextView>(viewId)
                    observed.set(view.text.toString())
                    view.addTextChangedListener(object : TextWatcher {
                        override fun beforeTextChanged(text: CharSequence?, start: Int, count: Int, after: Int) = Unit
                        override fun onTextChanged(text: CharSequence?, start: Int, before: Int, count: Int) {
                            observed.set(text?.toString().orEmpty())
                        }
                        override fun afterTextChanged(text: Editable?) = Unit
                    })
                }
                observe(R.id.dashboard_overall_status, overallText)
                observe(R.id.caldav_status, caldavText)
                observe(R.id.carddav_status, carddavText)
            }
            calendarRefreshing.set(true)
            val store = SyncStatusStore(context)
            val mainIdentity = store.identity(account)
            val categories = listOf(
                SyncStatusStore.FailureCategory.PERMISSION to R.string.dashboard_status_permission_needed,
                SyncStatusStore.FailureCategory.INTERRUPTED to R.string.dashboard_status_interrupted,
                SyncStatusStore.FailureCategory.NETWORK to R.string.dashboard_status_network,
                SyncStatusStore.FailureCategory.PROVIDER to R.string.dashboard_status_provider,
                SyncStatusStore.FailureCategory.STORAGE to R.string.dashboard_status_storage,
            )
            categories.forEachIndexed { index, (category, label) ->
                val child = Account("runtime-contacts-child-$index", "child")
                val childIdentity = store.childIdentity(child, "runtime-contacts-child-generation-$index")
                val attemptId = "runtime-contacts-parent-$index"
                val startedAt = System.currentTimeMillis()
                assertTrue(store.beginAttempt(account, SyncStatusStore.Service.CONTACTS, attemptId, startedAt, null))
                val attempt = store.attachContactsChildren(mainIdentity, attemptId, setOf(childIdentity), startedAt)
                    as SyncStatusStore.ContactsStart.Started
                if (category == SyncStatusStore.FailureCategory.INTERRUPTED) {
                    assertTrue(store.failContactsParent(account, attempt.attemptId, category))
                } else {
                    assertEquals(SyncStatusStore.ChildWrite.RECORDED, store.recordContactsChild(mainIdentity, attempt.attemptId,
                        childIdentity, SyncStatusStore.ChildResult.FAILURE, category, System.currentTimeMillis()))
                }
                val activity = dashboardActivity.get()
                activity.runOnUiThread { activity.refresh() }
                val syncing = context.getString(R.string.dashboard_status_syncing)
                val issue = context.getString(label)
                assertEquals(syncing, waitForObservedText(overallText, syncing))
                assertEquals(syncing, waitForObservedText(caldavText, syncing))
                assertEquals(issue, waitForObservedText(carddavText, issue))
                assertEquals(syncing, overallText.get())
                assertEquals(syncing, caldavText.get())
                assertEquals(issue, carddavText.get())
            }
            calendarRefreshing.set(false)
            val activity = dashboardActivity.get()
            activity.runOnUiThread { activity.refresh() }
            val inactive = context.getString(R.string.dashboard_status_never_synced)
            assertEquals(inactive, waitForObservedText(caldavText, inactive))
        }
    }

    @Test fun futureLifecycleRebasesAndNearestDeadlineExpiresWithoutAnotherPlatformEvent() {
        AccountActivity.AccountInfoViewModel.lifecycleWindowsOverride =
            io.silentsuite.sync.ui.account.SyncLifecycleWindows(interruptionAfterMillis = 1_000)
        try {
            withDashboardAccount(beforeLaunch = { context, account ->
                val store = SyncStatusStore(context)
                val now = System.currentTimeMillis()
                assertTrue(store.recordRequested(account, setOf(SyncStatusStore.Service.CALENDAR), "future-request", now + 10_000))
            }) { context, account, scenario ->
                // Production maintenance rebases before its ordinary loader, owns the nearest
                // deadline, and expires durable evidence without refresh or a platform event.
                scenario.onActivity { assertTrue(it.hasDeliveredAccountInfo) }
                val rebased = SyncStatusStore(context).status(account, SyncStatusStore.Service.CALENDAR)
                assertTrue(rebased.requestedAt != null && rebased.requestedAt!! <= System.currentTimeMillis())
                assertFalse(rebased.lastFailureCategory == SyncStatusStore.FailureCategory.INTERRUPTED)
                waitUntil("ViewModel no-event interruption") {
                    SyncStatusStore(context).status(account, SyncStatusStore.Service.CALENDAR)
                        .lastFailureCategory == SyncStatusStore.FailureCategory.INTERRUPTED
                }
                waitForText(scenario, R.id.caldav_status) {
                    it == context.getString(R.string.dashboard_status_interrupted)
                }
                waitForText(scenario, R.id.dashboard_overall_status) {
                    it == context.getString(R.string.dashboard_status_task_app_needed)
                }
                scenario.onActivity { activity ->
                    val taskAppLink = activity.findViewById<TextView>(R.id.dashboard_task_app_action)
                    assertTrue(taskAppLink.isShown)
                    assertEquals(context.getString(R.string.dashboard_install_task_app), taskAppLink.text.toString())
                }
            }
        } finally {
            AccountActivity.AccountInfoViewModel.lifecycleWindowsOverride = null
        }
    }

    /** One dashboard delivery as rendered: its count, the calendar row status and the status-row live region. */
    private data class DashboardDelivery(val count: Int, val calendarStatus: String, val liveRegion: Int)

    private val generation = "dashboard-generation"
    private val launchedCollectionIntents = mutableListOf<Intent>()
    private val syncRequests = mutableListOf<Pair<Account, String?>>()

    @Test
    fun truthfulDashboardTransitionsUseDurableEvidenceAndDedupeAcrossRecreation() {
        withDashboardAccount { context, account, scenario ->
            var deliveryCount = 0
            // The ViewModel also loads unprompted (service bind, platform sync-status callbacks). Such a
            // delivery repeats the same state, so the deduper rightly sets the live region to NONE and
            // can replace the transition's POLITE before the test reads the row. Record every delivery
            // instead: renderDashboard sets the live region just before it writes the headline, so this
            // watcher reads the calendar status, live region and delivery count of one delivery together.
            val deliveries = CopyOnWriteArrayList<DashboardDelivery>()
            val recorder = AtomicReference<TextWatcher>()
            // The watcher captures this Activity: remove it and drop the reference before recreation,
            // also when a phase fails. A cleanup failure never replaces the phase's own failure.
            var failure: Throwable? = null
            try {
                scenario.onActivity { activity ->
                    assertEquals(account.name, activity.findViewById<TextView>(R.id.dashboard_account_identity).text.toString())
                    assertEquals("First sync pending", activity.findViewById<TextView>(R.id.caldav_status).text.toString())
                    assertFalse(activity.findViewById<View>(R.id.subscription_card).isShown)
                    val watcher = object : TextWatcher {
                        override fun beforeTextChanged(text: CharSequence?, start: Int, count: Int, after: Int) = Unit
                        override fun onTextChanged(text: CharSequence?, start: Int, before: Int, count: Int) {
                            deliveries += DashboardDelivery(
                                activity.accountInfoDeliveryCount,
                                activity.findViewById<TextView>(R.id.caldav_status).text.toString(),
                                ViewCompat.getAccessibilityLiveRegion(activity.findViewById(R.id.dashboard_status_row)),
                            )
                        }
                        override fun afterTextChanged(text: Editable?) = Unit
                    }
                    activity.findViewById<TextView>(R.id.dashboard_overall_status).addTextChangedListener(watcher)
                    recorder.set(watcher)
                    deliveryCount = activity.accountInfoDeliveryCount
                    activity.refresh()
                }
                waitForDeliveryAfter(scenario, deliveryCount)
                scenario.onActivity { activity ->
                    assertEquals(ViewCompat.ACCESSIBILITY_LIVE_REGION_NONE,
                        ViewCompat.getAccessibilityLiveRegion(activity.findViewById(R.id.dashboard_status_row)))
                }

                // The first delivery showing the new calendar state is the meaningful transition and must
                // announce; every later delivery of that same state must not. The current row must match the
                // latest recorded delivery, so no delivery escaped the record.
                fun assertTransitionAnnouncedOnceThenDeduped(calendarStatus: String) {
                    waitUntil("a dashboard delivery showing $calendarStatus") {
                        deliveries.any { it.calendarStatus == calendarStatus }
                    }
                    scenario.onActivity { activity ->
                        val recorded = deliveries.toList()
                        val transition = recorded.indexOfFirst { it.calendarStatus == calendarStatus }
                        assertTrue("$calendarStatus must follow a delivery with another calendar state",
                            transition > 0 && recorded[transition - 1].calendarStatus != calendarStatus)
                        assertEquals("$calendarStatus transition delivery #${recorded[transition].count} must announce",
                            ViewCompat.ACCESSIBILITY_LIVE_REGION_POLITE, recorded[transition].liveRegion)
                        recorded.drop(transition + 1).forEach {
                            assertEquals("repeat delivery #${it.count} keeps $calendarStatus", calendarStatus, it.calendarStatus)
                            assertEquals("repeat delivery #${it.count} of $calendarStatus must not announce again",
                                ViewCompat.ACCESSIBILITY_LIVE_REGION_NONE, it.liveRegion)
                        }
                        assertEquals(calendarStatus, activity.findViewById<TextView>(R.id.caldav_status).text.toString())
                        assertEquals("the latest delivery was recorded", activity.accountInfoDeliveryCount, recorded.last().count)
                        assertEquals(recorded.last().liveRegion,
                            ViewCompat.getAccessibilityLiveRegion(activity.findViewById(R.id.dashboard_status_row)))
                    }
                }

                val store = SyncStatusStore(context)
                assertTrue(store.recordSuccess(account, SyncStatusStore.Service.CALENDAR, 100))
                scenario.onActivity { it.refresh() }
                assertTransitionAnnouncedOnceThenDeduped("Up to date")

                assertTrue(store.recordFailure(account, SyncStatusStore.Service.CALENDAR,
                    SyncStatusStore.FailureCategory.NETWORK, 200))
                scenario.onActivity { it.refresh() }
                assertTransitionAnnouncedOnceThenDeduped(context.getString(R.string.dashboard_status_network))
            } catch (e: Throwable) {
                failure = e
                throw e
            } finally {
                try {
                    recorder.getAndSet(null)?.let { watcher ->
                        scenario.onActivity {
                            it.findViewById<TextView>(R.id.dashboard_overall_status).removeTextChangedListener(watcher)
                        }
                    }
                } catch (cleanup: Throwable) {
                    failure?.addSuppressed(cleanup) ?: throw cleanup
                }
            }
            scenario.recreate()
            waitForModel(scenario)
            scenario.onActivity { activity ->
                assertEquals(account.name, activity.title.toString())
                assertEquals(account.name, activity.findViewById<TextView>(R.id.dashboard_account_identity).text.toString())
                assertEquals(generation, activity.intent.getStringExtra(AccountActivity.EXTRA_CREATION_ID))
                assertEquals(activity.getString(R.string.dashboard_status_network), activity.findViewById<TextView>(R.id.caldav_status).text.toString())
                assertEquals(ViewCompat.ACCESSIBILITY_LIVE_REGION_NONE,
                    ViewCompat.getAccessibilityLiveRegion(activity.findViewById(R.id.dashboard_status_row)))
            }
        }
    }

    @Test
    fun serviceModulesAndCompleteActionsPreserveMetadataAndExactAccountRouting() {
        val launched = mutableListOf<Intent>()
        AccountActivity.taskAppLaunchIntentOverride = {
            Intent(Intent.ACTION_MAIN).setPackage("org.tasks")
        }
        AccountActivity.dashboardExternalAppLauncherOverride = { launched += Intent(it) }
        try {
            withDashboardAccount { context, account, scenario ->
                // Exercise all three Open actions within this test's existing ActivityScenario.
                // The previous nested fixtures created and removed two extra accounts and launched
                // two additional Activities, increasing API 29 instrumentation memory pressure.
                val beforeClick = System.currentTimeMillis()
                scenario.onActivity { activity ->
                    val calendarOpen = activity.findViewById<View>(R.id.caldav_open)
                    val contactsOpen = activity.findViewById<View>(R.id.carddav_open)
                    val tasksOpen = activity.findViewById<View>(R.id.taskdav_open)
                    assertEquals(View.VISIBLE, calendarOpen.visibility)
                    assertEquals(View.VISIBLE, contactsOpen.visibility)
                    assertEquals(View.VISIBLE, tasksOpen.visibility)
                    calendarOpen.performClick()
                    contactsOpen.performClick()
                    tasksOpen.performClick()
                }

                assertEquals(3, launched.size)
                val today = requireNotNull(launched[0].data)
                val millis = requireNotNull(today.lastPathSegment).toLong()
                assertEquals(Intent.ACTION_VIEW, launched[0].action)
                assertEquals("content://com.android.calendar/time/$millis", today.toString())
                assertTrue(millis in beforeClick..System.currentTimeMillis())
                assertNull(launched[0].component)
                assertNull(launched[0].getPackage())
                assertEquals(Intent.ACTION_MAIN, launched[1].action)
                assertTrue(launched[1].selector?.hasCategory(Intent.CATEGORY_APP_CONTACTS) == true)
                assertEquals("org.tasks", launched[2].getPackage())

                for (selectorMissing in listOf(false, true)) {
                    launched.clear()
                    AccountActivity.dashboardExternalAppLauncherOverride = { intent ->
                        launched += Intent(intent)
                        if (intent.action == Intent.ACTION_VIEW || selectorMissing) throw ActivityNotFoundException()
                    }
                    scenario.onActivity { it.findViewById<View>(R.id.caldav_open).performClick() }
                    assertEquals(listOf(Intent.ACTION_VIEW, Intent.ACTION_MAIN), launched.map { it.action })
                    assertEquals(Intent.ACTION_MAIN, launched[1].selector?.action)
                    assertTrue(launched[1].selector?.hasCategory(Intent.CATEGORY_APP_CALENDAR) == true)
                    if (!selectorMissing) {
                        scenario.onActivity { activity ->
                            val message = activity.findViewById<TextView>(com.google.android.material.R.id.snackbar_text)
                            assertFalse(message?.text?.toString() == activity.getString(R.string.dashboard_open_app_unavailable))
                        }
                    }
                }
                waitUntil("calendar app unavailable message") {
                    var rendered = false
                    scenario.onActivity { activity ->
                        rendered = activity.findViewById<TextView>(com.google.android.material.R.id.snackbar_text)
                            ?.text?.toString() == activity.getString(R.string.dashboard_open_app_unavailable)
                    }
                    rendered
                }

                // Recreate the same Activity with no launchable Tasks app instead of creating a
                // second account fixture. Calendar and Contacts remain available; Tasks is hidden.
                AccountActivity.taskAppLaunchIntentOverride = { null }
                scenario.recreate()
                waitForModel(scenario)
                scenario.onActivity { activity ->
                    assertEquals(View.VISIBLE, activity.findViewById<View>(R.id.caldav_open).visibility)
                    assertEquals(View.VISIBLE, activity.findViewById<View>(R.id.carddav_open).visibility)
                    assertEquals(View.GONE, activity.findViewById<View>(R.id.taskdav_open).visibility)
                }

                scenario.onActivity { activity ->
                    val calendarModule = activity.findViewById<View>(R.id.calendar_service_module)
                    val contactsModule = activity.findViewById<View>(R.id.contacts_service_module)
                    val tasksModule = activity.findViewById<View>(R.id.tasks_service_module)
                    val calendarCollections = activity.findViewById<View>(R.id.caldav)
                    assertTrue(calendarModule.top < contactsModule.top)
                    assertTrue(contactsModule.top < tasksModule.top)
                    assertTrue(tasksModule.top < calendarCollections.top)
                    listOf(calendarModule, contactsModule, tasksModule).forEach {
                        assertFalse(it.isClickable)
                        assertFalse(it.hasOnClickListeners())
                    }

                    val calendarList = activity.listCalDAV!!
                    val row = calendarList.adapter.getView(0, null, calendarList)
                    assertEquals("Private calendar", row.findViewById<TextView>(R.id.title).text.toString())
                    assertEquals("Personal events", row.findViewById<TextView>(R.id.description).text.toString())
                    assertEquals(View.VISIBLE, row.findViewById<View>(R.id.color).visibility)
                    assertEquals(View.VISIBLE, row.findViewById<View>(R.id.read_only).visibility)
                    assertTrue(row.contentDescription.toString().contains("Read-only collection"))
                    assertTrue(activity.findViewById<View>(R.id.account_swipe_refresh).isShown)
                    // Without a task provider the headline action is the task-app text link.
                    assertTrue(activity.findViewById<View>(R.id.dashboard_context_action).isShown ||
                        activity.findViewById<View>(R.id.dashboard_task_app_action).isShown)

                    // Invoke collection management and creation through the production listeners. The
                    // launch seam captures both intents before a destination Activity can load a session.
                    assertTrue(calendarList.performItemClick(row, 0, calendarList.adapter.getItemId(0)))
                    val createCalendar = requireNotNull(
                        activity.findViewById<Toolbar>(R.id.caldav_menu).menu.findItem(R.id.create_calendar)
                    )
                    activity.onMenuItemClick(createCalendar)

                    // Invoke the explicit toolbar sync control. The seam prevents provider scheduling
                    // while proving the exact account selected by the production action.
                    val syncNow = requireNotNull(
                        activity.findViewById<Toolbar>(R.id.toolbar).menu.findItem(R.id.sync_now)
                    )
                    assertTrue(syncNow.isVisible)
                    assertTrue(activity.onOptionsItemSelected(syncNow))
                }

                assertEquals(2, launchedCollectionIntents.size)
                val manage = launchedCollectionIntents[0]
                assertEquals(CollectionActivity::class.java.name, manage.component?.className)
                assertEquals(account,
                    manage.getParcelableExtra<Account>(CollectionActivity.EXTRA_ACCOUNT))
                assertEquals(generation,
                    manage.getStringExtra(CollectionActivity.EXTRA_CREATION_ID))
                assertEquals("uid-CALENDAR",
                    manage.getStringExtra(CollectionActivity.EXTRA_COLLECTION_UID))
                assertFalse(manage.hasExtra(CollectionActivity.EXTRA_COLLECTION_TYPE))

                val create = launchedCollectionIntents[1]
                assertEquals(CollectionActivity::class.java.name, create.component?.className)
                assertEquals(account,
                    create.getParcelableExtra<Account>(CollectionActivity.EXTRA_ACCOUNT))
                assertEquals(generation,
                    create.getStringExtra(CollectionActivity.EXTRA_CREATION_ID))
                assertEquals(Constants.ETEBASE_TYPE_CALENDAR,
                    create.getStringExtra(CollectionActivity.EXTRA_COLLECTION_TYPE))
                assertFalse(create.hasExtra(CollectionActivity.EXTRA_COLLECTION_UID))

                assertEquals(listOf(account to generation), syncRequests)

                val manager = AccountManager.get(context)
                scenario.onActivity { activity ->
                    assertFalse(activity.hasObservedRetainedGenerationInvalidation())
                }
                removeAccountAndWait(manager, account)
                waitForRetainedGenerationInvalidation(scenario)
                val replacementGeneration = "dashboard-replacement-generation"
                assertTrue(manager.addAccountExplicitly(account, null, null))
                assertTrue(AccountSettings.writeVerified(manager, account,
                    AccountSettings.KEY_CREATION_ID, replacementGeneration))
                val replacementRow = manager.getAccountsByType(account.type)
                    .single { it.name == account.name }
                assertEquals(replacementGeneration,
                    manager.getUserData(replacementRow, AccountSettings.KEY_CREATION_ID))
                launchedCollectionIntents.clear()
                syncRequests.clear()

                scenario.onActivity { activity ->
                    val calendarList = activity.listCalDAV!!
                    val row = calendarList.adapter.getView(0, null, calendarList)
                    assertTrue(calendarList.performItemClick(row, 0, calendarList.adapter.getItemId(0)))
                    activity.onMenuItemClick(requireNotNull(
                        activity.findViewById<Toolbar>(R.id.caldav_menu).menu.findItem(R.id.create_calendar)
                    ))
                    assertTrue(activity.onOptionsItemSelected(requireNotNull(
                        activity.findViewById<Toolbar>(R.id.toolbar).menu.findItem(R.id.sync_now)
                    )))
                }

                assertTrue(launchedCollectionIntents.isEmpty())
                assertTrue(syncRequests.isEmpty())
                assertTrue(account in manager.getAccountsByType(account.type))
            }
        } finally {
            AccountActivity.dashboardExternalAppLauncherOverride = null
            AccountActivity.taskAppLaunchIntentOverride = null
        }
    }

    @Test
    fun retainedLoadRejectsSameNameReplacementBeforePublication() {
        withDashboardAccount { context, account, scenario ->
            val loaderStarted = CountDownLatch(1)
            val releaseLoader = CountDownLatch(1)
            val blockLoader = AtomicBoolean(false)
            AccountActivity.AccountInfoViewModel.accountLoaderOverride = { loaderContext, exact, creationId ->
                check(exact == account)
                check(creationId == generation)
                if (blockLoader.get()) {
                    loaderStarted.countDown()
                    check(releaseLoader.await(10, TimeUnit.SECONDS))
                }
                val store = SyncStatusStore(loaderContext)
                AccountActivity.AccountInfo().apply {
                    caldav = service(CollectionInfo.Type.CALENDAR,
                        store.status(exact, SyncStatusStore.Service.CALENDAR))
                }
            }
            try {
                var deliveriesBefore = 0
                scenario.onActivity { activity ->
                    deliveriesBefore = activity.accountInfoDeliveryCount
                    blockLoader.set(true)
                    activity.refresh()
                }
                assertTrue("generation-bound load never began", loaderStarted.await(10, TimeUnit.SECONDS))

                val manager = AccountManager.get(context)
                removeAccountAndWait(manager, account)
                waitForRetainedGenerationInvalidation(scenario)
                assertTrue(manager.addAccountExplicitly(account, null, null))
                assertTrue(AccountSettings.writeVerified(manager, account,
                    AccountSettings.KEY_CREATION_ID, "load-replacement-generation"))
                releaseLoader.countDown()
                assertNoAdditionalDelivery(scenario, deliveriesBefore)
            } finally {
                // Never leave the deterministic IO seam blocked if an assertion fails.
                releaseLoader.countDown()
            }
        }
    }

    @Test
    fun initialLoadFailurePublishesTerminalErrorAndRefreshFailureRetainsValidDashboard() {
        val fail = AtomicBoolean(true)
        val loadAttempts = AtomicInteger(0)
        withDashboardAccount(loaderOverride = { loaderContext, exact, creationId ->
            loadAttempts.incrementAndGet()
            check(creationId == generation)
            if (fail.get()) throw IllegalStateException("deterministic initial failure")
            val store = SyncStatusStore(loaderContext)
            AccountActivity.AccountInfo().apply {
                caldav = service(CollectionInfo.Type.CALENDAR, store.status(exact, SyncStatusStore.Service.CALENDAR))
                carddav = service(CollectionInfo.Type.ADDRESS_BOOK, store.status(exact, SyncStatusStore.Service.CONTACTS))
                taskdav = service(CollectionInfo.Type.TASKS, store.status(exact, SyncStatusStore.Service.TASKS))
            }
        }) { _, _, scenario ->
            waitForModel(scenario)
            var deliveriesBefore = 0
            scenario.onActivity { activity ->
                assertEquals(activity.getString(R.string.dashboard_status_storage), activity.findViewById<TextView>(R.id.dashboard_overall_status).text.toString())
                fail.set(false)
                deliveriesBefore = activity.accountInfoDeliveryCount
                activity.refresh()
            }
            waitForDeliveryAfter(scenario, deliveriesBefore)
            waitForText(scenario, R.id.caldav_status) { it == "First sync pending" }
            val attemptsBeforeFailure = loadAttempts.get()
            scenario.onActivity { activity ->
                fail.set(true)
                activity.refresh()
            }
            waitUntil("failed dashboard refresh attempt") {
                loadAttempts.get() > attemptsBeforeFailure
            }
            scenario.onActivity { activity ->
                assertEquals("First sync pending", activity.findViewById<TextView>(R.id.caldav_status).text.toString())
            }
        }
    }

    @Test
    fun retainedSurfaceRejectsReplacementBeforePrivateActionsAndRoutes() {
        withDashboardAccount { context, account, scenario ->
            val fingerprints = mutableListOf<String>()
            val routes = mutableListOf<Intent>()
            val exportDocuments = mutableListOf<Intent>()
            var exports = 0
            var billingReads = 0
            var permissionRequests = 0
            var permissionRemediations = 0
            var masterSyncEnables = 0
            AccountActivity.fingerprintLoaderOverride = { _, _, creationId ->
                fingerprints += creationId
                "private-fingerprint"
            }
            AccountActivity.accountRouteLauncherOverride = { routes += Intent(it) }
            AccountActivity.exportDocumentLauncherOverride = { exportDocuments += Intent(it) }
            AccountActivity.exportWriterOverride = { _, _, _, _, _ -> exports += 1; true }
            AccountActivity.billingStatusOverride = { _, _, _ ->
                billingReads += 1
                io.silentsuite.sync.billing.BillingManager.SubscriptionStatus(
                    "past_due", null, null, null, null)
            }
            AccountActivity.permissionRequestOverride = { permissionRequests += 1 }
            AccountActivity.permissionRemediationLauncherOverride = { permissionRemediations += 1 }
            AccountActivity.masterSyncEnableOverride = { masterSyncEnables += 1 }
            val masterSyncWasEnabled = android.content.ContentResolver.getMasterSyncAutomatically()
            try {
                lateinit var renderedEnableSync: View
                lateinit var renderedPermissionFix: View
                scenario.onActivity { activity ->
                    // Keep a picker result pending, then replace the generation before it
                    // returns. The writer seam proves the result cannot read or write data.
                    activity.beginExportForTesting(AndroidExportKind.CALENDAR)
                    activity.renderDashboardActionForTesting(io.silentsuite.sync.ui.account.AccountDashboardAction.FIX_PERMISSIONS)
                    renderedPermissionFix = activity.findViewById(R.id.dashboard_context_action)
                    android.content.ContentResolver.setMasterSyncAutomatically(false)
                    activity.onStatusChanged(0)
                }
                waitUntil("global sync Snackbar action") {
                    var action: View? = null
                    scenario.onActivity { activity ->
                        action = activity.findViewById(com.google.android.material.R.id.snackbar_action)
                    }
                    action?.also { renderedEnableSync = it } != null
                }
                assertEquals(1, exportDocuments.size)
                exportDocuments.clear()
                val manager = AccountManager.get(context)
                removeAccountAndWait(manager, account)
                waitForRetainedGenerationInvalidation(scenario)
                assertTrue(manager.addAccountExplicitly(account, null, null))
                assertTrue(AccountSettings.writeVerified(manager, account,
                    AccountSettings.KEY_CREATION_ID, "retained-surface-replacement"))

                scenario.onActivity { activity ->
                    renderedEnableSync.performClick()
                    renderedPermissionFix.performClick()
                    activity.continueRuntimePermissionsForTesting()
                    val toolbar = activity.findViewById<Toolbar>(R.id.toolbar)
                    assertTrue(activity.onOptionsItemSelected(requireNotNull(
                        toolbar.menu.findItem(R.id.account_show_fingerprint))))
                    assertTrue(activity.onOptionsItemSelected(requireNotNull(
                        toolbar.menu.findItem(R.id.account_export_data))))
                    activity.deliverActivityResultForTesting(7501, android.app.Activity.RESULT_OK, Intent().apply {
                        data = android.net.Uri.parse("content://stale-export")
                    })
                    val navigation = activity.findViewById<NavigationView>(R.id.nav_view)
                    activity.onNavigationItemSelected(requireNotNull(
                        navigation.menu.findItem(R.id.nav_app_settings)))
                    activity.onNavigationItemSelected(requireNotNull(
                        navigation.menu.findItem(R.id.nav_invitations)))
                    activity.reloadSubscriptionStatusForTesting()
                }
                repeat(20) {
                    android.os.SystemClock.sleep(25)
                    scenario.onActivity {
                        assertTrue("stale Activity read a replacement fingerprint", fingerprints.isEmpty())
                        assertTrue("stale Activity launched a replacement route", routes.isEmpty())
                        assertTrue("stale Activity opened an export document", exportDocuments.isEmpty())
                        assertEquals("stale Activity wrote replacement export data", 0, exports)
                        assertEquals("stale Activity read replacement billing state", 0, billingReads)
                        assertEquals("stale Activity requested runtime permissions", 0, permissionRequests)
                        assertEquals("stale Activity launched permission remediation", 0, permissionRemediations)
                        assertEquals("stale Activity enabled global sync", 0, masterSyncEnables)
                    }
                }
            } finally {
                AccountActivity.fingerprintLoaderOverride = null
                AccountActivity.accountRouteLauncherOverride = null
                AccountActivity.exportDocumentLauncherOverride = null
                AccountActivity.exportWriterOverride = null
                AccountActivity.billingStatusOverride = null
                AccountActivity.permissionRequestOverride = null
                AccountActivity.permissionRemediationLauncherOverride = null
                AccountActivity.masterSyncEnableOverride = null
                android.content.ContentResolver.setMasterSyncAutomatically(masterSyncWasEnabled)
            }
        }
    }

    @Test
    fun dashboardExportCompletionPreservesExactDashboardAfterRecreation() {
        withDashboardAccount { context, account, scenario ->
            val launched = mutableListOf<Intent>()
            val writes = mutableListOf<Pair<Account, String>>()
            AccountActivity.exportDocumentLauncherOverride = { launched += Intent(it) }
            AccountActivity.exportWriterOverride = { _, exact, creationId, _, _ ->
                writes += exact to creationId
                true
            }
            try {
                scenario.onActivity { it.beginExportForTesting(AndroidExportKind.CALENDAR) }
                assertEquals(1, launched.size)
                assertEquals(Intent.ACTION_CREATE_DOCUMENT, launched.single().action)
                scenario.recreate()
                waitForModel(scenario)
                scenario.onActivity { activity ->
                    assertEquals(account.name, activity.findViewById<TextView>(R.id.dashboard_account_identity).text.toString())
                    activity.deliverActivityResultForTesting(7501, android.app.Activity.RESULT_OK, Intent().apply {
                        data = android.net.Uri.fromFile(java.io.File(context.cacheDir, "dashboard-export.json"))
                    })
                }
                waitUntil("exact dashboard export completion") { writes.size == 1 }
                waitUntil("rendered dashboard export success") {
                    var rendered = false
                    scenario.onActivity { activity ->
                        rendered = activity.findViewById<TextView>(com.google.android.material.R.id.snackbar_text)
                            ?.text?.toString() == activity.getString(R.string.export_data_success)
                    }
                    rendered
                }
                assertEquals(listOf(account to generation), writes)
                scenario.onActivity { activity ->
                    assertEquals(account.name, activity.findViewById<TextView>(R.id.dashboard_account_identity).text.toString())
                    assertTrue(activity.hasDeliveredAccountInfo)
                }
            } finally {
                AccountActivity.exportDocumentLauncherOverride = null
                AccountActivity.exportWriterOverride = null
            }
        }
    }

    private fun assertMaintenanceDoesNotBackdateNewerRequests() {
        val clock = AtomicLong(System.currentTimeMillis())
        val injectRequest = AtomicBoolean(false)
        val injectedOnThisThread = ThreadLocal<Boolean>()
        val maintenanceFinished = CountDownLatch(1)
        val expected = AtomicReference<Map<SyncStatusStore.Service, SyncStatusStore.Status>>()
        val writeSucceeded = AtomicBoolean(false)
        val heldPass = HeldPass()
        AccountActivity.AccountInfoViewModel.lifecycleWindowsOverride =
            SyncLifecycleWindows(interruptionAfterMillis = Long.MAX_VALUE)
        withDashboardAccount(loaderOverride = { loaderContext, exact, _ ->
            // doLoad invokes this seam only after its production maintenance pass.
            heldPass.onLoader()
            if (injectedOnThisThread.get() == true) {
                injectedOnThisThread.remove()
                maintenanceFinished.countDown()
            }
            val store = SyncStatusStore(loaderContext)
            AccountActivity.AccountInfo().apply {
                caldav = service(CollectionInfo.Type.CALENDAR, store.status(exact, SyncStatusStore.Service.CALENDAR))
                carddav = service(CollectionInfo.Type.ADDRESS_BOOK, store.status(exact, SyncStatusStore.Service.CONTACTS))
                taskdav = service(CollectionInfo.Type.TASKS, store.status(exact, SyncStatusStore.Service.TASKS))
            }
        }) { context, account, scenario ->
            val store = SyncStatusStore(context)
            val services = SyncStatusStore.Service.values().toSet()
            AccountActivity.AccountInfoViewModel.lifecycleNowOverride = {
                val observed = clock.get()
                if (holdsStoreLock()) {
                    heldPass.onCallUnderLock()
                } else if (isCoarseObservation() && !heldPass.holdIfFirst() &&
                    injectRequest.compareAndSet(true, false)) {
                    // Model a request admitted after an older clock observation, before the
                    // maintenance pass acquires its per-service store locks. Time only advances.
                    injectedOnThisThread.set(true)
                    val requestedAt = clock.addAndGet(100)
                    writeSucceeded.set(store.recordRequested(account, services, "after-clock-sample", requestedAt))
                    expected.set(services.associateWith { store.status(account, it) })
                }
                observed
            }
            // A pass that sampled before arming must not take the injection under the store lock.
            heldPass.runArmedAfterObservation(scenario) { injectRequest.set(true) }
            scenario.onActivity { it.refresh() }
            assertTrue("the injected production maintenance pass did not finish",
                maintenanceFinished.await(10, TimeUnit.SECONDS))
            assertTrue("the newer request must commit before testing preservation", writeSucceeded.get())
            val admitted = requireNotNull(expected.get())
            services.forEach { service ->
                assertEquals("maintenance must not backdate the newer $service request",
                    admitted.getValue(service), store.status(account, service))
            }
        }
    }

    private fun assertMaintenancePreservesRollbackInterruptionWindow() {
        val clock = AtomicLong(System.currentTimeMillis())
        val rollBack = AtomicBoolean(false)
        val rolledBackOnThisThread = ThreadLocal<Boolean>()
        val maintenanceFinished = CountDownLatch(1)
        val heldPass = HeldPass()
        withDashboardAccount(loaderOverride = { loaderContext, exact, _ ->
            heldPass.onLoader()
            if (rolledBackOnThisThread.get() == true) {
                rolledBackOnThisThread.remove()
                maintenanceFinished.countDown()
            }
            val store = SyncStatusStore(loaderContext)
            AccountActivity.AccountInfo().apply {
                caldav = service(CollectionInfo.Type.CALENDAR, store.status(exact, SyncStatusStore.Service.CALENDAR))
                carddav = service(CollectionInfo.Type.ADDRESS_BOOK, store.status(exact, SyncStatusStore.Service.CONTACTS))
                taskdav = service(CollectionInfo.Type.TASKS, store.status(exact, SyncStatusStore.Service.TASKS))
            }
        }) { context, account, scenario ->
            val store = SyncStatusStore(context)
            assertTrue(store.recordRequested(account, setOf(SyncStatusStore.Service.NOTES),
                "after-clock-rollback", clock.get() - 1))
            AccountActivity.AccountInfoViewModel.lifecycleNowOverride = {
                val observed = clock.get()
                if (holdsStoreLock()) {
                    heldPass.onCallUnderLock()
                } else if (isCoarseObservation() && !heldPass.holdIfFirst() &&
                    rollBack.compareAndSet(true, false)) {
                    // The wall clock moves back after the pass's first observation. Rebase
                    // must still grant its full interruption window, not expire against that old time.
                    rolledBackOnThisThread.set(true)
                    clock.addAndGet(-TimeUnit.HOURS.toMillis(1))
                }
                observed
            }
            heldPass.runArmedAfterObservation(scenario) { rollBack.set(true) }
            scenario.onActivity { it.refresh() }
            assertTrue("the rollback maintenance pass did not finish",
                maintenanceFinished.await(10, TimeUnit.SECONDS))
            val status = store.status(account, SyncStatusStore.Service.NOTES)
            assertEquals("clock rollback must keep the newly rebased request active",
                "after-clock-rollback", status.activeRequestId)
            assertEquals(clock.get(), requireNotNull(status.requestedAt))
            assertFalse("rebasing must not consume the interruption window",
                status.lastFailureCategory == SyncStatusStore.FailureCategory.INTERRUPTED)
        }
    }

    /**
     * Store mutations sample the clock under this lock. A maintenance pass calls the clock outside
     * it only for its coarse observation, before any per-service rebase or expiry. Debug builds keep
     * SilentSuite names, so a renamed field fails these phases instead of weakening them.
     */
    private val storeLock: Any by lazy {
        requireNotNull(SyncStatusStore::class.java.getDeclaredField("STORE_LOCK").apply { isAccessible = true }.get(null))
    }

    private fun holdsStoreLock() = Thread.holdsLock(storeLock)

    private fun isCoarseObservation() =
        android.os.Looper.myLooper() != android.os.Looper.getMainLooper() && !holdsStoreLock()

    /**
     * Holds the first maintenance pass that reaches its coarse clock observation, so that pass is
     * still running when a clock hook is armed. Its remaining clock calls are all under the store lock.
     */
    private class HeldPass {
        private val holding = AtomicBoolean(true)
        private val onThisThread = ThreadLocal<Boolean>()
        private val reached = CountDownLatch(1)
        private val release = CountDownLatch(1)
        private val finished = CountDownLatch(1)
        private val armed = AtomicBoolean(false)
        private val armedCallsUnderLock = AtomicInteger(0)

        /** Called by the clock hook at a coarse observation; true when this call was held. */
        fun holdIfFirst(): Boolean {
            if (!holding.compareAndSet(true, false)) return false
            onThisThread.set(true)
            reached.countDown()
            check(release.await(10, TimeUnit.SECONDS)) { "the held maintenance pass was not released" }
            return true
        }

        fun onCallUnderLock() {
            if (armed.get() && onThisThread.get() == true) armedCallsUnderLock.incrementAndGet()
        }

        /** Called by the loader, which doLoad runs after the pass's maintenance. */
        fun onLoader() {
            if (onThisThread.get() == true) {
                onThisThread.remove()
                finished.countDown()
            }
        }

        fun runArmedAfterObservation(scenario: ActivityScenario<AccountActivity>, arm: () -> Unit) {
            scenario.onActivity { it.refresh() }
            assertTrue("no maintenance pass reached its clock observation", reached.await(10, TimeUnit.SECONDS))
            armed.set(true)
            arm()
            release.countDown()
            assertTrue("the held maintenance pass did not finish", finished.await(10, TimeUnit.SECONDS))
            assertTrue("the held pass must read the armed clock under the store lock", armedCallsUnderLock.get() > 0)
        }
    }

    private fun withDashboardAccount(
        loaderOverride: ((Context, Account, String) -> AccountActivity.AccountInfo)? = null,
        beforeLaunch: ((Context, Account) -> Unit)? = null,
        block: (android.content.Context, Account, ActivityScenario<AccountActivity>) -> Unit,
    ) {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val account = Account("dashboard-${System.nanoTime()}@example.invalid", App.accountType)
        check(manager.addAccountExplicitly(account, null, null))
        AccountSettings.setUserData(manager, account, URI("https://example.invalid/"), account.name)
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, generation))
        check(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.COMPLETE))
        grantCorePermissions(context)
        val previousMasterSync = android.content.ContentResolver.getMasterSyncAutomatically()
        android.content.ContentResolver.setMasterSyncAutomatically(true)
        context.getSharedPreferences("sync_status_v1", 0).edit().clear().commit()
        val previousHideTaskAppReminder = AppPreferences(context).hideTaskAppReminder
        AppPreferences(context).hideTaskAppReminder = false
        val previousBootstrap = App.postLoginBootstrapSucceeded
        App.postLoginBootstrapSucceeded = true
        launchedCollectionIntents.clear()
        syncRequests.clear()
        AccountActivity.collectionIntentLauncherOverride = { launchedCollectionIntents += Intent(it) }
        AccountActivity.syncActiveOverride = { false }
        AccountActivity.syncRequestOverride = { _, exact ->
            syncRequests += exact to manager.getUserData(exact, AccountSettings.KEY_CREATION_ID)
        }
        val defaultLoader: (Context, Account, String) -> AccountActivity.AccountInfo = { loaderContext, exact, creationId ->
            check(exact == account)
            check(creationId == generation)
            val store = SyncStatusStore(loaderContext)
            AccountActivity.AccountInfo().apply {
                caldav = service(CollectionInfo.Type.CALENDAR, store.status(exact, SyncStatusStore.Service.CALENDAR))
                carddav = service(CollectionInfo.Type.ADDRESS_BOOK, store.status(exact, SyncStatusStore.Service.CONTACTS))
                taskdav = service(CollectionInfo.Type.TASKS, store.status(exact, SyncStatusStore.Service.TASKS))
            }
        }
        AccountActivity.AccountInfoViewModel.accountLoaderOverride = loaderOverride ?: defaultLoader
        beforeLaunch?.invoke(context, account)
        try {
            ActivityScenario.launch<AccountActivity>(AccountActivity.newIntent(context, account)).use { scenario ->
                waitForModel(scenario)
                block(context, account, scenario)
            }
        } finally {
            AccountActivity.AccountInfoViewModel.accountLoaderOverride = null
            AccountActivity.AccountInfoViewModel.lifecycleWindowsOverride = null
            AccountActivity.AccountInfoViewModel.lifecycleNowOverride = null
            AccountActivity.collectionIntentLauncherOverride = null
            AccountActivity.syncRequestOverride = null
            AccountActivity.syncActiveOverride = null
            AccountActivity.fingerprintLoaderOverride = null
            AccountActivity.exportDocumentLauncherOverride = null
            AccountActivity.exportWriterOverride = null
            AccountActivity.billingStatusOverride = null
            AccountActivity.accountRouteLauncherOverride = null
            App.postLoginBootstrapSucceeded = previousBootstrap
            android.content.ContentResolver.setMasterSyncAutomatically(false)
            try {
                removeAccountAndWait(manager, account)
            } finally {
                android.content.ContentResolver.setMasterSyncAutomatically(previousMasterSync)
            }
            ActiveAccountManager.clearActiveAccount(context)
            context.getSharedPreferences("sync_status_v1", 0).edit().clear().commit()
            AppPreferences(context).hideTaskAppReminder = previousHideTaskAppReminder
        }
    }

    private fun removeAccountAndWait(manager: AccountManager, account: Account) {
        val previousMasterSync = android.content.ContentResolver.getMasterSyncAutomatically()
        android.content.ContentResolver.setMasterSyncAutomatically(false)
        try {
            if (account !in manager.getAccountsByType(account.type)) {
                assertFalse("account row remained during teardown", account in manager.getAccountsByType(account.type))
                return
            }
            val removed = CountDownLatch(1)
            var confirmed = false
            AndroidCompat.removeAccount(manager, account) {
                confirmed = it
                removed.countDown()
            }
            assertTrue("account removal callback timed out", removed.await(10, TimeUnit.SECONDS))
            assertTrue("account removal was not confirmed", confirmed)
            assertFalse("account row remained after confirmed removal", account in manager.getAccountsByType(account.type))
        } finally {
            android.content.ContentResolver.setMasterSyncAutomatically(previousMasterSync)
        }
    }

    private fun waitForRetainedGenerationInvalidation(scenario: ActivityScenario<AccountActivity>) {
        repeat(100) {
            var observed = false
            scenario.onActivity { observed = it.hasObservedRetainedGenerationInvalidation() }
            if (observed) return
            android.os.SystemClock.sleep(50)
        }
        throw AssertionError("retained OnAccountsUpdateListener did not observe generation absence")
    }

    private fun assertNoAdditionalDelivery(scenario: ActivityScenario<AccountActivity>, deliveriesBefore: Int) {
        repeat(20) {
            var deliveries = deliveriesBefore
            scenario.onActivity { deliveries = it.accountInfoDeliveryCount }
            assertEquals("replacement generation published dashboard data", deliveriesBefore, deliveries)
            android.os.SystemClock.sleep(25)
        }
    }

    private fun service(type: CollectionInfo.Type, status: SyncStatusStore.Status) =
        AccountActivity.AccountInfo.ServiceInfo().apply {
            this.status = status
            infos = listOf(AccountActivity.CollectionListItemInfo(
                "uid-${type.name}", type,
                if (type == CollectionInfo.Type.CALENDAR) "Private calendar" else type.name,
                if (type == CollectionInfo.Type.CALENDAR) "Personal events" else "",
                if (type == CollectionInfo.Type.ADDRESS_BOOK) null else 0xff10b981.toInt(),
                isReadOnly = type == CollectionInfo.Type.CALENDAR,
                isAdmin = true,
            ))
        }

    private fun waitForModel(scenario: ActivityScenario<AccountActivity>) {
        repeat(50) {
            var delivered = false
            scenario.onActivity { delivered = it.hasDeliveredAccountInfo }
            if (delivered) return
            android.os.SystemClock.sleep(50)
        }
        throw AssertionError("Dashboard model was not delivered")
    }

    private fun waitForDeliveryAfter(scenario: ActivityScenario<AccountActivity>, previous: Int) {
        repeat(200) {
            var count = previous
            scenario.onActivity { count = it.accountInfoDeliveryCount }
            if (count > previous) return
            android.os.SystemClock.sleep(50)
        }
        throw AssertionError("Dashboard model was not delivered again")
    }

    private fun waitUntil(description: String, timeoutMillis: Long = 10_000, predicate: () -> Boolean) {
        val deadline = android.os.SystemClock.uptimeMillis() + timeoutMillis
        while (android.os.SystemClock.uptimeMillis() < deadline) {
            if (predicate()) return
            android.os.SystemClock.sleep(50)
        }
        throw AssertionError("Timed out waiting for $description")
    }

    private fun waitForObservedText(
        observed: AtomicReference<String>,
        expected: String,
        timeoutMillis: Long = 10_000,
    ): String {
        val deadlineNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMillis)
        while (System.nanoTime() < deadlineNanos) {
            val text = observed.get()
            if (text == expected) return text
            android.os.SystemClock.sleep(50)
        }
        throw AssertionError("Dashboard text did not reach expected state; last observed text=${observed.get()}")
    }

    private fun waitForText(scenario: ActivityScenario<AccountActivity>, viewId: Int, predicate: (String) -> Boolean) {
        val observed = AtomicReference<String>("")
        scenario.onActivity {
            val view = it.findViewById<TextView>(viewId)
            observed.set(view.text.toString())
            view.addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(text: CharSequence?, start: Int, count: Int, after: Int) = Unit
                override fun onTextChanged(text: CharSequence?, start: Int, before: Int, count: Int) {
                    observed.set(text?.toString().orEmpty())
                }
                override fun afterTextChanged(text: Editable?) = Unit
            })
        }
        val deadlineNanos = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        while (System.nanoTime() < deadlineNanos) {
            if (predicate(observed.get())) return
            android.os.SystemClock.sleep(50)
        }
        throw AssertionError("Dashboard text did not reach expected state")
    }

    private fun assertNoGenericAttention(scenario: ActivityScenario<AccountActivity>) {
        scenario.onActivity {
            assertFalse(it.findViewById<TextView>(R.id.dashboard_overall_status).text.toString()
                .contains("Needs attention", ignoreCase = true))
        }
    }

    private fun grantCorePermissions(context: android.content.Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return
        listOf(
            Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR,
            Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS,
        ).forEach {
            InstrumentationRegistry.getInstrumentation().uiAutomation
                .executeShellCommand("pm grant ${context.packageName} $it").close()
        }
    }
}
