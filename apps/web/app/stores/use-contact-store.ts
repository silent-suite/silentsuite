'use client'

import { create } from 'zustand'
import type { Contact, SyncStatus } from '@silentsuite/core'
import { useEtebaseStore, type ContactCreateAttempt } from '@/app/stores/use-etebase-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { AccountBoundaryChangedError, getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { requestBirthdayReconcile } from '@/app/lib/birthday-calendar/trigger'
import { assertOfflineQueueAccountGuard, captureOfflineQueueAccountGuard } from '@/app/lib/offline-queue-account'
import { readOutstanding } from '@/app/lib/offline-queue'
import { getSafeErrorDetails } from '@/app/lib/privacy-safe-errors'
import { ImportIncompleteError, ImportReconcileFailedError, type ImportPositionOutcome } from '@/app/lib/import-outcome'
import type { ImportFacts } from '@/app/lib/import-report'
import { showErrorToast } from '@/app/stores/use-toast-store'
import { useContactListStore } from '@/app/stores/use-contact-list-store'
import { useLabelSuggestionsStore } from '@/app/stores/use-label-suggestions-store'

interface NewContact {
  /** The vCard UID to keep (file imports); a fresh one is generated when absent. */
  uid?: string
  displayName: string
  name?: Partial<Contact['name']>
  phones?: Contact['phones']
  emails?: Contact['emails']
  addresses?: Contact['addresses']
  organization?: string
  departments?: string[]
  title?: string
  notes?: string
  birthday?: string | null
  birthdayIsText?: boolean
  photoUrl?: string | null
  photoSourceLine?: string
  categories?: string[]
  favorite?: boolean
  unknownProperties?: string[]
  listId?: string
}

/**
 * A contact with the server revision its vCard was read at (#744), paired from
 * the same SDK item; null when unknown. In memory only: the core Contact type,
 * serializeContact and the display cache never carry it.
 */
export type StoredContact = Contact & { revision: string | null }

export type CreateContactResult =
  | { kind: 'saved'; contact: StoredContact }
  | { kind: 'queued' }
  | { kind: 'rejected' }
  | { kind: 'uncertain'; retry: () => Promise<CreateContactResult> }

/** What the selected detail shows for a contact's unsettled draft (#744 §10). */
export type ContactSaveState = 'pending' | 'queued' | 'refused'

interface ContactState {
  contacts: StoredContact[]
  syncStatus: SyncStatus
  searchQuery: string
  contactSaveStates: Record<string, ContactSaveState>
  /** The running file contact import's progress, so a remounted import page shows it; null when none runs. */
  fileImport: { saved: number; total: number } | null
}

interface ContactActions {
  /** Publishes only a server-confirmed create, in its origin account. */
  createContact: (contact: NewContact) => Promise<CreateContactResult>
  /** Resolves true once the edit is saved remotely or sealed into custody. */
  updateContact: (id: string, patch: Partial<Contact>) => Promise<boolean>
  canWriteContact: (contact: Contact) => boolean
  setContactFavorite: (id: string, value: boolean) => Promise<boolean>
  /** Removes the contact only after the server delete is accepted; resolves false otherwise. */
  deleteContact: (id: string) => Promise<boolean>
  setSearchQuery: (query: string) => void
  /**
   * Resolves the requested count only when every contact was committed and published in the
   * origin account; otherwise rejects with ImportIncompleteError (or the account boundary error).
   */
  /** `options.report` collects retry and failure facts for the screen's problem-report record. */
  importContacts: (newContacts: NewContact[], options?: { fileImport?: FileImportOptions; report?: ImportFacts }) => Promise<number>
  syncFromRemote: (contacts: StoredContact[]) => void
}

function defaultContactListId(): string | undefined {
  const { lists, activeListId } = useContactListStore.getState()
  if (activeListId !== 'all' && lists.some((list) => list.id === activeListId)) return activeListId
  return lists[0]?.id
}

function buildContact(input: NewContact, uid: string, now: Date): Contact {
  return {
    id: uid,
    uid: input.uid ?? uid,
    displayName: input.displayName,
    name: {
      prefix: input.name?.prefix ?? '',
      given: input.name?.given ?? '',
      ...(input.name?.additional ? { additional: input.name.additional } : {}),
      family: input.name?.family ?? '',
      suffix: input.name?.suffix ?? '',
    },
    phones: input.phones ?? [],
    emails: input.emails ?? [],
    addresses: input.addresses ?? [],
    organization: input.organization ?? '',
    ...(input.departments?.length ? { departments: input.departments } : {}),
    title: input.title ?? '',
    notes: input.notes ?? '',
    birthday: input.birthday ?? null,
    ...(input.birthdayIsText === true && input.birthday ? { birthdayIsText: true } : {}),
    photoUrl: input.photoUrl ?? null,
    ...(input.photoSourceLine ? { photoSourceLine: input.photoSourceLine } : {}),
    categories: input.categories ?? [],
    favorite: input.favorite ?? false,
    ...(input.unknownProperties?.length ? { unknownProperties: input.unknownProperties } : {}),
    listId: input.listId ?? defaultContactListId(),
    created_at: now,
    updated_at: now,
  }
}

/**
 * Generation ledger (#744 §10), one per contact with an unsettled or retained
 * draft, tagged with its account epoch. Only the newest generation's remote
 * acceptance publishes a revision and retires the ledger; an older acceptance
 * never stamps or retires a newer draft. A refusal or queued acceptance keeps
 * the draft, overlaid on every remote refresh, until a newer draft is accepted.
 */
interface ContactLedger {
  accountEpoch: number
  unsettled: Set<number>
  latest: number
  draft: StoredContact
  refused: boolean
  queued: boolean
  /**
   * The last record this context saw on the server, with its revision: the
   * record the ledger began on, or the latest accepted draft. A refused draft
   * never reached the server, so a later save or delete is proved against this.
   */
  serverBase: StoredContact
}

const contactLedgers = new Map<string, ContactLedger>()
const contactChains = new Map<string, Promise<unknown>>()
let nextGeneration = 0

function liveLedger(id: string): ContactLedger | undefined {
  const ledger = contactLedgers.get(id)
  if (!ledger) return undefined
  if (!isCurrentAccountEpoch(ledger.accountEpoch)) {
    contactLedgers.delete(id)
    return undefined
  }
  return ledger
}

function saveStateOf(ledger: ContactLedger | undefined): ContactSaveState | undefined {
  if (!ledger) return undefined
  if (ledger.refused) return 'refused'
  if (ledger.unsettled.size > 0) return 'pending'
  return ledger.queued ? 'queued' : undefined
}

/**
 * Created or imported contacts published under an explicit temp id before
 * their item is committed. A temp id is never a server identity: saves and
 * deletes of it are refused, and remote refreshes keep it until it resolves.
 */
const pendingCreates = new Map<string, { accountEpoch: number; record: StoredContact }>()

/** File contact import only: progress and the count of cards already on the server. */
export interface FileImportOptions {
  onProgress?: (saved: number, total: number) => void
  onSkipped?: (count: number) => void
}

/**
 * File-import uploads whose outcome is unknown (a write may still be in flight), by account
 * epoch, concrete collection and vCard UID. A later import of that UID on this page replays the
 * same SDK item, with its original ciphertext and revision, so the server's same-revision
 * check keeps it to one item. Refused and never-sent uploads are never kept.
 */
const uncertainFileImports = new Map<string, { accountEpoch: number; item: unknown; payload: string }>()
const uncertainKey = (accountEpoch: number, collectionUid: string, uid: string) => `${accountEpoch}|${collectionUid}|${uid}`

/** Exported for tests. */
export function _resetUncertainFileImportsForTests(): void {
  uncertainFileImports.clear()
}

/** Account epoch and concrete collection of each running file import: one at a time per pair. */
const runningFileImportTargets = new Set<string>()

export class ImportAlreadyRunningError extends Error {
  constructor() {
    super('A contact import into this list is already running')
    this.name = 'ImportAlreadyRunningError'
  }
}

let runningFileImports = 0
function warnBeforeLeaving(event: BeforeUnloadEvent): void {
  event.preventDefault()
  event.returnValue = ''
}
/** The prompt belongs to the running import, not to the page that started it. */
function holdLeaveGuard(): () => void {
  if (runningFileImports++ === 0 && typeof window !== 'undefined') window.addEventListener('beforeunload', warnBeforeLeaving)
  let released = false
  return () => {
    if (released) return
    released = true
    if (--runningFileImports === 0 && typeof window !== 'undefined') window.removeEventListener('beforeunload', warnBeforeLeaving)
  }
}

/**
 * The mounted detail that owns a contact (#744 §11). A reopened detail
 * replaces the owner, so an older detail's cleanup can never release it; an
 * owner leaves only once its photos and the contact's generations settled.
 */
interface ContactOwner {
  token: object
  accountEpoch: number
  pendingPhotos: number
  releasing: boolean
  /** A field of this detail holds typing not yet handed to a save (#744 §10). */
  fieldDraft: boolean
}

const contactOwners = new Map<string, ContactOwner>()

function ownerFor(id: string, token: object): ContactOwner | undefined {
  const owner = contactOwners.get(id)
  return owner && owner.token === token && isCurrentAccountEpoch(owner.accountEpoch) ? owner : undefined
}

function drainContactOwner(id: string): void {
  const owner = contactOwners.get(id)
  if (!owner || !owner.releasing || owner.pendingPhotos > 0 || owner.fieldDraft) return
  if ((liveLedger(id)?.unsettled.size ?? 0) > 0) return
  contactOwners.delete(id)
  retireSettledOverlay(id)
}

/**
 * #744 §11: once a contact's last owner departed, a ledger kept only for a queued
 * acceptance retires when this account holds no outstanding queue work for it, even
 * if another context acknowledged that work. A refusal, an unsettled generation, a
 * newer owner or remaining custody keeps it.
 */
function retireSettledOverlay(id: string): void {
  const ledger = liveLedger(id)
  if (!ledger || !ledger.queued || ledger.refused || ledger.unsettled.size > 0) return
  const guard = captureOfflineQueueAccountGuard(useEtebaseStore.getState())
  if (!guard) return
  void readOutstanding({ collectionType: 'contacts', itemUid: id }, guard).then((outstanding) => {
    assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
    if (outstanding.length > 0 || contactOwners.has(id) || liveLedger(id) !== ledger) return
    if (!ledger.queued || ledger.refused || ledger.unsettled.size > 0) return
    contactLedgers.delete(id)
    useContactStore.setState((state) => {
      if (!(id in state.contactSaveStates)) return state
      const contactSaveStates = { ...state.contactSaveStates }
      delete contactSaveStates[id]
      return { contactSaveStates }
    })
  }).catch(() => {
    // An unreadable queue or a changed account proves nothing: the overlay stays.
  })
}

export function registerContactOwner(id: string): object {
  const token = {}
  contactOwners.set(id, { token, accountEpoch: getAccountEpoch(), pendingPhotos: 0, releasing: false, fieldDraft: false })
  return token
}

/** Marks or clears this owner's unsaved field typing; a released mark lets the owner drain. */
export function setContactFieldDraft(id: string, token: object, active: boolean): void {
  const owner = ownerFor(id, token)
  if (!owner || owner.fieldDraft === active) return
  owner.fieldDraft = active
  if (!active) drainContactOwner(id)
}

/** Whether the detail that owns the contact in this account holds unsaved field typing. */
export function hasContactFieldDraft(id: string): boolean {
  const owner = contactOwners.get(id)
  return Boolean(owner && isCurrentAccountEpoch(owner.accountEpoch) && owner.fieldDraft)
}

/** The token of the detail that currently owns the contact in this account, if any. */
export function getContactOwner(id: string): object | undefined {
  const owner = contactOwners.get(id)
  return owner && isCurrentAccountEpoch(owner.accountEpoch) ? owner.token : undefined
}

/** Counts a photo before it is processed; false when the token no longer owns the contact. */
export function beginContactPhoto(id: string, token: object): boolean {
  const owner = ownerFor(id, token)
  if (!owner) return false
  owner.pendingPhotos += 1
  return true
}

export function endContactPhoto(id: string, token: object): void {
  const owner = ownerFor(id, token)
  if (!owner) return
  owner.pendingPhotos = Math.max(0, owner.pendingPhotos - 1)
  drainContactOwner(id)
}

export function releaseContactOwnerWhenSettled(id: string, token: object): void {
  const owner = ownerFor(id, token)
  if (!owner) return
  owner.releasing = true
  drainContactOwner(id)
}

/** Account reset: drops every contact draft ledger, save chain, pending create and owner. */
export function resetContactLifecycle(): void {
  contactLedgers.clear()
  contactChains.clear()
  pendingCreates.clear()
  contactOwners.clear()
  // The account boundary retires retry payloads and SDK items held for an uncertain upload,
  // and the previous account's import progress.
  uncertainFileImports.clear()
  useContactStore.setState({ fileImport: null })
}

export const useContactStore = create<ContactState & ContactActions>()(
    (set, get) => {
      /**
       * Imports contacts read from a file. Fixes the account and the concrete destination before
       * reading what is already saved there, leaves out cards whose UID is on the server, and
       * uploads the rest with bounded, retried requests. Outcomes keep original positions.
       */
      const importFileContacts = async (newContacts: NewContact[], options: FileImportOptions, facts?: ImportFacts): Promise<number> => {
        const accountEpoch = getAccountEpoch()
        for (const [key, entry] of uncertainFileImports) if (entry.accountEpoch !== accountEpoch) uncertainFileImports.delete(key)
        const etebase = useEtebaseStore.getState()
        const outcomes: ImportPositionOutcome[] = newContacts.map(() => 'notSent')
        // Concrete destinations are resolved before the first await, so the read and the write
        // address the same collection even when the list is an alias such as 'default'.
        const byList = new Map<string | undefined, number[]>()
        newContacts.forEach((input, position) => {
          const listId = input.listId ?? defaultContactListId()
          byList.set(listId, [...(byList.get(listId) ?? []), position])
        })
        const targets = [...byList].map(([listId, positions]) => ({
          listId,
          positions,
          collectionUid: etebase.account ? etebase.resolveCollectionUid('contacts', listId) : null,
          onServer: new Set<string>(),
        }))
        const incomplete = (): never => {
          const unsaved = outcomes.flatMap((outcome, position) => (outcome === 'notSent' || outcome === 'refused' || outcome === 'uncertain' ? [position] : []))
          throw new ImportIncompleteError(
            outcomes.filter((outcome) => outcome === 'saved').length,
            unsaved,
            outcomes.includes('uncertain'),
            outcomes,
          )
        }
        // Single flight per account and list: an overlapping import could read the same absent UIDs.
        const running = targets.flatMap(({ collectionUid }) => (collectionUid ? [`${accountEpoch}|${collectionUid}`] : []))
        if (running.some((key) => runningFileImportTargets.has(key))) throw new ImportAlreadyRunningError()
        for (const key of running) runningFileImportTargets.add(key)
        set({ fileImport: { saved: 0, total: newContacts.length } })
        const release = holdLeaveGuard()
        try {
          if (!etebase.account) return incomplete()
          const { serializeContact, deserializeContact, savedRevisionOf } = await import('@silentsuite/core')
          if (!isCurrentAccountEpoch(accountEpoch)) throw new AccountBoundaryChangedError()
          for (const target of targets) {
            if (!target.collectionUid) continue
            const onServer = await useEtebaseStore.getState().readCollectionVCardUids('contacts', target.collectionUid, facts)
            if (!isCurrentAccountEpoch(accountEpoch)) throw new AccountBoundaryChangedError()
            if (!onServer) throw new ImportReconcileFailedError()
            target.onServer = onServer
          }
          let skipped = 0
          for (const target of targets) {
            // A destination that vanished during the read has nothing to match; its cards stay not sent.
            if (!target.collectionUid || useEtebaseStore.getState().resolveCollectionUid('contacts', target.collectionUid) !== target.collectionUid) continue
            for (const position of target.positions) {
              const uid = newContacts[position]!.uid
              if (!uid || !target.onServer.has(uid)) continue
              outcomes[position] = 'skipped'
              skipped++
              uncertainFileImports.delete(uncertainKey(accountEpoch, target.collectionUid, uid))
            }
          }
          if (skipped > 0) options.onSkipped?.(skipped)
          const total = outcomes.filter((outcome) => outcome !== 'skipped').length
          // The count drops skipped cards now, not only once the first batch is encrypted.
          if (skipped > 0) set({ fileImport: { saved: 0, total } })
          let savedBefore = 0
          const now = new Date()
          for (const target of targets) {
            const positions = target.positions.filter((position) => outcomes[position] !== 'skipped')
            // A destination that vanished during the read gets nothing sent.
            if (positions.length === 0 || !target.collectionUid) continue
            if (useEtebaseStore.getState().resolveCollectionUid('contacts', target.collectionUid) !== target.collectionUid) continue
            const collectionUid = target.collectionUid
            const replay = new Map<number, unknown>()
            const drafts = positions.map((position, index) => {
              const input = newContacts[position]!
              const tempId = crypto.randomUUID()
              const built = buildContact(input, tempId, now)
              const entry = uncertainFileImports.get(uncertainKey(accountEpoch, collectionUid, built.uid))
              if (entry) replay.set(index, entry.item)
              // A replay uploads its original payload, so the record shows that payload.
              const contact: StoredContact = entry
                ? { ...deserializeContact(entry.payload), id: tempId, listId: built.listId, revision: null }
                : { ...built, revision: null }
              return { position, tempId, contact, content: entry ? entry.payload : serializeContact(built) }
            })
            for (const { tempId, contact } of drafts) pendingCreates.set(tempId, { accountEpoch, record: contact })
            set((state) => ({ contacts: [...state.contacts, ...drafts.map(({ contact }) => contact)] }))
            const committed = new Map<string, string | null>()
            let results: { outcome: 'saved' | 'notSent' | 'refused' | 'uncertain'; item: unknown }[] = []
            try {
              const uids = await useEtebaseStore.getState().createItemsBatch(
                'contacts',
                drafts.map(({ tempId, content }) => ({ content, tempId })),
                collectionUid,
                (tempId, item) => {
                  if (isCurrentAccountEpoch(accountEpoch)) committed.set(tempId, savedRevisionOf(item))
                },
                {
                  fileImport: {
                    replay,
                    onProgress: (saved) => {
                      if (isCurrentAccountEpoch(accountEpoch)) set({ fileImport: { saved: savedBefore + saved, total } })
                      options.onProgress?.(savedBefore + saved, total)
                    },
                    onSettled: (settled) => { results = settled },
                  },
                  report: facts,
                },
              )
              if (!isCurrentAccountEpoch(accountEpoch)) throw new AccountBoundaryChangedError()
              const committedRecords = new Map<StoredContact, StoredContact>()
              drafts.forEach(({ position, tempId, contact, content }, index) => {
                const outcome = results[index]?.outcome ?? 'notSent'
                const key = uncertainKey(accountEpoch, collectionUid, contact.uid)
                const itemUid = uids[index]
                if (outcome === 'saved' && itemUid && committed.has(tempId)) {
                  committedRecords.set(contact, { ...contact, id: itemUid, revision: committed.get(tempId) ?? null })
                  outcomes[position] = 'saved'
                  uncertainFileImports.delete(key)
                } else if (outcome === 'uncertain' && results[index]?.item) {
                  outcomes[position] = 'uncertain'
                  uncertainFileImports.set(key, { accountEpoch, item: results[index]!.item, payload: content })
                } else {
                  outcomes[position] = outcome === 'saved' ? 'uncertain' : outcome
                  if (outcome !== 'uncertain') uncertainFileImports.delete(key)
                }
              })
              savedBefore += committedRecords.size
              // Unacknowledged temp records of this import leave the list; acknowledged ones are replaced.
              const temps = new Set(drafts.filter(({ position }) => outcomes[position] !== 'saved').map(({ contact }) => contact))
              set((state) => ({
                contacts: state.contacts
                  .filter((record) => !temps.has(record))
                  .map((record) => committedRecords.get(record) ?? record),
              }))
              if (committedRecords.size > 0) {
                void useLabelSuggestionsStore.getState().recordUsage('contacts', [...committedRecords.values()].flatMap((contact) => contact.categories ?? []))
              }
            } finally {
              for (const { tempId, contact } of drafts) if (pendingCreates.get(tempId)?.record === contact) pendingCreates.delete(tempId)
            }
            if (outcomes.some((outcome) => outcome === 'refused' || outcome === 'uncertain')) break
          }
          const saved = outcomes.filter((outcome) => outcome === 'saved').length
          if (saved === total) return saved
          return incomplete()
        } finally {
          for (const key of running) runningFileImportTargets.delete(key)
          // Only this account's own imports keep its progress shown.
          const ownRunning = [...runningFileImportTargets].some((key) => key.startsWith(`${accountEpoch}|`))
          if (!ownRunning && isCurrentAccountEpoch(accountEpoch)) set({ fileImport: null })
          release()
        }
      }

      const publishSaveState = (id: string) => {
        const next = saveStateOf(liveLedger(id))
        set((state) => {
          if (state.contactSaveStates[id] === next) return state
          const contactSaveStates = { ...state.contactSaveStates }
          if (next) contactSaveStates[id] = next
          else delete contactSaveStates[id]
          return { contactSaveStates }
        })
      }

      const startGeneration = (id: string, draft: StoredContact, base: StoredContact): number => {
        const generation = ++nextGeneration
        // A new draft carries an earlier refusal until it is itself accepted remotely.
        const ledger = liveLedger(id) ?? { accountEpoch: getAccountEpoch(), unsettled: new Set<number>(), latest: 0, draft, refused: false, queued: false, serverBase: base }
        ledger.unsettled.add(generation)
        ledger.latest = generation
        ledger.draft = draft
        contactLedgers.set(id, ledger)
        set((state) => ({ contacts: state.contacts.map((contact) => (contact.id === id ? draft : contact)) }))
        publishSaveState(id)
        return generation
      }

      /** Settles one generation; only its own outcome is applied. */
      const settleGeneration = (
        id: string,
        generation: number,
        outcome: { kind: 'remote'; etag: string; draft: StoredContact } | { kind: 'queued' } | { kind: 'refused' } | { kind: 'failed'; base: StoredContact },
        /** A favorite intent: its star value and the base it was toggled on. */
        star?: { value: boolean; base: StoredContact },
      ) => {
        const ledger = liveLedger(id)
        if (!ledger || !ledger.unsettled.delete(generation)) return
        if (outcome.kind === 'remote') {
          // Saves dispatch in order, so this is now the newest record on the server.
          ledger.serverBase = { ...outcome.draft, revision: outcome.etag }
          // An older acceptance leaves the newer draft, its state and revision alone.
          if (generation === ledger.latest) {
            const saved: StoredContact = { ...ledger.draft, revision: outcome.etag }
            set((state) => ({ contacts: state.contacts.map((contact) => (contact.id === id ? saved : contact)) }))
            ledger.draft = saved
            ledger.refused = false
            ledger.queued = false
            if (ledger.unsettled.size === 0) contactLedgers.delete(id)
          }
        } else if (outcome.kind === 'queued') {
          ledger.queued = true
        } else if (star) {
          // A favorite that was not accepted reverts only its own live star (#744 §11).
          const live = get().contacts.find((contact) => contact.id === id)
          const onlyThisStar = generation === ledger.latest && ledger.unsettled.size === 0 && !ledger.refused && !ledger.queued
          if (onlyThisStar && live === ledger.draft) {
            // A star-only draft retires: the record returns to its base, revision included.
            contactLedgers.delete(id)
            set((state) => ({ contacts: state.contacts.map((contact) => (contact === live ? star.base : contact)) }))
          } else {
            const revert = (record: StoredContact) => (record.favorite === star.value ? { ...record, favorite: star.base.favorite } : record)
            if (live && live.favorite === star.value) {
              const reverted = revert(live)
              set((state) => ({ contacts: state.contacts.map((contact) => (contact === live ? reverted : contact)) }))
              if (ledger.draft === live) ledger.draft = reverted
            } else {
              ledger.draft = revert(ledger.draft)
            }
          }
        } else if (outcome.kind === 'refused') {
          ledger.refused = true
        } else if (generation === ledger.latest && ledger.unsettled.size === 0 && !ledger.refused && !ledger.queued) {
          // Nothing was accepted or refused: only this generation's own draft rolls back.
          contactLedgers.delete(id)
          const draft = ledger.draft
          set((state) => ({ contacts: state.contacts.map((contact) => (contact === draft ? outcome.base : contact)) }))
        }
        publishSaveState(id)
        drainContactOwner(id)
      }

      /**
       * Saves a contact at its captured record base (#744 §8). The account guard,
       * the base and the draft are fixed before the first await, so a later save
       * sees this one's draft; the complete vCard witness is serialized from that
       * captured base. Ordinary and photo fields are never sealed; a favorite alone
       * may be. Saves of one contact dispatch in order.
       */
      const saveContact = async (id: string, patch: Partial<Contact>, sealIntent?: 'favorite'): Promise<boolean> => {
        const accountEpoch = getAccountEpoch()
        const guard = captureOfflineQueueAccountGuard(useEtebaseStore.getState())
        if (!guard) return false
        const base = get().contacts.find((contact) => contact.id === id)
        if (!base) return false
        // A settled refused draft never reached the server, so its text and null
        // revision can never prove a later save: that save is proved against the
        // last server record instead, and a newer remote record still refuses it.
        // While an earlier save is unsettled, the shown draft stays the base so the
        // saves chain. A favorite keeps the shown record, so custody never seals
        // refused fields.
        const refusedLedger = liveLedger(id)
        const proof = sealIntent !== 'favorite' && refusedLedger?.refused && refusedLedger.unsettled.size === 0
          ? refusedLedger.serverBase
          : base
        const draft: StoredContact = { ...base, ...patch, updated_at: new Date(), revision: null }
        if ('photoUrl' in patch) {
          delete draft.photoSourceLine
          delete draft.photoIsUri
        }
        // A birthday set without its own type is a date: a text type read with
        // the previous value must not carry over to it.
        if ('birthday' in patch && !('birthdayIsText' in patch)) delete draft.birthdayIsText
        const star = sealIntent === 'favorite'
          ? { value: draft.favorite === true, base: { ...base, favorite: base.favorite === true } }
          : undefined
        const generation = startGeneration(id, draft, base)
        const persist = async (): Promise<boolean> => {
          let savedEtag: string | null = null
          let refused = false
          let offlineFavorite = false
          let outcome: 'remote' | 'queued' | false = false
          try {
            const { serializeContact } = await import('@silentsuite/core')
            // The account that captured the draft must still be the one dispatching it.
            assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
            const witness = serializeContact(proof)
            const content = serializeContact(draft)
            outcome = await useEtebaseStore.getState().updateItem('contacts', id, content, {
              contactBase: { revision: proof.revision, witness },
              sealIntent,
              collectionUid: base.listId,
              suppressErrorToast: true,
              onSaved: (etag) => { savedEtag = etag },
              onRefused: () => { refused = true },
              onOfflineFavoriteRefused: () => { offlineFavorite = true },
            })
          } catch (err) {
            if (!isCurrentAccountEpoch(accountEpoch)) return false
            if (err instanceof AccountBoundaryChangedError) {
              // The owning account moved on before dispatch: quietly withdraw this draft.
              settleGeneration(id, generation, { kind: 'failed', base }, star)
              return false
            }
            console.error('[contact-store] Failed to save contact', getSafeErrorDetails(err))
          }
          if (!isCurrentAccountEpoch(accountEpoch)) return false
          if (outcome === 'remote' && savedEtag) settleGeneration(id, generation, { kind: 'remote', etag: savedEtag, draft })
          else if (outcome === 'queued') settleGeneration(id, generation, { kind: 'queued' })
          else if (refused) settleGeneration(id, generation, { kind: 'refused' }, star)
          else settleGeneration(id, generation, { kind: 'failed', base }, star)
          if (outcome === false) {
            if (offlineFavorite) showErrorToast('Connect to the internet to change Favorites.')
            else showErrorToast(sealIntent === 'favorite' ? 'Failed to update favorite. Please try again.' : 'Failed to save contact. Please try again.')
            return false
          }
          // Only a server-confirmed save; queued or failed saves are not remote confirmation.
          if (outcome === 'remote') requestBirthdayReconcile(accountEpoch)
          void useLabelSuggestionsStore.getState().recordUsage('contacts', draft.categories ?? [])
          return true
        }
        const previous = contactChains.get(id) ?? Promise.resolve()
        const mutation = previous.catch(() => undefined).then(persist)
        contactChains.set(id, mutation)
        try {
          return await mutation
        } finally {
          if (contactChains.get(id) === mutation) contactChains.delete(id)
        }
      }

      return {
      contacts: [],
      syncStatus: 'synced' as SyncStatus,
      searchQuery: '',
      contactSaveStates: {},
      fileImport: null,

      createContact: async (newContact: NewContact) => {
        const guard = captureOfflineQueueAccountGuard(useEtebaseStore.getState())
        if (!guard || !useAuthStore.getState().canWrite()) return { kind: 'rejected' }
        const draft = buildContact(newContact, crypto.randomUUID(), new Date())
        const { serializeContact, savedRevisionOf } = await import('@silentsuite/core')
        const content = serializeContact(draft)
        const attempt: ContactCreateAttempt = {}

        const persist = async (): Promise<CreateContactResult> => {
          const etebase = useEtebaseStore.getState()
          assertOfflineQueueAccountGuard(guard, etebase)
          const unresolved = (): CreateContactResult => attempt.unconfirmed
            ? { kind: 'uncertain', retry: persist }
            : { kind: 'rejected' }
          if (!useAuthStore.getState().canWrite()) return unresolved()

          let queued = false
          let revision: string | null = null
          const itemUid = await etebase.createItem('contacts', content, draft.id, draft.listId, undefined, (item) => {
            revision = savedRevisionOf(item)
          }, {
            contactAttempt: attempt,
            suppressErrorToast: true,
            onQueued: () => { queued = true },
          })
          assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
          if (!itemUid) return queued ? { kind: 'queued' } : unresolved()

          const synced = get().contacts.find((contact) => contact.id === itemUid)
          const contact: StoredContact = synced ?? { ...draft, id: itemUid, revision }
          if (!synced) set((state) => ({ contacts: [...state.contacts, contact] }))
          assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
          void useLabelSuggestionsStore.getState().recordUsage('contacts', draft.categories ?? [])
          requestBirthdayReconcile(guard.accountEpoch)
          return { kind: 'saved', contact }
        }

        return persist()
      },

      updateContact: async (id: string, patch: Partial<Contact>) => {
        if (!useAuthStore.getState().canWrite()) throw new Error('Your subscription has ended. Upgrade to make changes.')
        return saveContact(id, patch)
      },

      canWriteContact: (contact: Contact) => {
        if (!useAuthStore.getState().canWrite()) return false
        const list = useContactListStore.getState().lists.find((entry) => entry.id === contact.listId)
        return list?.accessLevel === 1 || list?.accessLevel === 2
      },

      setContactFavorite: async (id: string, value: boolean) => {
        const contact = get().contacts.find((entry) => entry.id === id)
        if (!contact || !get().canWriteContact(contact)) return false
        if ((contact.favorite === true) === value) return true
        // A favorite alone may be sealed into custody, through the same record base.
        return saveContact(id, { favorite: value }, 'favorite')
      },

      deleteContact: async (id: string) => {
        if (!useAuthStore.getState().canWrite()) throw new Error('Your subscription has ended. Upgrade to make changes.')
        const contact = get().contacts.find((c) => c.id === id)
        const accountEpoch = getAccountEpoch()
        const etebase = useEtebaseStore.getState()
        if (!contact || !etebase.account) return false
        // An identity this context cannot prove on the server is refused, never queued (#744 C3).
        if (!etebase.itemCache.has(id)) return false
        // #744 §9 C1: a drafted contact or an unknown revision refuses; otherwise delete only at the revision shown.
        // A settled refused draft never reached the server: delete at the last server record it was drafted on.
        const ledger = liveLedger(id)
        const settledRefusal = ledger?.refused && ledger.unsettled.size === 0 && !ledger.queued ? ledger : undefined
        if (ledger && !settledRefusal) return false
        const target = settledRefusal ? settledRefusal.serverBase : contact
        const latestAtDelete = settledRefusal?.latest
        if (!target.revision) return false
        try {
          const outcome = await etebase.deleteItem('contacts', id, {
            collectionUid: target.listId,
            conditional: true,
            expectedRevision: target.revision,
          })
          if (!isCurrentAccountEpoch(accountEpoch) || outcome === false) return false
        } catch (err) {
          if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return false
          console.error('[contact-store] Failed to sync contact deletion to Etebase', getSafeErrorDetails(err))
          showErrorToast('Failed to delete contact. Please try again.')
          return false
        }
        // A draft begun while the delete was in flight stays shown with its own save state, as
        // does unsaved typing still in an open field; the server copy is gone, so that draft is
        // refused visibly, never dropped silently. The refused draft this delete replaced retires.
        if (settledRefusal && liveLedger(id) === settledRefusal && settledRefusal.latest === latestAtDelete) contactLedgers.delete(id)
        if (liveLedger(id) || hasContactFieldDraft(id)) return true
        // Not optimistic: the contact leaves the list only once the delete is accepted.
        set((state) => ({ contacts: state.contacts.filter((c) => c.id !== id) }))
        requestBirthdayReconcile(accountEpoch)
        publishSaveState(id)
        return true
      },

      setSearchQuery: (query: string) => set({ searchQuery: query }),

      importContacts: async (newContacts: NewContact[], options?: { fileImport?: FileImportOptions; report?: ImportFacts }) => {
        if (!useAuthStore.getState().canWrite()) throw new Error('Your subscription has ended. Upgrade to make changes.')
        if (newContacts.length === 0) return 0
        const facts = options?.report
        if (options?.fileImport) return importFileContacts(newContacts, options.fileImport, facts)
        // The origin account is fixed before the first await.
        const accountEpoch = getAccountEpoch()
        const now = new Date()
        // Published at once under explicit temp ids with no revision; each is replaced only
        // by its own committed item, in the origin account (#744 §8).
        const drafts = newContacts.map((input, position) => {
          const tempId = crypto.randomUUID()
          return { position, tempId, contact: { ...buildContact(input, tempId, now), revision: null } as StoredContact }
        })
        for (const { tempId, contact } of drafts) pendingCreates.set(tempId, { accountEpoch, record: contact })
        set((state) => ({ contacts: [...state.contacts, ...drafts.map(({ contact }) => contact)] }))
        const settleDrafts = () => {
          for (const { tempId, contact } of drafts) if (pendingCreates.get(tempId)?.record === contact) pendingCreates.delete(tempId)
        }
        // Input positions committed and published in the origin account; the rest are rolled back.
        const acknowledged = new Set<number>()
        let sent = false
        /**
         * Rejects with what was acknowledged. Only this import's own unacknowledged temp records
         * leave the list, and only while the origin account is still current.
         */
        const rejectIncomplete = (): never => {
          const unsaved = drafts.filter(({ position }) => !acknowledged.has(position))
          if (isCurrentAccountEpoch(accountEpoch)) {
            const temps = new Set(unsaved.map(({ contact }) => contact))
            set((state) => {
              const remaining = state.contacts.filter((record) => !temps.has(record))
              return remaining.length === state.contacts.length ? state : { contacts: remaining }
            })
          }
          throw new ImportIncompleteError(acknowledged.size, unsaved.map(({ position }) => position), sent)
        }
        const etebase = useEtebaseStore.getState()
        if (!etebase.account) {
          settleDrafts()
          return rejectIncomplete()
        }
        const { serializeContact, savedRevisionOf } = await import('@silentsuite/core')
        if (!isCurrentAccountEpoch(accountEpoch)) throw new AccountBoundaryChangedError()

        const groups = new Map<string | undefined, typeof drafts>()
        for (const draft of drafts) groups.set(draft.contact.listId, [...(groups.get(draft.contact.listId) ?? []), draft])
        try {
          for (const [targetCollectionUid, group] of groups) {
            if (!isCurrentAccountEpoch(accountEpoch)) throw new AccountBoundaryChangedError()
            const committed = new Map<string, string | null>()
            sent = true
            const uids = await etebase.createItemsBatch(
              'contacts',
              group.map(({ tempId, contact }) => ({ content: serializeContact(contact), tempId })),
              targetCollectionUid,
              (tempId, item) => {
                if (isCurrentAccountEpoch(accountEpoch)) committed.set(tempId, savedRevisionOf(item))
              },
              { report: facts },
            )
            if (!isCurrentAccountEpoch(accountEpoch)) throw new AccountBoundaryChangedError()
            // Only items the server acknowledged in this account replace their temp records,
            // each with its own revision; the rest stay local under their temp ids.
            const committedRecords = new Map<StoredContact, StoredContact>()
            group.forEach(({ position, tempId, contact }, index) => {
              const itemUid = uids[index]
              if (!itemUid || !committed.has(tempId)) return
              committedRecords.set(contact, { ...contact, id: itemUid, revision: committed.get(tempId) ?? null })
              acknowledged.add(position)
            })
            if (committedRecords.size === 0) continue
            set((state) => ({ contacts: state.contacts.map((record) => committedRecords.get(record) ?? record) }))
            void useLabelSuggestionsStore.getState().recordUsage('contacts', [...committedRecords.values()].flatMap((contact) => contact.categories ?? []))
          }
        } catch (err) {
          if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) throw new AccountBoundaryChangedError()
          console.error('[contact-store] Failed to batch import contacts', getSafeErrorDetails(err))
        } finally {
          settleDrafts()
        }
        if (acknowledged.size === drafts.length) return drafts.length
        return rejectIncomplete()
      },

      syncFromRemote: (remoteContacts: StoredContact[]) => {
        // Unsettled and retained drafts stay over the remote copy; a missing one is appended.
        const ids = new Set(remoteContacts.map((contact) => contact.id))
        const merged = remoteContacts.map((contact) => liveLedger(contact.id)?.draft ?? contact)
        for (const id of [...contactLedgers.keys()]) {
          const ledger = liveLedger(id)
          if (ledger && !ids.has(id)) merged.push(ledger.draft)
        }
        // A contact still being created stays visible under its temp id until it resolves.
        const visible = new Set(get().contacts)
        for (const [tempId, pending] of pendingCreates) {
          if (isCurrentAccountEpoch(pending.accountEpoch) && !ids.has(tempId) && visible.has(pending.record)) merged.push(pending.record)
        }
        // A focused field has not handed its typing to the ledger yet. Keep its
        // existing display record on omission until blur saves it or its owner leaves.
        const mergedIds = new Set(merged.map((contact) => contact.id))
        for (const contact of get().contacts) {
          if (!mergedIds.has(contact.id) && hasContactFieldDraft(contact.id)) {
            merged.push(contact)
            mergedIds.add(contact.id)
          }
        }
        set({ contacts: merged, syncStatus: 'synced' })
      },
      }
    },
)

/**
 * #744: this account's sealed favorite was replayed and its exact record acknowledged.
 * A ledger kept only for that queued acceptance retires; an unsettled generation or a
 * pending photo keeps it, and sealed custody is not touched here. A refused draft
 * stays shown and refused, but the queue no longer holds work for it, and when the
 * favorite was written over this context's last server record, a later save or
 * delete is proved against the record the favorite wrote.
 */
export function contactSealedFavoriteAcknowledged(id: string, accepted?: { over: string; record: StoredContact }): void {
  const ledger = liveLedger(id)
  if (!ledger || !ledger.queued || ledger.unsettled.size > 0) return
  if (ledger.refused) {
    if (accepted && ledger.serverBase.revision === accepted.over) ledger.serverBase = accepted.record
    // The shown save state stays 'refused'.
    ledger.queued = false
    return
  }
  const owner = contactOwners.get(id)
  if (owner && isCurrentAccountEpoch(owner.accountEpoch) && owner.pendingPhotos > 0) return
  contactLedgers.delete(id)
  useContactStore.setState((state) => {
    if (!(id in state.contactSaveStates)) return state
    const contactSaveStates = { ...state.contactSaveStates }
    delete contactSaveStates[id]
    return { contactSaveStates }
  })
  drainContactOwner(id)
}

export function getFilteredContacts(contacts: Contact[], query: string): Contact[] {
  if (!query.trim()) return contacts
  const q = query.toLowerCase()
  return contacts.filter((c) => {
    const searchable = [
      c.displayName, c.name.given, c.name.family, c.organization,
      ...c.emails.map((e) => e.value), ...c.phones.map((p) => p.value),
      ...(c.categories ?? []),
    ].join(' ').toLowerCase()
    return searchable.includes(q)
  })
}

export type { NewContact }
