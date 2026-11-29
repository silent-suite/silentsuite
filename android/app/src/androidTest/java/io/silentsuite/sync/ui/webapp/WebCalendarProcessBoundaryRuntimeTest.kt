package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentResolver
import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewFeature
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.ui.ExactAccountIdentity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.atomic.AtomicReference

/** The shell runner stops the app between these methods. The debug APK for this lane has no bundle. */
@RunWith(AndroidJUnit4::class)
class WebCalendarProcessBoundaryRuntimeTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val manager = AccountManager.get(context)
    private val fixture = context.getSharedPreferences("web_calendar_process_fixture", Context.MODE_PRIVATE)
    private val calendar get() = WebCalendar.get()

    @Test fun recordsAnOpenChoiceAndAConfirmedDeletionBeforeProcessDeath() {
        assertNull(calendar.bundle())
        val nonce = System.nanoTime()
        val kept = addRow("kept", nonce)
        val removed = addRow("removed", nonce)
        check(fixture.edit().putString("nonce", nonce.toString()).putString("epoch", App.processEpoch).commit())
        withFixtureBundle {
            main {
                if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
                    assertEquals(WebCalendar.Availability.UNSUPPORTED_WEBVIEW, calendar.availability(kept))
                    assertFalse(calendar.enable(kept))
                    assertFalse(calendar.enable(removed))
                } else {
                    assertTrue(calendar.enable(kept))
                    assertTrue(calendar.enable(removed))
                    val store = ProfileStore.getInstance()
                    val keepName = checkNotNull(calendar.enabledProfile(kept)).name
                    val deleteName = checkNotNull(calendar.enabledProfile(removed)).name
                    val cookies = store.getOrCreateProfile(keepName).cookieManager
                    cookies.setCookie(ORIGIN, "process-boundary=kept")
                    cookies.flush()
                    store.getOrCreateProfile(deleteName)
                    val toKeep = checkNotNull(calendar.beginChoice(kept))
                    assertEquals(toKeep.profile.name, keepName)
                    assertEquals(WebCalendarProfileState.ASKING_ACTIVE, calendar.enabledProfile(kept)?.state)
                    val toDelete = checkNotNull(calendar.beginChoice(removed))
                    assertEquals(WebCalendarProfileState.DELETE, calendar.settleChoice(toDelete, delete = true)?.state)
                    assertTrue(deleteName in store.allProfileNames)
                    check(fixture.edit().putString("keepProfile", keepName).putString("deleteProfile", deleteName).commit())
                }
            }
        }
        assertTrue(manager.removeAccountExplicitly(removed.account()))
    }

    @Test fun nextStartupKeepsUnconfirmedDataAndDeletesTheConfirmedProfile() {
        val nonce = checkNotNull(fixture.getString("nonce", null)).toLong()
        val kept = row("kept", nonce)
        val removed = row("removed", nonce)
        try {
            assertTrue(App.processEpoch != fixture.getString("epoch", null))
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
                        assertTrue(keptProfile in store.allProfileNames)
                        assertFalse(checkNotNull(deleteName) in store.allProfileNames)
                        assertFalse(calendar.records()!!.any { it.name == deleteName })
                        val profile = checkNotNull(calendar.ownProfile(kept))
                        assertEquals(keepName, profile.name)
                        assertEquals(WebCalendarProfileState.KEPT, profile.state)
                        assertNull(calendar.enabledProfile(kept))
                        assertTrue(calendar.recover(profile.offer(), kept))
                        assertEquals(keepName, calendar.enabledProfile(kept)?.name)
                        val cookie = store.getProfile(keptProfile)!!.cookieManager.getCookie(ORIGIN)
                        assertTrue(cookie.orEmpty().contains("process-boundary=kept"))
                        assertTrue(calendar.settleChoice(checkNotNull(calendar.beginChoice(kept)), delete = true) != null)
                    }
                }
            }
        } finally {
            if (calendar.current(kept)) manager.removeAccountExplicitly(kept.account())
            if (calendar.current(removed)) manager.removeAccountExplicitly(removed.account())
            fixture.edit().clear().commit()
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

    private fun main(work: () -> Unit) {
        val result = AtomicReference<Result<Unit>>()
        instrumentation.runOnMainSync { result.set(runCatching(work)) }
        result.get().getOrThrow()
    }

    private companion object {
        const val ORIGIN = "https://app.silentsuite.io/"
    }
}
