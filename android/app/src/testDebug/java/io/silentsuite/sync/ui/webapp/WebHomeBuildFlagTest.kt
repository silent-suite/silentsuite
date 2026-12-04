/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WebHomeBuildFlagTest {
    @Test
    fun forceOffNarrowsTheDebugBuildFlag() {
        assertTrue(WebHomeBuildFlag.compiledEnabled())
        assertTrue(WebHomeBuildFlag.allowsEntry())
        try {
            WebHomeGateOverride.forceOff = true
            assertTrue(WebHomeBuildFlag.compiledEnabled())
            assertFalse(WebHomeBuildFlag.allowsEntry())
        } finally {
            WebHomeGateOverride.forceOff = false
        }
        assertTrue(WebHomeBuildFlag.allowsEntry())
    }
}
