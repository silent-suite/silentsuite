/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.syncadapter

import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentResolver
import android.content.Context
import android.content.SyncRequest
import android.content.pm.PackageManager
import android.os.Bundle
import android.provider.CalendarContract
import android.provider.ContactsContract
import at.bitfire.ical4android.TaskProvider
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.BuildConfig
import io.silentsuite.sync.Constants
import io.silentsuite.sync.resource.LocalAddressBook
import io.silentsuite.sync.ui.setup.AccountCreationRegistry
import io.silentsuite.sync.ui.setup.ContextualPermissionPlan
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import io.silentsuite.sync.utils.TaskProviderHandling
import io.silentsuite.sync.widgets.AgendaWidgetProvider
import io.silentsuite.sync.widget.month.MonthWidgetProvider
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONObject

/** Device-local intent. The current Android settings remain authoritative for automatic sync. */
internal class SystemSyncPolicy(
    context: Context,
    private val isSyncPending: (Account, String) -> Boolean = ContentResolver::isSyncPending,
    private val cancelCalendarSchedule: (SyncRequest) -> Unit = ContentResolver::cancelSync,
) {
    private val app = context.applicationContext
    private val manager = AccountManager.get(app)

    enum class Type { CALENDAR, CONTACTS, TASKS }
    enum class Mode(val allowsAndroid: Boolean, val visible: Boolean) {
        BOTH(true, true), ANDROID_ONLY(true, false), WEB_ONLY(false, true),
    }

    enum class Result { APPLIED, WAITING, UNAVAILABLE, STALE }
    enum class ContactsWriterBlock { PAUSED, ENABLING, STALE }
    sealed interface ContactsWrite<out T> {
        data class Admitted<T>(val result: T) : ContactsWrite<T>
        data class Refused(val block: ContactsWriterBlock) : ContactsWrite<Nothing>
    }
    data class Effective(
        val mode: Mode,
        val providerAvailable: Boolean,
        val permissionGranted: Boolean,
        val manual: Boolean,
        val automatic: Boolean,
        val waiting: Boolean,
    )
    data class Snapshot(val types: Map<Type, Effective>, val interval: Long, val readable: Boolean)

    private enum class Change { PAUSE, ENABLE, SCHEDULE }
    private data class Setting(
        val mode: Mode = Mode.BOTH,
        val change: Change? = null,
        val revision: Long = 0,
    )
    private data class Record(
        val interval: Long,
        val settings: Map<Type, Setting>,
        val taskAuthority: String? = null,
    )
    private data class Row(val account: Account, val generation: String?)
    private data class RunKey(val row: Row, val type: Type)
    private data class Target(val account: Account, val authority: String) {
        fun syncableValue() = ContentResolver.getIsSyncable(account, authority)
        fun syncable() = syncableValue() > 0
        fun automatic() = ContentResolver.getSyncAutomatically(account, authority)
    }

    private fun Target.busy() = ContentResolver.isSyncActive(account, authority) ||
        isSyncPending(account, authority)

    private fun row(account: Account): Row? {
        if (account.type != App.accountType || account !in manager.getAccountsByType(account.type)) return null
        return Row(account, manager.getUserData(account, AccountSettings.KEY_CREATION_ID)?.takeIf(String::isNotBlank))
    }

    private fun current(account: Account, creationId: String): Row? =
        row(account)?.takeIf { creationId.isNotBlank() && it.generation == creationId }

    private fun load(row: Row): Record? {
        val raw = manager.getUserData(row.account, KEY) ?: return null
        return decode(row, raw)
    }

    private fun decode(row: Row, value: String): Record {
        val json = JSONObject(value)
        check(row.generation != null && json.getString("generation") == row.generation)
        val interval = json.getLong("interval")
        check(interval == AccountSettings.SYNC_INTERVAL_MANUALLY || interval > 0)
        val settings = Type.entries.associateWith { type ->
            val item = json.getJSONObject(type.name)
            check(item.has("change"))
            val mode = Mode.valueOf(item.getString("mode"))
            val change = if (item.isNull("change")) null else Change.valueOf(item.getString("change"))
            val revision = item.getLong("revision")
            check(revision >= 0)
            check(change == null || (change == Change.PAUSE) == !mode.allowsAndroid)
            Setting(mode, change, revision)
        }
        check(json.has("taskAuthority"))
        val taskAuthority = if (json.isNull("taskAuthority")) null else json.getString("taskAuthority")
        check(taskAuthority == null || TaskProvider.TASK_PROVIDERS.any { it.authority == taskAuthority })
        return Record(interval, settings, taskAuthority)
    }

    private fun persist(row: Row, record: Record): Boolean {
        if (row(row.account) != row || row.generation == null) return false
        val json = JSONObject().put("generation", row.generation).put("interval", record.interval)
            .put("taskAuthority", record.taskAuthority ?: JSONObject.NULL)
        for ((type, setting) in record.settings) {
            json.put(type.name, JSONObject()
                .put("mode", setting.mode.name)
                .put("change", setting.change?.name ?: JSONObject.NULL)
                .put("revision", setting.revision))
        }
        val eligibilityChanged = contactsWriterBlock(row) != contactsWriterBlock(record.settings.getValue(Type.CONTACTS))
        val saved = AccountSettings.writeVerified(manager, row.account, KEY, json.toString()) &&
            row(row.account) == row
        if (saved && eligibilityChanged) writerChanges.value++
        return saved
    }

    private fun initial(row: Row): Record {
        val targets = Type.entries.mapNotNull { primary(row, it) }.filter { it.syncable() }
        val period = targets.firstNotNullOfOrNull { target ->
            ContentResolver.getPeriodicSyncs(target.account, target.authority).firstOrNull()?.period
        }
        val interval = period ?: if (targets.isNotEmpty() && targets.none { it.automatic() })
            AccountSettings.SYNC_INTERVAL_MANUALLY else Constants.DEFAULT_SYNC_INTERVAL.toLong()
        val taskAuthority = primary(row, Type.TASKS)?.takeIf(Target::syncable)?.authority
            ?: targets(row, Type.TASKS).firstOrNull(Target::syncable)?.authority
        return Record(interval, Type.entries.associateWith { Setting() }, taskAuthority)
    }

    fun read(account: Account, creationId: String): Snapshot? = synchronized(lock) {
        runCatching {
            val row = current(account, creationId) ?: return@synchronized null
            val persisted = runCatching { load(row) }
            val record = persisted.getOrNull() ?: initial(row)
            val types = record.settings.mapValues { (type, setting) ->
                val available = providerAvailable(type)
                val permitted = available && hasPermissions(type)
                val target = primary(row, type)
                val manual = setting.mode.allowsAndroid && setting.change == null &&
                    permitted && target?.syncable() == true
                val waiting = setting.change != null || (!setting.mode.allowsAndroid &&
                    targets(row, type).any { it.syncableValue() != 0 || it.automatic() || it.busy() })
                Effective(setting.mode, available, permitted, manual,
                    manual && ContentResolver.getMasterSyncAutomatically() && target?.automatic() == true, waiting)
            }
            Snapshot(types, record.interval, persisted.isSuccess).takeIf { current(account, creationId) == row }
        }.getOrNull()
    }

    fun setMode(account: Account, creationId: String, type: Type, mode: Mode): Result =
        mutate(account, creationId) { row ->
            var record = load(row) ?: initial(row)
            if (record.settings.getValue(type).change == Change.PAUSE && mode.allowsAndroid) {
                val settled = apply(row, record, setOf(type))
                if (settled != Result.APPLIED) return@mutate settled
                record = load(row) ?: return@mutate Result.UNAVAILABLE
            }
            val previous = record.settings.getValue(type)
            val change = when {
                mode.allowsAndroid == previous.mode.allowsAndroid -> previous.change
                mode.allowsAndroid -> Change.ENABLE
                else -> Change.PAUSE
            }
            val setting = Setting(mode, change,
                if (mode.allowsAndroid == previous.mode.allowsAndroid) previous.revision
                else Math.incrementExact(previous.revision))
            val next = record.copy(settings = record.settings + (type to setting))
            if (!persist(row, next)) return@mutate Result.UNAVAILABLE
            if (!mode.allowsAndroid) cancelRuns(row, type)
            if (type == Type.CALENDAR && mode.allowsAndroid != previous.mode.allowsAndroid) {
                AgendaWidgetProvider.updateAll(app)
                MonthWidgetProvider.requestUpdate(app)
            }
            apply(row, next, setOf(type))
        }

    fun setInterval(account: Account, creationId: String, seconds: Long): Result =
        mutate(account, creationId) { row ->
            if (seconds !in INTERVALS) return@mutate Result.UNAVAILABLE
            val record = load(row) ?: initial(row)
            val next = record.copy(interval = seconds, settings = record.settings.mapValues { (type, setting) ->
                if (setting.mode.allowsAndroid && setting.change == null && primary(row, type)?.syncable() == true)
                    setting.copy(change = Change.SCHEDULE)
                else setting
            })
            if (!persist(row, next)) return@mutate Result.UNAVAILABLE
            apply(row, next, Type.entries.toSet())
        }

    /** Restore legacy behavior for corrupt metadata without changing any provider settings or copies. */
    fun resetUnreadable(account: Account, creationId: String): Result = mutate(account, creationId) { row ->
        val raw = manager.getUserData(account, KEY) ?: return@mutate Result.APPLIED
        if (runCatching { decode(row, raw) }.isSuccess) return@mutate Result.UNAVAILABLE
        if (AccountSettings.writeVerified(manager, account, KEY, null)) Result.APPLIED else Result.UNAVAILABLE
    }

    /** The setup decision is durable before the existing configurator can touch any authority. */
    fun saveSetupModes(account: Account, creationId: String, modes: Map<Type, Mode>): Result =
        mutate(account, creationId) { row ->
            if (modes.keys != Type.entries.toSet() ||
                AccountSettings.setupState(manager, account, true) != PostLoginSetupState.ACCOUNT_CREATED)
                return@mutate Result.UNAVAILABLE
            load(row)?.let { existing ->
                return@mutate if (existing.settings.mapValues { it.value.mode } == modes)
                    Result.APPLIED else Result.UNAVAILABLE
            }
            val record = Record(Constants.DEFAULT_SYNC_INTERVAL.toLong(), modes.mapValues { (_, mode) ->
                Setting(mode, if (mode.allowsAndroid) Change.ENABLE else Change.PAUSE, 1)
            })
            if (persist(row, record)) Result.APPLIED else Result.UNAVAILABLE
        }

    /** null leaves the legacy setup path in charge. A missing permission can be completed later. */
    fun configureSetup(account: Account): Boolean? = synchronized(lock) {
        val row = row(account) ?: return@synchronized null
        val record = runCatching { load(row) }.getOrElse { return@synchronized false }
            ?: return@synchronized null
        val applicable = record.settings.keys.filterTo(mutableSetOf()) { type ->
            !record.settings.getValue(type).mode.allowsAndroid ||
                (providerAvailable(type) && hasPermissions(type))
        }
        mutate(account, row.generation ?: return@synchronized false) {
            apply(it, load(it) ?: return@mutate Result.UNAVAILABLE, applicable)
        } == Result.APPLIED
    }

    /** Reconcile one integration when requested. An account-wide result waits for every type. */
    fun reconcile(account: Account, creationId: String, type: Type? = null): Result = mutate(account, creationId) { row ->
        val record = load(row) ?: return@mutate Result.APPLIED
        apply(row, record, if (type == null) Type.entries.toSet() else setOf(type))
    }

    /** Invoked by task-provider package and preference changes, including at process startup. */
    internal fun reconcileManaged(account: Account): Boolean = synchronized(lock) {
        val row = runCatching { row(account) }.getOrNull() ?: return@synchronized false
        if (runCatching { load(row) }.getOrNull() == null) return@synchronized false
        row.generation?.let { reconcile(account, it) }
        true
    }

    private fun mutate(account: Account, creationId: String, action: (Row) -> Result): Result =
        synchronized(lock) {
            // Account creation takes this lock. Android may remove a row during a call, but the
            // app cannot re-add a same-name replacement until these platform writes are finished.
            synchronized(AccountCreationRegistry.ROW_LOCK) {
                runCatching {
                    val row = current(account, creationId) ?: return@runCatching Result.STALE
                    val result = action(row)
                    if (current(account, creationId) == row) result else Result.STALE
                }.getOrDefault(Result.UNAVAILABLE)
            }
        }

    private fun cancelRuns(row: Row, type: Type) {
        active[RunKey(row, type)]?.forEach { it.cancelled = true }
    }

    private fun apply(row: Row, original: Record, types: Set<Type>): Result {
        var record = original
        var waiting = false
        for (type in types) {
            if (row(row.account) != row) return Result.STALE
            val setting = record.settings.getValue(type)
            val previousTaskAuthority = record.taskAuthority
            val taskAuthority = if (type == Type.TASKS && setting.mode.allowsAndroid &&
                providerAvailable(type) && hasPermissions(type)) primary(row, type)?.authority else previousTaskAuthority
            val applied = if (!setting.mode.allowsAndroid) pause(row, type)
                else enable(row, type, record.interval, setting.change, previousTaskAuthority)
            if (!applied) {
                waiting = true
                continue
            }
            if (setting.change != null || taskAuthority != previousTaskAuthority) {
                record = record.copy(settings = record.settings + (type to setting.copy(change = null)),
                    taskAuthority = taskAuthority)
                if (!persist(row, record)) return Result.UNAVAILABLE
            }
        }
        return if (waiting) Result.WAITING else Result.APPLIED
    }

    private fun pause(row: Row, type: Type): Boolean {
        val targets = targets(row, type)
        cancelRuns(row, type)
        targets.forEach { disable(it, calendarPause = type == Type.CALENDAR) }
        if (active[RunKey(row, type)]?.isNotEmpty() == true || targets.any { it.busy() } ||
            targets.any { it.syncableValue() != 0 || it.automatic() || periodic(it).isNotEmpty() })
            return false
        val status = SyncStatusStore(app)
        val generation = row.generation ?: return false
        return status.cancelSystemIntegration(status.identity(row.account, generation), type.service())
    }

    private fun disable(target: Target, keepAutomatic: Boolean = false, calendarPause: Boolean = false) {
        val (account, authority) = target
        if (!keepAutomatic && target.automatic()) ContentResolver.setSyncAutomatically(account, authority, false)
        if (target.syncableValue() != 0)
            ContentResolver.setIsSyncable(account, authority, 0)
        // Android can remove a periodic job's pending one-offs without clearing its pending flag.
        // Cancel pending and active work before enqueueing periodic removal.
        if (target.busy()) {
            ContentResolver.cancelSync(account, authority)
            // Android can also leave the flag set with no job left: after a job it drops at start,
            // on every version, and after a one-off job that ran, on Android 14 and later. The
            // cancel above clears it only for a job it finds. Cancelling a one-off request
            // recomputes it from the jobs left. Every recompute notifies sync observers, this
            // app's too, so only while it is set.
            if (isSyncPending(account, authority)) ContentResolver.cancelSync(SyncRequest.Builder()
                .setSyncAdapter(account, authority)
                .setExtras(Bundle())
                .syncOnce()
                .build())
        }
        for (schedule in periodic(target)) {
            if (calendarPause) {
                // Android's request cancellation also refreshes pending state. There is no
                // schedule to cancel once the inventory is empty, and pause still checks pending.
                cancelCalendarSchedule(SyncRequest.Builder()
                    .setSyncAdapter(account, authority)
                    .setExtras(schedule.extras)
                    // Flex is not exposed by getPeriodicSyncs and does not identify a cancellation.
                    .syncPeriodic(schedule.period, schedule.period / 2)
                    .build())
            } else {
                ContentResolver.removePeriodicSync(account, authority, schedule.extras)
            }
        }
    }

    private fun enable(row: Row, type: Type, seconds: Long, change: Change?, previousTaskAuthority: String?): Boolean {
        val target = primary(row, type)
        val taskSiblings = if (type == Type.TASKS) targets(row, type).filter { it != target } else emptyList()
        val previousTask = taskSiblings.firstOrNull { it.authority == previousTaskAuthority }
        val previousAutomatic = previousTask?.automatic()
        if (type == Type.TASKS) active[RunKey(row, type)]?.filter { it.authority != target?.authority }
            ?.forEach { it.cancelled = true }
        taskSiblings.forEach { disable(it, keepAutomatic = true) }
        if (type == Type.TASKS && (active[RunKey(row, type)]?.any { it.authority != target?.authority } == true ||
                taskSiblings.any { it.syncableValue() != 0 || it.busy() })) return false
        if (target == null || !providerAvailable(type) || !hasPermissions(type)) return change == null
        // A schedule change must never enable a provider whose integration is not configured.
        if (change == Change.SCHEDULE && !target.syncable()) return false
        if (change == null && (type != Type.TASKS || (target.syncable() && previousTask == null))) {
            // Android drops new periodic jobs while either automatic switch is off.
            // Reconcile the retained interval when both switches allow scheduling again.
            if (seconds > 0 && target.syncable() && target.automatic() &&
                ContentResolver.getMasterSyncAutomatically() && !hasSchedule(target, seconds))
                ContentResolver.addPeriodicSync(target.account, target.authority, Bundle(), seconds)
            return true
        }
        val automatic = when {
            seconds == AccountSettings.SYNC_INTERVAL_MANUALLY -> false
            change != null -> true
            previousAutomatic != null -> previousAutomatic
            type == Type.TASKS -> true
            else -> target.automatic()
        }
        setSchedule(target, seconds, automatic)
        if (type == Type.CONTACTS && change == Change.ENABLE) {
            targets(row, type).filter { it != target }.forEach { setSchedule(it, seconds, automatic, false) }
        }
        return target == primary(row, type) && target.syncable() && target.automatic() == automatic &&
            (seconds == AccountSettings.SYNC_INTERVAL_MANUALLY || !automatic ||
                !ContentResolver.getMasterSyncAutomatically() || hasSchedule(target, seconds))
    }

    private fun setSchedule(target: Target, seconds: Long, automatic: Boolean, repeating: Boolean = true) {
        val (account, authority) = target
        if (!target.syncable()) ContentResolver.setIsSyncable(account, authority, 1)
        if (target.automatic() != automatic) ContentResolver.setSyncAutomatically(account, authority, automatic)
        if (!repeating) return
        if (seconds == AccountSettings.SYNC_INTERVAL_MANUALLY) {
            periodic(target).forEach { ContentResolver.removePeriodicSync(account, authority, it.extras) }
        } else if (automatic && ContentResolver.getMasterSyncAutomatically() && !hasSchedule(target, seconds)) {
            ContentResolver.addPeriodicSync(account, authority, Bundle(), seconds)
        }
    }

    private fun hasSchedule(target: Target, seconds: Long) =
        periodic(target).any { it.period == seconds && it.extras.isEmpty }

    private fun periodic(target: Target) = ContentResolver.getPeriodicSyncs(target.account, target.authority)

    private fun primary(row: Row, type: Type): Target? = when (type) {
        Type.CALENDAR -> Target(row.account, CalendarContract.AUTHORITY)
        Type.CONTACTS -> Target(row.account, App.addressBooksAuthority)
        Type.TASKS -> TaskProviderHandling.wantedForSyncPolicy(app)?.let { Target(row.account, it.authority) }
    }

    private fun targets(row: Row, type: Type): List<Target> = when (type) {
        Type.CALENDAR -> listOf(Target(row.account, CalendarContract.AUTHORITY))
        Type.CONTACTS -> {
            val identity = SyncStatusStore(app).identity(row.account)
            listOf(Target(row.account, App.addressBooksAuthority)) +
                manager.getAccountsByType(App.addressBookAccountType).mapNotNull { child ->
                    val owner = LocalAddressBook(app, child, null).mainAccountOrNull
                    val childOwner = manager.getUserData(child, LocalAddressBook.USER_DATA_MAIN_ACCOUNT_IDENTITY)
                    if (owner == row.account && (childOwner == null || childOwner == identity.storageKey))
                        Target(child, ContactsContract.AUTHORITY) else null
                }
        }
        Type.TASKS -> TaskProvider.TASK_PROVIDERS.map { Target(row.account, it.authority) }
    }

    private fun providerAvailable(type: Type): Boolean = when (type) {
        Type.CALENDAR -> app.packageManager.resolveContentProvider(CalendarContract.AUTHORITY, 0) != null
        Type.CONTACTS -> app.packageManager.resolveContentProvider(ContactsContract.AUTHORITY, 0) != null
        Type.TASKS -> TaskProviderHandling.wantedForSyncPolicy(app) != null
    }

    private fun hasPermissions(type: Type): Boolean = when (type) {
        Type.CALENDAR -> ContextualPermissionPlan.CALENDAR
        Type.CONTACTS -> ContextualPermissionPlan.CONTACTS
        Type.TASKS -> TaskProviderHandling.wantedForSyncPolicy(app)?.permissions?.toList() ?: emptyList()
    }.all { hasRuntimePermission(app, it) }

    internal fun allowsIntegration(account: Account, type: Type): Boolean = runCatching {
        row(account)?.let { load(it)?.settings?.getValue(type)?.mode?.allowsAndroid }
    }.getOrNull() != false

    internal fun hasManagedModes(account: Account): Boolean =
        runCatching { row(account)?.let(::load) != null }.getOrDefault(false)

    /**
     * Serialize admission and dispatch against a verified pause. Platform cancellation does not
     * guarantee a callback has exited, so each admitted adapter has a lease through completion.
     */
    internal fun begin(account: Account, authority: String, extras: Bundle): Boolean = synchronized(lock) {
        synchronized(AccountCreationRegistry.ROW_LOCK) {
            admit(account, authority, extras)
        }
    }

    private fun admit(account: Account, authority: String, extras: Bundle): Boolean {
        val type = typeFor(authority) ?: return false
        val owner = if (authority == ContactsContract.AUTHORITY) {
            LocalAddressBook(app, account, null).mainAccountOrNull ?: return false
        } else account
        val row = row(owner) ?: return false
        // An always-syncable adapter can be invoked as soon as the account is added. No provider
        // work may precede the fresh row's setup choice or the native setup configuration.
        if (AccountSettings.setupState(manager, owner, false) in PRE_CONFIGURATION)
            return false
        val setting = runCatching { load(row) }.getOrNull()?.settings?.getValue(type)
        if (setting != null) {
            if (authority == ContactsContract.AUTHORITY) {
                val identity = SyncStatusStore(app).identity(owner)
                val recordedOwner = manager.getUserData(account, LocalAddressBook.USER_DATA_MAIN_ACCOUNT_IDENTITY)
                if (recordedOwner != null && recordedOwner != identity.storageKey) return false
            }
            if (extras.containsKey(EXTRA_REVISION) &&
                extras.getLong(EXTRA_REVISION) != setting.revision) return false
            if (!allowed(row, type, authority, setting, extras.getBoolean(EXTRA_USER_REQUEST)))
                return false
        }
        registerRun(row, type, authority)
        return true
    }

    private fun contactsWriterBlock(setting: Setting?): ContactsWriterBlock? = when {
        setting?.mode?.allowsAndroid == false -> ContactsWriterBlock.PAUSED
        setting?.change == Change.ENABLE -> ContactsWriterBlock.ENABLING
        else -> null
    }

    private fun contactsWriterBlock(row: Row): ContactsWriterBlock? =
        contactsWriterBlock(runCatching { load(row) }.getOrNull()?.settings?.getValue(Type.CONTACTS))

    /** Read the writer's exact eligibility without acquiring a lease. */
    internal fun contactsWriterBlock(account: Account, creationId: String): ContactsWriterBlock? = synchronized(lock) {
        val row = current(account, creationId) ?: return@synchronized ContactsWriterBlock.STALE
        contactsWriterBlock(row)
    }

    /** Explicit Birthdays maintenance is independent of the adapter callback. */
    internal fun <T> runContactsWriter(account: Account, creationId: String, work: () -> T): ContactsWrite<T> {
        synchronized(lock) {
            val row = current(account, creationId) ?: return ContactsWrite.Refused(ContactsWriterBlock.STALE)
            contactsWriterBlock(row)?.let { return ContactsWrite.Refused(it) }
            registerRun(row, Type.CONTACTS, App.addressBooksAuthority)
        }
        try {
            return ContactsWrite.Admitted(work())
        } finally {
            end()
            // Birthdays has no Android adapter callback to wake the observer when its lease ends.
            mutate(account, creationId) { row ->
                val record = load(row) ?: return@mutate Result.APPLIED
                if (record.settings.getValue(Type.CONTACTS).change == Change.PAUSE)
                    apply(row, record, setOf(Type.CONTACTS))
                else Result.APPLIED
            }
        }
    }

    private fun registerRun(row: Row, type: Type, authority: String) {
        val key = RunKey(row, type)
        val run = Run(key, authority) { runCatching { row(row.account) == row }.getOrDefault(false) }
        check(currentRun.get() == null)
        active.getOrPut(key) { mutableSetOf() }.add(run)
        currentRun.set(run)
    }

    internal fun allowsRequest(account: Account, authority: String, userInitiated: Boolean): Boolean =
        synchronized(lock) {
            val type = typeFor(authority) ?: return@synchronized false
            val row = row(account) ?: return@synchronized false
            val setting = runCatching { load(row) }.getOrNull()?.settings?.getValue(type) ?: return@synchronized true
            allowed(row, type, authority, setting, userInitiated)
        }

    internal fun dispatch(
        owner: Account, authority: String, extras: Bundle, userInitiated: Boolean, request: () -> Unit,
    ): Boolean = synchronized(lock) {
        val type = typeFor(authority) ?: return@synchronized false
        val row = row(owner) ?: return@synchronized false
        val setting = runCatching { load(row) }.getOrNull()?.settings?.getValue(type)
        val run = currentRun.get()
        if (run?.cancelled == true || run?.key?.row?.let { it != row } == true) return@synchronized false
        if (setting != null) {
            if (!allowed(row, type, authority, setting, userInitiated)) return@synchronized false
            extras.putLong(EXTRA_REVISION, setting.revision)
            extras.putBoolean(EXTRA_USER_REQUEST, userInitiated)
        }
        request()
        true
    }

    internal fun <T> whileScheduling(action: () -> T): T = synchronized(lock, action)

    private fun allowed(row: Row, type: Type, authority: String, setting: Setting, userInitiated: Boolean): Boolean {
        if (!setting.mode.allowsAndroid || setting.change == Change.ENABLE ||
            !providerAvailable(type) || !hasPermissions(type)) return false
        val target = primary(row, type) ?: return false
        if (target.authority != authority && authority != ContactsContract.AUTHORITY) return false
        if (!target.syncable()) return false
        return userInitiated || (ContentResolver.getMasterSyncAutomatically() && target.automatic())
    }

    companion object {
        @Volatile
        internal var permissionGrantedForTesting: ((String) -> Boolean)? = null
            set(value) {
                check(BuildConfig.DEBUG)
                field = value
            }

        internal fun hasRuntimePermission(context: Context, permission: String): Boolean =
            permissionGrantedForTesting?.invoke(permission)
                ?: (context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED)

        internal const val KEY = "android_system_sync_v1"
        internal const val EXTRA_USER_REQUEST = "io.silentsuite.sync.SYSTEM_USER_REQUEST"
        private val INTERVALS = setOf(-1L, 900L, 1800L, 3600L, 7200L, 14400L, 86400L)
        private val lock = Any()
        // Changes to the persisted writer decision, independent of OS scheduling notifications.
        private val writerChanges = MutableStateFlow(0L)
        internal val contactsWriterChanges = writerChanges.asStateFlow()
        private const val EXTRA_REVISION = "io.silentsuite.sync.SYSTEM_MODE_REVISION"
        private val PRE_CONFIGURATION = setOf(PostLoginSetupState.CREATING,
            PostLoginSetupState.ACCOUNT_CREATED, PostLoginSetupState.RECOVERY_REQUIRED)
        private class Run(val key: RunKey, val authority: String, val current: () -> Boolean) {
            @Volatile var cancelled = false
        }
        private val active = mutableMapOf<RunKey, MutableSet<Run>>()
        private val currentRun = ThreadLocal<Run>()

        internal fun runWanted(): Boolean = currentRun.get()?.let { !it.cancelled && it.current() } != false

        internal fun checkRun() {
            if (!runWanted()) throw StaleSyncRunException()
        }

        internal fun end() = synchronized(lock) {
            val run = currentRun.get() ?: return@synchronized
            currentRun.remove()
            val runs = active.getValue(run.key)
            runs.remove(run)
            if (runs.isEmpty()) active.remove(run.key)
        }

        private fun Type.service(): SyncStatusStore.Service = when (this) {
            Type.CALENDAR -> SyncStatusStore.Service.CALENDAR
            Type.CONTACTS -> SyncStatusStore.Service.CONTACTS
            Type.TASKS -> SyncStatusStore.Service.TASKS
        }

        internal fun typeFor(authority: String): Type? = when (authority) {
            CalendarContract.AUTHORITY -> Type.CALENDAR
            App.addressBooksAuthority, ContactsContract.AUTHORITY -> Type.CONTACTS
            else -> if (TaskProvider.TASK_PROVIDERS.any { it.authority == authority }) Type.TASKS else null
        }
    }
}
