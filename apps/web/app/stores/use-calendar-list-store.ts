import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'
import { registerScopedStore, tabScopedStateStorage } from '@/app/lib/session-scope'
import { useAuthStore } from './use-auth-store'

export interface CalendarList {
  id: string
  name: string
  color: string
  visible: boolean
  /** Etebase access: 0 read-only, 1 admin, 2 read/write. Missing fails closed. */
  accessLevel?: number
  /**
   * What this calendar's Birthdays marker read as when it was last listed: 'none' for an
   * ordinary calendar, 'unknown' for a list saved before this was recorded. Kept with the
   * saved list so a reload never paints a Birthdays calendar before its marker is read
   * again. Missing means a calendar added in this tab (ordinary).
   */
  birthdayMarker?: 'none' | 'active' | 'retired' | 'unknown'
}

export const DEFAULT_CALENDAR_COLORS = [
  '#10b981', // emerald
  '#3b82f6', // blue
  '#f59e0b', // amber
  '#ef4444', // red
  '#8b5cf6', // violet
  '#ec4899', // pink
  '#06b6d4', // cyan
  '#f97316', // orange
]

interface CalendarListState {
  calendars: CalendarList[]
  defaultCalendarId: string
  addCalendar: (name: string, color?: string) => void
  removeCalendar: (id: string) => void
  updateCalendar: (id: string, updates: Partial<CalendarList>) => void
  toggleVisibility: (id: string) => void
  setDefaultCalendar: (id: string) => void
  replaceCalendarsFromRemote: (calendars: CalendarList[]) => void
  getNextColor: () => string
}

export const useCalendarListStore = create<CalendarListState>()(
  persist(
    (set, get) => ({
      calendars: [
        { id: 'default', name: 'Personal', color: '#10b981', visible: true },
      ],
      defaultCalendarId: 'default',
      addCalendar: (name, color) => {
        const { canWrite } = useAuthStore.getState()
        if (!canWrite()) throw new Error('Your subscription has ended. Renew to make changes.')
        const nextColor = color || get().getNextColor()
        set((state) => ({
          calendars: [
            ...state.calendars,
            {
              id: `cal_${Date.now()}`,
              name,
              color: nextColor,
              visible: true,
            },
          ],
        }))
      },
      removeCalendar: (id) => {
        const { canWrite } = useAuthStore.getState()
        if (!canWrite()) throw new Error('Your subscription has ended. Renew to make changes.')
        if (id === 'default') return // Can't remove default
        set((state) => ({
          calendars: state.calendars.filter((c) => c.id !== id),
          // Reset default if we're removing the default calendar
          defaultCalendarId: state.defaultCalendarId === id ? 'default' : state.defaultCalendarId,
        }))
      },
      updateCalendar: (id, updates) => {
        const { canWrite } = useAuthStore.getState()
        if (!canWrite()) throw new Error('Your subscription has ended. Renew to make changes.')
        set((state) => ({
          calendars: state.calendars.map((c) =>
            c.id === id ? { ...c, ...updates } : c,
          ),
        }))
      },
      toggleVisibility: (id) => {
        set((state) => ({
          calendars: state.calendars.map((c) =>
            c.id === id ? { ...c, visible: !c.visible } : c,
          ),
        }))
      },
      setDefaultCalendar: (id) => {
        const { calendars } = get()
        if (calendars.some((c) => c.id === id)) {
          set({ defaultCalendarId: id })
        }
      },
      replaceCalendarsFromRemote: (calendars) => {
        if (calendars.length === 0) return
        const current = get()
        const remoteIds = new Set(calendars.map((calendar) => calendar.id))
        const currentById = new Map(current.calendars.map((calendar) => [calendar.id, calendar]))
        const merged = calendars.map((calendar) => ({
          ...calendar,
          visible: currentById.get(calendar.id)?.visible ?? calendar.visible,
        }))
        set({
          calendars: merged,
          defaultCalendarId: remoteIds.has(current.defaultCalendarId) ? current.defaultCalendarId : calendars[0]!.id,
        })
      },
      getNextColor: () => {
        const { calendars } = get()
        const usedColors = new Set(calendars.map((c) => c.color))
        return DEFAULT_CALENDAR_COLORS.find((c) => !usedColors.has(c)) || DEFAULT_CALENDAR_COLORS[calendars.length % DEFAULT_CALENDAR_COLORS.length]
      },
    }),
    {
      name: 'silentsuite-calendar-lists',
      // Version 1 records each calendar's Birthdays marker. An older saved list could hold a
      // Birthdays calendar turned off since: its calendars wait for the marker read.
      version: 1,
      migrate: (persisted, version) => {
        const state = persisted as Partial<CalendarListState> | null
        if (version >= 1 || !state || !Array.isArray(state.calendars)) return state as CalendarListState
        return {
          ...state,
          calendars: state.calendars.map((calendar) => (
            calendar.id === 'default' ? calendar : { ...calendar, birthdayMarker: 'unknown' as const }
          )),
        } as CalendarListState
      },
      // Decrypted names stay in the tab when this device is not remembered.
      storage: createJSONStorage(() => tabScopedStateStorage),
    },
  ),
)

registerScopedStore(() => useCalendarListStore.persist.rehydrate())
