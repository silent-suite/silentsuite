/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.CalendarContract
import android.provider.Settings
import android.os.SystemClock
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatDelegate
import androidx.core.app.ActivityCompat
import androidx.core.app.NotificationManagerCompat
import androidx.lifecycle.lifecycleScope
import at.bitfire.cert4android.CustomCertManager
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.snackbar.Snackbar
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.AccountSettings.Companion.NotesEditor
import io.silentsuite.sync.App
import io.silentsuite.sync.BuildConfig
import io.silentsuite.sync.R
import io.silentsuite.sync.billing.BillingManager
import io.silentsuite.sync.birthdays.BirthdayMaintenance
import io.silentsuite.sync.birthdays.BirthdayReconciler
import io.silentsuite.sync.notes.NativeNotesCustody
import io.silentsuite.sync.notes.NotesNetworkPolicy
import io.silentsuite.sync.notes.NotesSyncCoordinator
import io.silentsuite.sync.notes.NotesSyncPolicy
import io.silentsuite.sync.notes.edit.PendingNotesStore
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.ContactsWrite
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.ContactsWriterBlock
import io.silentsuite.sync.ui.AccountActivity
import io.silentsuite.sync.ui.AppSettingsActivity
import io.silentsuite.sync.ui.DebugInfoActivity
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.report.ReportProblemActivity
import io.silentsuite.sync.ui.settings.AppPreferences
import io.silentsuite.sync.ui.settings.ProxySettingsValidation
import io.silentsuite.sync.ui.settings.SettingsCategory
import io.silentsuite.sync.ui.setup.LoginActivity
import io.silentsuite.sync.utils.HintManager
import io.silentsuite.sync.utils.TaskProviderHandling
import io.silentsuite.sync.widgets.WidgetSettings
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.util.UUID

/** All dispatch, confirmation and writes run on the UI thread, including across WebViews. */
internal class WebSettingsActions(
    private val activity: WebAppActivity,
    private val profile: String,
) {
    private data class WebAttempt(val id: String, val issued: Long, val allowed: () -> Boolean) {
        fun valid() = clock() - issued < 60_000L && allowed()
    }

    private var webAttempt: WebAttempt? = null
    private var switchingToWeb = false

    private fun notesEditor(row: ExactAccountIdentity): String {
        val account = Account(row.name, row.type)
        return when (AccountSettings.notesEditor(manager, account, row.creationId)) {
            NotesEditor.NATIVE -> "native"
            NotesEditor.WEB -> if (AccountSettings.notesOwnsWebProfile(manager, account, row.creationId, profile))
                "web" else "transition"
            NotesEditor.UNKNOWN -> "transition"
        }
    }

    fun invalidateNotesAttempt() {
        webAttempt = null
    }

    private val manager get() = AccountManager.get(activity)
    private var dialog: AlertDialog? = null
    private var openingNativeScreen = false
    private val requestedPermissions = mutableSetOf<String>()

    fun resume() {
        openingNativeScreen = false
    }

    fun dismissConfirmation() {
        dialog?.dismiss()
        dialog = null
    }

    fun run(
        row: ExactAccountIdentity,
        request: WebSettingsProtocol.Request,
        allowed: () -> Boolean,
        complete: (JSONObject?, WebSettingsProtocol.Error?) -> Unit,
    ) {
        fun done(success: Boolean = true) = complete(null, if (success) null else WebSettingsProtocol.Error.FAILED)
        fun unavailable() = complete(null, WebSettingsProtocol.Error.UNAVAILABLE)
        fun confirmAction(title: Int, message: String, positiveLabel: Int, apply: () -> Unit) {
            if (dialog != null) {
                unavailable()
                return
            }
            dialog = MaterialAlertDialogBuilder(activity)
                .setTitle(title)
                .setMessage(message)
                .setPositiveButton(positiveLabel) { _, _ ->
                    if (allowed()) apply()
                }
                .setNegativeButton(android.R.string.cancel) { _, _ -> complete(null, WebSettingsProtocol.Error.CANCELLED) }
                .setOnCancelListener { complete(null, WebSettingsProtocol.Error.CANCELLED) }
                .show().also { shown ->
                    shown.setOnDismissListener { if (dialog === shown) dialog = null }
                }
        }

        fun confirm(title: Int, message: String, apply: () -> Boolean) =
            confirmAction(title, message, android.R.string.ok) { done(runCatching(apply).getOrDefault(false)) }

        if (!allowed()) return
        if (openingNativeScreen) {
            unavailable()
            return
        }
        val account = Account(row.name, row.type)
        fun canSwitchNotes() = allowed() && WebCalendar.get().enabledProfile(row)?.let {
            it.name == profile && it.state == WebCalendarProfileState.ACTIVE
        } == true
        val scope = activity.getString(R.string.web_settings_device_scope)
        fun confirmDevice(title: Int, explanation: String, write: () -> Boolean) =
            confirm(title, "$scope\n\n$explanation", write)

        try {
            val prefs = AppPreferences(activity)
            when (request.operation) {
                WebSettingsProtocol.Operation.readPresentation -> {
                    val types = checkNotNull(SystemSyncPolicy(activity).read(account, row.creationId)).types
                    complete(JSONObject().apply {
                        types.forEach { (type, state) -> put(type.name.lowercase(), state.mode.visible) }
                        put("notesEditor", notesEditor(row))
                    }, null)
                }
                WebSettingsProtocol.Operation.readDeviceSettings -> complete(deviceSnapshot(prefs), null)
                WebSettingsProtocol.Operation.readAccountSettings -> {
                    activity.lifecycleScope.launch {
                        val hasUnsyncedNotes = withContext(Dispatchers.IO) {
                            if (BuildConfig.DEBUG) beforeAccountReadForTesting?.invoke()
                            runCatching {
                                PendingNotesStore.forIdentity(activity, row.type, row.name, row.creationId).unsynced().anything
                            }.getOrDefault(true)
                        }
                        if (allowed()) {
                            val snapshot = runCatching { accountSnapshot(row, account, hasUnsyncedNotes) }.getOrNull()
                            if (snapshot == null) done(false) else complete(snapshot, null)
                        }
                    }
                }
                WebSettingsProtocol.Operation.openSyncOverview ->
                    done(open(AccountActivity.newIntent(activity, account, row.creationId)))
                WebSettingsProtocol.Operation.openAccountPicker -> {
                    val opened = open(AccountActivity.webSettingsIntent(activity, row, AccountActivity.WebSettingsDestination.PICKER))
                    done(opened)
                    if (opened) activity.closeProfile()
                }
                WebSettingsProtocol.Operation.addAccount -> done(open(Intent(activity, LoginActivity::class.java)))
                WebSettingsProtocol.Operation.openSubscription ->
                    confirm(R.string.subscription_manage, activity.getString(R.string.web_settings_open_subscription, row.name)) {
                        open(Intent(Intent.ACTION_VIEW, Uri.parse(BillingManager.BILLING_MANAGE_URL))
                            .addCategory(Intent.CATEGORY_BROWSABLE))
                    }
                WebSettingsProtocol.Operation.setUseWebHome -> {
                    if (WebHome.choice(activity, row) == request.enabled) done()
                    else confirm(R.string.web_home_preference, activity.getString(R.string.web_settings_account_scope, row.name) +
                        "\n\n" + activity.getString(if (request.enabled) R.string.web_home_preference_summary else R.string.web_home_keep_android)) {
                        val saved = WebHome.setChoice(activity, row, request.enabled)
                        if (saved && !request.enabled && allowed()) activity.openNativeDashboard(row, leaveWeb = true)
                        saved
                    }
                }
                WebSettingsProtocol.Operation.beginNotesHandoff -> {
                    val target = request.string("owner")
                    val from = notesEditor(row)
                    if (switchingToWeb || webAttempt?.valid() == true || target == from || from == "transition" ||
                        !activity.hasBundledNotes() || !canSwitchNotes()) {
                        unavailable()
                        return
                    }
                    val message = if (target == "web") R.string.web_notes_confirm_web else R.string.web_notes_confirm_android
                    confirmAction(R.string.web_notes_confirm_title, activity.getString(message), R.string.web_notes_switch_editor) {
                        if (!canSwitchNotes() || notesEditor(row) != from || webAttempt?.valid() == true || switchingToWeb) {
                            unavailable()
                        } else if (target == "native") {
                            val attempt = WebAttempt(UUID.randomUUID().toString(), clock(), ::canSwitchNotes)
                            webAttempt = attempt
                            complete(JSONObject().put("attemptId", attempt.id), null)
                        } else {
                            switchingToWeb = true
                            activity.lifecycleScope.launch {
                                try {
                                    val switched = runInterruptible(Dispatchers.IO) {
                                        NativeNotesCustody.withCleanStore(activity, account, row.creationId) {
                                            runBlocking(Dispatchers.Main.immediate) {
                                                if (canSwitchNotes()) AccountSettings.writeNotesEditor(manager, account,
                                                    row.creationId, profile, NotesEditor.WEB)
                                                Unit
                                            }
                                        }
                                    }
                                    if (allowed()) {
                                        if (switched || notesEditor(row) == "web") done()
                                        else complete(null, if (notesEditor(row) == "native")
                                            WebSettingsProtocol.Error.BLOCKED else WebSettingsProtocol.Error.FAILED)
                                    }
                                } finally {
                                    switchingToWeb = false
                                }
                            }
                        }
                    }
                }
                WebSettingsProtocol.Operation.settleWebNotesHandoff -> {
                    val attempt = webAttempt
                    if (attempt == null || attempt.id != request.string("attemptId")) {
                        complete(null, WebSettingsProtocol.Error.STALE)
                        return
                    }
                    webAttempt = null
                    if (!attempt.valid() || notesEditor(row) != "web") {
                        complete(null, WebSettingsProtocol.Error.STALE)
                    } else if (request.string("result") == "blocked") {
                        complete(null, WebSettingsProtocol.Error.BLOCKED)
                    } else {
                        runCatching {
                            AccountSettings.writeNotesEditor(manager, account, row.creationId, profile,
                                NotesEditor.NATIVE, enableNative = true)
                        }
                        val switched = notesEditor(row) == "native"
                        if (switched) runCatching {
                            NotesSyncCoordinator.request(activity, account, row.creationId, NotesSyncPolicy.Trigger.TOGGLE)
                        }
                        done(switched)
                    }
                }
                WebSettingsProtocol.Operation.syncNativeNotesForHandoff -> {
                    val admission = NativeNotesCustody.acquire(activity, account, row.creationId)
                    if (admission == null) {
                        complete(null, if (notesEditor(row) == "web") WebSettingsProtocol.Error.WEB_NOTES
                            else WebSettingsProtocol.Error.BLOCKED)
                    } else admission.use {
                        val decision = NotesSyncCoordinator.request(activity, account, row.creationId, NotesSyncPolicy.Trigger.MANUAL)
                        done(decision != NotesSyncPolicy.Decision.DROPPED)
                    }
                }
                WebSettingsProtocol.Operation.setSystemSync -> {
                    val type = SystemSyncPolicy.Type.entries.single { it.name.lowercase() == request.string("type") }
                    val mode = SystemSyncPolicy.Mode.entries.single { it.wireName() == request.string("mode") }
                    val service = when (type) {
                        SystemSyncPolicy.Type.CALENDAR -> R.string.settings_caldav
                        SystemSyncPolicy.Type.CONTACTS -> R.string.settings_carddav
                        SystemSyncPolicy.Type.TASKS -> R.string.settings_taskdav
                    }
                    val explanation = when (mode) {
                        SystemSyncPolicy.Mode.BOTH -> R.string.web_settings_sync_both
                        SystemSyncPolicy.Mode.ANDROID_ONLY -> R.string.web_settings_sync_android_only
                        SystemSyncPolicy.Mode.WEB_ONLY -> if (type == SystemSyncPolicy.Type.CALENDAR)
                            R.string.web_settings_sync_calendar_web_only else R.string.web_settings_sync_web_only
                    }
                    confirm(service, activity.getString(R.string.web_settings_account_scope, row.name) +
                        "\n\n" + activity.getString(explanation)) {
                        val policy = SystemSyncPolicy(activity)
                        when (policy.setMode(account, row.creationId, type, mode)) {
                            SystemSyncPolicy.Result.APPLIED -> true
                            SystemSyncPolicy.Result.WAITING -> {
                                // An earlier pause can prevent recording the requested mode.
                                // Reply successfully only if the web readback can show that choice.
                                val stored = policy.read(account, row.creationId)
                                stored != null && stored.readable && stored.types[type]?.mode == mode
                            }
                            SystemSyncPolicy.Result.UNAVAILABLE, SystemSyncPolicy.Result.STALE -> false
                        }
                    }
                }
                WebSettingsProtocol.Operation.reviewWebAppData ->
                    done(open(AppSettingsActivity.newIntent(activity, account, row.creationId, SettingsCategory.EXPERIMENTAL)))
                WebSettingsProtocol.Operation.setNotesEnabled,
                WebSettingsProtocol.Operation.setNotesAutomaticNetwork,
                WebSettingsProtocol.Operation.setNotesSyncNowNetwork -> {
                    val admission = NativeNotesCustody.acquire(activity, account, row.creationId)
                    if (admission == null) {
                        complete(null, if (notesEditor(row) == "web") WebSettingsProtocol.Error.WEB_NOTES
                            else WebSettingsProtocol.Error.UNAVAILABLE)
                    } else admission.use {
                        done(when (request.operation) {
                            WebSettingsProtocol.Operation.setNotesEnabled ->
                                AppSettingsActivity.setNativeNotesEnabled(activity, account, row.creationId, request.enabled)
                            WebSettingsProtocol.Operation.setNotesAutomaticNetwork ->
                                AccountSettings.writeNotesAutomaticNetwork(manager, account, request.notesNetwork())
                            else -> AccountSettings.writeNotesSyncNowNetwork(manager, account, request.notesNetwork())
                        })
                    }
                }
                WebSettingsProtocol.Operation.readBirthdaysState -> {
                    activity.lifecycleScope.launch {
                        if (!allowed()) return@launch
                        val (state, block) = runInterruptible(Dispatchers.IO) {
                            val state = AppSettingsActivity.readNativeBirthdays(activity, account, row.creationId) {
                                runBlocking(Dispatchers.Main.immediate) { allowed() }
                            }
                            state to SystemSyncPolicy(activity).contactsWriterBlock(account, row.creationId)
                        }
                        if (!allowed()) return@launch
                        if (block == ContactsWriterBlock.STALE) {
                            complete(null, WebSettingsProtocol.Error.STALE)
                            return@launch
                        }
                        complete(JSONObject().put("enabled", when (state) {
                            BirthdayMaintenance.State.ON -> true
                            BirthdayMaintenance.State.OFF -> false
                            BirthdayMaintenance.State.UNKNOWN -> JSONObject.NULL
                        }).put("blockedBy", block?.birthdaysError()?.wire ?: JSONObject.NULL), null)
                    }
                }
                WebSettingsProtocol.Operation.setBirthdaysEnabled -> {
                    activity.lifecycleScope.launch {
                        if (!allowed()) return@launch
                        val error = runInterruptible(Dispatchers.IO) {
                            val stillWanted = { runBlocking(Dispatchers.Main.immediate) { allowed() } }
                            val outcome = AppSettingsActivity.setNativeBirthdaysEnabled(
                                activity, account, row.creationId, request.enabled, stillWanted)
                            if (outcome is ContactsWrite.Refused && outcome.block != ContactsWriterBlock.STALE)
                                return@runInterruptible outcome.block.birthdaysError()
                            val state = AppSettingsActivity.readNativeBirthdays(activity, account, row.creationId, stillWanted)
                            val confirmed = (outcome as? ContactsWrite.Admitted)?.result?.status == BirthdayReconciler.RunStatus.DONE ||
                                state == if (request.enabled) BirthdayMaintenance.State.ON else BirthdayMaintenance.State.OFF
                            if (confirmed) null else WebSettingsProtocol.Error.FAILED
                        }
                        if (allowed()) complete(null, error)
                    }
                }
                WebSettingsProtocol.Operation.setWidgetsEnabled -> {
                    confirm(R.string.settings_widgets_enabled,
                        activity.getString(R.string.web_settings_account_scope, row.name) + "\n\n" +
                            activity.getString(if (request.enabled) R.string.settings_widgets_enabled_summary
                                else R.string.web_settings_disable_widgets)) {
                        val saved = AccountSettings.writeWidgetsEnabled(manager, account, request.enabled)
                        if (saved && allowed()) WidgetSettings.applyComponentState(activity.applicationContext)
                        saved
                    }
                }
                WebSettingsProtocol.Operation.openIntegrationPermissions -> {
                    val type = request.string("type")
                    val target = integration(type)
                    if (target == null) unavailable()
                    else confirm(target.title, activity.getString(R.string.web_settings_integration_permissions, row.name)) {
                        target == integration(type) && openPermissions(target)
                    }
                }
                WebSettingsProtocol.Operation.setSyncInterval -> {
                    val seconds = request.integer("seconds")
                    val policy = SystemSyncPolicy(activity)
                    if (policy.hasManagedModes(account)) {
                        activity.lifecycleScope.launch {
                            if (!allowed()) return@launch
                            val confirmed = withContext(Dispatchers.IO) {
                                when (policy.setInterval(account, row.creationId, seconds)) {
                                    SystemSyncPolicy.Result.APPLIED -> true
                                    SystemSyncPolicy.Result.WAITING -> {
                                        val stored = policy.read(account, row.creationId)
                                        stored != null && stored.readable && stored.interval == seconds
                                    }
                                    SystemSyncPolicy.Result.UNAVAILABLE, SystemSyncPolicy.Result.STALE -> false
                                }
                            }
                            if (allowed()) done(confirmed)
                        }
                        return
                    }
                    val settings = AccountSettings(activity, account)
                    val authorities = integrations().values.filterNotNull().map { it.authority }
                        .filter { settings.getSyncInterval(it) != null }
                    if (authorities.isEmpty()) unavailable()
                    else {
                        done(authorities.all { authority ->
                            if (!allowed()) false
                            else {
                                if (settings.getSyncInterval(authority) != seconds)
                                    settings.setSyncInterval(authority, seconds)
                                settings.getSyncInterval(authority) == seconds
                            }
                        })
                    }
                }
                WebSettingsProtocol.Operation.setSyncWifiOnly -> {
                    val settings = AccountSettings(activity, account)
                    settings.setSyncWiFiOnly(request.enabled)
                    done(settings.syncWifiOnly == request.enabled)
                }
                WebSettingsProtocol.Operation.clearLegacyWifiNetwork -> {
                    val settings = AccountSettings(activity, account)
                    val before = settings.syncWifiOnlySSID
                    if (before == null) done()
                    else confirm(R.string.settings_sync_wifi_only_ssid_remove_title,
                        activity.getString(R.string.web_settings_account_scope, row.name) + "\n\n" +
                            activity.getString(R.string.settings_sync_wifi_only_ssid_blocked, before)) {
                        if (settings.syncWifiOnlySSID != before) false
                        else {
                            settings.syncWifiOnlySSID = null
                            settings.syncWifiOnlySSID == null
                        }
                    }
                }
                WebSettingsProtocol.Operation.setPreferTasksOrg -> {
                    val saved = storeBoolean(prefs, AppPreferences.KEY_PREFER_TASKSORG, request.enabled)
                    if (saved) feedback(R.string.app_settings_prefer_tasksorg_snack)
                    done(saved)
                }
                WebSettingsProtocol.Operation.openNotificationSettings -> done(
                    open(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, activity.packageName)) ||
                        open(appDetails())
                )
                WebSettingsProtocol.Operation.setChangeNotifications ->
                    done(storeBoolean(prefs, AppPreferences.KEY_CHANGE_NOTIFICATION, request.enabled))
                WebSettingsProtocol.Operation.setTheme -> {
                    val mode = when (request.string("mode")) {
                        "light" -> AppCompatDelegate.MODE_NIGHT_NO
                        "dark" -> AppCompatDelegate.MODE_NIGHT_YES
                        else -> AppCompatDelegate.MODE_NIGHT_FOLLOW_SYSTEM
                    }
                    val saved = prefs.sharedPreferences.edit().putInt(AppPreferences.KEY_THEME_MODE, mode).commit() &&
                        prefs.themeMode == mode
                    if (saved && allowed()) AppCompatDelegate.setDefaultNightMode(mode)
                    done(saved)
                }
                WebSettingsProtocol.Operation.resetHints -> { HintManager.resetHints(activity); done() }
                WebSettingsProtocol.Operation.recoverDeletedContacts ->
                    done(open(AppSettingsActivity.newRecoverContactsIntent(activity, account, row.creationId)))
                WebSettingsProtocol.Operation.openUnsyncedNotes -> done(open(AppSettingsActivity.newUnsyncedNotesIntent(activity)))
                WebSettingsProtocol.Operation.reportProblem -> done(open(ReportProblemActivity.newIntent(activity)))
                WebSettingsProtocol.Operation.setNativeProxy -> {
                    val previous = WebSettingsProtocol.Endpoint(prefs.proxyHost, prefs.proxyPort)
                    val endpoint = request.proxyEndpoint ?: previous
                    if ((request.enabled || request.proxyEndpoint != null) && !validEndpoint(endpoint)) {
                        complete(null, WebSettingsProtocol.Error.INVALID)
                        return
                    }
                    val message = if (request.enabled || request.proxyEndpoint != null)
                        activity.getString(if (request.enabled) R.string.web_settings_proxy_endpoint
                            else R.string.web_settings_proxy_endpoint_disabled, endpoint.host, endpoint.port)
                    else activity.getString(R.string.app_settings_override_proxy_off)
                    confirmDevice(R.string.app_settings_override_proxy, message) {
                        if (request.proxyEndpoint == null &&
                            (prefs.proxyHost != previous.host || prefs.proxyPort != previous.port)) false
                        else prefs.sharedPreferences.edit()
                            .putBoolean(AppPreferences.KEY_OVERRIDE_PROXY, request.enabled)
                            .putString(AppPreferences.KEY_PROXY_HOST, endpoint.host)
                            .putInt(AppPreferences.KEY_PROXY_PORT, endpoint.port).commit() &&
                            prefs.overrideProxy == request.enabled && prefs.proxyHost == endpoint.host && prefs.proxyPort == endpoint.port
                    }
                }
                WebSettingsProtocol.Operation.setDistrustSystemCertificates ->
                    confirmDevice(R.string.app_settings_distrust_system_certs, activity.getString(
                        if (request.enabled) R.string.app_settings_distrust_system_certs_on
                        else R.string.app_settings_distrust_system_certs_off)) {
                        storeBoolean(prefs, AppPreferences.KEY_DISTRUST_SYSTEM_CERTS, request.enabled)
                    }
                WebSettingsProtocol.Operation.resetCertificates -> {
                    if (!BuildConfig.customCerts) unavailable()
                    else confirmDevice(R.string.app_settings_reset_certificates,
                        activity.getString(R.string.app_settings_reset_certificates_summary)) {
                        CustomCertManager.resetCertificates(activity)
                    }
                }
                WebSettingsProtocol.Operation.setLogToFile ->
                    confirmDevice(R.string.app_settings_log_to_external_storage, activity.getString(
                        if (request.enabled) R.string.app_settings_log_to_external_storage_off
                        else R.string.app_settings_log_to_external_storage_on)) {
                        storeBoolean(prefs, AppPreferences.KEY_LOG_TO_FILE, request.enabled)
                    }
                WebSettingsProtocol.Operation.setVerboseLogging ->
                    confirmDevice(R.string.app_settings_log_verbose, activity.getString(
                        if (request.enabled) R.string.app_settings_log_verbose_summary
                        else R.string.web_settings_disable_verbose_logging)) {
                        storeBoolean(prefs, AppPreferences.KEY_LOG_VERBOSE, request.enabled)
                    }
                WebSettingsProtocol.Operation.openSchedulingDiagnostics -> done(open(DebugInfoActivity.newSchedulingIntent(activity)))
                WebSettingsProtocol.Operation.openDebugInfo -> done(open(DebugInfoActivity.newIntent(activity)))
                WebSettingsProtocol.Operation.reviewRemoveAccount ->
                    done(open(AccountActivity.webSettingsIntent(activity, row, AccountActivity.WebSettingsDestination.REMOVAL)))
            }
        } catch (_: Exception) {
            done(false)
        }
    }

    private fun storeBoolean(prefs: AppPreferences, key: String, value: Boolean): Boolean =
        prefs.sharedPreferences.edit().putBoolean(key, value).commit() &&
            prefs.sharedPreferences.getBoolean(key, !value) == value

    private fun validEndpoint(endpoint: WebSettingsProtocol.Endpoint) =
        endpoint.host.length <= 253 && ProxySettingsValidation.isValidHost(endpoint.host) && endpoint.port in 1..65535

    private fun open(intent: Intent): Boolean = try {
        activity.startActivity(intent)
        openingNativeScreen = true
        true
    } catch (_: ActivityNotFoundException) {
        false
    }

    private fun appDetails() =
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", activity.packageName, null))

    private fun openPermissions(integration: Integration): Boolean {
        val missing = integration.permissions.filter { activity.checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        val needsSettings = missing.any {
            it in requestedPermissions && !ActivityCompat.shouldShowRequestPermissionRationale(activity, it)
        }
        if (missing.isEmpty() || needsSettings) return open(appDetails())
        requestedPermissions.addAll(missing)
        ActivityCompat.requestPermissions(activity, missing.toTypedArray(), PERMISSIONS_REQUEST)
        return true
    }

    private fun feedback(message: Int) {
        Snackbar.make(activity.findViewById(android.R.id.content), message, Snackbar.LENGTH_LONG).show()
    }

    private fun WebSettingsProtocol.Request.notesNetwork() =
        if (string("policy") == "wifiOnly") NotesNetworkPolicy.Allowed.WIFI_ONLY else NotesNetworkPolicy.Allowed.ANY_NETWORK

    private fun SystemSyncPolicy.Mode.wireName() = when (this) {
        SystemSyncPolicy.Mode.BOTH -> "both"
        SystemSyncPolicy.Mode.ANDROID_ONLY -> "androidOnly"
        SystemSyncPolicy.Mode.WEB_ONLY -> "webOnly"
    }

    private fun deviceSnapshot(prefs: AppPreferences) = JSONObject()
        .put("preferTasksOrg", prefs.preferTasksOrg)
        .put("notificationsAllowed", NotificationManagerCompat.from(activity).areNotificationsEnabled())
        .put("showChangeNotification", prefs.showChangeNotification)
        .put("theme", when (prefs.themeMode) {
            AppCompatDelegate.MODE_NIGHT_NO -> "light"
            AppCompatDelegate.MODE_NIGHT_YES -> "dark"
            else -> "system"
        })
        .put("proxyEnabled", prefs.overrideProxy)
        .put("proxyConfigured", validEndpoint(WebSettingsProtocol.Endpoint(prefs.proxyHost, prefs.proxyPort)))
        .put("distrustSystemCertificates", prefs.distrustSystemCertificates)
        .put("canResetCertificates", BuildConfig.customCerts)
        .put("logToFile", prefs.logToFile)
        .put("verboseLogging", prefs.verboseLogging)

    private fun accountSnapshot(row: ExactAccountIdentity, account: Account, hasUnsyncedNotes: Boolean): JSONObject {
        val records = checkNotNull(WebCalendar.get().records())
        val settings = AccountSettings(activity, account)
        val integrations = integrations()
        val policy = SystemSyncPolicy(activity)
        val sync = checkNotNull(policy.read(account, row.creationId))
        val notes = AccountSettings.notesNetworkSettings(manager, account)
        // This is the native row/profile match. The web session checks its own authenticated identity.
        val bound = activity.matchesBoundRow(row)
        val active = bound && WebCalendar.get().enabledProfile(row) != null
        fun NotesNetworkPolicy.Allowed.wire() = if (this == NotesNetworkPolicy.Allowed.WIFI_ONLY) "wifiOnly" else "any"
        val states = JSONObject()
        sync.types.forEach { (type, state) ->
            states.put(type.name.lowercase(), JSONObject().put("mode", state.mode.wireName())
                .put("availability", when {
                    !sync.readable -> "unavailable"
                    state.waiting -> "waiting"
                    !state.mode.allowsAndroid || !state.providerAvailable -> "unavailable"
                    !state.permissionGranted -> "permissionRequired"
                    !state.manual -> "waiting"
                    else -> "ready"
                })
                .put("automatic", state.automatic))
        }
        val interval = if (policy.hasManagedModes(account)) sync.interval else integrations.values.filterNotNull()
            .firstNotNullOfOrNull { settings.getSyncInterval(it.authority) }
        return JSONObject()
            .put("matchesBoundAccount", bound)
            .put("useWebHome", WebHome.choice(activity, row) == true)
            .put("activeConsent", active)
            .put("hasEarlierWebData", records.any { it.state == WebCalendarProfileState.KEPT && it.sameAccount(row) })
            .put("notesEditor", notesEditor(row))
            .put("notesEnabled", AccountSettings.notesEnabled(manager, account))
            .put("notesAutomaticNetwork", notes.automatic.wire())
            .put("notesSyncNowNetwork", notes.syncNow.wire())
            .put("widgetsEnabled", AccountSettings.widgetsEnabled(manager, account))
            .put("calendarWidgetsAvailable", states.getJSONObject("calendar").getString("availability") == "ready")
            .put("integrations", states)
            .put("syncInterval", interval?.takeIf { it in WebSettingsProtocol.intervals } ?: AccountSettings.SYNC_INTERVAL_MANUALLY)
            .put("syncWifiOnly", settings.syncWifiOnly)
            .put("hasLegacyWifiNetwork", settings.syncWifiOnlySSID != null)
            .put("canRecoverDeletedContacts", bound && !settings.etebaseSession.isNullOrBlank())
            .put("hasUnsyncedNotes", hasUnsyncedNotes)
            .put("canRemoveAccount", active && records.any { it.owner == row && it.live })
    }

    private fun ContactsWriterBlock.birthdaysError(): WebSettingsProtocol.Error = when (this) {
        ContactsWriterBlock.PAUSED -> WebSettingsProtocol.Error.CONTACTS_SYNC_PAUSED
        ContactsWriterBlock.ENABLING -> WebSettingsProtocol.Error.CONTACTS_SYNC_ENABLING
        ContactsWriterBlock.STALE -> WebSettingsProtocol.Error.STALE
    }

    private data class Integration(val authority: String, val permissions: List<String>, val title: Int)

    private fun integration(type: String): Integration? = when (type) {
        "calendar" -> Integration(CalendarContract.AUTHORITY,
            listOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR), R.string.settings_caldav)
        "contacts" -> Integration(App.addressBooksAuthority,
            listOf(Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS), R.string.settings_carddav)
        "tasks" -> TaskProviderHandling.getWantedTaskSyncProvider(activity)?.let {
            Integration(it.authority, it.permissions.toList(), R.string.web_settings_tasks_permissions)
        }
        else -> null
    }

    private fun integrations() = listOf("calendar", "contacts", "tasks").associateWith(::integration)

    companion object {
        internal var notesClockForTesting: (() -> Long)? = null
            set(value) {
                check(BuildConfig.DEBUG)
                field = value
            }

        private fun clock() = notesClockForTesting?.invoke() ?: SystemClock.elapsedRealtime()

        private const val PERMISSIONS_REQUEST = 4740

        @Volatile
        internal var beforeAccountReadForTesting: (() -> Unit)? = null
            set(value) {
                check(BuildConfig.DEBUG)
                field = value
            }
    }
}
