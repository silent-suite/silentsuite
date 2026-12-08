/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.syncadapter

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.content.ComponentName
import android.content.ContentResolver
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.provider.CalendarContract
import android.provider.CalendarContract.Calendars
import android.provider.ContactsContract
import android.util.Log
import androidx.test.rule.GrantPermissionRule
import androidx.test.platform.app.InstrumentationRegistry
import at.bitfire.ical4android.TaskProvider
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.PackageChangedReceiver
import io.silentsuite.sync.resource.LocalAddressBook
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.ContactsWrite
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.ContactsWriterBlock
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Mode
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Result
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Type
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import io.silentsuite.sync.ui.setup.PostLoginSyncConfigurator
import io.silentsuite.sync.utils.TaskProviderHandling
import io.silentsuite.sync.widgets.WidgetSettings
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import java.net.URI
import java.util.concurrent.CountDownLatch
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit

class SystemSyncPolicyRuntimeTest {
    @get:Rule val permissions: GrantPermissionRule = GrantPermissionRule.grant(
        Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR,
        Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS,
    )

    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val manager = AccountManager.get(context)
    private val policy = SystemSyncPolicy(context)
    private val generation = "system-sync-generation"

    @Test fun setupPersistsThreeIndependentModesBeforeConfiguringAuthorities() = withAccount { account ->
        assertTrue(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.ACCOUNT_CREATED))
        assertFalse("a fresh row cannot sync before its setup choice",
            policy.begin(account, CalendarContract.AUTHORITY, Bundle()))
        val choices = mapOf(Type.CALENDAR to Mode.WEB_ONLY, Type.CONTACTS to Mode.ANDROID_ONLY, Type.TASKS to Mode.BOTH)
        assertEquals(Result.APPLIED, policy.saveSetupModes(account, generation, choices))
        assertEquals(Result.APPLIED, policy.saveSetupModes(account, generation, choices))
        awaitSystemSync("the three setup choices to finish configuring Android") {
            PostLoginSyncConfigurator.configure(context, account)
        }
        val snapshot = requireNotNull(SystemSyncPolicy(context).read(account, generation))
        assertEquals(choices, snapshot.types.mapValues { it.value.mode })
        assertFalse(snapshot.types.getValue(Type.CALENDAR).manual)
        assertFalse(snapshot.types.getValue(Type.CONTACTS).mode.visible)
        assertTrue(snapshot.types.getValue(Type.CONTACTS).manual)
        assertEquals(0, ContentResolver.getIsSyncable(account, CalendarContract.AUTHORITY))
        assertFalse(ContentResolver.getSyncAutomatically(account, CalendarContract.AUTHORITY))
        assertTrue(ContentResolver.getPeriodicSyncs(account, CalendarContract.AUTHORITY).isEmpty())
    }

    @Test fun pausingWaitsForAnAdmittedRunAndKeepsCalendarRowsAndSiblingWidgets() {
        withCalendarLeaseAccounts { account, sibling ->
            assertTrue(AccountSettings.writeWidgetsEnabled(manager, account, true))
            assertTrue(AccountSettings.writeWidgetsEnabled(manager, sibling, true))
            val calendar = requireNotNull(context.contentResolver.insert(calendarSyncUri(account), ContentValues().apply {
                put(Calendars.ACCOUNT_NAME, account.name)
                put(Calendars.ACCOUNT_TYPE, account.type)
                put(Calendars.NAME, "retained")
                put(Calendars.CALENDAR_DISPLAY_NAME, "Retained calendar")
                put(Calendars.OWNER_ACCOUNT, account.name)
                put(Calendars.CALENDAR_COLOR, 0xff336699.toInt())
                put(Calendars.CALENDAR_ACCESS_LEVEL, Calendars.CAL_ACCESS_OWNER)
                put(Calendars.SYNC_EVENTS, 1)
            }))
            val active = CountDownLatch(1)
            val finish = CountDownLatch(1)
            val heldRun = FutureTask {
                check(policy.begin(account, CalendarContract.AUTHORITY, Bundle()))
                try {
                    active.countDown()
                    check(finish.await(10, TimeUnit.SECONDS))
                    assertFalse("the cancelled run no longer has write admission", SystemSyncPolicy.runWanted())
                } finally {
                    SystemSyncPolicy.end()
                }
            }
            val thread = Thread(heldRun, "system-sync-runtime-held-adapter")
            try {
                assertTrue(account in WidgetSettings.access(context).accounts)
                thread.start()
                assertTrue(active.await(10, TimeUnit.SECONDS))
                assertEquals(Result.WAITING, policy.setMode(account, generation, Type.CALENDAR, Mode.WEB_ONLY))
                assertFalse(policy.begin(account, CalendarContract.AUTHORITY, explicitExtras()))
                val previousDispatch = requestSyncDispatchOverride
                try {
                    val dispatched = mutableSetOf<String>()
                    requestSyncDispatchOverride = { _, authority, _ -> dispatched.add(authority) }
                    requestSync(context, account)
                    assertTrue(App.addressBooksAuthority in dispatched)
                    assertFalse(CalendarContract.AUTHORITY in dispatched)
                } finally {
                    requestSyncDispatchOverride = previousDispatch
                }
                assertTrue(requireNotNull(policy.read(account, generation)).types.getValue(Type.CALENDAR).waiting)
                assertFalse(account in WidgetSettings.access(context).accounts)
                assertTrue(sibling in WidgetSettings.access(context).accounts)
                // The held Calendar lease blocks its own reconciliation and the account-wide
                // result. Contacts can still settle independently for the same exact row.
                assertEquals(Result.WAITING, policy.reconcile(account, generation, Type.CALENDAR))
                assertEquals(Result.WAITING, policy.reconcile(account, generation))
                assertEquals(Result.APPLIED, policy.reconcile(account, generation, Type.CONTACTS))
                finish.countDown()
                heldRun.get(10, TimeUnit.SECONDS)
                try {
                    awaitSystemSync("the paused calendar's native work to finish") {
                        val result = policy.reconcile(account, generation)
                        assertTrue(result.toString(), result in setOf(Result.APPLIED, Result.WAITING))
                        result == Result.APPLIED
                    }
                } catch (failure: AssertionError) {
                    val evidence = runCatching {
                        val targets = mapOf(
                            "calendar" to (account to CalendarContract.AUTHORITY),
                            "contacts" to (account to App.addressBooksAuthority),
                        ) + TaskProvider.TASK_PROVIDERS.associate { it.name to (account to it.authority) }
                        val snapshot = policy.read(account, generation)
                        val switches = fixtureSwitches(targets)
                        val matchedPendingRows = runCatching { pendingFixtureJobs(targets) }.getOrNull()
                        val pendingAfterDump = targets.mapValues { (_, target) ->
                            ContentResolver.isSyncPending(target.first, target.second)
                        }
                        "master=${ContentResolver.getMasterSyncAutomatically()}, " +
                            "readable=${snapshot?.readable}, policy=${snapshot?.types}, switches=$switches, " +
                            "matchedPendingRows=${matchedPendingRows ?: "unavailable"}, pendingAfterDump=$pendingAfterDump"
                    }.getOrElse { "state unavailable (${it.javaClass.simpleName})" }
                    throw AssertionError("Aggregate reconcile after the Calendar lease joined: $evidence", failure)
                }
                assertTrue(ContentResolver.getPeriodicSyncs(account, CalendarContract.AUTHORITY).isEmpty())
                assertTrue(context.contentResolver.query(calendar, arrayOf(Calendars._ID), null, null, null)
                    ?.use { it.moveToFirst() } == true)
                assertEquals(Result.APPLIED, policy.setMode(account, generation, Type.CALENDAR, Mode.BOTH))
                assertTrue(account in WidgetSettings.access(context).accounts)
                assertTrue(policy.allowsRequest(account, CalendarContract.AUTHORITY, true))
            } finally {
                finish.countDown()
                if (thread.isAlive) thread.join(10_000)
                val writableCalendar = calendar.buildUpon()
                    .appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
                    .appendQueryParameter(Calendars.ACCOUNT_NAME, account.name)
                    .appendQueryParameter(Calendars.ACCOUNT_TYPE, account.type).build()
                context.contentResolver.delete(writableCalendar, null, null)
            }
        }
    }

    @Test fun calendarPauseRechecksPendingAfterCancellingOnlyRegisteredSchedules() =
        withCalendarLeaseAccounts { account, sibling ->
            val authority = CalendarContract.AUTHORITY
            val scheduleExtras = Bundle().apply { putString("fixture-periodic", "calendar-pause") }
            ContentResolver.setSyncAutomatically(account, authority, true)
            ContentResolver.setSyncAutomatically(sibling, authority, true)
            ContentResolver.setMasterSyncAutomatically(true)
            try {
                awaitSystemSync("the two Calendar schedules to register") {
                    for (row in listOf(account, sibling)) {
                        ContentResolver.addPeriodicSync(row, authority, scheduleExtras, 3600)
                    }
                    listOf(account, sibling).all { row ->
                        ContentResolver.getPeriodicSyncs(row, authority).any {
                            it.period == 3600L && it.extras.getString("fixture-periodic") == "calendar-pause"
                        }
                    }
                }
            } finally {
                ContentResolver.setMasterSyncAutomatically(false)
            }
            val registeredCount = ContentResolver.getPeriodicSyncs(account, authority).size
            val siblingSchedules = ContentResolver.getPeriodicSyncs(sibling, authority)
            assertTrue("the target must still have a real schedule", registeredCount > 0)
            assertTrue("the sibling must still have a real schedule", siblingSchedules.isNotEmpty())
            var cancellations = 0
            val policy = SystemSyncPolicy(context,
                isSyncPending = { row, target ->
                    // Model a separate one-off that is still pending at the post-cancel readback.
                    (row == account && target == authority && cancellations > 0) ||
                        ContentResolver.isSyncPending(row, target)
                },
                cancelCalendarSchedule = { request ->
                    ContentResolver.cancelSync(request)
                    cancellations++
                },
            )

            assertEquals(Result.WAITING, policy.setMode(account, generation, Type.CALENDAR, Mode.WEB_ONLY))
            assertEquals(registeredCount, cancellations)
            awaitSystemSync("the cancelled Calendar schedules and active work to clear") {
                ContentResolver.getPeriodicSyncs(account, authority).isEmpty() &&
                    !ContentResolver.isSyncActive(account, authority)
            }
            assertEquals(0, ContentResolver.getIsSyncable(account, authority))
            assertFalse(ContentResolver.getSyncAutomatically(account, authority))
            assertEquals(Result.WAITING, policy.reconcile(account, generation, Type.CALENDAR))
            assertEquals("no request is constructed for a missing schedule", registeredCount, cancellations)
            assertEquals(siblingSchedules, ContentResolver.getPeriodicSyncs(sibling, authority))
            assertTrue(ContentResolver.getSyncAutomatically(sibling, authority))
            assertEquals(1, ContentResolver.getIsSyncable(sibling, authority))
        }

    @Test fun contactsChildrenInheritTheParentsOsSwitchAndRejectPrePauseRequests() = withAccount { account ->
        val store = SyncStatusStore(context)
        val child = Account("policy-child-${System.nanoTime()}", App.addressBookAccountType)
        check(manager.addAccountExplicitly(child, null, LocalAddressBook.initialUserData(account, store.identity(account),
            "system-sync-test-book")))
        try {
            val parentAuthority = App.addressBooksAuthority
            val childIdentity = checkNotNull(store.childIdentity(child))
            assertEquals(Result.APPLIED, policy.setMode(account, generation, Type.CONTACTS, Mode.ANDROID_ONLY))
            ContentResolver.setSyncAutomatically(account, parentAuthority, false)
            assertFalse(policy.allowsRequest(account, parentAuthority, false))
            assertTrue(policy.allowsRequest(account, parentAuthority, true))
            val background = Bundle().apply {
                putBoolean(ContentResolver.SYNC_EXTRAS_IGNORE_SETTINGS, true)
                putBoolean(ContentResolver.SYNC_EXTRAS_MANUAL, true)
            }
            assertFalse(policy.begin(child, ContactsContract.AUTHORITY, background))
            val manual = Bundle()
            var dispatched = false
            policy.dispatch(account, ContactsContract.AUTHORITY, manual, true) { dispatched = true }
            assertTrue(dispatched)
            assertTrue(policy.begin(child, ContactsContract.AUTHORITY, manual))
            SystemSyncPolicy.end()

            val retainedInterval = requireNotNull(policy.read(account, generation)).interval
            withContactsReconcileEvidence(account, child, childIdentity, "with Contacts enabled and the OS switch off") {
                assertEquals(Result.APPLIED, policy.reconcile(account, generation, Type.CONTACTS))
            }
            assertFalse("reconciliation preserves the outer OS switch",
                ContentResolver.getSyncAutomatically(account, parentAuthority))
            assertEquals(retainedInterval, requireNotNull(policy.read(account, generation)).interval)

            check(store.recordRequested(store.identity(account), setOf(SyncStatusStore.Service.CONTACTS),
                "pending-contacts", System.currentTimeMillis()))
            assertEquals(Result.APPLIED, policy.setMode(account, generation, Type.CONTACTS, Mode.WEB_ONLY))
            assertEquals(0, ContentResolver.getIsSyncable(child, ContactsContract.AUTHORITY))
            assertNull(store.status(account, SyncStatusStore.Service.CONTACTS).activeRequestId)
            ContentResolver.setSyncAutomatically(account, parentAuthority, true)
            assertFalse(policy.begin(child, ContactsContract.AUTHORITY, manual))
            withContactsReconcileEvidence(account, child, childIdentity, "after the OS tried to re-enable paused Contacts") {
                awaitReconciled(account, Type.CONTACTS, "the attempted Contacts re-enable to settle")
            }
            assertFalse(ContentResolver.getSyncAutomatically(account, parentAuthority))

            assertEquals(Result.APPLIED, policy.setMode(account, generation, Type.CONTACTS, Mode.BOTH))
            assertFalse("a manual child from before the pause cannot re-enter",
                policy.begin(child, ContactsContract.AUTHORITY, manual))
            assertTrue(ContentResolver.getIsSyncable(child, ContactsContract.AUTHORITY) > 0)
        } finally {
            manager.removeAccountExplicitly(child)
            SystemSyncPolicy.end()
        }
    }

    @Test fun taskProviderInstallationAndSwapCannotReenableAPausedType() = withAccount { account ->
        val providers = TaskProvider.TASK_PROVIDERS
        val oldResolver = TaskProviderHandling.wantedProviderResolver
        try {
            val pause = policy.setMode(account, generation, Type.TASKS, Mode.WEB_ONLY)
            assertTrue(pause in setOf(Result.APPLIED, Result.WAITING))
            try {
                awaitReconciled(account, Type.TASKS, "the Tasks pause to settle")
            } catch (failure: AssertionError) {
                val evidence = runCatching {
                    val targets = providers.associate { it.name to (account to it.authority) }
                    val before = fixtureSwitches(targets)
                    val matched = runCatching { pendingFixtureJobs(targets) }.getOrNull()
                    val after = targets.mapValues { (_, target) ->
                        ContentResolver.isSyncPending(target.first, target.second)
                    }
                    "switches=$before, matchedPendingRows=${matched ?: "unavailable"}, pendingAfterDump=$after"
                }.getOrElse { "state unavailable (${it.javaClass.simpleName})" }
                throw AssertionError("Initial Tasks pause: $evidence", failure)
            }
            for (provider in providers) {
                TaskProviderHandling.wantedProviderResolver = { provider }
                PackageChangedReceiver().onReceive(context, Intent(Intent.ACTION_PACKAGE_ADDED))
                assertFalse(policy.begin(account, provider.authority, explicitExtras()))
                assertTrue(requireNotNull(policy.read(account, generation)).types.getValue(Type.TASKS).providerAvailable)
                for (other in providers) {
                    assertEquals(0, ContentResolver.getIsSyncable(account, other.authority))
                    assertFalse(ContentResolver.getSyncAutomatically(account, other.authority))
                }
            }
        } finally {
            TaskProviderHandling.wantedProviderResolver = oldResolver
        }
    }

    @Test fun tasksPauseSettlesAfterTasksJobsWereDroppedAtStart() = withAccount { account ->
        val targets = taskTargets(account)
        val setup = tryLeaveJobsDroppedAtStart(targets)
        assertSettles("Tasks pause after dropped jobs", targets, setup,
            { policy.reconcile(account, generation, Type.TASKS) }) {
            policy.setMode(account, generation, Type.TASKS, Mode.WEB_ONLY)
        }
        assertFalse(requireNotNull(policy.read(account, generation)).types.getValue(Type.TASKS).waiting)
    }

    @Test fun intervalChangeSettlesAfterTasksJobsWereDroppedAtStart() = withAccount { account ->
        val targets = taskTargets(account)
        val setup = tryLeaveJobsDroppedAtStart(targets)
        // Enabling Tasks, here through an interval change, first turns off every Tasks authority
        // other than the wanted one.
        assertSettles("interval change after dropped jobs", targets, setup,
            { policy.reconcile(account, generation) }) {
            policy.setInterval(account, generation, 3600)
        }
    }

    @Test fun calendarPauseWithoutSchedulesSettlesAfterAOneOffSyncHasEnded() =
        withCalendarLeaseAccounts { account, _ ->
            val authority = CalendarContract.AUTHORITY
            val targets = mapOf("Calendar" to (account to authority))
            assertEquals(Result.APPLIED,
                policy.setInterval(account, generation, AccountSettings.SYNC_INTERVAL_MANUALLY))
            awaitSystemSync("the manual interval to remove the Calendar schedules") {
                ContentResolver.getPeriodicSyncs(account, authority).isEmpty()
            }
            // Admission refuses a background request while master sync is off, so this job ends
            // at once without provider work.
            ContentResolver.requestSync(account, authority, Bundle().apply {
                putBoolean(ContentResolver.SYNC_EXTRAS_MANUAL, true)
                putBoolean(ContentResolver.SYNC_EXTRAS_DO_NOT_RETRY, true)
            })
            // Android 14 and later keep the flag set after this job ends: the job list they read
            // includes running jobs, so the refresh when the job starts still finds it. Android 10
            // to 13 leave running jobs out and clear the flag then, so there this case checks only
            // that the pause settles.
            val setup = awaitNoWork(targets, 45_000, queuedWithinMs = 5_000)
            assertSettles("Calendar pause without schedules", targets, "one-off sync: $setup",
                { policy.reconcile(account, generation, Type.CALENDAR) }) {
                policy.setMode(account, generation, Type.CALENDAR, Mode.WEB_ONLY)
            }
            assertFalse(requireNotNull(policy.read(account, generation)).types.getValue(Type.CALENDAR).waiting)
        }

    @Test fun resetUnreadableModesRequiresTheExactRowAndPreservesProviderState() = withAccount { account ->
        val raw = "invalid-mode-record"
        val authority = CalendarContract.AUTHORITY
        val calendar = requireNotNull(context.contentResolver.insert(calendarSyncUri(account), ContentValues().apply {
            put(Calendars.ACCOUNT_NAME, account.name)
            put(Calendars.ACCOUNT_TYPE, account.type)
            put(Calendars.NAME, "reset-keeps-calendar")
            put(Calendars.CALENDAR_DISPLAY_NAME, "Existing calendar")
            put(Calendars.OWNER_ACCOUNT, account.name)
            put(Calendars.CALENDAR_COLOR, 0xff336699.toInt())
            put(Calendars.CALENDAR_ACCESS_LEVEL, Calendars.CAL_ACCESS_OWNER)
            put(Calendars.SYNC_EVENTS, 1)
        }))
        ContentResolver.setSyncAutomatically(account, authority, true)
        val syncable = ContentResolver.getIsSyncable(account, authority)
        assertTrue(syncable > 0)
        assertTrue(AccountSettings.writeVerified(manager, account, SystemSyncPolicy.KEY, raw))
        assertFalse(requireNotNull(policy.read(account, generation)).readable)

        assertEquals(Result.STALE, policy.resetUnreadable(account, "obsolete-generation"))
        assertEquals(raw, manager.getUserData(account, SystemSyncPolicy.KEY))
        assertEquals(Result.APPLIED, policy.resetUnreadable(account, generation))
        assertNull(manager.getUserData(account, SystemSyncPolicy.KEY))
        assertTrue(requireNotNull(policy.read(account, generation)).readable)
        assertEquals(syncable, ContentResolver.getIsSyncable(account, authority))
        assertTrue(ContentResolver.getSyncAutomatically(account, authority))
        assertTrue(context.contentResolver.query(calendar, arrayOf(Calendars._ID), null, null, null)
            ?.use { it.moveToFirst() } == true)

        assertEquals(Result.APPLIED, policy.setMode(account, generation, Type.CALENDAR, Mode.ANDROID_ONLY))
        val validRecord = requireNotNull(manager.getUserData(account, SystemSyncPolicy.KEY))
        assertEquals(Result.UNAVAILABLE, policy.resetUnreadable(account, generation))
        assertEquals(validRecord, manager.getUserData(account, SystemSyncPolicy.KEY))
        assertEquals(Mode.ANDROID_ONLY, requireNotNull(policy.read(account, generation)).types.getValue(Type.CALENDAR).mode)
    }

    @Test fun releasingTheOnlyBirthdaysWriterSettlesContactsPauseWithoutManualReconcile() = withAccount { account ->
        val authority = App.addressBooksAuthority
        // Settle platform state before acquiring the lease. Closing it must be
        // enough even when Android has no pending work left to produce a callback.
        ContentResolver.setIsSyncable(account, authority, 0)
        ContentResolver.setSyncAutomatically(account, authority, false)
        ContentResolver.getPeriodicSyncs(account, authority).forEach {
            ContentResolver.removePeriodicSync(account, authority, it.extras)
        }
        ContentResolver.cancelSync(account, authority)
        awaitSystemSync("the Contacts authority to settle before the writer starts") {
            ContentResolver.getIsSyncable(account, authority) == 0 &&
                !ContentResolver.getSyncAutomatically(account, authority) &&
                !ContentResolver.isSyncActive(account, authority) &&
                !ContentResolver.isSyncPending(account, authority) &&
                ContentResolver.getPeriodicSyncs(account, authority).isEmpty()
        }
        val started = CountDownLatch(1)
        val finish = CountDownLatch(1)
        val writer = FutureTask {
            val result = policy.runContactsWriter(account, generation) {
                started.countDown()
                check(finish.await(10, TimeUnit.SECONDS))
                assertFalse("a paused writer has lost write admission", SystemSyncPolicy.runWanted())
                true
            }
            assertEquals(ContactsWrite.Admitted(true), result)
            // Read durable state immediately after the writer's own finally block.
            requireNotNull(policy.read(account, generation)).types.getValue(Type.CONTACTS)
        }
        Thread(writer, "system-sync-runtime-held-birthdays").start()
        try {
            assertTrue(started.await(10, TimeUnit.SECONDS))
            assertEquals(Result.WAITING, policy.setMode(account, generation, Type.CONTACTS, Mode.WEB_ONLY))
            assertTrue(requireNotNull(policy.read(account, generation)).types.getValue(Type.CONTACTS).waiting)
            assertFalse(policy.allowsRequest(account, authority, userInitiated = true))
            finish.countDown()
            val settled = writer.get(10, TimeUnit.SECONDS)
            assertEquals(Mode.WEB_ONLY, settled.mode)
            assertFalse("the writer's exit must complete the durable pause", settled.waiting)
            assertFalse(settled.manual)
            assertEquals("a second writer must stay blocked", ContactsWrite.Refused(ContactsWriterBlock.PAUSED),
                policy.runContactsWriter(account, generation) { error("writer ran during a Contacts pause") })
            assertEquals(0, ContentResolver.getIsSyncable(account, authority))
        } finally {
            finish.countDown()
            if (!writer.isDone) writer.get(10, TimeUnit.SECONDS)
        }
    }

    @Test fun birthdaysWriterReadsAndRefusesPausedEnablingAndStaleGenerations() = withAccount { account ->
        val previousPermission = SystemSyncPolicy.permissionGrantedForTesting
        val permitContacts = java.util.concurrent.atomic.AtomicBoolean(false)
        SystemSyncPolicy.permissionGrantedForTesting = { permitContacts.get() }
        try {
            policy.setMode(account, generation, Type.CONTACTS, Mode.WEB_ONLY)
            awaitReconciled(account, Type.CONTACTS, "Contacts pause")

            fun assertRefused(id: String, block: ContactsWriterBlock) {
                assertEquals(block, policy.contactsWriterBlock(account, id))
                assertEquals(ContactsWrite.Refused(block),
                    policy.runContactsWriter(account, id) { error("refused writer ran") })
            }

            assertRefused(generation, ContactsWriterBlock.PAUSED)
            assertRefused("stale-$generation", ContactsWriterBlock.STALE)
            assertEquals(Result.WAITING, policy.setMode(account, generation, Type.CONTACTS, Mode.BOTH))
            assertRefused(generation, ContactsWriterBlock.ENABLING)
            permitContacts.set(true)
            awaitReconciled(account, Type.CONTACTS, "Contacts enablement")
            assertNull(policy.contactsWriterBlock(account, generation))
            assertEquals(ContactsWrite.Admitted(true),
                policy.runContactsWriter(account, generation) { SystemSyncPolicy.runWanted() })
        } finally {
            SystemSyncPolicy.permissionGrantedForTesting = previousPermission
        }
    }

    private fun withContactsReconcileEvidence(
        account: Account, child: Account, expectedChild: SyncStatusStore.ChildIdentity, phase: String, checkPhase: () -> Unit,
    ) {
        try {
            checkPhase()
        } catch (failure: AssertionError) {
            val evidence = runCatching {
                val targets = mapOf(
                    "parent-contacts" to (account to App.addressBooksAuthority),
                    "child-contacts" to (child to ContactsContract.AUTHORITY),
                    "calendar" to (account to CalendarContract.AUTHORITY),
                ) + TaskProvider.TASK_PROVIDERS.associate { it.name to (account to it.authority) }
                val switches = fixtureSwitches(targets)
                val snapshot = policy.read(account, generation)
                val store = SyncStatusStore(context)
                val parent = store.identity(account, generation)
                val ownerMatches = manager.getUserData(child, LocalAddressBook.USER_DATA_MAIN_ACCOUNT_IDENTITY) == parent.storageKey
                val childMatches = store.childIdentity(child) == expectedChild
                val contactsStatus = store.status(parent, SyncStatusStore.Service.CONTACTS)
                // Report booleans, counts and policy state only. The dump and all account identifiers stay in memory.
                val pendingJobs = runCatching { pendingFixtureJobs(targets) }.getOrNull()
                val pendingAfterDump = pendingJobs?.let {
                    targets.mapValues { (_, target) -> ContentResolver.isSyncPending(target.first, target.second) }
                }
                "master=${ContentResolver.getMasterSyncAutomatically()}, " +
                    "ownerMatches=$ownerMatches, childMatches=$childMatches, " +
                    "request=${contactsStatus.activeRequestId != null}, attempt=${contactsStatus.activeAttemptId != null}, " +
                    "readable=${snapshot?.readable}, policy=${snapshot?.types}, switches=$switches, " +
                    "pendingJobs=${pendingJobs ?: "unavailable"}, pendingAfterDump=$pendingAfterDump"
            }.getOrElse { "state unavailable (${it.javaClass.simpleName})" }
            throw AssertionError("Contacts reconcile $phase: $evidence", failure)
        }
    }

    private fun fixtureSwitches(targets: Map<String, Pair<Account, String>>): Map<String, String> =
        targets.mapValues { (_, target) ->
            val (row, authority) = target
            "syncable=${ContentResolver.getIsSyncable(row, authority)} " +
                "automatic=${ContentResolver.getSyncAutomatically(row, authority)} " +
                "active=${ContentResolver.isSyncActive(row, authority)} " +
                "pending=${ContentResolver.isSyncPending(row, authority)} " +
                "periodic=${ContentResolver.getPeriodicSyncs(row, authority).size}"
        }

    private fun pendingFixtureJobs(targets: Map<String, Pair<Account, String>>): Map<String, Int>? {
        val automation = InstrumentationRegistry.getInstrumentation().uiAutomation
        val dump = automation.executeShellCommand("dumpsys -t 2 content")
        ParcelFileDescriptor.AutoCloseInputStream(dump).bufferedReader().use { reader ->
            val rows = reader.lineSequence().take(4096).map(String::trim)
                .dropWhile { !it.startsWith("Pending Syncs:") }.iterator()
            if (!rows.hasNext()) return null
            val count = rows.next().substringAfter(':').trim().toIntOrNull()?.takeIf { it in 0..256 } ?: return null
            val pending = rows.asSequence().take(count).toList()
            if (pending.size != count || pending.any { !it.startsWith("JobId=") }) return null
            return targets.mapValues { (_, target) ->
                val (row, authority) = target
                val exactRow = Regex.escape("${row.name}/${row.type}")
                val exactAuthority = Regex.escape("[$authority]")
                val endpoint = Regex("""^JobId=\d+ $exactRow u\d+ $exactAuthority """)
                pending.count(endpoint::containsMatchIn)
            }
        }
    }

    private fun taskTargets(account: Account): Map<String, Pair<Account, String>> =
        TaskProvider.TASK_PROVIDERS.associate { it.name to (account to it.authority) }

    /**
     * Tries to leave every target as a job that Android dropped at start leaves it: marked
     * pending, with no job left. Android drops a queued job whose target was turned off when the
     * job starts, and returns before it refreshes the flag, on every supported version. No Tasks
     * provider is installed, so a Tasks sync fails at once and Android backs the target off for
     * about 30 s; a sync that ignores settings but not backoff then waits, and the target is
     * turned off while it waits. Nothing here asserts: where the platform does not hold or drop a
     * job, the case still checks that the change settles. The whole setup is capped at 210 s, so
     * the lane keeps its margin under its Gradle timeout even when no wait ends early. Returns
     * what it saw.
     */
    private fun tryLeaveJobsDroppedAtStart(targets: Map<String, Pair<Account, String>>): String {
        val deadline = SystemClock.elapsedRealtime() + 210_000
        fun within(capMs: Long) = minOf(capMs, deadline - SystemClock.elapsedRealtime()).coerceAtLeast(0)
        val initial = awaitNoWork(targets, within(45_000))
        for ((row, authority) in targets.values) ContentResolver.setIsSyncable(row, authority, 1)
        val held = mutableSetOf<String>()
        for (attempt in 1..3) {
            val waiting = targets.filterKeys { it !in held }
            if (waiting.isEmpty()) break
            awaitNoWork(waiting, within(45_000))
            for ((row, authority) in waiting.values) ContentResolver.requestSync(row, authority, Bundle().apply {
                putBoolean(ContentResolver.SYNC_EXTRAS_IGNORE_SETTINGS, true)
                putBoolean(ContentResolver.SYNC_EXTRAS_DO_NOT_RETRY, true)
            })
            // A job still queued after 2 s is held, most likely by backoff (inferred, not checked
            // here); Android drops any held job at start once its target is turned off. A job that
            // ran has failed, so the next request waits for backoff.
            SystemClock.sleep(2_000)
            val jobs = runCatching { pendingFixtureJobs(waiting) }.getOrNull()
            held += waiting.keys.filter { (jobs?.get(it) ?: 0) > 0 }
        }
        for ((row, authority) in targets.values) ContentResolver.setIsSyncable(row, authority, 0)
        // A second failure doubles the backoff to about 60 s, and a job can start late: on an
        // API 36 emulator a 30 s backoff ended after about 53 s.
        val dropped = awaitNoWork(targets, within(150_000))
        return "initial=($initial), held=$held, after=($dropped)"
    }

    private class Observed(
        val quiet: Boolean, val queued: Set<String>, val jobs: Map<String, Int>?,
        val active: Map<String, Boolean>, val pending: Map<String, Boolean>,
    ) {
        override fun toString() =
            "quiet=$quiet, queued=$queued, jobs=${jobs ?: "unavailable"}, active=$active, pending=$pending"
    }

    /**
     * Waits up to [timeoutMs] until no target has a job or a running sync, and returns what it
     * saw last. It asserts nothing; a failed job read counts as not quiet. Within
     * [queuedWithinMs] a target also has to have been seen queued, running or pending first. A
     * Tasks job can wait 10 s while another account of this type syncs the same authority, or
     * for the backoff after a failed sync.
     */
    private fun awaitNoWork(targets: Map<String, Pair<Account, String>>, timeoutMs: Long,
        queuedWithinMs: Long = 0): Observed {
        val start = SystemClock.elapsedRealtime()
        val queued = mutableSetOf<String>()
        var quietSince: Long? = null
        while (true) {
            val jobs = runCatching { pendingFixtureJobs(targets) }.getOrNull()
            val active = targets.mapValues { (_, target) -> ContentResolver.isSyncActive(target.first, target.second) }
            val pending = targets.mapValues { (_, target) -> ContentResolver.isSyncPending(target.first, target.second) }
            for (name in targets.keys) {
                if ((jobs?.get(name) ?: 0) > 0 || active.getValue(name) || pending.getValue(name)) queued += name
            }
            val now = SystemClock.elapsedRealtime()
            val quiet = jobs != null && (queued == targets.keys || now - start >= queuedWithinMs) &&
                targets.keys.all { jobs.getValue(it) == 0 && !active.getValue(it) }
            quietSince = if (quiet) quietSince ?: now else null
            // Android marks a one-off pending just before it hands the job to JobScheduler, so
            // the quiet state must hold on reads at least 250 ms apart.
            val reached = quietSince?.let { now - it >= 250 } == true
            if (reached || now - start >= timeoutMs) return Observed(reached, queued, jobs, active, pending)
            SystemClock.sleep(100)
        }
    }

    /**
     * Applies [change], then reconciles until it settles. A first WAITING is fine: a pause also
     * waits for Android to remove periodic syncs, which it does asynchronously. [setup] says what
     * the case saw before the change. It goes to logcat, so a passing run shows whether the stale
     * flag was there, and into the failure message.
     */
    private fun assertSettles(phase: String, targets: Map<String, Pair<Account, String>>, setup: String,
        reconcile: () -> Result, change: () -> Result) {
        Log.i("SystemSyncPolicyTest", "$phase, before the change: $setup")
        val first = change()
        assertTrue("$phase: $first", first in setOf(Result.APPLIED, Result.WAITING))
        if (first == Result.APPLIED) return
        try {
            awaitSystemSync("$phase to settle") {
                val result = reconcile()
                assertTrue("$phase: $result", result in setOf(Result.APPLIED, Result.WAITING))
                result == Result.APPLIED
            }
        } catch (failure: AssertionError) {
            val evidence = runCatching {
                val matched = runCatching { pendingFixtureJobs(targets) }.getOrNull()
                "switches=${fixtureSwitches(targets)}, matchedPendingRows=${matched ?: "unavailable"}"
            }.getOrElse { "state unavailable (${it.javaClass.simpleName})" }
            throw AssertionError("$phase: $evidence; before the change: $setup", failure)
        }
    }

    private fun awaitReconciled(account: Account, type: Type, description: String) {
        awaitSystemSync(description) {
            val result = policy.reconcile(account, generation, type)
            assertTrue(result.toString(), result in setOf(Result.APPLIED, Result.WAITING))
            result == Result.APPLIED
        }
    }

    private fun explicitExtras() = Bundle().apply { putBoolean(SystemSyncPolicy.EXTRA_USER_REQUEST, true) }

    private fun calendarSyncUri(account: Account) = Calendars.CONTENT_URI.buildUpon()
        .appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
        .appendQueryParameter(Calendars.ACCOUNT_NAME, account.name)
        .appendQueryParameter(Calendars.ACCOUNT_TYPE, account.type).build()

    private fun withCalendarLeaseAccounts(run: (Account, Account) -> Unit) {
        val packages = context.packageManager
        val adapters = listOf(
            ComponentName(context, TasksSyncAdapterService::class.java),
            ComponentName(context, TasksOrgSyncAdapterService::class.java),
        )
        val previousStates = adapters.associateWith(packages::getComponentEnabledSetting)
        val previousRegistrations = registeredTaskAuthorities()
        val previousMaster = ContentResolver.getMasterSyncAutomatically()
        var failure: Throwable? = null
        try {
            // Account creation can queue Tasks initialization even with master sync off and
            // neither Tasks provider installed. Keep that unrelated work out of this lease fixture.
            ContentResolver.setMasterSyncAutomatically(false)
            for (adapter in adapters) {
                packages.setComponentEnabledSetting(adapter, PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
                    PackageManager.DONT_KILL_APP)
            }
            awaitSystemSync("both Tasks adapters to leave the synthetic fixture") {
                registeredTaskAuthorities().isEmpty()
            }
            withAccount { account -> withAccount { sibling -> run(account, sibling) } }
        } catch (problem: Throwable) {
            failure = problem
            throw problem
        } finally {
            val cleanupFailures = mutableListOf<Throwable>()
            fun restore(step: () -> Unit) {
                runCatching(step).exceptionOrNull()?.let(cleanupFailures::add)
            }
            for ((adapter, state) in previousStates) {
                restore {
                    packages.setComponentEnabledSetting(adapter, state, PackageManager.DONT_KILL_APP)
                    check(packages.getComponentEnabledSetting(adapter) == state) {
                        "A Tasks adapter component setting was not restored"
                    }
                }
            }
            restore {
                awaitSystemSync("both Tasks adapter registrations to be restored") {
                    registeredTaskAuthorities() == previousRegistrations
                }
            }
            restore {
                ContentResolver.setMasterSyncAutomatically(previousMaster)
                awaitSystemSync("the original master sync setting to be restored") {
                    ContentResolver.getMasterSyncAutomatically() == previousMaster
                }
            }
            val primary = failure ?: cleanupFailures.firstOrNull()
            if (primary != null) {
                cleanupFailures.filter { it !== primary }.forEach(primary::addSuppressed)
                if (failure == null) throw primary
            }
        }
    }

    private fun registeredTaskAuthorities(): Set<String> {
        val authorities = TaskProvider.TASK_PROVIDERS.map { it.authority }.toSet()
        return ContentResolver.getSyncAdapterTypes()
            .filter { it.accountType == App.accountType && it.authority in authorities }
            .map { it.authority }.toSet()
    }

    private inline fun withAccount(run: (Account) -> Unit) {
        val account = Account("system-policy-${System.nanoTime()}@example.invalid", App.accountType)
        val previousMaster = ContentResolver.getMasterSyncAutomatically()
        ContentResolver.setMasterSyncAutomatically(false)
        try {
            check(manager.addAccountExplicitly(account, null, null))
            AccountSettings.setUserData(manager, account, URI("https://example.invalid"), account.name)
            check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, generation))
            check(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.COMPLETE))
            for (authority in listOf(CalendarContract.AUTHORITY, App.addressBooksAuthority)) {
                ContentResolver.setIsSyncable(account, authority, 1)
                ContentResolver.setSyncAutomatically(account, authority, false)
                ContentResolver.addPeriodicSync(account, authority, Bundle(), 3600)
            }
            run(account)
        } finally {
            SystemSyncPolicy.end()
            SyncStatusStore(context).clear(account)
            if (account in manager.getAccountsByType(App.accountType)) manager.removeAccountExplicitly(account)
            ContentResolver.setMasterSyncAutomatically(previousMaster)
        }
    }
}
