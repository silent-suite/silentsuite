import { create } from 'zustand'

const STORAGE_KEY = 'silentsuite-experimental-v1'
const BIRTHDAYS_STORAGE_KEY = 'silentsuite-experimental-birthdays-v1'
const PLANNING_STORAGE_KEY = 'silentsuite-experimental-planning-v1'
const PLANNING_DISPOSITION_STORAGE_KEY = 'silentsuite-experimental-planning-disposition-v1'

/** What the planning view does with a task once its calendar event is confirmed saved. */
export type PlanningDisposition = 'label' | 'complete' | 'delete'
const PLANNING_DISPOSITIONS: readonly PlanningDisposition[] = ['label', 'complete', 'delete']
const PLANNING_DURATION_STORAGE_KEY = 'silentsuite-experimental-planning-duration-v1'
const CONTACTS_MAP_STORAGE_KEY = 'silentsuite-experimental-contacts-map-v1'

/** Contacts map: off, countries only, or countries and cities (a second opt-in). */
export type ContactsMapMode = 'off' | 'countries' | 'cities'
type StoredContactsMapMode = Exclude<ContactsMapMode, 'off'>
const STORED_CONTACTS_MAP_MODES: readonly StoredContactsMapMode[] = ['countries', 'cities']

/** Length of the event a placed task becomes, in whole minutes. */
export const PLANNING_DURATION_DEFAULT = 30
export const PLANNING_DURATION_MIN = 5
export const PLANNING_DURATION_MAX = 1440
export function isValidPlanningDuration(minutes: unknown): minutes is number {
  return typeof minutes === 'number' && Number.isInteger(minutes)
    && minutes >= PLANNING_DURATION_MIN && minutes <= PLANNING_DURATION_MAX
}

interface ExperimentalState {
  hydrated: boolean
  /** Public-key fingerprints only: never email addresses, credentials or note content. */
  notesAccounts: string[]
  /** Public-key fingerprints only, kept under its own key so the Notes format is untouched. */
  birthdayAccounts: string[]
  /** Public-key fingerprints only. */
  planningAccounts: string[]
  /** Per account fingerprint; a missing entry means 'label'. */
  planningDispositions: Record<string, PlanningDisposition>
  /** Per account fingerprint, in minutes; a missing entry means PLANNING_DURATION_DEFAULT. */
  planningDurations: Record<string, number>
  /** Per account fingerprint; a missing entry means off. One key, so turning the map off clears cities in the same write. */
  contactsMapModes: Record<string, StoredContactsMapMode>
  hydrate: () => void
  setNotesEnabled: (accountFingerprint: string, enabled: boolean) => void
  setBirthdaysEnabled: (accountFingerprint: string, enabled: boolean) => void
  setPlanningEnabled: (accountFingerprint: string, enabled: boolean) => void
  setPlanningDisposition: (accountFingerprint: string, disposition: PlanningDisposition) => void
  setPlanningDuration: (accountFingerprint: string, minutes: number) => void
  setContactsMapMode: (accountFingerprint: string, mode: ContactsMapMode) => void
}

function readAccounts(key: string): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (Array.isArray(stored) && stored.every((value) => typeof value === 'string' && value.length > 0)) {
      return [...new Set(stored)]
    }
  } catch {
    // Unavailable or malformed storage must never opt someone in.
  }
  return []
}

function readDispositions(): Record<string, PlanningDisposition> {
  const result: Record<string, PlanningDisposition> = {}
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(PLANNING_DISPOSITION_STORAGE_KEY) ?? 'null')
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      for (const [account, value] of Object.entries(stored)) {
        // Anything unrecognised falls back to the non-destructive default.
        if (account && PLANNING_DISPOSITIONS.includes(value as PlanningDisposition)) result[account] = value as PlanningDisposition
      }
    }
  } catch {
    // Unavailable or malformed storage keeps the default.
  }
  return result
}

function readDurations(): Record<string, number> {
  const result: Record<string, number> = {}
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(PLANNING_DURATION_STORAGE_KEY) ?? 'null')
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      for (const [account, value] of Object.entries(stored)) {
        if (account && isValidPlanningDuration(value)) result[account] = value
      }
    }
  } catch {
    // Unavailable or malformed storage keeps the default.
  }
  return result
}

function readContactsMapModes(): Record<string, StoredContactsMapMode> {
  const result: Record<string, StoredContactsMapMode> = {}
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(CONTACTS_MAP_STORAGE_KEY) ?? 'null')
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      for (const [account, value] of Object.entries(stored)) {
        // Anything unrecognised reads as off, so it can never opt someone in to cities.
        if (account && STORED_CONTACTS_MAP_MODES.includes(value as StoredContactsMapMode)) result[account] = value as StoredContactsMapMode
      }
    }
  } catch {
    // Unavailable or malformed storage keeps the map off.
  }
  return result
}

function updateAccounts(current: string[], accountFingerprint: string, enabled: boolean): string[] {
  const accounts = new Set(current)
  if (enabled) accounts.add(accountFingerprint)
  else accounts.delete(accountFingerprint)
  return [...accounts]
}

export const useExperimentalStore = create<ExperimentalState>((set, get) => ({
  hydrated: false,
  notesAccounts: [],
  birthdayAccounts: [],
  planningAccounts: [],
  planningDispositions: {},
  planningDurations: {},
  contactsMapModes: {},
  hydrate: () => {
    if (get().hydrated || typeof window === 'undefined') return
    set({
      hydrated: true,
      notesAccounts: readAccounts(STORAGE_KEY),
      birthdayAccounts: readAccounts(BIRTHDAYS_STORAGE_KEY),
      planningAccounts: readAccounts(PLANNING_STORAGE_KEY),
      planningDispositions: readDispositions(),
      planningDurations: readDurations(),
      contactsMapModes: readContactsMapModes(),
    })
    // Another tab's contacts map change reaches this one, so a revoked city choice is not kept in an open view.
    window.addEventListener('storage', (event) => {
      if (event.key === CONTACTS_MAP_STORAGE_KEY || event.key === null) set({ contactsMapModes: readContactsMapModes() })
    })
  },
  setNotesEnabled: (accountFingerprint, enabled) => {
    if (!accountFingerprint || !get().hydrated) return
    const notesAccounts = updateAccounts(get().notesAccounts, accountFingerprint, enabled)
    // Persist first: a storage failure is reported by Settings, not a false success.
    localStorage.setItem(STORAGE_KEY, JSON.stringify(notesAccounts))
    set({ notesAccounts })
  },
  setBirthdaysEnabled: (accountFingerprint, enabled) => {
    if (!accountFingerprint || !get().hydrated) return
    const birthdayAccounts = updateAccounts(get().birthdayAccounts, accountFingerprint, enabled)
    localStorage.setItem(BIRTHDAYS_STORAGE_KEY, JSON.stringify(birthdayAccounts))
    set({ birthdayAccounts })
  },
  setPlanningEnabled: (accountFingerprint, enabled) => {
    if (!accountFingerprint || !get().hydrated) return
    const planningAccounts = updateAccounts(get().planningAccounts, accountFingerprint, enabled)
    localStorage.setItem(PLANNING_STORAGE_KEY, JSON.stringify(planningAccounts))
    set({ planningAccounts })
  },
  setPlanningDisposition: (accountFingerprint, disposition) => {
    if (!accountFingerprint || !get().hydrated || !PLANNING_DISPOSITIONS.includes(disposition)) return
    const planningDispositions = { ...get().planningDispositions, [accountFingerprint]: disposition }
    localStorage.setItem(PLANNING_DISPOSITION_STORAGE_KEY, JSON.stringify(planningDispositions))
    set({ planningDispositions })
  },
  setPlanningDuration: (accountFingerprint, minutes) => {
    if (!accountFingerprint || !get().hydrated || !isValidPlanningDuration(minutes)) return
    const planningDurations = { ...get().planningDurations, [accountFingerprint]: minutes }
    localStorage.setItem(PLANNING_DURATION_STORAGE_KEY, JSON.stringify(planningDurations))
    set({ planningDurations })
  },
  setContactsMapMode: (accountFingerprint, mode) => {
    if (!accountFingerprint || !get().hydrated || (mode !== 'off' && !STORED_CONTACTS_MAP_MODES.includes(mode))) return
    // Start from what is stored, not this tab's copy, so a stale tab never restores another account's revoked choice.
    const contactsMapModes = readContactsMapModes()
    if (mode === 'off') delete contactsMapModes[accountFingerprint]
    else contactsMapModes[accountFingerprint] = mode
    // One write for both choices: a failure leaves the stored and in-memory modes as they were.
    localStorage.setItem(CONTACTS_MAP_STORAGE_KEY, JSON.stringify(contactsMapModes))
    set({ contactsMapModes })
  },
}))

export function contactsMapModeFor(state: Pick<ExperimentalState, 'hydrated' | 'contactsMapModes'>, accountFingerprint: string | null | undefined): ContactsMapMode {
  return (state.hydrated && accountFingerprint && state.contactsMapModes[accountFingerprint]) || 'off'
}

export function planningDurationFor(state: Pick<ExperimentalState, 'planningDurations'>, accountFingerprint: string | null | undefined): number {
  const minutes = accountFingerprint ? state.planningDurations[accountFingerprint] : undefined
  return isValidPlanningDuration(minutes) ? minutes : PLANNING_DURATION_DEFAULT
}

export function planningDispositionFor(state: Pick<ExperimentalState, 'planningDispositions'>, accountFingerprint: string | null | undefined): PlanningDisposition {
  return (accountFingerprint && state.planningDispositions[accountFingerprint]) || 'label'
}

/** Synchronous check for non-React callers; reads storage first if needed. */
export function isBirthdaysEnabledFor(accountFingerprint: string | null | undefined): boolean {
  const store = useExperimentalStore.getState()
  store.hydrate()
  const { hydrated, birthdayAccounts } = useExperimentalStore.getState()
  return hydrated && !!accountFingerprint && birthdayAccounts.includes(accountFingerprint)
}
