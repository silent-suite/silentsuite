import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ExperimentalSettingsPage from '../page'
import { BottomNav } from '@/app/components/bottom-nav'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { bumpAccountEpoch } from '@/app/lib/account-epoch'

const calls = vi.hoisted(() => ({ create: vi.fn(), canWrite: vi.fn(() => true), reconcile: vi.fn() }))
vi.mock('@/app/lib/birthday-calendar/trigger', () => ({ requestBirthdayReconcile: calls.reconcile }))
vi.mock('next/navigation', () => ({ usePathname: () => '/settings/experimental', useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('@/app/stores/use-auth-store', () => ({ useAuthStore: { getState: () => ({ canWrite: calls.canWrite }) } }))
vi.mock('@/app/stores/use-etebase-store', async () => {
  const { create } = await import('zustand')
  return { useEtebaseStore: create(() => ({
    account: {}, accountFingerprint: 'account-a', isInitialized: true, restoreBlocked: false,
    domainLoadState: { notes: 'loaded' }, collections: { notes: [] }, createCollection: calls.create,
  })) }
})

function renderSettings() {
  return renderWithIntl(<><ExperimentalSettingsPage /><BottomNav /></>)
}

beforeEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
  useExperimentalStore.setState({ hydrated: false, notesAccounts: [], birthdayAccounts: [], planningAccounts: [], planningDispositions: {}, planningDurations: {}, contactsMapModes: {} })
  calls.reconcile.mockReset()
  useEtebaseStore.setState({ accountFingerprint: 'account-a', isInitialized: true, restoreBlocked: false, collections: { calendar: [], tasks: [], contacts: [], notes: [], preferences: [] }, domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded', preferences: 'unknown' } })
  calls.canWrite.mockReturnValue(true)
  calls.create.mockReset().mockImplementation(async () => {
    useEtebaseStore.setState({ collections: { ...useEtebaseStore.getState().collections, notes: [{ uid: 'notebook' }] } })
    return 'notebook'
  })
})

describe('Experimental Notes opt-in', () => {
  it('is off without creating anything; enabling creates a notebook once and updates mounted navigation', async () => {
    renderSettings()
    const toggle = screen.getByRole('switch', { name: 'Enable Notes' })
    expect(toggle).not.toBeChecked()
    expect(calls.create).not.toHaveBeenCalled()
    expect(screen.queryByRole('link', { name: 'Notes' })).not.toBeInTheDocument()
    fireEvent.click(toggle)
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeChecked())
    expect(calls.create).toHaveBeenCalledExactlyOnceWith('notes', 'Personal Notes', '#f59e0b')
    expect(screen.getByRole('link', { name: 'Notes' })).toBeInTheDocument()
    const collections = useEtebaseStore.getState().collections
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).not.toBeChecked())
    expect(screen.queryByRole('link', { name: 'Notes' })).not.toBeInTheDocument()
    expect(useEtebaseStore.getState().collections).toBe(collections)
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeChecked())
    expect(calls.create).toHaveBeenCalledTimes(1)
  })

  it('reuses existing notebooks even for a read-only account', async () => {
    useEtebaseStore.setState({ collections: { ...useEtebaseStore.getState().collections, notes: [{ uid: 'existing' }] } })
    calls.canWrite.mockReturnValue(false)
    renderSettings()
    fireEvent.click(screen.getByRole('switch', { name: 'Enable Notes' }))
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Enable Notes' })).toBeChecked())
    expect(calls.create).not.toHaveBeenCalled()
  })

  it('restores the setting on reload and isolates account switches without manual rerender', async () => {
    localStorage.setItem('silentsuite-experimental-v1', '["account-a"]')
    renderSettings()
    expect(screen.getByRole('switch', { name: 'Enable Notes' })).toBeChecked()
    act(() => { bumpAccountEpoch(); useEtebaseStore.setState({ accountFingerprint: null }) })
    expect(screen.getByRole('switch', { name: 'Enable Notes' })).not.toBeChecked()
    expect(screen.getByRole('switch', { name: 'Enable Notes' })).toBeDisabled()
    act(() => useEtebaseStore.setState({ accountFingerprint: 'account-b' }))
    expect(screen.getByRole('switch', { name: 'Enable Notes' })).not.toBeChecked()
    act(() => useEtebaseStore.setState({ accountFingerprint: 'account-a' }))
    expect(screen.getByRole('switch', { name: 'Enable Notes' })).toBeChecked()
    expect(calls.create).not.toHaveBeenCalled()
  })

  it('does not opt in after notebook creation fails and permits retry', async () => {
    calls.create.mockResolvedValueOnce(null)
    renderSettings()
    fireEvent.click(screen.getByRole('switch', { name: 'Enable Notes' }))
    await screen.findByRole('alert')
    expect(screen.getByRole('switch', { name: 'Enable Notes' })).not.toBeChecked()
    fireEvent.click(screen.getByRole('switch', { name: 'Enable Notes' }))
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Enable Notes' })).toBeChecked())
  })

  it('does not apply a stale enable when the account changes during creation', async () => {
    let resolve!: (value: string) => void
    calls.create.mockReturnValue(new Promise<string>((done) => { resolve = done }))
    renderSettings()
    fireEvent.click(screen.getByRole('switch', { name: 'Enable Notes' }))
    act(() => { bumpAccountEpoch(); useEtebaseStore.setState({ accountFingerprint: 'account-b' }) })
    await act(async () => resolve('old-notebook'))
    expect(screen.getByRole('switch', { name: 'Enable Notes' })).not.toBeChecked()
    expect(useExperimentalStore.getState().notesAccounts).toEqual([])
    expect(screen.getByRole('switch', { name: 'Enable Notes' })).not.toBeDisabled()
  })

  it.each(['unknown', 'failed'] as const)('cannot create based on a %s notebook read', (status) => {
    useEtebaseStore.setState({ domainLoadState: { ...useEtebaseStore.getState().domainLoadState, notes: status } })
    renderSettings()
    expect(screen.getByRole('switch', { name: 'Enable Notes' })).toBeDisabled()
    expect(calls.create).not.toHaveBeenCalled()
  })

  it('reports storage failures without falsely enabling Notes', async () => {
    renderSettings()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked') })
    fireEvent.click(screen.getByRole('switch', { name: 'Enable Notes' }))
    await screen.findByRole('alert')
    expect(screen.getByRole('switch', { name: 'Enable Notes' })).not.toBeChecked()
  })
})

describe('Experimental Birthdays calendar opt-in', () => {
  const birthdaysSwitch = () => screen.getByRole('switch', { name: 'Birthdays calendar' })

  it('is off by default; turning it on asks for a run, turning it off only stops future runs', () => {
    renderSettings()
    expect(birthdaysSwitch()).not.toBeChecked()
    expect(screen.getByText(/Adds a Birthdays calendar made from your contacts/)).toBeInTheDocument()
    fireEvent.click(birthdaysSwitch())
    expect(birthdaysSwitch()).toBeChecked()
    expect(useExperimentalStore.getState().birthdayAccounts).toEqual(['account-a'])
    expect(calls.reconcile).toHaveBeenCalledTimes(1)
    fireEvent.click(birthdaysSwitch())
    expect(birthdaysSwitch()).not.toBeChecked()
    expect(useExperimentalStore.getState().birthdayAccounts).toEqual([])
    expect(calls.reconcile).toHaveBeenCalledTimes(1)
    expect(useExperimentalStore.getState().notesAccounts).toEqual([])
    expect(calls.create).not.toHaveBeenCalled()
  })

  it('restores per account and is unavailable without an account', () => {
    localStorage.setItem('silentsuite-experimental-birthdays-v1', '["account-a"]')
    renderSettings()
    expect(birthdaysSwitch()).toBeChecked()
    expect(screen.getByRole('switch', { name: 'Enable Notes' })).not.toBeChecked()
    act(() => { bumpAccountEpoch(); useEtebaseStore.setState({ accountFingerprint: null }) })
    expect(birthdaysSwitch()).not.toBeChecked()
    expect(birthdaysSwitch()).toBeDisabled()
    act(() => useEtebaseStore.setState({ accountFingerprint: 'account-b' }))
    expect(birthdaysSwitch()).not.toBeChecked()
  })

  it('reports storage failures without turning the experiment on', async () => {
    renderSettings()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked') })
    fireEvent.click(birthdaysSwitch())
    await screen.findByRole('alert')
    expect(birthdaysSwitch()).not.toBeChecked()
    expect(calls.reconcile).not.toHaveBeenCalled()
  })
})

describe('Experimental planning view', () => {
  it('is off by default; enabling offers the three task choices with label as default and warns before deleting', async () => {
    renderSettings()
    const toggle = screen.getByRole('switch', { name: 'Planning view' })
    await waitFor(() => expect(toggle).not.toBeDisabled())
    expect(toggle).not.toBeChecked()
    expect(screen.queryByRole('radio', { name: 'Delete the task' })).not.toBeInTheDocument()
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeChecked())
    expect(screen.getByRole('radio', { name: /label .Scheduled./ })).toBeChecked()
    expect(screen.queryByText(/Deleting cannot be undone/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('radio', { name: 'Delete the task' }))
    expect(screen.getByText(/Deleting cannot be undone/)).toBeInTheDocument()
    expect(useExperimentalStore.getState()).toMatchObject({ planningAccounts: ['account-a'], planningDispositions: { 'account-a': 'delete' } })
    fireEvent.click(screen.getByRole('radio', { name: 'Mark it completed' }))
    expect(useExperimentalStore.getState().planningDispositions['account-a']).toBe('complete')
  })

  it('offers 10, 30 and 60 minutes or a custom length, 30 by default', async () => {
    useExperimentalStore.setState({ hydrated: true, planningAccounts: ['account-a'] })
    renderSettings()
    const length = (name: string) => screen.getByRole('radio', { name })
    await waitFor(() => expect(length('30 minutes')).toBeChecked())
    fireEvent.click(length('60 minutes'))
    expect(useExperimentalStore.getState().planningDurations['account-a']).toBe(60)
    fireEvent.click(length('Custom'))
    const input = screen.getByRole('spinbutton', { name: 'Custom event length in minutes' })
    expect(input).toHaveAttribute('step', '1')
    fireEvent.change(input, { target: { value: '47' } })
    expect(input).toBeValid()
    fireEvent.change(input, { target: { value: '45' } })
    expect(useExperimentalStore.getState().planningDurations['account-a']).toBe(45)
    fireEvent.change(input, { target: { value: '0' } })
    expect(screen.getByRole('alert')).toHaveTextContent('from 5 to 1440')
    expect(useExperimentalStore.getState().planningDurations['account-a']).toBe(45)
    fireEvent.click(length('10 minutes'))
    expect(useExperimentalStore.getState().planningDurations['account-a']).toBe(10)
    expect(screen.queryByRole('spinbutton')).not.toBeInTheDocument()
  })

  it('shows a saved custom length as Custom', async () => {
    useExperimentalStore.setState({ hydrated: true, planningAccounts: ['account-a'], planningDurations: { 'account-a': 90 } })
    renderSettings()
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Custom' })).toBeChecked())
    expect(screen.getByRole('spinbutton', { name: 'Custom event length in minutes' })).toHaveValue(90)
  })
})

describe('Experimental contacts map', () => {
  it('is off by default, shows Show cities only while on, and turning it off clears cities', async () => {
    renderSettings()
    const map = screen.getByRole('switch', { name: 'Contacts map' })
    expect(map).not.toBeChecked()
    expect(screen.queryByRole('switch', { name: 'Show cities' })).not.toBeInTheDocument()
    await waitFor(() => expect(map).toBeEnabled())
    fireEvent.click(map)
    expect(useExperimentalStore.getState().contactsMapModes).toEqual({ 'account-a': 'countries' })
    const cities = screen.getByRole('switch', { name: 'Show cities' })
    expect(cities).not.toBeChecked()
    fireEvent.click(cities)
    expect(useExperimentalStore.getState().contactsMapModes).toEqual({ 'account-a': 'cities' })
    fireEvent.click(map)
    expect(useExperimentalStore.getState().contactsMapModes).toEqual({})
    expect(screen.queryByRole('switch', { name: 'Show cities' })).not.toBeInTheDocument()
    fireEvent.click(map)
    expect(screen.getByRole('switch', { name: 'Show cities' })).not.toBeChecked()
  })

  it('reports a failed save and keeps the previous choice', async () => {
    renderSettings()
    const map = screen.getByRole('switch', { name: 'Contacts map' })
    await waitFor(() => expect(map).toBeEnabled())
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    fireEvent.click(map)
    expect(screen.getByRole('alert')).toHaveTextContent('Could not save this setting')
    expect(map).not.toBeChecked()
  })

  it('shows only the current account choice', async () => {
    useExperimentalStore.setState({ hydrated: true, contactsMapModes: { 'account-b': 'cities' } })
    renderSettings()
    expect(screen.getByRole('switch', { name: 'Contacts map' })).not.toBeChecked()
    act(() => { useEtebaseStore.setState({ accountFingerprint: 'account-b' }) })
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Show cities' })).toBeChecked())
  })
})
