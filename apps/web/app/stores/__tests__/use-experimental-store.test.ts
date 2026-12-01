import { beforeEach, describe, expect, it, vi } from 'vitest'
import { contactsMapModeFor, isBirthdaysEnabledFor, planningDispositionFor, planningDurationFor, useExperimentalStore } from '../use-experimental-store'

const key = 'silentsuite-experimental-v1'
const birthdaysKey = 'silentsuite-experimental-birthdays-v1'

beforeEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
  useExperimentalStore.setState({ hydrated: false, notesAccounts: [], birthdayAccounts: [] })
})

describe('experimental preferences', () => {
  it('defaults off, persists explicit choices, and restores after a reload', () => {
    useExperimentalStore.getState().hydrate()
    expect(useExperimentalStore.getState().notesAccounts).toEqual([])
    useExperimentalStore.getState().setNotesEnabled('account-a', true)
    useExperimentalStore.getState().setNotesEnabled('account-b', true)
    useExperimentalStore.getState().setNotesEnabled('account-a', false)
    useExperimentalStore.setState({ hydrated: false, notesAccounts: [], birthdayAccounts: [] })
    useExperimentalStore.getState().hydrate()
    expect(useExperimentalStore.getState().notesAccounts).toEqual(['account-b'])
  })

  it.each(['not-json', 'true', '{}', '[true]', '["account-a", null]', '[""]'])('fails closed for malformed storage %s', (value) => {
    localStorage.setItem(key, value)
    useExperimentalStore.getState().hydrate()
    expect(useExperimentalStore.getState()).toMatchObject({ hydrated: true, notesAccounts: [] })
  })

  it('does not overwrite storage during hydration or before it', () => {
    localStorage.setItem(key, '["account-a"]')
    const write = vi.spyOn(Storage.prototype, 'setItem')
    useExperimentalStore.getState().setNotesEnabled('account-b', true)
    useExperimentalStore.getState().hydrate()
    expect(write).not.toHaveBeenCalled()
    expect(useExperimentalStore.getState().notesAccounts).toEqual(['account-a'])
  })

  it('allows a safe default when reading storage fails, but does not claim a failed write succeeded', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked') })
    useExperimentalStore.getState().hydrate()
    expect(useExperimentalStore.getState().hydrated).toBe(true)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked') })
    expect(() => useExperimentalStore.getState().setNotesEnabled('account-a', true)).toThrow()
    expect(useExperimentalStore.getState().notesAccounts).toEqual([])
  })

  it('keeps the Birthdays choice per account under its own key, off by default', () => {
    expect(isBirthdaysEnabledFor('account-a')).toBe(false)
    useExperimentalStore.getState().setBirthdaysEnabled('account-a', true)
    useExperimentalStore.getState().setBirthdaysEnabled('account-b', true)
    useExperimentalStore.getState().setBirthdaysEnabled('account-b', false)
    expect(localStorage.getItem(key)).toBeNull()
    expect(JSON.parse(localStorage.getItem(birthdaysKey)!)).toEqual(['account-a'])
    useExperimentalStore.setState({ hydrated: false, notesAccounts: [], birthdayAccounts: [] })
    expect(isBirthdaysEnabledFor('account-a')).toBe(true)
    expect(isBirthdaysEnabledFor('account-b')).toBe(false)
    expect(isBirthdaysEnabledFor(null)).toBe(false)
    expect(useExperimentalStore.getState().notesAccounts).toEqual([])
  })

  it('does not change Notes when Birthdays is toggled, or Birthdays when Notes is', () => {
    localStorage.setItem(key, '["account-a"]')
    useExperimentalStore.getState().hydrate()
    useExperimentalStore.getState().setBirthdaysEnabled('account-b', true)
    useExperimentalStore.getState().setNotesEnabled('account-a', false)
    expect(localStorage.getItem(key)).toBe('[]')
    expect(localStorage.getItem(birthdaysKey)).toBe('["account-b"]')
  })

  it.each(['not-json', 'true', '{}', '[true]', '["account-a", null]', '[""]'])('fails closed for malformed Birthdays storage %s', (value) => {
    localStorage.setItem(birthdaysKey, value)
    localStorage.setItem(key, '["account-a"]')
    expect(isBirthdaysEnabledFor('account-a')).toBe(false)
    expect(useExperimentalStore.getState()).toMatchObject({ hydrated: true, notesAccounts: ['account-a'], birthdayAccounts: [] })
  })

  it('keeps Birthdays off when storage cannot be read, and does not claim a failed write succeeded', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked') })
    expect(isBirthdaysEnabledFor('account-a')).toBe(false)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked') })
    expect(() => useExperimentalStore.getState().setBirthdaysEnabled('account-a', true)).toThrow()
    expect(isBirthdaysEnabledFor('account-a')).toBe(false)
  })

  it('keeps the planning view off and its disposition non-destructive by default, per account', () => {
    useExperimentalStore.getState().hydrate()
    const state = () => useExperimentalStore.getState()
    expect(state().planningAccounts).toEqual([])
    expect(planningDispositionFor(state(), 'account-a')).toBe('label')
    state().setPlanningEnabled('account-a', true)
    state().setPlanningDisposition('account-a', 'delete')
    useExperimentalStore.setState({ hydrated: false, planningAccounts: [], planningDispositions: {} })
    state().hydrate()
    expect(state().planningAccounts).toEqual(['account-a'])
    expect(planningDispositionFor(state(), 'account-a')).toBe('delete')
    expect(planningDispositionFor(state(), 'account-b')).toBe('label')
    expect(state().notesAccounts).toEqual([])
  })

  it.each(['not-json', '[]', '{"account-a":"purge"}', '{"account-a":1}'])('falls back to labelling for malformed disposition storage %s', (value) => {
    localStorage.setItem('silentsuite-experimental-planning-disposition-v1', value)
    useExperimentalStore.getState().hydrate()
    expect(planningDispositionFor(useExperimentalStore.getState(), 'account-a')).toBe('label')
  })

  it('keeps the planning event length per account, 30 minutes by default, and refuses invalid lengths', () => {
    useExperimentalStore.getState().hydrate()
    const state = () => useExperimentalStore.getState()
    expect(planningDurationFor(state(), 'account-a')).toBe(30)
    state().setPlanningDuration('account-a', 45)
    for (const bad of [0, 4, 1441, 12.5, Number.NaN]) state().setPlanningDuration('account-a', bad)
    useExperimentalStore.setState({ hydrated: false, planningDurations: {} })
    state().hydrate()
    expect(planningDurationFor(state(), 'account-a')).toBe(45)
    expect(planningDurationFor(state(), 'account-b')).toBe(30)
  })

  it.each(['not-json', '[]', '{"account-a":0}', '{"account-a":"60"}', '{"account-a":2000}'])('falls back to 30 minutes for malformed length storage %s', (value) => {
    localStorage.setItem('silentsuite-experimental-planning-duration-v1', value)
    useExperimentalStore.getState().hydrate()
    expect(planningDurationFor(useExperimentalStore.getState(), 'account-a')).toBe(30)
  })
})

describe('contacts map preference', () => {
  const mapKey = 'silentsuite-experimental-contacts-map-v1'
  const reload = () => {
    useExperimentalStore.setState({ hydrated: false, contactsMapModes: {} })
    useExperimentalStore.getState().hydrate()
  }
  const modeOf = (account: string) => contactsMapModeFor(useExperimentalStore.getState(), account)

  beforeEach(() => useExperimentalStore.setState({ hydrated: false, contactsMapModes: {} }))

  it('is off by default and keeps each account separate across a reload', () => {
    useExperimentalStore.getState().hydrate()
    expect(modeOf('account-a')).toBe('off')
    useExperimentalStore.getState().setContactsMapMode('account-a', 'cities')
    useExperimentalStore.getState().setContactsMapMode('account-b', 'countries')
    reload()
    expect(modeOf('account-a')).toBe('cities')
    expect(modeOf('account-b')).toBe('countries')
    expect(contactsMapModeFor(useExperimentalStore.getState(), null)).toBe('off')
  })

  it('clears cities in the same write that turns the map off', () => {
    useExperimentalStore.getState().hydrate()
    useExperimentalStore.getState().setContactsMapMode('account-a', 'cities')
    useExperimentalStore.getState().setContactsMapMode('account-b', 'cities')
    const write = vi.spyOn(Storage.prototype, 'setItem')
    useExperimentalStore.getState().setContactsMapMode('account-a', 'off')
    expect(write).toHaveBeenCalledTimes(1)
    reload()
    useExperimentalStore.getState().setContactsMapMode('account-a', 'countries')
    expect(modeOf('account-a')).toBe('countries')
    expect(modeOf('account-b')).toBe('cities')
  })

  it('keeps the previous choice when the write fails', () => {
    useExperimentalStore.getState().hydrate()
    useExperimentalStore.getState().setContactsMapMode('account-a', 'cities')
    useExperimentalStore.getState().setContactsMapMode('account-b', 'countries')
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    expect(() => useExperimentalStore.getState().setContactsMapMode('account-a', 'off')).toThrow('quota')
    expect(modeOf('account-a')).toBe('cities')
    vi.restoreAllMocks()
    reload()
    expect(modeOf('account-a')).toBe('cities')
    expect(modeOf('account-b')).toBe('countries')
  })

  it.each(['not-json', '[]', '"cities"', '{"account-a":"all"}', '{"account-a":true}', '{"":"cities"}'])('reads %s as off', (value) => {
    localStorage.setItem(mapKey, value)
    useExperimentalStore.getState().hydrate()
    expect(modeOf('account-a')).toBe('off')
    expect(modeOf('')).toBe('off')
  })

  it('ignores writes before hydration and unknown modes', () => {
    const write = vi.spyOn(Storage.prototype, 'setItem')
    useExperimentalStore.getState().setContactsMapMode('account-a', 'cities')
    useExperimentalStore.getState().hydrate()
    useExperimentalStore.getState().setContactsMapMode('account-a', 'everything' as never)
    expect(write).not.toHaveBeenCalled()
    expect(modeOf('account-a')).toBe('off')
  })
})

describe('contacts map preference across tabs', () => {
  const mapKey = 'silentsuite-experimental-contacts-map-v1'
  async function openTab() {
    vi.resetModules()
    const store = await import('../use-experimental-store')
    store.useExperimentalStore.getState().hydrate()
    return store
  }

  it('never writes back a choice another tab revoked', async () => {
    localStorage.setItem(mapKey, JSON.stringify({ 'account-a': 'cities' }))
    const tab1 = await openTab()
    const tab2 = await openTab()
    tab1.useExperimentalStore.getState().setContactsMapMode('account-a', 'off')
    expect(JSON.parse(localStorage.getItem(mapKey)!)).toEqual({})
    tab2.useExperimentalStore.getState().setContactsMapMode('account-b', 'countries')
    expect(JSON.parse(localStorage.getItem(mapKey)!)).toEqual({ 'account-b': 'countries' })
    expect(tab2.contactsMapModeFor(tab2.useExperimentalStore.getState(), 'account-a')).toBe('off')
  })

  it('takes in another tab’s change to the contacts map only', async () => {
    localStorage.setItem(mapKey, JSON.stringify({ 'account-a': 'cities' }))
    localStorage.setItem('silentsuite-experimental-v1', JSON.stringify(['account-a']))
    const tab2 = await openTab()
    localStorage.setItem(mapKey, JSON.stringify({}))
    localStorage.setItem('silentsuite-experimental-v1', JSON.stringify([]))
    window.dispatchEvent(new StorageEvent('storage', { key: mapKey }))
    expect(tab2.contactsMapModeFor(tab2.useExperimentalStore.getState(), 'account-a')).toBe('off')
    expect(tab2.useExperimentalStore.getState().notesAccounts).toEqual(['account-a'])
  })
})
