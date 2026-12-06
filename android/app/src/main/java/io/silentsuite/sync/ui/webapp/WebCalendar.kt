/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.accounts.AccountManager
import android.accounts.OnAccountsUpdateListener
import android.app.ActivityManager
import android.content.Intent
import android.net.Uri
import android.content.Context
import android.os.Handler
import android.os.Looper
import androidx.annotation.MainThread
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewFeature
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.AccountSettings.Companion.NotesEditor
import io.silentsuite.sync.App
import io.silentsuite.sync.BuildConfig
import io.silentsuite.sync.Constants
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.setup.ExactAccountRouting
import java.io.File

internal class WebCalendar private constructor(private val context: Context) {
    enum class Availability {
        AVAILABLE, BUILD_DISABLED, MISSING_BUNDLE, UNSUPPORTED_WEBVIEW, HOSTED_ACCOUNT_REQUIRED, UNAVAILABLE
    }

    private val manager = AccountManager.get(context)
    private val ledger = WebCalendarLedgerFile(File(context.noBackupFilesDir, "web_profiles"))
    private val views = mutableMapOf<String, MutableSet<WebAppActivity>>()
    private val accounts = object : WebCalendarProfiles.Accounts {
        override fun identities() = manager.getAccountsByType(App.accountType).mapNotNull { account ->
            manager.getUserData(account, AccountSettings.KEY_CREATION_ID)?.takeIf { it.isNotBlank() }?.let {
                ExactAccountIdentity(account.type, account.name, it)
            }
        }

        override fun current(row: ExactAccountIdentity) =
            ExactAccountRouting.validate(row.account(), row.creationId, App.accountType, manager) != null

        override fun consent(row: ExactAccountIdentity): String? =
            manager.getUserData(row.account(), AccountSettings.KEY_WEB_CALENDAR_ENABLED)

        override fun writeConsent(row: ExactAccountIdentity, value: String?) =
            AccountSettings.writeVerified(manager, row.account(), AccountSettings.KEY_WEB_CALENDAR_ENABLED, value)
    }
    private val profiles = WebCalendarProfiles(ledger::read, ledger::save, accounts, ::closeViews)
    private val listener = OnAccountsUpdateListener { reconcileRows() }

    fun bundle(): WebAppBundle? {
        val fixture = if (BuildConfig.DEBUG) WebAppActivity.assetsOverride else null
        return WebAppBundle.load(fixture ?: context.assets)
    }

    fun canOpenInBuild(): Boolean = WebHomeBuildFlag.allowsEntry()

    fun availability(row: ExactAccountIdentity): Availability =
        if (canOpenInBuild()) availability(row, bundle()) else Availability.BUILD_DISABLED

    fun availability(row: ExactAccountIdentity, bundle: WebAppBundle?): Availability =
        webCalendarOperation(Availability.UNAVAILABLE) {
            when {
                !canOpenInBuild() -> Availability.BUILD_DISABLED
                bundle == null -> Availability.MISSING_BUNDLE
                !supportsProfiles() -> Availability.UNSUPPORTED_WEBVIEW
                !accounts.current(row) -> Availability.UNAVAILABLE
                !WebAppAccountBinding.isHostedAccount(
                    manager.getUserData(row.account(), AccountSettings.KEY_URI),
                    Constants.etebaseServiceUrl,
                    bundle.syncServerOrigin,
                ) -> Availability.HOSTED_ACCOUNT_REQUIRED
                else -> Availability.AVAILABLE
            }
        }

    fun enabledProfile(row: ExactAccountIdentity): WebCalendarProfile? =
        if (canOpenInBuild()) enabledProfile(row, bundle()) else null

    fun enabledProfile(row: ExactAccountIdentity, bundle: WebAppBundle?): WebCalendarProfile? =
        webCalendarOperation(null) {
            profiles.enabledProfile(row) { availability(row, bundle) == Availability.AVAILABLE }
        }

    @MainThread
    fun enable(row: ExactAccountIdentity): Boolean = webCalendarOperation(false) {
        profiles.enable(row) {
            availability(row) == Availability.AVAILABLE &&
                AccountSettings.notesEditor(manager, row.account(), row.creationId) == NotesEditor.NATIVE
        }
    }

    @MainThread
    fun recover(offer: WebCalendarOffer, row: ExactAccountIdentity): Boolean = webCalendarOperation(false) {
        profiles.recover(offer, row) { availability(row) == Availability.AVAILABLE }.also { recovered ->
            if (recovered) WebCalendarNotice.clear(context, offer.profileName)
        }
    }

    @MainThread
    fun deleteKept(offer: WebCalendarOffer): Boolean = webCalendarOperation(false) {
        profiles.deleteKept(offer).also { deleted ->
            if (deleted) WebCalendarNotice.clear(context, offer.profileName)
        }
    }

    @MainThread
    fun beginChoice(row: ExactAccountIdentity, expected: WebCalendarOffer? = null): WebCalendarChoice? =
        webCalendarOperation(null) {
            profiles.beginChoice(row, expected)?.also { WebCalendarNotice.clear(context, it.profile.name) }
        }

    @MainThread
    fun settleChoice(choice: WebCalendarChoice, delete: Boolean): WebCalendarProfile? =
        webCalendarOperation(null) {
            profiles.settleChoice(choice, delete)?.also { WebCalendarNotice.clear(context, it.name) }
        }

    fun row(account: Account): ExactAccountIdentity? =
        manager.getUserData(account, AccountSettings.KEY_CREATION_ID)?.takeIf { it.isNotBlank() }?.let {
            ExactAccountIdentity(account.type, account.name, it)
        }

    fun current(row: ExactAccountIdentity): Boolean = webCalendarOperation(false) { accounts.current(row) }

    fun matchingRow(profile: WebCalendarProfile): ExactAccountIdentity? = webCalendarOperation(null) {
        accounts.identities().singleOrNull { profile.sameAccount(it) }
    }

    fun ownProfile(row: ExactAccountIdentity): WebCalendarProfile? =
        records()?.singleOrNull { it.owner == row && it.live }

    fun allowsRemoval(row: ExactAccountIdentity): Boolean = webCalendarOperation(false) {
        !accounts.current(row) || profiles.records().none { it.owner == row && it.live }
    }

    // A null result means the ledger was unreadable. Callers which remove accounts must refuse.
    fun records(): List<WebCalendarProfile>? = webCalendarOperation(null, profiles::records)

    @MainThread
    fun reconcileRows() {
        webCalendarOperation(Unit) {
            profiles.reconcileRows()
            postKeptNotices()
        }
    }

    fun notesLossWarning(profile: WebCalendarProfile): Boolean {
        val row = profile.owner ?: return false
        // A kept profile can outlive its Android row, so its earlier Notes custody may be unknowable.
        return AccountSettings.notesEditor(manager, row.account(), row.creationId) == NotesEditor.UNKNOWN ||
            AccountSettings.notesOwnsWebProfile(manager, row.account(), row.creationId, profile.name)
    }

    private fun releaseDeletedNotesProfile(profile: WebCalendarProfile): Boolean {
        val row = profile.owner ?: return true
        if (!accounts.current(row)) return true
        return AccountSettings.releaseDeletedNotesProfile(manager, row.account(), row.creationId, profile.name)
    }

    @MainThread
    fun open(context: Context, row: ExactAccountIdentity, home: Boolean = false): Boolean {
        val profile = enabledProfile(row) ?: return false
        val existing = views[profile.name]?.firstOrNull { it.isInternalView() }
        if (existing != null) {
            if (existing === context) return true
            val task = context.getSystemService(ActivityManager::class.java)?.appTasks
                ?.firstOrNull { it.taskInfo.taskId == existing.taskId } ?: return false
            val front = task.taskInfo.topActivity
            if (front?.className == WebAppActivity::class.java.name) task.moveToFront()
            else task.startActivity(context, Intent(existing.intent).apply {
                flags = Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
            }, null)
            return true
        }
        val intent = if (home) WebAppActivity.homeIntent(context, row.account(), row.creationId)
            else WebAppActivity.newIntent(context, row.account(), row.creationId)
        // Each profile has its own document task so repeat Open can foreground the exact writer.
        intent.data = Uri.Builder().scheme("silentsuite-webapp").authority(profile.name).build()
        // The launcher activity can finish when web home opens, so its document must stay in Recents.
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_DOCUMENT)
        context.startActivity(intent)
        return true
    }

    @MainThread
    fun claimView(profile: String, activity: WebAppActivity): Boolean {
        if (views[profile]?.any { it.isInternalView() } == true) return false
        attachView(profile, activity)
        return true
    }

    @MainThread
    fun attachView(profile: String, activity: WebAppActivity) {
        views.getOrPut(profile) { mutableSetOf() }.add(activity)
    }

    @MainThread
    fun detachView(profile: String, activity: WebAppActivity) {
        val activities = views[profile] ?: return
        activities.remove(activity)
        if (activities.isEmpty()) views.remove(profile)
    }

    @MainThread
    private fun closeViews(profile: String) {
        for (activity in views.remove(profile).orEmpty())
            activity.closeProfile()
    }

    @MainThread
    private fun start() {
        webCalendarOperation(Unit) {
            val bundlePresent = bundle() != null
            profiles.reconcileAtStart(
                bundlePresent,
                allowLegacyAdoption = bundlePresent || BuildConfig.DEBUG,
                deletionVerified = ::releaseDeletedNotesProfile,
                readProfileNames = {
                    webCalendarOperation<Set<String>?>(null) {
                        if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE))
                            ProfileStore.getInstance().allProfileNames.toSet()
                        else null
                    }
                },
            ) { name ->
                // WebViews cannot have loaded a profile in this process yet.
                webCalendarOperation<Unit>(Unit) {
                    if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
                        ProfileStore.getInstance().deleteProfile(name)
                    }
                }
            }
            postKeptNotices()
        }
        webCalendarOperation(Unit) {
            manager.addOnAccountsUpdatedListener(listener, Handler(Looper.getMainLooper()), false, arrayOf(App.accountType))
        }
    }

    private fun postKeptNotices() {
        val buildCanOpen = canOpenInBuild() && bundle() != null
        for (profile in profiles.records()) {
            if (profile.state == WebCalendarProfileState.KEPT) {
                if (!buildCanOpen || profile.owner?.let(accounts::current) != true)
                    WebCalendarNotice.kept(context, profile, buildCanOpen)
            } else {
                WebCalendarNotice.clearKept(context, profile.name)
            }
        }
    }

    companion object {
        private lateinit var instance: WebCalendar
        internal const val STARTUP_PROBE_FILE = "web_calendar_startup_probe"

        /** Called synchronously from Application.onCreate, before any activity can construct a WebView. */
        @MainThread
        fun start(context: Context) {
            instance = WebCalendar(context.applicationContext)
            if (BuildConfig.DEBUG) webCalendarOperation<Unit>(Unit) {
                // Instrumentation creates the probe only while checking the process boundary.
                val probe = File(context.noBackupFilesDir, STARTUP_PROBE_FILE)
                if (probe.isFile) probe.appendText("${App.processEpoch}\n")
            }
            instance.start()
        }

        fun get(): WebCalendar = instance

        fun supportsProfiles() = webCalendarOperation(false) {
            WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)
        }
    }
}

private fun ExactAccountIdentity.account() = Account(name, type)

private inline fun <T> webCalendarOperation(fallback: T, run: () -> T): T = try {
    run()
} catch (failure: Exception) {
    Logger.log.warning("Web calendar operation failed (${failure.javaClass.simpleName})")
    fallback
}
