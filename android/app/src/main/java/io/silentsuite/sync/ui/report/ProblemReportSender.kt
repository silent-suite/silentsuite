package io.silentsuite.sync.ui.report

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okio.BufferedSink
import java.util.concurrent.TimeUnit

/**
 * Posts one report to the report endpoint. A plain OkHttp client with the system trust store: not the account
 * HttpClient, whose user-added certificates belong to the user's own server. No redirects and no
 * connection retry, so one Send is at most one request.
 */
class ProblemReportTransport(
    private val endpoint: HttpUrl = ProblemReport.ENDPOINT.toHttpUrl(),
    private val client: OkHttpClient = newClient(),
) {
    enum class Result { ACCEPTED, INVALID, UNCONFIRMED }

    fun post(body: ByteArray): Result {
        val request = Request.Builder()
            .url(endpoint)
            .post(OneShotBody(body))
            .build()
        return client.newCall(request).execute().use {
            when {
                it.code == 201 -> Result.ACCEPTED
                it.code == 400 && it.peekBody(256).bytes().let { bytes ->
                    bytes.size < 256 && INVALID.matches(bytes.toString(Charsets.UTF_8))
                } -> Result.INVALID
                else -> Result.UNCONFIRMED
            }
        }
    }

    /**
     * retryOnConnectionFailure(false) does not cover OkHttp's follow-ups: a 503 with "Retry-After: 0"
     * (and a 421 on a coalesced connection) would be re-sent. A one-shot body makes OkHttp return
     * that response instead, so one Send stays one POST.
     */
    private class OneShotBody(private val bytes: ByteArray) : RequestBody() {
        override fun contentType(): MediaType = JSON
        override fun contentLength(): Long = bytes.size.toLong()
        override fun writeTo(sink: BufferedSink) {
            sink.write(bytes)
        }
        override fun isOneShot(): Boolean = true
    }

    companion object {
        private val JSON = "application/json".toMediaType()
        // The relay emits this two-field result only before it attempts delivery.
        private val INVALID = Regex("""[ \t\r\n]*\{\s*"ok"\s*:\s*false\s*,\s*"error"\s*:\s*"invalid"\s*\}[ \t\r\n]*""")
        const val DEFAULT_TIMEOUT_MILLIS = 20_000L

        fun newClient(callTimeoutMillis: Long = DEFAULT_TIMEOUT_MILLIS): OkHttpClient = OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .retryOnConnectionFailure(false)
            .connectTimeout(callTimeoutMillis, TimeUnit.MILLISECONDS)
            .writeTimeout(callTimeoutMillis, TimeUnit.MILLISECONDS)
            .readTimeout(callTimeoutMillis, TimeUnit.MILLISECONDS)
            .callTimeout(callTimeoutMillis, TimeUnit.MILLISECONDS)
            .build()
    }
}

/**
 * One send per press. The relay's pre-delivery validation rejection allows a single explicit
 * legacy send. Any ambiguous outcome ends the flow.
 */
class ProblemReportFlow(private val transport: (ByteArray) -> ProblemReportTransport.Result) {
    enum class State { EDITING, SENDING, SENT, REJECTED_CONTEXT, UNCONFIRMED }

    @Volatile
    var state: State = State.EDITING
        private set

    private var extended = false

    @Synchronized
    fun claim(withContext: Boolean = false): Boolean {
        if (state != State.EDITING && (state != State.REJECTED_CONTEXT || withContext)) return false
        extended = withContext
        state = State.SENDING
        return true
    }

    /** Performs the claimed send; blocking, so call it off the main thread. */
    fun deliver(body: String): State {
        check(state == State.SENDING) { "deliver() requires a successful claim()" }
        val result = try {
            transport(body.toByteArray(Charsets.UTF_8))
        } catch (_: Exception) {
            ProblemReportTransport.Result.UNCONFIRMED
        }
        state = when (result) {
            ProblemReportTransport.Result.ACCEPTED -> State.SENT
            ProblemReportTransport.Result.INVALID -> if (extended) State.REJECTED_CONTEXT else State.UNCONFIRMED
            ProblemReportTransport.Result.UNCONFIRMED -> State.UNCONFIRMED
        }
        return state
    }

    @Synchronized
    fun restore(previous: State): State {
        if (state == State.EDITING) state = if (previous == State.SENDING) State.UNCONFIRMED else previous
        return state
    }

    fun send(body: String, withContext: Boolean = false): State =
        if (claim(withContext)) deliver(body) else state
}
