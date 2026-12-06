/*
 * Copyright © 2013 – 2016 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync

import android.accounts.AccountManager
import android.Manifest
import android.annotation.SuppressLint
import android.app.Application
import android.content.*
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.drawable.BitmapDrawable
import android.os.StrictMode
import android.provider.CalendarContract
import android.provider.ContactsContract
import androidx.core.content.ContextCompat
import at.bitfire.ical4android.AndroidCalendar
import at.bitfire.ical4android.CalendarStorageException
import at.bitfire.ical4android.TaskProvider.Companion.TASK_PROVIDERS
import at.bitfire.vcard4android.ContactsStorageException
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.ui.settings.AppPreferences
import io.silentsuite.sync.ui.webapp.WebCalendar
import io.silentsuite.sync.resource.LocalAddressBook
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.utils.HintManager
import io.silentsuite.sync.utils.NotificationUtils
import io.silentsuite.sync.utils.TaskProviderHandling
// TODO(Phase2): Add Sentry crash reporting to replace removed ACRA
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import java.util.*


class App : Application() {
    private val applicationScope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    @SuppressLint("HardwareIds")
    override fun onCreate() {
        super.onCreate()
        StrictMode.enableDefaults()
        initPrefVersion()

        // Below Android 13, background strings read directly from the service context use the device language.
        NotificationUtils.createChannels(ContextCompat.getContextForLanguage(this))

        appName = getString(R.string.app_name)
        accountType = getString(R.string.account_type)
        addressBookAccountType = getString(R.string.account_type_address_book)
        addressBooksAuthority = getString(R.string.address_books_authority)

        // Account-aware logging and all other process consumers share the migrated typed store.
        AppPreferences(this)
        // After the account types are known: the oldest migrations look up accounts.
        runUpgradeMigrations()
        reinitLogger()

        // Raw, synchronous bootstrap makes pre-existing rows safe before login can create one.
        // The process owner records its typed outcome for the blocked-startup report.
        postLoginBootstrapSucceeded = io.silentsuite.sync.ui.setup.PostLoginStartupChecks.runAtLaunch(this)
        WebCalendar.start(this)

        clearLegacyLanguage()
        loadTheme()

        // don't block UI for some background checks
        applicationScope.launch(Dispatchers.IO) {
            // watch installed/removed apps
            val tasksFilter = IntentFilter()
            tasksFilter.addAction(Intent.ACTION_PACKAGE_ADDED)
            tasksFilter.addAction(Intent.ACTION_PACKAGE_FULLY_REMOVED)
            tasksFilter.addDataScheme("package")
            registerReceiver(PackageChangedReceiver(), tasksFilter)

            TASK_PROVIDERS.forEach {
                // check whether a tasks app is currently installed
                TaskProviderHandling.updateTaskSync(this@App, it)
            }
            observeSystemSyncSettings()
        }

        // Removes Notes stores of gone accounts only if clean or covered by a confirmed discard, off the main thread.
        io.silentsuite.sync.ui.NotesStartupSweep.launchIn(applicationScope, this)
    }

    private suspend fun observeSystemSyncSettings() {
        val changes = Channel<Unit>(Channel.CONFLATED)
        val listener = ContentResolver.addStatusChangeListener(
            ContentResolver.SYNC_OBSERVER_TYPE_SETTINGS or ContentResolver.SYNC_OBSERVER_TYPE_ACTIVE or
                ContentResolver.SYNC_OBSERVER_TYPE_PENDING
        ) { changes.trySend(Unit) }
        try {
            changes.trySend(Unit)
            val manager = AccountManager.get(this)
            val policy = SystemSyncPolicy(this)
            while (changes.receiveCatching().isSuccess) {
                manager.getAccountsByType(accountType).forEach { policy.reconcileManaged(it) }
            }
        } finally {
            ContentResolver.removeStatusChangeListener(listener)
        }
    }

    override fun attachBaseContext(base: Context) {
        super.attachBaseContext(base)
        // TODO(Phase2): Initialize Sentry crash reporting here
    }

    private fun loadTheme() {
        androidx.appcompat.app.AppCompatDelegate.setDefaultNightMode(AppPreferences(this).themeMode)
    }

    private fun clearLegacyLanguage() {
        // Older builds stored a separate override. AppCompat owns the current language choice.
        val preferences = AppPreferences(this)
        if (preferences.forcedLanguage != DEFAULT_LANGUAGE)
            preferences.forcedLanguage = DEFAULT_LANGUAGE
    }

    fun reinitLogger() {
        Logger.initialize(this)
    }

    /** Init the preferences version of the app.
     * This is used to initialise the first version if not already set.  */
    private fun initPrefVersion() {
        val prefs = getSharedPreferences("app", Context.MODE_PRIVATE)
        if (prefs.getInt(PREF_VERSION, 0) == 0) {
            prefs.edit().putInt(PREF_VERSION, BuildConfig.VERSION_CODE).apply()
        }
    }

    /**
     * Runs [update] once when the stored app version is older than this build, and then stores this
     * build's version. It runs at every start and after an update, so an upgrade is migrated even when
     * the platform's update broadcast doesn't arrive (Android 8 stopped sending PACKAGE_REPLACED to
     * manifest receivers).
     */
    internal fun runUpgradeMigrations() {
        val prefs = getSharedPreferences("app", Context.MODE_PRIVATE)
        val fromVersion = prefs.getInt(PREF_VERSION, 0)
        if (fromVersion !in 1 until BuildConfig.VERSION_CODE)
            return
        // A migration never stops the app from starting; one that couldn't finish runs again at a later start.
        val complete = try {
            update(fromVersion)
        } catch (e: RuntimeException) {
            Logger.log.warning("Upgrade migration from version $fromVersion failed (${e.javaClass.name}); it runs again at a later start")
            false
        }
        if (complete)
            prefs.edit().putInt(PREF_VERSION, BuildConfig.VERSION_CODE).apply()
        else
            Logger.log.info("Upgrade migration from version $fromVersion isn't complete; it runs again at a later start")
    }

    private fun granted(vararg permissions: String) =
        permissions.all { ContextCompat.checkSelfPermission(this, it) == PackageManager.PERMISSION_GRANTED }

    /**
     * Migrates stored data written by app version [fromVersion]. Returns false when provider work had to
     * wait (the calendar or contacts permission isn't granted), so the stored version isn't advanced.
     */
    private fun update(fromVersion: Int): Boolean {
        Logger.log.info("Updating from version " + fromVersion + " to " + BuildConfig.VERSION_CODE)

        var complete = true
        if (fromVersion < 7) {
            /* Fix all of the etags to be non-null */
            val am = AccountManager.get(this)
            val accounts = am.getAccountsByType(App.accountType)
            val addressBooks = am.getAccountsByType(App.addressBookAccountType)
            val calendarsAllowed = granted(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR)
            val contactsAllowed = granted(Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS)
            if ((accounts.isNotEmpty() && !calendarsAllowed) || (addressBooks.isNotEmpty() && !contactsAllowed))
                complete = false
            for (account in if (calendarsAllowed) accounts else emptyArray()) {
                try {
                    // Generate account settings to make sure account is migrated.
                    AccountSettings(this, account)

                    val calendarProvider = this.contentResolver.acquireContentProviderClient(CalendarContract.CONTENT_URI)
                            ?: continue
                    try {
                        val calendars = AndroidCalendar.find(account, calendarProvider,
                                LocalCalendar.Factory, null, null)
                        for (calendar in calendars) {
                            calendar.fixEtags()
                        }
                    } finally {
                        calendarProvider.release()
                    }
                } catch (e: CalendarStorageException) {
                    e.printStackTrace()
                } catch (e: InvalidAccountException) {
                    e.printStackTrace()
                }

            }

            for (account in if (contactsAllowed) addressBooks else emptyArray()) {
                val contactsProvider = this.contentResolver.acquireContentProviderClient(ContactsContract.Contacts.CONTENT_URI)
                        ?: continue
                try {
                    val addressBook = LocalAddressBook(this, account, contactsProvider)
                    addressBook.fixEtags()
                } catch (e: ContactsStorageException) {
                    e.printStackTrace()
                } finally {
                    contactsProvider.release()
                }

            }
        }

        if (fromVersion < 10) {
            HintManager.setHintSeen(this, "AddAccount", true)
        }
        return complete
    }

    class AppUpdatedReceiver : BroadcastReceiver() {

        @SuppressLint("UnsafeProtectedBroadcastReceiver,MissingPermission")
        override fun onReceive(context: Context, intent: Intent) {
            Logger.log.info("SilentSuite was updated, checking for app version")

            (context.applicationContext as App).runUpgradeMigrations()
        }

    }

    companion object {
        @Volatile var postLoginBootstrapSucceeded: Boolean = false
        /** Opaque, process-memory-only discriminator for authenticator restoration. */
        val processEpoch: String = UUID.randomUUID().toString()
        // Source-compatible legacy key names. AppPreferences is the only runtime owner.
        @Deprecated("Use AppPreferences") const val DISTRUST_SYSTEM_CERTIFICATES = "distrustSystemCerts"
        @Deprecated("Use AppPreferences") const val LOG_TO_EXTERNAL_STORAGE = "logToExternalStorage"
        @Deprecated("Use AppPreferences") const val OVERRIDE_PROXY = "overrideProxy"
        @Deprecated("Use AppPreferences") const val OVERRIDE_PROXY_HOST = "overrideProxyHost"
        @Deprecated("Use AppPreferences") const val OVERRIDE_PROXY_PORT = "overrideProxyPort"
        @Deprecated("Use AppPreferences") const val PREFER_TASKSORG = "preferTasksOrg"
        @Deprecated("Use AppPreferences") const val FORCE_LANGUAGE = "forceLanguage"
        @Deprecated("Use AppPreferences") const val CHANGE_NOTIFICATION = "show_change_notification"
        @Deprecated("Use AppPreferences") const val OVERRIDE_PROXY_HOST_DEFAULT = AppPreferences.DEFAULT_PROXY_HOST
        @Deprecated("Use AppPreferences") const val OVERRIDE_PROXY_PORT_DEFAULT = AppPreferences.DEFAULT_PROXY_PORT
        const val DEFAULT_LANGUAGE = AppPreferences.DEFAULT_LANGUAGE

        var appName: String = "SilentSuite"

        lateinit var accountType: String
            private set
        lateinit var addressBookAccountType: String
            private set
        lateinit var addressBooksAuthority: String
            private set

        fun getLauncherBitmap(context: Context): Bitmap? {
            var bitmapLogo: Bitmap? = null
            val drawableLogo = ContextCompat.getDrawable(context, R.mipmap.ic_launcher)

            if (drawableLogo is BitmapDrawable)
                bitmapLogo = drawableLogo.bitmap
            return bitmapLogo
        }

        // update from previous account settings

        private val PREF_VERSION = "version"
    }
}
