package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import io.silentsuite.sync.R
import io.silentsuite.sync.ui.ExactAccountIdentity

internal object WebCalendarPrompts {
    fun endUse(
        activity: AppCompatActivity,
        row: ExactAccountIdentity,
        expected: WebCalendarOffer? = null,
        onDelete: () -> Unit,
        onClose: () -> Unit = {},
    ) {
        val calendar = WebCalendar.get()
        val choice = calendar.beginChoice(row, expected)
        if (choice == null) {
            changed(activity)
            onClose()
            return
        }
        val kept = choice.profile.state == WebCalendarProfileState.KEPT
        var choiceMade = false
        val builder = MaterialAlertDialogBuilder(activity)
            .setTitle(R.string.web_calendar_data_title)
            .setMessage(if (kept) R.string.web_calendar_kept_body else R.string.web_calendar_choice_body)
            .setPositiveButton(R.string.web_calendar_delete_data) { _, _ ->
                choiceMade = true
                if (calendar.settleChoice(choice, delete = true) == null) changed(activity)
                else onDelete()
                onClose()
            }
            .setNegativeButton(if (kept) R.string.web_calendar_keep else android.R.string.cancel, null)
        if (calendar.availability(row) == WebCalendar.Availability.AVAILABLE) {
            builder.setNeutralButton(if (kept) R.string.web_calendar_open_kept else R.string.web_calendar_open_to_sync) { _, _ ->
                choiceMade = true
                val restored = calendar.settleChoice(choice, delete = false)
                when {
                    restored == null -> {
                        changed(activity)
                        onClose()
                    }
                    kept -> confirmRecovery(activity, restored.offer(), row, onClose)
                    else -> {
                        open(activity, row)
                        onClose()
                    }
                }
            }
        }
        val dialog = builder.create()
        val observer = object : DefaultLifecycleObserver {
            override fun onDestroy(owner: LifecycleOwner) {
                if (!choiceMade) {
                    choiceMade = true
                    calendar.settleChoice(choice, delete = false)
                }
                dialog.dismiss()
            }
        }
        dialog.setOnDismissListener {
            activity.lifecycle.removeObserver(observer)
            if (!choiceMade) {
                choiceMade = true
                calendar.settleChoice(choice, delete = false)
                onClose()
            }
        }
        activity.lifecycle.addObserver(observer)
        dialog.show()
    }

    fun kept(
        activity: AppCompatActivity,
        offer: WebCalendarOffer,
        row: ExactAccountIdentity?,
        onClose: () -> Unit,
    ) {
        val calendar = WebCalendar.get()
        val profile = calendar.records()?.singleOrNull { offer.matches(it) && it.state == WebCalendarProfileState.KEPT }
        if (profile == null) {
            changed(activity)
            onClose()
            return
        }
        val available = row != null && calendar.availability(row) == WebCalendar.Availability.AVAILABLE
        val own = if (row == null) null else calendar.ownProfile(row)
        val canOpen = available && row != null && profile.sameAccount(row) && (own == null || own.name == profile.name)
        val body = when {
            calendar.bundle() == null -> activity.getString(R.string.web_calendar_rollback_data)
            available && own != null && own.name != profile.name ->
                activity.getString(R.string.web_calendar_kept_delete_current)
            row != null && row != profile.owner && profile.sameAccount(row) ->
                activity.getString(R.string.web_calendar_earlier_data, row.name)
            else -> activity.getString(R.string.web_calendar_kept_body)
        }
        var confirmingOpen = false
        val builder = MaterialAlertDialogBuilder(activity)
            .setTitle(R.string.web_calendar_data_title)
            .setMessage(body)
            .setNegativeButton(R.string.web_calendar_keep, null)
            .setPositiveButton(R.string.web_calendar_delete_data) { _, _ ->
                if (!calendar.deleteKept(offer)) changed(activity)
            }
        if (canOpen && row != null) {
            builder.setNeutralButton(R.string.web_calendar_open_kept) { _, _ ->
                confirmingOpen = true
                confirmRecovery(activity, offer, row, onClose)
            }
        }
        builder.create().apply {
            setOnDismissListener { if (!confirmingOpen) onClose() }
            show()
        }
    }

    private fun confirmRecovery(
        activity: AppCompatActivity,
        offer: WebCalendarOffer,
        row: ExactAccountIdentity,
        onClose: () -> Unit,
    ) {
        MaterialAlertDialogBuilder(activity)
            .setTitle(R.string.web_calendar_open_kept)
            .setMessage(R.string.web_calendar_recovery_confirmation)
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.web_calendar_open_kept) { _, _ ->
                if (WebCalendar.get().recover(offer, row)) open(activity, row)
                else changed(activity)
            }
            .create().apply {
                setOnDismissListener { onClose() }
                show()
            }
    }

    fun open(activity: AppCompatActivity, row: ExactAccountIdentity) {
        if (WebCalendar.get().enabledProfile(row) == null) {
            changed(activity)
            return
        }
        activity.startActivity(WebAppActivity.newIntent(activity, Account(row.name, row.type), row.creationId))
    }

    fun changed(activity: AppCompatActivity) {
        Toast.makeText(activity, R.string.web_calendar_offer_changed, Toast.LENGTH_LONG).show()
    }
}
