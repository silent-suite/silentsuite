package io.silentsuite.sync.ui

import android.accounts.Account
import android.accounts.AccountManager
import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.os.Bundle
import android.os.Build
import android.os.SystemClock
import android.view.View
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.TextView
import androidx.appcompat.view.menu.MenuBuilder
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import androidx.test.uiautomator.UiDevice
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.action.ViewActions.click
import androidx.test.espresso.matcher.RootMatchers.isDialog
import androidx.test.espresso.matcher.ViewMatchers.withText
import androidx.test.espresso.matcher.ViewMatchers.isDisplayed
import androidx.test.espresso.assertion.ViewAssertions.matches
import androidx.lifecycle.Lifecycle
import androidx.appcompat.app.AlertDialog
import com.google.android.material.tabs.TabLayout
import com.google.android.material.textfield.TextInputLayout
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.Constants
import io.silentsuite.sync.R
import io.silentsuite.sync.ui.etebase.*
import io.silentsuite.sync.ui.importlocal.ImportActivity
import io.silentsuite.sync.ui.importlocal.ImportFragment
import io.silentsuite.sync.ui.importlocal.ResultFragment
import io.silentsuite.sync.model.CollectionInfo
import io.silentsuite.sync.utils.AndroidCompat
import android.content.ContentResolver
import android.content.ContentUris
import android.content.ContentValues
import android.content.SyncResult
import android.provider.CalendarContract
import android.provider.CalendarContract.Events
import android.provider.SyncStateContract
import android.provider.ContactsContract
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.notes.FakeEtebaseServer
import io.silentsuite.sync.notes.TestMsgPack
import io.silentsuite.sync.resource.LocalAddressBook
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.syncadapter.CalendarSyncManager
import io.silentsuite.sync.syncadapter.ContactsSyncManager
import io.silentsuite.sync.syncadapter.SyncManager
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

@RunWith(AndroidJUnit4::class)
class SiblingRoutesRuntimeTest {
    @get:Rule
    val routePermissionRule: GrantPermissionRule = GrantPermissionRule.grant(
        Manifest.permission.READ_CALENDAR,
        Manifest.permission.WRITE_CALENDAR,
        Manifest.permission.READ_CONTACTS,
        Manifest.permission.WRITE_CONTACTS,
    )

    private val localPageOneUrl = "https://silentsuite.invalid/runtime-page-one"
    private val localPageTwoUrl = "https://silentsuite.invalid/runtime-page-two"
    private val localPageOneHtml = "<html><head><title>runtime page one</title></head><body>one</body></html>"
    private val localPageTwoHtml = "<html><head><title>runtime page two</title></head><body>two</body></html>"

    /** Creates a fully-owned fixture row in one AccountManager transaction. */
    private fun addAccount(manager: AccountManager, namePrefix: String, creationId: String, setupComplete: Boolean = false): Account {
        val account = Account("$namePrefix-${System.nanoTime()}@example.invalid", App.accountType)
        val userdata = Bundle().apply {
            putString(AccountSettings.KEY_CREATION_ID, creationId)
            putString(AccountSettings.KEY_SETTINGS_VERSION, AccountSettings.CURRENT_VERSION.toString())
            if (setupComplete) putString(AccountSettings.KEY_POST_LOGIN_SETUP_STATE,
                io.silentsuite.sync.ui.setup.PostLoginSetupState.COMPLETE.name)
        }
        check(manager.addAccountExplicitly(account, null, userdata))

        // These accounts are synthetic UI-route fixtures, not accounts whose sync lifecycle is
        // under test. API 36's SyncManager has a per-minute JobScheduler enqueue limit; allowing
        // every registered adapter to schedule work for dozens of short-lived fixture accounts
        // can crash the emulator system process before the UI test finishes. Keep fixture accounts
        // explicitly non-syncable and remove any periodic work immediately after registration.
        ContentResolver.getSyncAdapterTypes()
            .asSequence()
            .filter { it.accountType == account.type }
            .forEach { adapter ->
                ContentResolver.setSyncAutomatically(account, adapter.authority, false)
                ContentResolver.setIsSyncable(account, adapter.authority, 0)
                ContentResolver.removePeriodicSync(account, adapter.authority, Bundle())
            }

        assertEquals(creationId, manager.getUserData(account, AccountSettings.KEY_CREATION_ID))
        return account
    }

    /** API-21-safe teardown: wait for the callback, then verify the row is absent. */
    private fun removeAccountAndWait(manager: AccountManager, account: Account, timeoutSeconds: Long = 10) {
        if (manager.getAccountsByType(account.type).none { it == account }) return
        val completed = CountDownLatch(1)
        var removed = false
        AndroidCompat.removeAccount(manager, account) { success -> removed = success; completed.countDown() }
        assertTrue("Timed out removing ${account.name}", completed.await(timeoutSeconds, TimeUnit.SECONDS))
        assertTrue("Account removal callback failed", removed)
        waitUntil("account ${account.name} to be absent", 5_000) {
            manager.getAccountsByType(account.type).none { it == account }
        }
    }

    // Action-completion fixtures use the real button listener, not touch-injection acceptance.
    private fun activateDialogButton(buttonId: Int) {
        onView(androidx.test.espresso.matcher.ViewMatchers.withId(buttonId)).inRoot(isDialog())
            .perform(object : androidx.test.espresso.ViewAction {
                override fun getConstraints(): org.hamcrest.Matcher<View> = isDisplayed()
                override fun getDescription() = "activate the real dialog button $buttonId"
                override fun perform(controller: androidx.test.espresso.UiController, view: View) {
                    assertEquals(buttonId, view.id)
                    assertTrue("Dialog button must be enabled", view.isEnabled)
                    assertTrue("Dialog button must handle the click", view.performClick())
                    controller.loopMainThreadUntilIdle()
                }
            })
    }

    private fun waitUntil(description: String, timeoutMillis: Long = 10_000, predicate: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + timeoutMillis
        while (SystemClock.uptimeMillis() < deadline) {
            InstrumentationRegistry.getInstrumentation().waitForIdleSync()
            if (predicate()) return
            SystemClock.sleep(25)
        }
        assertTrue("Timed out waiting for $description", predicate())
    }


    private fun enterLocalCalendarPicker(scenario: ActivityScenario<ImportActivity>) {
        waitUntil("import chooser") {
            var ready = false
            scenario.onActivity { activity ->
                ready = activity.findViewById<View>(R.id.import_account)?.isShown == true
            }
            ready
        }
        scenario.onActivity { it.findViewById<View>(R.id.import_account).performClick() }
        waitUntil("local calendar picker") {
            var selected = false
            scenario.onActivity { activity ->
                selected = activity.supportFragmentManager.fragments.any {
                    it is io.silentsuite.sync.ui.importlocal.LocalCalendarImportFragment
                }
            }
            selected
        }
    }

    private fun assertImportChooser(scenario: ActivityScenario<ImportActivity>) {
        scenario.onActivity { activity ->
            assertEquals(activity.getString(R.string.import_dialog_title), activity.title)
            assertTrue(activity.supportFragmentManager.fragments.any { it is ImportActivity.SelectImportFragment })
        }
        assertEquals(Lifecycle.State.RESUMED, scenario.state)
    }

    private fun localWebViewIntent(context: Context) = android.content.Intent(context, WebViewActivity::class.java).apply {
        putExtra(WebViewActivity.EXTRA_URL, Constants.helpUri)
        putExtra(WebViewActivity.EXTRA_DEBUG_INITIAL_HTML, localPageOneHtml)
    }

    private fun installLocalWebViewClient(
        pageOneLoaded: CountDownLatch,
        pageTwoLoaded: CountDownLatch,
        pageOneRestored: CountDownLatch,
    ) {
        val pageOneDeliveries = AtomicInteger()
        WebViewActivity.debugWebViewClientOverride = object : WebViewClient() {
            override fun onPageFinished(view: WebView, url: String) {
                when (url) {
                    localPageOneUrl -> if (pageOneDeliveries.incrementAndGet() == 1) {
                        pageOneLoaded.countDown()
                    } else {
                        pageOneRestored.countDown()
                    }
                    localPageTwoUrl -> pageTwoLoaded.countDown()
                }
            }
        }
    }

    private fun loadLocalPageTwo(scenario: ActivityScenario<WebViewActivity>, pageTwoLoaded: CountDownLatch) {
        scenario.onActivity { activity ->
            activity.findViewById<WebView>(R.id.webView).loadDataWithBaseURL(
                localPageTwoUrl, localPageTwoHtml, "text/html", "UTF-8", null
            )
        }
        assertTrue("Timed out loading deterministic page two", pageTwoLoaded.await(10, TimeUnit.SECONDS))
        scenario.onActivity { activity -> assertTrue(activity.findViewById<WebView>(R.id.webView).canGoBack()) }
    }
    @Test
    fun encryptionPasswordCompletionRecreatesAndReturnsToCallerForExactGeneration() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val account = addAccount(manager, "password", "password-generation")

        val passwordCalls = AtomicInteger()
        val syncCalls = AtomicInteger()
        val successDialogShown = CountDownLatch(1)
        ChangeEncryptionPasswordActivity.passwordChangeOverride = { activity, _, _ ->
            assertEquals(account, activity.intent.getParcelableExtra(ChangeEncryptionPasswordActivity.EXTRA_ACCOUNT))
            passwordCalls.incrementAndGet()
            true
        }
        ChangeEncryptionPasswordActivity.syncRequestOverride = { _, syncedAccount ->
            assertEquals(account, syncedAccount)
            syncCalls.incrementAndGet()
            // Production invokes this only after showing the success dialog.
            successDialogShown.countDown()
        }
        try {
            ActivityScenario.launchActivityForResult<ChangeEncryptionPasswordActivity>(
                ChangeEncryptionPasswordActivity.newIntent(context, account, "password-generation")
            ).use { scenario ->
                scenario.recreate()
                scenario.onActivity { activity ->
                    assertEquals(account.name, activity.findViewById<TextView>(R.id.account_name).text.toString())
                    val oldPassword = activity.findViewById<TextInputLayout>(R.id.encryption_password).editText!!
                    val newPasswordLayout = activity.findViewById<TextInputLayout>(R.id.new_encryption_password)
                    val confirmLayout = activity.findViewById<TextInputLayout>(R.id.confirm_new_encryption_password)
                    val newPassword = newPasswordLayout.editText!!
                    val confirmPassword = confirmLayout.editText!!
                    assertFalse(oldPassword.isSaveEnabled)
                    assertFalse(newPassword.isSaveEnabled)
                    assertFalse(confirmPassword.isSaveEnabled)
                    assertTrue(activity.findViewById<View>(R.id.set_password).minimumHeight >=
                        activity.resources.getDimensionPixelSize(R.dimen.touch_target_min))
                    oldPassword.setText("old")
                    // Too short and mismatched: rejected inline, no confirmation prompt.
                    newPassword.setText("new")
                    confirmPassword.setText("other")
                    activity.changePasswordClicked(activity.findViewById(R.id.set_password))
                    assertTrue(newPasswordLayout.error != null)
                    assertTrue(confirmLayout.error != null)
                    newPassword.setText("new-password")
                    confirmPassword.setText("new-password")
                    activity.changePasswordClicked(activity.findViewById(R.id.set_password))
                    assertEquals(null, newPasswordLayout.error)
                    assertEquals(null, confirmLayout.error)
                }
                waitUntil("password confirmation dialog") {
                    try {
                        onView(withText(context.getString(R.string.change_encryption_password_are_you_sure)))
                            .check(matches(isDisplayed()))
                        true
                    } catch (_: Throwable) {
                        false
                    }
                }
                onView(withText(context.getString(R.string.change_encryption_password_are_you_sure)))
                    .check(matches(isDisplayed()))
                assertEquals("password change needs confirmation", 0, passwordCalls.get())
                // The listener can show the success dialog before window focus settles, so the old
                // confirmation's absence is witnessed on its own views rather than a picked root.
                onView(androidx.test.espresso.matcher.ViewMatchers.withId(android.R.id.button1)).inRoot(isDialog())
                    .perform(object : androidx.test.espresso.ViewAction {
                        override fun getConstraints(): org.hamcrest.Matcher<View> = isDisplayed()
                        override fun getDescription() = "activate the real password confirmation button"
                        override fun perform(controller: androidx.test.espresso.UiController, view: View) {
                            val confirmation = requireNotNull(view.rootView.findViewById<TextView>(android.R.id.message))
                            assertEquals(context.getString(R.string.change_encryption_password_are_you_sure),
                                confirmation.text.toString())
                            assertEquals(android.R.id.button1, view.id)
                            assertEquals(context.getString(android.R.string.yes), (view as TextView).text.toString())
                            assertTrue("Dialog button must be enabled", view.isEnabled)
                            assertTrue("Dialog button must handle the click", view.performClick())
                            controller.loopMainThreadUntilIdle()
                            assertFalse("the confirmation must no longer exist", confirmation.isAttachedToWindow)
                            assertFalse("the confirmation button must no longer exist", view.isAttachedToWindow)
                        }
                    })
                assertTrue("Timed out waiting for password success dialog",
                    successDialogShown.await(10, TimeUnit.SECONDS))
                // The password work uses Dispatchers.IO, which Espresso does not own.  Wait for
                // the rendered dialog rather than assuming the sync callback has reached a frame.
                waitUntil("rendered password success dialog") {
                    try {
                        onView(withText(context.getString(R.string.change_encryption_password_success_title)))
                            .check(matches(isDisplayed()))
                        true
                    } catch (_: Throwable) {
                        false
                    }
                }
                onView(withText(context.getString(R.string.change_encryption_password_success_title))).check(matches(isDisplayed()))
                onView(withText(context.getString(R.string.change_encryption_password_success_body))).check(matches(isDisplayed()))
                onView(withText(context.getString(R.string.change_encryption_password_are_you_sure)))
                    .check(androidx.test.espresso.assertion.ViewAssertions.doesNotExist())
                activateDialogButton(android.R.id.button1)
                waitUntil("password caller return") { scenario.state == Lifecycle.State.DESTROYED }
                assertEquals(android.app.Activity.RESULT_CANCELED, scenario.result.resultCode)
            }
            assertEquals(1, passwordCalls.get())
            assertEquals(1, syncCalls.get())
        } finally {
            ChangeEncryptionPasswordActivity.passwordChangeOverride = null
            ChangeEncryptionPasswordActivity.syncRequestOverride = null
            removeAccountAndWait(manager, account)
        }
    }

    @Test
    fun encryptionPasswordCancelReturnsToCallerAfterRecreation() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val account = addAccount(manager, "password-cancel", "password-cancel-generation")

        try {
            ActivityScenario.launch<ChangeEncryptionPasswordActivity>(
                ChangeEncryptionPasswordActivity.newIntent(context, account, "password-cancel-generation")
            ).use { scenario ->
                scenario.recreate()
                scenario.onActivity { activity -> activity.onCancelClicked(View(activity)) }
                waitUntil("password cancel return") { scenario.state == Lifecycle.State.DESTROYED }
                assertEquals(Lifecycle.State.DESTROYED, scenario.state)
            }
        } finally {
            removeAccountAndWait(manager, account)
        }
    }

    @Test
    fun importDispatcherBackPopsNestedStackThenFinishesWithCanceledResult() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val account = addAccount(manager, "import-cancel", "import-cancel-generation")
        val info = CollectionInfo().apply {
            uid = "collection-uid"
            enumType = CollectionInfo.Type.CALENDAR
        }

        try {
            ActivityScenario.launchActivityForResult<ImportActivity>(
                ImportActivity.newIntent(context, account, "import-cancel-generation", info)
            ).use { scenario ->
                scenario.recreate()
                enterLocalCalendarPicker(scenario)
                scenario.onActivity { activity ->
                    activity.onBackPressedDispatcher.onBackPressed()
                }
                assertImportChooser(scenario)
                scenario.onActivity { it.onBackPressedDispatcher.onBackPressed() }
                waitUntil("import cancel return") { scenario.state == Lifecycle.State.DESTROYED }
                assertEquals(Lifecycle.State.DESTROYED, scenario.state)
                assertEquals(android.app.Activity.RESULT_CANCELED, scenario.result.resultCode)
            }
        } finally {
            removeAccountAndWait(manager, account)
        }
    }

    @Test
    fun importToolbarUpPopsNestedStackThenFinishesWithCanceledResult() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val account = addAccount(manager, "import-toolbar", "import-toolbar-generation")
        val info = CollectionInfo().apply { uid = "toolbar-collection-uid"; enumType = CollectionInfo.Type.CALENDAR }

        try {
            ActivityScenario.launchActivityForResult<ImportActivity>(
                ImportActivity.newIntent(context, account, "import-toolbar-generation", info)
            ).use { scenario ->
                enterLocalCalendarPicker(scenario)
                scenario.onActivity { activity ->
                    assertTrue(activity.onOptionsItemSelected(MenuBuilder(activity).add(0, android.R.id.home, 0, "Up")))
                }
                assertImportChooser(scenario)
                scenario.onActivity { activity ->
                    assertTrue(activity.onOptionsItemSelected(MenuBuilder(activity).add(0, android.R.id.home, 0, "Up")))
                }
                waitUntil("import toolbar root return") { scenario.state == Lifecycle.State.DESTROYED }
                assertEquals(android.app.Activity.RESULT_CANCELED, scenario.result.resultCode)
            }
        } finally {
            removeAccountAndWait(manager, account)
        }
    }

    @Test
    fun importSystemBackPopsNestedStackThenFinishesWithCanceledResult() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val account = addAccount(manager, "import-system-back", "import-system-back-generation")
        val info = CollectionInfo().apply { uid = "system-back-collection-uid"; enumType = CollectionInfo.Type.CALENDAR }

        try {
            ActivityScenario.launchActivityForResult<ImportActivity>(
                ImportActivity.newIntent(context, account, "import-system-back-generation", info)
            ).use { scenario ->
                enterLocalCalendarPicker(scenario)
                UiDevice.getInstance(InstrumentationRegistry.getInstrumentation()).pressBack()
                assertImportChooser(scenario)
                UiDevice.getInstance(InstrumentationRegistry.getInstrumentation()).pressBack()
                waitUntil("import system Back root return") { scenario.state == Lifecycle.State.DESTROYED }
                assertEquals(android.app.Activity.RESULT_CANCELED, scenario.result.resultCode)
            }
        } finally {
            removeAccountAndWait(manager, account)
        }
    }

    @Test
    fun webViewDispatcherBackConsumesLocalHistoryThenFinishes() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val pageOneLoaded = CountDownLatch(1)
        val pageTwoLoaded = CountDownLatch(1)
        val pageOneRestored = CountDownLatch(1)
        installLocalWebViewClient(pageOneLoaded, pageTwoLoaded, pageOneRestored)

        try {
            ActivityScenario.launchActivityForResult<WebViewActivity>(localWebViewIntent(context)).use { scenario ->
                assertTrue("Timed out loading deterministic page one", pageOneLoaded.await(10, TimeUnit.SECONDS))
                loadLocalPageTwo(scenario, pageTwoLoaded)
                scenario.onActivity { it.onBackPressedDispatcher.onBackPressed() }
                assertTrue("Timed out restoring deterministic page one", pageOneRestored.await(10, TimeUnit.SECONDS))
                assertEquals(Lifecycle.State.RESUMED, scenario.state)
                scenario.onActivity { it.onBackPressedDispatcher.onBackPressed() }
                waitUntil("WebView dispatcher root Back return") { scenario.state == Lifecycle.State.DESTROYED }
                assertEquals(android.app.Activity.RESULT_CANCELED, scenario.result.resultCode)
            }
        } finally {
            WebViewActivity.debugWebViewClientOverride = null
        }
    }

    @Test
    fun webViewToolbarUpFinishesInsteadOfTraversingLocalHistory() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val pageOneLoaded = CountDownLatch(1)
        val pageTwoLoaded = CountDownLatch(1)
        installLocalWebViewClient(pageOneLoaded, pageTwoLoaded, CountDownLatch(1))

        try {
            ActivityScenario.launchActivityForResult<WebViewActivity>(localWebViewIntent(context)).use { scenario ->
                assertTrue("Timed out loading deterministic page one", pageOneLoaded.await(10, TimeUnit.SECONDS))
                loadLocalPageTwo(scenario, pageTwoLoaded)
                scenario.onActivity { activity ->
                    assertTrue(activity.onOptionsItemSelected(MenuBuilder(activity).add(0, android.R.id.home, 0, "Up")))
                }
                waitUntil("WebView toolbar Up return") { scenario.state == Lifecycle.State.DESTROYED }
                assertEquals(android.app.Activity.RESULT_CANCELED, scenario.result.resultCode)
            }
        } finally {
            WebViewActivity.debugWebViewClientOverride = null
        }
    }

    @Test
    fun webViewSystemBackConsumesLocalHistoryThenFinishes() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val pageOneLoaded = CountDownLatch(1)
        val pageTwoLoaded = CountDownLatch(1)
        val pageOneRestored = CountDownLatch(1)
        installLocalWebViewClient(pageOneLoaded, pageTwoLoaded, pageOneRestored)

        try {
            ActivityScenario.launchActivityForResult<WebViewActivity>(localWebViewIntent(context)).use { scenario ->
                assertTrue("Timed out loading deterministic page one", pageOneLoaded.await(10, TimeUnit.SECONDS))
                loadLocalPageTwo(scenario, pageTwoLoaded)
                UiDevice.getInstance(InstrumentationRegistry.getInstrumentation()).pressBack()
                assertTrue("Timed out restoring deterministic page one", pageOneRestored.await(10, TimeUnit.SECONDS))
                assertEquals(Lifecycle.State.RESUMED, scenario.state)
                UiDevice.getInstance(InstrumentationRegistry.getInstrumentation()).pressBack()
                waitUntil("WebView system Back root return") { scenario.state == Lifecycle.State.DESTROYED }
                assertEquals(android.app.Activity.RESULT_CANCELED, scenario.result.resultCode)
            }
        } finally {
            WebViewActivity.debugWebViewClientOverride = null
        }
    }

    @Test
    fun importCompletionShowsResultAndReturnsToCallerForExactCollection() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val account = addAccount(manager, "import-complete", "import-complete-generation")
        val info = CollectionInfo().apply { uid = "import-uid"; enumType = CollectionInfo.Type.CALENDAR }
        var completions = 0
        ImportFragment.importCompletionOverride = { identity ->
            assertEquals(account, identity.account)
            assertEquals("import-complete-generation", identity.creationId)
            assertEquals("import-uid", identity.collectionUid)
            assertEquals(Constants.ETEBASE_TYPE_CALENDAR, identity.collectionType)
            completions++
            ResultFragment.ImportResult().apply { total = 3; added = 2; updated = 1 }
        }
        try {
            ActivityScenario.launchActivityForResult<ImportActivity>(
                ImportActivity.newIntent(context, account, "import-complete-generation", info)
            ).use { scenario ->
                scenario.recreate()
                scenario.onActivity { it.findViewById<View>(R.id.import_file).performClick() }
                val expectedMessage = context.getString(R.string.import_dialog_success, 3L, 2L, 1L, 0L)
                waitUntil("import result dialog") {
                    var shown = false
                    scenario.onActivity { activity ->
                        val dialog = (activity.supportFragmentManager.findFragmentByTag("importResult")
                            as? androidx.fragment.app.DialogFragment)?.dialog as? AlertDialog
                        shown = dialog?.isShowing == true &&
                            dialog.findViewById<TextView>(android.R.id.message)?.text?.toString() == expectedMessage
                    }
                    shown
                }
                scenario.onActivity { activity ->
                    val dialog = (activity.supportFragmentManager.findFragmentByTag("importResult")
                        as androidx.fragment.app.DialogFragment).dialog as AlertDialog
                    assertEquals(expectedMessage,
                        dialog.findViewById<TextView>(android.R.id.message)?.text?.toString())
                    dialog.getButton(AlertDialog.BUTTON_POSITIVE).performClick()
                }
                waitUntil("import caller return") { scenario.state == Lifecycle.State.DESTROYED }
                assertEquals(android.app.Activity.RESULT_CANCELED, scenario.result.resultCode)
            }
            assertEquals(1, completions)
        } finally {
            ImportFragment.importCompletionOverride = null
            removeAccountAndWait(manager, account)
        }
    }

    @Test
    fun fingerprintCopyRevalidatesGenerationBeforeWritingClipboard() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val account = addAccount(manager, "fingerprint", "fingerprint-generation")
        lateinit var clipboard: ClipboardManager
        InstrumentationRegistry.getInstrumentation().runOnMainSync {
            clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            clipboard.setPrimaryClip(ClipData.newPlainText("sentinel", "sentinel"))
        }
        FingerprintDialogFragment.fingerprintProviderOverride = { _, _ -> "test fingerprint" }

        try {
            ActivityScenario.launch<AboutActivity>(android.content.Intent(context, AboutActivity::class.java)).use { scenario ->
                scenario.onActivity { activity ->
                    FingerprintDialogFragment.newInstance(account, "fingerprint-generation")
                        .show(activity.supportFragmentManager, FingerprintDialogFragment.TAG)
                    activity.supportFragmentManager.executePendingTransactions()
                }
                check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, "replacement-generation"))
                scenario.onActivity { activity ->
                    val fragment = activity.supportFragmentManager
                        .findFragmentByTag(FingerprintDialogFragment.TAG) as FingerprintDialogFragment
                    (fragment.dialog as AlertDialog).getButton(AlertDialog.BUTTON_NEUTRAL).performClick()
                }
                scenario.onActivity {
                    assertEquals("sentinel", clipboard.primaryClip!!.getItemAt(0).text)
                }
            }
        } finally {
            FingerprintDialogFragment.fingerprintProviderOverride = null
            removeAccountAndWait(manager, account)
        }
    }

    @Test
    fun fingerprintCopyCompletesAfterRecreationForItsExactGeneration() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val account = addAccount(manager, "fingerprint-complete", "fingerprint-complete-generation")
        lateinit var clipboard: ClipboardManager
        InstrumentationRegistry.getInstrumentation().runOnMainSync {
            clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        }
        FingerprintDialogFragment.fingerprintProviderOverride = { _, _ -> "completed fingerprint" }

        try {
            ActivityScenario.launch<AboutActivity>(android.content.Intent(context, AboutActivity::class.java)).use { scenario ->
                scenario.onActivity { activity ->
                    FingerprintDialogFragment.newInstance(account, "fingerprint-complete-generation")
                        .show(activity.supportFragmentManager, FingerprintDialogFragment.TAG)
                }
                scenario.recreate()
                scenario.onActivity { activity ->
                    val fragment = activity.supportFragmentManager
                        .findFragmentByTag(FingerprintDialogFragment.TAG) as FingerprintDialogFragment
                    (fragment.dialog as AlertDialog).getButton(AlertDialog.BUTTON_NEUTRAL).performClick()
                }
                scenario.onActivity {
                    assertEquals("completed fingerprint", clipboard.primaryClip!!.getItemAt(0).text)
                }
            }
        } finally {
            FingerprintDialogFragment.fingerprintProviderOverride = null
            removeAccountAndWait(manager, account)
        }
    }

    @Test
    fun fingerprintCancelAfterRecreationReturnsToExactDashboard() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val account = addAccount(manager, "fingerprint-dashboard", "fingerprint-dashboard-generation", setupComplete = true)
        val reads = mutableListOf<Pair<Account, String>>()
        val previousBootstrap = App.postLoginBootstrapSucceeded
        App.postLoginBootstrapSucceeded = true
        AccountActivity.AccountInfoViewModel.accountLoaderOverride = { _, exact, creationId ->
            AccountActivity.AccountInfo().also { check(exact == account); check(creationId == "fingerprint-dashboard-generation") }
        }
        FingerprintDialogFragment.fingerprintProviderOverride = { _, exact ->
            reads += exact to requireNotNull(manager.getUserData(exact, AccountSettings.KEY_CREATION_ID))
            "dashboard fingerprint"
        }
        try {
            ActivityScenario.launch<AccountActivity>(
                AccountActivity.newIntent(context, account, "fingerprint-dashboard-generation")
            ).use { scenario ->
                val originalActivity = AtomicReference<AccountActivity>()
                waitUntil("rendered dashboard") {
                    var rendered = false
                    scenario.onActivity {
                        originalActivity.set(it)
                        rendered = it.findViewById<TextView>(R.id.dashboard_account_identity).text.toString() == account.name
                    }
                    rendered
                }
                scenario.onActivity { activity ->
                    val fingerprint = activity.findViewById<androidx.appcompat.widget.Toolbar>(R.id.toolbar)
                        .menu.findItem(R.id.account_show_fingerprint)
                    assertTrue(activity.onOptionsItemSelected(requireNotNull(fingerprint)))
                }
                waitUntil("fingerprint dialog") {
                    var shown = false
                    scenario.onActivity { activity ->
                        shown = (activity.supportFragmentManager.findFragmentByTag(FingerprintDialogFragment.TAG)
                            as? FingerprintDialogFragment)?.dialog?.isShowing == true
                    }
                    shown
                }
                InstrumentationRegistry.getInstrumentation().runOnMainSync {
                    originalActivity.get().recreate()
                }
                val recreatedActivity = AtomicReference<AccountActivity>()
                waitUntil("retained fingerprint dialog") {
                    var retained = false
                    InstrumentationRegistry.getInstrumentation().runOnMainSync {
                        val activity = (ActivityLifecycleMonitorRegistry.getInstance()
                            .getActivitiesInStage(Stage.PAUSED) +
                            ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED))
                            .filterIsInstance<AccountActivity>()
                            .firstOrNull { it !== originalActivity.get() }
                        if (activity != null) {
                            retained = (activity.supportFragmentManager
                                .findFragmentByTag(FingerprintDialogFragment.TAG)
                                as? FingerprintDialogFragment)?.dialog?.isShowing == true
                            if (retained) recreatedActivity.set(activity)
                        }
                    }
                    retained
                }
                InstrumentationRegistry.getInstrumentation().runOnMainSync {
                    val activity = recreatedActivity.get()
                    val fragment = activity.supportFragmentManager
                        .findFragmentByTag(FingerprintDialogFragment.TAG) as FingerprintDialogFragment
                    fragment.dialog!!.cancel()
                    assertFalse(activity.isFinishing)
                    assertEquals(account.name, activity.findViewById<TextView>(R.id.dashboard_account_identity).text.toString())
                }
                assertEquals(listOf(account to "fingerprint-dashboard-generation"), reads)
            }
        } finally {
            FingerprintDialogFragment.fingerprintProviderOverride = null
            AccountActivity.AccountInfoViewModel.accountLoaderOverride = null
            App.postLoginBootstrapSucceeded = previousBootstrap
            removeAccountAndWait(manager, account)
            ActiveAccountManager.clearActiveAccount(context)
        }
    }

    @Test
    fun collectionCreateLaunchRecreateAndBackPreserveExactRoute() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val account = addAccount(manager, "collection-create", "collection-create-generation")
        val state = fixture()
        runtimeFixtureOverride = exactFixture(account, "collection-create-generation", null,
            Constants.ETEBASE_TYPE_CALENDAR) { state }
        try {
            ActivityScenario.launch<CollectionActivity>(
                CollectionActivity.newCreateCollectionIntent(context, account, "collection-create-generation", Constants.ETEBASE_TYPE_CALENDAR)
            ).use { scenario ->
                scenario.recreate()
                scenario.onActivity { activity ->
                    val fragment = activity.supportFragmentManager.findFragmentById(R.id.fragment_container)!!
                    assertEquals("collection-create-generation", fragment.arguments!!.getString("collection.identity.creationId"))
                    activity.onBackPressedDispatcher.onBackPressed()
                }
                waitUntil("collection create cancel return") { scenario.state == Lifecycle.State.DESTROYED }
                assertEquals(Lifecycle.State.DESTROYED, scenario.state)
            }
        } finally {
            runtimeFixtureOverride = null
            removeAccountAndWait(manager, account)
        }
    }

    @Test
    fun invitationsLaunchRecreateAndBackKeepsExactGenerationRoute() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val account = addAccount(manager, "invitations", "invitations-generation")
        invitationsOverride = { emptyList() }
        try {
            ActivityScenario.launch<InvitationsActivity>(
                InvitationsActivity.newIntent(context, account, "invitations-generation")
            ).use { scenario ->
                scenario.recreate()
                scenario.onActivity { activity ->
                    assertEquals("invitations-generation", activity.intent.getStringExtra("creationId"))
                    activity.onBackPressedDispatcher.onBackPressed()
                }
                waitUntil("invitations cancel return") { scenario.state == Lifecycle.State.DESTROYED }
                assertEquals(Lifecycle.State.DESTROYED, scenario.state)
            }
        } finally {
            invitationsOverride = null
            removeAccountAndWait(manager, account)
        }
    }

    @Test
    fun exactGenerationRoutesLaunchRealActivitiesAndRejectReplacement() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val account = addAccount(manager, "routes", "route-generation")

        try {
            val info = CollectionInfo().apply {
                uid = "collection-uid"
                enumType = CollectionInfo.Type.CALENDAR
            }
            fun launchAndFinish(route: android.content.Intent) {
                ActivityScenario.launch<android.app.Activity>(route).use { scenario ->
                    InstrumentationRegistry.getInstrumentation().waitForIdleSync()
                    scenario.onActivity { it.finish() }
                    waitUntil("exact route finish") { scenario.state == Lifecycle.State.DESTROYED }
                    assertEquals(Lifecycle.State.DESTROYED, scenario.state)
                }
            }
            listOf(
                ChangeEncryptionPasswordActivity.newIntent(context, account, "route-generation"),
                ImportActivity.newIntent(context, account, "route-generation", info)
            ).forEach(::launchAndFinish)
        } finally {
            removeAccountAndWait(manager, account)
        }
    }

    @Test
    fun aboutHelpRemainsReadableAndSelectedAcrossRecreation() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        ActivityScenario.launch<AboutActivity>(android.content.Intent(context, AboutActivity::class.java)).use { scenario ->
            scenario.onActivity { activity -> activity.findViewById<androidx.viewpager.widget.ViewPager>(R.id.viewpager).currentItem = 1 }
            scenario.recreate()
            scenario.onActivity { activity ->
                assertEquals(1, activity.findViewById<androidx.viewpager.widget.ViewPager>(R.id.viewpager).currentItem)
                val tabs = activity.findViewById<TabLayout>(R.id.tabs)
                assertTrue(tabs.tabCount > 1)
                assertEquals(1, tabs.selectedTabPosition)
            }
        }
    }

    @Test
    fun staleSameNameGenerationRoutesFailClosedBeforeRendering() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val account = addAccount(manager, "stale-routes", "old-generation")
        val info = CollectionInfo().apply {
            uid = "collection-uid"
            enumType = CollectionInfo.Type.CALENDAR
        }
        val staleRoutes = listOf(
            ChangeEncryptionPasswordActivity.newIntent(context, account, "old-generation"),
            InvitationsActivity.newIntent(context, account, "old-generation"),
            CollectionActivity.newIntent(context, account, "old-generation", "collection-uid"),
            ImportActivity.newIntent(context, account, "old-generation", info)
        )
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, "replacement-generation"))

        try {
            staleRoutes.forEach { intent ->
                ActivityScenario.launch<android.app.Activity>(intent).use { scenario ->
                    InstrumentationRegistry.getInstrumentation().waitForIdleSync()
                    waitUntil("stale route rejected") { scenario.state == Lifecycle.State.DESTROYED }
                    assertEquals(Lifecycle.State.DESTROYED, scenario.state)
                }
            }
        } finally {
            removeAccountAndWait(manager, account)
        }
    }

    private fun fixture(uid: String = "ac41-uid", name: String = "AC41 calendar", members: List<RuntimeMember> = emptyList()) =
        RuntimeCollectionFixture(uid, Constants.ETEBASE_TYPE_CALENDAR, name, "AC41 description", 0xff336699.toInt(),
            com.etebase.client.CollectionAccessLevel.Admin, listOf("one", "two"), members)

    private fun exactFixture(
        account: Account,
        creationId: String,
        routeUid: String?,
        routeType: String?,
        fixture: () -> RuntimeCollectionFixture,
    ): (Context, Account, String, String?, String?) -> RuntimeCollectionFixture? =
        { _, actualAccount, actualCreationId, actualUid, actualType ->
            val current = fixture()
            assertEquals(account, actualAccount)
            assertEquals(creationId, actualCreationId)
            assertTrue("Unexpected collection UID $actualUid", actualUid == routeUid ||
                (routeUid == null && actualUid == current.uid))
            assertTrue("Unexpected collection type $actualType", actualType == routeType ||
                (routeType == null && actualType == current.type))
            current
        }

    private fun memberListView(activity: CollectionActivity): android.widget.ListView? =
        (activity.supportFragmentManager.findFragmentById(R.id.fragment_container)
            as? CollectionMembersFragment)
            ?.view
            ?.findViewById(android.R.id.list)

    @Test
    fun collectionExportCompletionReturnsToExactRenderedCollection() = withNativeStore("collection-export") { f ->
        f.book("Export calendar", emptyList(), Constants.ETEBASE_TYPE_CALENDAR)
        val account = requireNotNull(f.main)
        val uid = f.colUid
        val state = fixture().copy(uid = uid, name = "Export calendar", itemContents = emptyList())
        val cached = synchronized(f.cache) { f.cache.collectionGet(f.colMgr, uid) }
        val itemMgr = f.colMgr.getItemManager(cached.col)
        fun item(name: String, content: String) = itemMgr.create(com.etebase.client.ItemMetadata().apply {
            this.name = name
            mtime = 2_000L
        }, content)
        val live = listOf(item("live-first", "First live entry"), item("live-second", "Second live entry"))
        val tombstone = item("old-entry", "Deleted entry").also { it.delete() }
        synchronized(f.cache) {
            (live + tombstone).forEach { f.cache.itemSet(itemMgr, uid, it) }
        }

        val uri = android.net.Uri.parse("content://ac41/collection")
        val writes = java.util.concurrent.CopyOnWriteArrayList<List<String>>()
        val completion = AtomicInteger()
        val failures = AtomicInteger()
        val picker = AtomicInteger()
        // The route fixture keeps the display list unloaded. The export receives a real account holder
        // below and must read that holder's cache for every document result.
        runtimeFixtureOverride = exactFixture(account, f.generation, uid, null) { state }
        ViewCollectionFragment.collectionExportDocumentLauncherOverride = { _, intent, code ->
            assertEquals(6385, code)
            assertEquals(android.content.Intent.ACTION_CREATE_DOCUMENT, intent.action)
            assertTrue(intent.hasCategory(android.content.Intent.CATEGORY_OPENABLE))
            assertEquals("text/calendar", intent.type)
            assertTrue(requireNotNull(intent.getStringExtra(android.content.Intent.EXTRA_TITLE)).matches(Regex("Export-calendar-\\d{8}\\.ics")))
            picker.incrementAndGet()
        }
        ViewCollectionFragment.collectionExportOverride = { _, identity, type, contents, destination ->
            assertEquals(CollectionLifecycleIdentity.existing(account, f.generation, uid, state.type), identity)
            assertEquals(state.type, type)
            assertEquals(uri, destination)
            writes += contents.sorted()
            true
        }
        ViewCollectionFragment.collectionExportCompletionOverride = { completion.incrementAndGet() }
        ViewCollectionFragment.collectionExportFailureOverride = { failures.incrementAndGet() }
        try {
            ActivityScenario.launchActivityForResult<CollectionActivity>(
                CollectionActivity.newIntent(f.context, account, f.generation, uid),
            ).use { scenario ->
                fun fragment(a: CollectionActivity) =
                    a.supportFragmentManager.findFragmentById(R.id.fragment_container) as ViewCollectionFragment
                fun export(recreate: Boolean = false) {
                    scenario.onActivity { a ->
                        fragment(a).onOptionsItemSelected(MenuBuilder(a).add(0, R.id.on_export, 0, "Export"))
                    }
                    if (recreate) scenario.recreate()
                    scenario.onActivity { a ->
                        assertEquals(null, androidx.lifecycle.ViewModelProvider(a)[ItemsViewModel::class.java].value)
                        fragment(a).onActivityResult(6385, android.app.Activity.RESULT_OK, android.content.Intent().setData(uri))
                    }
                }

                waitUntil("fixture view") {
                    var visible = false
                    scenario.onActivity { a -> visible = a.supportFragmentManager.findFragmentById(R.id.fragment_container) is ViewCollectionFragment }
                    visible
                }
                export()
                waitUntil("missing holder export failure") { failures.get() == 1 }
                assertTrue(writes.isEmpty())
                assertEquals(0, completion.get())

                scenario.onActivity { a ->
                    androidx.lifecycle.ViewModelProvider(a)[AccountViewModel::class.java].loadAccount(a, account, f.generation)
                }
                waitUntil("real account holder") {
                    var available = false
                    scenario.onActivity { a -> available = androidx.lifecycle.ViewModelProvider(a)[AccountViewModel::class.java].value != null }
                    available
                }
                export(recreate = true)
                waitUntil("cached export") { completion.get() == 1 }
                assertEquals(listOf(listOf("First live entry", "Second live entry")), writes.toList())

                synchronized(f.cache) { live.forEach { f.cache.itemUnset(itemMgr, uid, it.uid) } }
                export()
                waitUntil("empty export") { completion.get() == 2 }
                assertEquals(emptyList<String>(), writes.last())

                val unreadable = item("unreadable", "Unreadable live entry").also {
                    // A numeric name cannot be decoded by the typed Etebase metadata reader.
                    it.setMetaRaw(TestMsgPack.encode(linkedMapOf("name" to 7L, "mtime" to 100L)))
                }
                synchronized(f.cache) {
                    f.cache.itemSet(itemMgr, uid, unreadable)
                    var skipped = 0
                    assertTrue(f.cache.decodableItemList(itemMgr, uid) { _, _ -> skipped++ }.isEmpty())
                    assertEquals(1, skipped)
                }
                export()
                waitUntil("unreadable live cache export failure") { failures.get() == 2 }
                synchronized(f.cache) { f.cache.collectionUnset(f.colMgr, uid) }
                export()
                waitUntil("missing collection export failure") { failures.get() == 3 }
                assertEquals(5, picker.get())
                assertEquals(2, writes.size)
                assertEquals(2, completion.get())

                scenario.onActivity {
                    assertEquals(Lifecycle.State.RESUMED, it.lifecycle.currentState)
                    assertEquals(state.name, it.findViewById<TextView>(R.id.display_name).text.toString())
                    it.onBackPressedDispatcher.onBackPressed()
                }
                waitUntil("collection export return") { scenario.state == Lifecycle.State.DESTROYED }
                assertEquals(android.app.Activity.RESULT_CANCELED, scenario.result.resultCode)
            }
        } finally {
            ViewCollectionFragment.collectionExportCompletionOverride = null
            ViewCollectionFragment.collectionExportFailureOverride = null
            ViewCollectionFragment.collectionExportOverride = null
            ViewCollectionFragment.collectionExportDocumentLauncherOverride = null
            runtimeFixtureOverride = null
        }
    }

    /**
     * A notebook on the generic collection screen shows its header but no heading, count or item list: they read
     * the cache without the Notes overlay, so they would show the server's text where the device has newer local
     * text. The menu offers neither import nor export, as before. Both hold again after a recreation.
     */
    @Test
    fun aNotebookOnTheCollectionScreenShowsNoItemListOrCount() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val account = addAccount(manager, "notes-collection-view", "notes-collection-view-generation")
        val state = RuntimeCollectionFixture("notebook-uid", Constants.ETEBASE_TYPE_NOTES, "Handrun notebook", "Notebook description",
            0xff996633.toInt(), com.etebase.client.CollectionAccessLevel.Admin, listOf("one", "two", "three"), emptyList())
        runtimeFixtureOverride = exactFixture(account, "notes-collection-view-generation", state.uid, null) { state }
        fun assertNoItems(activity: CollectionActivity) {
            assertEquals(state.name, activity.findViewById<TextView>(R.id.display_name).text.toString())
            assertEquals(state.description, activity.findViewById<TextView>(R.id.description).text.toString())
            for ((what, id) in listOf("heading" to R.id.recent_activity_title, "count row" to R.id.stats_row, "count" to R.id.stats,
                    "progress" to R.id.progressBar, "item list" to R.id.list_entries_container)) {
                assertEquals("no $what for a notebook", View.GONE, activity.findViewById<View>(id).visibility)
            }
            val fragment = activity.supportFragmentManager.findFragmentById(R.id.fragment_container) as ViewCollectionFragment
            val menu = MenuBuilder(activity)
            activity.menuInflater.inflate(R.menu.fragment_view_collection, menu)
            fragment.onPrepareOptionsMenu(menu)
            assertFalse("no import for a notebook", menu.findItem(R.id.on_import).isVisible)
            assertFalse("no export for a notebook", menu.findItem(R.id.on_export).isVisible)
        }
        try {
            ActivityScenario.launchActivityForResult<CollectionActivity>(
                CollectionActivity.newIntent(context, account, "notes-collection-view-generation", state.uid)).use { s ->
                waitUntil("notebook view") {
                    var ok = false
                    s.onActivity { ok = it.findViewById<TextView>(R.id.display_name)?.text?.toString() == state.name }
                    ok
                }
                s.onActivity { assertNoItems(it) }
                s.recreate()
                waitUntil("notebook view after recreation") {
                    var ok = false
                    s.onActivity { ok = it.findViewById<TextView>(R.id.display_name)?.text?.toString() == state.name }
                    ok
                }
                s.onActivity { assertNoItems(it) }
            }
        } finally {
            runtimeFixtureOverride = null
            removeAccountAndWait(manager, account)
        }
    }

    @Test
    fun collectionViewRendersRecreatesAndReturnsForExactCollection() {
        val context=InstrumentationRegistry.getInstrumentation().targetContext; val manager=AccountManager.get(context); val account=addAccount(manager,"ac41-view","ac41-view-generation"); val state=fixture()
        runtimeFixtureOverride=exactFixture(account,"ac41-view-generation",state.uid,null) { state }
        try { ActivityScenario.launchActivityForResult<CollectionActivity>(CollectionActivity.newIntent(context,account,"ac41-view-generation",state.uid)).use { s -> waitUntil("view") { var ok=false;s.onActivity { ok=it.findViewById<TextView>(R.id.display_name).text.toString()==state.name && it.findViewById<TextView>(R.id.owner).visibility==View.GONE && it.findViewById<TextView>(R.id.stats).text.toString()==it.resources.getQuantityString(R.plurals.collection_recent_activity_items,2,2) };ok };s.recreate();s.onActivity { val f=it.supportFragmentManager.findFragmentById(R.id.fragment_container) as ViewCollectionFragment;assertEquals(account,f.arguments!!.getParcelable("collection.identity.account"));assertEquals("ac41-view-generation",f.arguments!!.getString("collection.identity.creationId"));assertEquals(state.uid,f.arguments!!.getString("collection.identity.uid"));assertEquals(state.type,f.arguments!!.getString("collection.identity.type"));assertEquals(state.description,it.findViewById<TextView>(R.id.description).text.toString());it.onBackPressedDispatcher.onBackPressed() };waitUntil("collection view return") { s.state == Lifecycle.State.DESTROYED };assertEquals(Lifecycle.State.DESTROYED,s.state);assertEquals(android.app.Activity.RESULT_CANCELED,s.result.resultCode) }} finally { runtimeFixtureOverride=null;removeAccountAndWait(manager,account) }
    }

    /**
     * Contacts recovery over real Etebase objects in the account's real cache (made against the
     * in-process stand-in server) and a real local address book in the contacts provider.
     */
    @Test
    fun contactsRecoveryListsOnlyDeletedConfirmsRestoreAndKeepsSiblingHistory() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val generation = "contacts-recovery-generation"
        val fake = io.silentsuite.sync.notes.FakeEtebaseServer()
        val client = com.etebase.client.Client.create(okhttp3.OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl)
        val session = com.etebase.client.Account.signup(client,
            com.etebase.client.User("contacts-recovery-${System.nanoTime()}", "contacts-recovery@example.invalid"),
            "stand-in-server-only").save(null)
        val colMgr = com.etebase.client.Account.restore(client, session, null).collectionManager
        val account = addAccount(manager, "contacts-recovery", generation)
        val contacts = android.provider.ContactsContract.AUTHORITY
        val children = mutableListOf<Account>()
        try {
            listOf(App.addressBooksAuthority, android.provider.CalendarContract.AUTHORITY).forEach {
                android.content.ContentResolver.setIsSyncable(account, it, 0)
            }
            AccountSettings.setUserData(manager, account, java.net.URI(fake.baseUrl), account.name)
            check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, generation))
            AccountSettings(context, account).etebaseSession = session
            val cache = io.silentsuite.sync.EtebaseLocalCache.getInstance(context, account.name)
            fun vcard(uid: String, name: String) = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:$uid\r\nFN:$name\r\nEND:VCARD\r\n"
            /** One live and one deleted entry, uploaded, then cached the way a sync caches them. */
            fun collection(type: String, name: String, live: String, deleted: String, readOnly: Boolean = false): String {
                val created = colMgr.create(type, com.etebase.client.ItemMetadata().apply { this.name = name }, "")
                colMgr.upload(created)
                val itemMgr = colMgr.getItemManager(created)
                val kept = itemMgr.create(com.etebase.client.ItemMetadata().apply { this.name = "kept"; mtime = 2_000L }, live)
                val gone = itemMgr.create(com.etebase.client.ItemMetadata().apply { this.name = "gone"; mtime = 1_000L }, deleted)
                itemMgr.batch(arrayOf(kept, gone))
                gone.delete()
                itemMgr.batch(arrayOf(gone))
                if (readOnly) fake.setAccessLevel(created.uid, 0L)
                val current = colMgr.fetch(created.uid)
                synchronized(cache) {
                    cache.collectionSet(colMgr, current)
                    listOf(kept, gone).forEach { cache.itemSet(colMgr.getItemManager(current), current.uid, it) }
                }
                return current.uid
            }
            val book = collection(Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Recovery contacts",
                vcard("kept-contact", "Kept Person"), vcard("deleted-contact", "Deleted Person"))
            val sharedBook = collection(Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Shared contacts",
                vcard("shared-kept", "Shared Kept"), vcard("shared-deleted", "Shared Deleted"), readOnly = true)
            val malformed = "Unreadable contact fixture\r\n  Raw text stays as written.\r\n"
            val unreadableBook = collection(Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Unreadable contact",
                vcard("other-contact", "Other Person"), malformed)
            val siblings = mapOf(
                Constants.ETEBASE_TYPE_CALENDAR to collection(Constants.ETEBASE_TYPE_CALENDAR, "Recovery calendar",
                    "BEGIN:VCALENDAR\r\nSUMMARY:Kept event\r\nEND:VCALENDAR\r\n", "BEGIN:VCALENDAR\r\nSUMMARY:Gone event\r\nEND:VCALENDAR\r\n"),
                Constants.ETEBASE_TYPE_TASKS to collection(Constants.ETEBASE_TYPE_TASKS, "Recovery tasks",
                    "BEGIN:VCALENDAR\r\nSUMMARY:Kept task\r\nEND:VCALENDAR\r\n", "BEGIN:VCALENDAR\r\nSUMMARY:Gone task\r\nEND:VCALENDAR\r\n"),
                Constants.ETEBASE_TYPE_NOTES to collection(Constants.ETEBASE_TYPE_NOTES, "Recovery notes", "Kept note", "Gone note")
            )
            val provider = context.contentResolver.acquireContentProviderClient(contacts)!!
            val childOf = try {
                listOf(book, sharedBook, unreadableBook).associateWith { uid ->
                    val cached = cache.collectionGet(colMgr, uid)
                    io.silentsuite.sync.resource.LocalAddressBook.create(context, provider, account, cached)
                    Account(io.silentsuite.sync.resource.LocalAddressBook.accountName(account, cached), App.addressBookAccountType).also {
                        children += it
                        android.content.ContentResolver.setSyncAutomatically(it, contacts, false)
                        android.content.ContentResolver.setIsSyncable(it, contacts, 0)
                    }
                }
            } finally { provider.release() }
            fun dirtyFlags(child: Account): List<Int> = context.contentResolver.query(
                android.provider.ContactsContract.RawContacts.CONTENT_URI,
                arrayOf(android.provider.ContactsContract.RawContacts.DIRTY),
                "${android.provider.ContactsContract.RawContacts.ACCOUNT_NAME}=? AND " +
                    "${android.provider.ContactsContract.RawContacts.ACCOUNT_TYPE}=? AND " +
                    "${android.provider.ContactsContract.RawContacts.DELETED}=0",
                arrayOf(child.name, child.type), null)!!.use { cursor ->
                generateSequence { if (cursor.moveToNext()) cursor.getInt(0) else null }.toList()
            }
            fun shownItems(activity: CollectionActivity) =
                androidx.lifecycle.ViewModelProvider(activity)[ItemsViewModel::class.java].value

            // The ordinary screen leaves the deleted contact out; calendars and tasks keep theirs. A notebook shows no
            // item list or count at all, over the real cache: no load is started for it, since the list would read the
            // cache without the Notes overlay. Loads are counted as they are started, on the main thread before the
            // header shows, so the count is final once the header is there; the other collections are the control.
            val loads = java.util.concurrent.CopyOnWriteArrayList<String>()
            ItemsViewModel.loadsForTesting = { loads += it }
            try {
            ActivityScenario.launch<CollectionActivity>(CollectionActivity.newIntent(context, account, generation,
                siblings.getValue(Constants.ETEBASE_TYPE_NOTES))).use { s ->
                waitUntil("the notebook's header") {
                    var ok = false
                    s.onActivity { a -> ok = a.findViewById<TextView>(R.id.display_name)?.text?.toString() == "Recovery notes" }
                    ok
                }
                s.onActivity { a ->
                    assertEquals("no load is started for a notebook", emptyList<String>(), loads.toList())
                    assertEquals("no item is loaded for a notebook", null, shownItems(a))
                    for (id in listOf(R.id.recent_activity_title, R.id.stats_row, R.id.stats, R.id.progressBar, R.id.list_entries_container)) {
                        assertEquals(a.resources.getResourceEntryName(id), View.GONE, a.findViewById<View>(id).visibility)
                    }
                }
            }
            (mapOf(Constants.ETEBASE_TYPE_ADDRESS_BOOK to book) + siblings.filterKeys { it != Constants.ETEBASE_TYPE_NOTES }).forEach { (type, uid) ->
                ActivityScenario.launch<CollectionActivity>(CollectionActivity.newIntent(context, account, generation, uid)).use { s ->
                    val expected = if (type == Constants.ETEBASE_TYPE_ADDRESS_BOOK) 1 else 2
                    waitUntil("ordinary list of $type") {
                        var ok = false
                        s.onActivity { a ->
                            ok = shownItems(a)?.size == expected && a.findViewById<TextView>(R.id.stats).text.toString() ==
                                a.resources.getQuantityString(R.plurals.collection_recent_activity_items, expected, expected)
                        }
                        ok
                    }
                    s.onActivity { a ->
                        val items = shownItems(a)!!
                        assertEquals(type, if (type == Constants.ETEBASE_TYPE_ADDRESS_BOOK) 0 else 1, items.count { it.item.isDeleted })
                        if (type == Constants.ETEBASE_TYPE_ADDRESS_BOOK) assertTrue(items.single().content.contains("Kept Person"))
                    }
                }
                assertTrue("a load was started for $type", uid in loads)
            }
            } finally {
                ItemsViewModel.loadsForTesting = null
            }
            // The recovery route is for address books only.
            ActivityScenario.launch<CollectionActivity>(CollectionActivity.newRecoveryIntent(context, account, generation,
                siblings.getValue(Constants.ETEBASE_TYPE_CALENDAR))).use { s ->
                waitUntil("calendar recovery route to close") { s.state == Lifecycle.State.DESTROYED }
            }

            fun itemScreen(a: CollectionActivity) =
                a.supportFragmentManager.findFragmentById(R.id.fragment_container) as? CollectionItemFragment
            fun restoreMenuItem(a: CollectionActivity): android.view.MenuItem {
                val menu = MenuBuilder(a)
                itemScreen(a)!!.onCreateOptionsMenu(menu, a.menuInflater)
                return menu.findItem(R.id.on_restore_item)
            }
            /** The Main tab of the current item screen, once it shows [name] in its own attached view. */
            fun renderedContact(a: CollectionActivity, name: String): PrettyFragment? {
                val screen = itemScreen(a) ?: return null
                if (screen.view?.findViewById<androidx.viewpager.widget.ViewPager>(R.id.viewpager)?.adapter?.count != 3) return null
                val main = screen.childFragmentManager.fragments.filterIsInstance<PrettyFragment>().singleOrNull() ?: return null
                val shown = main.view?.takeIf { main.isAdded && it.isAttachedToWindow } ?: return null
                val rendered = shown.findViewById<TextView>(R.id.display_name).text.toString() == name &&
                    shown.findViewById<View>(R.id.content_container).visibility == View.VISIBLE &&
                    shown.findViewById<View>(R.id.loading_msg).visibility == View.GONE
                return main.takeIf { rendered }
            }
            fun awaitItemScreen(s: ActivityScenario<CollectionActivity>, name: String) = waitUntil("deleted contact $name shown") {
                var ok = false
                s.onActivity { a -> ok = renderedContact(a, name) != null }
                ok
            }
            fun openDeletedContact(uid: String, name: String? = null): ActivityScenario<CollectionActivity> {
                val s = ActivityScenario.launch<CollectionActivity>(CollectionActivity.newRecoveryIntent(context, account, generation, uid))
                waitUntil("recovery list of $uid") {
                    var ok = false
                    s.onActivity { a ->
                        val list = a.supportFragmentManager.findFragmentById(R.id.fragment_container) as? ListEntriesFragment
                        ok = list?.listAdapter?.count == 1
                    }
                    ok
                }
                s.onActivity { a ->
                    val list = a.supportFragmentManager.findFragmentById(R.id.fragment_container) as ListEntriesFragment
                    assertTrue("the recovery list shows only the deleted contact",
                        (list.listAdapter!!.getItem(0) as io.silentsuite.sync.CachedItem).item.isDeleted)
                    list.onItemClick(list.listView, list.listView, 0, 0L)
                }
                if (name != null) awaitItemScreen(s, name)
                return s
            }
            fun dialogButton(id: Int) = onView(androidx.test.espresso.matcher.ViewMatchers.withId(id)).inRoot(isDialog())
            // The Restore confirmation tests action completion, not touch injection: activate its
            // actual button and witness that the listener ran and closed this exact confirmation.
            fun answerRestoreConfirmation(id: Int, label: String) = dialogButton(id)
                .perform(object : androidx.test.espresso.ViewAction {
                    override fun getConstraints(): org.hamcrest.Matcher<View> = isDisplayed()
                    override fun getDescription() = "activate the real contact Restore confirmation button $id"
                    override fun perform(controller: androidx.test.espresso.UiController, view: View) {
                        val confirmation = requireNotNull(view.rootView.findViewById<TextView>(android.R.id.message))
                        assertEquals(context.getString(R.string.contact_restore_confirm_body), confirmation.text.toString())
                        assertEquals(id, view.id)
                        assertEquals(label, (view as TextView).text.toString())
                        assertTrue("Restore confirmation button must be enabled", view.isEnabled)
                        assertTrue("Restore confirmation button must handle the click", view.performClick())
                        controller.loopMainThreadUntilIdle()
                        assertFalse("the Restore confirmation must be closed by its listener", confirmation.isAttachedToWindow)
                    }
                })
            val restoreLabel = context.getString(R.string.journal_item_restore_action)
            val cancelLabel = context.getString(android.R.string.cancel)
            val child = childOf.getValue(book)

            openDeletedContact(unreadableBook).use { s ->
                fun awaitUnreadable() = waitUntil("unreadable contact error") {
                    var shown = false
                    s.onActivity { a ->
                        val pretty = itemScreen(a)?.childFragmentManager?.fragments
                            ?.filterIsInstance<PrettyFragment>()?.singleOrNull()?.view
                        val error = pretty?.findViewById<TextView>(R.id.journal_item_loading_text)
                        shown = error?.isShown == true && error.text.toString() == a.getString(R.string.journal_item_unreadable)
                        if (shown && pretty != null) {
                            assertEquals(View.GONE, pretty.findViewById<View>(R.id.event_info_progress_bar).visibility)
                            assertEquals(View.GONE, pretty.findViewById<View>(R.id.content_container).visibility)
                        }
                    }
                    shown
                }
                fun assertRawText() {
                    s.onActivity { a ->
                        itemScreen(a)!!.requireView().findViewById<androidx.viewpager.widget.ViewPager>(R.id.viewpager)
                            .setCurrentItem(1, false)
                    }
                    waitUntil("unchanged text in Raw") {
                        var shown = false
                        s.onActivity { a ->
                            val raw = itemScreen(a)?.childFragmentManager?.fragments
                                ?.filterIsInstance<TextFragment>()?.singleOrNull()?.view
                            shown = raw?.findViewById<TextView>(R.id.content)?.text?.toString() == malformed
                        }
                        shown
                    }
                }
                awaitUnreadable()
                // Recreate from Main before opening Raw, which also loads the adjacent Revisions tab.
                s.recreate()
                awaitUnreadable()
                assertRawText()
                s.onActivity { a -> itemScreen(a)!!.onOptionsItemSelected(restoreMenuItem(a)) }
                answerRestoreConfirmation(android.R.id.button1, restoreLabel)
                onView(withText(R.string.journal_item_restore_unreadable)).inRoot(isDialog()).check(matches(isDisplayed()))
                onView(withText(R.string.journal_item_restore_dialog_body))
                    .check(androidx.test.espresso.assertion.ViewAssertions.doesNotExist())
                dialogButton(android.R.id.button1).perform(click())
                s.onActivity { a -> assertTrue(itemScreen(a)?.isAdded == true) }
                assertEquals(emptyList<Int>(), dirtyFlags(childOf.getValue(unreadableBook)))
                assertEquals(emptyList<Int>(), dirtyFlags(child))
            }

            openDeletedContact(book, "Deleted Person").use { s ->
                // A rotation keeps the opened contact shown and usable, with its exact identity and
                // Restore; the Main tab is rebuilt in a new view rather than reusing the old one.
                var beforeRotation: PrettyFragment? = null
                s.onActivity { a -> beforeRotation = renderedContact(a, "Deleted Person") }
                assertTrue("the deleted contact is shown before rotation", beforeRotation != null)
                s.recreate()
                awaitItemScreen(s, "Deleted Person")
                s.onActivity { a ->
                    assertTrue(renderedContact(a, "Deleted Person") !== beforeRotation)
                    assertFalse(beforeRotation!!.isAdded)
                }
                s.onActivity { a ->
                    val identity = CollectionLifecycleIdentity.from(itemScreen(a)!!.arguments)!!
                    assertEquals(CollectionLifecycleIdentity.existing(account, generation, book, Constants.ETEBASE_TYPE_ADDRESS_BOOK), identity)
                    assertTrue(restoreMenuItem(a).isVisible)
                }

                // Cancelling the confirmation writes nothing.
                s.onActivity { a -> itemScreen(a)!!.onOptionsItemSelected(restoreMenuItem(a)) }
                onView(withText(R.string.contact_restore_confirm_body)).inRoot(isDialog()).check(matches(isDisplayed()))
                answerRestoreConfirmation(android.R.id.button2, cancelLabel)
                assertEquals(emptyList<Int>(), dirtyFlags(child))

                // A generation replaced while the confirmation is open gets nothing written.
                s.onActivity { a -> itemScreen(a)!!.onOptionsItemSelected(restoreMenuItem(a)) }
                onView(withText(R.string.contact_restore_confirm_body)).inRoot(isDialog()).check(matches(isDisplayed()))
                check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, "contacts-recovery-replaced"))
                answerRestoreConfirmation(android.R.id.button1, restoreLabel)
                assertEquals(emptyList<Int>(), dirtyFlags(child))
                check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, generation))

                // With the parent generation current again, a child address book that records a
                // previous owner generation, or no owner, is never the destination.
                val ownerKey = io.silentsuite.sync.resource.LocalAddressBook.USER_DATA_MAIN_ACCOUNT_IDENTITY
                val statusStore = io.silentsuite.sync.syncadapter.SyncStatusStore(context)
                val currentOwner = manager.getUserData(child, ownerKey)
                assertEquals(statusStore.identity(account, generation).storageKey, currentOwner)
                try {
                    listOf(statusStore.identity(account, "contacts-recovery-previous").storageKey, null).forEach { staleOwner ->
                        manager.setUserData(child, ownerKey, staleOwner)
                        s.onActivity { a -> itemScreen(a)!!.onOptionsItemSelected(restoreMenuItem(a)) }
                        onView(withText(R.string.contact_restore_confirm_body)).inRoot(isDialog()).check(matches(isDisplayed()))
                        answerRestoreConfirmation(android.R.id.button1, restoreLabel)
                        onView(withText(R.string.journal_item_restore_dialog_body))
                            .check(androidx.test.espresso.assertion.ViewAssertions.doesNotExist())
                        assertEquals("owner $staleOwner", emptyList<Int>(), dirtyFlags(child))
                    }
                } finally {
                    manager.setUserData(child, ownerKey, currentOwner)
                }
                assertEquals(currentOwner, manager.getUserData(child, ownerKey))

                // Confirming writes the contact into its exact address book, marked for upload.
                s.onActivity { a -> itemScreen(a)!!.onOptionsItemSelected(restoreMenuItem(a)) }
                onView(withText(R.string.contact_restore_confirm_body)).inRoot(isDialog()).check(matches(isDisplayed()))
                assertEquals("restore needs confirmation", emptyList<Int>(), dirtyFlags(child))
                answerRestoreConfirmation(android.R.id.button1, restoreLabel)
                onView(withText(R.string.journal_item_restore_dialog_body)).inRoot(isDialog()).check(matches(isDisplayed()))
                dialogButton(android.R.id.button1).perform(click())
                assertEquals(listOf(1), dirtyFlags(child))
                assertEquals(emptyList<Int>(), dirtyFlags(childOf.getValue(sharedBook)))
                val restoredNames = context.contentResolver.query(
                    android.provider.ContactsContract.Data.CONTENT_URI,
                    arrayOf(android.provider.ContactsContract.CommonDataKinds.StructuredName.DISPLAY_NAME),
                    "${android.provider.ContactsContract.Data.MIMETYPE}=? AND " +
                        "${android.provider.ContactsContract.RawContacts.ACCOUNT_NAME}=? AND " +
                        "${android.provider.ContactsContract.RawContacts.ACCOUNT_TYPE}=?",
                    arrayOf(android.provider.ContactsContract.CommonDataKinds.StructuredName.CONTENT_ITEM_TYPE, child.name, child.type),
                    null)!!.use { cursor -> generateSequence { if (cursor.moveToNext()) cursor.getString(0) else null }.toList() }
                assertEquals("the restored contact is the deleted one", listOf("Deleted Person"), restoredNames)
            }

            // A read-only address book offers no Restore and its operation refuses the write.
            openDeletedContact(sharedBook, "Shared Deleted").use { s ->
                s.onActivity { a ->
                    assertFalse(restoreMenuItem(a).isVisible)
                    itemScreen(a)!!.restoreItem(androidx.lifecycle.ViewModelProvider(a)[AccountViewModel::class.java].value!!)
                }
                onView(withText(R.string.contact_restore_read_only)).inRoot(isDialog()).check(matches(isDisplayed()))
                dialogButton(android.R.id.button1).perform(click())
            }
            val sharedIdentity = CollectionLifecycleIdentity.existing(account, generation, sharedBook, Constants.ETEBASE_TYPE_ADDRESS_BOOK)
            assertFalse(CollectionItemFragment.restoreContact(context, sharedIdentity,
                cache.collectionGet(colMgr, sharedBook), vcard("shared-deleted", "Shared Deleted")))
            assertEquals(emptyList<Int>(), dirtyFlags(childOf.getValue(sharedBook)))
            // The local address book's own read-only mark is checked at the write as well.
            val bookIdentity = CollectionLifecycleIdentity.existing(account, generation, book, Constants.ETEBASE_TYPE_ADDRESS_BOOK)
            io.silentsuite.sync.resource.LocalAddressBook(context, child, null).readOnly = true
            assertFalse(CollectionItemFragment.restoreContact(context, bookIdentity,
                cache.collectionGet(colMgr, book), vcard("second-contact", "Second Person")))
            assertEquals(listOf(1), dirtyFlags(child))
        } finally {
            children.forEach { removeAccountAndWait(manager, it) }
            removeAccountAndWait(manager, account)
            io.silentsuite.sync.EtebaseLocalCache.clearUserCache(context, account.name)
        }
    }

    /**
     * For a calendar, a task list, an address book and a notebook in turn: a collection delete whose upload
     * fails, then a rename and Save on the same edit screen, then a delete that goes through, over the real
     * Etebase binding against the in-process stand-in server and the account's real cache. Each kind gets its
     * own collection and screen, and only that collection's uploads are counted or dropped. A kind that fails
     * is recorded under its name and the next kind still runs, so one run shows every kind that fails.
     */
    @Test
    fun collectionSaveAfterAFailedDeleteRenamesAndKeepsEachKindOfCollection() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val generation = "delete-then-save-generation"
        val fake = io.silentsuite.sync.notes.FakeEtebaseServer()
        val client = com.etebase.client.Client.create(
            okhttp3.OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl)
        val session = com.etebase.client.Account.signup(client,
            com.etebase.client.User("delete-then-save-${System.nanoTime()}", "delete-then-save@example.invalid"),
            "stand-in-server-only").save(null)
        val colMgr = com.etebase.client.Account.restore(client, session, null).collectionManager
        val account = addAccount(manager, "delete-then-save", generation)
        io.silentsuite.sync.HttpClient.testInterceptor = fake
        io.silentsuite.sync.syncadapter.requestSyncDispatchOverride = { _, _, _ -> }
        try {
            (at.bitfire.ical4android.TaskProvider.TASK_PROVIDERS.map { it.authority } +
                listOf(android.provider.CalendarContract.AUTHORITY, App.addressBooksAuthority)).forEach {
                android.content.ContentResolver.setIsSyncable(account, it, 0)
            }
            AccountSettings.setUserData(manager, account, java.net.URI(fake.baseUrl), account.name)
            check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, generation))
            AccountSettings(context, account).etebaseSession = session
            // Notes stays off, so the requestSync after a notebook's Save or delete starts no Notes run.
            assertFalse("Notes is off", AccountSettings.notesEnabled(manager, account))
            val cache = io.silentsuite.sync.EtebaseLocalCache.getInstance(context, account.name)
            fun screen(a: CollectionActivity) = a.supportFragmentManager.findFragmentById(R.id.fragment_container)
            fun showing(s: ActivityScenario<CollectionActivity>, type: Class<*>): Boolean {
                var shown = false
                s.onActivity { shown = type.isInstance(screen(it)) }
                return shown
            }
            fun select(s: ActivityScenario<CollectionActivity>, id: Int) = s.onActivity {
                val item = MenuBuilder(it).add(0, id, 0, "")
                when (val shown = screen(it)) {
                    is ViewCollectionFragment -> shown.onOptionsItemSelected(item)
                    is EditCollectionFragment -> shown.onOptionsItemSelected(item)
                    else -> throw AssertionError("menu item $id with ${shown?.javaClass?.simpleName} shown")
                }
            }
            fun dialogShown(title: Int) =
                runCatching { onView(withText(title)).inRoot(isDialog()).check(matches(isDisplayed())) }.isSuccess
            fun dialogButton(id: Int) =
                onView(androidx.test.espresso.matcher.ViewMatchers.withId(id)).inRoot(isDialog())
            // The delete confirmation tests action completion, not touch injection: activate its actual
            // Yes button and witness that the listener ran and closed the confirmation for [name].
            fun answerDeleteConfirmation(name: String) = dialogButton(android.R.id.button1)
                .perform(object : androidx.test.espresso.ViewAction {
                    override fun getConstraints(): org.hamcrest.Matcher<View> = isDisplayed()
                    override fun getDescription() = "activate the real collection delete confirmation Yes button"
                    override fun perform(controller: androidx.test.espresso.UiController, view: View) {
                        val confirmation = requireNotNull(view.rootView.findViewById<TextView>(android.R.id.message))
                        assertEquals(context.getString(R.string.delete_collection_confirm_warning, name),
                            confirmation.text.toString())
                        assertEquals(context.getString(android.R.string.yes), (view as TextView).text.toString())
                        assertTrue("Delete confirmation button must be enabled", view.isEnabled)
                        assertTrue("Delete confirmation button must handle the click", view.performClick())
                        controller.loopMainThreadUntilIdle()
                        assertFalse("the delete confirmation must be closed by its listener", confirmation.isAttachedToWindow)
                    }
                })

            /** One kind of collection; [color] is null for the address book, whose edit screen has no color. */
            class Kind(val label: String, val type: String, val color: String?)

            fun deleteFailsThenSave(kind: Kind) {
                val original = "Delete then save ${kind.label}"
                val created = colMgr.create(kind.type, com.etebase.client.ItemMetadata().apply {
                    name = original
                    kind.color?.let { color = it }
                }, "")
                colMgr.upload(created)
                val uid = created.uid
                synchronized(cache) { cache.collectionSet(colMgr, colMgr.fetch(uid)) }
                val renamed = "Renamed ${kind.label} after a failed delete"
                // This collection's uploads only, so an answer a failed kind left unused never reaches the next kind.
                val uploadPath = Regex("collection/${Regex.escape(uid)}/item/(batch|transaction)/")
                fun uploads() = fake.requests.count { it.startsWith("POST ") && uploadPath.containsMatchIn(it) }

                val intent = CollectionActivity.newIntent(context, account, generation, uid)
                ActivityScenario.launch<CollectionActivity>(intent).use { s ->
                    waitUntil("collection view") { showing(s, ViewCollectionFragment::class.java) }
                    s.onActivity {
                        val loaded = androidx.lifecycle.ViewModelProvider(it)[CollectionViewModel::class.java].value
                        assertEquals("the kind on the screen", kind.type, loaded?.collectionType)
                    }
                    select(s, R.id.on_edit)
                    waitUntil("edit screen") { showing(s, EditCollectionFragment::class.java) }

                    // Delete, confirm with the upload dropped once: the error shows and the server copy is untouched.
                    val before = uploads()
                    fake.answer("POST", uploadPath, null)
                    select(s, R.id.on_delete)
                    waitUntil("delete confirmation") { dialogShown(R.string.delete_collection_confirm_title) }
                    answerDeleteConfirmation(original)
                    waitUntil("the delete upload", 20_000) { uploads() > before }
                    waitUntil("delete error", 20_000) { dialogShown(R.string.exception) }
                    assertEquals("one delete upload was tried", before + 1, uploads())
                    assertFalse("the failed delete deleted nothing on the server", colMgr.fetch(uid).isDeleted)
                    activateDialogButton(android.R.id.button1)
                    onView(withText(R.string.exception)).check(androidx.test.espresso.assertion.ViewAssertions.doesNotExist())

                    // The edit screen stays; rename and Save.
                    assertTrue("the edit screen stays", showing(s, EditCollectionFragment::class.java))
                    s.onActivity { it.findViewById<android.widget.EditText>(R.id.display_name).setText(renamed) }
                    select(s, R.id.on_save)
                    waitUntil("collection view after Save", 20_000) { showing(s, ViewCollectionFragment::class.java) }
                    assertEquals("the Save made one more upload", before + 2, uploads())
                    val onServer = colMgr.fetch(uid)
                    assertFalse("the Save after a failed delete deleted the collection on the server",
                        onServer.isDeleted)
                    assertEquals("the new name on the server", renamed, onServer.meta.name)
                    if (kind.color != null) assertEquals("the color on the server", kind.color, onServer.meta.color)
                    else assertTrue("no color on the server", onServer.meta.color.isNullOrEmpty())
                    assertFalse("the cache marks the collection deleted",
                        synchronized(cache) { cache.collectionGet(colMgr, uid) }.col.isDeleted)

                    // A delete that goes through still deletes it, and closes the screen.
                    select(s, R.id.on_edit)
                    waitUntil("edit screen again") { showing(s, EditCollectionFragment::class.java) }
                    select(s, R.id.on_delete)
                    waitUntil("delete confirmation again") { dialogShown(R.string.delete_collection_confirm_title) }
                    answerDeleteConfirmation(renamed)
                    waitUntil("the delete upload again", 20_000) { uploads() > before + 2 }
                    waitUntil("the screen to close after the delete", 20_000) { s.state == Lifecycle.State.DESTROYED }
                    assertEquals("the delete made one more upload", before + 3, uploads())
                }
                assertTrue("the delete reached the server", colMgr.fetch(uid).isDeleted)
                assertTrue("the cache marks it deleted",
                    synchronized(cache) { cache.collectionGet(colMgr, uid) }.col.isDeleted)
            }

            val failures = listOf(
                Kind("calendar", Constants.ETEBASE_TYPE_CALENDAR, "#3366CC"),
                Kind("task list", Constants.ETEBASE_TYPE_TASKS, "#339966"),
                Kind("address book", Constants.ETEBASE_TYPE_ADDRESS_BOOK, null),
                Kind("notebook", Constants.ETEBASE_TYPE_NOTES, "#996633"),
            ).mapNotNull { kind ->
                runCatching { deleteFailsThenSave(kind) }.exceptionOrNull()
                    ?.let { AssertionError("${kind.label}: ${it.toString().lineSequence().first()}", it) }
            }
            // One failure names every kind that failed; each kind's own failure and stack trace stay attached.
            if (failures.isNotEmpty()) {
                throw AssertionError(failures.joinToString("; ") { it.message.orEmpty() })
                    .apply { failures.forEach { addSuppressed(it) } }
            }
        } finally {
            io.silentsuite.sync.HttpClient.testInterceptor = null
            io.silentsuite.sync.syncadapter.requestSyncDispatchOverride = null
            removeAccountAndWait(manager, account)
            io.silentsuite.sync.EtebaseLocalCache.clearUserCache(context, account.name)
        }
    }

    @Test
    fun collectionCreateCompletionRendersCreatedCollectionAndPreservesReturn() {
        val context=InstrumentationRegistry.getInstrumentation().targetContext;val manager=AccountManager.get(context);val account=addAccount(manager,"ac41-create","ac41-create-generation");val state=AtomicReference(fixture("created-uid",""));val calls=AtomicInteger()
        runtimeFixtureOverride=exactFixture(account,"ac41-create-generation",null,Constants.ETEBASE_TYPE_CALENDAR) { state.get() };collectionMutationOverride={ _,id,m -> assertEquals(account,id.account);assertEquals("ac41-create-generation",id.creationId);assertEquals(null,id.collectionUid);assertEquals(Constants.ETEBASE_TYPE_CALENDAR,id.collectionType);assertTrue(m.creating);assertEquals("created",m.name);assertEquals("created description",m.description);state.set(state.get().copy(name=m.name,description=m.description));calls.incrementAndGet();"created-uid" }
        try { ActivityScenario.launchActivityForResult<CollectionActivity>(CollectionActivity.newCreateCollectionIntent(context,account,"ac41-create-generation",Constants.ETEBASE_TYPE_CALENDAR)).use { s -> waitUntil("editor") { var ok=false;s.onActivity { ok=it.supportFragmentManager.findFragmentById(R.id.fragment_container) is EditCollectionFragment };ok };s.onActivity { it.findViewById<android.widget.EditText>(R.id.display_name).setText("created");it.findViewById<android.widget.EditText>(R.id.description).setText("created description");assertFalse(it.findViewById<android.widget.EditText>(R.id.display_name).isSaveEnabled);assertFalse(it.findViewById<android.widget.EditText>(R.id.description).isSaveEnabled);it.recreate() };s.onActivity { assertEquals("created description",it.findViewById<android.widget.EditText>(R.id.description).text.toString());val f=it.supportFragmentManager.findFragmentById(R.id.fragment_container) as EditCollectionFragment;f.onOptionsItemSelected(MenuBuilder(it).add(0, R.id.on_save, 0, "Save")) };waitUntil("created view") { var ok=false;s.onActivity { ok=it.supportFragmentManager.findFragmentById(R.id.fragment_container) is ViewCollectionFragment };ok };assertEquals(1,calls.get());s.onActivity { val f=it.supportFragmentManager.findFragmentById(R.id.fragment_container) as ViewCollectionFragment;assertEquals("created-uid",f.arguments!!.getString("collection.identity.uid"));assertEquals(Constants.ETEBASE_TYPE_CALENDAR,f.arguments!!.getString("collection.identity.type"));it.onBackPressedDispatcher.onBackPressed() };assertEquals(android.app.Activity.RESULT_CANCELED,s.result.resultCode) }} finally { collectionMutationOverride=null;runtimeFixtureOverride=null;removeAccountAndWait(manager,account) }
    }

    /**
     * The fixture twin of a Create whose Save returns after the app was left: the screen is stopped and its state is
     * saved while the Save is held, so opening the created collection at once would throw from the fragment manager.
     * It opens when the screen is shown again.
     */
    @Test
    fun aFixtureCreateThatFinishesWhileTheScreenIsStoppedOpensTheCreatedCollectionWhenItIsShownAgain() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val creationId = "ac41-stopped-create-generation"
        val account = addAccount(manager, "ac41-stopped-create", creationId)
        val state = AtomicReference(fixture("created-uid", ""))
        val held = CountDownLatch(1)
        val release = CountDownLatch(1)
        runtimeFixtureOverride = exactFixture(account, creationId, null, Constants.ETEBASE_TYPE_CALENDAR) { state.get() }
        collectionMutationOverride = { _, _, mutation ->
            state.set(state.get().copy(name = mutation.name, description = mutation.description))
            held.countDown()
            check(release.await(60, TimeUnit.SECONDS)) { "the held Save was never released" }
            "created-uid"
        }
        try {
            ActivityScenario.launchActivityForResult<CollectionActivity>(
                CollectionActivity.newCreateCollectionIntent(context, account, creationId, Constants.ETEBASE_TYPE_CALENDAR)).use { scenario ->
                waitUntil("the editor") {
                    var shown = false
                    scenario.onActivity { shown = it.supportFragmentManager.findFragmentById(R.id.fragment_container) is EditCollectionFragment }
                    shown
                }
                scenario.onActivity { activity ->
                    activity.findViewById<android.widget.EditText>(R.id.display_name).setText("created while stopped")
                    val editor = activity.supportFragmentManager.findFragmentById(R.id.fragment_container) as EditCollectionFragment
                    editor.onOptionsItemSelected(MenuBuilder(activity).add(0, R.id.on_save, 0, "Save"))
                }
                assertTrue("the Save reached the held mutation", held.await(30, TimeUnit.SECONDS))
                scenario.moveToState(Lifecycle.State.CREATED)
                var saved = false
                scenario.onActivity { saved = it.supportFragmentManager.isStateSaved }
                assertTrue("PREREQUISITE: the screen is stopped and its state is saved while the Save is held", saved)

                release.countDown()
                // The Save returns on the main thread while the state is still saved; give it time to run.
                SystemClock.sleep(1_000)
                InstrumentationRegistry.getInstrumentation().waitForIdleSync()
                scenario.onActivity { activity ->
                    assertTrue("the state is still saved", activity.supportFragmentManager.isStateSaved)
                    assertTrue("the editor waits while the screen is stopped",
                        activity.supportFragmentManager.findFragmentById(R.id.fragment_container) is EditCollectionFragment)
                }

                scenario.moveToState(Lifecycle.State.RESUMED)
                waitUntil("the created collection to open once the screen is shown again") {
                    var opened = false
                    scenario.onActivity { opened = it.supportFragmentManager.findFragmentById(R.id.fragment_container) is ViewCollectionFragment }
                    opened
                }
            }
        } finally {
            release.countDown()
            collectionMutationOverride = null
            runtimeFixtureOverride = null
            removeAccountAndWait(manager, account)
        }
    }

    @Test
    fun collectionEditCompletionReturnsToUpdatedCollection() {
        val context=InstrumentationRegistry.getInstrumentation().targetContext;val manager=AccountManager.get(context);val account=addAccount(manager,"ac41-edit","ac41-edit-generation");val initialState=fixture();val state=AtomicReference(initialState);val calls=AtomicInteger()
        runtimeFixtureOverride=exactFixture(account,"ac41-edit-generation",initialState.uid,null) { state.get() };collectionMutationOverride={ _,id,m -> assertEquals(account,id.account);assertEquals("ac41-edit-generation",id.creationId);assertEquals(state.get().uid,id.collectionUid);assertEquals(state.get().type,id.collectionType);assertFalse(m.creating);assertEquals("updated description",m.description);state.set(state.get().copy(name=m.name,description=m.description));calls.incrementAndGet();state.get().uid }
        try { ActivityScenario.launchActivityForResult<CollectionActivity>(CollectionActivity.newIntent(context,account,"ac41-edit-generation",initialState.uid)).use { s -> waitUntil("view") { var ok=false;s.onActivity {ok=it.supportFragmentManager.findFragmentById(R.id.fragment_container) is ViewCollectionFragment};ok };s.onActivity { val f=it.supportFragmentManager.findFragmentById(R.id.fragment_container) as ViewCollectionFragment;f.onOptionsItemSelected(MenuBuilder(it).add(0, R.id.on_edit, 0, "Edit")) };waitUntil("edit") { var ok=false;s.onActivity {ok=it.supportFragmentManager.findFragmentById(R.id.fragment_container) is EditCollectionFragment};ok };s.onActivity { it.findViewById<android.widget.EditText>(R.id.display_name).setText("updated");it.findViewById<android.widget.EditText>(R.id.description).setText("updated description");it.recreate() };s.onActivity { assertEquals("updated description",it.findViewById<android.widget.EditText>(R.id.description).text.toString());(it.supportFragmentManager.findFragmentById(R.id.fragment_container) as EditCollectionFragment).onOptionsItemSelected(MenuBuilder(it).add(0, R.id.on_save, 0, "Save")) };waitUntil("updated") { var ok=false;s.onActivity {ok=it.supportFragmentManager.findFragmentById(R.id.fragment_container) is ViewCollectionFragment&&it.findViewById<TextView>(R.id.display_name).text.toString()=="updated"};ok };assertEquals(1,calls.get());s.onActivity {it.onBackPressedDispatcher.onBackPressed()};assertEquals(android.app.Activity.RESULT_CANCELED,s.result.resultCode) }} finally {collectionMutationOverride=null;runtimeFixtureOverride=null;removeAccountAndWait(manager,account)}
    }

    @Test
    fun collectionMembersRenderRemoveAndReturnToExactCollection() {
        val context=InstrumentationRegistry.getInstrumentation().targetContext;val manager=AccountManager.get(context);val account=addAccount(manager,"ac41-members","ac41-members-generation");val initialState=fixture(members=listOf(RuntimeMember("admin",com.etebase.client.CollectionAccessLevel.Admin),RuntimeMember("writer",com.etebase.client.CollectionAccessLevel.ReadWrite)));val state=AtomicReference(initialState);val calls=AtomicInteger()
        runtimeFixtureOverride=exactFixture(account,"ac41-members-generation",initialState.uid,null) { state.get() };memberRemoveOverride={ _,id,user -> assertEquals(account,id.account);assertEquals("ac41-members-generation",id.creationId);assertEquals(initialState.uid,id.collectionUid);assertEquals(initialState.type,id.collectionType);assertEquals("writer",user);state.set(state.get().copy(members=state.get().members.filter {it.username!=user}));calls.incrementAndGet();true }
        try { ActivityScenario.launchActivityForResult<CollectionActivity>(CollectionActivity.newIntent(context,account,"ac41-members-generation",initialState.uid)).use { s -> waitUntil("view") {var ok=false;s.onActivity {ok=it.supportFragmentManager.findFragmentById(R.id.fragment_container) is ViewCollectionFragment};ok};s.onActivity { (it.supportFragmentManager.findFragmentById(R.id.fragment_container) as ViewCollectionFragment).onOptionsItemSelected(MenuBuilder(it).add(0, R.id.on_manage_members, 0, "Members")) };waitUntil("members") {var ok=false;s.onActivity {ok=it.supportFragmentManager.findFragmentById(R.id.fragment_container) is CollectionMembersFragment};ok};waitUntil("member rows laid out") { var ok=false;s.onActivity { val list=memberListView(it);ok=list!=null&&list.adapter?.count==2&&list.childCount>=2&&list.getChildAt(0)!=null&&list.getChildAt(1)!=null&&it.findViewById<TextView>(R.id.display_name).text.toString()==initialState.name };ok };s.recreate();waitUntil("recreated member rows laid out") { var ok=false;s.onActivity { val list=memberListView(it);ok=list!=null&&list.adapter?.count==2&&list.childCount>=2&&list.getChildAt(0)!=null&&list.getChildAt(1)!=null };ok };s.onActivity { val list=requireNotNull(memberListView(it));assertTrue(list.performItemClick(requireNotNull(list.getChildAt(0)),0,0)) };onView(withText(R.string.collection_members_remove_admin)).inRoot(isDialog()).check(matches(isDisplayed()));activateDialogButton(android.R.id.button2);onView(withText(R.string.collection_members_remove_admin)).check(androidx.test.espresso.assertion.ViewAssertions.doesNotExist());assertEquals("admin cannot be removed",0,calls.get());assertEquals(initialState.members,state.get().members);s.onActivity { val list=requireNotNull(memberListView(it));assertTrue(list.performItemClick(requireNotNull(list.getChildAt(1)),1,1)) };onView(withText(context.getString(R.string.collection_members_remove,"writer"))).inRoot(isDialog()).check(matches(isDisplayed()));assertEquals("writer removal needs confirmation",0,calls.get());activateDialogButton(android.R.id.button1);onView(withText(context.getString(R.string.collection_members_remove,"writer"))).check(androidx.test.espresso.assertion.ViewAssertions.doesNotExist());waitUntil("writer absent") {var ok=false;s.onActivity { val list=memberListView(it);ok=list?.adapter?.let { adapter -> adapter.count==1&&(adapter.getItem(0) as RuntimeMember).username=="admin" }==true };ok};assertEquals(1,calls.get());s.onActivity {it.onBackPressedDispatcher.onBackPressed()};waitUntil("parent collection") {var ok=false;s.onActivity {ok=it.supportFragmentManager.findFragmentById(R.id.fragment_container) is ViewCollectionFragment};ok};s.onActivity { val f=it.supportFragmentManager.findFragmentById(R.id.fragment_container) as ViewCollectionFragment;assertEquals(account,f.arguments!!.getParcelable("collection.identity.account"));assertEquals("ac41-members-generation",f.arguments!!.getString("collection.identity.creationId"));assertEquals(initialState.uid,f.arguments!!.getString("collection.identity.uid"));assertEquals(initialState.type,f.arguments!!.getString("collection.identity.type"));it.onBackPressedDispatcher.onBackPressed()};assertEquals(android.app.Activity.RESULT_CANCELED,s.result.resultCode) }} finally {memberRemoveOverride=null;runtimeFixtureOverride=null;removeAccountAndWait(manager,account)}
    }

    @Test
    fun invitationAcceptCompletionReturnsToCallerForExactGeneration() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val account = addAccount(manager, "ac41-accept", "ac41-accept-generation")
        val row = RuntimeInvitation("invite-a", "alice", com.etebase.client.CollectionAccessLevel.ReadWrite, "AA:BB")
        val calls = AtomicInteger()
        invitationsOverride = { listOf(row) }
        invitationActionOverride = { _, identity, key, action ->
            assertEquals(account, identity.account)
            assertEquals("ac41-accept-generation", identity.creationId)
            assertEquals("invite-a", key)
            assertEquals(RuntimeInvitationAction.ACCEPT, action)
            calls.incrementAndGet()
            Result.success(Unit)
        }
        try {
            ActivityScenario.launchActivityForResult<InvitationsActivity>(
                InvitationsActivity.newIntent(context, account, "ac41-accept-generation")
            ).use { scenario ->
                scenario.recreate()
                waitUntil("invitation row laid out") {
                    var ready = false
                    scenario.onActivity { activity ->
                        val fragment = activity.supportFragmentManager.findFragmentById(R.id.fragment_container)
                            as? InvitationsListFragment
                        ready = fragment?.listAdapter?.count == 1 && fragment.listView.getChildAt(0) != null
                    }
                    ready
                }
                scenario.onActivity { activity ->
                    val fragment = activity.supportFragmentManager.findFragmentById(R.id.fragment_container)
                        as InvitationsListFragment
                    assertEquals("ac41-accept-generation", fragment.arguments!!.getString("invitation.identity.creationId"))
                    assertEquals("Invitation from alice", (fragment.listAdapter!!.getItem(0) as InvitationRow)
                        .let { row -> context.getString(R.string.invitations_from, row.runtime.fromUsername) })
                    fragment.onItemClick(fragment.listView, requireNotNull(fragment.listView.getChildAt(0)), 0, 0)
                }
                onView(withText("AA:BB")).inRoot(isDialog()).check(matches(isDisplayed()))
                // Opening the confirmation accepts nothing and keeps the exact caller open.
                assertEquals("accept needs confirmation", 0, calls.get())
                assertEquals(Lifecycle.State.RESUMED, scenario.state)
                // This tests action completion, not touch injection during window recreation.
                // Activate the actual dialog button and witness its listener, never invoke the
                // invitation override directly or dismiss the dialog on the fixture's behalf.
                onView(withText(R.string.invitations_accept)).inRoot(isDialog())
                    .perform(object : androidx.test.espresso.ViewAction {
                        override fun getConstraints(): org.hamcrest.Matcher<View> = isDisplayed()
                        override fun getDescription() = "activate the real Accept dialog button"
                        override fun perform(controller: androidx.test.espresso.UiController, view: View) {
                            assertEquals(android.R.id.button1, view.id)
                            assertTrue("Accept button must be enabled", view.isEnabled)
                            assertTrue("Accept button must handle the click", view.performClick())
                            controller.loopMainThreadUntilIdle()
                            // The dialog's own button handler dismisses it only after running the listener.
                            assertFalse("Accept listener must dismiss its dialog", view.isAttachedToWindow)
                        }
                    })
                waitUntil("accept return") { scenario.state == Lifecycle.State.DESTROYED }
                assertEquals(1, calls.get())
                assertEquals(Lifecycle.State.DESTROYED, scenario.state)
                assertEquals(android.app.Activity.RESULT_CANCELED, scenario.result.resultCode)
            }
        } finally {
            invitationActionOverride = null
            invitationsOverride = null
            removeAccountAndWait(manager, account)
        }
    }

    @Test
    fun invitationRejectCompletionUpdatesListAndReturnsForExactGeneration() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val account = addAccount(manager, "ac41-reject", "ac41-reject-generation")
        val rows = AtomicReference(listOf(RuntimeInvitation("invite-r", "bob",
            com.etebase.client.CollectionAccessLevel.ReadOnly, "CC:DD")))
        val calls = AtomicInteger()
        invitationsOverride = { rows.get() }
        invitationActionOverride = { _, identity, key, action ->
            assertEquals(account, identity.account)
            assertEquals("ac41-reject-generation", identity.creationId)
            assertEquals("invite-r", key)
            assertEquals(RuntimeInvitationAction.REJECT, action)
            rows.set(emptyList())
            calls.incrementAndGet()
            Result.success(Unit)
        }
        try {
            ActivityScenario.launchActivityForResult<InvitationsActivity>(
                InvitationsActivity.newIntent(context, account, "ac41-reject-generation")
            ).use { scenario ->
                scenario.recreate()
                waitUntil("invitation row laid out") {
                    var ready = false
                    scenario.onActivity { activity ->
                        val fragment = activity.supportFragmentManager.findFragmentById(R.id.fragment_container)
                            as? InvitationsListFragment
                        ready = fragment?.listAdapter?.count == 1 && fragment.listView.getChildAt(0) != null
                    }
                    ready
                }
                scenario.onActivity { activity ->
                    val fragment = activity.supportFragmentManager.findFragmentById(R.id.fragment_container)
                        as InvitationsListFragment
                    assertEquals("ac41-reject-generation", fragment.arguments!!.getString("invitation.identity.creationId"))
                    fragment.onItemClick(fragment.listView, requireNotNull(fragment.listView.getChildAt(0)), 0, 0)
                }
                onView(withText("CC:DD")).inRoot(isDialog()).check(matches(isDisplayed()))
                // This tests action completion, not touch injection during window recreation.
                // Activate the actual dialog button and witness its listener, never invoke the
                // invitation override directly or dismiss the dialog on the fixture's behalf.
                onView(withText(R.string.invitations_reject)).inRoot(isDialog())
                    .perform(object : androidx.test.espresso.ViewAction {
                        override fun getConstraints(): org.hamcrest.Matcher<View> = isDisplayed()
                        override fun getDescription() = "activate the real Reject dialog button"
                        override fun perform(controller: androidx.test.espresso.UiController, view: View) {
                            assertEquals(android.R.id.button2, view.id)
                            assertTrue("Reject button must be enabled", view.isEnabled)
                            assertTrue("Reject button must handle the click", view.performClick())
                            controller.loopMainThreadUntilIdle()
                        }
                    })
                onView(withText("CC:DD"))
                    .check(androidx.test.espresso.assertion.ViewAssertions.doesNotExist())
                waitUntil("rendered rejection") {
                    var rendered = false
                    scenario.onActivity { activity ->
                        val fragment = activity.supportFragmentManager.findFragmentById(R.id.fragment_container)
                            as? InvitationsListFragment
                        rendered = calls.get() == 1 && fragment?.listAdapter?.count == 0
                    }
                    rendered
                }
                scenario.onActivity { activity ->
                    val fragment = activity.supportFragmentManager.findFragmentById(R.id.fragment_container)
                        as InvitationsListFragment
                    assertEquals(0, fragment.listAdapter!!.count)
                    assertEquals(Lifecycle.State.RESUMED, activity.lifecycle.currentState)
                    activity.onBackPressedDispatcher.onBackPressed()
                }
                waitUntil("reject return") { scenario.state == Lifecycle.State.DESTROYED }
                assertEquals(1, calls.get())
                assertEquals(Lifecycle.State.DESTROYED, scenario.state)
                assertEquals(android.app.Activity.RESULT_CANCELED, scenario.result.resultCode)
            }
        } finally {
            invitationActionOverride = null
            invitationsOverride = null
            removeAccountAndWait(manager, account)
        }
    }

    // ---- Contacts native-store repopulation ----
    // Real Etebase cache, the in-process stand-in server and the real ContactsProvider; every sync is a
    // direct ContactsSyncManager run, with platform sync kept off for the whole fixture.

    private val nativeItemList = Regex("collection/[^/]+/item/")
    private val nativeItemUpload = Regex("POST collection/[^/]+/item/(batch|transaction)/.*")

    private fun nativeVcard(uid: String, name: String) =
        "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:$uid\r\nFN:$name\r\nN:$name;;;;\r\nEND:VCARD\r\n"

    private fun nativeGroupVcard(uid: String, title: String, members: List<String>) =
        "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:$uid\r\nFN:$title\r\nN:$title;;;;\r\nX-ADDRESSBOOKSERVER-KIND:group\r\n" +
            members.joinToString("") { "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:$it\r\n" } + "END:VCARD\r\n"

    private fun people(vararg uids: String) = uids.map { it to nativeVcard(it, "Person $it") }

    private val success = SyncManager.ProviderOutcome.SUCCESS

    private inner class NativeStore {
        val context: Context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager: AccountManager = AccountManager.get(context)
        val fake = FakeEtebaseServer()
        private val previousMasterSync = ContentResolver.getMasterSyncAutomatically()
        var main: Account? = null
        lateinit var generation: String
        lateinit var colMgr: com.etebase.client.CollectionManager
        lateinit var cache: EtebaseLocalCache
        lateinit var colUid: String
        private val itemUids = LinkedHashMap<String, String>()
        private val natives = mutableListOf<Account>()
        private val threads = mutableListOf<Thread>()

        fun setUp(prefix: String) {
            // Off before any account exists, so no platform sync competes with the direct runs below.
            ContentResolver.setMasterSyncAutomatically(false)
            HttpClient.testInterceptor = fake
            val client = com.etebase.client.Client.create(okhttp3.OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl)
            val session = com.etebase.client.Account.signup(client,
                com.etebase.client.User("$prefix-${System.nanoTime()}", "$prefix@example.invalid"),
                "stand-in-server-only").save(null)
            colMgr = com.etebase.client.Account.restore(client, session, null).collectionManager
            generation = "$prefix-generation-${System.nanoTime()}"
            val account = addAccount(manager, prefix, generation)
            main = account
            listOf(App.addressBooksAuthority, android.provider.CalendarContract.AUTHORITY).forEach {
                ContentResolver.setIsSyncable(account, it, 0)
            }
            ContentResolver.cancelSync(account, null)
            AccountSettings.setUserData(manager, account, java.net.URI(fake.baseUrl), account.name)
            check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, generation))
            AccountSettings(context, account).etebaseSession = session
            cache = EtebaseLocalCache.getInstance(context, account.name)
        }

        /** Returns the first cleanup failure instead of throwing, so it never hides the test's own failure. */
        fun tearDown(): Throwable? {
            val failures = mutableListOf<Throwable>()
            fun attempt(step: () -> Unit) {
                try { step() } catch (t: Throwable) { failures.add(t) }
            }
            attempt { ContactsSyncManager.installSyncStateFaultForTest(null) }
            attempt { fake.releaseAll() }
            threads.forEach { thread ->
                attempt {
                    thread.join(60_000)
                    if (thread.isAlive) { thread.interrupt(); thread.join(10_000) }
                }
            }
            natives.forEach { native -> attempt { removeAccountAndWait(manager, native) } }
            main?.let { account ->
                attempt { removeAccountAndWait(manager, account) }
                attempt { EtebaseLocalCache.clearUserCache(context, account.name) }
            }
            attempt { HttpClient.testInterceptor = null }
            attempt { ContentResolver.setMasterSyncAutomatically(previousMasterSync) }
            return failures.firstOrNull()
        }

        /** An address book with [entries] on the server, cached the way a collection refresh caches it. */
        fun book(name: String, entries: List<Pair<String, String>>, type: String = Constants.ETEBASE_TYPE_ADDRESS_BOOK) {
            val created = colMgr.create(type, com.etebase.client.ItemMetadata().apply { this.name = name }, "")
            colMgr.upload(created)
            colUid = created.uid
            upload(entries)
            recache()
        }

        private fun items() = colMgr.getItemManager(colMgr.fetch(colUid))

        /** Adds [entries] in one upload, as another device would. */
        fun upload(entries: List<Pair<String, String>>) {
            val itemMgr = items()
            val created = entries.map { (uid, content) ->
                itemMgr.create(com.etebase.client.ItemMetadata().apply { this.name = uid; mtime = System.currentTimeMillis() }, content)
                    .also { itemUids[uid] = it.uid }
            }
            itemMgr.batch(created.toTypedArray())
        }

        fun changeRemote(uid: String, content: String) {
            val itemMgr = items()
            val item = itemMgr.fetch(itemUids.getValue(uid))
            item.setContent(content)
            itemMgr.batch(arrayOf(item))
        }

        fun serverContent(uid: String): String = items().fetch(itemUids.getValue(uid)).contentString
        fun serverDeleted(uid: String): Boolean = items().fetch(itemUids.getValue(uid)).isDeleted

        /** Deletes an entry on the server, as another device would. */
        fun deleteRemote(uid: String) {
            val itemMgr = items()
            val item = itemMgr.fetch(itemUids.getValue(uid))
            item.delete()
            itemMgr.batch(arrayOf(item))
        }

        fun recache() = synchronized(cache) { cache.collectionSet(colMgr, colMgr.fetch(colUid)) }
        fun cursor(): String? = synchronized(cache) { cache.collectionLoadStoken(colUid) }

        /** A native address book for the collection, created as the parent adapter creates it, then kept from syncing. */
        fun createNative(): Account {
            val owner = requireNotNull(main)
            val provider = requireNotNull(context.contentResolver.acquireContentProviderClient(ContactsContract.AUTHORITY))
            try {
                val cached = synchronized(cache) { cache.collectionGet(colMgr, colUid) }
                LocalAddressBook.create(context, provider, owner, cached)
                val native = Account(LocalAddressBook.accountName(owner, cached), App.addressBookAccountType)
                natives += native
                // create() turns Contacts sync on for the new row; master sync is already off.
                ContentResolver.setSyncAutomatically(native, ContactsContract.AUTHORITY, false)
                ContentResolver.setIsSyncable(native, ContactsContract.AUTHORITY, 0)
                ContentResolver.cancelSync(native, ContactsContract.AUTHORITY)
                ContentResolver.cancelSync(owner, null)
                return native
            } finally {
                provider.release()
            }
        }

        fun removeNative(native: Account) {
            removeAccountAndWait(manager, native)
            waitUntil("provider rows of the removed address book") {
                rawRows(native, includeDeleted = true).isEmpty() && groupRows(native, "").isEmpty()
            }
        }

        fun sync(native: Account, result: SyncResult = SyncResult()): SyncManager.ProviderOutcome {
            val provider = requireNotNull(context.contentResolver.acquireContentProviderClient(ContactsContract.AUTHORITY))
            try {
                return ContactsSyncManager(context, native, AccountSettings(context, requireNotNull(main)), Bundle(),
                    ContactsContract.AUTHORITY, provider, result, LocalAddressBook(context, native, provider),
                    fake.baseUrl.toHttpUrl()).use { it.performSync() }
            } finally {
                provider.release()
            }
        }

        /** Runs [sync] on its own thread; [join] returns its outcome, or the throwable it ended with. */
        /** One direct run, as [sync], whose address book and manager use [client] instead of a fresh real one. */
        fun syncThrough(native: Account, client: android.content.ContentProviderClient): SyncManager.ProviderOutcome =
            ContactsSyncManager(context, native, AccountSettings(context, requireNotNull(main)), Bundle(),
                ContactsContract.AUTHORITY, client, SyncResult(), LocalAddressBook(context, native, client),
                fake.baseUrl.toHttpUrl()).use { it.performSync() }

        fun syncInBackground(native: Account): Pair<Thread, AtomicReference<Any?>> {
            val outcome = AtomicReference<Any?>()
            val thread = Thread { outcome.set(try { sync(native) } catch (t: Throwable) { t }) }
            threads += thread
            thread.start()
            return thread to outcome
        }

        fun join(run: Pair<Thread, AtomicReference<Any?>>): Any? {
            run.first.join(60_000)
            assertFalse("the background sync finished", run.first.isAlive)
            return run.second.get()
        }

        fun holdItemList(): FakeEtebaseServer.Hold = fake.hold("GET", nativeItemList)

        fun holdUpload(): FakeEtebaseServer.Hold =
            fake.hold("POST", Regex(Regex.escape("collection/$colUid/item/batch/")), answerFirst = true)

        fun itemListRequests() = fake.requests.filter {
            it.startsWith("GET ") && nativeItemList.matches(it.removePrefix("GET ").substringBefore('?'))
        }
        fun itemUploadRequests() = fake.requests.filter { nativeItemUpload.matches(it) }

        private fun ofAccount(native: Account) = arrayOf(native.name, native.type)

        fun rawRows(native: Account, includeDeleted: Boolean = false): List<Pair<Long, String>> = context.contentResolver.query(
            ContactsContract.RawContacts.CONTENT_URI,
            arrayOf(ContactsContract.RawContacts._ID, ContactsContract.RawContacts.SYNC1),
            "${ContactsContract.RawContacts.ACCOUNT_NAME}=? AND ${ContactsContract.RawContacts.ACCOUNT_TYPE}=?" +
                if (includeDeleted) "" else " AND ${ContactsContract.RawContacts.DELETED}=0",
            ofAccount(native), null)!!.use { c ->
            generateSequence { if (c.moveToNext()) c.getLong(0) to c.getString(1).orEmpty() else null }.toList()
        }

        fun liveUids(native: Account): List<String> = rawRows(native).map { it.second }.sorted()
        fun rawId(native: Account, uid: String): Long = rawRows(native).single { it.second == uid }.first

        /** Group rows of [native] with vCard UID [uid] (all rows when blank), deleted ones included only when blank. */
        fun groupRows(native: Account, uid: String): List<Long> = context.contentResolver.query(
            ContactsContract.Groups.CONTENT_URI, arrayOf(ContactsContract.Groups._ID),
            "${ContactsContract.Groups.ACCOUNT_NAME}=? AND ${ContactsContract.Groups.ACCOUNT_TYPE}=?" +
                if (uid.isEmpty()) "" else " AND ${ContactsContract.Groups.SYNC1}=? AND ${ContactsContract.Groups.DELETED}=0",
            if (uid.isEmpty()) ofAccount(native) else ofAccount(native) + uid, null)!!.use { c ->
            generateSequence { if (c.moveToNext()) c.getLong(0) else null }.toList()
        }

        fun groupId(native: Account, uid: String): Long {
            val rows = groupRows(native, uid)
            assertEquals("exactly one group $uid", 1, rows.size)
            return rows.single()
        }

        fun groupTitle(groupId: Long): String? = context.contentResolver.query(
            ContentUris.withAppendedId(ContactsContract.Groups.CONTENT_URI, groupId),
            arrayOf(ContactsContract.Groups.TITLE), null, null, null)!!.use { c -> if (c.moveToNext()) c.getString(0) else null }

        fun members(native: Account, groupId: Long): Set<String> {
            val live = rawRows(native).toMap()
            return context.contentResolver.query(ContactsContract.Data.CONTENT_URI,
                arrayOf(ContactsContract.Data.RAW_CONTACT_ID),
                "${ContactsContract.Data.MIMETYPE}=? AND ${ContactsContract.CommonDataKinds.GroupMembership.GROUP_ROW_ID}=?",
                arrayOf(ContactsContract.CommonDataKinds.GroupMembership.CONTENT_ITEM_TYPE, groupId.toString()), null)!!.use { c ->
                generateSequence { if (c.moveToNext()) c.getLong(0) else null }.toList()
            }.mapNotNull { live[it] }.toSet()
        }

        fun phones(rawId: Long): List<String> = context.contentResolver.query(ContactsContract.Data.CONTENT_URI,
            arrayOf(ContactsContract.CommonDataKinds.Phone.NUMBER),
            "${ContactsContract.Data.RAW_CONTACT_ID}=? AND ${ContactsContract.Data.MIMETYPE}=?",
            arrayOf(rawId.toString(), ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE), null)!!.use { c ->
            generateSequence { if (c.moveToNext()) c.getString(0).orEmpty() else null }.toList()
        }

        fun dirty(rawId: Long): Boolean = context.contentResolver.query(
            ContentUris.withAppendedId(ContactsContract.RawContacts.CONTENT_URI, rawId),
            arrayOf(ContactsContract.RawContacts.DIRTY), null, null, null)!!.use { c -> c.moveToNext() && c.getInt(0) != 0 }

        /** The provider's sync-state slot of [native]; null when nothing is stored. */
        fun slot(native: Account): ByteArray? {
            val provider = requireNotNull(context.contentResolver.acquireContentProviderClient(ContactsContract.AUTHORITY))
            try { return ContactsContract.SyncState.get(provider, native) } finally { provider.release() }
        }

        /** Models an address book an earlier app version populated: no sync-state slot. */
        fun clearSlot(native: Account) {
            val provider = requireNotNull(context.contentResolver.acquireContentProviderClient(ContactsContract.AUTHORITY))
            try {
                provider.delete(ContactsContract.SyncState.CONTENT_URI,
                    "${SyncStateContract.Columns.ACCOUNT_NAME}=? AND ${SyncStateContract.Columns.ACCOUNT_TYPE}=?", ofAccount(native))
            } finally {
                provider.release()
            }
        }

        // Native user changes (not as a sync adapter, so the provider marks them dirty or deleted).
        fun addPhone(rawId: Long, number: String) {
            context.contentResolver.insert(ContactsContract.Data.CONTENT_URI, ContentValues().apply {
                put(ContactsContract.Data.RAW_CONTACT_ID, rawId)
                put(ContactsContract.Data.MIMETYPE, ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE)
                put(ContactsContract.CommonDataKinds.Phone.NUMBER, number)
                put(ContactsContract.CommonDataKinds.Phone.TYPE, ContactsContract.CommonDataKinds.Phone.TYPE_MOBILE)
            })
        }

        fun userDelete(rawId: Long) {
            context.contentResolver.delete(ContentUris.withAppendedId(ContactsContract.RawContacts.CONTENT_URI, rawId), null, null)
        }

        fun addToGroup(rawId: Long, groupId: Long) {
            context.contentResolver.insert(ContactsContract.Data.CONTENT_URI, ContentValues().apply {
                put(ContactsContract.Data.RAW_CONTACT_ID, rawId)
                put(ContactsContract.Data.MIMETYPE, ContactsContract.CommonDataKinds.GroupMembership.CONTENT_ITEM_TYPE)
                put(ContactsContract.CommonDataKinds.GroupMembership.GROUP_ROW_ID, groupId)
            })
        }

        fun retitleGroup(groupId: Long, title: String) {
            context.contentResolver.update(ContentUris.withAppendedId(ContactsContract.Groups.CONTENT_URI, groupId),
                ContentValues().apply { put(ContactsContract.Groups.TITLE, title) }, null, null)
        }

        /** A native removal of one membership row, so the provider marks the contact dirty. */
        fun removeFromGroup(rawId: Long, groupId: Long) {
            context.contentResolver.delete(ContactsContract.Data.CONTENT_URI,
                "${ContactsContract.Data.RAW_CONTACT_ID}=? AND ${ContactsContract.Data.MIMETYPE}=? AND " +
                    "${ContactsContract.CommonDataKinds.GroupMembership.GROUP_ROW_ID}=?",
                arrayOf(rawId.toString(), ContactsContract.CommonDataKinds.GroupMembership.CONTENT_ITEM_TYPE, groupId.toString()))
        }

        fun groupDirty(groupId: Long): Boolean = context.contentResolver.query(
            ContentUris.withAppendedId(ContactsContract.Groups.CONTENT_URI, groupId),
            arrayOf(ContactsContract.Groups.DIRTY), null, null, null)!!.use { c -> c.moveToNext() && c.getInt(0) != 0 }

        /** Members of [groupId] by its cached membership rows: the state last agreed with the server. */
        fun cachedMembers(native: Account, groupId: Long): Set<String> {
            val live = rawRows(native).toMap()
            return context.contentResolver.query(ContactsContract.Data.CONTENT_URI,
                arrayOf(ContactsContract.Data.RAW_CONTACT_ID),
                "${ContactsContract.Data.MIMETYPE}=? AND ${at.bitfire.vcard4android.CachedGroupMembership.GROUP_ID}=?",
                arrayOf(at.bitfire.vcard4android.CachedGroupMembership.CONTENT_ITEM_TYPE, groupId.toString()), null)!!.use { c ->
                generateSequence { if (c.moveToNext()) c.getLong(0) else null }.toList()
            }.mapNotNull { live[it] }.toSet()
        }

        /** The group's pending server member list, as LocalGroup stores it; null when none is pending. */
        fun pendingMembers(groupId: Long): ByteArray? = context.contentResolver.query(
            ContentUris.withAppendedId(ContactsContract.Groups.CONTENT_URI, groupId),
            arrayOf(io.silentsuite.sync.resource.LocalGroup.COLUMN_PENDING_MEMBERS), null, null, null)!!.use { c ->
            if (c.moveToNext() && !c.isNull(0)) c.getBlob(0) else null
        }

        private fun asSyncAdapter(uri: android.net.Uri, native: Account): android.net.Uri = uri.buildUpon()
            .appendQueryParameter(ContactsContract.CALLER_IS_SYNCADAPTER, "true")
            .appendQueryParameter(ContactsContract.RawContacts.ACCOUNT_NAME, native.name)
            .appendQueryParameter(ContactsContract.RawContacts.ACCOUNT_TYPE, native.type)
            .build()

        /** One membership row only, without its cached row, written as the sync adapter writes rows. */
        fun insertMembershipAsSyncAdapter(native: Account, rawId: Long, groupId: Long) {
            context.contentResolver.insert(asSyncAdapter(ContactsContract.Data.CONTENT_URI, native), ContentValues().apply {
                put(ContactsContract.Data.RAW_CONTACT_ID, rawId)
                put(ContactsContract.Data.MIMETYPE, ContactsContract.CommonDataKinds.GroupMembership.CONTENT_ITEM_TYPE)
                put(ContactsContract.CommonDataKinds.GroupMembership.GROUP_ROW_ID, groupId)
            })
        }

        /** A pending server member list in the column and format LocalGroup.contentValues writes. */
        fun stagePendingAsSyncAdapter(native: Account, groupId: Long, memberUids: List<String>) {
            val parcel = android.os.Parcel.obtain()
            val marshalled = try {
                parcel.writeStringList(memberUids)
                parcel.marshall()
            } finally {
                parcel.recycle()
            }
            context.contentResolver.update(
                asSyncAdapter(ContentUris.withAppendedId(ContactsContract.Groups.CONTENT_URI, groupId), native),
                ContentValues().apply { put(io.silentsuite.sync.resource.LocalGroup.COLUMN_PENDING_MEMBERS, marshalled) },
                null, null)
        }

        /** The group row's filename and eTag columns. */
        fun groupFileNameAndETag(groupId: Long): Pair<String?, String?> = context.contentResolver.query(
            ContentUris.withAppendedId(ContactsContract.Groups.CONTENT_URI, groupId),
            arrayOf(ContactsContract.Groups.SOURCE_ID, ContactsContract.Groups.SYNC2), null, null, null)!!.use { c ->
            if (c.moveToNext()) c.getString(0) to c.getString(1) else null to null
        }

        /**
         * The row an upload leaves when the server and the item cache took the group but clearing the
         * provider's dirty flag failed: the filename stays, no eTag was written, the row is still dirty.
         */
        fun keepDirtyWithoutETagAsSyncAdapter(native: Account, groupId: Long) {
            context.contentResolver.update(
                asSyncAdapter(ContentUris.withAppendedId(ContactsContract.Groups.CONTENT_URI, groupId), native),
                ContentValues().apply {
                    putNull(ContactsContract.Groups.SYNC2)
                    put(ContactsContract.Groups.DIRTY, 1)
                },
                null, null)
        }

        /**
         * One sync whose main generation is replaced after the run captured its destination and before
         * it starts; the original generation is restored when the run ends, however it ends.
         */
        fun syncWithMainGenerationReplacedAfterCapture(native: Account): SyncManager.ProviderOutcome {
            val owner = requireNotNull(main)
            val provider = requireNotNull(context.contentResolver.acquireContentProviderClient(ContactsContract.AUTHORITY))
            try {
                return ContactsSyncManager(context, native, AccountSettings(context, owner), Bundle(),
                    ContactsContract.AUTHORITY, provider, SyncResult(), LocalAddressBook(context, native, provider),
                    fake.baseUrl.toHttpUrl()).use { run ->
                    check(AccountSettings.writeVerified(manager, owner, AccountSettings.KEY_CREATION_ID, "$generation-replaced"))
                    try {
                        run.performSync()
                    } finally {
                        check(AccountSettings.writeVerified(manager, owner, AccountSettings.KEY_CREATION_ID, generation))
                    }
                }
            } finally {
                provider.release()
            }
        }

        // ---- #934 whole-contact label helpers ----
        // Label groups are identified only as groups of the native account without a filename (SOURCE_ID).
        // The helpers that list or fetch server items issue their own requests: callers take request counts
        // around a measured sync only, never across these helpers.

        fun itemUid(uid: String): String = itemUids.getValue(uid)

        /** Really removes the cached copy of [uid]'s item, as a lost cache entry would leave it. */
        fun unsetCached(uid: String) = synchronized(cache) { cache.itemUnset(items(), colUid, itemUids.getValue(uid)) }

        fun cachedEtag(uid: String): String? = synchronized(cache) {
            cache.itemGet(items(), colUid, itemUids.getValue(uid))?.item?.etag
        }

        fun serverEtag(uid: String): String = items().fetch(itemUids.getValue(uid)).etag

        fun serverItemContent(itemUid: String): String = items().fetch(itemUid).contentString

        /** Live items of the current book as "itemUid name" from a complete paged listing; duplicates kept, sorted. */
        fun liveServerItems(): List<String> {
            val itemMgr = items()
            val out = mutableListOf<String>()
            var stoken: String? = null
            var pages = 0
            do {
                val page = itemMgr.list(com.etebase.client.FetchOptions().stoken(stoken))
                page.data.filterNot { it.isDeleted }.forEach { out += "${it.uid} ${it.meta.name}" }
                stoken = page.stoken
                check(++pages < 100) { "FIXTURE #934: the server item listing did not finish" }
            } while (!page.isDone)
            return out.sorted()
        }

        fun rawString(rawId: Long, column: String): String? = context.contentResolver.query(
            ContentUris.withAppendedId(ContactsContract.RawContacts.CONTENT_URI, rawId), arrayOf(column), null, null, null)!!
            .use { c -> if (c.moveToNext() && !c.isNull(0)) c.getString(0) else null }

        fun updateRawAsSyncAdapter(native: Account, rawId: Long, values: ContentValues) {
            val updated = context.contentResolver.update(
                asSyncAdapter(ContentUris.withAppendedId(ContactsContract.RawContacts.CONTENT_URI, rawId), native), values, null, null)
            check(updated == 1) { "FIXTURE #934: raw row update affected $updated rows" }
        }

        fun unfiledGroups(native: Account): Map<Long, String> = context.contentResolver.query(
            ContactsContract.Groups.CONTENT_URI, arrayOf(ContactsContract.Groups._ID, ContactsContract.Groups.TITLE),
            "${ContactsContract.Groups.ACCOUNT_NAME}=? AND ${ContactsContract.Groups.ACCOUNT_TYPE}=? AND " +
                "${ContactsContract.Groups.SOURCE_ID} IS NULL AND ${ContactsContract.Groups.DELETED}=0",
            ofAccount(native), null)!!.use { c ->
            generateSequence { if (c.moveToNext()) c.getLong(0) to c.getString(1).orEmpty() else null }.toList().toMap()
        }

        fun filedGroupCount(native: Account): Int = context.contentResolver.query(
            ContactsContract.Groups.CONTENT_URI, arrayOf(ContactsContract.Groups._ID),
            "${ContactsContract.Groups.ACCOUNT_NAME}=? AND ${ContactsContract.Groups.ACCOUNT_TYPE}=? AND " +
                "${ContactsContract.Groups.SOURCE_ID} IS NOT NULL AND ${ContactsContract.Groups.DELETED}=0",
            ofAccount(native), null)!!.use { it.count }

        fun groupRowIds(rawId: Long): List<Long> = context.contentResolver.query(ContactsContract.Data.CONTENT_URI,
            arrayOf(ContactsContract.CommonDataKinds.GroupMembership.GROUP_ROW_ID),
            "${ContactsContract.Data.RAW_CONTACT_ID}=? AND ${ContactsContract.Data.MIMETYPE}=?",
            arrayOf(rawId.toString(), ContactsContract.CommonDataKinds.GroupMembership.CONTENT_ITEM_TYPE), null)!!.use { c ->
            generateSequence { if (c.moveToNext()) c.getLong(0) else null }.toList()
        }

        /** Titles of the label groups [rawId] belongs to, one entry per membership row, sorted. */
        fun unfiledMembershipTitles(native: Account, rawId: Long): List<String> {
            val groups = unfiledGroups(native)
            return groupRowIds(rawId).mapNotNull { groups[it] }.sorted()
        }

        fun phoneLabels(rawId: Long): List<Pair<Int?, String?>> = context.contentResolver.query(ContactsContract.Data.CONTENT_URI,
            arrayOf(ContactsContract.CommonDataKinds.Phone.TYPE, ContactsContract.CommonDataKinds.Phone.LABEL),
            "${ContactsContract.Data.RAW_CONTACT_ID}=? AND ${ContactsContract.Data.MIMETYPE}=?",
            arrayOf(rawId.toString(), ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE), null)!!.use { c ->
            generateSequence {
                if (c.moveToNext()) (if (c.isNull(0)) null else c.getInt(0)) to (if (c.isNull(1)) null else c.getString(1)) else null
            }.toList()
        }

        /**
         * Models rows an earlier app version populated: no label memberships, no label groups and no marker,
         * written as a sync adapter so nothing becomes dirty. Applies to every row of the book passed in.
         */
        fun stripCategoryProjectionAsSyncAdapter(native: Account, rawIds: List<Long>) {
            val groups = unfiledGroups(native).keys
            for (rawId in rawIds) {
                for (groupId in groupRowIds(rawId).filter { it in groups })
                    context.contentResolver.delete(asSyncAdapter(ContactsContract.Data.CONTENT_URI, native),
                        "${ContactsContract.Data.RAW_CONTACT_ID}=? AND ${ContactsContract.Data.MIMETYPE}=? AND " +
                            "${ContactsContract.CommonDataKinds.GroupMembership.GROUP_ROW_ID}=?",
                        arrayOf(rawId.toString(), ContactsContract.CommonDataKinds.GroupMembership.CONTENT_ITEM_TYPE, groupId.toString()))
                updateRawAsSyncAdapter(native, rawId, ContentValues().apply { putNull(ContactsContract.RawContacts.SYNC4) })
            }
            for (groupId in groups)
                context.contentResolver.delete(asSyncAdapter(ContentUris.withAppendedId(ContactsContract.Groups.CONTENT_URI, groupId), native), null, null)
        }

        /** A contact created the way a Contacts app creates one: non-sync-adapter inserts, so the row starts dirty. */
        fun createNativeContact(native: Account, name: String): Long {
            val uri = context.contentResolver.insert(ContactsContract.RawContacts.CONTENT_URI, ContentValues().apply {
                put(ContactsContract.RawContacts.ACCOUNT_NAME, native.name)
                put(ContactsContract.RawContacts.ACCOUNT_TYPE, native.type)
            }) ?: throw IllegalStateException("FIXTURE #934: native raw contact insert failed")
            val rawId = ContentUris.parseId(uri)
            context.contentResolver.insert(ContactsContract.Data.CONTENT_URI, ContentValues().apply {
                put(ContactsContract.Data.RAW_CONTACT_ID, rawId)
                put(ContactsContract.Data.MIMETYPE, ContactsContract.CommonDataKinds.StructuredName.CONTENT_ITEM_TYPE)
                put(ContactsContract.CommonDataKinds.StructuredName.DISPLAY_NAME, name)
            }) ?: throw IllegalStateException("FIXTURE #934: native name insert failed")
            return rawId
        }

        /** Removes a row as a sync adapter would, without leaving a local deletion to upload. */
        fun hardDelete(native: Account, uid: String) {
            context.contentResolver.delete(ContentUris.withAppendedId(ContactsContract.RawContacts.CONTENT_URI, rawId(native, uid))
                .buildUpon()
                .appendQueryParameter(ContactsContract.CALLER_IS_SYNCADAPTER, "true")
                .appendQueryParameter(ContactsContract.RawContacts.ACCOUNT_NAME, native.name)
                .appendQueryParameter(ContactsContract.RawContacts.ACCOUNT_TYPE, native.type)
                .build(), null, null)
        }

        fun hardDeleteIfPresent(native: Account, uid: String) {
            if (liveUids(native).contains(uid)) hardDelete(native, uid)
        }
    }

    private fun withNativeStore(prefix: String, block: (NativeStore) -> Unit) {
        val store = NativeStore()
        var failed = false
        try {
            store.setUp(prefix)
            block(store)
        } catch (t: Throwable) {
            failed = true
            throw t
        } finally {
            val cleanup = store.tearDown()
            if (!failed && cleanup != null) throw cleanup
        }
    }

    // ---- #934 whole-contact labels (vCard CATEGORIES) through real syncs ----
    // Each scenario uses its own book, appended after a host method's original assertions. Desired-behavior
    // failures are collected as "BEHAVIOR #934" so later scenarios still run; FIXTURE problems and any other
    // exception propagate at once with earlier collected failures attached as suppressed.

    private class CategoryChecks(private val scenario: String) {
        val failures = mutableListOf<AssertionError>()
        fun check(ok: Boolean, what: () -> String) {
            if (!ok) failures += AssertionError("BEHAVIOR #934 $scenario: ${what()}")
        }
        fun <T> expect(expected: T, actual: T, what: String) =
            check(expected == actual) { "$what: expected <$expected> but was <$actual>" }
        /** Records a failure after which this scenario cannot meaningfully continue. */
        fun stop(what: String): Nothing {
            failures += AssertionError("BEHAVIOR #934 $scenario: $what")
            throw CategoryScenarioStopped()
        }
    }

    private class CategoryScenarioStopped : RuntimeException()

    private fun categoryFixture(ok: Boolean, what: () -> String) {
        if (!ok) throw IllegalStateException("FIXTURE #934: ${what()}")
    }

    private fun runCategoryScenarios(vararg scenarios: Pair<String, (CategoryChecks) -> Unit>) {
        val failures = mutableListOf<AssertionError>()
        for ((name, body) in scenarios) {
            val checks = CategoryChecks(name)
            try {
                body(checks)
            } catch (stopped: CategoryScenarioStopped) {
                // recorded in checks
            } catch (e: AssertionError) {
                checks.failures += AssertionError("BEHAVIOR #934 $name: ${e.message}", e)
            } catch (t: Throwable) {
                (failures + checks.failures).forEach { t.addSuppressed(it) }
                throw t
            }
            failures += checks.failures
        }
        if (failures.isNotEmpty()) {
            val all = AssertionError("BEHAVIOR #934: ${failures.size} failure(s): " +
                failures.joinToString(" | ") { it.message.orEmpty() })
            failures.forEach { all.addSuppressed(it) }
            throw all
        }
    }

    private val catAmisEte = "Amis été"

    private fun catCard(uid: String, vararg lines: String) =
        "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:$uid\r\nFN:Label $uid\r\nN:$uid;Label;;;\r\n" +
            lines.joinToString("") { "$it\r\n" } + "END:VCARD\r\n"

    private fun serverCategories(content: String): List<String> =
        at.bitfire.vcard4android.Contact.fromReader(java.io.StringReader(content), null).firstOrNull()?.categories?.sorted()
            ?: emptyList()

    private fun NativeStore.syncOk(native: Account, c: CategoryChecks, step: String) {
        val outcome = sync(native)
        if (outcome != success) c.stop("$step: sync outcome $outcome")
    }

    private fun NativeStore.certifiedLike(rawId: Long, reference: String?) =
        reference != null && rawString(rawId, ContactsContract.RawContacts.SYNC4) == reference

    /** #934 S1: download, remote replacement/removal, native field and label edits and uploads, beside a same-title group vCard. */
    private fun categoryLabelRoundTrip(f: NativeStore, c: CategoryChecks) {
        val native = f.populated("Category labels", listOf(
            "cat-a" to catCard("cat-a", "CATEGORIES:Family,Work", "item1.TEL:+1 555 0110", "item1.X-ABLabel:Emergency", "X-TESTA:keep"),
            "cat-b" to catCard("cat-b", "CATEGORIES:Team\\, West"),
            "cat-u" to catCard("cat-u", "CATEGORIES:$catAmisEte"),
            "cat-r" to catCard("cat-r", "CATEGORIES:Work", "CATEGORIES:Garden"),
            "cat-lg" to nativeGroupVcard("cat-lg", "Family", listOf("cat-a"))))
        val a = f.rawId(native, "cat-a")
        val b = f.rawId(native, "cat-b")
        val u = f.rawId(native, "cat-u")
        val r = f.rawId(native, "cat-r")
        val ref = f.rawString(a, ContactsContract.RawContacts.SYNC4)
        c.check(ref != null) { "a downloaded contact is certified" }
        c.expect(listOf(catAmisEte, "Family", "Garden", "Team, West", "Work"), f.unfiledGroups(native).values.sorted(),
            "one label group per distinct downloaded label")
        c.expect(listOf("Family", "Work"), f.unfiledMembershipTitles(native, a), "cat-a labels")
        c.expect(listOf("Team, West"), f.unfiledMembershipTitles(native, b), "cat-b labels")
        c.expect(listOf(catAmisEte), f.unfiledMembershipTitles(native, u), "cat-u labels")
        c.expect(listOf("Garden", "Work"), f.unfiledMembershipTitles(native, r), "cat-r labels from repeated properties")
        for (row in listOf(b, u, r)) c.check(f.certifiedLike(row, ref)) { "row $row certified after download" }
        c.check((ContactsContract.CommonDataKinds.Phone.TYPE_CUSTOM to "Emergency") in f.phoneLabels(a)) { "the phone label is kept" }
        val lg = f.groupId(native, "cat-lg")
        c.expect(setOf("cat-a"), f.members(native, lg), "group vCard membership")
        c.expect("Family", f.groupTitle(lg), "group vCard title")
        c.expect(1, f.filedGroupCount(native), "only the group vCard has a filename")

        f.changeRemote("cat-a", catCard("cat-a", "CATEGORIES:Work", "item1.TEL:+1 555 0110", "item1.X-ABLabel:Emergency", "X-TESTA:keep"))
        f.recache()
        f.syncOk(native, c, "remote replacement")
        c.expect(listOf("Work"), f.unfiledMembershipTitles(native, a), "cat-a after the remote replacement")
        c.check(f.certifiedLike(a, ref)) { "cat-a certified after the remote replacement" }
        c.expect(setOf("cat-a"), f.members(native, lg), "group vCard membership after the remote replacement")
        c.check("Family" !in f.unfiledGroups(native).values) { "the unused Family label group is removed" }

        val groupCardBefore = f.serverContent("cat-lg")
        val itemsBefore = f.liveServerItems()
        f.addPhone(a, "5550111")
        f.addPhone(b, "5550112")
        f.addPhone(u, "5550113")
        f.syncOk(native, c, "native field edits")
        val serverA = f.serverContent("cat-a")
        c.expect(listOf("Work"), serverCategories(serverA), "cat-a uploaded labels")
        c.check(serverA.contains("5550111") && serverA.contains("X-TESTA:keep") &&
            Regex("(?im)^[^:\\r\\n]*X-ABLabel:Emergency\\r?$").containsMatchIn(serverA)) {
            "cat-a upload keeps the edit, the phone label and the unknown property"
        }
        val serverB = f.serverContent("cat-b")
        c.check(Regex("(?m)^CATEGORIES:Team\\\\, West\\r?$").containsMatchIn(serverB)) { "the literal comma stays escaped on upload" }
        c.expect(listOf("Team, West"), serverCategories(serverB), "cat-b uploaded labels")
        c.expect(listOf(catAmisEte), serverCategories(f.serverContent("cat-u")), "cat-u uploaded labels")
        c.expect(groupCardBefore, f.serverContent("cat-lg"), "the group vCard is untouched by contact edits")
        c.expect(itemsBefore, f.liveServerItems(), "edits update the original items and no label group is uploaded")
        c.expect(1, f.filedGroupCount(native), "label groups gain no filename")

        val work = f.unfiledGroups(native).entries.firstOrNull { it.value == "Work" }?.key ?: c.stop("no Work label group to edit")
        f.addToGroup(b, work)
        f.syncOk(native, c, "native label addition")
        c.expect(listOf("Team, West", "Work"), serverCategories(f.serverContent("cat-b")), "a native label addition is uploaded")
        c.check(!f.dirty(b)) { "cat-b is clean after the label addition upload" }
        f.removeFromGroup(b, work)
        f.syncOk(native, c, "native label removal")
        c.expect(listOf("Team, West"), serverCategories(f.serverContent("cat-b")), "a native label removal is uploaded")
        c.expect(listOf("Team, West"), f.unfiledMembershipTitles(native, b), "cat-b provider labels after the removal")
        c.expect(itemsBefore, f.liveServerItems(), "label edits create no server item")

        f.deleteRemote("cat-b")
        f.recache()
        f.syncOk(native, c, "remote deletion")
        c.check("cat-b" !in f.liveUids(native)) { "the remotely deleted contact is gone" }
        c.check("Team, West" !in f.unfiledGroups(native).values) { "its now unused label group is removed" }
    }

    /** #934 S4 (F4): a provider-created contact's labels survive its first upload and a later native label edit. */
    private fun nativeCreatedFirstUpload(f: NativeStore, c: CategoryChecks) {
        val native = f.populated("Native-created labels", listOf(
            "nat-a" to catCard("nat-a", "CATEGORIES:Family"),
            "nat-b" to catCard("nat-b", "CATEGORIES:Work"),
            "nat-g" to nativeGroupVcard("nat-g", "Club", listOf("nat-a"))))
        val ref = f.rawString(f.rawId(native, "nat-a"), ContactsContract.RawContacts.SYNC4)
        c.check(ref != null) { "a downloaded contact is certified" }
        val groups = f.unfiledGroups(native)
        val family = groups.entries.firstOrNull { it.value == "Family" }?.key ?: c.stop("no downloaded Family label group")
        val work = groups.entries.firstOrNull { it.value == "Work" }?.key ?: c.stop("no downloaded Work label group")
        val club = f.groupId(native, "nat-g")
        val created = f.createNativeContact(native, "Native Created")
        f.addToGroup(created, family)
        f.addToGroup(created, club)
        categoryFixture(f.dirty(created) && f.rawString(created, ContactsContract.RawContacts.SYNC4) == null &&
            f.rawString(created, ContactsContract.RawContacts.SYNC2) == null &&
            f.rawString(created, ContactsContract.RawContacts.SOURCE_ID) == null) {
            "a provider-created row starts dirty without marker, eTag or filename"
        }
        val itemsBefore = f.liveServerItems()
        val listsBefore = f.itemListRequests().size
        f.syncOk(native, c, "first upload")
        c.expect(listsBefore, f.itemListRequests().size, "the first-upload run lists no items (no remote re-delivery)")
        val fileName = f.rawString(created, ContactsContract.RawContacts.SOURCE_ID) ?: c.stop("the created row got no filename")
        val itemsAfter = f.liveServerItems()
        val added = itemsAfter.toMutableList().also { list -> itemsBefore.forEach { list.remove(it) } }
        c.expect(1, added.size, "exactly one new server item")
        c.check(added.singleOrNull()?.startsWith("$fileName ") == true) { "the new item is the created row's: $added" }
        c.check(!f.dirty(created)) { "the created row is clean after its first upload" }
        c.check(f.certifiedLike(created, ref)) { "a successful first upload certifies the created row" }
        c.expect(listOf("Family"), serverCategories(f.serverItemContent(fileName)), "first upload labels")
        val createdUid = f.rawString(created, ContactsContract.RawContacts.SYNC1) ?: c.stop("the created row got no vCard UID")

        f.removeFromGroup(created, family)
        f.addToGroup(created, work)
        categoryFixture(f.dirty(created)) { "the native label edit marks the row dirty" }
        val listsBeforeSecond = f.itemListRequests().size
        f.syncOk(native, c, "second upload")
        c.expect(listsBeforeSecond, f.itemListRequests().size, "the second-upload run lists no items")
        val second = f.serverItemContent(fileName)
        c.expect(listOf("Work"), serverCategories(second), "the native label edit is uploaded, not replaced from the first upload")
        c.expect(listOf("Work"), f.unfiledMembershipTitles(native, created), "provider labels after the second upload")
        c.check(!f.dirty(created)) { "the created row is clean after its second upload" }
        c.check(f.certifiedLike(created, ref)) { "the created row stays certified" }
        c.expect(setOf("nat-a", createdUid), f.members(native, club), "group vCard membership is unchanged by label edits")
        c.check(f.serverContent("nat-g").contains("urn:uuid:$createdUid")) { "the group vCard carries the created contact as a member" }
        c.expect(itemsAfter, f.liveServerItems(), "the second upload creates no server item")
    }

    /** #934 S2: rows populated before the fix recover their labels from the cache, offline, before a native edit uploads. */
    private fun legacyRowsRecoverFromCache(f: NativeStore, c: CategoryChecks) {
        val native = f.populated("Legacy labels", listOf(
            "leg-l" to catCard("leg-l", "CATEGORIES:Family"),
            "leg-m" to catCard("leg-m", "CATEGORIES:Work")))
        val l = f.rawId(native, "leg-l")
        val m = f.rawId(native, "leg-m")
        val ref = f.rawString(l, ContactsContract.RawContacts.SYNC4)
        c.check(ref != null) { "a downloaded contact is certified" }
        f.stripCategoryProjectionAsSyncAdapter(native, listOf(l, m))
        categoryFixture(f.unfiledGroups(native).isEmpty() && listOf(l, m).all {
            f.groupRowIds(it).isEmpty() && f.rawString(it, ContactsContract.RawContacts.SYNC4) == null && !f.dirty(it)
        }) { "rows modelled as populated before the fix" }
        categoryFixture(f.cachedEtag("leg-l") != null && f.cachedEtag("leg-m") != null) { "cached items present" }
        f.addPhone(l, "5550130")
        val itemsBefore = f.liveServerItems()
        val lists = f.itemListRequests().size
        val uploads = f.itemUploadRequests().size
        f.syncOk(native, c, "first sync after the update")
        c.expect(lists, f.itemListRequests().size, "recovery from the cache needs no listing")
        c.check(f.itemUploadRequests().size > uploads) { "the native edit is uploaded" }
        val server = f.serverContent("leg-l")
        c.expect(listOf("Family"), serverCategories(server), "the native edit uploads the recovered labels")
        c.check(server.contains("5550130")) { "the native edit is on the server" }
        c.expect(itemsBefore, f.liveServerItems(), "the upload updates the original item")
        c.expect(listOf("Family"), f.unfiledMembershipTitles(native, l), "the edited row's provider labels")
        c.expect(listOf("Work"), f.unfiledMembershipTitles(native, m), "a clean legacy row recovers its labels")
        c.check(!f.dirty(l)) { "the edited row is clean after upload" }
        c.check(!f.dirty(m)) { "recovering a clean row does not make it dirty" }
        for (row in listOf(l, m)) c.check(f.certifiedLike(row, ref)) { "row $row certified after recovery" }
        c.expect(listOf("Work"), serverCategories(f.serverContent("leg-m")), "the clean row's server labels are untouched")
    }

    /**
     * #934 S5 (F5): a row whose provider revision (B) is newer than its cached item (A), as a download's committed
     * prefix leaves it, never uploads A's labels. The prefix is deliberately modelled here as sync-adapter writes,
     * not an injected provider fault; the real splitter is exercised by ContactLabelReproduction P9.
     */
    private fun staleCacheBasisNeverUploads(f: NativeStore, c: CategoryChecks) {
        val native = f.populated("Stale basis labels", listOf(
            "stale-f" to catCard("stale-f", "CATEGORIES:Family", "TEL:5550140")))
        val row = f.rawId(native, "stale-f")
        val ref = f.rawString(row, ContactsContract.RawContacts.SYNC4)
        c.check(ref != null) { "a downloaded contact is certified" }
        f.changeRemote("stale-f", catCard("stale-f", "CATEGORIES:Work", "TEL:5550140", "NOTE:revision B"))
        val etagB = f.serverEtag("stale-f")
        val etagA = f.cachedEtag("stale-f")
        categoryFixture(etagA != null && etagA != etagB) { "cache holds revision A while the server holds B" }
        f.updateRawAsSyncAdapter(native, row, ContentValues().apply {
            put(ContactsContract.RawContacts.SYNC2, etagB)
            putNull(ContactsContract.RawContacts.SYNC4)
            put(ContactsContract.RawContacts.DIRTY, 0)
        })
        categoryFixture(f.rawString(row, ContactsContract.RawContacts.SYNC2) == etagB &&
            f.rawString(row, ContactsContract.RawContacts.SYNC4) == null && !f.dirty(row)) { "modelled committed prefix of revision B" }
        f.recache()
        f.addPhone(row, "5550141")
        val itemsBefore = f.liveServerItems()
        val uploads = f.itemUploadRequests().size
        f.syncOk(native, c, "first sync after the edit")
        val afterFirst = serverCategories(f.serverContent("stale-f"))
        c.check("Family" !in afterFirst) { "the obsolete cached labels are never uploaded (run 1): $afterFirst" }
        c.expect(listOf("Work"), afterFirst, "the server's current labels survive run 1")
        c.expect(uploads, f.itemUploadRequests().size, "nothing is uploaded from an unsuitable basis in run 1")
        c.expect(listOf("Work"), f.unfiledMembershipTitles(native, row), "the current server labels are projected")
        c.check(f.dirty(row) && f.phones(row).contains("5550141")) { "the local edit is kept pending" }
        f.syncOk(native, c, "second sync after the edit")
        val final = f.serverContent("stale-f")
        c.check("Family" !in serverCategories(final)) { "the obsolete cached labels are never uploaded (run 2)" }
        c.expect(listOf("Work"), serverCategories(final), "run 2 uploads the current labels")
        c.check(final.contains("5550141")) { "the local edit reaches the server" }
        c.check(!f.dirty(row)) { "the row is clean after run 2" }
        c.check(f.certifiedLike(row, ref)) { "the row is certified after run 2" }
        c.expect(itemsBefore, f.liveServerItems(), "the original item is updated, no copy is created")
    }

    /** #934 S3 (F2): dirty rows whose cached item is missing are held, recovered by a listing, then uploaded once. */
    private fun cacheMissHoldsThenRecovers(f: NativeStore, c: CategoryChecks) {
        val native = f.populated("Held labels", listOf(
            "held-h" to catCard("held-h", "CATEGORIES:Family", "TEL:5550150"),
            "held-c" to catCard("held-c", "CATEGORIES:Work"),
            "held-x" to catCard("held-x", "CATEGORIES:Garden")))
        val h = f.rawId(native, "held-h")
        val clean = f.rawId(native, "held-c")
        val x = f.rawId(native, "held-x")
        val ref = f.rawString(h, ContactsContract.RawContacts.SYNC4)
        c.check(ref != null) { "a downloaded contact is certified" }
        f.stripCategoryProjectionAsSyncAdapter(native, listOf(h, clean, x))
        f.deleteRemote("held-x")
        f.recache()
        for (uid in listOf("held-h", "held-c", "held-x")) f.unsetCached(uid)
        categoryFixture(listOf("held-h", "held-c", "held-x").all { f.cachedEtag(it) == null }) { "cache entries removed" }
        categoryFixture(f.unfiledGroups(native).isEmpty() && listOf(h, clean, x).all {
            f.groupRowIds(it).isEmpty() && f.rawString(it, ContactsContract.RawContacts.SYNC4) == null && !f.dirty(it)
        }) { "rows modelled as populated before the fix" }
        val original = f.serverContent("held-h")
        val heldItem = f.itemUid("held-h")
        val itemsBefore = f.liveServerItems()
        f.addPhone(h, "5550151")
        f.addPhone(x, "5550152")
        val uploads = f.itemUploadRequests().size
        val lists = f.itemListRequests().size
        f.syncOk(native, c, "run 1")
        c.expect(uploads, f.itemUploadRequests().size, "held rows are not uploaded in the recovery run")
        c.check(f.itemListRequests().size > lists) { "a held row makes the run list items" }
        c.expect(original, f.serverContent("held-h"), "the original item is untouched in run 1")
        c.expect(itemsBefore, f.liveServerItems(), "no copy is created in run 1")
        c.check(f.dirty(h) && f.phones(h).contains("5550151")) { "the held row keeps its edit and stays dirty" }
        c.expect(listOf("Family"), f.unfiledMembershipTitles(native, h), "the held row takes its labels from the listed item")
        c.expect(listOf("Work"), f.unfiledMembershipTitles(native, clean), "a clean cache-miss row recovers when listed")
        c.check(!f.dirty(clean) && f.certifiedLike(clean, ref)) { "the listed clean row is clean and certified" }
        c.check("held-x" in f.liveUids(native) && f.dirty(x) && f.phones(x).contains("5550152")) {
            "a held row whose item was deleted on the server keeps its local edit"
        }
        f.syncOk(native, c, "run 2")
        val final = f.serverContent("held-h")
        c.check(final.contains("5550151")) { "the held edit reaches the original item" }
        c.expect(listOf("Family"), serverCategories(final), "the held row uploads its recovered labels")
        c.expect(heldItem, f.rawString(h, ContactsContract.RawContacts.SOURCE_ID), "the held row stays bound to its original item")
        c.check(!f.dirty(h) && f.certifiedLike(h, ref)) { "the held row is clean and certified after run 2" }
        val itemsAfter = f.liveServerItems()
        val added = itemsAfter.toMutableList().also { list -> itemsBefore.forEach { list.remove(it) } }
        val releasedFile = f.rawString(x, ContactsContract.RawContacts.SOURCE_ID)
        c.check(added.size <= 1 && added.all { releasedFile != null && it.startsWith("$releasedFile ") }) {
            "at most one new item, and only for the row released after its server deletion: $added"
        }
        c.expect(1, itemsAfter.count { it.endsWith(" held-h") }, "exactly one server item carries the held contact")
        c.check(!f.dirty(x) && f.certifiedLike(x, ref)) { "the released row's edit uploads and certifies it" }
    }

    /**
     * #934 S6 (code review F2): a held edit whose listed live item cannot supply individual labels (here the
     * same item has become a group vCard on the server) was observed, not absent. It must stay held: never
     * released, never uploaded over that item, and the run is not reported as a success.
     */
    private fun observedLiveUnusableItemStaysHeld(f: NativeStore, c: CategoryChecks) {
        val native = f.populated("Type-changed labels", listOf(
            "tc-i" to catCard("tc-i", "CATEGORIES:Family", "TEL:5550160")))
        val row = f.rawId(native, "tc-i")
        val itemUid = f.itemUid("tc-i")
        f.stripCategoryProjectionAsSyncAdapter(native, listOf(row))
        f.changeRemote("tc-i", nativeGroupVcard("tc-i", "Converted group", emptyList()))
        f.recache()
        f.unsetCached("tc-i")
        categoryFixture(f.cachedEtag("tc-i") == null && f.rawString(row, ContactsContract.RawContacts.SYNC4) == null &&
            !f.dirty(row) && f.rawString(row, ContactsContract.RawContacts.SOURCE_ID) == itemUid) {
            "an unprojected server-backed row whose cached item is missing"
        }
        val groupCard = f.serverContent("tc-i")
        categoryFixture(groupCard.contains("X-ADDRESSBOOKSERVER-KIND:group")) { "the same server item is now a group vCard" }
        val itemsBefore = f.liveServerItems()
        f.addPhone(row, "5550161")
        for (run in 1..2) {
            val uploads = f.itemUploadRequests().size
            val outcome = f.sync(native)
            c.check(outcome != success) { "run $run: a held edit whose listed item is unusable is not reported as a successful sync" }
            c.expect(uploads, f.itemUploadRequests().size, "run $run: nothing is uploaded over the observed item")
            c.expect(groupCard, f.serverContent("tc-i"), "run $run: the server's group vCard is untouched")
            c.expect(itemsBefore, f.liveServerItems(), "run $run: no server item is created")
            c.check(f.dirty(row) && f.phones(row).contains("5550161")) { "run $run: the local edit stays pending" }
            c.check(f.rawString(row, ContactsContract.RawContacts.SYNC4) == null) { "run $run: the row is neither released nor certified" }
            c.expect(itemUid, f.rawString(row, ContactsContract.RawContacts.SOURCE_ID), "run $run: the row stays bound to its item")
        }
    }

    /**
     * #934 S7 (code review F3): a child address book without the creation metadata a run captures its exact
     * destination from (as an older version left it), whose owner still resolves. A held edit whose item a
     * completed listing does not return live must not be released there: the run fails and the edit is kept.
     */
    private fun uncapturedDestinationNeverReleases(f: NativeStore, c: CategoryChecks) {
        val native = f.populated("Uncaptured labels", listOf(
            "unc-r" to catCard("unc-r", "CATEGORIES:Family", "TEL:5550170")))
        val row = f.rawId(native, "unc-r")
        f.stripCategoryProjectionAsSyncAdapter(native, listOf(row))
        f.deleteRemote("unc-r")
        f.recache()
        f.unsetCached("unc-r")
        f.manager.setUserData(native, LocalAddressBook.USER_DATA_CREATION_ID, null)
        categoryFixture(f.manager.getUserData(native, LocalAddressBook.USER_DATA_CREATION_ID) == null &&
            LocalAddressBook(f.context, native, null).mainAccountOrNull == f.main) {
            "an uncorrelated child row that still resolves its owner"
        }
        categoryFixture(f.cachedEtag("unc-r") == null && f.rawString(row, ContactsContract.RawContacts.SYNC4) == null && !f.dirty(row)) {
            "an unprojected server-backed row whose cached item is missing"
        }
        val itemsBefore = f.liveServerItems()
        f.addPhone(row, "5550171")
        for (run in 1..2) {
            val uploads = f.itemUploadRequests().size
            val outcome = f.sync(native)
            c.expect(SyncManager.ProviderOutcome.FAILURE, outcome, "run $run: a release without a captured destination fails the run")
            c.expect(uploads, f.itemUploadRequests().size, "run $run: nothing is uploaded")
            c.expect(itemsBefore, f.liveServerItems(), "run $run: no server item is created")
            c.check(f.dirty(row) && f.phones(row).contains("5550171")) { "run $run: the local edit stays pending" }
            c.check(f.rawString(row, ContactsContract.RawContacts.SYNC4) == null) { "run $run: the held row is not released" }
        }
    }

    /**
     * Runs [block] with a forwarding fault session of the real Contacts provider. The session is always closed;
     * a cleanup failure is thrown as a FIXTURE error with the block's own failure attached, never swallowed.
     */
    private fun <T> withFaultSession(f: NativeStore, block: (io.silentsuite.sync.resource.CategoryQueryFaultProvider.Session) -> T): T {
        val session = io.silentsuite.sync.resource.CategoryQueryFaultProvider.open(f.context)
        var primary: Throwable? = null
        try {
            return block(session)
        } catch (t: Throwable) {
            primary = t
            throw t
        } finally {
            val cleanup = runCatching { session.close() }.exceptionOrNull()
            if (cleanup != null) {
                primary?.let { cleanup.addSuppressed(it) }
                throw cleanup
            }
        }
    }

    /** One forwarded run with nothing armed: proves the transport before a fault is measured. */
    private fun NativeStore.unarmedTransportSync(native: Account, session: io.silentsuite.sync.resource.CategoryQueryFaultProvider.Session) {
        val before = session.forwardedQueries
        val outcome = syncThrough(native, session.client)
        categoryFixture(outcome == success && session.forwardedQueries > before) {
            "an unarmed sync through the forwarding client succeeds and forwards queries (outcome $outcome)"
        }
    }

    /** One run with [fault] armed; the fault must be reached, otherwise the scenario measured nothing. */
    private fun NativeStore.faultedSync(native: Account, session: io.silentsuite.sync.resource.CategoryQueryFaultProvider.Session,
                                        fault: io.silentsuite.sync.resource.CategoryQueryFaultProvider.Fault): SyncManager.ProviderOutcome {
        session.arm(fault)
        val outcome = try {
            syncThrough(native, session.client)
        } finally {
            session.disarm()
        }
        categoryFixture(fault.hits.get() > 0) { "the ${fault.name} query was reached and answered with no cursor" }
        return outcome
    }

    /** #934 S8 (code review F1): an unreadable label-group classification never uploads a contact without its labels. */
    private fun nullClassificationNeverUploads(f: NativeStore, c: CategoryChecks) {
        val native = f.populated("Null classification labels", listOf(
            "nc-a" to catCard("nc-a", "CATEGORIES:Family,Work", "TEL:5550180")))
        val row = f.rawId(native, "nc-a")
        if (f.unfiledMembershipTitles(native, row) != listOf("Family", "Work")) c.stop("the downloaded labels are projected before the fault")
        val serverBefore = f.serverContent("nc-a")
        val itemsBefore = f.liveServerItems()
        withFaultSession(f) { session ->
            f.unarmedTransportSync(native, session)
            f.addPhone(row, "5550181")
            val uploads = f.itemUploadRequests().size
            val outcome = f.faultedSync(native, session, io.silentsuite.sync.resource.CategoryQueryFaultProvider.categoryGroupClassification())
            c.check(outcome != success) { "an unknown label classification is not reported as a successful sync" }
            c.expect(uploads, f.itemUploadRequests().size, "nothing is uploaded while labels are unknown")
            c.expect(serverBefore, f.serverContent("nc-a"), "the server's labels are untouched")
            c.expect(itemsBefore, f.liveServerItems(), "no server item is created")
            c.expect(listOf("Family", "Work"), f.unfiledMembershipTitles(native, row), "the provider label memberships are kept")
            c.check(f.dirty(row) && f.phones(row).contains("5550181")) { "the local edit stays pending" }
        }
        f.syncOk(native, c, "recovery sync without a fault")
        val final = f.serverContent("nc-a")
        c.expect(listOf("Family", "Work"), serverCategories(final), "the kept edit uploads with its labels once they are readable")
        c.check(final.contains("5550181") && !f.dirty(row)) { "the kept edit reaches the server" }
    }

    /** #934 S9 (code review F1): an unreadable used-membership enumeration deletes no label group. */
    private fun nullMembershipEnumerationDeletesNothing(f: NativeStore, c: CategoryChecks) {
        val native = f.populated("Null enumeration labels", listOf(
            "ne-a" to catCard("ne-a", "CATEGORIES:Family"),
            "ne-b" to catCard("ne-b", "CATEGORIES:Work")))
        val a = f.rawId(native, "ne-a")
        val b = f.rawId(native, "ne-b")
        val groupsBefore = f.unfiledGroups(native)
        if (groupsBefore.values.sorted() != listOf("Family", "Work")) c.stop("the downloaded label groups exist before the fault")
        withFaultSession(f) { session ->
            f.unarmedTransportSync(native, session)
            c.expect(groupsBefore, f.unfiledGroups(native), "a readable enumeration with every label group in use deletes nothing")
            val uploads = f.itemUploadRequests().size
            val outcome = f.faultedSync(native, session, io.silentsuite.sync.resource.CategoryQueryFaultProvider.usedMembershipEnumeration())
            c.check(outcome != success) { "an unknown membership enumeration is not reported as a successful sync" }
            c.expect(groupsBefore, f.unfiledGroups(native), "no label group is deleted while memberships are unknown")
            c.expect(listOf("Family"), f.unfiledMembershipTitles(native, a), "ne-a keeps its label membership")
            c.expect(listOf("Work"), f.unfiledMembershipTitles(native, b), "ne-b keeps its label membership")
            c.expect(uploads, f.itemUploadRequests().size, "nothing is uploaded")
        }
        f.addPhone(a, "5550190")
        f.syncOk(native, c, "native edit after the fault")
        c.expect(listOf("Family"), serverCategories(f.serverContent("ne-a")), "a later edit uploads the kept labels")
    }

    /** #934 S10 (code review F1): an unreadable unprojected-row scan stops recovery and upload instead of skipping them. */
    private fun nullCandidateScanStopsRecovery(f: NativeStore, c: CategoryChecks) {
        val native = f.populated("Null scan labels", listOf(
            "ns-l" to catCard("ns-l", "CATEGORIES:Family", "TEL:5550200")))
        val row = f.rawId(native, "ns-l")
        val serverBefore = f.serverContent("ns-l")
        val itemsBefore = f.liveServerItems()
        withFaultSession(f) { session ->
            f.unarmedTransportSync(native, session)
            f.stripCategoryProjectionAsSyncAdapter(native, listOf(row))
            categoryFixture(f.cachedEtag("ns-l") != null && f.rawString(row, ContactsContract.RawContacts.SYNC4) == null &&
                f.groupRowIds(row).isEmpty() && !f.dirty(row)) { "a row modelled as populated before the fix, with its cached item" }
            f.addPhone(row, "5550201")
            val uploads = f.itemUploadRequests().size
            val outcome = f.faultedSync(native, session, io.silentsuite.sync.resource.CategoryQueryFaultProvider.unprojectedCandidateScan())
            c.check(outcome != success) { "an unknown unprojected-row scan is not reported as a successful sync" }
            c.expect(uploads, f.itemUploadRequests().size, "nothing is uploaded while unprojected rows are unknown")
            c.expect(serverBefore, f.serverContent("ns-l"), "the server's labels are untouched")
            c.expect(itemsBefore, f.liveServerItems(), "no server item is created")
            c.check(f.dirty(row) && f.phones(row).contains("5550201")) { "the local edit stays pending" }
            c.check(f.rawString(row, ContactsContract.RawContacts.SYNC4) == null) { "the row is not certified without recovery" }
        }
        f.syncOk(native, c, "recovery sync without a fault")
        val final = f.serverContent("ns-l")
        c.expect(listOf("Family"), serverCategories(final), "recovery restores the labels before the kept edit uploads")
        c.check(final.contains("5550201") && !f.dirty(row)) { "the kept edit reaches the server" }
        c.expect(listOf("Family"), f.unfiledMembershipTitles(native, row), "the provider labels are recovered")
    }

    /**
     * #934 S11 (visibility): before labels were mapped, a labelled contact without group-vCard membership was
     * ungrouped and shown through the address book's UNGROUPED_VISIBLE=1 setting. Its new label-group
     * memberships must keep it visible (the provider uses MAX(GROUP_VISIBLE) once a contact has any membership),
     * and a visibility the user later chooses for a label group must not be reset by a sync.
     */
    private fun labelledContactsStayVisible(f: NativeStore, c: CategoryChecks) {
        val resolver = f.context.contentResolver
        fun <T> settle(timeoutMillis: Long, read: () -> T?, done: (T?) -> Boolean): T? {
            val deadline = SystemClock.uptimeMillis() + timeoutMillis
            var value = read()
            while (!done(value) && SystemClock.uptimeMillis() < deadline) {
                SystemClock.sleep(25)
                value = read()
            }
            return value
        }
        fun contactId(rawId: Long): Long? = f.rawString(rawId, ContactsContract.RawContacts.CONTACT_ID)?.toLong()
        fun inVisibleGroup(contactId: Long): Int? = resolver.query(
            ContentUris.withAppendedId(ContactsContract.Contacts.CONTENT_URI, contactId),
            arrayOf(ContactsContract.Contacts.IN_VISIBLE_GROUP), null, null, null)
            ?.use { cursor -> if (cursor.moveToNext() && !cursor.isNull(0)) cursor.getInt(0) else null }
            ?: throw IllegalStateException("FIXTURE #934: null contacts cursor")
        fun groupVisible(groupId: Long): Int? = resolver.query(
            ContentUris.withAppendedId(ContactsContract.Groups.CONTENT_URI, groupId),
            arrayOf(ContactsContract.Groups.GROUP_VISIBLE), null, null, null)
            ?.use { cursor -> if (cursor.moveToNext() && !cursor.isNull(0)) cursor.getInt(0) else null }
            ?: throw IllegalStateException("FIXTURE #934: null groups cursor")

        val native = f.populated("Visible labels", listOf(
            "vis-u" to catCard("vis-u", "TEL:5550210"),
            "vis-l" to catCard("vis-l", "CATEGORIES:Family", "TEL:5550211")))
        val ungroupedVisible = resolver.query(ContactsContract.Settings.CONTENT_URI,
            arrayOf(ContactsContract.Settings.UNGROUPED_VISIBLE),
            "${ContactsContract.Settings.ACCOUNT_NAME}=? AND ${ContactsContract.Settings.ACCOUNT_TYPE}=?",
            arrayOf(native.name, native.type), null)
            ?.use { cursor -> if (cursor.moveToNext() && !cursor.isNull(0)) cursor.getInt(0) else null }
        categoryFixture(ungroupedVisible == 1) { "the address book has the production UNGROUPED_VISIBLE=1 setting (was $ungroupedVisible)" }
        val unlabelled = f.rawId(native, "vis-u")
        val labelled = f.rawId(native, "vis-l")
        categoryFixture(f.groupRowIds(unlabelled).isEmpty()) { "the control contact has no group membership" }
        val family = f.unfiledGroups(native).entries.firstOrNull { it.value == "Family" }?.key
            ?: c.stop("the downloaded label has no label group")
        if (family !in f.groupRowIds(labelled)) c.stop("the labelled contact is not in its label group")

        val controlId = settle(10_000, { contactId(unlabelled) }) { it != null }
        val labelledId = settle(10_000, { contactId(labelled) }) { it != null }
        categoryFixture(controlId != null && labelledId != null) { "both raw contacts were aggregated" }
        val control = settle(5_000, { inVisibleGroup(controlId!!) }) { it == 1 }
        categoryFixture(control == 1) { "the unlabelled control contact is visible as ungrouped (was $control)" }

        val visible = settle(5_000, { inVisibleGroup(labelledId!!) }) { it == 1 }
        c.expect(1, visible, "a contact whose only memberships are label groups stays visible")
        c.expect(1, groupVisible(family), "a new label group is created visible")

        // A visibility the user chooses for a label group (a non-sync-adapter update, as a Contacts app makes it)
        // is theirs: a later sync that re-delivers the contact keeps it.
        val chosen = resolver.update(ContentUris.withAppendedId(ContactsContract.Groups.CONTENT_URI, family),
            ContentValues().apply { put(ContactsContract.Groups.GROUP_VISIBLE, 0) }, null, null)
        categoryFixture(chosen == 1 && groupVisible(family) == 0) { "the user's visibility choice was stored" }
        f.changeRemote("vis-l", catCard("vis-l", "CATEGORIES:Family", "TEL:5550212"))
        f.recache()
        f.syncOk(native, c, "re-delivery after a visibility choice")
        categoryFixture(f.phones(labelled).contains("5550212")) { "the re-delivered contact was applied" }
        c.expect(0, groupVisible(family), "a sync keeps the visibility the user chose for a label group")
    }

    /** Populates [entries] into a new native address book through a real sync and returns it. */
    private fun NativeStore.populated(name: String, entries: List<Pair<String, String>>): Account {
        book(name, entries)
        val native = createNative()
        assertEquals(success, sync(native))
        return native
    }

    @Test
    fun contactsNativeStoreRepopulatesRecreatedAddressBookFromCachedCursor() = withNativeStore("native-recreated") { f ->
        val first = f.populated("Recreated contacts",
            people("a", "b", "c", "d") + ("g" to nativeGroupVcard("g", "Group G", listOf("a", "b"))))
        assertEquals(listOf("a", "b", "c", "d"), f.liveUids(first))
        assertEquals(setOf("a", "b"), f.members(first, f.groupId(first, "g")))
        f.removeNative(first)
        val recreated = f.createNative()
        f.upload(people("e"))
        f.recache()
        assertEquals(success, f.sync(recreated))
        assertEquals("every live remote contact is in the recreated native address book",
            listOf("a", "b", "c", "d", "e"), f.liveUids(recreated))
        assertEquals(setOf("a", "b"), f.members(recreated, f.groupId(recreated, "g")))
        // #934 additions, each in its own book after the original assertions above.
        runCategoryScenarios(
            "S2 legacy live-cache recovery" to { c: CategoryChecks -> legacyRowsRecoverFromCache(f, c) },
            "S5 stale cache basis" to { c: CategoryChecks -> staleCacheBasisNeverUploads(f, c) },
            "S8 null label-group classification" to { c: CategoryChecks -> nullClassificationNeverUploads(f, c) },
            "S9 null used-membership enumeration" to { c: CategoryChecks -> nullMembershipEnumerationDeletesNothing(f, c) },
            "S10 null unprojected-candidate scan" to { c: CategoryChecks -> nullCandidateScanStopsRecovery(f, c) },
        )
    }

    @Test
    fun contactsNativeStoreRestoresMissingRowsAndMembershipsOfUnmarkedAddressBook() = withNativeStore("native-unmarked") { f ->
        val native = f.populated("Unmarked contacts",
            people("a", "b", "c", "d") + ("g" to nativeGroupVcard("g", "Group G", listOf("a", "b"))))
        f.addPhone(f.rawId(native, "c"), "5550102")
        f.userDelete(f.rawId(native, "d"))
        f.hardDelete(native, "a")
        f.hardDelete(native, "b")
        f.clearSlot(native)
        assertEquals(success, f.sync(native))
        assertEquals("missing rows of an address book without a completion marker are restored",
            listOf("a", "b", "c"), f.liveUids(native))
        assertEquals(setOf("a", "b"), f.members(native, f.groupId(native, "g")))
        assertTrue(f.phones(f.rawId(native, "c")).contains("5550102"))
        assertTrue(f.serverContent("c").contains("5550102"))
        assertTrue(f.serverDeleted("d"))
        // #934 additions, each in its own book after the original assertions above.
        runCategoryScenarios(
            "S1 label round trip" to { c: CategoryChecks -> categoryLabelRoundTrip(f, c) },
            "S4 provider-created first upload" to { c: CategoryChecks -> nativeCreatedFirstUpload(f, c) },
            "S11 labelled contacts stay visible" to { c: CategoryChecks -> labelledContactsStayVisible(f, c) },
        )
    }

    @Test
    fun contactsNativeStoreReplayContinuesPastTheCachedCollectionTokenAndCertifiesOnlyADonePage() = withNativeStore("native-pages") { f ->
        f.fake.itemPageSize = 2
        // Four items, then the cache: the cached collection token is the cursor that ends the second page.
        val first = f.populated("Paged contacts", people("a", "b", "c", "d"))
        f.upload(people("e", "f", "g"))  // not cached again, so the cached collection token stays at d
        f.removeNative(first)
        val recreated = f.createNative()
        assertEquals(success, f.sync(recreated))
        assertEquals("the listing continues past the page whose cursor equals the cached collection token",
            listOf("a", "b", "c", "d", "e", "f", "g"), f.liveUids(recreated))
        val cursor = requireNotNull(f.cursor())
        f.fake.requests.clear()
        assertEquals(success, f.sync(recreated))
        val lists = f.itemListRequests()
        assertTrue("an incremental request follows a completed listing", lists.isNotEmpty())
        lists.forEach { line -> assertTrue(line, line.substringAfter('?', "").split('&').contains("stoken=$cursor")) }
        f.recache()
        f.fake.requests.clear()
        assertEquals(success, f.sync(recreated))
        assertEquals(emptyList<String>(), f.itemListRequests())
    }

    @Test
    fun contactsNativeStoreStalledReplayLeavesNoMarkerAndRetriesExactly() = withNativeStore("native-stalled") { f ->
        f.fake.itemPageSize = 2
        val native = f.populated("Stalled contacts", people("a", "b", "c", "d"))
        f.hardDelete(native, "a")
        f.hardDelete(native, "b")
        f.clearSlot(native)
        f.upload(people("e"))
        f.recache()
        f.fake.stallItemList(f.colUid, FakeEtebaseServer.Stall.SAME_CURSOR)
        assertEquals(SyncManager.ProviderOutcome.FAILURE, f.sync(native))
        assertTrue(f.slot(native)?.isNotEmpty() != true)
        f.fake.stallItemList(f.colUid, null)
        assertEquals(success, f.sync(native))
        assertEquals("the retry after a stalled listing restores every live contact exactly once",
            listOf("a", "b", "c", "d", "e"), f.liveUids(native))
    }

    @Test
    fun contactsNativeStoreCancelledReplayLeavesNoMarkerAndKeepsTheEdit() = withNativeStore("native-cancelled") { f ->
        val native = f.populated("Cancelled contacts", people("a", "b", "c", "d"))
        f.hardDelete(native, "a")
        f.clearSlot(native)
        f.upload(people("e"))
        f.recache()
        val hold = f.holdItemList()
        val run = f.syncInBackground(native)
        hold.awaitArrival()
        assertTrue(f.liveUids(native).contains("c"))
        f.addPhone(f.rawId(native, "c"), "5550103")
        run.first.interrupt()
        hold.release()
        val outcome = f.join(run)
        assertTrue("the interrupted run ended with a provider outcome, not a crash: $outcome",
            outcome is SyncManager.ProviderOutcome)
        assertTrue("the interrupted run did not complete: $outcome", outcome != success)
        assertTrue(f.slot(native)?.isNotEmpty() != true)
        assertEquals(success, f.sync(native))
        assertEquals("the retry after a cancelled listing restores every live contact exactly once",
            listOf("a", "b", "c", "d", "e"), f.liveUids(native))
        assertTrue(f.phones(f.rawId(native, "c")).contains("5550103"))
        assertTrue(f.serverContent("c").contains("5550103"))
    }

    @Test
    fun contactsNativeStoreReplayKeepsALateEditOfARowDeletedOnTheServer() = withNativeStore("native-late-tombstone") { f ->
        val native = f.populated("Tombstone contacts", people("a", "b", "c", "d", "e"))
        f.clearSlot(native)
        f.deleteRemote("e")
        f.recache()
        val hold = f.holdItemList()
        val run = f.syncInBackground(native)
        hold.awaitArrival()
        f.addPhone(f.rawId(native, "e"), "5550107")
        hold.release()
        assertEquals(success, f.join(run))
        assertTrue("a native edit made during the listing outlives the server's deletion",
            f.liveUids(native).contains("e"))
        assertTrue(f.phones(f.rawId(native, "e")).contains("5550107"))
        assertTrue(f.dirty(f.rawId(native, "e")))
        // Local wins: the next run uploads the edited row again.
        assertEquals(success, f.sync(native))
        assertTrue(f.liveUids(native).contains("e"))
        assertFalse(f.serverDeleted("e"))
        assertTrue(f.serverContent("e").contains("5550107"))
    }

    @Test
    fun contactsNativeStoreReplayKeepsALateMembershipEditOfAContactSharedWithAnotherGroup() = withNativeStore("native-shared-member") { f ->
        val native = f.populated("Shared member contacts", people("a", "b", "c", "d") +
            ("g" to nativeGroupVcard("g", "Group G", listOf("a", "c"))) +
            ("h" to nativeGroupVcard("h", "Group H", listOf("a"))))
        f.clearSlot(native)
        // Another device renames G, so G's members are applied again while C's new H membership is pending.
        f.changeRemote("g", nativeGroupVcard("g", "Group G renamed", listOf("a", "c")))
        f.recache()
        val hold = f.holdItemList()
        val run = f.syncInBackground(native)
        hold.awaitArrival()
        val h = f.groupId(native, "h")
        assertTrue(f.members(native, f.groupId(native, "g")).contains("c"))
        assertFalse(f.members(native, h).contains("c"))
        f.addToGroup(f.rawId(native, "c"), h)
        hold.release()
        assertEquals(success, f.join(run))
        assertTrue("applying another group keeps a membership edit made during the listing",
            f.members(native, f.groupId(native, "h")).contains("c"))
        assertEquals(setOf("a", "c"), f.members(native, f.groupId(native, "g")))
        // Next run: the cursor equals the cached collection token, so the fetch is skipped.
        assertEquals(success, f.sync(native))
        assertEquals(setOf("a", "c"), f.members(native, f.groupId(native, "h")))
        assertEquals(setOf("a", "c"), f.members(native, f.groupId(native, "g")))
        assertTrue(f.serverContent("h").contains("urn:uuid:c"))
        assertTrue(f.serverContent("h").contains("urn:uuid:a"))
        assertTrue(f.serverContent("g").contains("urn:uuid:c"))
        // A refreshed collection makes the fetch return the uploaded revisions.
        f.recache()
        assertEquals(success, f.sync(native))
        assertEquals(setOf("a", "c"), f.members(native, f.groupId(native, "h")))
        assertEquals(setOf("a", "c"), f.members(native, f.groupId(native, "g")))
    }

    @Test
    fun contactsNativeStoreReplayAppliesBothServerAddedSharedMembers() {
        withNativeStore("native-both-shared") { f ->
            val native = f.populated("Both shared contacts", people("a", "b", "c", "d") +
                ("g" to nativeGroupVcard("g", "Group G", listOf("a"))) +
                ("h" to nativeGroupVcard("h", "Group H", listOf("c"))))
            // Each group gains the other group's member on the server, so either application order exposes a wipe.
            f.changeRemote("g", nativeGroupVcard("g", "Group G", listOf("a", "c")))
            f.changeRemote("h", nativeGroupVcard("h", "Group H", listOf("c", "a")))
            f.recache()
            f.clearSlot(native)
            fun memberships() = mapOf(
                "g" to f.members(native, f.groupId(native, "g")),
                "h" to f.members(native, f.groupId(native, "h")))
            val complete = mapOf("g" to setOf("a", "c"), "h" to setOf("a", "c"))
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals("both groups keep every server member", complete, memberships())
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals(complete, memberships())
            listOf("g", "h").forEach { group ->
                assertTrue(f.serverContent(group).contains("urn:uuid:a"))
                assertTrue(f.serverContent(group).contains("urn:uuid:c"))
            }
            f.recache()
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals(complete, memberships())
        }
    }

    @Test
    fun contactsNativeStoreReplayKeepsALateGroupEditWithIncomingServerMembers() {
        withNativeStore("native-late-group-edit") { f ->
            val native = f.populated("Late group edit contacts",
                people("a", "b", "c") + ("h" to nativeGroupVcard("h", "Group H", listOf("a"))))
            f.changeRemote("h", nativeGroupVcard("h", "Group H", listOf("a", "b")))
            f.recache()
            f.clearSlot(native)
            val hold = f.holdItemList()
            f.fake.requests.clear()
            val run = f.syncInBackground(native)
            hold.awaitArrival()
            f.retitleGroup(f.groupId(native, "h"), "Local title")
            hold.release()
            assertEquals(success, f.join(run))
            assertEquals("a group edited during the listing keeps the server's members",
                setOf("a", "b"), f.members(native, f.groupId(native, "h")))
            assertEquals("Local title", f.groupTitle(f.groupId(native, "h")))
            assertTrue(f.groupDirty(f.groupId(native, "h")))
            // Next run: the cursor equals the cached collection token, so the fetch is skipped.
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertTrue(f.serverContent("h").contains("urn:uuid:b"))
            assertTrue(f.serverContent("h").contains("Local title"))
            assertEquals(setOf("a", "b"), f.members(native, f.groupId(native, "h")))
            f.recache()
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals(setOf("a", "b"), f.members(native, f.groupId(native, "h")))
            assertEquals("Local title", f.groupTitle(f.groupId(native, "h")))
        }
    }

    @Test
    fun contactsNativeStoreReplayKeepsALateMembershipRemovalAgainstTheServerList() {
        withNativeStore("native-late-removal") { f ->
            val native = f.populated("Late removal contacts", people("a", "b", "c", "d") +
                ("g" to nativeGroupVcard("g", "Group G", listOf("a", "c"))) +
                ("h" to nativeGroupVcard("h", "Group H", listOf("a", "c"))))
            f.changeRemote("h", nativeGroupVcard("h", "Group H renamed", listOf("a", "c")))
            f.recache()
            f.clearSlot(native)
            val hold = f.holdItemList()
            f.fake.requests.clear()
            val run = f.syncInBackground(native)
            hold.awaitArrival()
            val h = f.groupId(native, "h")
            assertTrue(f.members(native, h).contains("c"))
            f.removeFromGroup(f.rawId(native, "c"), h)
            hold.release()
            assertEquals(success, f.join(run))
            assertEquals("a membership removed during the listing stays removed",
                setOf("a"), f.members(native, f.groupId(native, "h")))
            assertEquals(setOf("a", "c"), f.members(native, f.groupId(native, "g")))
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertFalse(f.serverContent("h").contains("urn:uuid:c"))
            assertTrue(f.serverContent("h").contains("urn:uuid:a"))
            f.recache()
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals(setOf("a"), f.members(native, f.groupId(native, "h")))
            assertEquals(setOf("a", "c"), f.members(native, f.groupId(native, "g")))
        }
    }

    @Test
    fun contactsNativeStoreRetryNeverUploadsAnUnreconciledGroupEdit() {
        withNativeStore("native-unreconciled-retry") { f ->
            f.fake.itemPageSize = 2
            val native = f.populated("Unreconciled retry contacts",
                people("a", "b", "c", "d") + ("h" to nativeGroupVcard("h", "Group H", listOf("a"))))
            // Listing order is the order of the last upload: a, b, c, d, then the changed H, then e and f.
            // With two entries a page, H is applied on page three before page four is held.
            f.changeRemote("h", nativeGroupVcard("h", "Group H", listOf("a", "b")))
            f.upload(people("e", "f"))
            f.recache()
            f.clearSlot(native)
            val hold = f.fake.hold("GET", nativeItemList, skip = 3)
            f.fake.requests.clear()
            val run = f.syncInBackground(native)
            hold.awaitArrival()
            assertTrue(f.liveUids(native).containsAll(listOf("a", "b", "c", "d")))
            val h = f.groupId(native, "h")
            assertEquals(setOf("a"), f.members(native, h))
            f.retitleGroup(h, "Local title")
            run.first.interrupt()
            hold.release()
            val outcome = f.join(run)
            assertTrue("the interrupted run ended with a provider outcome, not a crash: $outcome",
                outcome is SyncManager.ProviderOutcome)
            assertTrue("the interrupted run did not complete: $outcome", outcome != success)
            assertTrue(f.slot(native)?.isNotEmpty() != true)
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertTrue("the retry does not upload the group before its server members are merged",
                f.serverContent("h").contains("urn:uuid:b"))
            assertEquals(setOf("a", "b"), f.members(native, f.groupId(native, "h")))
            assertEquals("Local title", f.groupTitle(f.groupId(native, "h")))
            assertTrue(f.groupDirty(f.groupId(native, "h")))
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertTrue(f.serverContent("h").contains("urn:uuid:b"))
            assertTrue(f.serverContent("h").contains("Local title"))
            f.recache()
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals(setOf("a", "b"), f.members(native, f.groupId(native, "h")))
            assertEquals("Local title", f.groupTitle(f.groupId(native, "h")))
        }
    }

    @Test
    fun contactsNativeStoreReplayKeepsALocalRemovalWhoseServerListStillHasTheMember() {
        withNativeStore("native-durable-removal") { f ->
            val native = f.populated("Durable removal contacts",
                people("a", "b", "c") + ("g" to nativeGroupVcard("g", "Group G", listOf("a", "c"))))
            val g = f.groupId(native, "g")
            f.removeFromGroup(f.rawId(native, "c"), g)
            assertEquals(setOf("a"), f.members(native, g))
            assertEquals(setOf("a", "c"), f.cachedMembers(native, g))
            f.clearSlot(native)
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals(setOf("a"), f.members(native, f.groupId(native, "g")))
            assertTrue(f.liveUids(native).contains("c"))
            assertTrue(f.groupDirty(f.groupId(native, "g")))
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertFalse(f.serverContent("g").contains("urn:uuid:c"))
            assertTrue(f.serverContent("g").contains("urn:uuid:a"))
            f.recache()
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals(setOf("a"), f.members(native, f.groupId(native, "g")))
        }
    }

    @Test
    fun contactsNativeStoreReplayNeverTurnsAPartlyAppliedServerMemberIntoALocalAddition() {
        withNativeStore("native-partly-applied") { f ->
            val native = f.populated("Partly applied contacts",
                people("a", "b", "c") + ("h" to nativeGroupVcard("h", "Group H", listOf("a"))))
            val h = f.groupId(native, "h")
            assertEquals(setOf("a"), f.members(native, h))
            assertEquals(setOf("a"), f.cachedMembers(native, h))
            // The prefix of an interrupted reconciliation against S0 = {a, b}: b's membership row was
            // inserted, its cached row was not, and S0 is still pending.
            f.insertMembershipAsSyncAdapter(native, f.rawId(native, "b"), h)
            f.stagePendingAsSyncAdapter(native, h, listOf("a", "b"))
            assertEquals(setOf("a", "b"), f.members(native, h))
            assertEquals(setOf("a"), f.cachedMembers(native, h))
            assertTrue(f.pendingMembers(h) != null)
            assertFalse(f.dirty(f.rawId(native, "b")))
            assertFalse(f.groupDirty(h))
            // Meanwhile the server list is S1 = {a}.
            f.changeRemote("h", nativeGroupVcard("h", "Group H", listOf("a")))
            f.recache()
            f.clearSlot(native)
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals("a partly applied server member is not kept as a local addition",
                setOf("a"), f.members(native, f.groupId(native, "h")))
            assertTrue(f.liveUids(native).contains("b"))
            assertFalse(f.groupDirty(f.groupId(native, "h")))
            assertEquals(emptyList<String>(), f.itemUploadRequests())
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals(emptyList<String>(), f.itemUploadRequests())
            assertFalse(f.serverContent("h").contains("urn:uuid:b"))
            f.recache()
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals(setOf("a"), f.members(native, f.groupId(native, "h")))
            assertFalse(f.serverContent("h").contains("urn:uuid:b"))
        }
    }

    @Test
    fun contactsNativeStoreReplayWithholdsAnUploadedGroupWhoseDirtyFlagWasNotCleared() {
        withNativeStore("native-uncleared-upload") { f ->
            val native = f.populated("Uncleared upload contacts",
                people("a", "b", "c") + ("h" to nativeGroupVcard("h", "Group H", listOf("a"))))
            val h = f.groupId(native, "h")
            f.keepDirtyWithoutETagAsSyncAdapter(native, h)
            // Setup guards: a server-known filename, no eTag, still dirty, members {a}.
            assertTrue(f.groupFileNameAndETag(h).first != null)
            assertEquals(null, f.groupFileNameAndETag(h).second)
            assertTrue(f.groupDirty(h))
            assertEquals(setOf("a"), f.members(native, h))
            // Meanwhile another device adds b on the server.
            f.changeRemote("h", nativeGroupVcard("h", "Group H", listOf("a", "b")))
            f.recache()
            f.clearSlot(native)
            f.fake.requests.clear()  // boundary: only the replay's requests count
            assertEquals(success, f.sync(native))
            assertTrue("a replay never uploads a server-known group before its server members are merged",
                f.serverContent("h").contains("urn:uuid:b"))
            assertEquals(setOf("a", "b"), f.members(native, f.groupId(native, "h")))
            assertTrue(f.groupDirty(f.groupId(native, "h")))
            assertTrue(f.slot(native)?.isNotEmpty() == true)
            // The next run uploads the merged list.
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertTrue(f.serverContent("h").contains("urn:uuid:a"))
            assertTrue(f.serverContent("h").contains("urn:uuid:b"))
            assertFalse(f.groupDirty(f.groupId(native, "h")))
            f.recache()
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals(setOf("a", "b"), f.members(native, f.groupId(native, "h")))
        }
        contactAndGroupEditsMadeDuringUploadStayQueued()
        calendarEditMadeDuringUploadStaysQueued()
    }

    private fun contactAndGroupEditsMadeDuringUploadStayQueued() = withNativeStore("native-upload-race") { f ->
        val native = f.populated("Contacts upload", people("a", "b", "c", "d") +
            ("h" to nativeGroupVcard("h", "Group H", listOf("a"))))
        val group = f.groupId(native, "h")
        val a = f.rawId(native, "a")
        val b = f.rawId(native, "b")
        f.addPhone(a, "5550101")
        f.retitleGroup(group, "Title being sent")
        // Give the run an incremental listing that includes the batch it is about to send.
        f.changeRemote("d", nativeVcard("d", "Person d from the server"))
        f.recache()
        f.fake.requests.clear()
        val hold = f.holdUpload()
        val run = f.syncInBackground(native)
        try {
            hold.awaitArrival()
            f.addPhone(a, "5550102")
            f.retitleGroup(group, "Title changed in flight")
            f.removeFromGroup(a, group)
            f.addToGroup(b, group)
        } finally {
            hold.release()
        }
        assertEquals(success, f.join(run))
        assertTrue(f.itemListRequests().isNotEmpty())
        assertEquals(1, f.itemUploadRequests().size)
        assertTrue("the accepted contact is the payload sent before the edit", f.serverContent("a").contains("5550101"))
        assertFalse(f.serverContent("a").contains("5550102"))
        assertEquals("Title changed in flight", f.groupTitle(group))
        assertTrue(f.groupDirty(group))
        assertEquals(setOf("b"), f.members(native, group))
        assertEquals(setOf("a"), f.cachedMembers(native, group))
        assertEquals("1", f.rawString(a, ContactsContract.RawContacts.DIRTY))

        f.recache()
        val listings = f.itemListRequests().size
        assertEquals(success, f.sync(native))
        assertEquals("the upload without a listing leaves the contact revisions for the next fetch",
            listings, f.itemListRequests().size)
        assertTrue(f.serverContent("a").contains("5550102"))
        assertTrue(f.serverContent("h").contains("Title changed in flight"))
        assertTrue(f.serverContent("h").contains("urn:uuid:b"))
        assertFalse(f.serverContent("h").contains("urn:uuid:a"))
        assertEquals(setOf("b"), f.cachedMembers(native, group))
        assertFalse("a quiet group acknowledgment clears the dirty flag", f.groupDirty(group))

        // A membership-only edit dirties the raw contacts. The group row itself can acknowledge cleanly.
        f.retitleGroup(group, "Stable title")
        f.changeRemote("d", nativeVcard("d", "Person d updated again"))
        f.recache()
        val membershipHold = f.holdUpload()
        val membershipRun = f.syncInBackground(native)
        try {
            membershipHold.awaitArrival()
            f.removeFromGroup(b, group)
            f.addToGroup(a, group)
            assertTrue("adding membership dirties the raw contact", f.dirty(a))
            assertTrue("removing membership dirties the raw contact", f.dirty(b))
        } finally {
            membershipHold.release()
        }
        assertEquals(success, f.join(membershipRun))
        assertTrue("the held upload also fetches the earlier contact revisions", f.itemListRequests().size > listings)
        assertFalse(f.groupDirty(group))
        assertEquals(setOf("a"), f.members(native, group))
        assertEquals(setOf("b"), f.cachedMembers(native, group))
        assertTrue("the earlier contact revision leaves the membership addition queued", f.dirty(a))
        assertTrue("the earlier contact revision leaves the membership removal queued", f.dirty(b))
        assertEquals(success, f.sync(native))
        assertTrue(f.serverContent("h").contains("urn:uuid:a"))
        assertFalse(f.serverContent("h").contains("urn:uuid:b"))
    }

    private fun calendarEditMadeDuringUploadStaysQueued() = withNativeStore("calendar-upload-race") { f ->
        fun ics(uid: String, title: String) =
            "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\nUID:$uid\r\n" +
                "DTSTAMP:20300101T000000Z\r\nDTSTART:20300101T100000Z\r\nDTEND:20300101T110000Z\r\n" +
                "SUMMARY:$title\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
        f.book("Calendar upload", listOf("event" to ics("event", "Original"), "sibling" to ics("sibling", "Sibling")),
            Constants.ETEBASE_TYPE_CALENDAR)
        val account = requireNotNull(f.main)
        val provider = requireNotNull(f.context.contentResolver.acquireContentProviderClient(CalendarContract.AUTHORITY))
        try {
            val cached = synchronized(f.cache) { f.cache.collectionGet(f.colMgr, f.colUid) }
            LocalCalendar.create(account, provider, cached)
            val local = requireNotNull(LocalCalendar.findByName(account, provider, LocalCalendar.Factory, f.colUid))
            fun sync() = CalendarSyncManager(f.context, account, AccountSettings(f.context, account), Bundle(),
                CalendarContract.AUTHORITY, SyncResult(), local, f.fake.baseUrl.toHttpUrl()).use { it.performSync() }
            assertEquals(success, sync())
            val id = requireNotNull(local.findByUid("event")?.id)
            fun edit(title: String) {
                assertEquals(1, f.context.contentResolver.update(ContentUris.withAppendedId(Events.CONTENT_URI, id),
                    ContentValues().apply { put(Events.TITLE, title) }, null, null))
            }
            edit("Title being sent")
            f.changeRemote("sibling", ics("sibling", "Updated elsewhere"))
            f.recache()
            f.fake.requests.clear()
            val hold = f.holdUpload()
            val outcome = AtomicReference<Any?>()
            val thread = Thread { outcome.set(try { sync() } catch (t: Throwable) { t }) }
            thread.start()
            try {
                hold.awaitArrival()
                edit("Title changed in flight")
            } finally {
                hold.release()
                thread.join(60_000)
                if (thread.isAlive) thread.interrupt()
            }
            assertFalse(thread.isAlive)
            assertEquals(success, outcome.get())
            assertTrue(f.itemListRequests().isNotEmpty())
            assertEquals(1, f.itemUploadRequests().size)
            assertTrue(f.serverContent("event").contains("SUMMARY:Title being sent"))
            assertEquals("Title changed in flight", local.findById(id).event?.summary)
            assertTrue(local.hasPendingUpload(id))

            f.recache()
            assertEquals(success, sync())
            assertTrue(f.serverContent("event").contains("SUMMARY:Title changed in flight"))
            assertFalse(local.hasPendingUpload(id))
        } finally {
            provider.delete(CalendarContract.Calendars.CONTENT_URI.buildUpon()
                .appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
                .appendQueryParameter(CalendarContract.Calendars.ACCOUNT_NAME, account.name)
                .appendQueryParameter(CalendarContract.Calendars.ACCOUNT_TYPE, account.type).build(),
                "${CalendarContract.Calendars.ACCOUNT_NAME}=? AND ${CalendarContract.Calendars.ACCOUNT_TYPE}=?",
                arrayOf(account.name, account.type))
            provider.release()
        }
    }

    @Test
    fun contactsNativeStoreGenerationChangeBeforePreReconciliationStopsBeforeListing() {
        withNativeStore("native-generation-prefix") { f ->
            val native = f.populated("Generation prefix contacts",
                people("a", "b", "c") + ("h" to nativeGroupVcard("h", "Group H", listOf("a"))))
            val h = f.groupId(native, "h")
            // The prefix of an interrupted reconciliation against S0 = {a, b}: b's membership row was
            // inserted, its cached row was not, and S0 is still pending.
            f.insertMembershipAsSyncAdapter(native, f.rawId(native, "b"), h)
            f.stagePendingAsSyncAdapter(native, h, listOf("a", "b"))
            val s0 = requireNotNull(f.pendingMembers(h))
            // Setup guards.
            assertEquals(setOf("a", "b"), f.members(native, h))
            assertEquals(setOf("a"), f.cachedMembers(native, h))
            assertFalse(f.groupDirty(h))
            // Meanwhile the server list is S1 = {a}.
            f.changeRemote("h", nativeGroupVcard("h", "Group H", listOf("a")))
            f.recache()
            f.clearSlot(native)
            f.fake.requests.clear()  // boundary: only the measured run's requests count
            val outcome = f.syncWithMainGenerationReplacedAfterCapture(native)
            assertEquals("a run that cannot first finish the pending server list never lists the server",
                emptyList<String>(), f.itemListRequests())
            assertTrue("the pending server list S0 is kept for its own reconciliation",
                f.pendingMembers(h)?.contentEquals(s0) == true)
            assertEquals(emptyList<String>(), f.itemUploadRequests())
            assertTrue("the stopped run did not report success: $outcome", outcome != success)
            assertTrue(f.slot(native)?.isNotEmpty() != true)
            assertEquals(setOf("a", "b"), f.members(native, h))
            assertEquals(setOf("a"), f.cachedMembers(native, h))
            // The retry with the restored generation finishes S0 first, then takes S1.
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals("a partly applied server member is not kept as a local addition",
                setOf("a"), f.members(native, f.groupId(native, "h")))
            assertFalse(f.groupDirty(f.groupId(native, "h")))
            assertEquals(emptyList<String>(), f.itemUploadRequests())
            assertTrue(f.slot(native)?.isNotEmpty() == true)
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals(emptyList<String>(), f.itemUploadRequests())
            assertFalse(f.serverContent("h").contains("urn:uuid:b"))
            f.recache()
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals(setOf("a"), f.members(native, f.groupId(native, "h")))
        }
    }

    @Test
    fun contactsNativeStoreReplayKeepsADirtyRowEditMadeDuringTheListing() = withNativeStore("native-dirty-row") { f ->
        val native = f.populated("Dirty row contacts", people("a", "b", "c", "d", "e", "f"))
        f.clearSlot(native)
        f.changeRemote("f", nativeVcard("f", "Person f renamed elsewhere"))
        f.recache()
        val hold = f.holdItemList()
        val run = f.syncInBackground(native)
        hold.awaitArrival()
        f.addPhone(f.rawId(native, "f"), "5550104")
        hold.release()
        assertEquals(success, f.join(run))
        assertTrue("a native edit made during the listing is kept",
            f.phones(f.rawId(native, "f")).contains("5550104"))
        assertTrue(f.dirty(f.rawId(native, "f")))
        assertEquals(success, f.sync(native))
        assertTrue(f.serverContent("f").contains("5550104"))
        // #934 addition, in its own book after the original assertions above.
        runCategoryScenarios(
            "S3 dirty cache-miss hold, listing and release" to { c: CategoryChecks -> cacheMissHoldsThenRecovers(f, c) },
            "S6 observed live unusable item stays held" to { c: CategoryChecks -> observedLiveUnusableItemStaysHeld(f, c) },
            "S7 uncaptured destination never releases" to { c: CategoryChecks -> uncapturedDestinationNeverReleases(f, c) },
        )
    }

    @Test
    fun contactsNativeStoreReplayKeepsAMembershipEditMadeDuringTheListing() = withNativeStore("native-membership") { f ->
        val native = f.populated("Membership contacts",
            people("a", "b", "c", "d") + ("h" to nativeGroupVcard("h", "Group H", listOf("a"))))
        f.clearSlot(native)
        f.changeRemote("h", nativeGroupVcard("h", "Group H renamed", listOf("a")))
        f.recache()
        val hold = f.holdItemList()
        val run = f.syncInBackground(native)
        hold.awaitArrival()
        val group = f.groupId(native, "h")
        assertFalse(f.members(native, group).contains("c"))
        f.addToGroup(f.rawId(native, "c"), group)
        hold.release()
        assertEquals(success, f.join(run))
        assertTrue("a membership edit made during the listing is kept",
            f.members(native, f.groupId(native, "h")).contains("c"))
        // Next run: the cursor equals the cached collection token, so the fetch is skipped.
        assertEquals(success, f.sync(native))
        assertTrue(f.members(native, f.groupId(native, "h")).contains("c"))
        assertTrue(f.serverContent("h").contains("urn:uuid:c"))
        // A refreshed collection makes the fetch return the uploaded revisions.
        f.recache()
        assertEquals(success, f.sync(native))
        assertTrue(f.members(native, f.groupId(native, "h")).contains("c"))
    }

    @Test
    fun contactsNativeStoreReadOnlyReplayKeepsServerGroupContentAndMembership() = withNativeStore("native-read-only") { f ->
        val native = f.populated("Shared contacts",
            people("a", "b", "c", "d") + ("h" to nativeGroupVcard("h", "Group H", listOf("a"))))
        f.changeRemote("h", nativeGroupVcard("h", "Group H renamed", listOf("a")))
        f.fake.setAccessLevel(f.colUid, 0L)
        f.recache()
        LocalAddressBook(f.context, native, null).readOnly = true
        f.clearSlot(native)
        val hold = f.holdItemList()
        f.fake.requests.clear()  // boundary: only the measured run's requests count
        val run = f.syncInBackground(native)
        hold.awaitArrival()
        val group = f.groupId(native, "h")
        f.retitleGroup(group, "Local title")
        f.addToGroup(f.rawId(native, "c"), group)
        hold.release()
        assertEquals(success, f.join(run))
        assertEquals("Group H renamed", f.groupTitle(f.groupId(native, "h")))
        assertEquals(setOf("a"), f.members(native, f.groupId(native, "h")))
        assertEquals(emptyList<String>(), f.itemUploadRequests())
        f.fake.requests.clear()  // a fresh boundary for the second measured run
        assertEquals(success, f.sync(native))
        assertEquals("Group H renamed", f.groupTitle(f.groupId(native, "h")))
        assertEquals(setOf("a"), f.members(native, f.groupId(native, "h")))
        assertEquals(emptyList<String>(), f.itemUploadRequests())
    }

    @Test
    fun contactsNativeStoreReplayNeverCertifiesAReplacedNativeGeneration() = withNativeStore("native-replaced") { f ->
        val first = f.populated("Replaced contacts", people("a", "b", "c", "d"))
        f.clearSlot(first)
        f.upload(people("x"))
        f.recache()
        val hold = f.holdItemList()
        val run = f.syncInBackground(first)
        hold.awaitArrival()
        f.removeNative(first)
        val replacement = f.createNative()
        assertEquals(first, replacement)
        hold.release()
        f.join(run)  // the old run's own outcome is the inherited race, not asserted here
        f.hardDeleteIfPresent(replacement, "a")
        f.hardDeleteIfPresent(replacement, "x")
        assertEquals(success, f.sync(replacement))
        assertEquals("a same-name replacement is refilled, never certified by the old run",
            listOf("a", "b", "c", "d", "x"), f.liveUids(replacement))
    }

    @Test
    fun contactsNativeStoreReplayNeverCertifiesAReplacedMainGeneration() = withNativeStore("native-main-replaced") { f ->
        val native = f.populated("Main replaced contacts", people("a", "b", "c", "d"))
        f.clearSlot(native)
        f.upload(people("x"))
        f.recache()
        val hold = f.holdItemList()
        val run = f.syncInBackground(native)
        hold.awaitArrival()
        val owner = requireNotNull(f.main)
        check(AccountSettings.writeVerified(f.manager, owner, AccountSettings.KEY_CREATION_ID, "${f.generation}-replaced"))
        hold.release()
        f.join(run)
        check(AccountSettings.writeVerified(f.manager, owner, AccountSettings.KEY_CREATION_ID, f.generation))
        f.hardDeleteIfPresent(native, "a")
        f.hardDeleteIfPresent(native, "x")
        assertEquals(success, f.sync(native))
        assertEquals("a run that saw another main generation certifies nothing",
            listOf("a", "b", "c", "d", "x"), f.liveUids(native))
    }

    @Test
    fun contactsNativeStoreMarkerWriteFailureIsADatabaseErrorNotSuccess() = withNativeStore("native-marker-write") { f ->
        val first = f.populated("Marker write contacts", people("a", "b", "c", "d"))
        f.removeNative(first)
        val recreated = f.createNative()
        f.upload(people("e"))
        f.recache()
        ContactsSyncManager.installSyncStateFaultForTest { write -> if (write) android.os.RemoteException("marker write") else null }
        val result = SyncResult()
        assertEquals("a completion marker that could not be stored is a failure, not a success",
            SyncManager.ProviderOutcome.FAILURE, f.sync(recreated, result))
        assertTrue(result.databaseError)
        ContactsSyncManager.installSyncStateFaultForTest(null)
        assertEquals(success, f.sync(recreated))
        assertEquals(listOf("a", "b", "c", "d", "e"), f.liveUids(recreated))
        f.recache()
        f.fake.requests.clear()
        assertEquals(success, f.sync(recreated))
        assertEquals(emptyList<String>(), f.itemListRequests())
    }

    @Test
    fun contactsNativeStoreMarkerReadFailureIsADatabaseErrorBeforeAnyUploadOrListing() = withNativeStore("native-marker-read") { f ->
        val native = f.populated("Marker read contacts", people("a", "b", "c", "d", "e"))
        f.clearSlot(native)
        f.addPhone(f.rawId(native, "c"), "5550106")
        f.changeRemote("e", nativeVcard("e", "Person e renamed elsewhere"))
        f.recache()
        ContactsSyncManager.installSyncStateFaultForTest { write -> if (!write) android.os.RemoteException("marker read") else null }
        f.fake.requests.clear()  // boundary after every setup call and the hook
        val result = SyncResult()
        assertEquals("a completion marker that could not be read fails the run",
            SyncManager.ProviderOutcome.FAILURE, f.sync(native, result))
        assertTrue(result.databaseError)
        assertEquals(emptyList<String>(), f.itemUploadRequests())
        assertEquals(emptyList<String>(), f.itemListRequests())
        assertTrue(f.dirty(f.rawId(native, "c")))
        assertTrue(f.phones(f.rawId(native, "c")).contains("5550106"))
    }
}
