package io.silentsuite.sync

import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Test

class EtebaseClientCertificatesTest {
    @Test
    fun certificateSelectionMatchesOnlyTheSameHttpsOrigin() {
        val enrolled = EtebaseClientCertificates.origin("https://sync.example.test:443/".toHttpUrl())

        assertEquals(enrolled, EtebaseClientCertificates.origin("https://SYNC.example.test/api/v1/?limit=2".toHttpUrl()))
        assertNotEquals(enrolled, EtebaseClientCertificates.origin("https://sync.example.test:8443/".toHttpUrl()))
        assertNotEquals(enrolled, EtebaseClientCertificates.origin("https://other.example.test/".toHttpUrl()))
        assertNull(EtebaseClientCertificates.origin("http://sync.example.test/".toHttpUrl()))
        assertNull(EtebaseClientCertificates.origin("https://user@sync.example.test/".toHttpUrl()))
    }
}
