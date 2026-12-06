import { fireEvent, screen } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn(), showSuccessToast: vi.fn(), showWarningToast: vi.fn() }))
const lifecycle = vi.hoisted(() => ({ enable: vi.fn(), disable: vi.fn() }))
vi.mock('@/app/stores/use-toast-store', async (importOriginal) => ({ ...await importOriginal<object>(), ...toastMock }))
vi.mock('@/app/lib/birthday-calendar/session', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/birthday-calendar/session')>(),
  enableBirthdayCalendarFromSession: lifecycle.enable,
  disableBirthdayCalendarFromSession: lifecycle.disable,
}))

import { getAccountEpoch } from '@/app/lib/account-epoch'
import { useBirthdayMarkerStore } from '@/app/lib/birthday-calendar/markers'
import { useCalendarListStore } from '@/app/stores/use-calendar-list-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { CalendarListPanel } from '../CalendarListPanel'

function setup({ active = [] as string[], own = [] as string[] } = {}) {
  useEtebaseStore.setState({ accountFingerprint: 'fp-a', createCollection: vi.fn(), deleteCollection: vi.fn(), updateCollectionMeta: vi.fn() } as never)
  useAuthStore.setState({ canWrite: () => true } as never)
  useCalendarListStore.setState({
    calendars: [
      { id: 'cal-1', name: 'Personal', color: '#10b981', visible: true },
      { id: 'bday-1', name: 'Birthdays', color: '#f59e0b', visible: true },
    ],
    defaultCalendarId: 'cal-1',
  })
  useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: 'fp-a', activeIds: active, qualifyingIds: own } as never })
}

/** The Birthdays setting lives in Settings only: no sidebar control, text or notification. */
function expectNoBirthdaysControl() {
  expect(screen.queryByRole('button', { name: /turn (on|off) birthdays/i })).toBeNull()
  expect(screen.queryByText(/birthdays from contacts/i)).toBeNull()
  expect(screen.queryByRole('switch')).toBeNull()
}

describe('CalendarListPanel Birthdays control (#738)', () => {
  beforeEach(() => {
    lifecycle.enable.mockReset()
    lifecycle.disable.mockReset()
    Object.values(toastMock).forEach((mock) => mock.mockReset())
  })

  it.each([
    ['no Birthdays calendar', [], []],
    ['a shared managed calendar', ['bday-1'], []],
    ['this account\u2019s active Birthdays calendar', ['bday-1'], ['bday-1']],
  ])('shows no Birthdays control with %s', (_label, active, own) => {
    setup({ active, own })
    renderWithIntl(<CalendarListPanel />)
    expectNoBirthdaysControl()
    expect(lifecycle.enable).not.toHaveBeenCalled()
    expect(lifecycle.disable).not.toHaveBeenCalled()
    expect(Object.values(toastMock).every((mock) => mock.mock.calls.length === 0)).toBe(true)
  })

  it('does not list a retired Birthdays calendar; an ordinary calendar named "Birthdays" stays', () => {
    setup({ active: [], own: [] })
    useCalendarListStore.setState({
      calendars: [
        { id: 'cal-1', name: 'Personal', color: '#10b981', visible: true },
        { id: 'bday-old', name: 'Old Birthdays', color: '#f59e0b', visible: true },
        { id: 'cal-named', name: 'Birthdays', color: '#ef4444', visible: true },
      ],
    })
    useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: 'fp-a', activeIds: [], retiredIds: ['bday-old'] } })
    renderWithIntl(<CalendarListPanel />)
    expect(screen.queryByText('Old Birthdays')).toBeNull()
    expect(screen.getByText('Birthdays')).toBeTruthy()
    expect(screen.getByText('Personal')).toBeTruthy()
    // The calendar is only hidden: nothing was written.
    expect(useEtebaseStore.getState().deleteCollection).not.toHaveBeenCalled()
    expect(useEtebaseStore.getState().updateCollectionMeta).not.toHaveBeenCalled()
  })

  it('hiding the Birthdays calendar only changes visibility', () => {
    setup({ active: ['bday-1'], own: ['bday-1'] })
    renderWithIntl(<CalendarListPanel />)
    fireEvent.click(screen.getByRole('button', { name: 'Hide Birthdays' }))
    expect(useCalendarListStore.getState().calendars.find((c) => c.id === 'bday-1')?.visible).toBe(false)
    expect(lifecycle.enable).not.toHaveBeenCalled()
    expect(lifecycle.disable).not.toHaveBeenCalled()
  })

  it('a managed calendar cannot be made the default or deleted around the safe turn-off', () => {
    setup({ active: ['bday-1'], own: ['bday-1'] })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    renderWithIntl(<CalendarListPanel />)
    fireEvent.click(screen.getByRole('button', { name: 'Open Birthdays actions' }))
    const deleteItem = screen.getByRole('menuitem', { name: /delete calendar/i })
    expect((deleteItem as HTMLButtonElement).disabled).toBe(true)
    const setDefault = screen.getAllByRole('menuitem').find((item) => /default/i.test(item.textContent ?? ''))
    expect(setDefault).toBeDefined()
    fireEvent.click(setDefault!)
    expect(useCalendarListStore.getState().defaultCalendarId).toBe('cal-1')
    expect(useEtebaseStore.getState().deleteCollection).not.toHaveBeenCalled()
    confirm.mockRestore()
  })

  it('the mobile collection sheet embeds the real panel without a Birthdays control', async () => {
    setup({ active: ['bday-1'], own: ['bday-1'] })
    const { MobileCollectionSheet } = await import('../MobileCollectionSheet')
    renderWithIntl(<MobileCollectionSheet type="calendar" open onClose={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Hide Birthdays' })).toBeTruthy()
    expectNoBirthdaysControl()
  })
})
