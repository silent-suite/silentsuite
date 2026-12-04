/*
 * Copyright © 2013 – 2015 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */
package io.silentsuite.sync.ui.setup

import android.content.Context
import com.etebase.client.Account
import com.etebase.client.exceptions.UnauthorizedException
import io.silentsuite.sync.Constants
import io.silentsuite.sync.EtebaseClientCertificates
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.log.Logger
import java.io.IOException
import java.net.URI
import java.util.concurrent.atomic.AtomicReference

class BaseConfigurationFinder(protected val context: Context, protected val credentials: LoginCredentials) {

    fun findInitialConfiguration(): Configuration {
        var exception: Throwable? = null

        val uri = credentials.uri ?: URI(Constants.etebaseServiceUrl)

        var etebaseSession: String? = null
        HttpClient.Builder(context).build().use { httpClient ->
            // The SDK can flatten OkHttp exceptions into its own connection error.
            // Capture only a classified TLS alert, scoped to this login attempt.
            val tlsFailure = AtomicReference<LoginFailureMessagePolicy.Message?>()
            val loginHttp = httpClient.okHttpClient.newBuilder().addInterceptor { chain ->
                try {
                    chain.proceed(chain.request())
                } catch (error: IOException) {
                    LoginFailureMessagePolicy.clientCertificateAlert(error)?.let(tlsFailure::set)
                    throw error
                }
            }.build()
            try {
                val client = EtebaseClientCertificates.client(context, loginHttp, uri.toString())
                val etebase = Account.login(client, credentials.userName, credentials.password)
                etebaseSession = etebase.save(null)
            } catch (e: java.lang.Exception) {
                Logger.log.warning("Configuration lookup failed: ${e.javaClass.name}")
                exception = if (e is UnauthorizedException) e
                else tlsFailure.get()?.let { LoginFailureMessagePolicy.ClientCertificateFailure(it) } ?: e
            }
        }

        return Configuration(
                uri,
                credentials.userName,
                etebaseSession,
                exception
        )
    }

    // data classes

    class Configuration
    // We have to use URI here because HttpUrl is not serializable!

    (val url: URI?, val userName: String, val etebaseSession: String?, var error: Throwable?) {
        val isFailed: Boolean
            get() = this.error != null

        override fun toString(): String {
            return "BaseConfigurationFinder.Configuration(urlConfigured=" + (this.url != null) + ", userNameConfigured=" + this.userName.isNotEmpty() + ", error=" + this.error?.javaClass?.name + ", failed=" + this.isFailed + ")"
        }
    }

}
