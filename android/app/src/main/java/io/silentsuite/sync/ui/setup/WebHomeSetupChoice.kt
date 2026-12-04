/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.setup

import android.accounts.Account
import android.widget.ArrayAdapter
import android.widget.LinearLayout
import android.widget.Spinner
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import io.silentsuite.sync.R
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.webapp.WebHome

/** Pauses first setup before any provider configuration until the exact row has a durable choice. */
internal class WebHomeSetupChoice(private val activity: PostLoginSetupActivity) {
    private var dialog: AlertDialog? = null

    fun ready(row: ExactAccountIdentity, retry: () -> Unit): Boolean {
        if (!WebHome.eligible(row)) return true
        val choice = WebHome.choice(activity, row)
        val account = Account(row.name, row.type)
        val policy = SystemSyncPolicy(activity)
        if (choice == false || (choice == true && policy.hasManagedModes(account))) return true
        if (dialog != null) return false
        if (choice == true) {
            chooseModes(row, retry)
        } else {
            show(MaterialAlertDialogBuilder(activity)
                .setTitle(R.string.web_home_setup_title)
                .setMessage(R.string.web_home_setup_message)
                .setNegativeButton(R.string.web_home_keep_android) { _, _ ->
                    if (WebHome.setChoice(activity, row, enabled = false)) retry()
                    else failed(retry)
                }
                .setPositiveButton(R.string.web_home_enable) { _, _ -> chooseModes(row, retry) }
                .setCancelable(false))
        }
        return false
    }

    private fun chooseModes(row: ExactAccountIdentity, retry: () -> Unit) {
        val content = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            val inset = (24 * resources.displayMetrics.density).toInt()
            setPadding(inset, 0, inset, 0)
        }
        content.addView(TextView(activity).apply { setText(R.string.web_home_setup_modes_message) })
        val options = listOf(R.string.web_home_mode_both, R.string.web_home_mode_android_only, R.string.web_home_mode_web_only)
        val choices = SystemSyncPolicy.Type.entries.associateWith { type ->
            val label = when (type) {
                SystemSyncPolicy.Type.CALENDAR -> R.string.settings_caldav
                SystemSyncPolicy.Type.CONTACTS -> R.string.settings_carddav
                SystemSyncPolicy.Type.TASKS -> R.string.settings_taskdav
            }
            val spinner = Spinner(activity).apply {
                contentDescription = activity.getString(label)
                adapter = ArrayAdapter(activity, android.R.layout.simple_spinner_dropdown_item, options.map(activity::getString))
            }
            content.addView(TextView(activity).apply { setText(label) })
            content.addView(spinner)
            spinner
        }
        show(MaterialAlertDialogBuilder(activity)
            .setTitle(R.string.web_home_setup_modes_title)
            .setView(content)
            .setNegativeButton(R.string.web_home_keep_android) { _, _ ->
                if (WebHome.setChoice(activity, row, enabled = false)) retry()
                else failed(retry)
            }
            .setPositiveButton(R.string.post_login_setup_continue) { _, _ ->
                val account = Account(row.name, row.type)
                val policy = SystemSyncPolicy(activity)
                val modes = choices.mapValues { (_, spinner) -> SystemSyncPolicy.Mode.entries[spinner.selectedItemPosition] }
                if (WebHome.setChoice(activity, row, enabled = true) &&
                    policy.saveSetupModes(account, row.creationId, modes) == SystemSyncPolicy.Result.APPLIED) retry()
                else failed(retry)
            }
            .setCancelable(false))
    }

    private fun show(builder: MaterialAlertDialogBuilder) {
        dialog = builder.show().also { shown ->
            shown.setOnDismissListener { if (dialog === shown) dialog = null }
        }
    }

    fun close() {
        dialog?.dismiss()
        dialog = null
    }

    private fun failed(retry: () -> Unit) {
        Toast.makeText(activity, R.string.web_home_choice_failed, Toast.LENGTH_LONG).show()
        val shown = dialog ?: return
        shown.setOnDismissListener {
            if (dialog === shown) dialog = null
            if (!activity.isFinishing && !activity.isDestroyed) retry()
        }
    }
}
