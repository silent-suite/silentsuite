/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import io.silentsuite.sync.BuildConfig

internal object WebHomeBuildFlag {
    @JvmStatic
    fun compiledEnabled(): Boolean = BuildConfig.ALLOW_BUNDLED_WEB_HOME

    fun allowsEntry(): Boolean = compiledEnabled() && !WebHomeGateOverride.forceOff
}
