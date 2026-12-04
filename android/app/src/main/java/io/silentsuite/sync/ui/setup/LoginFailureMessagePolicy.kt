/*
 * Copyright © 2013 – 2016 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui.setup

import com.etebase.client.exceptions.ConnectionException
import com.etebase.client.exceptions.UnauthorizedException
import java.io.IOException
import javax.net.ssl.SSLException

/** Classifies login failures without retaining or displaying sensitive exception text. */
object LoginFailureMessagePolicy {
    enum class Message { Authentication, Connection, Generic, ClientCertificateRequired, ClientCertificateRejected }

    class ClientCertificateFailure(val messageKind: Message) : IOException()

    internal fun clientCertificateAlert(error: Throwable?): Message? =
        generateSequence(error) { it.cause }.take(8).filterIsInstance<SSLException>().firstNotNullOfOrNull {
            val alert = it.message.orEmpty().lowercase()
            when {
                "tlsv13_alert_certificate_required" in alert ||
                    "received fatal alert: certificate_required" in alert -> Message.ClientCertificateRequired
                "sslv3_alert_bad_certificate" in alert || "tlsv1_alert_unknown_ca" in alert ||
                    "sslv3_alert_certificate_expired" in alert || "sslv3_alert_certificate_revoked" in alert ||
                    "received fatal alert: bad_certificate" in alert ||
                    "received fatal alert: unknown_ca" in alert ||
                    "received fatal alert: certificate_expired" in alert ||
                    "received fatal alert: certificate_revoked" in alert -> Message.ClientCertificateRejected
                else -> null
            }
        }

    fun messageFor(error: Throwable?): Message = when (error) {
        is UnauthorizedException -> Message.Authentication
        is ClientCertificateFailure -> error.messageKind
        else -> clientCertificateAlert(error) ?: when (error) {
            is ConnectionException, is IOException -> Message.Connection
            else -> Message.Generic
        }
    }
}
