/*
 * Copyright © Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */
package io.silentsuite.sync.syncadapter

import android.accounts.*
import android.annotation.SuppressLint
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Bundle
import at.bitfire.vcard4android.ContactsStorageException
import io.silentsuite.sync.R
import io.silentsuite.sync.log.Logger

import io.silentsuite.sync.resource.LocalAddressBook
import io.silentsuite.sync.ui.NotesRemovalAnswer
import io.silentsuite.sync.ui.webapp.WebCalendarRemoval
import io.silentsuite.sync.ui.setup.LoginActivity
import java.util.logging.Level


/**
 * Account authenticator for the main SilentSuite account enumType.
 *
 * Gets started when a SilentSuite account is removed, too, so it also watches for account removals
 * and contains the corresponding cleanup code.
 */
class AccountAuthenticatorService: Service(), OnAccountsUpdateListener {
    companion object {

        @SuppressLint("MissingPermission")
        internal fun cleanupAccounts(context: Context) {
            Logger.log.info("Cleaning up orphaned accounts")

            val am = AccountManager.get(context)
            val accountNames = am.getAccountsByType(context.getString(R.string.account_type)).map { it.name }.toSet()

            // Delete orphaned address book accounts. This runs on the main looper while a sign-out
            // may be removing the same rows: a row whose owner metadata is no longer readable was
            // either removed after enumeration or has unknown ownership, and is left alone.
            val addressBooks = am.getAccountsByType(context.getString(R.string.account_type_address_book))
                .map { LocalAddressBook(context, it, null) }
            val orphans = AddressBookCleanupPolicy.orphans(accountNames, addressBooks) { addressBook ->
                addressBook.mainAccountOrNull?.let { AddressBookOwner(it.name, it.type) }
            }
            for (addressBook in orphans) {
                try {
                    addressBook.delete()
                } catch (e: ContactsStorageException) {
                    Logger.log.log(Level.SEVERE, "Couldn't delete orphaned address book", e)
                }
            }
        }
    }

    private lateinit var accountManager: AccountManager
    private lateinit var accountAuthenticator: AccountAuthenticator



    override fun onCreate() {
        accountManager = AccountManager.get(this)
        accountManager.addOnAccountsUpdatedListener(this, null, true)

        accountAuthenticator = AccountAuthenticator(this)
    }

    override fun onDestroy() {
        super.onDestroy()
        accountManager.removeOnAccountsUpdatedListener(this)
    }

    override fun onBind(intent: Intent?) =
            accountAuthenticator.iBinder.takeIf { intent?.action == android.accounts.AccountManager.ACTION_AUTHENTICATOR_INTENT }


    override fun onAccountsUpdated(accounts: Array<out Account>?) {
        cleanupAccounts(this)
    }


    private class AccountAuthenticator(
            val context: Context
    ): AbstractAccountAuthenticator(context) {

        override fun addAccount(response: AccountAuthenticatorResponse?, accountType: String?, authTokenType: String?, requiredFeatures: Array<String>?, options: Bundle?): Bundle {
            val intent = Intent(context, LoginActivity::class.java)
            intent.putExtra(AccountManager.KEY_ACCOUNT_AUTHENTICATOR_RESPONSE, response)
            val bundle = Bundle(1)
            bundle.putParcelable(AccountManager.KEY_INTENT, intent)
            return bundle
        }

        override fun editProperties(response: AccountAuthenticatorResponse?, accountType: String?)  = null
        override fun getAuthTokenLabel(p0: String?) = null
        override fun confirmCredentials(p0: AccountAuthenticatorResponse?, p1: Account?, p2: Bundle?) = null
        override fun updateCredentials(p0: AccountAuthenticatorResponse?, p1: Account?, p2: String?, p3: Bundle?) = null
        override fun getAuthToken(p0: AccountAuthenticatorResponse?, p1: Account?, p2: String?, p3: Bundle?) = null
        override fun hasFeatures(p0: AccountAuthenticatorResponse?, p1: Account?, p2: Array<out String>?) = null

        /**
         * Whether Android may remove [account]'s row, as from Android settings or the confirmation in Unsynced Notes:
         * the guard for unsynced Notes and the confirmation's allowance decide ([NotesRemovalAnswer]), and anything
         * that throws answers no. Always a result, never an intent and never null, which would leave the removal
         * waiting.
         */
        override fun getAccountRemovalAllowed(response: AccountAuthenticatorResponse?, account: Account?): Bundle =
            Bundle(1).apply {
                putBoolean(AccountManager.KEY_BOOLEAN_RESULT, WebCalendarRemoval.allowsSystemRemoval(context, account) {
                    NotesRemovalAnswer.allowedOnDevice(context, account)
                })
            }
    }
}
