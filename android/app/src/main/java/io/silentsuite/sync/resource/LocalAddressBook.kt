/*
 * Copyright © 2013 – 2015 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */
package io.silentsuite.sync.resource

import android.accounts.Account
import android.accounts.AccountManager
import android.content.*
import android.os.Bundle
import android.os.RemoteException
import android.provider.ContactsContract
import android.provider.ContactsContract.CommonDataKinds.GroupMembership
import android.provider.ContactsContract.Groups
import android.provider.ContactsContract.RawContacts
import at.bitfire.vcard4android.*
import com.etebase.client.CollectionAccessLevel
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.CachedCollection
import io.silentsuite.sync.R
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.model.CollectionInfo
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.syncadapter.putSyncMainIdentity
import java.io.FileNotFoundException
import java.util.*
import java.util.logging.Level

internal fun onConfirmedAddressBookRemoval(removed: Boolean, record: () -> Unit) {
    if (removed) record()
}

class LocalAddressBook(
        private val context: Context,
        account: Account,
        provider: ContentProviderClient?
): AndroidAddressBook<LocalContact, LocalGroup>(account, provider, LocalContact.Factory, LocalGroup.Factory), LocalCollection<LocalAddress> {

    val androidAccount: Account get() = account

    companion object {
        val USER_DATA_MAIN_ACCOUNT_TYPE = "real_account_type"
        val USER_DATA_MAIN_ACCOUNT_NAME = "real_account_name"
        val USER_DATA_MAIN_ACCOUNT_IDENTITY = "real_account_identity"
        val USER_DATA_URL = "url"
        const val USER_DATA_READ_ONLY = "read_only"
        const val USER_DATA_CREATION_ID = "sync_status_child_creation_id"
        private val CHILD_ID_LOCK = Any()

        /**
         * Marks a group holding the contacts of one whole-contact label (vCard CATEGORIES). Such a group
         * has no filename, is never uploaded as a group vCard and is never one.
         */
        const val CATEGORY_GROUP_COLUMN = Groups.SYNC4
        const val CATEGORY_GROUP_MARKER = "silentsuite.category.v1"

        /** Selects every group except label groups, for the group-vCard scans. */
        private const val NOT_CATEGORY_GROUP =
                "($CATEGORY_GROUP_COLUMN IS NULL OR $CATEGORY_GROUP_COLUMN<>'$CATEGORY_GROUP_MARKER')"

        fun create(context: Context, provider: ContentProviderClient, mainAccount: Account, cachedCollection: CachedCollection): LocalAddressBook {
            val col = cachedCollection.col
            val accountManager = AccountManager.get(context)

            val account = Account(accountName(mainAccount, cachedCollection), App.addressBookAccountType)
            accountManager.getUserData(mainAccount, AccountSettings.KEY_CREATION_ID)
                ?.takeIf { it.isNotBlank() }
                ?: throw IllegalStateException("Main account has no creation ID")
            val statusStore = SyncStatusStore(context)
            val userData = initialUserData(mainAccount, statusStore.identity(mainAccount), col.uid)
            Logger.log.info("Creating local address book")
            if (!accountManager.addAccountExplicitly(account, null, userData))
                throw IllegalStateException("Couldn't create address book account")


            val addressBook = LocalAddressBook(context, account, provider)
            ContentResolver.setIsSyncable(account, ContactsContract.AUTHORITY, 1)
            val policy = SystemSyncPolicy(context)
            ContentResolver.setSyncAutomatically(account, ContactsContract.AUTHORITY,
                !policy.hasManagedModes(mainAccount) ||
                    ContentResolver.getSyncAutomatically(mainAccount, App.addressBooksAuthority))

            val values = ContentValues(2)
            values.put(ContactsContract.Settings.SHOULD_SYNC, 1)
            values.put(ContactsContract.Settings.UNGROUPED_VISIBLE, 1)
            addressBook.settings = values
            addressBook.readOnly = col.accessLevel == CollectionAccessLevel.ReadOnly

            return addressBook
        }

        fun find(context: Context, provider: ContentProviderClient?, mainAccount: Account?) = AccountManager.get(context)
                .getAccountsByType(App.addressBookAccountType)
                .map { LocalAddressBook(context, it, provider) }
                .filter { mainAccount == null || it.mainAccount == mainAccount }
                .toList()


        fun findByUid(context: Context, provider: ContentProviderClient, mainAccount: Account?, uid: String): LocalAddressBook? {
            val accountManager = AccountManager.get(context)

            for (account in accountManager.getAccountsByType(App.addressBookAccountType)) {
                val addressBook = LocalAddressBook(context, account, provider)
                if (addressBook.url == uid && (mainAccount == null || addressBook.mainAccount == mainAccount))
                    return addressBook
            }

            return null
        }

        // HELPERS

        fun accountName(mainAccount: Account, info: CollectionInfo): String {
            val displayName = info.displayName ?: info.uid!!
            val sb = StringBuilder(displayName)
            sb.append(" (")
                    .append(mainAccount.name)
                    .append(" ")
                    .append(info.uid!!.substring(0, 4))
                    .append(")")
            return sb.toString()
        }

        fun accountName(mainAccount: Account, cachedCollection: CachedCollection): String {
            val col = cachedCollection.col
            val meta = cachedCollection.meta
            val displayName = meta.name
            return "${displayName} (${mainAccount.name} ${col.uid.substring(0, 2)})"
        }

        fun initialUserData(mainAccount: Account, mainIdentity: SyncStatusStore.MainIdentity, url: String,
            childCreationId: String = UUID.randomUUID().toString()): Bundle {
            val storageKey = mainIdentity.storageKey
            require(SyncStatusStore.identityFromStorageKey(storageKey) != null) { "Main account identity must be SHA-256" }
            require(childCreationId.isNotBlank())
            val bundle = Bundle(5)
            bundle.putString(USER_DATA_MAIN_ACCOUNT_NAME, mainAccount.name)
            bundle.putString(USER_DATA_MAIN_ACCOUNT_TYPE, mainAccount.type)
            bundle.putString(USER_DATA_MAIN_ACCOUNT_IDENTITY, storageKey)
            bundle.putString(USER_DATA_URL, url)
            bundle.putString(USER_DATA_CREATION_ID, childCreationId)
            return bundle
        }
    }

    /**
     * Whether contact groups (LocalGroup resources) are included in query results for
     * [.getDeleted], [.getDirty] and
     * [.getWithoutFileName].
     */
    var includeGroups = true

    private var _mainAccount: Account? = null

    /** Owner recorded in this row's user data, or null when the row or its metadata is no longer readable. */
    val mainAccountOrNull: Account?
        get() {
            _mainAccount?.let { return it }

            val accountManager = AccountManager.get(context)
            val name = accountManager.getUserData(account, USER_DATA_MAIN_ACCOUNT_NAME) ?: return null
            val type = accountManager.getUserData(account, USER_DATA_MAIN_ACCOUNT_TYPE) ?: return null
            return Account(name, type)
        }

    var mainAccount: Account
        get() = mainAccountOrNull ?: throw IllegalStateException("No main account assigned to address book account")
        set(newMainAccount) {
            AccountManager.get(context).let { accountManager ->
                accountManager.getUserData(newMainAccount, AccountSettings.KEY_CREATION_ID)
                    ?.takeIf { it.isNotBlank() }
                    ?: throw IllegalStateException("Main account has no creation ID")
                val mainIdentity = SyncStatusStore(context).identity(newMainAccount)
                require(SyncStatusStore.identityFromStorageKey(mainIdentity.storageKey) != null)
                accountManager.setUserData(account, USER_DATA_MAIN_ACCOUNT_NAME, newMainAccount.name)
                accountManager.setUserData(account, USER_DATA_MAIN_ACCOUNT_TYPE, newMainAccount.type)
                accountManager.setUserData(account, USER_DATA_MAIN_ACCOUNT_IDENTITY, mainIdentity.storageKey)
            }

            _mainAccount = newMainAccount
        }

    override var url: String
        get() = AccountManager.get(context).getUserData(account, USER_DATA_URL)
                ?: throw IllegalStateException("Address book has no URL")
        set(url) = AccountManager.get(context).setUserData(account, USER_DATA_URL, url)

    override var readOnly: Boolean
        get() = AccountManager.get(context).getUserData(account, USER_DATA_READ_ONLY) != null
        set(readOnly) = AccountManager.get(context).setUserData(account, USER_DATA_READ_ONLY, if (readOnly) "1" else null)

    internal fun ensureLifecycleCreationId(): String = synchronized(CHILD_ID_LOCK) {
        val accountManager = AccountManager.get(context)
        val existing = accountManager.getUserData(account, USER_DATA_CREATION_ID)
            ?.takeIf { runCatching { SyncStatusStore(context).childIdentity(account, it) }.isSuccess }
        if (existing != null) return@synchronized existing

        val generated = UUID.randomUUID().toString()
        accountManager.setUserData(account, USER_DATA_CREATION_ID, generated)
        check(accountManager.getUserData(account, USER_DATA_CREATION_ID) == generated) {
            "Couldn't persist address book lifecycle generation"
        }
        generated
    }

    fun update(cachedCollection: CachedCollection) {
        ensureLifecycleCreationId()
        val col = cachedCollection.col
        val newAccountName = accountName(mainAccount, cachedCollection)

        if (account.name != newAccountName) {
            val accountManager = AccountManager.get(context)
            val previous = account
            account = accountManager.renameAccount(previous, newAccountName, null, null).result
            try {
                // Finish this provider update before the adapter reports that its work has stopped.
                if (provider != null) {
                    val values = ContentValues(1)
                    values.put(RawContacts.ACCOUNT_NAME, newAccountName)
                    (provider as ContentProviderClient).update(syncAdapterURI(RawContacts.CONTENT_URI), values,
                        RawContacts.ACCOUNT_NAME + "=? AND " + RawContacts.ACCOUNT_TYPE + "=?",
                        arrayOf(previous.name, previous.type))
                }
            } catch (e: RemoteException) {
                Logger.log.log(Level.WARNING, "Couldn't re-assign contacts to new account name", e)
            }
        }

        readOnly = col.accessLevel == CollectionAccessLevel.ReadOnly
        Logger.log.info("Address book write permission? = ${!readOnly}")

        // The parent switch owns automatic work for a managed account. Preserve the existing
        // child behavior for accounts that have never changed their integration modes.
        if (!SystemSyncPolicy(context).hasManagedModes(mainAccount))
            ContentResolver.setSyncAutomatically(account, ContactsContract.AUTHORITY, true)
    }

    fun delete() {
        val accountManager = AccountManager.get(context)
        // The owner can vanish after the caller decided to delete (a concurrent sign-out removal).
        val main = mainAccountOrNull
        val child = account
        val statusStore = SyncStatusStore(context)
        runCatching { ensureLifecycleCreationId() }
        val capturedChildIdentity = statusStore.childIdentity(child)
        val capturedIdentity = SyncStatusStore.identityFromStorageKey(
            accountManager.getUserData(child, USER_DATA_MAIN_ACCOUNT_IDENTITY))
        val recordConfirmedRemoval = {
            // Legacy children have no trustworthy child generation: delete them without
            // attaching evidence, then refresh only a still-current captured parent generation.
            if (capturedIdentity != null) {
                // The platform callback may run after a same-name main account has been replaced.
                val mainGenerationStillCurrent = {
                    main != null && accountManager.getAccountsByType(main.type).any { candidate ->
                        candidate == main &&
                            !accountManager.getUserData(candidate, AccountSettings.KEY_CREATION_ID).isNullOrBlank() &&
                            statusStore.identity(candidate) == capturedIdentity
                    }
                }
                val recorded = if (capturedChildIdentity != null) runCatching {
                    statusStore.recordContactsChildRemoved(capturedIdentity, capturedChildIdentity)
                }.getOrDefault(false) else false
                if (!recorded && main != null && mainGenerationStillCurrent()) {
                    val extras = Bundle().apply {
                        putBoolean(ContentResolver.SYNC_EXTRAS_IGNORE_BACKOFF, true)
                        putBoolean(ContentResolver.SYNC_EXTRAS_EXPEDITED, true)
                        putSyncMainIdentity(this, capturedIdentity)
                    }
                    SystemSyncPolicy(context).dispatch(main, App.addressBooksAuthority, extras, false) {
                        ContentResolver.requestSync(main, App.addressBooksAuthority, extras)
                    }
                }
            }
            Unit
        }

        onConfirmedAddressBookRemoval(accountManager.removeAccountExplicitly(account), recordConfirmedRemoval)
    }

    override fun findAll(): List<LocalAddress> =
            if (includeGroups)
                findAllContacts() + findAllGroups()
            else
                findAllContacts()

    fun findAllContacts() = queryContacts("${RawContacts.DELETED}==0", null)
    fun findAllGroups() = queryGroups("${Groups.DELETED}==0 AND $NOT_CATEGORY_GROUP", null)

    /**
     * Returns an array of local contacts/groups which have been deleted locally. (DELETED != 0).
     * @throws RemoteException on content provider errors
     */
    override fun findDeleted() =
            if (includeGroups)
                findDeletedContacts() + findDeletedGroups()
            else
                findDeletedContacts()

    fun findDeletedContacts() = queryContacts("${RawContacts.DELETED}!=0", null)
    fun findDeletedGroups() = queryGroups("${Groups.DELETED}!=0 AND $NOT_CATEGORY_GROUP", null)

    /**
     * Returns an array of local contacts/groups which have been changed locally (DIRTY != 0).
     * @throws RemoteException on content provider errors
     */
    override fun findDirty(limit: Int?) =
            if (includeGroups)
                findDirtyContacts(limit) + findDirtyGroups(limit) // FIXME: Doesn't rspect limit correctly, but not a big deal for now
            else
                findDirtyContacts(limit)

    fun findDirtyContacts(limit: Int? = null) = queryContacts("${pendingUpload(RawContacts.DIRTY, LocalContact.COLUMN_UPLOAD)} AND ${RawContacts.DELETED}=0", arrayOf(UPLOAD_MARKER_PATTERN), if (limit != null) "${RawContacts._ID} ASC LIMIT $limit" else null)
    fun findDirtyGroups(limit: Int? = null) = queryGroups("${Groups.DIRTY}!=0 AND ${Groups.DELETED}==0 AND $NOT_CATEGORY_GROUP", null, if (limit != null) "${Groups._ID} ASC LIMIT $limit" else null)

    /**
     * Returns an array of local contacts which don't have a file name yet.
     */
    override fun findWithoutFileName() =
            if (includeGroups)
                findWithoutFileNameContacts() + findWithoutFileNameGroups()
            else
                findWithoutFileNameContacts()

    fun findWithoutFileNameContacts() = queryContacts("${AndroidContact.COLUMN_FILENAME} IS NULL", null)
    fun findWithoutFileNameGroups() = queryGroups("${AndroidGroup.COLUMN_FILENAME} IS NULL AND $NOT_CATEGORY_GROUP", null)


    override fun findByUid(uid: String): LocalAddress? {
        val found = findContactByUID(uid)
        if (found != null) {
            return found
        } else {
            return queryGroups("${AndroidGroup.COLUMN_UID}=?", arrayOf(uid)).firstOrNull()
        }
    }

    override fun findByFilename(filename: String): LocalAddress? {
        val found = queryContacts("${AndroidContact.COLUMN_FILENAME}=?", arrayOf(filename)).firstOrNull()

        if (found != null) {
            return found
        } else {
            return queryGroups("${AndroidGroup.COLUMN_FILENAME}=?", arrayOf(filename)).firstOrNull()
        }
    }

    fun findGroupById(id: Long): LocalGroup =
            queryGroups("${Groups._ID}=?", arrayOf(id.toString())).firstOrNull()
                    ?: throw FileNotFoundException()

    private val groupUploadCapability by lazy {
        val authority = ContactsContract.AUTHORITY
        val manager = context.packageManager
        val providerPackage = manager.resolveContentProvider(authority, 0)?.packageName
            ?: throw ContactsStorageException("The contacts provider is unavailable")
        val build = listOf(android.os.Build.FINGERPRINT, context.packageName,
            manager.getPackageInfo(context.packageName, 0).lastUpdateTime, providerPackage,
            manager.getPackageInfo(providerPackage, 0).lastUpdateTime).joinToString("/")
        val store = context.getSharedPreferences("upload-guard-capabilities", Context.MODE_PRIVATE)
        val key = "$authority.group-version"
        GroupUploadCapability(
            held = { store.getString(key, null) == build },
            saveHold = { held ->
                val editor = store.edit()
                if (held) editor.putString(key, build) else editor.remove(key)
                if (!editor.commit()) throw ContactsStorageException("Couldn't save group upload capability state")
            },
        )
    }

    internal fun admitGroupUpload(guard: GroupUploadGuard): GroupUploadState? =
        groupUploadCapability.admit(guard)

    internal fun acknowledgeGroupUpload(guard: GroupUploadGuard, original: GroupUploadState, etag: String): Boolean =
        groupUploadCapability.acknowledge(guard, original, etag)

    internal fun isGroupDeleted(id: Long): Boolean =
        requireProvider().query(groupsSyncUri(), arrayOf(Groups.DELETED), "${Groups._ID}=?",
            arrayOf(id.toString()), null)?.use { it.moveToFirst() && it.getInt(0) != 0 }
            ?: throw ContactsStorageException("Couldn't read a pending group deletion")

    override fun count(): Long {
        try {
            val cursor = provider?.query(syncAdapterURI(RawContacts.CONTENT_URI), null, null, null, null)
            try {
                return cursor?.count?.toLong()!!
            } finally {
                cursor?.close()
            }
        } catch (e: RemoteException) {
            throw ContactsStorageException("Couldn't query contacts", e)
        }

    }

    fun deleteAll() {
        try {
            provider?.delete(syncAdapterURI(RawContacts.CONTENT_URI), null, null)
            provider?.delete(syncAdapterURI(Groups.CONTENT_URI), null, null)
        } catch (e: RemoteException) {
            throw ContactsStorageException("Couldn't delete all local contacts and groups", e)
        }

    }


    /* special group operations */
    fun getByGroupMembership(groupID: Long): List<LocalContact> {
        val ids = HashSet<Long>()
        provider!!.query(syncAdapterURI(ContactsContract.Data.CONTENT_URI),
                arrayOf(RawContacts.Data.RAW_CONTACT_ID),
                "(${GroupMembership.MIMETYPE}=? AND ${GroupMembership.GROUP_ROW_ID}=?) OR (${CachedGroupMembership.MIMETYPE}=? AND ${CachedGroupMembership.GROUP_ID}=?)",
                arrayOf(GroupMembership.CONTENT_ITEM_TYPE, groupID.toString(), CachedGroupMembership.CONTENT_ITEM_TYPE, groupID.toString()),
                null)?.use { cursor ->
            while (cursor.moveToNext())
                ids += cursor.getLong(0)
        }

        return ids.map { findContactByID(it) }
    }


    /* special group operations */

    /**
     * Finds the first group with the given title. If there is no group with this
     * title, a new group is created.
     * @param title title of the group to look for
     * @return id of the group with given title
     * @throws RemoteException on content provider errors
     */
    fun findOrCreateGroup(title: String): Long {
        provider!!.query(syncAdapterURI(Groups.CONTENT_URI), arrayOf(Groups._ID),
                "${Groups.TITLE}=?", arrayOf(title), null)?.use { cursor ->
            if (cursor.moveToNext())
                return cursor.getLong(0)
        }

        val values = ContentValues(1)
        values.put(Groups.TITLE, title)
        val uri = (provider as ContentProviderClient).insert(syncAdapterURI(Groups.CONTENT_URI), values)
        return ContentUris.parseId(uri!!)
    }

    /** This account's label groups (vCard CATEGORIES) by row ID, lowest ID first; never group vCards. */
    fun categoryGroups(): Map<Long, String> {
        val groups = LinkedHashMap<Long, String>()
        // Unknown is not empty: without this list, label memberships would be read as ordinary ones.
        val cursor = provider!!.query(syncAdapterURI(Groups.CONTENT_URI), arrayOf(Groups._ID, Groups.TITLE),
                "${Groups.ACCOUNT_NAME}=? AND ${Groups.ACCOUNT_TYPE}=? AND $CATEGORY_GROUP_COLUMN=? AND ${Groups.DELETED}=0",
                arrayOf(account.name, account.type, CATEGORY_GROUP_MARKER), "${Groups._ID} ASC")
                ?: throw ContactsStorageException("Couldn't read label groups")
        cursor.use {
            while (it.moveToNext())
                it.getString(1)?.let { title -> groups[it.getLong(0)] = title }
        }
        return groups
    }

    /**
     * The label group with exactly [title] (case-sensitive) in this account, created when missing.
     * Among duplicates, the lowest ID wins.
     */
    fun findOrCreateCategoryGroup(title: String): Long {
        categoryGroups().entries.firstOrNull { it.value == title }?.let { return it.key }

        val values = ContentValues(6)
        values.put(Groups.ACCOUNT_NAME, account.name)
        values.put(Groups.ACCOUNT_TYPE, account.type)
        values.put(Groups.TITLE, title)
        values.put(Groups.SHOULD_SYNC, 1)
        // Visible on creation only, so labelled contacts stay as visible as they were when ungrouped;
        // a visibility later chosen for an existing group is never reset.
        values.put(Groups.GROUP_VISIBLE, 1)
        values.put(CATEGORY_GROUP_COLUMN, CATEGORY_GROUP_MARKER)
        val uri = provider!!.insert(syncAdapterURI(Groups.CONTENT_URI), values)
                ?: throw ContactsStorageException("Couldn't create label group")
        return ContentUris.parseId(uri)
    }

    /**
     * Carries a label group that a contacts app renamed or deleted to its contacts. The server stores labels
     * as each contact's CATEGORIES, and the provider changes only the group row: it marks neither the members
     * of a renamed group nor the former members of a deleted one dirty, so the change would never upload.
     *
     * [serverLabels] gives the labels the server's copy of a contact lists, or null when unknown. A clean
     * contact with a certified label projection whose labels here differ from its server copy is marked
     * dirty, so it uploads its current labels: for a dirty live label group its members are checked (other
     * edits of the group row, such as its visibility, change no labels and upload nothing), and for a deleted
     * one, whose memberships are already gone, every such contact is. The groups are then marked clean and
     * deleted rows removed. With [markContacts] false (a read-only address book) no contact is marked; the
     * group rows are still settled. Each step can run again after an interruption.
     *
     * @return the number of contacts marked dirty
     */
    fun propagateLabelGroupEdits(markContacts: Boolean, serverLabels: (LocalContact) -> Collection<String>?): Int {
        val provider = provider!!
        val renamed = ArrayList<Long>()
        val deleted = ArrayList<Long>()
        // Unknown is not unchanged: without this list a rename or deletion would be dropped silently.
        provider.query(syncAdapterURI(Groups.CONTENT_URI), arrayOf(Groups._ID, Groups.DELETED),
                "${Groups.ACCOUNT_NAME}=? AND ${Groups.ACCOUNT_TYPE}=? AND $CATEGORY_GROUP_COLUMN=? AND " +
                        "(${Groups.DELETED}!=0 OR ${Groups.DIRTY}!=0)",
                arrayOf(account.name, account.type, CATEGORY_GROUP_MARKER), null)?.use {
            while (it.moveToNext())
                if (it.getInt(1) != 0) deleted += it.getLong(0) else renamed += it.getLong(0)
        } ?: throw ContactsStorageException("Couldn't read changed label groups")
        if (renamed.isEmpty() && deleted.isEmpty())
            return 0

        val marked = HashSet<Long>()
        if (markContacts) {
            // Clean rows whose label projection is certified: an uncertified one may be incomplete, and a dirty
            // one uploads anyway.
            val settled = HashSet<Long>()
            provider.query(syncAdapterURI(RawContacts.CONTENT_URI), arrayOf(RawContacts._ID),
                    "${RawContacts.DELETED}=0 AND ${cleanUpload(RawContacts.DIRTY, LocalContact.COLUMN_UPLOAD)} AND ${LocalContact.COLUMN_CATEGORIES}=?",
                    arrayOf(UPLOAD_MARKER_PATTERN, LocalContact.CATEGORIES_CERTIFIED), null)?.use {
                while (it.moveToNext())
                    settled += it.getLong(0)
            } ?: throw ContactsStorageException("Couldn't read contacts with certified labels")

            val candidates = if (deleted.isNotEmpty()) settled else HashSet<Long>().also { members ->
                provider.query(syncAdapterURI(ContactsContract.Data.CONTENT_URI), arrayOf(GroupMembership.RAW_CONTACT_ID),
                        "${GroupMembership.MIMETYPE}=? AND ${GroupMembership.GROUP_ROW_ID} IN (${renamed.joinToString(",")})",
                        arrayOf(GroupMembership.CONTENT_ITEM_TYPE), null)?.use {
                    while (it.moveToNext())
                        it.getLong(0).takeIf { id -> id in settled }?.let { id -> members += id }
                } ?: throw ContactsStorageException("Couldn't read label group members")
            }
            for (id in candidates) {
                val contact = findContactByID(id)
                val server = serverLabels(contact) ?: continue
                val current = contact.contact?.categories ?: continue
                if (labelSet(server) != labelSet(current))
                    marked += id
            }
        }

        for (id in marked)
            provider.update(syncAdapterURI(ContentUris.withAppendedId(RawContacts.CONTENT_URI, id)),
                    ContentValues(1).apply { put(RawContacts.DIRTY, 1) }, null, null)
        for (group in renamed)
            provider.update(syncAdapterURI(ContentUris.withAppendedId(Groups.CONTENT_URI, group)),
                    ContentValues(1).apply { put(Groups.DIRTY, 0) }, null, null)
        for (group in deleted)
            provider.delete(syncAdapterURI(ContentUris.withAppendedId(Groups.CONTENT_URI, group)), null, null)
        return marked.size
    }

    private fun labelSet(labels: Collection<String>) = labels.filter { it.isNotBlank() }.toSet()

    /** Deletes this account's label groups that no contact belongs to; ordinary groups are never touched. */
    fun removeEmptyCategoryGroups(): Int {
        val groups = categoryGroups().keys
        if (groups.isEmpty())
            return 0
        val used = HashSet<Long>()
        // Unknown is not unused: without this list no label group may be deleted.
        val cursor = provider!!.query(syncAdapterURI(ContactsContract.Data.CONTENT_URI), arrayOf(GroupMembership.GROUP_ROW_ID),
                "${GroupMembership.MIMETYPE}=? AND ${GroupMembership.GROUP_ROW_ID} IN (${groups.joinToString(",")})",
                arrayOf(GroupMembership.CONTENT_ITEM_TYPE), null)
                ?: throw ContactsStorageException("Couldn't read label group memberships")
        cursor.use {
            while (it.moveToNext())
                used += it.getLong(0)
        }
        var removed = 0
        for (id in groups - used)
            removed += provider!!.delete(syncAdapterURI(ContentUris.withAppendedId(Groups.CONTENT_URI, id)), null, null)
        return removed
    }

    fun removeEmptyGroups() {
        // find groups without members
        /** should be done using {@link Groups.SUMMARY_COUNT}, but it's not implemented in Android yet */
        queryGroups(null, null).filter { it.getMembers().isEmpty() }.forEach { group ->
            Logger.log.log(Level.FINE, "Deleting empty group")
            group.delete()
        }
    }


    /** Fix all of the etags of all of the non-dirty contacts to be non-null.
     * Currently set to all ones.  */
    fun fixEtags() {
        val newEtag = "1111111111111111111111111111111111111111111111111111111111111111"
        val where = "${cleanUpload(RawContacts.DIRTY, LocalContact.COLUMN_UPLOAD)} AND ${AndroidContact.COLUMN_ETAG} IS NULL"

        val values = ContentValues(1)
        values.put(AndroidContact.COLUMN_ETAG, newEtag)
        try {
            val fixed = provider?.update(syncAdapterURI(RawContacts.CONTENT_URI),
                    values, where, arrayOf(UPLOAD_MARKER_PATTERN))
            Logger.log.info("Fixed entries: " + fixed.toString())
        } catch (e: RemoteException) {
            throw ContactsStorageException("Couldn't query contacts", e)
        }

    }
}
