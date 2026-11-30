/*
 * Copyright © 2013 – 2015 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.resource

import android.content.ContentProviderOperation
import android.content.ContentValues
import android.net.Uri
import android.provider.ContactsContract
import android.provider.ContactsContract.CommonDataKinds.GroupMembership
import android.provider.ContactsContract.RawContacts
import android.provider.ContactsContract.RawContacts.Data
import android.text.TextUtils
import at.bitfire.vcard4android.AndroidAddressBook
import at.bitfire.vcard4android.AndroidContact
import at.bitfire.vcard4android.AndroidContactFactory
import at.bitfire.vcard4android.BatchOperation
import at.bitfire.vcard4android.CachedGroupMembership
import at.bitfire.vcard4android.Contact
import at.bitfire.vcard4android.ContactsStorageException
import at.bitfire.vcard4android.GroupMethod.GROUP_VCARDS
import io.silentsuite.sync.Constants
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.model.UnknownProperties
import ezvcard.Ezvcard
import ezvcard.VCardVersion
import java.io.ByteArrayOutputStream
import java.io.FileNotFoundException
import java.util.*

class LocalContact : AndroidContact, LocalAddress {
    companion object {
        init {
            Contact.productID = Constants.PRODID_BASE + " ez-vcard/" + Ezvcard.VERSION
        }

        /**
         * Whether this row's label-group memberships (vCard CATEGORIES) are complete. Cleared by the first
         * operation of every add/update; set only after a fully committed write or a successful upload.
         */
        internal const val COLUMN_UPLOAD = RawContacts.SYNC3
        const val COLUMN_CATEGORIES = ContactsContract.RawContacts.SYNC4
        const val CATEGORIES_CERTIFIED = "silentsuite.categories.v1"
        /** Uncertified, but a completed listing found no live server item for this row. */
        const val CATEGORIES_RELEASED = "silentsuite.categories.released.v1"
    }

    private var saveAsDirty = false // When true, the resource will be saved as dirty

    /** This address book's label groups (ID → title), read at most once per contact load. */
    private var categoryGroupTitles: Map<Long, String>? = null

    private fun categoryGroupTitles(): Map<Long, String> =
            categoryGroupTitles ?: ((addressBook as? LocalAddressBook)?.categoryGroups() ?: emptyMap())
                    .also { categoryGroupTitles = it }

    internal val cachedGroupMemberships: MutableSet<Long> = HashSet()
    internal val groupMemberships: MutableSet<Long> = HashSet()

    override// The same now
    val uuid: String?
        get() = contact?.uid

    override val isLocalOnly: Boolean
        get() = TextUtils.isEmpty(eTag)

    override val content: String
        get() {
            val contact: Contact
            contact = this.contact!!

            Logger.log.fine("Preparing upload of VCard resource")

            val os = ByteArrayOutputStream()
            contact.write(VCardVersion.V4_0, GROUP_VCARDS, os)

            return os.toString()
        }

    constructor(addressBook: AndroidAddressBook<LocalContact,*>, values: ContentValues)
            : super(addressBook, values) {}

    constructor(addressBook: AndroidAddressBook<LocalContact, *>, contact: Contact, uuid: String?, eTag: String?)
            : super(addressBook, contact, uuid, eTag) {}

    fun resetDirty() {
        val values = ContentValues(1)
        values.put(ContactsContract.RawContacts.DIRTY, 0)
        addressBook.provider?.update(rawContactSyncURI(), values, null, null)
    }

    override fun resetDeleted() {
        val values = ContentValues(1)
        values.put(ContactsContract.RawContacts.DELETED, 0)
        addressBook.provider?.update(rawContactSyncURI(), values, null, null)
    }

    override fun captureUpload(itemUid: String): UploadSnapshot? {
        val rowId = requireNotNull(id)
        val guard = markerUpload(
            addressBook.requireProvider(), addressBook.rawContactsSyncUri(),
            "${RawContacts._ID}=? AND ${RawContacts.DELETED}=0 AND ${AndroidContact.COLUMN_FILENAME}=?",
            arrayOf(rowId.toString(), itemUid),
            COLUMN_UPLOAD, RawContacts.DIRTY, AndroidContact.COLUMN_ETAG,
            allowLegacyContactHash = true,
        ) { ContactsStorageException("The contacts provider rejected the upload guard") }
        val marker = guard.claim() ?: return null
        val fresh = addressBook.findContactByID(rowId) as LocalContact
        val content = fresh.content
        val cleanValues = ContentValues(1).apply { put(COLUMN_CATEGORIES, CATEGORIES_CERTIFIED) }
        return UploadSnapshot(content, { fresh.hasPendingUpload() }) { etag -> guard.acknowledge(marker, etag, cleanValues) }
    }

    internal fun hasPendingUpload(): Boolean =
        addressBook.requireProvider().query(addressBook.rawContactsSyncUri(),
            arrayOf(RawContacts.DIRTY, COLUMN_UPLOAD, RawContacts.DELETED),
            "${RawContacts._ID}=?", arrayOf(requireNotNull(id).toString()), null)?.use { cursor ->
            cursor.moveToNext() && (cursor.getInt(2) != 0 || isPendingUpload(cursor.getInt(0) != 0, cursor.getString(1)))
        } ?: throw ContactsStorageException("Couldn't read pending contact changes")

    override fun clearDirty(eTag: String?) {
        val values = ContentValues(3)
        if (eTag != null) {
            values.put(AndroidContact.COLUMN_ETAG, eTag)
        }
        values.put(ContactsContract.RawContacts.DIRTY, 0)
        values.putNull(COLUMN_UPLOAD)
        // The upload just made the provider's label memberships the server's labels.
        values.put(COLUMN_CATEGORIES, CATEGORIES_CERTIFIED)

        addressBook.provider?.update(rawContactSyncURI(), values, null, null)

        this.eTag = eTag
    }

    override fun prepareForUpload(fileName: String, uid: String) {
        val values = ContentValues(2)
        values.put(AndroidContact.COLUMN_FILENAME, fileName)
        values.put(AndroidContact.COLUMN_UID, uid)
        addressBook.provider?.update(rawContactSyncURI(), values, null, null)

        contact?.uid = uid
        this.fileName = fileName
    }

    override fun populateData(mimeType: String, row: ContentValues) {
        when (mimeType) {
            CachedGroupMembership.CONTENT_ITEM_TYPE -> cachedGroupMemberships.add(row.getAsLong(CachedGroupMembership.GROUP_ID))
            GroupMembership.CONTENT_ITEM_TYPE -> {
                val groupId = row.getAsLong(GroupMembership.GROUP_ROW_ID)
                val label = categoryGroupTitles()[groupId]
                if (label != null) {
                    // A label group membership is the contact's CATEGORIES value, not a group-vCard membership.
                    contact?.let { if (label !in it.categories) it.categories += label }
                } else
                    groupMemberships.add(groupId)
            }
            UnknownProperties.CONTENT_ITEM_TYPE -> contact?.unknownProperties = row.getAsString(UnknownProperties.UNKNOWN_PROPERTIES)
        }
    }

    override fun add(): Uri {
        val uri = super.add()
        certifyCategories()
        return uri
    }

    override fun update(contact: Contact): Uri {
        val uri = super.update(contact)
        certifyCategories()
        return uri
    }

    /**
     * Replaces only this row's label memberships with [categories], then certifies them. Other rows,
     * group-vCard memberships and the DIRTY flag are untouched; a partial commit stays uncertified.
     */
    fun replaceCategoryProjection(categories: Collection<String>) {
        val book = addressBook as? LocalAddressBook
                ?: throw ContactsStorageException("Label projection needs a SilentSuite address book")
        requireNotNull(id)
        val batch = BatchOperation(book.requireProvider())
        enqueueCategoryReplacement(batch, book, categories)
        batch.commit()
        certifyCategories()
        // A loaded copy no longer matches the provider.
        contact = null
    }

    /** Marks the label memberships complete; called only after the whole write has committed. */
    private fun certifyCategories() {
        val values = ContentValues(1)
        values.put(COLUMN_CATEGORIES, CATEGORIES_CERTIFIED)
        if (addressBook.requireProvider().update(rawContactSyncURI(), values, null, null) != 1)
            throw ContactsStorageException("Couldn't certify the label projection")
    }

    private fun enqueueCategoryReplacement(batch: BatchOperation, book: LocalAddressBook, categories: Collection<String>) {
        val labelGroups = book.categoryGroups().keys
        if (id != null && labelGroups.isNotEmpty())
            batch.enqueue(BatchOperation.CpoBuilder.newDelete(dataSyncURI())
                    .withSelection(
                            "${Data.RAW_CONTACT_ID}=? AND ${Data.MIMETYPE}=? AND " +
                                    "${GroupMembership.GROUP_ROW_ID} IN (${labelGroups.joinToString(",")})",
                            arrayOf(id.toString(), GroupMembership.CONTENT_ITEM_TYPE)
                    )
            )
        for (label in categories.filter { it.isNotBlank() }.distinct())
            batch.enqueue(insertDataBuilder(GroupMembership.RAW_CONTACT_ID)
                    .withValue(GroupMembership.MIMETYPE, GroupMembership.CONTENT_ITEM_TYPE)
                    .withValue(GroupMembership.GROUP_ROW_ID, book.findOrCreateCategoryGroup(label))
            )
        categoryGroupTitles = null
    }

    override fun insertDataRows(batch: BatchOperation) {
        super.insertDataRows(batch)

        (addressBook as? LocalAddressBook)?.let { book ->
            enqueueCategoryReplacement(batch, book, requireNotNull(contact).categories)
        }

        if (id != null) {
            batch.enqueue(BatchOperation.CpoBuilder.newDelete(dataSyncURI())
                    .withSelection(
                            UnknownProperties.RAW_CONTACT_ID + "=? AND " + UnknownProperties.MIMETYPE + "=?",
                            arrayOf(id.toString(), UnknownProperties.CONTENT_ITEM_TYPE)
                    )
            )
        }

        if (contact?.unknownProperties != null) {
            val builder = insertDataBuilder(UnknownProperties.RAW_CONTACT_ID)
                    .withValue(UnknownProperties.MIMETYPE, UnknownProperties.CONTENT_ITEM_TYPE)
                    .withValue(UnknownProperties.UNKNOWN_PROPERTIES, contact?.unknownProperties)
            batch.enqueue(builder)
        }

    }

    fun updateAsDirty(contact: Contact): Uri {
        saveAsDirty = true
        return this.update(contact)
    }

    fun createAsDirty(): Uri {
        saveAsDirty = true
        return this.add()
    }

    override fun buildContact(builder: BatchOperation.CpoBuilder, update: Boolean) {
        super.buildContact(builder, update)
        builder.withValue(ContactsContract.RawContacts.DIRTY, if (saveAsDirty) 1 else 0)
        // Uncertified first: this raw-row operation commits before any membership row can.
        builder.withValue(COLUMN_CATEGORIES, null)
    }


    fun addToGroup(batch: BatchOperation, groupID: Long) {
        batch.enqueue(BatchOperation.CpoBuilder.newInsert(dataSyncURI())
                        .withValue(GroupMembership.MIMETYPE, GroupMembership.CONTENT_ITEM_TYPE)
                        .withValue(GroupMembership.RAW_CONTACT_ID, id)
                        .withValue(GroupMembership.GROUP_ROW_ID, groupID)
        )
        groupMemberships.add(groupID)

        batch.enqueue(BatchOperation.CpoBuilder.newInsert(dataSyncURI())
                        .withValue(CachedGroupMembership.MIMETYPE, CachedGroupMembership.CONTENT_ITEM_TYPE)
                        .withValue(CachedGroupMembership.RAW_CONTACT_ID, id)
                        .withValue(CachedGroupMembership.GROUP_ID, groupID)
        )
        cachedGroupMemberships.add(groupID)
    }

    fun removeGroupMemberships(batch: BatchOperation) {
        batch.enqueue(BatchOperation.CpoBuilder.newDelete(dataSyncURI())
                        .withSelection(
                                Data.RAW_CONTACT_ID + "=? AND " + Data.MIMETYPE + " IN (?,?)",
                                arrayOf(id.toString(), GroupMembership.CONTENT_ITEM_TYPE, CachedGroupMembership.CONTENT_ITEM_TYPE)
                        )
        )
        groupMemberships.clear()
        cachedGroupMemberships.clear()
    }

    /**
     * Returns the IDs of all groups the contact was member of (cached memberships).
     * Cached memberships are kept in sync with memberships by SilentSuite and are used to determine
     * whether a membership has been deleted/added when a raw contact is dirty.
     * @return set of [GroupMembership.GROUP_ROW_ID] (may be empty)
     * @throws ContactsStorageException   on contact provider errors
     * @throws FileNotFoundException      if the current contact can't be found
     */
    fun getCachedGroupMemberships(): Set<Long> {
        contact
        return cachedGroupMemberships
    }

    /**
     * Returns the IDs of all groups the contact is member of.
     * @return set of [GroupMembership.GROUP_ROW_ID]s (may be empty)
     * @throws ContactsStorageException   on contact provider errors
     * @throws FileNotFoundException      if the current contact can't be found
     */
    fun getGroupMemberships(): Set<Long> {
        contact
        return groupMemberships
    }


    // factory

    object Factory: AndroidContactFactory<LocalContact> {
        override fun fromProvider(addressBook: AndroidAddressBook<LocalContact, *>, values: ContentValues) =
                LocalContact(addressBook, values)
    }
}
