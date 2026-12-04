package io.silentsuite.sync.ui.setup

import android.accounts.Account
import android.accounts.AccountManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import android.provider.Settings
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.ForegroundColorSpan
import android.view.Gravity
import android.view.Menu
import android.view.MenuItem
import android.view.View
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.observe
import at.bitfire.ical4android.TaskProvider.ProviderName
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.Constants
import io.silentsuite.sync.R
import io.silentsuite.sync.resource.LocalTaskList
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.syncadapter.requestSync
import io.silentsuite.sync.utils.TaskProviderHandling
import io.silentsuite.sync.ui.AccountActivity
import io.silentsuite.sync.ui.BaseActivity
import io.silentsuite.sync.ui.UnsyncedNotesEntry
import io.silentsuite.sync.ui.WebViewActivity
import io.silentsuite.sync.ui.applySystemBarInsetsAsPadding
import io.silentsuite.sync.ui.webapp.WebCalendar
import io.silentsuite.sync.ui.webapp.WebCalendarPrompts
import io.silentsuite.sync.utils.NotificationUtils
import java.util.UUID

/** Resumes a durable setup row. It deliberately accepts no credentials or session extra. */
class PostLoginSetupActivity : BaseActivity() {
    private val webHomeSetupChoice by lazy { WebHomeSetupChoice(this) }
    private val model: PostLoginSetupViewModel by viewModels()
    private lateinit var account: Account
    private lateinit var accountManager: AccountManager
    private var accountCreationId: String? = null
    private var missingCreationId = false
    private var seenRetryVersion = 0
    private val unsyncedNotes = UnsyncedNotesEntry(this)

    /**
     * ActivityResultRegistry retains the platform-result association across recreation. Denial
     * evidence is admitted to the retained model only from this callback and only for the exact
     * account generation that launched the request.
     */
    private val permissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { results ->
        if (!::account.isInitialized || !::accountManager.isInitialized) return@registerForActivityResult
        if (exactAccount() == null) return@registerForActivityResult
        val returned = PostLoginSetupOrchestrator.Integration.values().mapNotNull { integration ->
            val permissions = allPermissionsFor(integration)
            val explicitResults = results.filterKeys(permissions::contains)
            val expectedPermissions = permissionsFor(integration)
            val evidence = PostLoginSetupOrchestrator.returnedPermissionEvidence(
                expectedPermissions = expectedPermissions.toSet(),
                explicitResults = explicitResults,
                grantedPermissions = expectedPermissions.filter(::permissionGranted).toSet(),
                canAskAgain = permissions.any {
                    ActivityCompat.shouldShowRequestPermissionRationale(this, it)
                },
            )
            evidence?.let { integration to it }
        }.toMap()
        if (returned.isEmpty()) {
            model.clearPermissionLaunchWithoutResult()
            model.clearUserDecision()
            render()
            return@registerForActivityResult
        }
        model.recordReturnedPermissionEvidence(returned)
        if (!persistReturnedPermissionDenials(returned)) {
            render()
            return@registerForActivityResult
        }
        model.submitUserDecision(PostLoginSetupOrchestrator.UserDecision.CONTINUE)
        resumeSetupWork()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        accountManager = AccountManager.get(this)
        val supplied = intent.getParcelableExtra<Account>(EXTRA_ACCOUNT)
        if (supplied == null || supplied.type != App.accountType) {
            finish()
            return
        }
        account = supplied
        accountCreationId = intent.getStringExtra(EXTRA_CREATION_ID)?.takeIf { it.isNotBlank() }
        missingCreationId = accountCreationId == null

        if (missingCreationId && account !in accountManager.getAccountsByType(App.accountType)) {
            finish()
            return
        }

        // Owned work is re-read after a successful retry; a blocked startup skips these account reads.
        if (App.postLoginBootstrapSucceeded) initializeOwnedWork()
        seenRetryVersion = PostLoginStartupChecks.retryStateVersion()

        setContentView(R.layout.activity_post_login_setup)
        applySetupActionBarInsets(findViewById(R.id.setup_action_bar))
        configureSetupStepperForFontScale(resources.configuration.fontScale)
        findViewById<View>(R.id.setup_recommended_apps).setOnClickListener {
            WebViewActivity.openUrl(this, Constants.androidAppsDocsUri)
        }
        findViewById<Button>(R.id.setup_done).setOnClickListener {
            submit(PostLoginSetupOrchestrator.UserDecision.DONE)
        }
        findViewById<Button>(R.id.setup_continue_limited).setOnClickListener {
            if (
                state() == PostLoginSetupState.ACCOUNT_CREATED &&
                model.syncConfigurationOutcome() ==
                PostLoginSetupOrchestrator.SyncConfigurationOutcome.FAILED
            ) {
                model.retrySyncConfiguration()
                model.clearUserDecision()
                resumeSetupWork()
                return@setOnClickListener
            }
            model.prepareReturnedPermissionRetry(
                permissionEvidence().filterValues {
                    it == PostLoginSetupOrchestrator.PermissionEvidence.DENIED_CAN_ASK_RETURNED
                }.keys
            )
            submit(PostLoginSetupOrchestrator.UserDecision.CONTINUE)
        }
        findViewById<Button>(R.id.setup_skip_integrations).setOnClickListener {
            submit(PostLoginSetupOrchestrator.UserDecision.SKIP_INTEGRATIONS)
        }
        findViewById<Button>(R.id.setup_remove_incomplete).setOnClickListener {
            submit(PostLoginSetupOrchestrator.UserDecision.REMOVE_INCOMPLETE)
        }
        findViewById<Button>(R.id.setup_retry_inventory).setOnClickListener {
            if (!App.postLoginBootstrapSucceeded) {
                val creationId = accountCreationId ?: return@setOnClickListener
                model.clearUserDecision()
                model.retryBootstrap(account, creationId)
                return@setOnClickListener
            }
            if (
                SetupContinuationPolicy.permits(
                    state(),
                    model.inventoryOutcome,
                    SetupContinuationPolicy.Action.RetryInventory,
                )
            ) {
                model.prepareInventoryRetry()
                submit(PostLoginSetupOrchestrator.UserDecision.RETRY_INVENTORY)
            }
        }
        findViewById<Button>(R.id.setup_resolve_ambiguity).setOnClickListener {
            openAndroidSettings()
        }
        findViewById<Button>(R.id.setup_view_diagnostic_report).setOnClickListener {
            // Available while a retry is in flight; the preview freezes this exact snapshot.
            StartupDiagnosticReportDialog.show(
                this,
                StartupDiagnosticReport.capture(applicationContext, model.bootstrapRunning.value == true),
            )
        }
        model.collections.observe(this) {
            render()
            resumeSetupWork()
        }
        model.bootstrapRunning.observe(this) {
            // Emits only for an explicit startup retry (start/finish), never on plain launch.
            // A successful retry may have reconciled a row/registry that was unreadable
            // during onCreate. Refresh its retained work owner before resuming effects.
            if (App.postLoginBootstrapSucceeded) initializeOwnedWork()
            render()
            resumeSetupWork()
        }
        PostLoginStartupChecks.retryStateChanges.observe(this) { version ->
            // Covers runs started by a previous screen; this model's own run settles above.
            if (version <= seenRetryVersion) return@observe
            seenRetryVersion = version
            if (model.bootstrapRunning.value == true) {
                render()
                return@observe
            }
            if (App.postLoginBootstrapSucceeded) initializeOwnedWork()
            render()
            resumeSetupWork()
        }
        model.recoveryRemoval.observe(this) { removal ->
            render()
            if (
                removal == RecoveryRemovalCoordinator.State.Removed &&
                lifecycle.currentState.isAtLeast(androidx.lifecycle.Lifecycle.State.STARTED) &&
                model.consumeRecoveryRemovalRoute()
            ) {
                returnToLogin()
            }
        }
        render()
    }

    private fun initializeOwnedWork() {
        val creationId = accountCreationId ?: return
        val record = registry().get(account.type, account.name)
        val ownsRecovery = AccountCreationRegistry.owns(record, creationId)
        val rowExists = account in accountManager.getAccountsByType(App.accountType)
        val durableState = state()
        when {
            !rowExists && ownsRecovery ->
                model.initializeRecovery(account, creationId)
            rowExists &&
                (durableState == PostLoginSetupState.CREATING ||
                    durableState == PostLoginSetupState.RECOVERY_REQUIRED) &&
                ownsRecovery ->
                model.initializeRecovery(account, creationId)
            exactAccount() != null && (record == null || ownsRecovery) ->
                model.initialize(account)
        }
    }

    override fun onResume() {
        super.onResume()
        render()
        resumeSetupWork()
    }

    /**
     * Unsynced Notes in the overflow, as on the sign-in screen, for an account whose setup cannot finish too, hidden
     * only while there is certainly nothing on this device to show there ([UnsyncedNotesEntry]).
     */
    override fun onCreateOptionsMenu(menu: Menu): Boolean {
        unsyncedNotes.addTo(menu)
        return true
    }

    override fun onOptionsItemSelected(item: MenuItem): Boolean =
        unsyncedNotes.opens(item) || super.onOptionsItemSelected(item)

    private fun submit(decision: PostLoginSetupOrchestrator.UserDecision) {
        model.submitUserDecision(decision)
        resumeSetupWork()
    }

    /** The ViewModel is the single retained serializer; this Activity only supplies one drain. */
    private fun resumeSetupWork() {
        if (safeWorkPausedForTest || missingCreationId || !::account.isInitialized) return
        // decide() returns ShowBootstrapFailure first; skip the account reads that build its input.
        if (!App.postLoginBootstrapSucceeded) {
            render()
            return
        }
        model.resumeSafeWork {
            var keepDraining = true
            var decisions = 0
            while (keepDraining && decisions++ < MAX_SAFE_DECISIONS_PER_DRAIN) {
                if (state() == PostLoginSetupState.ACCOUNT_CREATED && ownership() == PostLoginSetupOrchestrator.Ownership.EXACT) {
                    val generation = accountCreationId ?: return@resumeSafeWork
                    val row = io.silentsuite.sync.ui.ExactAccountIdentity(account.type, account.name, generation)
                    if (!webHomeSetupChoice.ready(row, ::resumeSetupWork)) return@resumeSafeWork
                }
                val input = orchestrationInput()
                val decision = PostLoginSetupOrchestrator.decide(input)
                keepDraining = execute(input, decision)
            }
            render()
        }
    }

    override fun onDestroy() {
        webHomeSetupChoice.close()
        super.onDestroy()
    }

    private fun orchestrationInput(): PostLoginSetupOrchestrator.Input {
        val ownership = ownership()
        return PostLoginSetupOrchestrator.Input(
            state = state(),
            ownership = ownership,
            bootstrapSucceeded = App.postLoginBootstrapSucceeded,
            syncConfiguration = model.syncConfigurationOutcome(),
            inventory = model.inventoryOutcome,
            userDecision = model.pendingUserDecision(),
            permissions = if (App.postLoginBootstrapSucceeded && ownership == PostLoginSetupOrchestrator.Ownership.EXACT) {
                permissionEvidence()
            } else {
                emptyMap()
            },
            initialSyncRequestId =
                if (ownership == PostLoginSetupOrchestrator.Ownership.EXACT) {
                    AccountSettings.initialSyncRequestId(accountManager, account)
                } else {
                    null
                },
        )
    }

    private fun execute(
        input: PostLoginSetupOrchestrator.Input,
        decision: PostLoginSetupOrchestrator.Decision,
    ): Boolean {
        /*
         * Keep state-specific effects together: the pure decision selects the effect, while each
         * branch validates the exact generation immediately before performing it.
         */
        when (input.state) {
            PostLoginSetupState.ACCOUNT_CREATED -> when (decision) {
                PostLoginSetupOrchestrator.Decision.ConfigureAndroidSync -> {
                    if (exactAccount() == null) return true
                    val configured =
                        PostLoginSyncConfigurator.configure(applicationContext, account)
                    if (exactAccount() == null) return true
                    model.recordSyncConfiguration(configured)
                    return true
                }
                is PostLoginSetupOrchestrator.Decision.PersistState ->
                    if (decision.state == PostLoginSetupState.COLLECTIONS) {
                        return write(PostLoginSetupState.COLLECTIONS)
                    }
                else -> Unit
            }
            PostLoginSetupState.COLLECTIONS -> when (decision) {
                PostLoginSetupOrchestrator.Decision.LoadInventory -> {
                    if (exactAccount() == null) return true
                    model.inventoryAndCreate(applicationContext, account, accountCreationId)
                    return false
                }
                is PostLoginSetupOrchestrator.Decision.PersistState ->
                    if (decision.state == PostLoginSetupState.PERMISSIONS) {
                        return write(PostLoginSetupState.PERMISSIONS)
                    }
                else -> Unit
            }
            else -> Unit
        }

        return when (decision) {
            PostLoginSetupOrchestrator.Decision.RequireRecovery -> {
                val creationId = accountCreationId ?: return false
                if (
                    exactAccount() == null ||
                    !AccountCreationRegistry.owns(
                        registry().get(account.type, account.name),
                        creationId,
                    )
                ) {
                    true
                } else {
                    write(PostLoginSetupState.RECOVERY_REQUIRED)
                }
            }
            PostLoginSetupOrchestrator.Decision.ConfigureAndroidSync -> false
            is PostLoginSetupOrchestrator.Decision.PersistState -> write(decision.state)
            PostLoginSetupOrchestrator.Decision.LoadInventory -> {
                if (exactAccount() == null) return true
                model.inventoryAndCreate(applicationContext, account, accountCreationId)
                false
            }
            PostLoginSetupOrchestrator.Decision.ShowBootstrapFailure,
            PostLoginSetupOrchestrator.Decision.WaitForInventory,
            PostLoginSetupOrchestrator.Decision.ShowInventoryRecovery,
            PostLoginSetupOrchestrator.Decision.AwaitIntegrationDecision,
            PostLoginSetupOrchestrator.Decision.ShowSyncConfigurationFailure,
            is PostLoginSetupOrchestrator.Decision.ShowReturnedDenials,
            PostLoginSetupOrchestrator.Decision.AwaitDone,
            PostLoginSetupOrchestrator.Decision.ShowRecovery,
            PostLoginSetupOrchestrator.Decision.ResolveInAndroidSettings -> false
            PostLoginSetupOrchestrator.Decision.IgnoreUserDecision -> {
                model.clearUserDecision()
                true
            }
            is PostLoginSetupOrchestrator.Decision.RequestPermissions -> {
                requestPermissions(decision.integrations)
                false
            }
            is PostLoginSetupOrchestrator.Decision.BeginInitialSync ->
                beginInitialSync(decision.limited)
            PostLoginSetupOrchestrator.Decision.PrepareInitialSyncRequestId ->
                prepareInitialSyncRequestId()
            is PostLoginSetupOrchestrator.Decision.DispatchInitialSync ->
                dispatchInitialSync(decision.requestId)
            is PostLoginSetupOrchestrator.Decision.ClearInitialSyncRequestId -> {
                if (exactAccount() == null) return true
                val durable = state()
                if (
                    durable != PostLoginSetupState.READY &&
                    durable != PostLoginSetupState.COMPLETE
                ) {
                    false
                } else {
                    AccountSettings.clearInitialSyncRequestId(
                        accountManager,
                        account,
                        decision.requestId,
                    ) && exactAccount() != null
                }
            }
            PostLoginSetupOrchestrator.Decision.OpenDashboard -> {
                // Two retry observers may both drain after one success; open the dashboard once.
                if (isFinishing) return false
                val exact = exactAccount() ?: return true
                val creationId = accountCreationId ?: return false
                startActivity(AccountActivity.newHomeIntent(this, exact, creationId))
                if (exactAccount() == null) return false
                finish()
                false
            }
            PostLoginSetupOrchestrator.Decision.ClearOwnedRecordAndReturnToLogin -> {
                model.clearUserDecision()
                beginRecoveryRemoval()
                false
            }
            PostLoginSetupOrchestrator.Decision.ReturnToLogin -> {
                returnToLogin()
                false
            }
            PostLoginSetupOrchestrator.Decision.RemoveIncompleteAccount -> {
                model.clearUserDecision()
                beginRecoveryRemoval()
                false
            }
        }
    }

    private fun beginRecoveryRemoval() {
        val calendar = WebCalendar.get()
        val row = runCatching { calendar.row(account) }.getOrNull()
        if (row != null && row.creationId == accountCreationId && !calendar.allowsRemoval(row)) {
            WebCalendarPrompts.endUse(this, row, onDelete = model::beginRecoveryRemoval)
        } else {
            model.beginRecoveryRemoval()
        }
    }

    private fun beginInitialSync(limited: Boolean): Boolean {
        if (exactAccount() == null) return true
        val marker = if (limited) "true" else null
        if (
            !AccountSettings.writeVerified(
                accountManager,
                account,
                AccountSettings.KEY_LIMITED_INTEGRATIONS,
                marker,
            )
        ) {
            return false
        }
        if (exactAccount() == null) return true
        if (!write(PostLoginSetupState.INITIAL_SYNC)) return false
        model.clearUserDecision()
        return true
    }

    private fun prepareInitialSyncRequestId(): Boolean {
        if (exactAccount() == null) return true
        if (AccountSettings.initialSyncRequestId(accountManager, account) != null) return true
        val requestId = UUID.randomUUID().toString()
        if (exactAccount() == null) return true
        return AccountSettings.writeInitialSyncRequestId(
            accountManager,
            account,
            requestId,
        ) && exactAccount() != null &&
            AccountSettings.initialSyncRequestId(accountManager, account) == requestId
    }

    private fun dispatchInitialSync(requestId: String): Boolean {
        if (exactAccount() == null) return true
        if (AccountSettings.initialSyncRequestId(accountManager, account) != requestId) return true
        try {
            val creationId = accountCreationId ?: return false
            SystemSyncPolicy(applicationContext).reconcile(account, creationId)
            requestSync(applicationContext, account, explicitRequestId = requestId, userInitiated = false)
        } catch (_: Exception) {
            return false
        }
        if (exactAccount() == null) return true
        if (AccountSettings.initialSyncRequestId(accountManager, account) != requestId) return false
        if (!write(PostLoginSetupState.READY)) return false
        if (exactAccount() == null) return true
        return state() == PostLoginSetupState.READY
    }

    private fun requestPermissions(
        integrations: Set<PostLoginSetupOrchestrator.Integration>,
    ) {
        if (model.launchedPermissionIntegrations().isNotEmpty()) return
        val wanted = integrations
            .flatMap(::permissionsFor)
            .distinct()
            .filterNot(::permissionGranted)
        if (wanted.isEmpty()) {
            model.clearUserDecision()
            resumeSetupWork()
            return
        }
        if (exactAccount() == null) return
        model.markPermissionLaunch(integrations)
        try {
            permissionLauncher.launch(wanted.toTypedArray())
        } catch (_: RuntimeException) {
            model.clearPermissionLaunchWithoutResult()
        }
    }

    private fun permissionEvidence(): Map<
        PostLoginSetupOrchestrator.Integration,
        PostLoginSetupOrchestrator.PermissionEvidence
    > {
        model.permissionEvidenceOverrideForTest()?.let { override ->
            return buildMap {
                PostLoginSetupOrchestrator.Integration.values().forEach { integration ->
                    override.getString(integration.name)?.let { encoded ->
                        val evidence = when (encoded) {
                            "UNKNOWN" ->
                                PostLoginSetupOrchestrator.PermissionEvidence
                                    .UNKNOWN_AFTER_LAUNCH_WITHOUT_RESULT
                            else -> runCatching {
                                PostLoginSetupOrchestrator.PermissionEvidence.valueOf(encoded)
                            }.getOrNull()
                        }
                        if (evidence != null) put(integration, evidence)
                    }
                }
                if (override.getBoolean("NO_TASK_PROVIDER", false)) {
                    put(
                        PostLoginSetupOrchestrator.Integration.TASKS,
                        PostLoginSetupOrchestrator.PermissionEvidence.NO_PROVIDER,
                    )
                }
            }
        }

        val returned = model.returnedPermissionEvidence()
        val retrying = model.retryPermissionIntegrations()
        val persistedDenials = AccountSettings.contextualPermissionDenials(
            accountManager,
            account,
        )
        val launched = model.launchedPermissionIntegrations()
        return activeIntegrations().associateWith { integration ->
            val permissions = permissionsFor(integration)
            when {
                integration == PostLoginSetupOrchestrator.Integration.TASKS &&
                    permissions.isEmpty() ->
                    PostLoginSetupOrchestrator.PermissionEvidence.NO_PROVIDER
                permissions.isNotEmpty() && permissions.all(::permissionGranted) ->
                    PostLoginSetupOrchestrator.PermissionEvidence.GRANTED
                integration in retrying ->
                    PostLoginSetupOrchestrator.PermissionEvidence.NEWLY_ELIGIBLE
                returned[integration] != null -> returned.getValue(integration)
                integration.name in persistedDenials && permissions.any {
                    ActivityCompat.shouldShowRequestPermissionRationale(this, it)
                } -> PostLoginSetupOrchestrator.PermissionEvidence.DENIED_CAN_ASK_RETURNED
                integration.name in persistedDenials ->
                    PostLoginSetupOrchestrator.PermissionEvidence.DENIED_BLOCKED_RETURNED
                integration in launched ->
                    PostLoginSetupOrchestrator.PermissionEvidence
                        .UNKNOWN_AFTER_LAUNCH_WITHOUT_RESULT
                else -> PostLoginSetupOrchestrator.PermissionEvidence.NEWLY_ELIGIBLE
            }
        }
    }

    private fun persistReturnedPermissionDenials(
        returned: Map<
            PostLoginSetupOrchestrator.Integration,
            PostLoginSetupOrchestrator.PermissionEvidence
        >,
    ): Boolean {
        if (exactAccount() == null) return false
        val denials = AccountSettings.contextualPermissionDenials(accountManager, account)
            .toMutableSet()
        returned.forEach { (integration, evidence) ->
            if (evidence == PostLoginSetupOrchestrator.PermissionEvidence.GRANTED) {
                denials.remove(integration.name)
            } else {
                denials.add(integration.name)
            }
        }
        if (exactAccount() == null) return false
        if (!AccountSettings.writeContextualPermissionDenials(accountManager, account, denials)) {
            return false
        }
        if (exactAccount() == null) return false
        return AccountSettings.contextualPermissionDenials(accountManager, account) == denials
    }

    private fun activeIntegrations(): Set<PostLoginSetupOrchestrator.Integration> =
        buildSet {
            val modes = SystemSyncPolicy(applicationContext)
            if (Constants.ETEBASE_TYPE_CALENDAR in model.integrationCollectionTypes &&
                modes.allowsIntegration(account, SystemSyncPolicy.Type.CALENDAR)) {
                add(PostLoginSetupOrchestrator.Integration.CALENDAR)
            }
            if (Constants.ETEBASE_TYPE_ADDRESS_BOOK in model.integrationCollectionTypes &&
                modes.allowsIntegration(account, SystemSyncPolicy.Type.CONTACTS)) {
                add(PostLoginSetupOrchestrator.Integration.CONTACTS)
            }
            if (Constants.ETEBASE_TYPE_TASKS in model.integrationCollectionTypes &&
                modes.allowsIntegration(account, SystemSyncPolicy.Type.TASKS)) {
                add(PostLoginSetupOrchestrator.Integration.TASKS)
            }
        }

    private fun permissionsFor(
        integration: PostLoginSetupOrchestrator.Integration,
    ): List<String> = when (integration) {
        PostLoginSetupOrchestrator.Integration.CALENDAR -> ContextualPermissionPlan.CALENDAR
        PostLoginSetupOrchestrator.Integration.CONTACTS -> ContextualPermissionPlan.CONTACTS
        PostLoginSetupOrchestrator.Integration.TASKS ->
            if (SystemSyncPolicy(applicationContext).hasManagedModes(account)) {
                TaskProviderHandling.getWantedTaskSyncProvider(this)?.permissions?.toList().orEmpty()
            } else {
                listOf(ProviderName.OpenTasks, ProviderName.TasksOrg)
                    .filter { LocalTaskList.tasksProviderAvailable(this, it) }
                    .flatMap { it.permissions.toList() }
                    .distinct()
            }
    }

    private fun allPermissionsFor(
        integration: PostLoginSetupOrchestrator.Integration,
    ): List<String> = when (integration) {
        PostLoginSetupOrchestrator.Integration.CALENDAR -> ContextualPermissionPlan.CALENDAR
        PostLoginSetupOrchestrator.Integration.CONTACTS -> ContextualPermissionPlan.CONTACTS
        PostLoginSetupOrchestrator.Integration.TASKS ->
            listOf(ProviderName.OpenTasks, ProviderName.TasksOrg)
                .flatMap { it.permissions.toList() }
                .distinct()
    }

    private fun permissionGranted(permission: String): Boolean =
        ActivityCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED

    private fun ownership(): PostLoginSetupOrchestrator.Ownership {
        val creationId = accountCreationId
            ?: return PostLoginSetupOrchestrator.Ownership.MISSING_GENERATION
        val record = registry().get(account.type, account.name)
        val registryOwns = AccountCreationRegistry.owns(record, creationId)
        val rowExists = account in accountManager.getAccountsByType(App.accountType)
        if (!rowExists) {
            return if (registryOwns) {
                PostLoginSetupOrchestrator.Ownership.OWNED_ROW_MISSING
            } else {
                PostLoginSetupOrchestrator.Ownership.UNOWNED_ROW_MISSING
            }
        }
        if (exactAccount() == null || (record != null && !registryOwns)) {
            return PostLoginSetupOrchestrator.Ownership.GENERATION_MISMATCH
        }
        if (
            (state() == PostLoginSetupState.CREATING ||
                state() == PostLoginSetupState.RECOVERY_REQUIRED) &&
            !registryOwns
        ) {
            return PostLoginSetupOrchestrator.Ownership.GENERATION_MISMATCH
        }
        return PostLoginSetupOrchestrator.Ownership.EXACT
    }

    private fun exactAccount(): Account? =
        ExactAccountRouting.validate(
            account,
            accountCreationId,
            App.accountType,
            accountManager,
        )

    private fun state(): PostLoginSetupState =
        AccountSettings.setupState(
            accountManager,
            account,
            PostLoginSetupMigration.isBootstrapped(this),
        ) ?: PostLoginSetupState.RECOVERY_REQUIRED

    private fun write(next: PostLoginSetupState): Boolean {
        if (exactAccount() == null) return false
        if (!AccountSettings.writeSetupState(accountManager, account, next)) return false
        if (exactAccount() == null) return false
        return state() == next
    }

    private fun render() {
        if (!App.postLoginBootstrapSucceeded) {
            renderBootstrapFailure()
            return
        }
        findViewById<View>(R.id.setup_stepper).visibility = View.VISIBLE
        findViewById<View>(R.id.setup_view_diagnostic_report).visibility = View.GONE
        findViewById<Button>(R.id.setup_retry_inventory).apply {
            setText(R.string.post_login_setup_retry_inventory)
            isEnabled = true
        }
        val current = state()
        val permissions =
            if (::accountManager.isInitialized && ownership() ==
                PostLoginSetupOrchestrator.Ownership.EXACT
            ) {
                permissionEvidence()
            } else {
                emptyMap()
            }
        val condition = presentationCondition(current, permissions)
        val noTaskProvider =
            permissions[PostLoginSetupOrchestrator.Integration.TASKS] ==
                PostLoginSetupOrchestrator.PermissionEvidence.NO_PROVIDER
        val presentation = presentationFor(current, condition)

        findViewById<TextView>(R.id.setup_title).setText(titleResource(presentation.title))
        findViewById<TextView>(R.id.setup_body).text =
            bodyText(presentation.body, integrationsNamedFor(condition, permissions))
        renderSetupStepper(presentation)
        renderIntegrationAccess(permissions)
        findViewById<View>(R.id.setup_integration_details).visibility = visible(
            current == PostLoginSetupState.PERMISSIONS &&
                condition != PostLoginSetupPresentationCondition.INVENTORY_LOADING &&
                condition != PostLoginSetupPresentationCondition.INVENTORY_RECOVERY
        )

        val exact = ownership() == PostLoginSetupOrchestrator.Ownership.EXACT
        val permitsContinue = exact && SetupContinuationPolicy.permits(
            current,
            model.inventoryOutcome,
            SetupContinuationPolicy.Action.Continue,
        )
        val permitsSkip = exact && SetupContinuationPolicy.permits(
            current,
            model.inventoryOutcome,
            SetupContinuationPolicy.Action.SkipIntegrations,
        )
        findViewById<Button>(R.id.setup_continue_limited).setText(
            if (current == PostLoginSetupState.PERMISSIONS && permitsContinue) {
                R.string.post_login_allow_and_continue
            } else {
                R.string.post_login_setup_continue
            }
        )
        findViewById<Button>(R.id.setup_done).visibility =
            visible(exact && current == PostLoginSetupState.READY)
        // The sync overview asks for notification permission right after this step; say why first.
        findViewById<View>(R.id.setup_notification_hint).visibility = visible(
            current == PostLoginSetupState.READY && NotificationUtils.shouldRequestPermission(this)
        )
        findViewById<Button>(R.id.setup_skip_integrations).visibility =
            visible(permitsSkip)
        findViewById<Button>(R.id.setup_continue_limited).visibility = visible(
            exact && (
                (permitsContinue &&
                    condition != PostLoginSetupPresentationCondition.PERMISSION_BLOCKED) ||
                    current == PostLoginSetupState.ACCOUNT_CREATED &&
                    model.syncConfigurationOutcome() ==
                    PostLoginSetupOrchestrator.SyncConfigurationOutcome.FAILED
                )
        )
        findViewById<Button>(R.id.setup_retry_inventory).visibility = visible(
            exact && SetupContinuationPolicy.permits(
                current,
                model.inventoryOutcome,
                SetupContinuationPolicy.Action.RetryInventory,
            )
        )
        val removal = model.recoveryRemoval.value
        findViewById<Button>(R.id.setup_remove_incomplete).visibility = visible(
            current == PostLoginSetupState.RECOVERY_REQUIRED &&
                removal != null &&
                ownership() != PostLoginSetupOrchestrator.Ownership.GENERATION_MISMATCH &&
                ownership() != PostLoginSetupOrchestrator.Ownership.MISSING_GENERATION
        )
        findViewById<Button>(R.id.setup_remove_incomplete).isEnabled =
            removal != RecoveryRemovalCoordinator.State.Pending
        findViewById<Button>(R.id.setup_resolve_ambiguity).visibility = visible(
            ownership() == PostLoginSetupOrchestrator.Ownership.GENERATION_MISMATCH ||
                ownership() == PostLoginSetupOrchestrator.Ownership.MISSING_GENERATION ||
                condition == PostLoginSetupPresentationCondition.PERMISSION_BLOCKED
        )

        val status = findViewById<TextView>(R.id.setup_status)
        status.text = when {
            condition == PostLoginSetupPresentationCondition.SYNC_CONFIGURATION_FAILED ->
                getString(R.string.post_login_setup_sync_retry)
            current == PostLoginSetupState.READY -> readySummary()
            noTaskProvider -> getString(R.string.post_login_no_task_provider)
            else -> ""
        }
        status.setTextColor(ContextCompat.getColor(
            this,
            if (condition == PostLoginSetupPresentationCondition.SYNC_CONFIGURATION_FAILED) {
                R.color.semantic_error
            } else {
                R.color.semantic_warning
            },
        ))
        status.visibility = visible(status.text.isNotEmpty())
        val actionButtons = listOf(
            findViewById<Button>(R.id.setup_continue_limited),
            findViewById<Button>(R.id.setup_skip_integrations),
            findViewById<Button>(R.id.setup_remove_incomplete),
            findViewById<Button>(R.id.setup_retry_inventory),
            findViewById<Button>(R.id.setup_resolve_ambiguity),
            findViewById<Button>(R.id.setup_done),
        )
        findViewById<View>(R.id.setup_action_bar).visibility =
            visible(actionButtons.any { it.visibility == View.VISIBLE })
    }

    /** Startup failure is not incomplete-account recovery: never offer account removal. */
    private fun renderBootstrapFailure() {
        findViewById<TextView>(R.id.setup_title).setText(R.string.post_login_bootstrap_failed_title)
        findViewById<TextView>(R.id.setup_body).setText(R.string.post_login_bootstrap_failed_body)
        listOf(
            R.id.setup_stepper,
            R.id.setup_integration_details,
            R.id.setup_notification_hint,
            R.id.setup_done,
            R.id.setup_continue_limited,
            R.id.setup_skip_integrations,
            R.id.setup_remove_incomplete,
        ).forEach { findViewById<View>(it).visibility = View.GONE }
        val exact = try {
            exactAccount() != null
        } catch (_: RuntimeException) {
            false
        }
        val running = model.bootstrapRunning.value == true || PostLoginStartupChecks.snapshot().retryInFlight
        findViewById<Button>(R.id.setup_retry_inventory).apply {
            setText(R.string.retry)
            visibility = visible(exact)
            // Enabled on first render; disabled only while a startup retry is in flight in this process.
            isEnabled = !running
        }
        findViewById<View>(R.id.setup_resolve_ambiguity).visibility = visible(!exact)
        findViewById<Button>(R.id.setup_view_diagnostic_report).apply {
            visibility = View.VISIBLE
            isEnabled = true
        }
        val feedback = when {
            running -> R.string.post_login_bootstrap_retry_running
            model.startupRetryFeedback == PostLoginSetupViewModel.StartupRetryFeedback.FAILED ->
                R.string.post_login_bootstrap_retry_failed
            model.startupRetryFeedback == PostLoginSetupViewModel.StartupRetryFeedback.NOT_RUN ->
                R.string.post_login_bootstrap_retry_not_run
            else -> null
        }
        findViewById<TextView>(R.id.setup_status).apply {
            if (feedback == null) {
                text = ""
                visibility = View.GONE
            } else {
                setText(feedback)
                setTextColor(ContextCompat.getColor(
                    this@PostLoginSetupActivity,
                    if (running) R.color.semantic_warning else R.color.semantic_error,
                ))
                visibility = View.VISIBLE
            }
        }
        findViewById<View>(R.id.setup_action_bar).visibility = View.VISIBLE
    }

    /** Names the integrations that are missing access when Android denied or blocked them. */
    private fun bodyText(
        body: PostLoginSetupPresentation.Body,
        named: List<PostLoginSetupOrchestrator.Integration>,
    ): CharSequence {
        val plural = when (body) {
            PostLoginSetupPresentation.Body.PERMISSION_DENIED ->
                R.plurals.post_login_permission_denied_named_body
            PostLoginSetupPresentation.Body.PERMISSION_BLOCKED ->
                R.plurals.post_login_permission_blocked_named_body
            else -> null
        }
        if (plural == null || named.isEmpty()) return getString(bodyResource(body))
        val names = named.map { getString(integrationNameResource(it)) }
        val list = when (names.size) {
            1 -> names[0]
            2 -> getString(R.string.post_login_integration_list_two, names[0], names[1])
            else -> getString(
                R.string.post_login_integration_list_three,
                names[0],
                names[1],
                names[2],
            )
        }
        return resources.getQuantityString(plural, names.size, list)
    }

    private fun integrationNameResource(
        integration: PostLoginSetupOrchestrator.Integration,
    ): Int = when (integration) {
        PostLoginSetupOrchestrator.Integration.CALENDAR -> R.string.post_login_integration_calendar
        PostLoginSetupOrchestrator.Integration.CONTACTS -> R.string.post_login_integration_contacts
        PostLoginSetupOrchestrator.Integration.TASKS -> R.string.post_login_integration_tasks
    }

    /** Adds "Allowed" or "Not allowed" under each integration once Android has answered. */
    private fun renderIntegrationAccess(
        permissions: Map<
            PostLoginSetupOrchestrator.Integration,
            PostLoginSetupOrchestrator.PermissionEvidence
        >,
    ) {
        listOf(
            Triple(
                PostLoginSetupOrchestrator.Integration.CALENDAR,
                R.id.setup_calendar_outcome,
                R.string.post_login_calendar_outcome,
            ),
            Triple(
                PostLoginSetupOrchestrator.Integration.CONTACTS,
                R.id.setup_contacts_outcome,
                R.string.post_login_contacts_outcome,
            ),
            Triple(
                PostLoginSetupOrchestrator.Integration.TASKS,
                R.id.setup_tasks_outcome,
                R.string.post_login_tasks_outcome,
            ),
        ).forEach { (integration, viewId, outcome) ->
            val row = findViewById<TextView>(viewId)
            val access = integrationAccessFor(permissions[integration])
            if (access == null) {
                row.setText(outcome)
                return@forEach
            }
            val (label, color) = when (access) {
                IntegrationAccess.ALLOWED ->
                    R.string.post_login_integration_allowed to R.color.semantic_success
                IntegrationAccess.NOT_ALLOWED ->
                    R.string.post_login_integration_not_allowed to R.color.semantic_error
            }
            row.text = SpannableStringBuilder(getString(outcome)).append('\n').append(
                getString(label),
                ForegroundColorSpan(ContextCompat.getColor(this, color)),
                Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
            )
        }
    }

    private fun applySetupActionBarInsets(actionBar: View) =
        actionBar.applySystemBarInsetsAsPadding(top = false)

    private fun renderSetupStepper(presentation: PostLoginSetupPresentation) {
        val stages = listOf(
            PostLoginSetupPresentation.Stage.CONNECT,
            PostLoginSetupPresentation.Stage.PREPARE,
            PostLoginSetupPresentation.Stage.READY,
        )
        val nodes = listOf(
            findViewById<TextView>(R.id.setup_step_connect_node),
            findViewById<TextView>(R.id.setup_step_prepare_node),
            findViewById<TextView>(R.id.setup_step_ready_node),
        )
        val labels = listOf(
            findViewById<TextView>(R.id.setup_stage_connect),
            findViewById<TextView>(R.id.setup_stage_prepare),
            findViewById<TextView>(R.id.setup_stage_ready),
        )
        val labelResources = listOf(
            R.string.post_login_stage_connect,
            R.string.post_login_stage_prepare,
            R.string.post_login_stage_ready,
        )
        val currentIndex = stages.indexOf(presentation.stage)
        val error = presentation.title in setOf(
            PostLoginSetupPresentation.Title.SYNC_CONFIGURATION_FAILED,
            PostLoginSetupPresentation.Title.COLLECTIONS_FAILED,
            PostLoginSetupPresentation.Title.PERMISSION_DENIED,
            PostLoginSetupPresentation.Title.PERMISSION_BLOCKED,
            PostLoginSetupPresentation.Title.REMOVAL_FAILED,
            PostLoginSetupPresentation.Title.AMBIGUOUS,
        )

        nodes.forEachIndexed { index, node ->
            node.setCompoundDrawablesWithIntrinsicBounds(0, 0, 0, 0)
            when {
                index < currentIndex -> {
                    node.setBackgroundResource(R.drawable.bg_setup_step_complete)
                    node.text = ""
                    node.setTextColor(ContextCompat.getColor(this, R.color.semantic_on_primary))
                }
                index == currentIndex && error -> {
                    node.setBackgroundResource(R.drawable.bg_setup_step_error_icon)
                    node.text = ""
                }
                index == currentIndex -> {
                    node.setBackgroundResource(R.drawable.bg_setup_step_current)
                    node.text = (index + 1).toString()
                    node.setTextColor(ContextCompat.getColor(this, R.color.semantic_on_primary))
                }
                else -> {
                    node.setBackgroundResource(R.drawable.bg_setup_step_upcoming)
                    node.text = (index + 1).toString()
                    node.setTextColor(ContextCompat.getColor(this, R.color.semantic_on_surface))
                }
            }
            labels[index].isSelected = index == currentIndex
            labels[index].setTypeface(
                labels[index].typeface,
                if (index <= currentIndex) android.graphics.Typeface.BOLD
                else android.graphics.Typeface.NORMAL,
            )
        }
        findViewById<View>(R.id.setup_step_connector_one).setBackgroundColor(
            ContextCompat.getColor(this, if (currentIndex > 0)
                R.color.semantic_primary else R.color.semantic_outline)
        )
        findViewById<View>(R.id.setup_step_connector_two).setBackgroundColor(
            ContextCompat.getColor(this, if (currentIndex > 1)
                R.color.semantic_primary else R.color.semantic_outline)
        )
        findViewById<View>(R.id.setup_stepper).contentDescription = getString(
            R.string.post_login_stepper_description,
            currentIndex + 1,
            getString(labelResources[currentIndex]),
        )
    }

    internal fun configureSetupStepperForFontScale(fontScale: Float) {
        if (fontScale < 1.5f) return

        val stepper = findViewById<LinearLayout>(R.id.setup_stepper)
        stepper.orientation = LinearLayout.VERTICAL
        stepper.gravity = Gravity.NO_GRAVITY

        val density = resources.displayMetrics.density
        val labelMargin = (12 * density).toInt()
        val connectorMargin = (15 * density).toInt()
        val connectorHeight = (16 * density).toInt()
        val stages = listOf(
            R.id.setup_step_connect_node to R.id.setup_stage_connect,
            R.id.setup_step_prepare_node to R.id.setup_stage_prepare,
            R.id.setup_step_ready_node to R.id.setup_stage_ready,
        )
        stages.forEach { (nodeId, labelId) ->
            val node = findViewById<TextView>(nodeId)
            val label = findViewById<TextView>(labelId)
            val stage = node.parent as LinearLayout
            stage.orientation = LinearLayout.HORIZONTAL
            stage.gravity = Gravity.CENTER_VERTICAL
            stage.layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            )
            node.layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            )
            label.layoutParams = LinearLayout.LayoutParams(
                0,
                LinearLayout.LayoutParams.WRAP_CONTENT,
                1f,
            ).apply { marginStart = labelMargin }
            label.gravity = Gravity.START or Gravity.CENTER_VERTICAL
            label.maxLines = Int.MAX_VALUE
            label.ellipsize = null
        }
        listOf(R.id.setup_step_connector_one, R.id.setup_step_connector_two).forEach { id ->
            findViewById<View>(id).layoutParams = LinearLayout.LayoutParams(
                (2 * density).toInt(),
                connectorHeight,
            ).apply {
                gravity = Gravity.START
                marginStart = connectorMargin
            }
        }
    }

    private fun presentationCondition(
        current: PostLoginSetupState,
        permissions: Map<
            PostLoginSetupOrchestrator.Integration,
            PostLoginSetupOrchestrator.PermissionEvidence
        >,
    ): PostLoginSetupPresentationCondition = when {
        ownership() == PostLoginSetupOrchestrator.Ownership.GENERATION_MISMATCH ||
            ownership() == PostLoginSetupOrchestrator.Ownership.MISSING_GENERATION ->
            PostLoginSetupPresentationCondition.AMBIGUOUS
        current == PostLoginSetupState.ACCOUNT_CREATED &&
            model.syncConfigurationOutcome() ==
            PostLoginSetupOrchestrator.SyncConfigurationOutcome.FAILED ->
            PostLoginSetupPresentationCondition.SYNC_CONFIGURATION_FAILED
        current == PostLoginSetupState.PERMISSIONS &&
            model.inventoryOutcome == PostLoginSetupOrchestrator.InventoryOutcome.LOADING ->
            PostLoginSetupPresentationCondition.INVENTORY_LOADING
        (current == PostLoginSetupState.COLLECTIONS ||
            current == PostLoginSetupState.PERMISSIONS) &&
            model.inventoryOutcome == PostLoginSetupOrchestrator.InventoryOutcome.RECOVERY ->
            PostLoginSetupPresentationCondition.INVENTORY_RECOVERY
        permissions.values.any {
            it == PostLoginSetupOrchestrator.PermissionEvidence.DENIED_BLOCKED_RETURNED
        } -> PostLoginSetupPresentationCondition.PERMISSION_BLOCKED
        permissions.values.any {
            it == PostLoginSetupOrchestrator.PermissionEvidence.DENIED_CAN_ASK_RETURNED
        } -> PostLoginSetupPresentationCondition.PERMISSION_DENIED
        current == PostLoginSetupState.RECOVERY_REQUIRED &&
            model.recoveryRemoval.value == RecoveryRemovalCoordinator.State.Pending ->
            PostLoginSetupPresentationCondition.REMOVAL_PENDING
        current == PostLoginSetupState.RECOVERY_REQUIRED &&
            model.recoveryRemoval.value == RecoveryRemovalCoordinator.State.Failed ->
            PostLoginSetupPresentationCondition.REMOVAL_FAILED
        else -> PostLoginSetupPresentationCondition.DEFAULT
    }

    private fun titleResource(title: PostLoginSetupPresentation.Title): Int = when (title) {
        PostLoginSetupPresentation.Title.CREATING -> R.string.post_login_creating_title
        PostLoginSetupPresentation.Title.ACCOUNT_CREATED ->
            R.string.post_login_account_created_title
        PostLoginSetupPresentation.Title.SYNC_CONFIGURATION_FAILED ->
            R.string.post_login_sync_configuration_failed_title
        PostLoginSetupPresentation.Title.COLLECTIONS -> R.string.post_login_collections_title
        PostLoginSetupPresentation.Title.COLLECTIONS_FAILED ->
            R.string.post_login_collections_failed_title
        PostLoginSetupPresentation.Title.PERMISSIONS_LOADING ->
            R.string.post_login_permissions_loading_title
        PostLoginSetupPresentation.Title.PERMISSIONS -> R.string.post_login_permissions_title
        PostLoginSetupPresentation.Title.INITIAL_SYNC -> R.string.post_login_initial_sync_title
        PostLoginSetupPresentation.Title.READY -> R.string.post_login_ready_title
        PostLoginSetupPresentation.Title.COMPLETE -> R.string.post_login_complete_title
        PostLoginSetupPresentation.Title.PERMISSION_DENIED ->
            R.string.post_login_permission_denied_title
        PostLoginSetupPresentation.Title.PERMISSION_BLOCKED ->
            R.string.post_login_permission_blocked_title
        PostLoginSetupPresentation.Title.REMOVAL_FAILED ->
            R.string.post_login_removal_failed_title
        PostLoginSetupPresentation.Title.AMBIGUOUS -> R.string.post_login_ambiguous_title
    }

    private fun bodyResource(body: PostLoginSetupPresentation.Body): Int = when (body) {
        PostLoginSetupPresentation.Body.CREATING -> R.string.post_login_creating_body
        PostLoginSetupPresentation.Body.ACCOUNT_CREATED ->
            R.string.post_login_account_created_body
        PostLoginSetupPresentation.Body.SYNC_CONFIGURATION_FAILED ->
            R.string.post_login_sync_configuration_failed_body
        PostLoginSetupPresentation.Body.COLLECTIONS -> R.string.post_login_collections_body
        PostLoginSetupPresentation.Body.COLLECTIONS_FAILED ->
            R.string.post_login_collections_failed_body
        PostLoginSetupPresentation.Body.PERMISSIONS_LOADING ->
            R.string.post_login_permissions_loading_body
        PostLoginSetupPresentation.Body.PERMISSIONS -> R.string.post_login_permissions_body
        PostLoginSetupPresentation.Body.PERMISSION_DENIED ->
            R.string.post_login_permission_denied_body
        PostLoginSetupPresentation.Body.PERMISSION_BLOCKED ->
            R.string.post_login_permission_blocked_body
        PostLoginSetupPresentation.Body.INITIAL_SYNC -> R.string.post_login_initial_sync_body
        PostLoginSetupPresentation.Body.READY -> R.string.post_login_ready_body
        PostLoginSetupPresentation.Body.COMPLETE -> R.string.post_login_complete_body
        PostLoginSetupPresentation.Body.RECOVERY -> R.string.post_login_recovery_body
        PostLoginSetupPresentation.Body.REMOVAL_PENDING ->
            R.string.post_login_removal_pending_body
        PostLoginSetupPresentation.Body.REMOVAL_FAILED ->
            R.string.post_login_removal_failed_body
        PostLoginSetupPresentation.Body.AMBIGUOUS -> R.string.post_login_ambiguous_body
    }

    private fun readySummary(): String {
        val limits = mutableListOf<String>()
        if (!android.content.ContentResolver.getMasterSyncAutomatically()) {
            limits += getString(R.string.post_login_setup_limit_master_sync)
        }
        val qualifying = model.integrationCollectionTypes
        if (
            Constants.ETEBASE_TYPE_CALENDAR in qualifying &&
            !permissionGranted(android.Manifest.permission.READ_CALENDAR)
        ) {
            limits += getString(R.string.post_login_setup_limit_calendar)
        }
        if (
            Constants.ETEBASE_TYPE_ADDRESS_BOOK in qualifying &&
            !permissionGranted(android.Manifest.permission.READ_CONTACTS)
        ) {
            limits += getString(R.string.post_login_setup_limit_contacts)
        }
        if (
            Constants.ETEBASE_TYPE_TASKS in qualifying &&
            listOf(ProviderName.OpenTasks, ProviderName.TasksOrg).none {
                LocalTaskList.tasksProviderAvailable(this, it)
            }
        ) {
            limits += getString(R.string.post_login_setup_limit_tasks)
        }
        if (!ConnectivityPolicy.isConnected(this)) {
            limits += getString(R.string.post_login_setup_limit_offline)
        }
        return limits.joinToString(" ")
    }

    private fun openAndroidSettings() {
        if (ownership() == PostLoginSetupOrchestrator.Ownership.EXACT) {
            if (exactAccount() == null) return
            startActivity(
                Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:$packageName"),
                )
            )
        } else {
            startActivity(Intent(Settings.ACTION_SYNC_SETTINGS))
        }
    }

    private fun returnToLogin() {
        startActivity(
            Intent(this, LoginActivity::class.java).addFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK
            )
        )
        finish()
    }

    private fun registry(): AccountCreationRegistry =
        AccountCreationRegistry.open(applicationContext)

    private fun visible(visible: Boolean): Int = if (visible) View.VISIBLE else View.GONE

    companion object {
        private const val EXTRA_ACCOUNT = "post_login_setup_account"
        private const val EXTRA_CREATION_ID = "post_login_setup_creation_id"
        private const val MAX_SAFE_DECISIONS_PER_DRAIN = 24
        @JvmField internal var safeWorkPausedForTest = false

        fun newIntent(context: Context, account: Account, creationId: String?) =
            Intent(context, PostLoginSetupActivity::class.java)
                .putExtra(EXTRA_ACCOUNT, account)
                .putExtra(EXTRA_CREATION_ID, creationId)
    }
}
