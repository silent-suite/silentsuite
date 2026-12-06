package io.silentsuite.sync.ui.notes

import android.accounts.Account
import android.accounts.AccountManager
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.MenuItem
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import androidx.fragment.app.commit
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.R
import io.silentsuite.sync.notes.NativeNotesCustody
import io.silentsuite.sync.notes.NotesSyncCoordinator
import io.silentsuite.sync.notes.NotesSyncPolicy
import io.silentsuite.sync.ui.BaseActivity
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.setup.ExactAccountRouting
import io.silentsuite.sync.ui.webapp.WebCalendar
import io.silentsuite.sync.ui.webapp.WebCalendarPrompts

/**
 * Notes screen (experimental): notebook list, note list, note viewer and editor. The route is
 * exact-account bound like every other account surface, and it only exists while the account
 * has Notes enabled. Opening it triggers a Notes sync; the content itself is read from the cache.
 */
class NotesActivity : BaseActivity() {
    private var exactAccount: Account? = null
    private var exactCreationId: String? = null

    internal val account: Account?
        get() = exactAccount
    internal val creationId: String?
        get() = exactCreationId

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val manager = AccountManager.get(this)
        val explicit = intent.getParcelableExtra<Account>(EXTRA_ACCOUNT)
        val expectedCreationId = intent.getStringExtra(EXTRA_CREATION_ID)?.takeIf { it.isNotBlank() }
        val resolved = ExactAccountRouting.validate(explicit, expectedCreationId, App.accountType, manager)
        if (resolved != null && expectedCreationId != null &&
            AccountSettings.notesEditor(manager, resolved, expectedCreationId) == AccountSettings.Companion.NotesEditor.WEB) {
            showWebOwnership(ExactAccountIdentity(resolved.type, resolved.name, expectedCreationId))
            return
        }
        if (resolved == null || expectedCreationId == null ||
            !NativeNotesCustody.canWrite(manager, resolved, expectedCreationId) || !AccountSettings.notesEnabled(manager, resolved)) {
            finish()
            return
        }
        exactAccount = resolved
        exactCreationId = expectedCreationId

        setContentView(R.layout.etebase_fragment_activity)
        supportActionBar?.setDisplayHomeAsUpEnabled(true)
        title = getString(R.string.notes_title)
        if (savedInstanceState == null) {
            supportFragmentManager.commit {
                replace(R.id.fragment_container, NotebookListFragment.newInstance(resolved, expectedCreationId))
            }
            // Opening the screen is one of the Notes sync triggers; rotation is not. It is not a
            // user sync gesture, so the run is automatic: it needs the automatic Notes network
            // setting and the account's own Wi-Fi rule.
            NotesSyncCoordinator.request(applicationContext, resolved, expectedCreationId, NotesSyncPolicy.Trigger.SCREEN_OPEN)
        }
    }

    private var showingWebOwnership = false

    private fun showWebOwnership(row: ExactAccountIdentity) {
        showingWebOwnership = true
        MaterialAlertDialogBuilder(this)
            .setMessage(R.string.notes_uses_web_editor)
            .setNegativeButton(android.R.string.cancel, null)
            .apply {
                if (WebCalendar.get().enabledProfile(row) != null)
                    setPositiveButton(R.string.notes_open_web_app) { _, _ -> WebCalendarPrompts.open(this@NotesActivity, row) }
            }
            .setOnDismissListener { finish() }
            .show()
    }

    override fun onResume() {
        super.onResume()
        if (!showingWebOwnership && !exactAccountStillCurrent()) {
            val row = identity()
            if (row != null && AccountSettings.notesEditor(AccountManager.get(this), Account(row.name, row.type),
                    row.creationId) == AccountSettings.Companion.NotesEditor.WEB) showWebOwnership(row)
            else finish()
        }
    }

    /** True while the exact generation is present and Notes is still enabled for it. */
    internal fun exactAccountStillCurrent(): Boolean {
        val account = exactAccount ?: return false
        val creationId = exactCreationId ?: return false
        val manager = AccountManager.get(this)
        return NativeNotesCustody.canWrite(manager, account, creationId) &&
            AccountSettings.notesEnabled(manager, account)
    }

    internal fun identity(): ExactAccountIdentity? {
        val account = exactAccount ?: return null
        val creationId = exactCreationId ?: return null
        return ExactAccountIdentity(account.type, account.name, creationId)
    }

    override fun onSupportNavigateUp(): Boolean {
        up()
        return true
    }

    /** The toolbar's Up arrow, which [BaseActivity] would take before [onSupportNavigateUp]. */
    override fun onOptionsItemSelected(item: MenuItem): Boolean {
        if (item.itemId != android.R.id.home) return super.onOptionsItemSelected(item)
        up()
        return true
    }

    /**
     * Up goes back one screen, or closes Notes from the first one. The note editor asks first while its text is not
     * saved on this device ([NoteViewFragment.guardLeave]), as it does for Back.
     */
    private fun up() {
        val editor = supportFragmentManager.findFragmentById(R.id.fragment_container) as? NoteViewFragment
        if (editor?.guardLeave() == true) return
        if (!supportFragmentManager.popBackStackImmediate()) finish()
    }

    companion object {
        internal const val EXTRA_ACCOUNT = "account"
        internal const val EXTRA_CREATION_ID = "creationId"

        fun newIntent(context: Context, account: Account, creationId: String): Intent {
            require(creationId.isNotBlank()) { "Creation ID must be nonblank" }
            return Intent(context, NotesActivity::class.java)
                .putExtra(EXTRA_ACCOUNT, account)
                .putExtra(EXTRA_CREATION_ID, creationId)
        }
    }
}
