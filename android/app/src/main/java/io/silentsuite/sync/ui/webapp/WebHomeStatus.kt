/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.content.ContentResolver
import android.content.Intent
import android.view.View
import android.widget.Button
import android.widget.LinearLayout
import androidx.core.view.ViewCompat
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.lifecycleScope
import io.silentsuite.sync.R
import io.silentsuite.sync.billing.BillingManager
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.ui.AccountActivity
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.PermissionsActivity
import io.silentsuite.sync.ui.account.AccountDashboardAction
import io.silentsuite.sync.ui.account.AccountDashboardInput
import io.silentsuite.sync.ui.account.AccountDashboardLabel
import io.silentsuite.sync.ui.account.aggregateAccountDashboard
import io.silentsuite.sync.ui.account.presentAccountDashboard
import io.silentsuite.sync.ui.account.reduceAccountDashboardState
import io.silentsuite.sync.ui.settings.AppPreferences
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Native account status stays reachable while the bundled app signs in or restores. */
internal class WebHomeStatus(
    private val activity: WebAppActivity,
    private val row: ExactAccountIdentity,
    parent: LinearLayout,
) {
    private val account = Account(row.name, row.type)
    private val sync = Button(activity).apply { visibility = View.GONE }
    private val subscription = Button(activity).apply {
        visibility = View.GONE
        setOnClickListener {
            if (current()) activity.openNativeDashboard(row, leaveWeb = false)
        }
    }
    private val model = ViewModelProvider(activity)[AccountActivity.AccountInfoViewModel::class.java]
    private var billingJob: Job? = null

    init {
        parent.addView(sync)
        parent.addView(subscription)
        model.initialize(activity, account, row.creationId)
        model.observe(activity, ::renderSync)
    }

    private fun current() = !activity.isFinishing && !activity.isDestroyed && WebHome.canOpen(activity, row)

    fun refresh() {
        if (!current()) return
        model.loadAccount()
        billingJob?.cancel()
        billingJob = activity.lifecycleScope.launch {
            val status = withContext(Dispatchers.IO) {
                if (!WebCalendar.get().current(row)) return@withContext null
                AccountActivity.billingStatusOverride?.invoke(activity, account, row.creationId)
                    ?: BillingManager.getInstance().getSubscriptionStatus(activity, account, row.creationId)
            }
            if (!current() || status == null) return@launch
            val label = when {
                status.isUnknown -> null
                status.isPastDue -> R.string.subscription_status_past_due
                status.isExpiredOrCancelled && status.status == "cancelled" -> R.string.subscription_status_cancelled
                status.isExpiredOrCancelled -> R.string.subscription_status_expired
                else -> null
            }
            subscription.visibility = if (label == null) View.GONE else View.VISIBLE
            label?.let(subscription::setText)
        }
    }

    private fun renderSync(info: AccountActivity.AccountInfo) {
        if (!current()) return
        val policy = SystemSyncPolicy(activity).read(account, row.creationId) ?: return
        val master = ContentResolver.getMasterSyncAutomatically()
        val now = System.currentTimeMillis()
        val services = listOf(
            SystemSyncPolicy.Type.CALENDAR to info.caldav,
            SystemSyncPolicy.Type.CONTACTS to info.carddav,
            SystemSyncPolicy.Type.TASKS to info.taskdav,
        ).mapNotNull { (type, service) ->
            val mode = policy.types.getValue(type)
            if (!mode.mode.allowsAndroid ||
                (type == SystemSyncPolicy.Type.TASKS && !mode.providerAvailable && AppPreferences(activity).hideTaskAppReminder))
                return@mapNotNull null
            reduceAccountDashboardState(AccountDashboardInput(
                loaded = service != null, running = service?.refreshing == true, setupComplete = true,
                masterSyncEnabled = master, permissionReady = mode.permissionGranted,
                providerReady = mode.providerAvailable, collectionsAvailable = service?.infos?.isNotEmpty() == true,
                status = service?.status, loadFailed = info.loadFailed, pending = service?.pending == true, now = now,
            ))
        }.toMutableList()
        info.notes?.let {
            services.add(reduceAccountDashboardState(AccountDashboardInput(
                loaded = true, running = it.refreshing, setupComplete = true, masterSyncEnabled = master,
                permissionReady = true, providerReady = true, collectionsAvailable = true, status = it.status,
                loadFailed = info.loadFailed, pending = it.pending, now = now,
            )))
        }
        val presentation = presentAccountDashboard(aggregateAccountDashboard(services), null)
        sync.visibility = if (services.isEmpty() || presentation.label in quietLabels) View.GONE else View.VISIBLE
        sync.setText(AccountActivity.dashboardStatusLabel(presentation.label))
        ViewCompat.setAccessibilityLiveRegion(sync, if (model.shouldAnnounce(presentation))
            ViewCompat.ACCESSIBILITY_LIVE_REGION_POLITE else ViewCompat.ACCESSIBILITY_LIVE_REGION_NONE)
        sync.setOnClickListener {
            if (!current()) return@setOnClickListener
            when (presentation.action) {
                AccountDashboardAction.FIX_PERMISSIONS -> PermissionsActivity.requestForAccount(activity, account, row.creationId)
                else -> activity.openNativeDashboard(row, leaveWeb = false)
            }
        }
    }

    private companion object {
        val quietLabels = setOf(AccountDashboardLabel.CHECKING, AccountDashboardLabel.SYNCED, AccountDashboardLabel.NEVER_SYNCED)
    }
}
