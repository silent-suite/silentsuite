import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { useBirthdayMarkerStore } from '@/app/lib/birthday-calendar/markers'
import { useCalendarStore } from '../use-calendar-store'
import { useCalendarListStore } from '../use-calendar-list-store'
import { useEtebaseStore } from '../use-etebase-store'
import { useAuthStore } from '../use-auth-store'

vi.mock('@/app/stores/use-toast-store', async (importOriginal) => ({ ...await importOriginal<object>(), showErrorToast: vi.fn() }))

const ordinary = { id: 'ev-1', uid: 'ev-1', title: 'Lunch', description: '', location: '', startDate: new Date(2026, 9, 31, 12), endDate: new Date(2026, 9, 31, 13), allDay: false, recurrenceRule: null, exceptions: [], calendarId: 'cal-1', created_at: new Date(), updated_at: new Date() }
const generated = { ...ordinary, id: 'gen-1', uid: 'ss-bday1-c8970a5b3457981540f4ee428f84a1f4', title: '🎂 Alex', calendarId: 'bday-1' }

describe('calendar store refuses user writes to a managed Birthdays calendar (#738)', () => {
  let createItem: ReturnType<typeof vi.fn>
  beforeEach(() => {
    createItem = vi.fn(async () => 'remote-1')
    useEtebaseStore.setState({ account: {}, accountFingerprint: 'fp-a', createItem, updateItem: vi.fn(async () => 'remote'), deleteItem: vi.fn(async () => 'remote') } as never)
    useAuthStore.setState({ canWrite: () => true } as never)
    useCalendarListStore.setState({
      calendars: [{ id: 'bday-1', name: 'Birthdays', color: '#f59e0b', visible: true }, { id: 'cal-1', name: 'Personal', color: '#10b981', visible: true }],
      defaultCalendarId: 'bday-1',
    })
    useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: 'fp-a', activeIds: ['bday-1'], qualifyingIds: ['bday-1'] } as never })
    useCalendarStore.setState({ events: [ordinary, generated] as never })
  })

  it('does not create an event in it', async () => {
    const { id: _id, uid: _uid, created_at: _c, updated_at: _u, ...input } = ordinary
    await expect(useCalendarStore.getState().createEvent({ ...input, calendarId: 'bday-1' } as never)).rejects.toThrow(/birthdays/i)
    expect(createItem).not.toHaveBeenCalled()
  })

  it('does not fall back to it as the default calendar', async () => {
    const { id: _id, uid: _uid, created_at: _c, updated_at: _u, calendarId: _cal, ...input } = ordinary
    const created = await useCalendarStore.getState().createEvent(input as never)
    expect(created.calendarId).toBe('cal-1')
  })

  it('does not edit, move into, or delete its events', async () => {
    await expect(useCalendarStore.getState().updateEvent('gen-1', { title: 'Edited' })).rejects.toThrow(/birthdays/i)
    await expect(useCalendarStore.getState().updateEvent('ev-1', { calendarId: 'bday-1' })).rejects.toThrow(/birthdays/i)
    await expect(useCalendarStore.getState().deleteEvent('gen-1')).rejects.toThrow(/birthdays/i)
    expect(useCalendarStore.getState().events.map((event) => [event.id, event.title, event.calendarId])).toEqual([
      ['ev-1', 'Lunch', 'cal-1'],
      ['gen-1', '🎂 Alex', 'bday-1'],
    ])
  })

  it('with only a managed calendar, a new event has no ordinary target and is refused (no phantom default)', async () => {
    useCalendarListStore.setState({ calendars: [{ id: 'bday-1', name: 'Birthdays', color: '#f59e0b', visible: true }], defaultCalendarId: 'bday-1' })
    const { id: _id, uid: _uid, created_at: _c, updated_at: _u, calendarId: _cal, ...input } = ordinary
    await expect(useCalendarStore.getState().createEvent(input as never)).rejects.toThrow(/birthdays|calendar/i)
    await expect(useCalendarStore.getState().importEvents([input] as never)).rejects.toThrow(/birthdays|calendar/i)
    expect(createItem).not.toHaveBeenCalled()
    expect(useCalendarStore.getState().events.map((event) => event.id)).toEqual(['ev-1', 'gen-1'])
  })

  it('refuses an import whose target is managed', async () => {
    const { id: _id, uid: _uid, created_at: _c, updated_at: _u, ...input } = ordinary
    await expect(useCalendarStore.getState().importEvents([{ ...input, calendarId: 'bday-1' }] as never)).rejects.toThrow(/birthdays/i)
    expect(createItem).not.toHaveBeenCalled()
  })

  it('still edits ordinary events', async () => {
    await useCalendarStore.getState().updateEvent('ev-1', { title: 'Dinner' })
    expect(useCalendarStore.getState().events.find((event) => event.id === 'ev-1')?.title).toBe('Dinner')
  })
})

describe('read-only Birthdays calendars: legacy records, recurring scopes, retired calendars', () => {
  const legacy = { ...ordinary, id: 'legacy-1', uid: 'hand-added', title: 'Hand-added', calendarId: 'bday-1' }
  const retiredItem = { ...ordinary, id: 'old-1', uid: 'old-hand-added', title: 'Old', calendarId: 'bday-old' }
  let createItem: ReturnType<typeof vi.fn>
  let updateItem: ReturnType<typeof vi.fn>
  let deleteItem: ReturnType<typeof vi.fn>

  beforeEach(() => {
    createItem = vi.fn(async () => 'remote-1')
    updateItem = vi.fn(async () => 'remote')
    deleteItem = vi.fn(async () => 'remote')
    useEtebaseStore.setState({ account: {}, accountFingerprint: 'fp-a', createItem, updateItem, deleteItem } as never)
    useAuthStore.setState({ canWrite: () => true } as never)
    useCalendarListStore.setState({
      calendars: [
        { id: 'bday-old', name: 'Birthdays', color: '#f59e0b', visible: true },
        { id: 'bday-1', name: 'Birthdays', color: '#f59e0b', visible: true },
        // An ordinary calendar that happens to be named "Birthdays": no marker, so it is ordinary.
        { id: 'cal-named', name: 'Birthdays', color: '#ef4444', visible: true },
        { id: 'cal-1', name: 'Personal', color: '#10b981', visible: true },
      ],
      defaultCalendarId: 'bday-old',
    })
    useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: 'fp-a', activeIds: ['bday-1'], retiredIds: ['bday-old'] } as never })
    useCalendarStore.setState({ events: [ordinary, generated, legacy, retiredItem] as never })
  })

  it('refuses deleting a generated item and a hand-added record in the active calendar', async () => {
    await expect(useCalendarStore.getState().deleteEvent('gen-1')).rejects.toThrow(/birthdays/i)
    await expect(useCalendarStore.getState().deleteEvent('legacy-1')).rejects.toThrow(/birthdays/i)
    await expect(useCalendarStore.getState().updateEvent('legacy-1', { title: 'Edited' })).rejects.toThrow(/birthdays/i)
    await expect(useCalendarStore.getState().updateEvent('legacy-1', { calendarId: 'cal-1' })).rejects.toThrow(/birthdays/i)
    expect(deleteItem).not.toHaveBeenCalled()
    expect(updateItem).not.toHaveBeenCalled()
  })

  it('refuses recurring edits and deletes (a drag or resize goes through these) on a generated birthday', async () => {
    const when = new Date(2027, 2, 15)
    await expect(useCalendarStore.getState().updateRecurringEvent('gen-1', { startDate: new Date(2027, 2, 16) }, 'this', when)).rejects.toThrow(/birthdays/i)
    await expect(useCalendarStore.getState().deleteRecurringEvent('gen-1', 'all', when)).rejects.toThrow(/birthdays/i)
    expect(updateItem).not.toHaveBeenCalled()
    expect(deleteItem).not.toHaveBeenCalled()
  })

  it('refuses every write to a retired Birthdays calendar, including moving an event into it', async () => {
    const { id: _id, uid: _uid, created_at: _c, updated_at: _u, ...input } = ordinary
    await expect(useCalendarStore.getState().createEvent({ ...input, calendarId: 'bday-old' } as never)).rejects.toThrow(/birthdays/i)
    await expect(useCalendarStore.getState().updateEvent('old-1', { title: 'Edited' })).rejects.toThrow(/birthdays/i)
    await expect(useCalendarStore.getState().updateEvent('ev-1', { calendarId: 'bday-old' })).rejects.toThrow(/birthdays/i)
    await expect(useCalendarStore.getState().deleteEvent('old-1')).rejects.toThrow(/birthdays/i)
    await expect(useCalendarStore.getState().importEvents([{ ...input, calendarId: 'bday-old' }] as never)).rejects.toThrow(/birthdays/i)
    expect(createItem).not.toHaveBeenCalled()
    expect(updateItem).not.toHaveBeenCalled()
    expect(deleteItem).not.toHaveBeenCalled()
  })

  it('a hidden saved default falls back to the first shown ordinary calendar; an ordinary "Birthdays" calendar is writable', async () => {
    const { id: _id, uid: _uid, created_at: _c, updated_at: _u, calendarId: _cal, ...input } = ordinary
    const created = await useCalendarStore.getState().createEvent(input as never)
    expect(created.calendarId).toBe('cal-named')
    await useCalendarStore.getState().updateEvent('ev-1', { calendarId: 'cal-named' })
    expect(useCalendarStore.getState().events.find((event) => event.id === 'ev-1')?.calendarId).toBe('cal-named')
  })

  it('before the markers are read, refuses writes into a calendar the saved list remembers as Birthdays', async () => {
    useBirthdayMarkerStore.setState({ snapshot: null })
    useCalendarListStore.setState({
      calendars: [
        { id: 'bday-1', name: 'Birthdays', color: '#f59e0b', visible: true, birthdayMarker: 'active' },
        { id: 'cal-named', name: 'Birthdays', color: '#ef4444', visible: true, birthdayMarker: 'none' },
      ],
      defaultCalendarId: 'bday-1',
    })
    const { id: _id, uid: _uid, created_at: _c, updated_at: _u, calendarId: _cal, ...input } = ordinary
    await expect(useCalendarStore.getState().createEvent({ ...input, calendarId: 'bday-1' } as never)).rejects.toThrow(/birthdays/i)
    expect(createItem).not.toHaveBeenCalled()
    const created = await useCalendarStore.getState().createEvent(input as never)
    expect(created.calendarId).toBe('cal-named')
  })

  it('refuses an explicit default or all target that resolves to a Birthdays calendar', async () => {
    useEtebaseStore.setState({ collections: { calendar: [{ uid: 'bday-old' }, { uid: 'cal-1' }], tasks: [], contacts: [], notes: [] } } as never)
    const { id: _id, uid: _uid, created_at: _c, updated_at: _u, ...input } = ordinary
    for (const alias of ['default', 'all']) {
      await expect(useCalendarStore.getState().createEvent({ ...input, calendarId: alias } as never)).rejects.toThrow(/birthdays/i)
      await expect(useCalendarStore.getState().updateEvent('ev-1', { calendarId: alias })).rejects.toThrow(/birthdays/i)
    }
    expect(createItem).not.toHaveBeenCalled()
    expect(updateItem).not.toHaveBeenCalled()
  })

  it('falls back from a retired default past a read-only shared calendar to a writable one', async () => {
    useCalendarListStore.setState({
      calendars: [
        { id: 'bday-old', name: 'Birthdays', color: '#f59e0b', visible: true, accessLevel: 1 },
        { id: 'cal-shared', name: 'Shared', color: '#3b82f6', visible: true, accessLevel: 0 },
        { id: 'cal-1', name: 'Personal', color: '#10b981', visible: true, accessLevel: 2 },
      ],
      defaultCalendarId: 'bday-old',
    })
    const { id: _id, uid: _uid, created_at: _c, updated_at: _u, calendarId: _cal, ...input } = ordinary
    const created = await useCalendarStore.getState().createEvent(input as never)
    expect(created.calendarId).toBe('cal-1')
  })
})
