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
import android.content.Context
import android.os.Handler
import android.os.Looper
import androidx.annotation.MainThread
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewFeature
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.BuildConfig
import io.silentsuite.sync.Constants
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.setup.ExactAccountRouting
import java.io.File

internal class WebCalendar private constructor(private val context: Context) {
    enum class Availability {
        AVAILABLE, MISSING_BUNDLE, UNSUPPORTED_WEBVIEW, HOSTED_ACCOUNT_REQUIRED, UNAVAILABLE
    }

    private val manager = AccountManager.get(context)
    private val ledgerPath = File(context.noBackupFilesDir, "web_profiles")
    private val ledger = WebCalendarLedgerFile(ledgerPath)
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

    fun bundle(): WebAppBundle? = WebAppBundle.load(WebAppActivity.assetsOverride ?: context.assets)

    fun availability(row: ExactAccountIdentity, bundle: WebAppBundle? = bundle()): Availability =
        webCalendarOperation(Availability.UNAVAILABLE) {
            when {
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

    fun enabledProfile(row: ExactAccountIdentity, bundle: WebAppBundle? = bundle()): WebCalendarProfile? =
        webCalendarOperation(null) {
            if (availability(row, bundle) == Availability.AVAILABLE) profiles.enabledProfile(row) else null
        }

    @MainThread
    fun enable(row: ExactAccountIdentity): Boolean = webCalendarOperation(false) {
        profiles.enable(row) { availability(row) == Availability.AVAILABLE }
    }

    @MainThread
    fun recover(offer: WebCalendarOffer, row: ExactAccountIdentity): Boolean = webCalendarOperation(false) {
        profiles.recover(offer, row) { availability(row) == Availability.AVAILABLE }
    }

    @MainThread
    fun deleteKept(offer: WebCalendarOffer): Boolean = webCalendarOperation(false) { profiles.deleteKept(offer) }

    // A null result means the ledger was unreadable. Callers which remove accounts must refuse.
    fun records(): List<WebCalendarProfile>? = webCalendarOperation(null, profiles::records)

    @MainThread
    fun reconcileRows() {
        webCalendarOperation(Unit, profiles::reconcileRows)
    }

    @MainThread
    fun register(profile: String, activity: WebAppActivity) {
        views.getOrPut(profile) { mutableSetOf() }.add(activity)
    }

    @MainThread
    fun unregister(profile: String, activity: WebAppActivity) {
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
            val inspectProfiles = bundlePresent || BuildConfig.DEBUG || ledgerPath.exists()
            val names = webCalendarOperation(emptyList<String>()) {
                if (inspectProfiles && WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE))
                    ProfileStore.getInstance().allProfileNames
                else emptyList()
            }
            profiles.reconcileAtStart(bundlePresent, names) { name ->
                // WebViews cannot have loaded a profile in this process yet.
                webCalendarOperation(false) {
                    if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
                        val store = ProfileStore.getInstance()
                        store.deleteProfile(name) || name !in store.allProfileNames
                    } else false
                }
            }
        }
        webCalendarOperation(Unit) {
            manager.addOnAccountsUpdatedListener(listener, Handler(Looper.getMainLooper()), false, arrayOf(App.accountType))
        }
    }

    companion object {
        private lateinit var instance: WebCalendar

        /** Called synchronously from Application.onCreate, before any activity can construct a WebView. */
        @MainThread
        fun start(context: Context) {
            instance = WebCalendar(context.applicationContext)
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
