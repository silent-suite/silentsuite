package io.silentsuite.sync.notes

import android.accounts.Account
import android.accounts.AccountManager
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.ui.setup.AccountCreationRegistry
import io.silentsuite.sync.ui.setup.ExactAccountRouting

/** Lets instrumentation exercise custody before a production editor switch is available. */
internal fun writeNotesEditorForTesting(
    manager: AccountManager, account: Account, creationId: String, value: String,
): Boolean = synchronized(AccountCreationRegistry.ROW_LOCK) {
    fun current() = ExactAccountRouting.validate(account, creationId, App.accountType, manager) != null
    current() && AccountSettings.writeVerified(manager, account, AccountSettings.KEY_NOTES_EDITOR, value) && current()
}
