/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import androidx.annotation.VisibleForTesting

internal object WebHomeGateOverride {
    @VisibleForTesting
    @Volatile
    var forceOff = false
}
