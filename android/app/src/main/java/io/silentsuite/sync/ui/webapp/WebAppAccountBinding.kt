/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui.webapp

import java.net.URI
import java.security.MessageDigest

/**
 * Ties the web view's stored data to one Android account row.
 *
 * Each account gets its own web storage profile, named after the account's
 * type, name and creation ID. A new account with the same name therefore
 * opens a different profile.
 */
internal object WebAppAccountBinding {
    const val PROFILE_PREFIX = "webapp-"
    val legacyProfile = Regex("webapp-[0-9a-f]{32}")

    /** The profile name for an account row, or null when the row cannot be bound. */
    fun profileName(accountType: String, accountName: String, creationId: String?, generation: Long? = null): String? {
        if (accountType.isBlank() || accountName.isBlank() || creationId.isNullOrBlank()) return null
        val digest = MessageDigest.getInstance("SHA-256")
        for (part in listOfNotNull(accountType, accountName, creationId, generation?.toString())) {
            val bytes = part.toByteArray(Charsets.UTF_8)
            // Length-prefixed, so no two different rows share one input.
            digest.update(bytes.size.toString().toByteArray(Charsets.US_ASCII))
            digest.update(0)
            digest.update(bytes)
        }
        val prefix = if (generation == null) PROFILE_PREFIX else "webapp-v2-"
        return prefix + digest.digest().take(16).joinToString("") { "%02x".format(it) }
    }

    /**
     * Whether the account syncs with the hosted service the bundle talks to.
     * An account without a stored server uses the app's built-in one.
     */
    fun isHostedAccount(accountServerUri: String?, builtInServerUri: String, hostedSyncOrigin: WebAppRequestPolicy.Origin): Boolean {
        val server = accountServerUri ?: builtInServerUri
        if (WebAppRequestPolicy.Origin.of(server) != hostedSyncOrigin) return false
        // The hosted service lives at the root of its address; another path is another server.
        val uri = try { URI(server) } catch (_: Exception) { return false }
        return uri.rawPath.isNullOrEmpty() || uri.rawPath == "/"
    }
}
