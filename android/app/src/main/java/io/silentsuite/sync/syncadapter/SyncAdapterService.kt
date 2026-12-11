/*
 * Copyright © 2013 – 2016 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.syncadapter

import android.accounts.Account
import android.accounts.AccountManager
import android.app.PendingIntent
import android.app.Service
import android.content.*
import android.database.sqlite.SQLiteException
import android.net.ConnectivityManager
import android.os.Bundle
import android.os.IBinder
import androidx.core.app.NotificationCompat
import at.bitfire.ical4android.CalendarStorageException
import at.bitfire.vcard4android.ContactsStorageException
import com.etebase.client.exceptions.ConnectionException
import com.etebase.client.exceptions.TemporaryServerErrorException
import com.etebase.client.exceptions.UnauthorizedException
import io.silentsuite.sync.*
import io.silentsuite.sync.billing.BillingManager
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.model.CollectionInfo
import io.silentsuite.sync.notes.NotesSyncCoordinator
import io.silentsuite.sync.ui.DebugInfoActivity
import io.silentsuite.sync.ui.AppSettingsActivity
import io.silentsuite.sync.ui.PermissionsActivity
import io.silentsuite.sync.utils.NotificationUtils
import java.util.*
import java.util.logging.Level

internal data class SyncCompletionSnapshot(
    val auth: Long,
    val io: Long,
    val parse: Long,
    val conflict: Long,
    val databaseError: Boolean,
    val fullSyncRequested: Boolean,
)

internal enum class CompletedOutcome { AUTHENTICATION_FAILURE, NETWORK_FAILURE, STORAGE_FAILURE, PROVIDER_FAILURE, SUCCESS, CANCELLED }

internal fun classifyCompletedOutcome(before: SyncCompletionSnapshot, after: SyncCompletionSnapshot, forceFailure: Boolean) = when {
    after.auth > before.auth -> CompletedOutcome.AUTHENTICATION_FAILURE
    after.io > before.io -> CompletedOutcome.NETWORK_FAILURE
    after.databaseError && !before.databaseError -> CompletedOutcome.STORAGE_FAILURE
    after.parse > before.parse || after.conflict > before.conflict || forceFailure -> CompletedOutcome.PROVIDER_FAILURE
    after.fullSyncRequested -> CompletedOutcome.CANCELLED
    else -> CompletedOutcome.SUCCESS
}

/** Shared adapter close boundary: skip/cancel must only clear lifecycle evidence. */
internal fun finishWithoutOutcomeAtAdapterBoundary(
    store: SyncStatusStore,
    account: Account,
    service: SyncStatusStore.Service,
    attemptId: String,
): Boolean = store.finishWithoutOutcome(account, service, attemptId)

internal fun finishWithoutOutcomeResultAtAdapterBoundary(
    store: SyncStatusStore,
    account: Account,
    service: SyncStatusStore.Service,
    attemptId: String,
): SyncStatusStore.MutationResult = store.finishWithoutOutcomeResult(account, service, attemptId)

/** Production completion orchestration: stale closes are ignored; persistence failures retry. */
internal fun persistCompletedOutcomeAtAdapterBoundary(
    outcome: CompletedOutcome,
    recordFailure: (SyncStatusStore.FailureCategory) -> SyncStatusStore.MutationResult,
    recordSuccess: () -> SyncStatusStore.MutationResult,
    finishWithoutOutcome: () -> SyncStatusStore.MutationResult,
    signalPersistenceRetry: () -> Unit,
) {
    val mutation = when (outcome) {
        CompletedOutcome.AUTHENTICATION_FAILURE -> recordFailure(SyncStatusStore.FailureCategory.AUTHENTICATION)
        CompletedOutcome.NETWORK_FAILURE -> recordFailure(SyncStatusStore.FailureCategory.NETWORK)
        CompletedOutcome.STORAGE_FAILURE -> recordFailure(SyncStatusStore.FailureCategory.STORAGE)
        CompletedOutcome.PROVIDER_FAILURE -> recordFailure(SyncStatusStore.FailureCategory.PROVIDER)
        CompletedOutcome.SUCCESS -> recordSuccess()
        CompletedOutcome.CANCELLED -> finishWithoutOutcome()
    }
    if (mutation == SyncStatusStore.MutationResult.STORAGE_FAILURE) signalPersistenceRetry()
}

abstract class SyncAdapterService : Service() {

    protected abstract fun syncAdapter(): AbstractThreadedSyncAdapter

    override fun onBind(intent: Intent): IBinder? {
        return syncAdapter().syncAdapterBinder
    }

    abstract class SyncAdapter(context: Context) : AbstractThreadedSyncAdapter(context, false) {
        private val syncErrorTitle: Int = R.string.sync_error_generic
        private val notificationManager = SyncNotification(context, "refresh-collections", Constants.NOTIFICATION_REFRESH_COLLECTIONS)

        protected enum class Completion { SUCCESS, FAILURE, SKIPPED, DISPATCHED }

        protected open val outcomeService: SyncStatusStore.Service? = null

        protected abstract fun onPerformSyncDo(account: Account, extras: Bundle, authority: String, provider: ContentProviderClient, syncResult: SyncResult): Completion

        override fun onPerformSync(account: Account, extras: Bundle, authority: String, provider: ContentProviderClient, syncResult: SyncResult) {
            val policy = SystemSyncPolicy(context)
            if (!policy.begin(account, authority, extras)) {
                val skippedChild = contactsChildTarget(extras)?.takeIf {
                    contactsLifecycleTargetMatchesCurrent(context, SyncStatusStore(context), account, it)
                }
                if (skippedChild != null)
                    persistStatus(syncResult) { finishWithoutOutcome(account, extras) }
                return
            }
            try {
                performAdmittedSync(account, extras, authority, provider, syncResult)
            } finally {
                SystemSyncPolicy.end()
            }
        }

        private fun performAdmittedSync(account: Account, extras: Bundle, authority: String,
            provider: ContentProviderClient, syncResult: SyncResult) {
            Logger.log.log(Level.INFO, "$authority sync has been initiated.", extras.keySet().toTypedArray())
            // Capture once for any notification route emitted by this sync; never look up a
            // possibly replaced account row while handling the notification later.
            val accountCreationId = AccountManager.get(context)
                .getUserData(account, AccountSettings.KEY_CREATION_ID)
                ?.takeIf { it.isNotBlank() }

            // required for dav4android (ServiceLoader)
            Thread.currentThread().contextClassLoader = context.classLoader

            notificationManager.cancel()

            val service = outcomeService
            val attemptId = service?.let { UUID.randomUUID().toString() }
            val statusStore = service?.let { SyncStatusStore(context) }
            val currentIdentity = service?.let { statusStore?.identity(account) }
            val scheduledIdentityPresent = extras.containsKey(SyncStatusStore.EXTRA_SYNC_MAIN_IDENTITY)
            val scheduledIdentity = syncMainIdentity(extras)
            val requestId = syncRequestId(extras)
            if (service != null && ((scheduledIdentityPresent && scheduledIdentity != currentIdentity) ||
                    (requestId != null && !scheduledIdentityPresent))) {
                Logger.log.info("Skipping sync for a replaced account generation")
                return
            }
            val admittedIdentity = scheduledIdentity ?: currentIdentity
            val admission = service?.let { outcomeService -> attemptId?.let { id ->
                admittedIdentity?.let { identity -> statusStore?.beginAttemptResult(
                    identity, outcomeService, id, System.currentTimeMillis(), requestId) }
            } }
            // Preserve correlation after a failed persistence admission: a real direct sync can
            // still repair request/terminal evidence at its completion boundary.
            if (admission != SyncStatusStore.MutationResult.REJECTED && attemptId != null && admittedIdentity != null) {
                putSyncAttempt(extras, attemptId)
                putSyncMainIdentity(extras, admittedIdentity)
            }
            if (admission != SyncStatusStore.MutationResult.REJECTED && service == SyncStatusStore.Service.CONTACTS &&
                attemptId != null && admittedIdentity != null)
                putContactsParent(extras, admittedIdentity, attemptId)

            // Check subscription status before allowing sync.
            // Blocks sync when subscription is cancelled/expired (read-only mode).
            // Allows sync when billing API is unreachable (optimistic for dev/self-hosted).
            if (!BillingManager.getInstance().isSyncAllowed(context, account)) {
                Logger.log.info("Sync skipped: subscription inactive")
                if (admission == SyncStatusStore.MutationResult.RECORDED && attemptId != null && service != null)
                    persistStatus(syncResult) { finishWithoutOutcome(account, extras) }
                else if (admission == SyncStatusStore.MutationResult.STORAGE_FAILURE)
                    signalPersistenceRetry(syncResult)
                return
            }

            val before = snapshot(syncResult)
            try {
                SystemSyncPolicy.checkRun()
                val completion = onPerformSyncDo(account, extras, authority, provider, syncResult)
                SystemSyncPolicy.checkRun()
                when (completion) {
                    Completion.SUCCESS -> recordCompletedOutcome(account, extras, before, syncResult)
                    Completion.FAILURE -> recordCompletedOutcome(account, extras, before, syncResult, forceFailure = true)
                    Completion.SKIPPED -> persistStatus(syncResult) { finishWithoutOutcome(account, extras) }
                    Completion.DISPATCHED -> Unit
                }
            } catch (e: SecurityException) {
                if (!SystemSyncPolicy.runWanted()) {
                    persistStatus(syncResult) { finishWithoutOutcome(account, extras) }
                    return
                }
                // Shouldn't be needed - not sure why it doesn't fail
                onSecurityException(account, extras, authority, syncResult)
                persistStatus(syncResult) { recordFailure(account, extras, SyncStatusStore.FailureCategory.PERMISSION) }
            } catch (e: CollectionRefreshIncompleteException) {
                if (!SystemSyncPolicy.runWanted()) {
                    persistStatus(syncResult) { finishWithoutOutcome(account, extras) }
                    return
                }
                // RefreshCollections did not finish: do not reconcile providers, dispatch contact
                // children or record success. Use the existing soft retry/backoff, not a new job.
                // The shared discovery key keeps a forced full listing owed without the extras.
                syncResult.stats.numIoExceptions++
                syncResult.delayUntil = maxOf(syncResult.delayUntil, Constants.DEFAULT_RETRY_DELAY)
                persistStatus(syncResult) { finishWithoutOutcome(account, extras) }
            } catch (e: StaleSyncRunException) {
                Logger.log.info("Sync stopped: its account or integration is no longer current")
                persistStatus(syncResult) { finishWithoutOutcome(account, extras) }
            } catch (e: TemporaryServerErrorException) {
                if (!SystemSyncPolicy.runWanted()) {
                    persistStatus(syncResult) { finishWithoutOutcome(account, extras) }
                    return
                }
                syncResult.stats.numIoExceptions++
                syncResult.delayUntil = Constants.DEFAULT_RETRY_DELAY
                persistStatus(syncResult) { recordFailure(account, extras, SyncStatusStore.FailureCategory.NETWORK) }
            } catch (e: ConnectionException) {
                if (!SystemSyncPolicy.runWanted()) {
                    persistStatus(syncResult) { finishWithoutOutcome(account, extras) }
                    return
                }
                syncResult.stats.numIoExceptions++
                syncResult.delayUntil = Constants.DEFAULT_RETRY_DELAY
                persistStatus(syncResult) { recordFailure(account, extras, SyncStatusStore.FailureCategory.NETWORK) }
            } catch (e: Exception) {
                if (!SystemSyncPolicy.runWanted()) {
                    persistStatus(syncResult) { finishWithoutOutcome(account, extras) }
                    return
                }
                if (e is ContactsStorageException || e is CalendarStorageException || e is SQLiteException) {
                    Logger.log.log(Level.SEVERE, "Couldn't prepare local journals", e)
                    syncResult.databaseError = true
                }

                val syncPhase = R.string.sync_phase_journals
                val title = context.getString(syncErrorTitle, account.name)

                notificationManager.setThrowable(e, authority)

                val detailsIntent = notificationManager.detailsIntent
                notificationManager.setAccount(account, accountCreationId)
                if (e !is UnauthorizedException) {
                    detailsIntent.putExtra(DebugInfoActivity.KEY_PHASE, syncPhase)
                }

                notificationManager.notify(title, context.getString(syncPhase))
                persistStatus(syncResult) { recordFailure(account, extras, failureCategory(e)) }
            } catch (e: OutOfMemoryError) {
                if (!SystemSyncPolicy.runWanted()) {
                    persistStatus(syncResult) { finishWithoutOutcome(account, extras) }
                    return
                }
                val syncPhase = R.string.sync_phase_journals
                val title = context.getString(syncErrorTitle, account.name)
                notificationManager.setThrowable(e, authority)
                notificationManager.setAccount(account, accountCreationId)
                notificationManager.notify(title, context.getString(syncPhase))
                persistStatus(syncResult) { recordFailure(account, extras, SyncStatusStore.FailureCategory.UNKNOWN) }
            }

            // Notes has no sync authority, so a finished adapter sync is its periodic trigger. The
            // coordinator collapses adapters finishing together into one run, and a manual sync
            // dispatches Notes itself, so only uncorrelated (system-scheduled) syncs piggyback.
            if (SystemSyncPolicy.runWanted() && syncRequestId(extras) == null && accountCreationId != null) {
                NotesSyncCoordinator.piggybackAfterAdapterSync(context, account, accountCreationId)
            }
        }

        protected open fun recordSuccess(account: Account, extras: Bundle): SyncStatusStore.MutationResult {
            val service = outcomeService ?: return SyncStatusStore.MutationResult.RECORDED
            val attemptId = syncAttempt(extras) ?: return SyncStatusStore.MutationResult.REJECTED
            val identity = syncMainIdentity(extras) ?: return SyncStatusStore.MutationResult.REJECTED
            return SyncStatusStore(context).recordSuccessResult(
                identity, service, attemptId, syncRequestId(extras), System.currentTimeMillis())
        }

        protected open fun recordFailure(account: Account, extras: Bundle, category: SyncStatusStore.FailureCategory): SyncStatusStore.MutationResult {
            val service = outcomeService ?: return SyncStatusStore.MutationResult.RECORDED
            val attemptId = syncAttempt(extras) ?: return SyncStatusStore.MutationResult.REJECTED
            val identity = syncMainIdentity(extras) ?: return SyncStatusStore.MutationResult.REJECTED
            return SyncStatusStore(context).recordFailureResult(
                identity, service, attemptId, syncRequestId(extras), category, System.currentTimeMillis())
        }

        protected open fun finishWithoutOutcome(account: Account, extras: Bundle): SyncStatusStore.MutationResult {
            val service = outcomeService ?: return SyncStatusStore.MutationResult.REJECTED
            val attemptId = syncAttempt(extras) ?: return SyncStatusStore.MutationResult.REJECTED
            val identity = syncMainIdentity(extras) ?: return SyncStatusStore.MutationResult.REJECTED
            return SyncStatusStore(context).finishWithoutOutcomeResult(identity, service, attemptId)
        }

        private fun recordCompletedOutcome(account: Account, extras: Bundle, before: SyncCompletionSnapshot, result: SyncResult, forceFailure: Boolean = false) {
            val after = snapshot(result)
            persistCompletedOutcomeAtAdapterBoundary(
                classifyCompletedOutcome(before, after, forceFailure),
                { recordFailure(account, extras, it) },
                { recordSuccess(account, extras) },
                { finishWithoutOutcome(account, extras) },
                { signalPersistenceRetry(result) },
            )
        }

        private fun persistStatus(result: SyncResult, write: () -> SyncStatusStore.MutationResult) {
            if (write() == SyncStatusStore.MutationResult.STORAGE_FAILURE) {
                signalPersistenceRetry(result)
            }
        }

        protected fun signalPersistenceRetry(result: SyncResult) {
                result.stats.numIoExceptions++
                result.delayUntil = maxOf(result.delayUntil, Constants.DEFAULT_RETRY_DELAY)
        }

        private fun failureCategory(error: Exception) = when (error) {
            is UnauthorizedException -> SyncStatusStore.FailureCategory.AUTHENTICATION
            is ContactsStorageException, is CalendarStorageException, is SQLiteException -> SyncStatusStore.FailureCategory.STORAGE
            else -> SyncStatusStore.FailureCategory.UNKNOWN
        }

        private fun snapshot(result: SyncResult) =
            SyncCompletionSnapshot(
                result.stats.numAuthExceptions,
                result.stats.numIoExceptions,
                result.stats.numParseExceptions,
                result.stats.numConflictDetectedExceptions,
                result.databaseError,
                result.fullSyncRequested,
            )

        override fun onSecurityException(account: Account, extras: Bundle, authority: String, syncResult: SyncResult) {
            Logger.log.log(Level.WARNING, "Security exception when opening content provider for $authority")
            syncResult.databaseError = true

            val intent = Intent(context, PermissionsActivity::class.java)
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

            val notify = NotificationUtils.newBuilder(context, NotificationUtils.CHANNEL_SYNC_ERRORS)
                    .setSmallIcon(R.drawable.ic_error_light)
                    .setLargeIcon(App.getLauncherBitmap(context))
                    .setContentTitle(context.getString(R.string.sync_error_permissions))
                    .setContentText(context.getString(R.string.sync_error_permissions_text))
                    .setContentIntent(PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
                    .setCategory(NotificationCompat.CATEGORY_ERROR)
                    .build()
            NotificationUtils.notify(context, Constants.NOTIFICATION_PERMISSIONS, notify)
        }

        protected fun checkSyncConditions(settings: AccountSettings): Boolean = syncConditionsAllow(context, settings)

        inner class RefreshCollections internal constructor(
            private val account: Account,
            private val serviceType: CollectionInfo.Type,
            private val forceRefresh: Boolean = false,
        ) {
            private val context: Context

            init {
                context = getContext()
            }

            @Throws(InvalidAccountException::class)
            internal fun run() {
                Logger.log.info("Refreshing " + serviceType + " collections of service #" + serviceType.toString() + if (forceRefresh) " (forced)" else "")

                // The generation this refresh writes for, read with the settings (and session) it uses.
                val creationId = AccountManager.get(context).getUserData(account, AccountSettings.KEY_CREATION_ID)
                    ?.takeIf { it.isNotBlank() }
                val settings = AccountSettings(context, account)
                HttpClient.Builder(context, settings).setForeground(false).build().use { httpClient ->
                    CollectionListRefresh.run(context, account, settings, httpClient.okHttpClient, forceRefresh, creationId,
                        SystemSyncPolicy.Companion::runWanted)
                }
            }
        }
    }

    companion object {
        val collectionLastFetchMap: java.util.concurrent.ConcurrentHashMap<String, Long>
            get() = CollectionListRefresh.collectionLastFetchMap
    }
}

/** Wi-Fi-only sync restriction used by the adapters; Notes runs decide with NotesNetwork. */
internal fun syncConditionsAllow(context: Context, settings: AccountSettings): Boolean =
    !settings.syncWifiOnly || wifiOnlySyncAllowed(settings.syncWifiOnlySSID) { onConnectedWifi(context) }

/**
 * Android hides the WiFi network name from apps without location access, which this app does not
 * request, so a saved network name can never be matched (#971). It keeps automatic runs blocked,
 * without reading the network, until the person removes it in Settings.
 */
internal fun wifiOnlySyncAllowed(savedNetworkName: String?, onConnectedWifi: () -> Boolean): Boolean {
    if (savedNetworkName != null) {
        Logger.log.info("A WiFi network name is saved and cannot be checked, stopping")
        return false
    }
    return onConnectedWifi()
}

private fun onConnectedWifi(context: Context): Boolean {
    val network = (context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager)?.activeNetworkInfo
    if (network == null) {
        Logger.log.info("No network available, stopping")
        return false
    }
    if (network.type != ConnectivityManager.TYPE_WIFI || !network.isConnected) {
        Logger.log.info("Not on connected WiFi, stopping")
        return false
    }
    return true
}

internal fun putSyncAttempt(extras: Bundle, attemptId: String) = extras.putString(SyncStatusStore.EXTRA_SYNC_ATTEMPT, attemptId)
internal fun syncAttempt(extras: Bundle): String? = extras.getString(SyncStatusStore.EXTRA_SYNC_ATTEMPT)?.takeIf { it.isNotBlank() }
internal fun putSyncMainIdentity(extras: Bundle, identity: SyncStatusStore.MainIdentity) =
    extras.putString(SyncStatusStore.EXTRA_SYNC_MAIN_IDENTITY, identity.storageKey)
internal fun syncMainIdentity(extras: Bundle): SyncStatusStore.MainIdentity? =
    SyncStatusStore.identityFromStorageKey(extras.getString(SyncStatusStore.EXTRA_SYNC_MAIN_IDENTITY))
