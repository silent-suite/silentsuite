export const COLLECTION_TYPE_CALENDAR = 'etebase.vevent' as const;
export const COLLECTION_TYPE_TASKS = 'etebase.vtodo' as const;
export const COLLECTION_TYPE_CONTACTS = 'etebase.vcard' as const;
export const COLLECTION_TYPE_NOTES = 'etebase.md.note' as const;
export const COLLECTION_TYPE_PREFERENCES = 'silentsuite.preferences' as const;
export const COLLECTION_TYPE_LABEL_INDEX = 'silentsuite.labelindex' as const;
export const COLLECTION_TYPE_NOTE_CONTACT_LINKS = 'silentsuite.note-contact-links' as const;
/** Owner approvals for External sharing; listed only by their own type. */
export const COLLECTION_TYPE_SHARING_APPROVALS = 'silentsuite.sharing-approvals' as const;

export type CollectionType =
  | typeof COLLECTION_TYPE_CALENDAR
  | typeof COLLECTION_TYPE_TASKS
  | typeof COLLECTION_TYPE_CONTACTS
  | typeof COLLECTION_TYPE_NOTES
  | typeof COLLECTION_TYPE_PREFERENCES
  | typeof COLLECTION_TYPE_LABEL_INDEX
  | typeof import('./external-caldav-wire.js').EXTERNAL_CALDAV_TYPE;
