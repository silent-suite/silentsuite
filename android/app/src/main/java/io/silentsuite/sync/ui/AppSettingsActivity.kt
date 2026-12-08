/*
 * Copyright © 2013 – 2016 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */
package io.silentsuite.sync.ui

import android.accounts.Account
import android.accounts.AccountManager
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.CalendarContract
import android.view.View
import androidx.annotation.VisibleForTesting
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatDelegate
import androidx.core.os.LocaleListCompat
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.repeatOnLifecycle
import androidx.preference.EditTextPreference
import androidx.preference.ListPreference
import androidx.preference.Preference
import androidx.preference.PreferenceCategory
import androidx.preference.PreferenceFragmentCompat
import androidx.preference.SwitchPreferenceCompat
import at.bitfire.cert4android.CustomCertManager
import at.bitfire.ical4android.TaskProvider.Companion.TASK_PROVIDERS
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.snackbar.Snackbar
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.BuildConfig
import io.silentsuite.sync.Constants
import io.silentsuite.sync.InvalidAccountException
import io.silentsuite.sync.R
import io.silentsuite.sync.billing.BillingManager
import io.silentsuite.sync.birthdays.BirthdayMaintenance
import io.silentsuite.sync.birthdays.BirthdayReconciler
import io.silentsuite.sync.notes.NotesNetworkPolicy
import io.silentsuite.sync.notes.NativeNotesCustody
import io.silentsuite.sync.notes.NotesSyncCoordinator
import io.silentsuite.sync.notes.NotesSyncPolicy
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.ContactsWrite
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.ContactsWriterBlock
import io.silentsuite.sync.ui.report.ProblemReport
import io.silentsuite.sync.ui.report.ReportProblemActivity
import io.silentsuite.sync.ui.settings.AppPreferences
import io.silentsuite.sync.ui.settings.SettingsCategory
import io.silentsuite.sync.ui.setup.ExactAccountRouting
import io.silentsuite.sync.ui.webapp.WebCalendar
import io.silentsuite.sync.ui.webapp.WebCalendarProfileState
import io.silentsuite.sync.ui.webapp.WebCalendarPrompts
import io.silentsuite.sync.ui.webapp.WebHome
import io.silentsuite.sync.ui.webapp.offer
import io.silentsuite.sync.ui.webapp.sameAccount
import io.silentsuite.sync.utils.HintManager
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import io.silentsuite.sync.ui.settings.ProxySettingsValidation
import java.util.UUID

/** An address book offered by Settings → Recover deleted contacts; identifiers and name only. */
internal data class RecoveryAddressBook(val uid: String, val name: String)

internal const val RECOVERY_NONE_KEY = "recover_deleted_contacts_none"

internal fun recoveryAddressBookKey(account: Account, addressBookUid: String) =
    "recover_deleted_contacts:${account.name}:$addressBookUid"

class AppSettingsActivity : BaseActivity() {
    var selectedAccount: Account? = null
        private set
    var selectedCreationId: String? = null
        private set
    var currentCategory: SettingsCategory = SettingsCategory.HOME
        private set
    private var hasExplicitAccountRoute: Boolean = false

    companion object {
        const val EXTRA_ACCOUNT = "account"
        const val EXTRA_CREATION_ID = "account_creation_id"
        const val EXTRA_CATEGORY = "settings_category"
        /** Set by the account dashboard, so the Account Dashboard row returns to it instead of stacking another. */
        internal const val EXTRA_FROM_DASHBOARD = "settings_from_dashboard"
        private const val STATE_ACCOUNT = "state_account"
        private const val STATE_CREATION_ID = "state_creation_id"
        private const val STATE_EXPLICIT_ACCOUNT = "state_explicit_account"
        private const val STATE_CATEGORY = "state_category"

        /**
         * No-network instrumentation seam for the Notes toggle's side effect: the immediate sync
         * after enabling, or the job cancellation after disabling. Production leaves this null.
         */
        @VisibleForTesting
        @JvmField internal var notesToggleEffectOverride: ((Context, Account, String, Boolean) -> Unit)? = null

        /**
         * No-network instrumentation seam for the address books the recovery picker lists for one
         * exact account generation. Production reads the account's local collection cache.
         */
        @VisibleForTesting
        @JvmField internal var recoveryAddressBooksOverride: ((Context, Account, String) -> List<RecoveryAddressBook>)? = null

        /** Global settings have no account identity and intentionally carry no account extra. */
        fun newIntent(context: Context): Intent = Intent(context, AppSettingsActivity::class.java)

        /** Opens Unsynced Notes as the root of Settings, with no hub ([newUnsyncedNotesIntent]). */
        internal const val EXTRA_UNSYNCED_NOTES = "unsynced_notes"
        private const val EXTRA_RECOVER_CONTACTS = "recover_contacts"

        /**
         * Settings, Unsynced Notes, for the sign-in and setup screens: no account extra, as global Settings, and the
         * screen itself as the root, so neither Recover deleted contacts nor any account's categories are one tap away,
         * and Back returns to the screen that opened it.
         */
        internal fun newUnsyncedNotesIntent(context: Context): Intent =
            newIntent(context).putExtra(EXTRA_UNSYNCED_NOTES, true)

        internal fun newRecoverContactsIntent(context: Context, account: Account, creationId: String): Intent =
            newIntent(context, account, creationId).putExtra(EXTRA_RECOVER_CONTACTS, true)

        internal fun readNativeBirthdays(context: Context, account: Account, creationId: String, stillWanted: () -> Boolean) =
            BirthdayMaintenance.check(context, account, creationId, stillWanted)

        internal fun setNativeBirthdaysEnabled(context: Context, account: Account, creationId: String, enabled: Boolean,
            stillWanted: () -> Boolean) = BirthdayMaintenance.turn(context, account, creationId, enabled, stillWanted)

        internal fun setNativeNotesEnabled(context: Context, account: Account, creationId: String, enabled: Boolean): Boolean {
            val appContext = context.applicationContext
            val manager = AccountManager.get(appContext)
            fun current() = ExactAccountRouting.validate(account, creationId, App.accountType, manager) != null
            val admission = NativeNotesCustody.acquire(appContext, account, creationId) ?: return false
            admission.use {
                if (AccountSettings.notesEnabled(manager, account) == enabled) return true
                if (!AccountSettings.writeNotesEnabled(manager, account, enabled) || !current()) return false
                notesToggleEffectOverride?.invoke(appContext, account, creationId, enabled) ?: run {
                    if (enabled) {
                        // The initial run uses the account's Sync now network policy.
                        val requestId = UUID.randomUUID().toString()
                        SyncStatusStore(appContext).recordRequested(account, setOf(SyncStatusStore.Service.NOTES),
                            requestId, System.currentTimeMillis())
                        NotesSyncCoordinator.request(appContext, account, creationId, NotesSyncPolicy.Trigger.TOGGLE, requestId)
                    } else {
                        NotesSyncCoordinator.cancel(ExactAccountIdentity(account.type, account.name, creationId))
                    }
                }
                return true
            }
        }

        internal fun newIntent(context: Context, category: SettingsCategory): Intent =
            newIntent(context).putExtra(EXTRA_CATEGORY, category.route)

        fun newIntent(
            context: Context,
            account: Account,
            creationId: String,
            category: SettingsCategory = SettingsCategory.HOME
        ): Intent {
            require(creationId.isNotBlank()) { "Creation ID must be nonblank" }
            return Intent(context, AppSettingsActivity::class.java).apply {
            putExtra(EXTRA_ACCOUNT, account)
            putExtra(EXTRA_CREATION_ID, creationId)
            putExtra(EXTRA_CATEGORY, category.route)
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        AppPreferences(this) // complete migration before any screen or process consumer reads values
        // Restored category fragments build their account-scoped preferences while the framework
        // recreates them inside super.onCreate, so the exact account must be resolved first.
        val accountRoute = resolveAccount(savedInstanceState)
        selectedAccount = accountRoute.account
        selectedCreationId = accountRoute.creationId
        hasExplicitAccountRoute = accountRoute.explicit
        super.onCreate(savedInstanceState)
        currentCategory = savedInstanceState?.getString(STATE_CATEGORY)?.let(SettingsCategory::fromRoute)
            ?: SettingsCategory.fromRoute(intent.getStringExtra(EXTRA_CATEGORY))

        supportFragmentManager.addOnBackStackChangedListener {
            val fragment = supportFragmentManager.findFragmentById(android.R.id.content)
            currentCategory = when (fragment) {
                is CategoryFragment -> fragment.category
                else -> SettingsCategory.HOME
            }
            updateTitle()
        }
        if (savedInstanceState == null) {
            if (intent.getBooleanExtra(EXTRA_UNSYNCED_NOTES, false)) showUnsyncedNotesAsRoot()
            else if (intent.getBooleanExtra(EXTRA_RECOVER_CONTACTS, false)) {
                if (!hasExplicitAccountRoute || exactSelectedAccount() == null) {
                    finish()
                    return
                }
                supportFragmentManager.beginTransaction()
                    .replace(android.R.id.content, RecoverContactsFragment()).commitNow()
                updateTitle()
            } else showCategory(currentCategory, addToBackStack = false)
        } else
            updateTitle()
    }

    /**
     * The menu route of the sign-in and setup screens: Unsynced Notes in place of the hub, with an empty back stack.
     * Committed at once, since the back-stack listener that sets the title runs only on a change of the back stack.
     */
    private fun showUnsyncedNotesAsRoot() {
        supportFragmentManager.beginTransaction().replace(android.R.id.content, UnsyncedNotesFragment()).commitNow()
        updateTitle()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putParcelable(STATE_ACCOUNT, selectedAccount)
        outState.putString(STATE_CREATION_ID, selectedCreationId)
        outState.putBoolean(STATE_EXPLICIT_ACCOUNT, hasExplicitAccountRoute)
        outState.putString(STATE_CATEGORY, currentCategory.route)
        super.onSaveInstanceState(outState)
    }

    private data class AccountRoute(val account: Account?, val creationId: String?, val explicit: Boolean)

    private fun resolveAccount(savedInstanceState: Bundle?): AccountRoute {
        val manager = AccountManager.get(this)
        val restoredExplicit = savedInstanceState?.getBoolean(STATE_EXPLICIT_ACCOUNT, false) == true
        val intentExplicit = intent.hasExtra(EXTRA_ACCOUNT) || intent.hasExtra(EXTRA_CREATION_ID)
        if (restoredExplicit || intentExplicit) {
            val candidate = if (restoredExplicit)
                savedInstanceState?.getParcelable<Account>(STATE_ACCOUNT)
            else intent.getParcelableExtra<Account>(EXTRA_ACCOUNT)
            val creationId = if (restoredExplicit)
                savedInstanceState?.getString(STATE_CREATION_ID)
            else intent.getStringExtra(EXTRA_CREATION_ID)
            val exact = ExactAccountRouting.validate(candidate, creationId, App.accountType, manager)
            return AccountRoute(exact, if (exact != null) creationId else null, true)
        }
        val active = ActiveAccountManager.getActiveAccount(this)
        val creationId = active?.let { manager.getUserData(it, AccountSettings.KEY_CREATION_ID) }
        val exact = ExactAccountRouting.validate(active, creationId, App.accountType, manager)
        return AccountRoute(exact, if (exact != null) creationId else null, false)
    }

    internal val openedFromDashboard: Boolean
        get() = intent.getBooleanExtra(EXTRA_FROM_DASHBOARD, false)

    internal fun exactSelectedAccount(): Account? {
        val exact = ExactAccountRouting.validate(selectedAccount, selectedCreationId, App.accountType,
            AccountManager.get(this))
        if (selectedAccount != null && exact == null) finish()
        return exact
    }

    /**
     * The exact accounts whose address books the recovery picker offers: only the routed account
     * for an explicit route, which never falls back to another account, otherwise every account.
     */
    internal fun recoveryAccounts(): List<Pair<Account, String>> {
        if (hasExplicitAccountRoute) {
            val exact = exactSelectedAccount() ?: return emptyList()
            return listOf(exact to selectedCreationId!!)
        }
        val manager = AccountManager.get(this)
        return manager.getAccountsByType(App.accountType).mapNotNull { account ->
            val creationId = manager.getUserData(account, AccountSettings.KEY_CREATION_ID) ?: return@mapNotNull null
            ExactAccountRouting.validate(account, creationId, App.accountType, manager)?.let { it to creationId }
        }
    }

    internal fun canRecoverContacts(): Boolean = !hasExplicitAccountRoute || exactSelectedAccount() != null

    internal fun showRecoverContacts() {
        supportFragmentManager.beginTransaction().replace(android.R.id.content, RecoverContactsFragment())
            .addToBackStack(RecoverContactsFragment::class.java.name).commit()
    }

    /** Settings → Unsynced Notes, on the back stack of the hub. */
    internal fun showUnsyncedNotes() {
        supportFragmentManager.beginTransaction().replace(android.R.id.content, UnsyncedNotesFragment())
            .addToBackStack(UnsyncedNotesFragment::class.java.name).commit()
    }

    internal fun showCategory(category: SettingsCategory, addToBackStack: Boolean = true) {
        currentCategory = category
        val fragment = if (category == SettingsCategory.HOME) HomeFragment() else CategoryFragment.newInstance(category)
        supportFragmentManager.beginTransaction().replace(android.R.id.content, fragment).apply {
            if (addToBackStack) addToBackStack(category.route)
        }.commit()
        updateTitle()
    }

    private fun updateTitle() {
        if (supportFragmentManager.findFragmentById(android.R.id.content) is RecoverContactsFragment) {
            title = getString(R.string.settings_recover_deleted_contacts)
            return
        }
        if (supportFragmentManager.findFragmentById(android.R.id.content) is UnsyncedNotesFragment) {
            title = getString(R.string.settings_unsynced_notes)
            return
        }
        title = getString(when (currentCategory) {
            SettingsCategory.HOME -> R.string.app_settings
            SettingsCategory.ACCOUNT -> R.string.settings_category_account
            SettingsCategory.SYNC -> R.string.settings_category_sync
            SettingsCategory.NOTIFICATIONS -> R.string.settings_category_notifications
            SettingsCategory.APPEARANCE -> R.string.settings_category_appearance
            SettingsCategory.EXPERIMENTAL -> R.string.settings_experimental_title
            SettingsCategory.HELP -> R.string.help
            SettingsCategory.ADVANCED -> R.string.settings_category_advanced
        })
    }

    class HomeFragment : PreferenceFragmentCompat() {
        override fun onCreatePreferences(savedInstanceState: Bundle?, rootKey: String?) {
            preferenceManager.sharedPreferencesName = AppPreferences.PREFERENCES_NAME
            setPreferencesFromResource(R.xml.settings_home, rootKey)
            val activity = requireActivity() as AppSettingsActivity
            activity.exactSelectedAccount()?.let { account ->
                findPreference<Preference>("settings_category_account")?.summary = account.name
            }
            val routes = mapOf(
                "settings_category_account" to SettingsCategory.ACCOUNT,
                "settings_category_sync" to SettingsCategory.SYNC,
                "settings_category_notifications" to SettingsCategory.NOTIFICATIONS,
                "settings_category_appearance" to SettingsCategory.APPEARANCE,
                "settings_category_experimental" to SettingsCategory.EXPERIMENTAL,
                "settings_category_help" to SettingsCategory.HELP
            )
            routes.forEach { (key, category) ->
                findPreference<Preference>(key)?.setOnPreferenceClickListener {
                    activity.showCategory(category)
                    true
                }
            }
            findPreference<Preference>("recover_deleted_contacts")?.apply {
                isEnabled = activity.canRecoverContacts()
                setOnPreferenceClickListener {
                    if (!activity.canRecoverContacts()) return@setOnPreferenceClickListener false
                    activity.showRecoverContacts()
                    true
                }
            }
            // For every store on this device, whatever the route: shown once the stores and the removal section are
            // read, while a store holds anything or cannot be read, or, with no store to show, while an account can't
            // be removed or the accounts can't be read (UnsyncedNotesFragment.refreshHubRow).
            findPreference<Preference>(UNSYNCED_NOTES_KEY)?.apply {
                isVisible = false
                setOnPreferenceClickListener {
                    activity.showUnsyncedNotes()
                    true
                }
            }
        }

        /** Each time, since a return from the screen does not create the preferences again. */
        override fun onResume() {
            super.onResume()
            findPreference<Preference>(UNSYNCED_NOTES_KEY)?.let { UnsyncedNotesFragment.refreshHubRow(this, it) }
        }

        companion object {
            internal const val UNSYNCED_NOTES_KEY = "unsynced_notes"
        }
    }

    /** Settings → Recover deleted contacts: pick an account's address book to open its deleted contacts. */
    class RecoverContactsFragment : PreferenceFragmentCompat() {
        private val host: AppSettingsActivity get() = requireActivity() as AppSettingsActivity

        override fun onCreatePreferences(savedInstanceState: Bundle?, rootKey: String?) {
            preferenceManager.sharedPreferencesName = AppPreferences.PREFERENCES_NAME
            val screen = preferenceManager.createPreferenceScreen(requireContext())
            preferenceScreen = screen
            val targets = host.recoveryAccounts()
            val appContext = requireContext().applicationContext
            lifecycleScope.launch {
                val loaded = withContext(Dispatchers.IO) {
                    targets.map { (account, creationId) -> Triple(account, creationId, loadAddressBooks(appContext, account, creationId)) }
                }
                if (!isAdded) return@launch
                // Publish only generations that are still current; a replaced account shows nothing.
                val current = loaded.filter { (account, creationId, books) ->
                    books != null && ExactAccountRouting.validate(account, creationId, App.accountType,
                        AccountManager.get(appContext)) != null
                }
                current.forEach { (account, creationId, books) ->
                    val category = PreferenceCategory(requireContext()).apply { title = account.name }
                    screen.addPreference(category)
                    books!!.forEach { book ->
                        category.addPreference(Preference(requireContext()).apply {
                            key = recoveryAddressBookKey(account, book.uid)
                            title = book.name
                            isPersistent = false
                            setOnPreferenceClickListener { open(account, creationId, book.uid) }
                        })
                    }
                }
                if (current.all { it.third.isNullOrEmpty() }) screen.addPreference(Preference(requireContext()).apply {
                    key = RECOVERY_NONE_KEY
                    setTitle(R.string.settings_recover_deleted_contacts_none)
                    // Not selectable rather than disabled, so the message keeps full contrast.
                    isSelectable = false
                    isPersistent = false
                })
            }
        }

        private fun open(account: Account, creationId: String, addressBookUid: String): Boolean {
            val context = requireContext()
            if (ExactAccountRouting.validate(account, creationId, App.accountType, AccountManager.get(context)) == null) {
                requireActivity().finish()
                return false
            }
            startActivity(io.silentsuite.sync.ui.etebase.CollectionActivity.newRecoveryIntent(context, account, creationId, addressBookUid))
            return true
        }

        private fun loadAddressBooks(context: Context, account: Account, creationId: String): List<RecoveryAddressBook>? {
            if (ExactAccountRouting.validate(account, creationId, App.accountType, AccountManager.get(context)) == null)
                return null
            if (BuildConfig.DEBUG) recoveryAddressBooksOverride?.let { return it(context, account, creationId) }
            return try {
                val settings = AccountSettings(context, account)
                val cache = io.silentsuite.sync.EtebaseLocalCache.getInstance(context, account.name)
                io.silentsuite.sync.HttpClient.Builder(context).setForeground(true).build().use { httpClient ->
                    val colMgr = io.silentsuite.sync.EtebaseLocalCache.getEtebase(context, httpClient.okHttpClient, settings).collectionManager
                    synchronized(cache) {
                        cache.decodableCollectionList(colMgr, io.silentsuite.sync.Constants.ETEBASE_TYPE_ADDRESS_BOOK) { _, error ->
                            // The binding's message can quote a decrypted value; log only the exception class.
                            io.silentsuite.sync.log.Logger.log.warning("Skipping an address book that could not be decoded: ${error.javaClass.name}")
                        }
                    }.map { RecoveryAddressBook(it.col.uid, it.meta.name.orEmpty()) }
                }
            } catch (e: Exception) {
                io.silentsuite.sync.log.Logger.log.warning("Could not list address books for recovery: ${e.javaClass.name}")
                null
            }
        }
    }

    class CategoryFragment : PreferenceFragmentCompat() {
        val category: SettingsCategory
            get() = SettingsCategory.fromRoute(requireArguments().getString(ARG_CATEGORY))
        private val host: AppSettingsActivity get() = requireActivity() as AppSettingsActivity
        private lateinit var appPreferences: AppPreferences
        private val keptCalendarPreferences = mutableListOf<Preference>()
        /** The open "Remove saved network?" dialog, for the runtime tests. */
        @VisibleForTesting internal var savedNetworkDialog: AlertDialog? = null
        /** The Birthdays switch's state check, or its turn and the check after it, while one runs. */
        private var birthdaysWork: Job? = null

        /** Whether the Birthdays switch's state check or turn is still running, for the runtime tests. */
        @VisibleForTesting internal val birthdaysBusy: Boolean get() = birthdaysWork?.isActive == true

        override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
            super.onViewCreated(view, savedInstanceState)
            if (category != SettingsCategory.SYNC) return
            viewLifecycleOwner.lifecycleScope.launch {
                viewLifecycleOwner.repeatOnLifecycle(Lifecycle.State.RESUMED) {
                    SystemSyncPolicy.contactsWriterChanges.collect {
                        birthdaysWork?.join()
                        renderManagedSyncSettings()
                        runBirthdays(null)
                    }
                }
            }
        }

        override fun onDestroyView() {
            // A plain dialog does not survive recreation; close it rather than leak its window.
            savedNetworkDialog?.dismiss()
            savedNetworkDialog = null
            super.onDestroyView()
        }

        override fun onResume() {
            super.onResume()
            when (category) {
                SettingsCategory.EXPERIMENTAL -> renderWebCalendarSettings()
                SettingsCategory.SYNC -> bindNotesNetworkSettings()
                SettingsCategory.APPEARANCE -> {
                    // A restored preference can still carry the choice from before a system language change.
                    requirePreference<ListPreference>("app_language").value =
                        AppCompatDelegate.getApplicationLocales()[0]?.language.orEmpty()
                }
                else -> Unit
            }
        }

        override fun onCreatePreferences(savedInstanceState: Bundle?, rootKey: String?) {
            preferenceManager.sharedPreferencesName = AppPreferences.PREFERENCES_NAME
            appPreferences = AppPreferences(requireContext())
            setPreferencesFromResource(when (category) {
                SettingsCategory.ACCOUNT -> R.xml.settings_account
                SettingsCategory.SYNC -> R.xml.settings_sync
                SettingsCategory.NOTIFICATIONS -> R.xml.settings_notifications
                SettingsCategory.APPEARANCE -> R.xml.settings_appearance
                SettingsCategory.EXPERIMENTAL -> R.xml.settings_experimental
                SettingsCategory.HELP -> R.xml.settings_help
                SettingsCategory.ADVANCED -> R.xml.settings_advanced
                SettingsCategory.HOME -> error("Home uses HomeFragment")
            }, rootKey)
            when (category) {
                SettingsCategory.ACCOUNT -> setupAccount()
                SettingsCategory.SYNC -> setupSync()
                SettingsCategory.NOTIFICATIONS -> setupNotifications()
                SettingsCategory.APPEARANCE -> setupAppearance()
                SettingsCategory.EXPERIMENTAL -> setupExperimental()
                SettingsCategory.HELP -> setupHelp()
                SettingsCategory.ADVANCED -> setupAdvanced()
                SettingsCategory.HOME -> Unit
            }
        }

        private inline fun <reified T : Preference> requirePreference(key: String): T =
            findPreference<T>(key) ?: error("Required preference '$key' is missing from ${category.route}")

        private fun exactSelectedAccount(): Account? = host.exactSelectedAccount()

        private fun accountSettings(): AccountSettings? {
            val account = exactSelectedAccount() ?: return null
            return try {
                AccountSettings(requireContext(), account)
            } catch (_: InvalidAccountException) {
                null
            }
        }

        /** Revalidates the retained generation immediately before each account-scoped write. */
        private fun mutateExactAccount(mutation: (AccountSettings) -> Unit): Boolean {
            val settings = accountSettings() ?: return false
            mutation(settings)
            return true
        }

        private fun setupAccount() {
            val account = exactSelectedAccount()
            requirePreference<Preference>("account_identity").summary =
                account?.name ?: getString(R.string.settings_account_not_available)
            requirePreference<Preference>("manage_account").apply {
                isEnabled = account != null
                setOnPreferenceClickListener {
                    val exact = exactSelectedAccount() ?: return@setOnPreferenceClickListener false
                    // Opened from this account's dashboard: go back to it rather than open a second one.
                    if (host.openedFromDashboard) host.finish()
                    else startActivity(AccountActivity.newIntent(requireContext(), exact, host.selectedCreationId!!))
                    true
                }
            }
            requirePreference<Preference>("manage_subscription").apply {
                // Billing lives on the hosted web app; a self-hosted server has no subscription.
                isVisible = account == null || !ProblemReport.isCustomServer(
                    AccountManager.get(requireContext()).getUserData(account, AccountSettings.KEY_URI),
                    Constants.serviceUrl.toString())
                setOnPreferenceClickListener {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(BillingManager.BILLING_MANAGE_URL)))
                    } catch (_: ActivityNotFoundException) {
                        Snackbar.make(requireView(), R.string.dashboard_open_app_unavailable, Snackbar.LENGTH_LONG).show()
                    }
                    true
                }
            }
            requirePreference<Preference>("password").apply {
                isEnabled = exactSelectedAccount() != null
                if (!isEnabled) setSummary(R.string.settings_sync_summary_not_available)
                setOnPreferenceClickListener {
                    val exact = exactSelectedAccount() ?: return@setOnPreferenceClickListener false
                    startActivity(ChangeEncryptionPasswordActivity.newIntent(
                        requireContext(), exact, host.selectedCreationId!!))
                    true
                }
            }
        }

        private fun setupExperimental() {
            val account = exactSelectedAccount()
            renderWebCalendarSettings()
            requirePreference<SwitchPreferenceCompat>("notes_enabled").apply {
                isEnabled = account != null
                isChecked = account != null && AccountSettings.notesEnabled(AccountManager.get(requireContext()), account)
                setOnPreferenceChangeListener { _, value ->
                    // Revalidate the retained generation immediately before the account-scoped write.
                    val exact = exactSelectedAccount() ?: return@setOnPreferenceChangeListener false
                    val creationId = host.selectedCreationId ?: return@setOnPreferenceChangeListener false
                    if (showNotesWebRefusal(exact, creationId)) return@setOnPreferenceChangeListener false
                    setNativeNotesEnabled(requireContext(), exact, creationId, value as Boolean)
                }
            }
            requirePreference<SwitchPreferenceCompat>("widgets_enabled").apply {
                isEnabled = account != null
                isChecked = account != null && AccountSettings.widgetsEnabled(AccountManager.get(requireContext()), account)
                setOnPreferenceChangeListener { _, value ->
                    val exact = exactSelectedAccount() ?: return@setOnPreferenceChangeListener false
                    val context = requireContext().applicationContext
                    if (!AccountSettings.writeWidgetsEnabled(AccountManager.get(context), exact, value as Boolean))
                        return@setOnPreferenceChangeListener false
                    io.silentsuite.sync.widgets.WidgetSettings.applyComponentState(context)
                    true
                }
            }
        }

        /**
         * Refresh the server checkmark and writer eligibility for this account generation. A policy
         * refusal skipped the writer entirely, so keep the last verified checkmark without a reread.
         */
        private fun runBirthdays(asked: Boolean?) {
            if (birthdaysBusy) return
            val switch = findPreference<SwitchPreferenceCompat>("birthdays_enabled") ?: return
            if (asked != null && !switch.isEnabled) return
            // Revalidated before any work; a replaced account finishes the screen.
            val exact = exactSelectedAccount() ?: return
            val creationId = host.selectedCreationId ?: return
            val appContext = requireContext().applicationContext
            val manager = AccountManager.get(appContext)
            val stillWanted = { ExactAccountRouting.validate(exact, creationId, App.accountType, manager) != null }
            switch.isEnabled = false
            birthdaysWork = lifecycleScope.launch {
                val (status, state, block) = withContext(Dispatchers.IO) {
                    val turned = asked?.let { setNativeBirthdaysEnabled(appContext, exact, creationId, it, stillWanted) }
                    val refusal = (turned as? ContactsWrite.Refused)?.block
                    if (refusal == ContactsWriterBlock.PAUSED || refusal == ContactsWriterBlock.ENABLING)
                        return@withContext Triple(null, null, refusal)
                    val state = readNativeBirthdays(appContext, exact, creationId, stillWanted)
                    Triple((turned as? ContactsWrite.Admitted)?.result?.status, state,
                        SystemSyncPolicy(appContext).contactsWriterBlock(exact, creationId))
                }
                showBirthdays(switch, asked, status, state, block)
            }
        }

        /**
         * Shows what the state check read (C5): checked for on, unchecked for off, and enabled only then; unknown leaves
         * the switch disabled. A known state clears an earlier error. After a turn that did not end done, a state other
         * than the one asked for shows the short error as the switch's summary until the next known state; `pending`
         * alone never reads as on.
         */
        private fun showBirthdays(switch: SwitchPreferenceCompat, asked: Boolean?, outcome: BirthdayReconciler.RunStatus?,
            state: BirthdayMaintenance.State?, block: ContactsWriterBlock?) {
            if (!isAdded || exactSelectedAccount() == null) return
            val on = when (state) {
                BirthdayMaintenance.State.ON -> true
                BirthdayMaintenance.State.OFF -> false
                BirthdayMaintenance.State.UNKNOWN, null -> null
            }
            val reason = when (block) {
                ContactsWriterBlock.PAUSED -> R.string.settings_birthdays_contacts_paused
                ContactsWriterBlock.ENABLING -> R.string.settings_birthdays_contacts_enabling
                else -> null
            }
            if (on != null) switch.isChecked = on
            switch.isEnabled = on != null && block == null
            val contactsLink = requirePreference<Preference>("open_birthdays_contacts_sync")
            val wasBlocked = contactsLink.isVisible
            contactsLink.isVisible = reason != null
            if (reason != null)
                switch.setSummary(reason)
            else if (asked != null && outcome != BirthdayReconciler.RunStatus.DONE && on != asked)
                switch.summary = getString(R.string.settings_birthdays_failed)
            else if (on != null || wasBlocked)
                switch.summary = null
        }

        private fun webCalendarRow(): ExactAccountIdentity? {
            val account = exactSelectedAccount() ?: return null
            val creationId = host.selectedCreationId ?: return null
            return ExactAccountIdentity(account.type, account.name, creationId)
        }

        private fun renderWebCalendarSettings() {
            val calendar = WebCalendar.get()
            calendar.reconcileRows()
            val row = webCalendarRow()
            val buildCanOpen = calendar.canOpenInBuild()
            val bundle = if (buildCanOpen) calendar.bundle() else null
            val availability = when {
                !buildCanOpen -> WebCalendar.Availability.BUILD_DISABLED
                bundle == null -> WebCalendar.Availability.MISSING_BUNDLE
                row == null -> WebCalendar.Availability.UNAVAILABLE
                else -> calendar.availability(row, bundle)
            }
            val records = calendar.records()
            val kept = if (row == null) emptyList() else records.orEmpty().filter {
                it.state == WebCalendarProfileState.KEPT && it.sameAccount(row) &&
                    (availability == WebCalendar.Availability.AVAILABLE || it.owner == row &&
                        availability != WebCalendar.Availability.HOSTED_ACCOUNT_REQUIRED)
            }
            requirePreference<SwitchPreferenceCompat>("web_home_enabled").apply {
                isVisible = buildCanOpen && row != null && (WebHome.eligible(row) || WebHome.choice(host, row) == true)
                isChecked = row != null && WebHome.choice(host, row) == true
                setOnPreferenceChangeListener { _, value ->
                    val exact = webCalendarRow() ?: return@setOnPreferenceChangeListener false
                    if (WebHome.setChoice(host, exact, value == true)) {
                        renderWebCalendarSettings()
                        true
                    } else {
                        WebCalendarPrompts.changed(host)
                        false
                    }
                }
            }
            val enabled = row != null && calendar.enabledProfile(row, bundle) != null
            requirePreference<SwitchPreferenceCompat>("web_calendar_enabled").apply {
                isVisible = buildCanOpen
                isChecked = enabled
                isEnabled = records != null && availability == WebCalendar.Availability.AVAILABLE &&
                    (enabled || kept.isEmpty())
                setSummary(when {
                    availability == WebCalendar.Availability.MISSING_BUNDLE -> R.string.web_calendar_missing_bundle
                    availability == WebCalendar.Availability.UNSUPPORTED_WEBVIEW -> R.string.web_calendar_unsupported_webview
                    availability == WebCalendar.Availability.HOSTED_ACCOUNT_REQUIRED -> R.string.web_calendar_needs_hosted_account
                    availability == WebCalendar.Availability.UNAVAILABLE || records == null -> R.string.settings_account_not_available
                    !enabled && kept.isNotEmpty() -> R.string.web_calendar_kept_body
                    else -> R.string.web_calendar_summary
                })
                setOnPreferenceChangeListener { _, value ->
                    val exact = webCalendarRow() ?: return@setOnPreferenceChangeListener false
                    if (value == true) {
                        if (!calendar.enable(exact)) {
                            WebCalendarPrompts.changed(host)
                            renderWebCalendarSettings()
                            false
                        } else {
                            renderWebCalendarSettings()
                            true
                        }
                    } else {
                        WebCalendarPrompts.endUse(host, exact, onDelete = {}, onClose = ::renderWebCalendarSettings)
                        false
                    }
                }
            }
            for (preference in keptCalendarPreferences) preferenceScreen.removePreference(preference)
            keptCalendarPreferences.clear()
            if (row == null) return
            for (profile in kept) {
                val offer = profile.offer()
                val preference = Preference(requireContext()).apply {
                    isPersistent = false
                    setTitle(R.string.web_calendar_data_title)
                    summary = if (profile.owner == row) getString(R.string.web_calendar_kept_body)
                        else getString(R.string.web_calendar_earlier_data, row.name)
                    setOnPreferenceClickListener {
                        WebCalendarPrompts.kept(host, offer, row, ::renderWebCalendarSettings)
                        true
                    }
                }
                preferenceScreen.addPreference(preference)
                keptCalendarPreferences += preference
            }
        }

        private fun bindNotesNetworkSettings() {
            val account = exactSelectedAccount()
            val enabled = account != null && AccountSettings.notesEnabled(AccountManager.get(requireContext()), account)
            requirePreference<PreferenceCategory>("notes_network").apply {
                isVisible = enabled
                isEnabled = enabled
            }
            notesNetworkPreference("notes_automatic_network", account, { it.automatic },
                { m, a, v -> AccountSettings.writeNotesAutomaticNetwork(m, a, v) },
                { if (it == NotesNetworkPolicy.Allowed.WIFI_ONLY) R.string.settings_notes_automatic_network_wifi
                  else R.string.settings_notes_automatic_network_any })
            notesNetworkPreference("notes_sync_now_network", account, { it.syncNow },
                { m, a, v -> AccountSettings.writeNotesSyncNowNetwork(m, a, v) },
                { if (it == NotesNetworkPolicy.Allowed.WIFI_ONLY) R.string.settings_notes_sync_now_network_wifi
                  else R.string.settings_notes_sync_now_network_any })
        }

        /** One of the two Notes network settings (design 3.6): never persisted by the preference, always written to the exact account. */
        private fun showNotesWebRefusal(account: Account, creationId: String): Boolean {
            if (AccountSettings.notesEditor(AccountManager.get(requireContext()), account, creationId) !=
                AccountSettings.Companion.NotesEditor.WEB) return false
            Snackbar.make(requireView(), R.string.notes_uses_web_editor, Snackbar.LENGTH_LONG).show()
            return true
        }

        private fun notesNetworkPreference(
            key: String,
            account: Account?,
            current: (NotesNetworkPolicy.Settings) -> NotesNetworkPolicy.Allowed,
            write: (AccountManager, Account, NotesNetworkPolicy.Allowed) -> Boolean,
            summaryOf: (NotesNetworkPolicy.Allowed) -> Int,
        ) {
            val preference = requirePreference<ListPreference>(key)
            if (account == null) {
                preference.isEnabled = false
                return
            }
            val stored = current(AccountSettings.notesNetworkSettings(AccountManager.get(requireContext()), account))
            preference.value = stored.name
            preference.setSummary(summaryOf(stored))
            preference.setOnPreferenceChangeListener { _, value ->
                // Revalidate the retained generation immediately before the account-scoped write.
                val exact = exactSelectedAccount() ?: return@setOnPreferenceChangeListener false
                val chosen = NotesNetworkPolicy.Allowed.values().firstOrNull { it.name == value }
                    ?: return@setOnPreferenceChangeListener false
                val appContext = requireContext().applicationContext
                val creationId = host.selectedCreationId ?: return@setOnPreferenceChangeListener false
                if (showNotesWebRefusal(exact, creationId)) return@setOnPreferenceChangeListener false
                val admission = NativeNotesCustody.acquire(appContext, exact, creationId)
                    ?: return@setOnPreferenceChangeListener false
                val manager = AccountManager.get(appContext)
                // Notes may have been turned off while this choice dialog was open.
                if (!admission.use { AccountSettings.notesEnabled(manager, exact) && write(manager, exact, chosen) })
                    return@setOnPreferenceChangeListener false
                preference.setSummary(summaryOf(chosen))
                true
            }
        }

        private fun setupSync() {
            val settings = host.selectedAccount?.let { accountSettings() }
            renderManagedSyncSettings()
            val interval = requirePreference<ListPreference>("sync_interval")
            if (settings == null) {
                interval.isEnabled = false
                interval.setSummary(R.string.settings_sync_summary_not_available)
            } else {
                val appContext = requireContext().applicationContext
                val policy = SystemSyncPolicy(appContext)
                val managed = policy.hasManagedModes(settings.account)
                val current = if (managed)
                    host.selectedCreationId?.let { policy.read(settings.account, it)?.interval }
                else settings.getSyncInterval(CalendarContract.AUTHORITY)
                current?.let { currentInterval ->
                    interval.value = currentInterval.toString()
                    updateIntervalSummary(interval, currentInterval)
                    interval.setOnPreferenceChangeListener { _, newValue ->
                        val seconds = (newValue as String).toLong()
                        val exact = exactSelectedAccount() ?: return@setOnPreferenceChangeListener false
                        val generation = host.selectedCreationId ?: return@setOnPreferenceChangeListener false
                        if (policy.hasManagedModes(exact)) {
                            lifecycleScope.launch {
                                withContext(Dispatchers.IO) { policy.setInterval(exact, generation, seconds) }
                                if (exactSelectedAccount() == exact) {
                                    policy.read(exact, generation)?.let {
                                        interval.value = it.interval.toString()
                                        updateIntervalSummary(interval, it.interval)
                                    }
                                }
                            }
                            return@setOnPreferenceChangeListener false
                        }
                        if (!mutateExactAccount { it.setSyncInterval(App.addressBooksAuthority, seconds) })
                            return@setOnPreferenceChangeListener false
                        if (!mutateExactAccount { it.setSyncInterval(CalendarContract.AUTHORITY, seconds) })
                            return@setOnPreferenceChangeListener false
                        TASK_PROVIDERS.forEach { provider ->
                            if (!mutateExactAccount { it.setSyncInterval(provider.authority, seconds) })
                                return@setOnPreferenceChangeListener false
                        }
                        updateIntervalSummary(interval, seconds)
                        true
                    }
                } ?: run {
                    interval.isEnabled = false
                    interval.setSummary(R.string.settings_sync_summary_not_available)
                }
            }

            requirePreference<SwitchPreferenceCompat>("sync_wifi_only").apply {
                isEnabled = settings != null
                if (settings != null) {
                    isChecked = settings.syncWifiOnly
                    setOnPreferenceChangeListener { _, value ->
                        mutateExactAccount { it.setSyncWiFiOnly(value as Boolean) }
                    }
                }
            }
            // A saved network name can no longer be matched (#971): it is shown, explained and
            // removable, and a new one cannot be entered.
            requirePreference<Preference>("sync_wifi_only_ssid").apply {
                val ssid = settings?.syncWifiOnlySSID
                isVisible = ssid != null
                if (ssid != null) {
                    summary = getString(R.string.settings_sync_wifi_only_ssid_blocked, ssid)
                    setOnPreferenceClickListener {
                        savedNetworkDialog = MaterialAlertDialogBuilder(requireContext())
                            .setTitle(R.string.settings_sync_wifi_only_ssid_remove_title)
                            .setMessage(R.string.settings_sync_wifi_only_ssid_remove_message)
                            .setPositiveButton(R.string.settings_sync_wifi_only_ssid_remove) { _, _ ->
                                if (mutateExactAccount { it.syncWifiOnlySSID = null }) isVisible = false
                            }
                            .setNegativeButton(android.R.string.cancel, null)
                            .show()
                        true
                    }
                }
            }
            requirePreference<SwitchPreferenceCompat>("birthdays_enabled").apply {
                // Disabled until the state check has answered; the change listener never flips the switch itself.
                isEnabled = false
                setOnPreferenceChangeListener { _, value ->
                    runBirthdays(value as Boolean)
                    false
                }
            }
            requirePreference<Preference>("open_birthdays_contacts_sync").apply {
                isVisible = false
                setOnPreferenceClickListener {
                    if (exactSelectedAccount() == null) return@setOnPreferenceClickListener false
                    scrollToPreference("managed_contacts")
                    true
                }
            }
            requirePreference<SwitchPreferenceCompat>("prefer_tasksorg").apply {
                isChecked = appPreferences.preferTasksOrg
                setOnPreferenceChangeListener { _, value ->
                    appPreferences.preferTasksOrg = value as Boolean
                    Snackbar.make(requireView(), R.string.app_settings_prefer_tasksorg_snack, Snackbar.LENGTH_LONG).show()
                    true
                }
            }
        }

        private fun renderManagedSyncSettings() {
            val category = requirePreference<PreferenceCategory>("managed_sync_modes")
            category.removeAll()
            val account = exactSelectedAccount()
            val creationId = host.selectedCreationId
            val policy = SystemSyncPolicy(requireContext())
            val snapshot = if (account != null && creationId != null) policy.read(account, creationId) else null
            category.isVisible = account != null && snapshot != null && (!snapshot.readable || policy.hasManagedModes(account))
            if (!category.isVisible || account == null || creationId == null || snapshot == null) return
            if (!snapshot.readable) {
                category.addPreference(Preference(requireContext()).apply {
                    setTitle(R.string.web_home_reset_sync_modes)
                    setOnPreferenceClickListener {
                        MaterialAlertDialogBuilder(requireContext()).setTitle(R.string.web_home_reset_sync_modes)
                            .setMessage(getString(R.string.web_settings_account_scope, account.name) + "\n\n" +
                                getString(R.string.web_home_reset_sync_modes_message))
                            .setPositiveButton(android.R.string.ok) { _, _ ->
                                if (exactSelectedAccount() == account) {
                                    policy.resetUnreadable(account, creationId)
                                    renderManagedSyncSettings()
                                }
                            }.setNegativeButton(android.R.string.cancel, null).show()
                        true
                    }
                })
                return
            }
            for ((type, state) in snapshot.types) {
                val title = when (type) {
                    SystemSyncPolicy.Type.CALENDAR -> R.string.settings_caldav
                    SystemSyncPolicy.Type.CONTACTS -> R.string.settings_carddav
                    SystemSyncPolicy.Type.TASKS -> R.string.settings_taskdav
                }
                category.addPreference(Preference(requireContext()).apply {
                    if (type == SystemSyncPolicy.Type.CONTACTS) key = "managed_contacts"
                    setTitle(title)
                    setSummary(if (state.waiting) R.string.web_home_sync_change_waiting else when (state.mode) {
                        SystemSyncPolicy.Mode.BOTH -> R.string.web_home_mode_both
                        SystemSyncPolicy.Mode.ANDROID_ONLY -> R.string.web_home_mode_android_only
                        SystemSyncPolicy.Mode.WEB_ONLY -> R.string.web_home_mode_web_only
                    })
                    isSelectable = !state.mode.allowsAndroid
                    setOnPreferenceClickListener {
                        MaterialAlertDialogBuilder(requireContext()).setTitle(title)
                            .setMessage(getString(R.string.web_settings_account_scope, account.name) + "\n\n" +
                                getString(R.string.web_settings_sync_both))
                            .setPositiveButton(android.R.string.ok) { _, _ ->
                                if (exactSelectedAccount() == account) viewLifecycleOwner.lifecycleScope.launch {
                                    withContext(Dispatchers.IO) {
                                        policy.setMode(account, creationId, type, SystemSyncPolicy.Mode.BOTH)
                                    }
                                    if (exactSelectedAccount() == account) renderManagedSyncSettings()
                                }
                            }.setNegativeButton(android.R.string.cancel, null).show()
                        true
                    }
                })
            }
        }

        private fun updateIntervalSummary(preference: ListPreference, seconds: Long) {
            if (seconds == AccountSettings.SYNC_INTERVAL_MANUALLY)
                preference.setSummary(R.string.settings_sync_summary_manually)
            else
                preference.summary = getString(R.string.settings_sync_summary_periodically, preference.entry)
        }

        private fun setupNotifications() {
            requirePreference<Preference>("notification_settings").apply {
                setOnPreferenceClickListener {
                    startActivity(Intent(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                        putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, requireContext().packageName)
                    })
                    true
                }
            }
            requirePreference<SwitchPreferenceCompat>("show_change_notification").apply {
                isChecked = appPreferences.showChangeNotification
                setOnPreferenceChangeListener { _, value ->
                    appPreferences.showChangeNotification = value as Boolean
                    true
                }
            }
        }

        private fun setupAppearance() {
            requirePreference<ListPreference>("app_language").apply {
                summaryProvider = ListPreference.SimpleSummaryProvider.getInstance()
                setOnPreferenceChangeListener { _, value ->
                    AppCompatDelegate.setApplicationLocales(LocaleListCompat.forLanguageTags(value as String))
                    true
                }
            }
            requirePreference<ListPreference>("theme_mode").apply {
                value = appPreferences.themeMode.toString()
                summary = localizedThemeSummary(appPreferences.themeMode)
                setOnPreferenceChangeListener { _, value ->
                    val mode = (value as String).toInt()
                    appPreferences.themeMode = mode
                    summary = localizedThemeSummary(mode)
                    AppCompatDelegate.setDefaultNightMode(mode)
                    true
                }
            }
            requirePreference<Preference>("reset_hints").setOnPreferenceClickListener {
                HintManager.resetHints(requireContext())
                Snackbar.make(requireView(), R.string.app_settings_reset_hints_success, Snackbar.LENGTH_LONG).show()
                true
            }
        }

        private fun localizedThemeSummary(mode: Int): String = getString(when (mode) {
            AppCompatDelegate.MODE_NIGHT_NO -> R.string.settings_theme_light
            AppCompatDelegate.MODE_NIGHT_YES -> R.string.settings_theme_dark
            else -> R.string.settings_theme_system
        })

        private fun setupHelp() {
            requirePreference<Preference>("report_problem").setOnPreferenceClickListener {
                startActivity(ReportProblemActivity.newIntent(requireContext()))
                true
            }
            requirePreference<Preference>("settings_category_advanced").setOnPreferenceClickListener {
                host.showCategory(SettingsCategory.ADVANCED)
                true
            }
        }

        private fun setupAdvanced() {
            requirePreference<SwitchPreferenceCompat>("override_proxy").apply {
                isChecked = appPreferences.overrideProxy
                setOnPreferenceChangeListener { _, value ->
                    appPreferences.overrideProxy = value as Boolean
                    true
                }
            }
            requirePreference<EditTextPreference>("proxy_host").apply {
                text = appPreferences.proxyHost
                summary = appPreferences.proxyHost
                setOnPreferenceChangeListener { _, value ->
                    val host = value as String
                    if (!ProxySettingsValidation.isValidHost(host)) {
                        Snackbar.make(requireView(), R.string.settings_invalid_proxy_host, Snackbar.LENGTH_LONG).show()
                        return@setOnPreferenceChangeListener false
                    }
                    appPreferences.proxyHost = host
                    summary = host
                    true
                }
            }
            requirePreference<EditTextPreference>("proxy_port").apply {
                text = appPreferences.proxyPort.toString()
                summary = appPreferences.proxyPort.toString()
                setOnPreferenceChangeListener { _, value ->
                    val port = ProxySettingsValidation.parsePort(value as String)
                    if (port == null) {
                        Snackbar.make(requireView(), R.string.settings_invalid_proxy_port, Snackbar.LENGTH_LONG).show()
                        return@setOnPreferenceChangeListener false
                    }
                    appPreferences.proxyPort = port
                    text = port.toString()
                    summary = port.toString()
                    true
                }
            }
            requirePreference<SwitchPreferenceCompat>("distrust_system_certs").apply {
                isChecked = appPreferences.distrustSystemCertificates
                setOnPreferenceChangeListener { _, value ->
                    appPreferences.distrustSystemCertificates = value as Boolean
                    true
                }
            }
            requirePreference<Preference>("reset_certificates").apply {
                isVisible = BuildConfig.customCerts
                setOnPreferenceClickListener {
                    if (CustomCertManager.resetCertificates(requireActivity()))
                        Snackbar.make(requireView(), R.string.app_settings_reset_certificates_success, Snackbar.LENGTH_LONG).show()
                    true
                }
            }
            requirePreference<SwitchPreferenceCompat>("log_to_file").apply {
                isChecked = appPreferences.logToFile
                setOnPreferenceChangeListener { _, value -> appPreferences.logToFile = value as Boolean; true }
            }
            requirePreference<SwitchPreferenceCompat>("log_verbose").apply {
                isChecked = appPreferences.verboseLogging
                setOnPreferenceChangeListener { _, value -> appPreferences.verboseLogging = value as Boolean; true }
            }
            requirePreference<Preference>("show_scheduling_diagnostics").setOnPreferenceClickListener {
                startActivity(DebugInfoActivity.newSchedulingIntent(requireContext()))
                true
            }
            requirePreference<Preference>("show_debug_info").setOnPreferenceClickListener {
                startActivity(DebugInfoActivity.newIntent(requireContext()))
                true
            }
        }

        companion object {
            private const val ARG_CATEGORY = "category"
            fun newInstance(category: SettingsCategory) = CategoryFragment().apply {
                arguments = Bundle().apply { putString(ARG_CATEGORY, category.route) }
            }
        }
    }
}
