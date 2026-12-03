package io.silentsuite.sync

import android.content.Context
import android.security.KeyChain
import com.etebase.client.Client
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Protocol
import java.io.IOException
import java.net.Socket
import java.security.Principal
import javax.net.ssl.SSLContext
import javax.net.ssl.X509ExtendedKeyManager

internal object EtebaseClientCertificates {
    fun origin(url: HttpUrl): HttpUrl? =
        url.takeIf { it.isHttps && it.username.isEmpty() && it.password.isEmpty() }
            ?.newBuilder()?.encodedPath("/")?.query(null)?.fragment(null)?.build()

    private fun preferences(context: Context) =
        context.getSharedPreferences("etebase_client_certificates", Context.MODE_PRIVATE)

    fun alias(context: Context, origin: HttpUrl): String? =
        preferences(context).getString(origin.toString(), null)

    fun setAlias(context: Context, origin: HttpUrl, alias: String?) {
        preferences(context).edit().putString(origin.toString(), alias).apply()
    }

    fun client(context: Context, http: OkHttpClient, serverUrl: String?): Client {
        val serverOrigin = serverUrl?.toHttpUrlOrNull()?.let(::origin)
        val alias = serverOrigin?.let { alias(context, it) }
        if (serverOrigin == null || alias == null)
            return Client.create(http, serverUrl)

        val appContext = context.applicationContext
        val trustManager = requireNotNull(http.x509TrustManager)
        val keyManager = object : X509ExtendedKeyManager() {
            // The TLS handshake runs off the UI thread. Keep KeyChain lookups on that path
            // so callers can also restore a session for local cryptographic operations.
            override fun getCertificateChain(requestedAlias: String?) =
                if (requestedAlias == alias) KeyChain.getCertificateChain(appContext, alias) else null

            override fun getPrivateKey(requestedAlias: String?) =
                if (requestedAlias == alias) KeyChain.getPrivateKey(appContext, alias) else null

            override fun getClientAliases(keyType: String?, issuers: Array<out Principal>?) =
                arrayOf(alias)

            override fun chooseClientAlias(keyTypes: Array<out String>?, issuers: Array<out Principal>?, socket: Socket?) =
                alias

            override fun getServerAliases(keyType: String?, issuers: Array<out Principal>?) = null

            override fun chooseServerAlias(keyType: String?, issuers: Array<out Principal>?, socket: Socket?) = null
        }
        val tls = SSLContext.getInstance("TLS").apply {
            init(arrayOf(keyManager), arrayOf(trustManager), null)
        }
        val scoped = http.newBuilder()
            .followRedirects(false)
            .followSslRedirects(false)
            .protocols(listOf(Protocol.HTTP_1_1))
            .sslSocketFactory(tls.socketFactory, trustManager)
            .addInterceptor { chain ->
                val request = chain.request()
                if (origin(request.url) != serverOrigin)
                    throw IOException("TLS client certificate configured for a different server")
                chain.proceed(request)
            }
            .build()
        return Client.create(scoped, serverUrl)
    }
}
