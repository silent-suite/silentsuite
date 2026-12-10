package io.silentsuite.sync.ui.setup

import android.accounts.Account
import android.accounts.AccountManager
import android.app.Application
import android.content.Context
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.MutableLiveData
import androidx.lifecycle.viewModelScope
import com.etebase.client.CollectionAccessLevel
import com.etebase.client.FetchOptions
import com.etebase.client.ItemMetadata
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.Constants
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.ui.ActiveAccountManager
import io.silentsuite.sync.ui.NotesRemovalNotice
import io.silentsuite.sync.utils.AndroidCompat
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.ensureActive

/** Retained, idempotent collection work. No session or configuration is retained by this model. */
class PostLoginSetupViewModel(application: Application) : AndroidViewModel(application) {
    /** Source-compatible names for existing runtime fixtures; production uses the pure enum. */
    object InventoryOutcome {
        val Loading = PostLoginSetupOrchestrator.InventoryOutcome.LOADING
        val Usable = PostLoginSetupOrchestrator.InventoryOutcome.USABLE
        val Limited = PostLoginSetupOrchestrator.InventoryOutcome.LIMITED
        val Recovery = PostLoginSetupOrchestrator.InventoryOutcome.RECOVERY
    }

    companion object {
        private const val PAGE_SIZE = 100L; private const val MAX_PAGES = 100
        /** androidTest override only; null always selects the application-context production seams. */
        @JvmField internal var recoverySeamsFactory: ((Context, Account, String) -> RecoveryRemovalCoordinator.Seams)? = null
        @JvmField internal var inventoryOverride: ((
            Account,
        ) -> Pair<PostLoginSetupOrchestrator.InventoryOutcome, Set<String>>)? = null
        private var permissionEvidenceOverrideForTest: Bundle? = null

        @JvmStatic
        fun installPermissionEvidenceOverrideForTest(evidence: Bundle?) {
            permissionEvidenceOverrideForTest = evidence?.let(::Bundle)
        }
    }
    sealed class CollectionsResult {
        object Working : CollectionsResult()
        data class Ready(val limited: Boolean) : CollectionsResult()
        object RecoveryRequired : CollectionsResult()
    }

    val collections = MutableLiveData<CollectionsResult>()
    /**
     * Deliberately unset until an explicit startup retry begins: a seeded value would dispatch at
     * STARTED and add a second drain to every ordinary launch before the onResume drain.
     */
    val bootstrapRunning = MutableLiveData<Boolean>()
    /** Retained result of the latest explicit startup retry, rendered in the status live region. */
    enum class StartupRetryFeedback { NONE, FAILED, NOT_RUN }
    var startupRetryFeedback = StartupRetryFeedback.NONE
        private set
    val recoveryRemoval = MutableLiveData<RecoveryRemovalCoordinator.State>()
    private var initializedAccount: Account? = null
    private var started = false
    private var safeWorkRunning = false
    private var safeWorkPending = false
    private var pendingUserDecision = PostLoginSetupOrchestrator.UserDecision.NONE
    private var syncConfigurationOutcome =
        PostLoginSetupOrchestrator.SyncConfigurationOutcome.NOT_STARTED
    private val returnedPermissionEvidence = linkedMapOf<
        PostLoginSetupOrchestrator.Integration,
        PostLoginSetupOrchestrator.PermissionEvidence
    >()
    private var launchedPermissionIntegrations =
        emptySet<PostLoginSetupOrchestrator.Integration>()
    private var retryPermissionIntegrations =
        emptySet<PostLoginSetupOrchestrator.Integration>()
    internal var inventoryInvocationCountForTest = 0
        private set
    private var removal: RecoveryRemovalCoordinator? = null
    private var recoveryAccount: Account? = null
    private var recoveryCreationId: String? = null
    private var removalRouteConsumed = false
    var limitedContinuation = false
        private set
    @Volatile var qualifyingCollectionTypes: Set<String> = emptySet()
        private set
    @Volatile var integrationCollectionTypes: Set<String> = emptySet()
        private set
    @Volatile var inventoryLoaded: Boolean = false
        private set
    @Volatile var inventoryOutcome: PostLoginSetupOrchestrator.InventoryOutcome =
        PostLoginSetupOrchestrator.InventoryOutcome.NOT_STARTED
        private set

    fun initialize(account: Account) {
        if (initializedAccount == account) return
        check(initializedAccount == null) { "PostLoginSetupViewModel cannot be reused for another account" }
        initializedAccount = account
    }

    /** Explicit, single-flight startup retry retained across Activity recreation. */
    fun retryBootstrap(account: Account, creationId: String) {
        if (bootstrapRunning.value == true || PostLoginStartupChecks.snapshot().retryInFlight) return
        val context = getApplication<Application>().applicationContext
        val manager = AccountManager.get(context)
        val exact = try {
            ExactAccountRouting.validate(account, creationId, App.accountType, manager) != null
        } catch (_: RuntimeException) {
            null
        }
        if (exact != true) {
            startupRetryFeedback =
                if (exact == null) StartupRetryFeedback.FAILED else StartupRetryFeedback.NOT_RUN
            bootstrapRunning.value = false
            return
        }
        startupRetryFeedback = StartupRetryFeedback.NONE
        bootstrapRunning.value = true
        viewModelScope.launch {
            try {
                // The process owner serializes runs and publishes App.postLoginBootstrapSucceeded
                // before returning, so cancelling this scope can neither discard nor overlap a run.
                val result = withContext(Dispatchers.IO) {
                    PostLoginStartupChecks.retry(context) {
                        ExactAccountRouting.validate(account, creationId, App.accountType, manager) != null
                    }
                }
                startupRetryFeedback = when (result) {
                    is PostLoginStartupChecks.RetryResult.Completed ->
                        if (result.outcome.succeeded) StartupRetryFeedback.NONE else StartupRetryFeedback.FAILED
                    PostLoginStartupChecks.RetryResult.AccountChanged -> StartupRetryFeedback.NOT_RUN
                    // Another screen's run is reported through PostLoginStartupChecks.retryStateChanges.
                    PostLoginStartupChecks.RetryResult.AlreadyRunning -> startupRetryFeedback
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                // Startup diagnostics must not expose account or session exception details.
                App.postLoginBootstrapSucceeded = false
                startupRetryFeedback = StartupRetryFeedback.FAILED
            } finally {
                bootstrapRunning.value = false
            }
        }
    }

    /** Retained application-context owner; no Activity is retained by platform callbacks. */
    fun initializeRecovery(account: Account, creationId: String) {
        if (recoveryAccount == account && recoveryCreationId == creationId) return
        check(recoveryAccount == null) { "Recovery removal cannot change account ownership" }
        recoveryAccount = account
        recoveryCreationId = creationId
        val appContext = getApplication<Application>().applicationContext
        val manager = AccountManager.get(appContext)
        val registry = AccountCreationRegistry.open(appContext)
        val defaults = object : RecoveryRemovalCoordinator.Seams {
            override fun ownsExact() = AccountCreationRegistry.owns(registry.get(account.type, account.name), creationId)
            // The guard for unsynced Notes first, off the main thread: removeAccountExplicitly never asks the
            // authenticator.
            override fun begin(callback: (Boolean) -> Unit) {
                viewModelScope.launch(Dispatchers.IO) {
                    GuardedRecoveryRemoval.begin(
                        allows = { hold -> GuardedRecoveryRemoval.allowsOnDevice(appContext, account, hold) },
                        exact = { GuardedRecoveryRemoval.exactOnDevice(appContext, account, creationId) },
                        remove = { done ->
                            val cleared = NotesRemovalNotice.clearAfter(appContext, done)
                            AndroidCompat.removeAccount(manager, account, cleared)
                        },
                        onMain = { Handler(Looper.getMainLooper()).post(it) },
                        callback = callback)
                }
            }
            override fun rowAbsent() = account !in manager.getAccountsByType(account.type)
            override fun clearOwned() = registry.clearOwned(account.type, account.name, creationId)
            override fun clearActive() = ActiveAccountManager.clearIfActive(appContext, account.name, creationId)
        }
        removal = RecoveryRemovalCoordinator(recoverySeamsFactory?.invoke(appContext, account, creationId) ?: defaults) { next -> recoveryRemoval.postValue(next) }
        recoveryRemoval.value = RecoveryRemovalCoordinator.State.Idle
    }

    fun beginRecoveryRemoval() { removal?.remove() }

    /**
     * One retained owner serializes safe-work drains across callback re-entry and recreation.
     * The supplied drain must execute one effect at a time and re-read durable facts itself.
     */
    fun resumeSafeWork(drain: () -> Unit) {
        if (safeWorkRunning) {
            safeWorkPending = true
            return
        }
        safeWorkRunning = true
        try {
            do {
                safeWorkPending = false
                drain()
            } while (safeWorkPending)
        } finally {
            safeWorkRunning = false
        }
    }

    fun submitUserDecision(decision: PostLoginSetupOrchestrator.UserDecision) {
        pendingUserDecision = decision
    }

    fun pendingUserDecision(): PostLoginSetupOrchestrator.UserDecision = pendingUserDecision

    fun clearUserDecision() {
        pendingUserDecision = PostLoginSetupOrchestrator.UserDecision.NONE
    }

    fun syncConfigurationOutcome(): PostLoginSetupOrchestrator.SyncConfigurationOutcome =
        syncConfigurationOutcome

    fun recordSyncConfiguration(succeeded: Boolean) {
        syncConfigurationOutcome =
            if (succeeded) {
                PostLoginSetupOrchestrator.SyncConfigurationOutcome.SUCCEEDED
            } else {
                PostLoginSetupOrchestrator.SyncConfigurationOutcome.FAILED
            }
    }

    fun retrySyncConfiguration() {
        syncConfigurationOutcome =
            PostLoginSetupOrchestrator.SyncConfigurationOutcome.NOT_STARTED
    }


    fun markPermissionLaunch(integrations: Set<PostLoginSetupOrchestrator.Integration>) {
        launchedPermissionIntegrations = integrations
        retryPermissionIntegrations = emptySet()
    }

    fun launchedPermissionIntegrations(): Set<PostLoginSetupOrchestrator.Integration> =
        launchedPermissionIntegrations

    fun clearPermissionLaunchWithoutResult() {
        launchedPermissionIntegrations = emptySet()
    }

    fun recordReturnedPermissionEvidence(
        evidence: Map<
            PostLoginSetupOrchestrator.Integration,
            PostLoginSetupOrchestrator.PermissionEvidence
        >,
    ) {
        evidence.forEach { (integration, value) ->
            require(
                value == PostLoginSetupOrchestrator.PermissionEvidence.GRANTED ||
                    value == PostLoginSetupOrchestrator.PermissionEvidence.DENIED_CAN_ASK_RETURNED ||
                    value == PostLoginSetupOrchestrator.PermissionEvidence.DENIED_BLOCKED_RETURNED
            ) { "Only returned platform results may be persisted" }
            returnedPermissionEvidence[integration] = value
        }
        launchedPermissionIntegrations = emptySet()
    }

    fun returnedPermissionEvidence(): Map<
        PostLoginSetupOrchestrator.Integration,
        PostLoginSetupOrchestrator.PermissionEvidence
    > = returnedPermissionEvidence.toMap()

    fun prepareReturnedPermissionRetry(
        integrations: Set<PostLoginSetupOrchestrator.Integration>,
    ) {
        retryPermissionIntegrations = integrations
        integrations.forEach { returnedPermissionEvidence.remove(it) }
    }

    fun retryPermissionIntegrations(): Set<PostLoginSetupOrchestrator.Integration> =
        retryPermissionIntegrations

    internal fun permissionEvidenceOverrideForTest(): Bundle? =
        permissionEvidenceOverrideForTest?.let(::Bundle)

    fun prepareInventoryRetry() {
        started = false
        inventoryLoaded = false
        inventoryOutcome = PostLoginSetupOrchestrator.InventoryOutcome.NOT_STARTED
    }

    /** androidTest-only visibility seam; production handlers still consult SetupContinuationPolicy. */
    internal fun setInventoryOutcomeForTest(
        outcome: PostLoginSetupOrchestrator.InventoryOutcome,
        integrationTypes: Set<String> = emptySet(),
    ) {
        inventoryOutcome = outcome
        inventoryLoaded =
            outcome == PostLoginSetupOrchestrator.InventoryOutcome.USABLE ||
                outcome == PostLoginSetupOrchestrator.InventoryOutcome.LIMITED
        limitedContinuation = outcome == PostLoginSetupOrchestrator.InventoryOutcome.LIMITED
        integrationCollectionTypes = integrationTypes
    }
    fun consumeRecoveryRemovalRoute(): Boolean =
        recoveryRemoval.value == RecoveryRemovalCoordinator.State.Removed && !removalRouteConsumed.also { removalRouteConsumed = true }

    fun inventoryAndCreate(
        context: Context,
        account: Account,
        expectedCreationId: String? = null,
    ) {
        initialize(account)
        inventoryOverride?.invoke(account)?.let { (outcome, types) ->
            setInventoryOutcomeForTest(outcome, types)
            collections.value = when (outcome) {
                PostLoginSetupOrchestrator.InventoryOutcome.USABLE,
                PostLoginSetupOrchestrator.InventoryOutcome.LIMITED ->
                    CollectionsResult.Ready(
                        outcome == PostLoginSetupOrchestrator.InventoryOutcome.LIMITED,
                    )
                PostLoginSetupOrchestrator.InventoryOutcome.RECOVERY ->
                    CollectionsResult.RecoveryRequired
                else -> CollectionsResult.Working
            }
            return
        }
        inventoryInvocationCountForTest++
        if (started) return
        started = true
        inventoryOutcome = PostLoginSetupOrchestrator.InventoryOutcome.LOADING
        collections.value = CollectionsResult.Working
        viewModelScope.launch {
            val result = try {
                CollectionsResult.Ready(
                    withContext(Dispatchers.IO) {
                        reconcile(context.applicationContext, account, expectedCreationId)
                    }
                )
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                CollectionsResult.RecoveryRequired
            }
            started = false
            limitedContinuation = (result as? CollectionsResult.Ready)?.limited == true
            inventoryOutcome = when (result) {
                is CollectionsResult.Ready ->
                    if (result.limited) {
                        PostLoginSetupOrchestrator.InventoryOutcome.LIMITED
                    } else {
                        PostLoginSetupOrchestrator.InventoryOutcome.USABLE
                    }
                CollectionsResult.RecoveryRequired ->
                    PostLoginSetupOrchestrator.InventoryOutcome.RECOVERY
                CollectionsResult.Working ->
                    PostLoginSetupOrchestrator.InventoryOutcome.LOADING
            }
            collections.value = result
        }
    }

    /** @return true when continuation is necessarily read-only/limited. */
    private fun reconcile(
        context: Context,
        account: Account,
        expectedCreationId: String?,
    ): Boolean {
        val platformAccountManager = AccountManager.get(context)
        fun checkpoint() {
            viewModelScope.coroutineContext.ensureActive()
            if (expectedCreationId != null) {
                check(
                    ExactAccountRouting.validate(
                        account,
                        expectedCreationId,
                        account.type,
                        platformAccountManager,
                    ) != null
                ) { "Account generation changed during setup inventory" }
            }
        }
        checkpoint()
        val settings = AccountSettings(context, account)
        checkpoint()
        val cache = EtebaseLocalCache.getInstance(context, account.name)
        checkpoint()
        // Same configured client as login (proxy, custom certificates, system-trust setting).
        return HttpClient.Builder(context, settings).build().use { httpClient ->
            val etebase = EtebaseLocalCache.getEtebase(
                context,
                httpClient.okHttpClient,
                settings,
            )
            checkpoint()
            val manager = etebase.collectionManager
            val required = Constants.COLLECTION_TYPES.toList()
            val reconciliation = CollectionReconciliation.reconcile(required,
                refresh = {
                checkpoint()
                val byUid = linkedMapOf<String, CollectionEligibility.Collection>()
                var stoken: String? = null
                var done = false
                var pages = 0
                while (!done) {
                    checkpoint()
                    if (++pages > MAX_PAGES) throw IllegalStateException("Collection inventory page cap exceeded")
                    val previousToken = stoken
                    val chunk = manager.list(Constants.COLLECTION_TYPES, FetchOptions().stoken(previousToken).limit(PAGE_SIZE))
                    synchronized(cache) { cache.admitCollections(manager, chunk.data.toList()) }
                    chunk.data.forEach {
                        byUid[it.uid] = CollectionEligibility.Collection(
                            type = it.collectionType,
                            writable = it.accessLevel != CollectionAccessLevel.ReadOnly,
                            removed = it.isDeleted,
                            uid = it.uid
                        )
                    }
                    stoken = chunk.stoken
                    done = chunk.isDone
                    if (!done && (stoken == null || stoken == previousToken))
                        throw IllegalStateException("Collection inventory token did not progress")
                }
                byUid.values.toList().also { inventory ->
                    qualifyingCollectionTypes = CollectionEligibility.qualifyingTypes(inventory, required.toSet())
                    integrationCollectionTypes = CollectionEligibility.activeTypes(inventory, required.toSet())
                    inventoryLoaded = true
                }
            }, createAndCache = { type ->
                checkpoint()
                val metadata = ItemMetadata().apply {
                    name = defaultName(type)
                    mtime = System.currentTimeMillis()
                }
                val created = manager.create(type, metadata, "")
                checkpoint()
                manager.upload(created)
                // Cache failure is an uncertain result; the coordinator refreshes remotely before retrying.
                checkpoint()
                synchronized(cache) { cache.collectionSet(manager, created) }
            })
            checkpoint()
            when (reconciliation) {
                CollectionReconciliation.Result.Ready -> false
                CollectionReconciliation.Result.Limited -> true
                CollectionReconciliation.Result.Recovery -> throw IllegalStateException("No recoverable remote collection inventory")
            }
        }
    }

    private fun defaultName(type: String) = when (type) {
        Constants.ETEBASE_TYPE_ADDRESS_BOOK -> "My Contacts"
        Constants.ETEBASE_TYPE_CALENDAR -> "My Calendar"
        Constants.ETEBASE_TYPE_TASKS -> "My Tasks"
        else -> type
    }
}
