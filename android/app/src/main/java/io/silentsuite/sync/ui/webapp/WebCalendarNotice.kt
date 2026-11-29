package io.silentsuite.sync.ui.webapp

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import io.silentsuite.sync.R
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.utils.NotificationUtils

internal object WebCalendarNotice {
    private const val ID_KEPT = 1
    private const val ID_REMOVAL = 2

    fun kept(context: Context, profile: WebCalendarProfile, buildCanOpen: Boolean) {
        val prefs = context.getSharedPreferences("web_calendar_notices", Context.MODE_PRIVATE)
        val count = profile.keptCount
        if (prefs.getLong(profile.name, 0) == count) return
        val row = if (buildCanOpen) WebCalendar.get().matchingRow(profile) else null
        val text = if (buildCanOpen) R.string.web_calendar_kept_body else R.string.web_calendar_rollback_data
        if (post(context, profile, row, ID_KEPT, text)) prefs.edit().putLong(profile.name, count).apply()
    }

    fun removalRefused(context: Context, profile: WebCalendarProfile, row: ExactAccountIdentity) {
        post(context, profile, row, ID_REMOVAL, R.string.web_calendar_removal_refused)
    }

    fun clear(context: Context, profileName: String) {
        clearKept(context, profileName)
        cancel(context, profileName, ID_REMOVAL)
    }

    fun clearKept(context: Context, profileName: String) = cancel(context, profileName, ID_KEPT)

    private fun cancel(context: Context, profileName: String, id: Int) {
        runCatching { NotificationManagerCompat.from(context).cancel(tag(profileName), id) }
    }

    private fun post(context: Context, profile: WebCalendarProfile, row: ExactAccountIdentity?, id: Int, body: Int): Boolean =
        runCatching {
            val manager = NotificationManagerCompat.from(context)
            if (!manager.areNotificationsEnabled()) return@runCatching false
            val uri = Uri.Builder().scheme("silentsuite-internal").authority("web-calendar-choice")
                .appendPath(profile.name).appendPath(profile.generation.toString())
                .appendPath(profile.keptCount.toString()).appendPath(id.toString()).build()
            val open = Intent(context, WebCalendarChoiceActivity::class.java).setData(uri)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                .putExtra("accountType", row?.type).putExtra("account", row?.name).putExtra("creationId", row?.creationId)
            val notification = NotificationUtils.newBuilder(context, NotificationUtils.CHANNEL_GENERAL)
                .setSmallIcon(R.drawable.ic_error_light)
                .setContentTitle(context.getString(R.string.web_calendar_data_title))
                .setContentText(context.getString(body))
                .setStyle(NotificationCompat.BigTextStyle().bigText(context.getString(body)))
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setAutoCancel(true)
                .setOnlyAlertOnce(true)
                .setContentIntent(PendingIntent.getActivity(context, 0, open,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
                .build()
            NotificationUtils.notify(context, manager, tag(profile.name), id, notification)
            true
        }.getOrDefault(false)

    private fun tag(profileName: String) = "web-calendar:$profileName"

    fun show(activity: WebCalendarChoiceActivity) {
        val paths = activity.intent.data?.pathSegments ?: return activity.finish()
        if (paths.size != 4) return activity.finish()
        val generation = paths[1].toLongOrNull() ?: return activity.finish()
        val count = paths[2].toLongOrNull() ?: return activity.finish()
        val offer = WebCalendarOffer(paths[0], generation, count)
        val type = activity.intent.getStringExtra("accountType")
        val name = activity.intent.getStringExtra("account")
        val creationId = activity.intent.getStringExtra("creationId")
        val row = if (type != null && name != null && creationId != null) ExactAccountIdentity(type, name, creationId) else null
        when (paths[3].toIntOrNull()) {
            ID_KEPT -> WebCalendarPrompts.kept(activity, offer, row, activity::finish)
            ID_REMOVAL -> {
                if (row == null) return activity.finish()
                WebCalendarPrompts.endUse(activity, row, offer, onDelete = {
                    android.widget.Toast.makeText(activity, R.string.web_calendar_try_removal_again,
                        android.widget.Toast.LENGTH_LONG).show()
                }, onClose = activity::finish)
            }
            else -> activity.finish()
        }
    }
}
