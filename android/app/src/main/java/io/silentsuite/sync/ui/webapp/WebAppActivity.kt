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
import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.res.AssetManager
import android.net.Uri
import android.os.Bundle
import android.view.Gravity
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.ServiceWorkerClient
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.annotation.VisibleForTesting
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.Constants
import io.silentsuite.sync.R
import io.silentsuite.sync.ui.BaseActivity
import io.silentsuite.sync.ui.setup.ExactAccountRouting
import java.io.ByteArrayInputStream

/**
 * Shows the web app's login and calendar pages from files packaged into the app.
 *
 * The pages are answered locally under the hosted web app's address, because
 * the sync server accepts browser requests from that address only; nothing is
 * ever fetched from that address. The view has no bridge to the app: it signs
 * in separately, and native sync, reminders and widgets do not depend on it.
 * Its stored data lives in a web storage profile of its own, one per Android
 * account (see [WebAppAccountBinding]). Hosted accounts only.
 *
 * The debug alias accepts the same account name, type and creation ID as [newIntent].
 */
class WebAppActivity : BaseActivity() {
    private var webView: WebView? = null
    private var boundAccount: Account? = null
    private var boundCreationId: String? = null
    private var boundProfile: String? = null
    private var listeningForAccounts = false
    private val accountsListener = OnAccountsUpdateListener { closeUnlessStillBound() }

    /** Where the bundle is read from: the app's own files, unless a test put its fixture in place. */
    private val bundleAssets: AssetManager get() = assetsOverride ?: assets

    /** The web view on screen, or null while a message is shown instead. Read by tests only. */
    @get:VisibleForTesting
    internal val webViewForTesting: WebView? get() = webView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val bundle = WebAppBundle.load(bundleAssets) ?: return showMessage(R.string.web_calendar_missing_bundle)
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
            return showMessage(R.string.web_calendar_unsupported_webview)
        }
        val name = intent.getStringExtra(EXTRA_ACCOUNT)
        val type = intent.getStringExtra(EXTRA_ACCOUNT_TYPE)
        val creationId = intent.getStringExtra(EXTRA_CREATION_ID)
        val requested = if (!name.isNullOrBlank() && !type.isNullOrBlank()) Account(name, type) else null
        val account = ExactAccountRouting.validate(requested, creationId, App.accountType, AccountManager.get(this))
        val profile = account?.takeIf { isHosted(it, bundle) }?.let {
            WebAppAccountBinding.profileName(it.type, it.name, creationId)
        }
        if (account == null || profile == null) {
            // A refused launch changes nothing, stored web data included.
            return showMessage(R.string.web_calendar_needs_hosted_account)
        }
        boundAccount = account
        boundCreationId = creationId
        boundProfile = profile
        // Saved history belongs to the profile it was made in; for any other account it is dropped.
        val history = savedInstanceState?.takeIf { it.getString(STATE_PROFILE) == profile }
        showWebView(bundle, account, profile, history)
        AccountManager.get(this).addOnAccountsUpdatedListener(accountsListener, null, false, arrayOf(App.accountType))
        listeningForAccounts = true
    }

    override fun onResume() {
        super.onResume()
        closeUnlessStillBound()
    }

    /**
     * Closes the screen when its account was removed, or removed and added
     * again. Runs on every resume and whenever the app's accounts change.
     */
    private fun closeUnlessStillBound() {
        val account = boundAccount ?: return
        val bundle = WebAppBundle.load(bundleAssets)
        val stillBound = bundle != null &&
            ExactAccountRouting.validate(account, boundCreationId, App.accountType, AccountManager.get(this)) != null &&
            isHosted(account, bundle)
        if (!stillBound) {
            boundAccount = null
            destroyWebView()
            finish()
        }
    }

    override fun onPause() {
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
        val view = webView ?: return
        view.saveState(outState)
        outState.putString(STATE_PROFILE, boundProfile)
    }

    override fun onDestroy() {
        if (listeningForAccounts) AccountManager.get(this).removeOnAccountsUpdatedListener(accountsListener)
        destroyWebView()
        super.onDestroy()
    }

    /** Whether the account syncs with the hosted service the bundle talks to. */
    private fun isHosted(account: Account, bundle: WebAppBundle): Boolean {
        val server = AccountManager.get(this).getUserData(account, AccountSettings.KEY_URI)
        return WebAppAccountBinding.isHostedAccount(server, Constants.etebaseServiceUrl, bundle.syncServerOrigin)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun showWebView(bundle: WebAppBundle, account: Account, profile: String, savedInstanceState: Bundle?) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) return
        val policy = WebAppRequestPolicy(bundle.origin, bundle.connectOrigins, bundle.paths)
        val view = WebView(this)
        // Must happen before the view does anything else.
        ProfileStore.getInstance().getOrCreateProfile(profile)
        WebViewCompat.setProfile(view, profile)
        WebViewCompat.getProfile(view).serviceWorkerController.setServiceWorkerClient(object : ServiceWorkerClient() {
            // The bundle registers no service worker; one that appears anyway gets nothing.
            override fun shouldInterceptRequest(request: WebResourceRequest) = blocked()
        })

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
        view.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                when (val decision = policy.request(request.url.toString(), request.method, request.isForMainFrame)) {
                    is WebAppRequestPolicy.Request.Bundled -> bundled(bundle, decision.path, 200, "OK")
                    WebAppRequestPolicy.Request.NotFound -> bundled(bundle, bundle.notFoundPath, 404, "Not Found")
                    WebAppRequestPolicy.Request.MethodNotAllowed -> empty(405, "Method Not Allowed")
                    WebAppRequestPolicy.Request.Network -> null
                    WebAppRequestPolicy.Request.Blocked -> blocked()
                }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (!request.isForMainFrame) return true
                when (policy.navigation(request.url.toString(), request.hasGesture(), request.isRedirect)) {
                    WebAppRequestPolicy.Navigation.IN_APP -> return false
                    WebAppRequestPolicy.Navigation.EXTERNAL_BROWSER -> openInBrowser(request.url)
                    WebAppRequestPolicy.Navigation.BLOCKED -> Unit
                }
                return true
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                // The view cannot be used again; close the screen instead of crashing the app.
                destroyWebView()
                finish()
                return true
            }
        }
        // The default client denies every permission request, file chooser and new window.
        view.webChromeClient = WebChromeClient()

        val container = FrameLayout(this)
        container.addView(view, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        ViewCompat.setOnApplyWindowInsetsListener(container) { v, insets ->
            // BaseActivity pads the content for the system bars; the keyboard is left to this view.
            val keyboard = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars()).bottom
            v.setPadding(0, 0, 0, (keyboard - bars).coerceAtLeast(0))
            insets
        }
        setContentView(container)
        webView = view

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
            view.loadUrl(bundle.originUrl + bundle.startPath + "#android-account=" + Uri.encode(account.name))
        }
    }

    private fun bundled(bundle: WebAppBundle, path: String, status: Int, reason: String): WebResourceResponse {
        val file = bundle.file(path) ?: return empty(404, "Not Found")
        val headers = HashMap<String, String>()
        headers["X-Content-Type-Options"] = "nosniff"
        headers["Referrer-Policy"] = "no-referrer"
        headers["Cache-Control"] = "no-store"
        file.contentSecurityPolicy?.let { headers["Content-Security-Policy"] = it }
        val stream = try { bundle.open(file) } catch (_: Exception) { return empty(404, "Not Found") }
        return WebResourceResponse(file.contentType, if (isText(file.contentType)) "utf-8" else null, status, reason, headers, stream)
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
        val view = webView ?: return
        webView = null
        (view.parent as? ViewGroup)?.removeView(view)
        view.destroy()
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

        internal fun newIntent(context: Context, account: Account, creationId: String?): Intent =
            Intent(context, WebAppActivity::class.java)
                .putExtra(EXTRA_ACCOUNT, account.name)
                .putExtra(EXTRA_ACCOUNT_TYPE, account.type)
                .putExtra(EXTRA_CREATION_ID, creationId)

        /** Instrumentation seam: tests load a small fixture bundle from their own APK. Null everywhere else. */
        @VisibleForTesting
        @Volatile
        internal var assetsOverride: AssetManager? = null
    }
}
