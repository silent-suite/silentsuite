import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const session = vi.hoisted(() => ({ check: vi.fn(), enable: vi.fn(), disable: vi.fn() }))
const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn(), showSuccessToast: vi.fn(), showWarningToast: vi.fn() }))
vi.mock('@/app/lib/birthday-calendar/session', () => ({
  checkBirthdayStateFromSession: session.check,
  enableBirthdayCalendarFromSession: session.enable,
  disableBirthdayCalendarFromSession: session.disable,
}))
vi.mock('@/app/stores/use-toast-store', async (importOriginal) => ({ ...await importOriginal<object>(), ...toastMock }))

import { bumpAccountEpoch } from '@/app/lib/account-epoch'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { BirthdaysSetting } from '../birthdays-setting'

const toggle = () => screen.getByRole('switch', { name: 'Birthdays calendar' }) as HTMLInputElement

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

/** Renders after the first state check has been shown. */
async function renderChecked(first: 'on' | 'off' | 'unknown') {
  session.check.mockResolvedValueOnce(first)
  render(<BirthdaysSetting />)
  await waitFor(() => expect(session.check).toHaveBeenCalledTimes(1))
  await act(async () => {})
}

beforeEach(() => {
  session.check.mockReset()
  session.enable.mockReset()
  session.disable.mockReset()
  Object.values(toastMock).forEach((mock) => mock.mockReset())
  bumpAccountEpoch()
  useEtebaseStore.setState({ account: { user: { username: 'me' } }, accountFingerprint: 'fp-a' } as never)
  useAuthStore.setState({ canWrite: () => true } as never)
  useSyncStore.setState({ isOnline: true } as never)
})

describe('Settings Birthdays calendar switch', () => {
  it('is disabled and unchecked while the state is unknown, and writes nothing', async () => {
    await renderChecked('unknown')
    expect(toggle()).toBeDisabled()
    expect(toggle()).not.toBeChecked()
    fireEvent.click(toggle())
    expect(session.enable).not.toHaveBeenCalled()
    expect(session.disable).not.toHaveBeenCalled()
  })

  it.each([['off', false], ['on', true]] as const)('shows the checked state %s', async (state, checked) => {
    await renderChecked(state)
    expect(toggle()).not.toBeDisabled()
    expect(toggle().checked).toBe(checked)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('turning on calls enable, then re-checks and shows the result; no toast, no message', async () => {
    await renderChecked('off')
    const action = deferred<{ status: string }>()
    session.enable.mockReturnValue(action.promise)
    session.check.mockResolvedValueOnce('on')
    fireEvent.click(toggle())
    // No optimistic flip; busy disables the switch.
    expect(toggle()).not.toBeChecked()
    expect(toggle()).toBeDisabled()
    await act(async () => action.resolve({ status: 'done' }))
    await waitFor(() => expect(toggle()).toBeChecked())
    expect(session.enable).toHaveBeenCalledTimes(1)
    expect(session.disable).not.toHaveBeenCalled()
    expect(session.check).toHaveBeenCalledTimes(2)
    expect(session.enable.mock.invocationCallOrder[0]).toBeLessThan(session.check.mock.invocationCallOrder[1]!)
    expect(toggle()).not.toBeDisabled()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(Object.values(toastMock).every((mock) => mock.mock.calls.length === 0)).toBe(true)
  })

  it('turning off calls disable, then re-checks; no confirmation dialog', async () => {
    const confirm = vi.spyOn(window, 'confirm')
    await renderChecked('on')
    session.disable.mockResolvedValue({ status: 'done' })
    session.check.mockResolvedValueOnce('off')
    fireEvent.click(toggle())
    await waitFor(() => expect(toggle()).not.toBeChecked())
    expect(session.disable).toHaveBeenCalledTimes(1)
    expect(session.enable).not.toHaveBeenCalled()
    expect(session.disable.mock.invocationCallOrder[0]).toBeLessThan(session.check.mock.invocationCallOrder[1]!)
    expect(confirm).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
    confirm.mockRestore()
  })

  it.each([
    ['failed', () => session.enable.mockResolvedValue({ status: 'failed' })],
    ['skipped', () => session.enable.mockResolvedValue({ status: 'skipped' })],
    ['a throw', () => session.enable.mockRejectedValue(new Error('boom'))],
  ])('%s shows one error line and the re-read state', async (_label, arrange) => {
    await renderChecked('off')
    arrange()
    session.check.mockResolvedValueOnce('off')
    fireEvent.click(toggle())
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(toggle()).not.toBeChecked()
    expect(toggle()).not.toBeDisabled()
    expect(session.check).toHaveBeenCalledTimes(2)
    expect(Object.values(toastMock).every((mock) => mock.mock.calls.length === 0)).toBe(true)
  })

  it('a failure whose re-read already shows the asked state shows no error', async () => {
    await renderChecked('off')
    session.enable.mockResolvedValue({ status: 'failed' })
    session.check.mockResolvedValueOnce('on')
    fireEvent.click(toggle())
    await waitFor(() => expect(toggle()).toBeChecked())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('pending with a re-read of off shows off and the error line', async () => {
    await renderChecked('off')
    session.enable.mockResolvedValue({ status: 'pending' })
    session.check.mockResolvedValueOnce('off')
    fireEvent.click(toggle())
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(toggle()).not.toBeChecked()
  })

  it('pending with a re-read of on shows on and no error', async () => {
    await renderChecked('off')
    session.enable.mockResolvedValue({ status: 'pending' })
    session.check.mockResolvedValueOnce('on')
    fireEvent.click(toggle())
    await waitFor(() => expect(toggle()).toBeChecked())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('a re-read that cannot tell keeps the last checked value, disabled', async () => {
    await renderChecked('on')
    session.disable.mockResolvedValue({ status: 'failed' })
    session.check.mockResolvedValueOnce('unknown')
    fireEvent.click(toggle())
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(toggle()).toBeChecked()
    expect(toggle()).toBeDisabled()
  })

  it('a write-disabled account sees its checked state, disabled, and nothing is written', async () => {
    useAuthStore.setState({ canWrite: () => false } as never)
    await renderChecked('on')
    expect(toggle()).toBeChecked()
    expect(toggle()).toBeDisabled()
    fireEvent.click(toggle())
    expect(session.enable).not.toHaveBeenCalled()
    expect(session.disable).not.toHaveBeenCalled()
  })

  it('an action that finishes after the account changed publishes nothing into the new account', async () => {
    await renderChecked('off')
    const action = deferred<{ status: string }>()
    session.enable.mockReturnValue(action.promise)
    fireEvent.click(toggle())
    expect(toggle()).toBeDisabled()

    session.check.mockResolvedValueOnce('off')
    act(() => {
      bumpAccountEpoch()
      useEtebaseStore.setState({ account: { user: { username: 'bob' } }, accountFingerprint: 'fp-b' } as never)
    })
    await waitFor(() => expect(session.check).toHaveBeenCalledTimes(2))
    await act(async () => action.resolve({ status: 'failed' }))
    await act(async () => {})

    // The new account's own check is the only one after the switch; the old action re-reads nothing.
    expect(session.check).toHaveBeenCalledTimes(2)
    expect(toggle()).not.toBeChecked()
    expect(toggle()).not.toBeDisabled()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(Object.values(toastMock).every((mock) => mock.mock.calls.length === 0)).toBe(true)
  })
})
