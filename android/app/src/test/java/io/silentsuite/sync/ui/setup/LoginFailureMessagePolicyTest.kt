package io.silentsuite.sync.ui.setup

import com.etebase.client.exceptions.UnauthorizedException
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.IOException
import javax.net.ssl.SSLHandshakeException

class LoginFailureMessagePolicyTest {
    @Test fun `null throwable uses a safe generic fallback`() {
        assertEquals(LoginFailureMessagePolicy.Message.Generic, LoginFailureMessagePolicy.messageFor(null))
    }

    @Test fun `connection and generic failures never use throwable text`() {
        assertEquals(LoginFailureMessagePolicy.Message.Connection,
            LoginFailureMessagePolicy.messageFor(IOException()))
        assertEquals(LoginFailureMessagePolicy.Message.Generic,
            LoginFailureMessagePolicy.messageFor(IllegalStateException()))
    }

    @Test fun `authentication is classified by exception type`() {
        assertEquals(LoginFailureMessagePolicy.Message.Authentication,
            LoginFailureMessagePolicy.messageFor(UnauthorizedException("")))
    }

    @Test fun `explicit TLS alerts distinguish missing and rejected client certificates`() {
        assertEquals(LoginFailureMessagePolicy.Message.ClientCertificateRequired,
            LoginFailureMessagePolicy.messageFor(IOException(
                SSLHandshakeException("error: TLSV13_ALERT_CERTIFICATE_REQUIRED"))))
        assertEquals(LoginFailureMessagePolicy.Message.ClientCertificateRejected,
            LoginFailureMessagePolicy.messageFor(SSLHandshakeException("Received fatal alert: bad_certificate")))
    }

    @Test fun `ambiguous handshakes and non TLS text keep their ordinary errors`() {
        assertEquals(LoginFailureMessagePolicy.Message.Connection,
            LoginFailureMessagePolicy.messageFor(SSLHandshakeException("Received fatal alert: handshake_failure")))
        assertEquals(LoginFailureMessagePolicy.Message.Connection,
            LoginFailureMessagePolicy.messageFor(IOException("Received fatal alert: certificate_required")))
        assertEquals(LoginFailureMessagePolicy.Message.Authentication,
            LoginFailureMessagePolicy.messageFor(UnauthorizedException("certificate_required")))
    }
}
