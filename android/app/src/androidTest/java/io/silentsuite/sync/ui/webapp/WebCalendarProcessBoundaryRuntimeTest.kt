package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentResolver
import android.content.Context
import android.os.SystemClock
import android.webkit.WebView
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewFeature
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.AccountSettings.Companion.NotesEditor
import io.silentsuite.sync.App
import io.silentsuite.sync.ui.ExactAccountIdentity
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/** The shell runner stops the app between these methods. The debug APK for this lane has no bundle. */
@RunWith(AndroidJUnit4::class)
class WebCalendarProcessBoundaryRuntimeTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val manager = AccountManager.get(context)
    private val fixture = context.getSharedPreferences("web_calendar_process_fixture", Context.MODE_PRIVATE)
    private val startupProbe get() = File(context.noBackupFilesDir, WebCalendar.STARTUP_PROBE_FILE)
    private val calendar get() = WebCalendar.get()

    @Test fun recordsAnOpenChoiceAndAConfirmedDeletionBeforeProcessDeath() {
        assertNull(calendar.bundle())
        val nonce = System.nanoTime()
        val kept = addRow("kept", nonce)
        val removed = addRow("removed", nonce)
        check(!startupProbe.exists())
        startupProbe.writeText("${App.processEpoch}\n")
        check(fixture.edit().putString("nonce", nonce.toString()).putString("epoch", App.processEpoch).commit())
        withFixtureBundle {
            val cookieWritten = CountDownLatch(1)
            val cookieAccepted = AtomicBoolean()
            val names = main {
                if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
                    assertEquals(WebCalendar.Availability.UNSUPPORTED_WEBVIEW, calendar.availability(kept))
                    assertFalse(calendar.enable(kept))
                    assertFalse(calendar.enable(removed))
                    null
                } else {
                    assertTrue(calendar.enable(kept))
                    assertTrue(calendar.enable(removed))
                    val store = ProfileStore.getInstance()
                    val keepName = checkNotNull(calendar.enabledProfile(kept)).name
                    val deleteName = checkNotNull(calendar.enabledProfile(removed)).name
                    store.getOrCreateProfile(keepName).cookieManager.setCookie(
                        ORIGIN, "process-boundary=kept; Max-Age=3600; Path=/; Secure",
                    ) { accepted ->
                        cookieAccepted.set(accepted)
                        cookieWritten.countDown()
                    }
                    store.getOrCreateProfile(deleteName)
                    keepName to deleteName
                }
            }
            if (names != null) {
                val (keepName, deleteName) = names
                assertTrue("WebView did not answer the fixture cookie write", cookieWritten.await(10, TimeUnit.SECONDS))
                assertTrue("WebView refused the fixture cookie", cookieAccepted.get())
                // Chromium commits the profile catalog separately from CookieManager.flush().
                // Establish both entries on disk before leaving a choice open and forcing a restart.
                awaitPersistedProfileNames(setOf(keepName, deleteName))
                main {
                    val store = ProfileStore.getInstance()
                    val cookies = checkNotNull(store.getProfile(keepName)).cookieManager
                    assertTrue(cookies.getCookie(ORIGIN).orEmpty().contains("process-boundary=kept"))
                    cookies.flush()
                    assertTrue(AccountSettings.writeNotesEditor(manager, kept.account(), kept.creationId, keepName, NotesEditor.WEB))
                    val toKeep = checkNotNull(calendar.beginChoice(kept))
                    assertEquals(toKeep.profile.name, keepName)
                    assertEquals(WebCalendarProfileState.ASKING_ACTIVE, calendar.enabledProfile(kept)?.state)
                    WebHomeGateOverride.forceOff = true
                    try {
                        assertEquals(WebCalendar.Availability.BUILD_DISABLED, calendar.availability(removed))
                        assertFalse(calendar.allowsRemoval(removed))
                        val toDelete = checkNotNull(calendar.beginChoice(removed))
                        assertEquals(WebCalendarProfileState.DELETE, calendar.settleChoice(toDelete, delete = true)?.state)
                        assertTrue(calendar.allowsRemoval(removed))
                    } finally {
                        WebHomeGateOverride.forceOff = false
                    }
                    assertTrue(deleteName in store.allProfileNames)
                    check(fixture.edit().putString("keepProfile", keepName).putString("deleteProfile", deleteName).commit())
                }
            }
        }
        assertTrue(manager.removeAccountExplicitly(removed.account()))
    }

    private fun awaitPersistedProfileNames(expected: Set<String>, absent: Set<String> = emptySet()) {
        // Test-only read of Chromium WebView's preferences under the app data directory.
        val catalog = File(context.dataDir, "app_webview/pref_store")
        val deadline = SystemClock.uptimeMillis() + 30_000
        while (true) {
            val names = runCatching {
                val entries = JSONObject(catalog.readText()).getJSONObject("profile").getJSONArray("list")
                (0 until entries.length()).map { entries.getJSONObject(it).getString("name") }
            }.getOrDefault(emptyList())
            if (names.containsAll(expected) && absent.none { it in names }) return
            if (SystemClock.uptimeMillis() >= deadline)
                throw AssertionError("WebView did not commit the expected profile catalog before restart")
            SystemClock.sleep(100)
        }
    }

    private fun startupsSince(previous: String): Int {
        val epochs = startupProbe.readLines()
        assertEquals("Each probe entry is a distinct app process", epochs.distinct(), epochs)
        assertEquals("The reader ran Application startup", App.processEpoch, epochs.last())
        val previousIndex = epochs.indexOf(previous)
        assertTrue("The reader started after the named writer process", previousIndex in 0 until epochs.lastIndex)
        return epochs.lastIndex - previousIndex
    }

    @Test fun nextStartupKeepsUnconfirmedDataAndDeletesTheConfirmedProfile() {
        val nonce = checkNotNull(fixture.getString("nonce", null)).toLong()
        val kept = row("kept", nonce)
        val removed = row("removed", nonce)
        try {
            val writer = checkNotNull(fixture.getString("epoch", null))
            val startupCount = startupsSince(writer)
            assertNull(calendar.bundle())
            assertTrue(calendar.current(kept))
            assertFalse(calendar.current(removed))
            assertNull(manager.getUserData(kept.account(), AccountSettings.KEY_WEB_CALENDAR_ENABLED))
            val keepName = fixture.getString("keepProfile", null)
            val deleteName = fixture.getString("deleteProfile", null)
            withFixtureBundle {
                main {
                    if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
                        assertEquals(WebCalendar.Availability.UNSUPPORTED_WEBVIEW, calendar.availability(kept))
                        assertNull(keepName)
                        assertNull(deleteName)
                        assertNull(calendar.ownProfile(kept))
                    } else {
                        val store = ProfileStore.getInstance()
                        val keptProfile = checkNotNull(keepName)
                        val names = store.allProfileNames
                        val deleteState = calendar.records()!!.singleOrNull { it.name == deleteName }?.state
                        val providerVersion = WebView.getCurrentWebViewPackage()?.versionName
                        assertTrue("Kept profile survived restart (WebView $providerVersion)", keptProfile in names)
                        assertFalse("Confirmed profile remains after startup (WebView $providerVersion, ledger state $deleteState)",
                            checkNotNull(deleteName) in names)
                        // Android can start the app between instrumentation steps. On the first
                        // startup only the deletion request can have run, while a later startup can
                        // also have observed the profile absent and removed its tombstone.
                        if (startupCount == 1 || deleteState != null)
                            assertEquals(WebCalendarProfileState.DELETE, deleteState)
                        val profile = checkNotNull(calendar.ownProfile(kept))
                        assertEquals(keepName, profile.name)
                        assertEquals(WebCalendarProfileState.KEPT, profile.state)
                        assertTrue(calendar.notesLossWarning(profile))
                        assertEquals(NotesEditor.WEB, AccountSettings.notesEditor(manager, kept.account(), kept.creationId))
                        assertNull(calendar.enabledProfile(kept))
                        assertTrue(calendar.recover(profile.offer(), kept))
                        assertEquals(keepName, calendar.enabledProfile(kept)?.name)
                        val cookie = store.getProfile(keptProfile)!!.cookieManager.getCookie(ORIGIN)
                        assertTrue(cookie.orEmpty().contains("process-boundary=kept"))
                        assertEquals(WebCalendarProfileState.DELETE,
                            calendar.settleChoice(checkNotNull(calendar.beginChoice(kept)), delete = true)?.state)
                        assertTrue(keptProfile in store.allProfileNames)
                        assertEquals(NotesEditor.WEB, AccountSettings.notesEditor(manager, kept.account(), kept.creationId))
                    }
                }
                if (keepName != null && deleteName != null)
                    awaitPersistedProfileNames(setOf(keepName), absent = setOf(deleteName))
            }
            check(fixture.edit().putString("sweepEpoch", App.processEpoch).commit())
        } catch (failure: Throwable) {
            if (calendar.current(kept)) manager.removeAccountExplicitly(kept.account())
            throw failure
        } finally {
            if (calendar.current(removed)) manager.removeAccountExplicitly(removed.account())
        }
    }

    @Test fun laterStartupConfirmsTheProfileIsGoneAndClearsTheDeletionRecord() {
        val writer = checkNotNull(fixture.getString("epoch", null))
        val sweeper = checkNotNull(fixture.getString("sweepEpoch", null))
        assertTrue(startupsSince(writer) > 1)
        val startupsSinceDelete = startupsSince(sweeper)
        val kept = row("kept", checkNotNull(fixture.getString("nonce", null)).toLong())
        val deleteName = fixture.getString("deleteProfile", null)
        val keepName = fixture.getString("keepProfile", null)
        main {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
                checkNotNull(deleteName)
                assertFalse("The confirmed profile is absent after a later startup",
                    deleteName in ProfileStore.getInstance().allProfileNames)
                assertFalse("This startup cleared the deletion record",
                    calendar.records()!!.any { it.name == deleteName })
                val notesDelete = calendar.records()!!.singleOrNull { it.name == keepName }?.state
                if (startupsSinceDelete == 1 || notesDelete != null) {
                    assertEquals(WebCalendarProfileState.DELETE, notesDelete)
                    assertEquals(NotesEditor.WEB, AccountSettings.notesEditor(manager, kept.account(), kept.creationId))
                } else {
                    assertFalse(keepName in ProfileStore.getInstance().allProfileNames)
                    assertEquals(NotesEditor.NATIVE, AccountSettings.notesEditor(manager, kept.account(), kept.creationId))
                }
            } else {
                assertNull(deleteName)
                assertNull(keepName)
            }
        }
        if (keepName != null) awaitPersistedProfileNames(emptySet(), absent = setOf(keepName))
        check(fixture.edit().putString("confirmEpoch", App.processEpoch).commit())
    }

    @Test fun confirmedDeletionOfTheNotesProfileRestoresNativeCustodyOnItsExactRow() {
        val kept = row("kept", checkNotNull(fixture.getString("nonce", null)).toLong())
        try {
            val previous = checkNotNull(fixture.getString("confirmEpoch", null))
            startupsSince(previous)
            assertTrue(calendar.current(kept))
            val keepName = fixture.getString("keepProfile", null)
            if (keepName != null) {
                main {
                    assertFalse(keepName in ProfileStore.getInstance().allProfileNames)
                    assertFalse(calendar.records()!!.any { it.name == keepName })
                }
            }
            assertEquals(NotesEditor.NATIVE, AccountSettings.notesEditor(manager, kept.account(), kept.creationId))
        } finally {
            if (calendar.current(kept)) assertTrue(manager.removeAccountExplicitly(kept.account()))
            check(startupProbe.delete())
            check(fixture.edit().clear().commit())
        }
    }

    private fun row(label: String, nonce: Long) =
        ExactAccountIdentity(App.accountType, "web-calendar-process-$label-$nonce@example.invalid", "$label-$nonce")

    private fun addRow(label: String, nonce: Long): ExactAccountIdentity {
        val row = row(label, nonce)
        val account = row.account()
        check(manager.addAccountExplicitly(account, null, null))
        for (adapter in ContentResolver.getSyncAdapterTypes().filter { it.accountType == account.type }) {
            ContentResolver.setSyncAutomatically(account, adapter.authority, false)
            ContentResolver.setIsSyncable(account, adapter.authority, 0)
        }
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_SETTINGS_VERSION, AccountSettings.CURRENT_VERSION.toString()))
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, row.creationId))
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_URI, "https://server.silentsuite.io/"))
        return row
    }

    private fun ExactAccountIdentity.account() = Account(name, type)

    private fun withFixtureBundle(work: () -> Unit) {
        WebAppActivity.assetsOverride = instrumentation.context.assets
        try {
            work()
        } finally {
            WebAppActivity.assetsOverride = null
        }
    }

    private fun <T> main(work: () -> T): T {
        val result = AtomicReference<Result<T>>()
        instrumentation.runOnMainSync { result.set(runCatching(work)) }
        return result.get().getOrThrow()
    }

    private companion object {
        const val ORIGIN = "https://app.silentsuite.io/"
    }
}
