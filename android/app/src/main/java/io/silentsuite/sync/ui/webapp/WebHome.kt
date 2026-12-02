/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.accounts.AccountManager
import android.content.Context
import androidx.webkit.WebViewFeature
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.BuildConfig
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.setup.PostLoginSetupMigration
import io.silentsuite.sync.ui.setup.PostLoginSetupState

internal object WebHome {
    @Volatile
    internal var settingsChannelSupportedForTesting: Boolean? = null
        set(value) {
            check(BuildConfig.DEBUG)
            field = value
        }

    fun choice(context: Context, row: ExactAccountIdentity): Boolean? =
        runCatching { AccountSettings.webHomeChoice(AccountManager.get(context), account(row), row.creationId) }.getOrNull()

    fun eligible(row: ExactAccountIdentity): Boolean = runCatching {
        WebCalendar.get().availability(row) == WebCalendar.Availability.AVAILABLE &&
            (settingsChannelSupportedForTesting ?: WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER))
    }.getOrDefault(false)

    fun setChoice(context: Context, row: ExactAccountIdentity, enabled: Boolean): Boolean = runCatching {
        val calendar = WebCalendar.get()
        if (!calendar.current(row)) return@runCatching false
        // Kept data must be reviewed through the existing explicit recovery action.
        if (enabled && (!eligible(row) || (calendar.enabledProfile(row) == null && !calendar.enable(row))))
            return@runCatching false
        AccountSettings.writeWebHomeChoice(AccountManager.get(context), account(row), row.creationId, enabled)
    }.getOrDefault(false)

    fun canOpen(context: Context, row: ExactAccountIdentity): Boolean = runCatching {
        val manager = AccountManager.get(context)
        App.postLoginBootstrapSucceeded &&
            AccountSettings.setupState(manager, account(row), PostLoginSetupMigration.isBootstrapped(context)) ==
                PostLoginSetupState.COMPLETE &&
            choice(context, row) == true && eligible(row) && WebCalendar.get().enabledProfile(row) != null
    }.getOrDefault(false)

    fun open(context: Context, row: ExactAccountIdentity): Boolean {
        if (!canOpen(context, row)) return false
        context.startActivity(WebAppActivity.homeIntent(context, account(row), row.creationId))
        return true
    }

    private fun account(row: ExactAccountIdentity) = Account(row.name, row.type)
}
