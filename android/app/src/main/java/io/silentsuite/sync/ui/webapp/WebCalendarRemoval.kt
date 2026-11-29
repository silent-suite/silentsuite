package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.content.Context
import io.silentsuite.sync.App
import io.silentsuite.sync.ui.NotesRemovalAllowance

internal object WebCalendarRemoval {
    fun allowsSystemRemoval(context: Context, account: Account?, notesAnswer: () -> Boolean): Boolean {
        if (account == null || account.type != App.accountType) return notesAnswer()
        val calendar = WebCalendar.get()
        val row = try {
            calendar.row(account)
        } catch (_: Exception) {
            return false
        } ?: return notesAnswer()
        return webFirst(
            webAllows = { calendar.allowsRemoval(row) },
            onWebVeto = {
                NotesRemovalAllowance.process.consume(NotesRemovalAllowance.Key(row.type, row.name, row.creationId))
                calendar.ownProfile(row)?.let { WebCalendarNotice.removalRefused(context, it, row) }
            },
            notesAnswer = notesAnswer,
        )
    }

    fun allowsRecoveryRemoval(context: Context, account: Account): Boolean {
        val calendar = WebCalendar.get()
        val row = calendar.row(account) ?: return true
        if (calendar.allowsRemoval(row)) return true
        calendar.ownProfile(row)?.let { WebCalendarNotice.removalRefused(context, it, row) }
        return false
    }

    fun webFirst(webAllows: () -> Boolean, onWebVeto: () -> Unit, notesAnswer: () -> Boolean): Boolean {
        if (webAllows()) return notesAnswer()
        onWebVeto()
        return false
    }
}
