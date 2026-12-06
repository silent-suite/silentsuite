package io.silentsuite.sync.notes

import android.accounts.Account
import android.accounts.AccountManager
import android.content.Context
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.AccountSettings.Companion.NotesEditor
import io.silentsuite.sync.notes.edit.PendingNotesStore
import io.silentsuite.sync.ui.ExactAccountIdentity

/** Native work and a custody check share admission for the exact account row. */
internal object NativeNotesCustody {
    private val lock = Any()
    private val active = mutableMapOf<ExactAccountIdentity, Int>()
    private val frozen = mutableSetOf<ExactAccountIdentity>()

    private fun identity(account: Account, creationId: String) =
        ExactAccountIdentity(account.type, account.name, creationId)

    fun canWrite(manager: AccountManager, account: Account, creationId: String): Boolean = synchronized(lock) {
        identity(account, creationId) !in frozen &&
            AccountSettings.notesEditor(manager, account, creationId) == NotesEditor.NATIVE
    }

    fun acquire(context: Context, account: Account, creationId: String): AutoCloseable? = synchronized(lock) {
        if (!canWrite(AccountManager.get(context), account, creationId)) return null
        val identity = identity(account, creationId)
        active[identity] = active.getOrDefault(identity, 0) + 1
        AutoCloseable {
            synchronized(lock) {
                val count = active.getValue(identity)
                if (count == 1) active.remove(identity) else active[identity] = count - 1
            }
        }
    }

    /**
     * The caller commits under the store hold. A busy row can retry once the admitted work
     * finishes. Even a clean editor can have a closing save, so its admission lasts through close.
     */
    fun withCleanStore(context: Context, account: Account, creationId: String, commit: () -> Unit): Boolean {
        val manager = AccountManager.get(context)
        val identity = identity(account, creationId)
        synchronized(lock) {
            if (identity in active || !canWrite(manager, account, creationId)) return false
            frozen.add(identity)
        }
        val hold = PendingNotesStore.RemovalHold()
        try {
            if (NotesSyncCoordinator.isActive(identity) || NotesSyncCoordinator.isPending(identity)) return false
            val store = PendingNotesStore.forIdentity(context, account.type, account.name, creationId)
            if (store.removalCheck(hold) != PendingNotesStore.RemovalCheck.Clean || !store.handoffRecoveryClear()) return false
            if (AccountSettings.notesEditor(manager, account, creationId) != NotesEditor.NATIVE) return false
            try {
                commit()
            } catch (_: Exception) {
                // The write may have landed. Admission always follows the durable reread.
            }
            return AccountSettings.notesEditor(manager, account, creationId) == NotesEditor.WEB
        } catch (_: Exception) {
            return false
        } finally {
            hold.release()
            synchronized(lock) { frozen.remove(identity) }
        }
    }
}
