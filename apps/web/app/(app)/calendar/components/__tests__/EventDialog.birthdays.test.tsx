import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { birthdayEventUid, type CalendarEvent } from '@silentsuite/core'
import { EventDialog } from '../EventDialog'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'

const mocks = vi.hoisted(() => ({
  createEvent: vi.fn(),
  updateEvent: vi.fn(),
  deleteEvent: vi.fn(),
  preferences: { defaultReminder: 'none', timeFormat: '24h', defaultTimezone: 'UTC', dateFormat: 'system' },
  push: vi.fn(),
  calendars: [
    { id: 'bday-old', name: 'Old Birthdays', color: '#f59e0b', visible: true, accessLevel: 1 },
    { id: 'bday-1', name: 'Birthdays', color: '#f59e0b', visible: true, accessLevel: 1 },
    { id: 'cal-a', name: 'Work', color: '#10b981', visible: true, accessLevel: 2 },
  ],
}))

vi.mock('@/app/stores/use-calendar-store', () => ({
  useCalendarStore: function useCalendarStore<T>(selector: (state: Record<string, unknown>) => T): T {
    return selector({ createEvent: mocks.createEvent, updateEvent: mocks.updateEvent, deleteEvent: mocks.deleteEvent, updateRecurringEvent: vi.fn(), deleteRecurringEvent: vi.fn() })
  },
}))
vi.mock('@/app/stores/use-auth-store', () => ({
  useAuthStore: function useAuthStore<T>(selector: (state: { canWrite: () => boolean }) => T): T {
    return selector({ canWrite: () => true })
  },
}))
vi.mock('@/app/stores/use-calendar-list-store', () => ({
  useCalendarListStore: function useCalendarListStore<T>(selector: (state: { calendars: typeof mocks.calendars; defaultCalendarId: string }) => T): T {
    // The stored default is the managed Birthdays calendar.
    return selector({ calendars: mocks.calendars, defaultCalendarId: 'bday-1' })
  },
}))
vi.mock('@/app/stores/use-preferences-store', () => {
  const usePreferencesStore = function usePreferencesStore<T>(selector: (state: typeof mocks.preferences) => T): T {
    return selector(mocks.preferences)
  }
  usePreferencesStore.getState = () => mocks.preferences
  return { usePreferencesStore }
})
vi.mock('@/app/providers/notification-provider', () => ({ useNotifications: () => ({ permission: 'granted', requestPermission: vi.fn() }) }))
vi.mock('@/app/lib/use-focus-trap', () => ({ useFocusTrap: vi.fn() }))
vi.mock('@/app/lib/birthday-calendar/session', () => ({ useManagedBirthdayCalendarIds: () => ['bday-1'] }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push }) }))

import { bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { useBirthdayMarkerStore } from '@/app/lib/birthday-calendar/markers'
import { useContactListStore } from '@/app/stores/use-contact-list-store'
import { useContactStore } from '@/app/stores/use-contact-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import * as linked from '@/app/hooks/use-linked-item-selection'

beforeEach(() => {
  mocks.push.mockReset()
  useEtebaseStore.setState({ accountFingerprint: 'fp-a' } as never)
  // bday-old is a retired Birthdays calendar: hidden everywhere.
  useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: 'fp-a', activeIds: ['bday-1'], retiredIds: ['bday-old'] } })
  useContactListStore.setState({ lists: [] } as never)
  useContactStore.setState({ contacts: [] } as never)
})

const birthday: CalendarEvent = {
  id: 'gen-1', uid: 'ss-bday1-c8970a5b3457981540f4ee428f84a1f4', title: '🎂 Alex', description: '', location: '',
  startDate: new Date(1972, 2, 15), endDate: new Date(1972, 2, 16), allDay: true, recurrenceRule: 'FREQ=YEARLY',
  exceptions: [], calendarId: 'bday-1', created_at: new Date(), updated_at: new Date(),
} as unknown as CalendarEvent

describe('EventDialog with a managed Birthdays calendar (#738)', () => {
  it('never offers or defaults to the managed calendar for a new event', () => {
    renderWithIntl(<EventDialog mode="create" startDate={new Date(2026, 9, 31, 9)} endDate={new Date(2026, 9, 31, 10)} allDay={false} onClose={vi.fn()} />)
    expect(screen.queryByRole('button', { name: /^Birthdays$/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Old Birthdays$/ })).toBeNull()
    const work = screen.getByRole('button', { name: /^Work$/ })
    expect(work.className).toContain('text-white')
  })

  it('shows a generated birthday read-only, with no save or delete', () => {
    renderWithIntl(<EventDialog mode="edit" event={birthday} onClose={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy()
    expect(screen.getByRole('dialog', { name: 'Birthday' })).toBeTruthy()
    expect(screen.queryByText('Edit event')).toBeNull()
    expect(screen.getByText(/edit the contact/i)).toBeTruthy()
    expect((screen.getByLabelText('Event title') as HTMLInputElement).readOnly).toBe(true)
    expect(screen.queryByRole('button', { name: /delete/i })).toBeNull()
  })

  it('shows the clicked occurrence, the Birthdays calendar and no empty labels', () => {
    renderWithIntl(<EventDialog mode="edit" event={birthday} instanceDate={new Date(2027, 2, 15)} onClose={vi.fn()} />)
    expect(screen.getByText(/2027/)).toBeTruthy()
    expect(screen.queryByText(/1972/)).toBeNull()
    expect(screen.getByText('Birthdays')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Work$/ })).toBeNull()
    expect(screen.queryByLabelText('Event labels')).toBeNull()
  })

  it('does not save or ask for an edit scope when Enter is pressed in a birthday title', () => {
    renderWithIntl(<EventDialog mode="edit" event={birthday} instanceDate={new Date(2027, 2, 15)} onClose={vi.fn()} />)
    fireEvent.keyDown(screen.getByLabelText('Event title'), { key: 'Enter' })
    expect(screen.queryByText(/edit recurring event/i)).toBeNull()
    expect(mocks.updateEvent).not.toHaveBeenCalled()
    expect(mocks.createEvent).not.toHaveBeenCalled()
  })

  it('keeps the normal header for an ordinary recurring event, opened at the clicked occurrence', () => {
    const ordinary = { ...birthday, id: 'ev-1', uid: 'ev-1', title: 'Standup', calendarId: 'cal-a' } as CalendarEvent
    renderWithIntl(<EventDialog mode="edit" event={ordinary} instanceDate={new Date(2027, 2, 15)} onClose={vi.fn()} />)
    expect(screen.getByText('Edit event')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Done' })).toBeTruthy()
    // An occurrence opens at its own date (WEB-01), so the form shows the clicked 2027 date.
    expect(screen.getAllByText(/2027/).length).toBeGreaterThan(0)
  })
})

describe('Open contact from a generated birthday', () => {
  const contact = (id: string, listId: string) => ({ id, uid: id, displayName: 'Alex Example', listId }) as never

  async function birthdayFor(bookUid: string, itemUid: string) {
    return { ...birthday, uid: await birthdayEventUid(bookUid, itemUid) } as CalendarEvent
  }

  it('opens the exactly matching contact of a visible address book, with no id in the URL', async () => {
    const spy = vi.spyOn(linked, 'requestLinkedItem')
    useContactListStore.setState({ lists: [{ id: 'book-1', name: 'Contacts', color: '#fff', visible: true }] } as never)
    useContactStore.setState({ contacts: [contact('other', 'book-1'), contact('contact-1', 'book-1')] } as never)
    renderWithIntl(<EventDialog mode="edit" event={await birthdayFor('book-1', 'contact-1')} onClose={vi.fn()} />)
    const open = await screen.findByRole('button', { name: 'Open contact' })
    expect(screen.queryByRole('link', { name: 'Open Contacts' })).toBeNull()
    fireEvent.click(open)
    expect(spy).toHaveBeenCalledWith('contacts', 'contact-1', 'fp-a')
    expect(mocks.push).toHaveBeenCalledWith('/contacts')
    expect(document.body.innerHTML).not.toContain('contact-1')
    spy.mockRestore()
  })

  it('falls back to a plain Contacts link when the contact is in a hidden address book or not loaded', async () => {
    useContactListStore.setState({ lists: [{ id: 'book-1', name: 'Contacts', color: '#fff', visible: false }] } as never)
    useContactStore.setState({ contacts: [contact('contact-1', 'book-1')] } as never)
    renderWithIntl(<EventDialog mode="edit" event={await birthdayFor('book-1', 'contact-1')} onClose={vi.fn()} />)
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(screen.queryByRole('button', { name: 'Open contact' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Open Contacts' }).getAttribute('href')).toBe('/contacts')
  })

  it('does not match by name or date: a different contact of the same name gets the plain link', async () => {
    useContactListStore.setState({ lists: [{ id: 'book-1', name: 'Contacts', color: '#fff', visible: true }] } as never)
    useContactStore.setState({ contacts: [contact('contact-2', 'book-1')] } as never)
    renderWithIntl(<EventDialog mode="edit" event={await birthdayFor('book-1', 'contact-1')} onClose={vi.fn()} />)
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(screen.queryByRole('button', { name: 'Open contact' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Open Contacts' })).toBeTruthy()
  })

  it.each([
    ['after the match was shown', true],
    ['while the match is still being computed', false],
  ])('an account switch %s publishes nothing into the new account', async (_label, waitForMatch) => {
    const spy = vi.spyOn(linked, 'requestLinkedItem')
    useContactListStore.setState({ lists: [{ id: 'book-1', name: 'Contacts', color: '#fff', visible: true }] } as never)
    useContactStore.setState({ contacts: [contact('contact-1', 'book-1')] } as never)
    renderWithIntl(<EventDialog mode="edit" event={await birthdayFor('book-1', 'contact-1')} onClose={vi.fn()} />)
    if (waitForMatch) await screen.findByRole('button', { name: 'Open contact' })
    act(() => {
      bumpAccountEpoch()
      // The next account's stores do not hold the previous account's contacts.
      useContactStore.setState({ contacts: [] } as never)
      useEtebaseStore.setState({ accountFingerprint: 'fp-b' } as never)
    })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(screen.queryByRole('button', { name: 'Open contact' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Open Contacts' })).toBeTruthy()
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })
})
