/*
 * Copyright © 2013 – 2015 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */
package io.silentsuite.sync

import android.accounts.Account
import android.accounts.AccountManager
import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.os.Bundle
import at.bitfire.vcard4android.ContactsStorageException
import at.bitfire.vcard4android.GroupMethod
import io.silentsuite.sync.log.Logger
import java.net.URI
import java.net.URISyntaxException
import java.util.logging.Level
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import io.silentsuite.sync.notes.NotesNetworkPolicy

class AccountSettings
@Throws(InvalidAccountException::class)
constructor(internal val context: Context, internal val account: Account) {
    internal val accountManager: AccountManager


    // authentication settings

    var uri: URI?
        get() {
            val uri = accountManager.getUserData(account, KEY_URI)
            if (uri == null) {
                return null
            }
            try {
                return URI(uri)
            } catch (e: URISyntaxException) {
                return null
            }

        }
        set(uri) = accountManager.setUserData(account, KEY_URI, uri.toString())

    val syncWifiOnly: Boolean
        get() = accountManager.getUserData(account, KEY_WIFI_ONLY) != null

    var syncWifiOnlySSID: String?
        get() = accountManager.getUserData(account, KEY_WIFI_ONLY_SSID)
        set(ssid) = accountManager.setUserData(account, KEY_WIFI_ONLY_SSID, ssid)

    var etebaseSession: String?
        get() = accountManager.getUserData(account, KEY_ETEBASE_SESSION)
        set(value) = accountManager.setUserData(account, KEY_ETEBASE_SESSION, value)

    // CalDAV settings

    var manageCalendarColors: Boolean
        get() = accountManager.getUserData(account, KEY_MANAGE_CALENDAR_COLORS) == null
        set(manage) = accountManager.setUserData(account, KEY_MANAGE_CALENDAR_COLORS, if (manage) null else "0")


    // CardDAV settings

    var groupMethod: GroupMethod
        get() {
            val name = accountManager.getUserData(account, KEY_CONTACT_GROUP_METHOD)
            return if (name != null)
                GroupMethod.valueOf(name)
            else
                GroupMethod.GROUP_VCARDS
        }
        set(method) {
            val name = if (method == GroupMethod.GROUP_VCARDS) null else method.name
            accountManager.setUserData(account, KEY_CONTACT_GROUP_METHOD, name)
        }


    init {

        accountManager = AccountManager.get(context)

        synchronized(AccountSettings::class.java) {
            val versionStr = accountManager.getUserData(account, KEY_SETTINGS_VERSION)
                    ?: throw InvalidAccountException(account)

            var version = 0
            try {
                version = Integer.parseInt(versionStr)
            } catch (ignored: NumberFormatException) {
            }

            Logger.log.fine("Account settings version " + version + ", current version: " + CURRENT_VERSION)

            if (version < CURRENT_VERSION)
                update(version)
        }
    }

    fun username(): String {
        return accountManager.getUserData(account, KEY_USERNAME)
                ?: throw IllegalStateException("Username not set")
    }

    fun username(userName: String) {
        accountManager.setUserData(account, KEY_USERNAME, userName)
    }

    fun password(): String {
        return accountManager.getPassword(account)
                ?: throw IllegalStateException("Password not set")
    }

    fun password(password: String) {
        accountManager.setPassword(account, password)
    }


    // sync. settings

    fun getSyncInterval(authority: String): Long? {
        if (ContentResolver.getIsSyncable(account, authority) <= 0)
            return null

        if (ContentResolver.getSyncAutomatically(account, authority)) {
            val syncs = ContentResolver.getPeriodicSyncs(account, authority)
            return if (syncs.isEmpty())
                SYNC_INTERVAL_MANUALLY
            else
                syncs[0].period
        } else
            return SYNC_INTERVAL_MANUALLY
    }

    fun setSyncInterval(authority: String, seconds: Long) {
        if (seconds == SYNC_INTERVAL_MANUALLY) {
            ContentResolver.setSyncAutomatically(account, authority, false)
        } else {
            ContentResolver.setSyncAutomatically(account, authority, true)
            ContentResolver.addPeriodicSync(account, authority, Bundle(), seconds)
        }
    }

    fun setSyncWiFiOnly(wiFiOnly: Boolean) {
        accountManager.setUserData(account, KEY_WIFI_ONLY, if (wiFiOnly) "1" else null)
    }


    // update from previous account settings

    private fun update(fromVersion: Int) {
        val toVersion = CURRENT_VERSION
        Logger.log.info("Updating account settings from version " + fromVersion + " to " + toVersion)
        try {
            updateInner(fromVersion)
            accountManager.setUserData(account, KEY_SETTINGS_VERSION, toVersion.toString())
        } catch (e: Exception) {
            Logger.log.log(Level.SEVERE, "Couldn't update account settings", e)
        }

    }

    @Throws(ContactsStorageException::class)
    private fun updateInner(fromVersion: Int) {
        if (fromVersion < 2) {
        }
    }

    class AppUpdatedReceiver : BroadcastReceiver() {

        @SuppressLint("UnsafeProtectedBroadcastReceiver,MissingPermission")
        override fun onReceive(context: Context, intent: Intent) {
            Logger.log.info("SilentSuite was updated, checking for AccountSettings version")

            // peek into AccountSettings to initiate a possible migration
            val accountManager = AccountManager.get(context)
            for (account in accountManager.getAccountsByType(App.accountType))
                try {
                    Logger.log.info("Checking account settings")
                    AccountSettings(context, account)
                } catch (e: InvalidAccountException) {
                    Logger.log.log(Level.SEVERE, "Couldn't check for updated account settings", e)
                }

        }

    }

    class AccountMigrationException(msg: String) : Exception(msg)

    companion object {
        const val CURRENT_VERSION = 2
        const val KEY_SETTINGS_VERSION = "version"
        const val KEY_URI = "uri"
        const val KEY_USERNAME = "user_name"
        private val KEY_WIFI_ONLY = "wifi_only"
        const val KEY_ETEBASE_SESSION = "etebase_session"
        const val KEY_POST_LOGIN_SETUP_STATE = "post_login_setup_state_v1"
        const val KEY_CREATION_ID = "post_login_creation_id"
        const val KEY_LIMITED_INTEGRATIONS = "post_login_limited_integrations_v1"
        const val KEY_INITIAL_SYNC_REQUEST_ID = "post_login_initial_sync_request_id_v1"
        const val KEY_CONTEXTUAL_PERMISSION_DENIALS = "post_login_contextual_permission_denials_v1"
        const val KEY_NOTES_ENABLED = "notes_enabled_v1"
        internal const val KEY_NOTES_EDITOR = "android_notes_editor_v1"
        const val KEY_WEB_CALENDAR_ENABLED = "web_calendar_enabled_v1"
        private const val KEY_WEB_HOME = "android_web_home_v1"
        const val KEY_WIDGETS_ENABLED = "home_screen_widgets_enabled_v1"
        const val KEY_COLLECTION_LIST_TYPES = "collection_list_types_v1"
        const val KEY_NOTES_AUTOMATIC_NETWORK = "notes_automatic_network_v1"
        const val KEY_NOTES_SYNC_NOW_NETWORK = "notes_sync_now_network_v1"
        private const val MAX_INITIAL_SYNC_REQUEST_ID_LENGTH = 128
        private val CONTEXTUAL_PERMISSION_DENIAL_VALUES = setOf("CALENDAR", "CONTACTS", "TASKS")
        // sync on WiFi only (default: false)
        private val KEY_WIFI_ONLY_SSID = "wifi_only_ssid"  // restrict sync to specific WiFi SSID

        /**
         * Time range limitation to the past [in days]
         * value = null            default value (DEFAULT_TIME_RANGE_PAST_DAYS)
         * < 0 (-1)          no limit
         * >= 0              entries more than n days in the past won't be synchronized
         */
        private val KEY_TIME_RANGE_PAST_DAYS = "time_range_past_days"
        private val DEFAULT_TIME_RANGE_PAST_DAYS = 90

        /* Whether SilentSuite sets the local calendar color to the value from service DB at every sync
       value = null (not existing)     true (default)
               "0"                     false */
        private val KEY_MANAGE_CALENDAR_COLORS = "manage_calendar_colors"

        /**
         * Contact group method:
         * value = null (not existing)     groups as separate VCards (default)
         * "CATEGORIES"            groups are per-contact CATEGORIES
         */
        private val KEY_CONTACT_GROUP_METHOD = "contact_group_method"

        val SYNC_INTERVAL_MANUALLY: Long = -1

        // XXX: Workaround a bug in Android where passing a bundle to addAccountExplicitly doesn't work.
        fun setUserData(accountManager: AccountManager, account: Account, uri: URI?, userName: String) {
            accountManager.setUserData(account, KEY_SETTINGS_VERSION, CURRENT_VERSION.toString())
            accountManager.setUserData(account, KEY_USERNAME, userName)
            accountManager.setUserData(account, KEY_URI, uri?.toString())
        }

        /** Writes one AccountManager field and proves its exact read-back before continuing. */
        fun writeVerified(accountManager: AccountManager, account: Account, key: String, value: String?): Boolean {
            accountManager.setUserData(account, key, value)
            return accountManager.getUserData(account, key) == value
        }

        /** A prior Web Calendar opt-in never supplies a home choice for this row. */
        internal fun webHomeChoice(manager: AccountManager, account: Account, creationId: String): Boolean? =
            when (manager.getUserData(account, KEY_WEB_HOME)) {
                "$creationId:web" -> true
                "$creationId:android" -> false
                else -> null
            }

        internal fun writeWebHomeChoice(
            manager: AccountManager, account: Account, creationId: String, enabled: Boolean,
        ): Boolean = synchronized(io.silentsuite.sync.ui.setup.AccountCreationRegistry.ROW_LOCK) {
            fun current() = io.silentsuite.sync.ui.setup.ExactAccountRouting.validate(
                account, creationId, App.accountType, manager,
            ) != null
            current() && writeVerified(manager, account, KEY_WEB_HOME, "$creationId:${if (enabled) "web" else "android"}") &&
                current() && webHomeChoice(manager, account, creationId) == enabled
        }

        fun setupState(accountManager: AccountManager, account: Account, bootstrapped: Boolean): PostLoginSetupState? =
            PostLoginSetupState.decode(accountManager.getUserData(account, KEY_POST_LOGIN_SETUP_STATE), bootstrapped)

        fun writeSetupState(accountManager: AccountManager, account: Account, state: PostLoginSetupState): Boolean =
            writeVerified(accountManager, account, KEY_POST_LOGIN_SETUP_STATE, state.name)

        fun initialSyncRequestId(
            accountManager: AccountManager,
            account: Account,
        ): String? = accountManager.getUserData(account, KEY_INITIAL_SYNC_REQUEST_ID)
            ?.takeIf { requestId ->
                requestId.length in 1..MAX_INITIAL_SYNC_REQUEST_ID_LENGTH
            }

        fun writeInitialSyncRequestId(
            accountManager: AccountManager,
            account: Account,
            requestId: String,
        ): Boolean {
            if (requestId.length !in 1..MAX_INITIAL_SYNC_REQUEST_ID_LENGTH) return false
            return writeVerified(accountManager, account, KEY_INITIAL_SYNC_REQUEST_ID, requestId)
        }

        fun clearInitialSyncRequestId(
            accountManager: AccountManager,
            account: Account,
            expectedRequestId: String,
        ): Boolean {
            if (initialSyncRequestId(accountManager, account) != expectedRequestId) return false
            return writeVerified(accountManager, account, KEY_INITIAL_SYNC_REQUEST_ID, null)
        }

        fun contextualPermissionDenials(
            accountManager: AccountManager,
            account: Account,
        ): Set<String> {
            val encoded = accountManager.getUserData(account, KEY_CONTEXTUAL_PERMISSION_DENIALS)
                ?.takeIf { it.isNotBlank() }
                ?: return emptySet()
            val values = encoded.split(',').toSet()
            return values.takeIf { it.all(CONTEXTUAL_PERMISSION_DENIAL_VALUES::contains) }
                ?: emptySet()
        }

        fun writeContextualPermissionDenials(
            accountManager: AccountManager,
            account: Account,
            denials: Set<String>,
        ): Boolean {
            if (!denials.all(CONTEXTUAL_PERMISSION_DENIAL_VALUES::contains)) return false
            val encoded = denials.sorted().joinToString(",").ifEmpty { null }
            return writeVerified(
                accountManager,
                account,
                KEY_CONTEXTUAL_PERMISSION_DENIALS,
                encoded,
            )
        }

        fun limitedIntegrations(accountManager: AccountManager, account: Account) =
            accountManager.getUserData(account, KEY_LIMITED_INTEGRATIONS) == "true"

        /** Per-account experimental Notes opt-in. Absent means off; nothing is auto-created. */
        fun notesEnabled(accountManager: AccountManager, account: Account) =
            accountManager.getUserData(account, KEY_NOTES_ENABLED) == "true"

        internal enum class NotesEditor { NATIVE, WEB, UNKNOWN }

        private val notesProfileName = Regex("webapp-(?:v2-)?[0-9a-f]{32}")

        internal fun decodeNotesEditor(creationId: String, value: String?): NotesEditor = when (value) {
            null, "$creationId:native" -> NotesEditor.NATIVE
            "$creationId:web" -> NotesEditor.WEB
            else -> if (value.startsWith("$creationId:web:") &&
                notesProfileName.matches(value.removePrefix("$creationId:web:")))
                NotesEditor.WEB else NotesEditor.UNKNOWN
        }

        private fun readNotesEditor(manager: AccountManager, account: Account, creationId: String): Result<String?> =
            runCatching {
                fun current() = io.silentsuite.sync.ui.setup.ExactAccountRouting.validate(
                    account, creationId, App.accountType, manager,
                ) != null
                check(current())
                val value = manager.getUserData(account, KEY_NOTES_EDITOR)
                check(current())
                value
            }

        internal fun notesEditor(manager: AccountManager, account: Account, creationId: String): NotesEditor =
            readNotesEditor(manager, account, creationId).fold(
                { decodeNotesEditor(creationId, it) }, { NotesEditor.UNKNOWN },
            )

        internal fun notesOwnsWebProfile(
            manager: AccountManager, account: Account, creationId: String, profile: String,
        ): Boolean = readNotesEditor(manager, account, creationId).getOrNull() == "$creationId:web:$profile"

        internal fun writeNotesEditor(
            manager: AccountManager, account: Account, creationId: String, profile: String, target: NotesEditor,
            enableNative: Boolean = false,
        ): Boolean = synchronized(io.silentsuite.sync.ui.setup.AccountCreationRegistry.ROW_LOCK) {
            val value = when (target) {
                NotesEditor.WEB -> {
                    if (!notesProfileName.matches(profile) || notesEditor(manager, account, creationId) != NotesEditor.NATIVE)
                        return false
                    "$creationId:web:$profile"
                }
                NotesEditor.NATIVE -> {
                    if (!notesOwnsWebProfile(manager, account, creationId, profile)) return false
                    // Choosing the Android editor opts this row into native Notes. The flag cannot
                    // admit writers without the verified owner below.
                    if (enableNative && !notesEnabled(manager, account) &&
                        !writeNotesEnabled(manager, account, true)) return false
                    if (!notesOwnsWebProfile(manager, account, creationId, profile)) return false
                    "$creationId:native"
                }
                NotesEditor.UNKNOWN -> return false
            }
            writeVerified(manager, account, KEY_NOTES_EDITOR, value) &&
                notesEditor(manager, account, creationId) == target
        }

        internal fun releaseDeletedNotesProfile(
            manager: AccountManager, account: Account, creationId: String, profile: String,
        ): Boolean {
            val value = readNotesEditor(manager, account, creationId).getOrElse { return false }
            return when {
                decodeNotesEditor(creationId, value) == NotesEditor.UNKNOWN -> false
                value == "$creationId:web:$profile" ->
                    writeNotesEditor(manager, account, creationId, profile, NotesEditor.NATIVE)
                else -> true
            }
        }

        /** Stores an explicit value both ways; clearing user data with null is not verifiable everywhere. */
        fun writeNotesEnabled(accountManager: AccountManager, account: Account, enabled: Boolean): Boolean =
            writeVerified(accountManager, account, KEY_NOTES_ENABLED, if (enabled) "true" else "false")

        /**
         * The two Notes network settings (design 3.6), kept on the account row like the Notes opt-in, so
         * a same-name account that replaces this one starts from the defaults. Absent or unknown means
         * the default of that setting.
         */
        fun notesNetworkSettings(accountManager: AccountManager, account: Account): NotesNetworkPolicy.Settings =
            NotesNetworkPolicy.Settings.fromStored(accountManager.getUserData(account, KEY_NOTES_AUTOMATIC_NETWORK),
                accountManager.getUserData(account, KEY_NOTES_SYNC_NOW_NETWORK))

        fun writeNotesAutomaticNetwork(accountManager: AccountManager, account: Account, allowed: NotesNetworkPolicy.Allowed): Boolean =
            writeVerified(accountManager, account, KEY_NOTES_AUTOMATIC_NETWORK, allowed.name)

        fun writeNotesSyncNowNetwork(accountManager: AccountManager, account: Account, allowed: NotesNetworkPolicy.Allowed): Boolean =
            writeVerified(accountManager, account, KEY_NOTES_SYNC_NOW_NETWORK, allowed.name)

        /** Experimental home-screen widgets: absent or unreadable consent means off. */
        fun widgetsEnabled(accountManager: AccountManager, account: Account): Boolean = try {
            accountManager.getUserData(account, KEY_WIDGETS_ENABLED) == "true"
        } catch (_: Exception) {
            false
        }

        fun writeWidgetsEnabled(accountManager: AccountManager, account: Account, enabled: Boolean): Boolean =
            writeVerified(accountManager, account, KEY_WIDGETS_ENABLED, if (enabled) "true" else "false")

        /**
         * The collection types the saved account-wide collection-list cursor covers. When the app
         * starts listing a new type, the next refresh must run without the cursor once so older
         * collections of that type are not skipped.
         */
        fun collectionListTypes(accountManager: AccountManager, account: Account): String? =
            accountManager.getUserData(account, KEY_COLLECTION_LIST_TYPES)?.takeIf { it.isNotBlank() }

        fun writeCollectionListTypes(accountManager: AccountManager, account: Account, types: String): Boolean =
            writeVerified(accountManager, account, KEY_COLLECTION_LIST_TYPES, types)
    }
}
