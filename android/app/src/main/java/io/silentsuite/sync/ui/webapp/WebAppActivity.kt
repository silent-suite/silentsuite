/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.accounts.AccountManager
import android.accounts.OnAccountsUpdateListener
import android.Manifest
import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.res.AssetManager
import android.graphics.Bitmap
import android.net.Uri
import android.os.Bundle
import android.view.Gravity
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.ServiceWorkerClient
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.ActivityResultRegistry
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.VisibleForTesting
import androidx.appcompat.app.AppCompatDelegate
import androidx.core.app.LocaleManagerCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import androidx.lifecycle.lifecycleScope
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.BuildConfig
import io.silentsuite.sync.R
import io.silentsuite.sync.ui.AccountActivity
import io.silentsuite.sync.ui.BaseActivity
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.NotificationPermissionFlow
import io.silentsuite.sync.ui.PermissionsActivity
import io.silentsuite.sync.ui.setup.PostLoginSetupMigration
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import io.silentsuite.sync.utils.NotificationUtils
import java.io.ByteArrayInputStream
import java.io.InputStream
import java.io.SequenceInputStream

/**
 * Shows the web app's login and calendar pages from files packaged into the app.
 *
 * The pages are answered locally under the hosted web app's address, because
 * the sync server accepts browser requests from that address only; direct
 * requests to that origin are handled locally. The Settings channel requires a local
 * document and an exact account row. The view signs in separately, and native
 * sync, reminders and widgets do not depend on it.
 * Its stored data lives in a web storage profile of its own, one per Android
 * account (see [WebAppAccountBinding]). Hosted accounts only.
 *
 * The debug alias accepts the same account name, type and creation ID as [newIntent].
 */
class WebAppActivity : BaseActivity() {
    private var webView: WebView? = null
    private var boundRow: ExactAccountIdentity? = null
    private var boundProfile: String? = null
    private var listeningForAccounts = false
    private var settingsChannel: WebSettingsChannel? = null
    private var permissionFlow: NotificationPermissionFlow? = null
    private var homeStatus: WebHomeStatus? = null
    private val isInternalEntry get() = intent.component?.className == WebAppActivity::class.java.name
    private val isHome get() = isInternalEntry && intent.getBooleanExtra(EXTRA_HOME, false)
    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(), notificationRegistryForTesting ?: activityResultRegistry,
    ) {
        permissionFlow?.onNotificationResult()?.let(::dispatchPermission)
    }
    private val accountsListener = OnAccountsUpdateListener { closeUnlessStillBound() }

    /** The web view on screen, or null while a message is shown instead. Read by tests only. */
    @get:VisibleForTesting
    internal val webViewForTesting: WebView? get() = webView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val calendar = WebCalendar.get()
        if (!isHome && !calendar.canOpenInBuild()) return showMessage(R.string.web_calendar_missing_bundle)
        val name = intent.getStringExtra(EXTRA_ACCOUNT)
        val type = intent.getStringExtra(EXTRA_ACCOUNT_TYPE)
        val creationId = intent.getStringExtra(EXTRA_CREATION_ID)
        if (name.isNullOrBlank() || type.isNullOrBlank() || creationId.isNullOrBlank()) {
            finish()
            return
        }
        val row = ExactAccountIdentity(type, name, creationId)
        if (isHome && !WebHome.canOpen(this, row)) return openNativeDashboard(row, leaveWeb = true)
        val bundle = calendar.bundle() ?: return if (isHome) openNativeDashboard(row, leaveWeb = true)
            else showMessage(R.string.web_calendar_missing_bundle)
        when (calendar.availability(row, bundle)) {
            WebCalendar.Availability.AVAILABLE -> Unit
            WebCalendar.Availability.BUILD_DISABLED, WebCalendar.Availability.MISSING_BUNDLE ->
                return showMessage(R.string.web_calendar_missing_bundle)
            WebCalendar.Availability.UNSUPPORTED_WEBVIEW -> return showMessage(R.string.web_calendar_unsupported_webview)
            WebCalendar.Availability.HOSTED_ACCOUNT_REQUIRED -> return showMessage(R.string.web_calendar_needs_hosted_account)
            WebCalendar.Availability.UNAVAILABLE -> return finish()
        }
        val profile = calendar.enabledProfile(row, bundle) ?: return if (isHome)
            openNativeDashboard(row, leaveWeb = true) else finish()
        if (isInternalEntry && !calendar.claimView(profile.name, this)) {
            finish()
            return
        }
        boundRow = row
        boundProfile = profile.name
        // Saved history belongs to this profile and to the exact row that saved it.
        val history = savedInstanceState?.takeIf {
            it.getString(STATE_PROFILE) == profile.name && it.getString(EXTRA_CREATION_ID) == row.creationId
        }
        showWebView(bundle, row, profile.name, history)
        if (webView == null || isFinishing) return
        AccountManager.get(this).addOnAccountsUpdatedListener(accountsListener, null, false, arrayOf(App.accountType))
        listeningForAccounts = true
        if (isHome) {
            permissionFlow = NotificationPermissionFlow(
                savedInstanceState?.getBoolean(STATE_NOTIFICATION_PENDING) == true,
                savedInstanceState?.getBoolean(STATE_RUNTIME_STARTED) == true,
            ).also {
                dispatchPermission(it.start(notificationDueForTesting ?: NotificationUtils.shouldRequestPermission(this)))
            }
        }
    }

    override fun onResume() {
        super.onResume()
        closeUnlessStillBound()
        settingsChannel?.resume()
        homeStatus?.refresh()
    }

    /**
     * Closes the screen when its account was removed, or removed and added
     * again. Runs on every resume and whenever the app's accounts change.
     */
    private fun closeUnlessStillBound() {
        val row = boundRow ?: return
        if (WebCalendar.get().enabledProfile(row)?.name != boundProfile || (isHome && !WebHome.canOpen(this, row))) {
            if (isHome) openNativeDashboard(row, leaveWeb = true) else closeProfile()
        }
    }

    override fun onPause() {
        settingsChannel?.pause()
        // The web view writes cookies to disk only now and then. Without this, a
        // sign-in refreshed just before the app is killed is lost and the next
        // start cannot restore the session.
        val view = webView
        if (view != null && WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
            WebViewCompat.getProfile(view).cookieManager.flush()
        }
        super.onPause()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putBoolean(STATE_NOTIFICATION_PENDING, permissionFlow?.notificationRequestPending == true)
        outState.putBoolean(STATE_RUNTIME_STARTED, permissionFlow?.runtimePermissionFlowStarted == true)
        val view = webView ?: return
        view.saveState(outState)
        outState.putString(STATE_PROFILE, boundProfile)
        outState.putString(EXTRA_CREATION_ID, boundRow?.creationId)
    }

    override fun onDestroy() {
        if (listeningForAccounts) AccountManager.get(this).removeOnAccountsUpdatedListener(accountsListener)
        destroyWebView()
        super.onDestroy()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun showWebView(bundle: WebAppBundle, row: ExactAccountIdentity, profile: String, savedInstanceState: Bundle?) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE))
            return unsupportedWebView(row)
        val policy = WebAppRequestPolicy(bundle.origin, bundle.connectOrigins, bundle.paths)
        val view = WebView(this)
        // Must happen before the view does anything else.
        try {
            WebViewCompat.setProfile(view, profile)
            WebViewCompat.getProfile(view).serviceWorkerController.setServiceWorkerClient(object : ServiceWorkerClient() {
                // The bundle registers no service worker; one that appears anyway gets nothing.
                override fun shouldInterceptRequest(request: WebResourceRequest) = blocked()
            })
        } catch (_: RuntimeException) {
            view.destroy()
            return unsupportedWebView(row)
        }

        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportMultipleWindows(false)
            javaScriptCanOpenWindowsAutomatically = false
            setGeolocationEnabled(false)
            // The person signs in with the web app's own form; the view offers to save nothing.
            saveFormData = false
        }
        val channel = try {
            if (isInternalEntry && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
                WebSettingsChannel(view, bundle, row, currentRow = {
                    resultIsStillBound(view, bundle, row, profile)
                }, actions = WebSettingsActions(this, profile)).also { it.register(lifecycleScope) }
            } else null
        } catch (_: RuntimeException) {
            view.destroy()
            return unsupportedWebView(row)
        }
        if (isHome && channel == null) {
            view.destroy()
            return unsupportedWebView(row)
        }
        settingsChannel = channel
        // Read the preferred language before Android falls back to matching native resources.
        val preferredLanguage = AppCompatDelegate.getApplicationLocales()[0]
            ?: LocaleManagerCompat.getSystemLocales(this)[0]
        val webLanguage = when (preferredLanguage?.language) {
            "de" -> "de"
            "it" -> "it"
            else -> "en"
        }

        // A comment preserves the exported HTML and its CSP script hashes.
        val languageMarker = "<!--android-web-language:$webLanguage-->".toByteArray()

        view.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                val load = if (request.isForMainFrame) channel?.startMainRequest() else null
                val decision = policy.request(request.url.toString(), request.method, request.isForMainFrame)
                if (BuildConfig.DEBUG)
                    requestObserverForTesting?.invoke(request.url, decision == WebAppRequestPolicy.Request.Network)
                return when (decision) {
                    is WebAppRequestPolicy.Request.Bundled -> bundled(bundle, decision.path, 200, "OK") { stream ->
                        if (!request.isForMainFrame || request.isRedirect ||
                            bundle.file(decision.path)?.contentType != "text/html") return@bundled stream
                        val document = if (channel != null && load != null)
                            channel.markAssetResponse(load, decision.path, stream)
                        else stream
                        SequenceInputStream(ByteArrayInputStream(languageMarker), document)
                    }
                    WebAppRequestPolicy.Request.NotFound -> bundled(bundle, bundle.notFoundPath, 404, "Not Found") { stream ->
                        if (request.isForMainFrame)
                            SequenceInputStream(ByteArrayInputStream(languageMarker), stream)
                        else stream
                    }
                    WebAppRequestPolicy.Request.MethodNotAllowed -> empty(405, "Method Not Allowed")
                    WebAppRequestPolicy.Request.Network -> null
                    WebAppRequestPolicy.Request.Blocked -> blocked()
                }
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (!request.isForMainFrame) return true
                if (request.isRedirect) {
                    channel?.navigationRefused()
                    return true
                }
                when (policy.navigation(request.url.toString(), request.hasGesture(), request.isRedirect)) {
                    WebAppRequestPolicy.Navigation.IN_APP -> return false
                    WebAppRequestPolicy.Navigation.EXTERNAL_BROWSER -> openInBrowser(request.url)
                    WebAppRequestPolicy.Navigation.BLOCKED -> Unit
                }
                return true
            }

            override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                channel?.navigationStarted()
            }

            override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
                channel?.locationChanged(url)
            }

            override fun onPageCommitVisible(view: WebView, url: String) {
                channel?.pageCommitted(url)
            }

            override fun onPageFinished(view: WebView, url: String) {
                channel?.pageFinished(url)
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) channel?.navigationRefused()
            }

            override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, errorResponse: WebResourceResponse) {
                if (request.isForMainFrame) channel?.navigationRefused()
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                // The view cannot be used again; close the screen instead of crashing the app.
                if (isInternalEntry) openNativeDashboard(row, leaveWeb = true) else closeProfile()
                return true
            }
        }
        // The default client denies every permission request, file chooser and new window.
        view.webChromeClient = WebChromeClient()

        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            if (isInternalEntry) {
                val fallback = Button(this@WebAppActivity).apply {
                    setText(R.string.web_home_dashboard)
                    setOnClickListener { openNativeDashboard(row, leaveWeb = false) }
                }
                addView(fallback)
                if (isHome) homeStatus = WebHomeStatus(this@WebAppActivity, row, this)
            }
            addView(view, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        }
        ViewCompat.setOnApplyWindowInsetsListener(container) { v, insets ->
            // BaseActivity pads the content for the system bars; the keyboard is left to this view.
            val keyboard = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars()).bottom
            v.setPadding(0, 0, 0, (keyboard - bars).coerceAtLeast(0))
            insets
        }
        setContentView(container)
        webView = view
        if (!isInternalEntry) WebCalendar.get().attachView(profile, this)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (view.canGoBack()) {
                    view.goBack()
                } else {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                }
            }
        })

        if (savedInstanceState == null || view.restoreState(savedInstanceState) == null) {
            // The fragment tells the login page which account this view belongs to.
            view.loadUrl(bundle.originUrl + bundle.startPath + "#android-account=" + Uri.encode(row.name))
        }
    }

    private fun resultIsStillBound(view: WebView, bundle: WebAppBundle, row: ExactAccountIdentity, profile: String): Boolean =
        runCatching {
            webView === view && !isFinishing && !isDestroyed && App.postLoginBootstrapSucceeded &&
                WebCalendar.get().enabledProfile(row, bundle)?.name == profile &&
                AccountSettings.setupState(AccountManager.get(this), Account(row.name, row.type),
                    PostLoginSetupMigration.isBootstrapped(this)) == PostLoginSetupState.COMPLETE
        }.getOrDefault(false)

    private fun bundled(
        bundle: WebAppBundle, path: String, status: Int, reason: String,
        decorate: (InputStream) -> InputStream = { it },
    ): WebResourceResponse {
        val file = bundle.file(path) ?: return empty(404, "Not Found")
        val headers = HashMap<String, String>()
        headers["X-Content-Type-Options"] = "nosniff"
        headers["Referrer-Policy"] = "no-referrer"
        headers["Cache-Control"] = "no-store"
        file.contentSecurityPolicy?.let { headers["Content-Security-Policy"] = it }
        val stream = try { bundle.open(file) } catch (_: Exception) { return empty(404, "Not Found") }
        return WebResourceResponse(file.contentType, if (isText(file.contentType)) "utf-8" else null, status, reason, headers, decorate(stream))
    }

    private fun isText(contentType: String) =
        contentType.startsWith("text/") || contentType == "application/json" || contentType == "image/svg+xml"

    private fun blocked() = empty(403, "Forbidden")

    private fun empty(status: Int, reason: String) = WebResourceResponse(
        "text/plain", "utf-8", status, reason,
        mapOf("Content-Security-Policy" to "default-src 'none'", "Cache-Control" to "no-store"),
        ByteArrayInputStream(ByteArray(0)),
    )

    private fun openInBrowser(uri: Uri) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (_: ActivityNotFoundException) {
            // No browser: the link simply does not open.
        }
    }

    private fun destroyWebView() {
        boundProfile?.let { WebCalendar.get().detachView(it, this) }
        val view = webView ?: return
        webView = null
        settingsChannel?.close()
        settingsChannel = null
        (view.parent as? ViewGroup)?.removeView(view)
        view.destroy()
    }

    private fun unsupportedWebView(row: ExactAccountIdentity) {
        if (isHome) openNativeDashboard(row, leaveWeb = true)
        else showMessage(R.string.web_calendar_unsupported_webview)
    }

    internal fun openNativeDashboard(row: ExactAccountIdentity, leaveWeb: Boolean) {
        startActivity(AccountActivity.newIntent(this, Account(row.name, row.type), row.creationId))
        if (leaveWeb) closeProfile()
    }

    internal fun hasBundledNotes(): Boolean =
        WebCalendar.get().bundle()?.file("/notes/")?.contentType == "text/html"

    internal fun isInternalView() = isInternalEntry && !isFinishing && !isDestroyed

    internal fun matchesBoundRow(row: ExactAccountIdentity) =
        boundRow == row && webView != null && !isFinishing && !isDestroyed &&
            WebCalendar.get().current(row) && WebCalendar.get().enabledProfile(row)?.name == boundProfile

    private fun dispatchPermission(action: NotificationPermissionFlow.Action) {
        val row = boundRow ?: return
        val account = Account(row.name, row.type)
        if (!WebHome.canOpen(this, row)) return
        when (action) {
            NotificationPermissionFlow.Action.LAUNCH_NOTIFICATION_REQUEST -> {
                NotificationUtils.markPermissionRequested(this)
                if (WebHome.canOpen(this, row)) notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
            NotificationPermissionFlow.Action.CONTINUE_RUNTIME_PERMISSIONS ->
                if (!AccountSettings.limitedIntegrations(AccountManager.get(this), account))
                    PermissionsActivity.requestForAccount(this, account, row.creationId)
            NotificationPermissionFlow.Action.NONE, NotificationPermissionFlow.Action.WAIT_FOR_NOTIFICATION_RESULT -> Unit
        }
    }

    internal fun closeProfile() {
        boundRow = null
        destroyWebView()
        finish()
    }

    private fun showMessage(message: Int) {
        val text = TextView(this)
        text.setText(message)
        text.gravity = Gravity.CENTER
        val padding = (24 * resources.displayMetrics.density).toInt()
        text.setPadding(padding, padding, padding, padding)
        setContentView(text)
    }

    companion object {
        private const val EXTRA_ACCOUNT = "account"
        private const val EXTRA_ACCOUNT_TYPE = "accountType"
        private const val EXTRA_CREATION_ID = "creationId"
        private const val STATE_PROFILE = "webapp.profile"
        private const val EXTRA_HOME = "webapp.home"
        private const val STATE_NOTIFICATION_PENDING = "webapp.notification_pending"
        private const val STATE_RUNTIME_STARTED = "webapp.runtime_started"

        internal fun newIntent(context: Context, account: Account, creationId: String?): Intent =
            Intent(context, WebAppActivity::class.java)
                .putExtra(EXTRA_ACCOUNT, account.name)
                .putExtra(EXTRA_ACCOUNT_TYPE, account.type)
                .putExtra(EXTRA_CREATION_ID, creationId)

        internal fun homeIntent(context: Context, account: Account, creationId: String): Intent =
            newIntent(context, account, creationId).putExtra(EXTRA_HOME, true)

        @Volatile
        internal var notificationRegistryForTesting: ActivityResultRegistry? = null
            set(value) {
                check(BuildConfig.DEBUG)
                field = value
            }

        @Volatile
        internal var notificationDueForTesting: Boolean? = null
            set(value) {
                check(BuildConfig.DEBUG)
                field = value
            }

        /** Instrumentation seam: tests load a small fixture bundle from their own APK. Null everywhere else. */
        @VisibleForTesting
        @Volatile
        internal var assetsOverride: AssetManager? = null
            set(value) {
                check(BuildConfig.DEBUG)
                field = value
            }

        @VisibleForTesting
        @Volatile
        internal var requestObserverForTesting: ((Uri, Boolean) -> Unit)? = null
            set(value) {
                check(BuildConfig.DEBUG)
                field = value
            }
    }
}
