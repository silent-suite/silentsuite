import 'fake-indexeddb/auto'
import { act, render } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  _resetForTests as resetDataCache,
  _setEncryptedCacheAvailableForTests,
  _setEnvelopeKeyForTests,
} from '@/app/lib/data-cache'
import { TEST_FINGERPRINT, resetRealOfflineQueue } from './offline-queue-store-test-utils'

// Fresh page load after the Birthdays calendar was turned off on another device: the saved
// calendar list paints first, then the real restore lists collections and reads markers.
// Only the session restore, fingerprint and SyncEngine are replaced; discovery, marker
// projection and list hydration are the real code against a fake collection manager.
const coreMock = vi.hoisted(() => {
  class FakeSyncEngine {
    trackCollection = vi.fn()
    untrackCollection = vi.fn()
    setStoken = vi.fn()
    onStokenAdvance = vi.fn()
    onChange = vi.fn(() => vi.fn())
    onStatusChange = vi.fn(() => vi.fn())
    start = vi.fn(async () => {})
    stop = vi.fn()
    pause = vi.fn()
    resume = vi.fn()
    syncNow = vi.fn(async () => {})
    getStatus = vi.fn(() => 'synced' as const)
  }
  return { restoreSession: vi.fn(), getAccountFingerprint: vi.fn(), SyncEngine: FakeSyncEngine }
})

vi.mock('@silentsuite/core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@silentsuite/core')>(),
  ...coreMock,
}))
vi.mock('@/app/lib/secure-storage', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/secure-storage')>(),
  secureGet: vi.fn(async () => 'raw-session'),
}))
vi.mock('@/app/stores/use-toast-store', () => ({ showErrorToast: vi.fn(), showSuccessToast: vi.fn() }))
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }))
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: {
    getState: () => ({ initialize: vi.fn(async () => {}), seedFromVisibleItems: vi.fn(), recordUsage: vi.fn() }),
  },
}))
vi.mock('@/app/stores/use-preferences-sync-store', () => ({
  usePreferencesSyncStore: {
    getState: () => ({ initialize: vi.fn(async () => {}), loadFromRemote: vi.fn(async () => {}) }),
  },
}))

import { useEtebaseStore } from '../use-etebase-store'
import { useSyncStore } from '../use-sync-store'
import { useCalendarListStore } from '../use-calendar-list-store'
import { useBirthdayMarkerStore } from '@/app/lib/birthday-calendar/markers'
import { hiddenCalendarIds, useShownCalendars } from '@/app/lib/birthday-calendar/shown'

const CALENDAR = 'etebase.vevent'
const ACTIVE = '{"type":"silentsuite.birthdays","v":1,"state":"active"}'
const RETIRED = '{"type":"silentsuite.birthdays","v":1,"state":"retired"}'
const LIST_KEY = 'silentsuite-calendar-lists'

const collection = (uid: string, name: string, content = '') => ({
  uid,
  isDeleted: false,
  accessLevel: 1,
  verify: () => true,
  getMeta: () => ({ name }),
  getContent: vi.fn(async () => content),
})

function fakeAccount(calendars: ReturnType<typeof collection>[]) {
  const page = (data: unknown[]) => ({ data, stoken: 'end', done: true })
  const manager = {
    list: vi.fn(async (type: string) => page(type === CALENDAR ? calendars : [collection(`${type}-1`, type)])),
    create: vi.fn(),
    upload: vi.fn(),
    fetch: vi.fn(),
    getItemManager: () => ({ list: vi.fn(async () => ({ data: [], stoken: null, done: true })) }),
  }
  coreMock.restoreSession.mockResolvedValue({ getCollectionManager: () => manager })
}

const saved = (id: string, name: string, birthdayMarker?: string) => ({
  id, name, color: '#10b981', visible: true, accessLevel: 1, ...(birthdayMarker ? { birthdayMarker } : {}),
})

// Every rendered list, in order: what the user saw.
const paints: string[][] = []
function Probe() {
  paints.push(useShownCalendars().map((calendar) => `${calendar.name}:${calendar.id}`))
  return null
}

// Server now: two Birthdays calendars, both retired (turned off since this browser last
// listed them), and an ordinary calendar that happens to be named "Birthdays".
const server = () => [
  collection('cal-1', 'Personal'),
  collection('bday-old', 'Birthdays', RETIRED),
  collection('bday-1', 'Birthdays', RETIRED),
  collection('cal-named', 'Birthdays', 'my own notes'),
]

async function paintSavedListThenRestore(savedList: { state: unknown; version: number }) {
  sessionStorage.setItem(LIST_KEY, JSON.stringify(savedList))
  await useCalendarListStore.persist.rehydrate()
  render(<Probe />)
  const firstPaint = paints[0]
  await act(async () => {
    await useEtebaseStore.getState().initialize()
  })
  return firstPaint
}

describe('Birthdays calendar on the first paint after a page load', () => {
  beforeEach(async () => {
    paints.length = 0
    sessionStorage.clear()
    await resetRealOfflineQueue()
    await resetDataCache()
    _setEnvelopeKeyForTests(await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']))
    _setEncryptedCacheAvailableForTests(true)
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useSyncStore.setState(useSyncStore.getInitialState(), true)
    useSyncStore.setState({ isOnline: true })
    useBirthdayMarkerStore.setState({ snapshot: null })
    coreMock.restoreSession.mockReset()
    coreMock.getAccountFingerprint.mockReset().mockReturnValue(TEST_FINGERPRINT)
    fakeAccount(server())
  })

  it('never paints a remembered Birthdays calendar; the ordinary "Birthdays" calendar shows from the first paint', async () => {
    const firstPaint = await paintSavedListThenRestore({
      version: 1,
      state: {
        defaultCalendarId: 'cal-1',
        calendars: [
          saved('cal-1', 'Personal', 'none'),
          saved('bday-old', 'Birthdays', 'retired'),
          // Active when this browser last listed it; turned off elsewhere since.
          saved('bday-1', 'Birthdays', 'active'),
          saved('cal-named', 'Birthdays', 'none'),
        ],
      },
    })

    expect(firstPaint).toEqual(['Personal:cal-1', 'Birthdays:cal-named'])
    expect(paints.flat().filter((row) => row.includes('bday'))).toEqual([])
    expect(paints.at(-1)).toEqual(['Personal:cal-1', 'Birthdays:cal-named'])
    // The marker read is saved with the list for the next page load; nothing was written.
    const next = JSON.parse(sessionStorage.getItem(LIST_KEY)!)
    expect(next.version).toBe(1)
    expect(Object.fromEntries(next.state.calendars.map((c: { id: string; birthdayMarker: string }) => [c.id, c.birthdayMarker])))
      .toEqual({ 'cal-1': 'none', 'bday-old': 'retired', 'bday-1': 'retired', 'cal-named': 'none' })
  })

  it('a list saved before markers were recorded paints none of its calendars until the markers are read', async () => {
    const firstPaint = await paintSavedListThenRestore({
      version: 0,
      state: {
        defaultCalendarId: 'cal-1',
        calendars: [
          saved('cal-1', 'Personal'),
          saved('bday-old', 'Birthdays'),
          saved('bday-1', 'Birthdays'),
          saved('cal-named', 'Birthdays'),
        ],
      },
    })

    expect(firstPaint).toEqual([])
    expect(paints.flat().filter((row) => row.includes('bday'))).toEqual([])
    expect(paints.at(-1)).toEqual(['Personal:cal-1', 'Birthdays:cal-named'])
  })

  it('an active Birthdays calendar appears once its marker is read', async () => {
    fakeAccount([collection('cal-1', 'Personal'), collection('bday-1', 'Birthdays', ACTIVE)])
    const firstPaint = await paintSavedListThenRestore({
      version: 1,
      state: { defaultCalendarId: 'cal-1', calendars: [saved('cal-1', 'Personal', 'none'), saved('bday-1', 'Birthdays', 'active')] },
    })

    expect(firstPaint).toEqual(['Personal:cal-1'])
    expect(paints.at(-1)).toEqual(['Personal:cal-1', 'Birthdays:bday-1'])
  })

  it('saves a calendar whose marker could not be read as unknown, so the next load waits for it', async () => {
    const unreadable = collection('cal-x', 'Mystery')
    unreadable.getContent.mockRejectedValue(new Error('decrypt failed'))
    fakeAccount([collection('cal-1', 'Personal'), unreadable])
    await paintSavedListThenRestore({ version: 1, state: { defaultCalendarId: 'cal-1', calendars: [] } })

    // Shown this session (unreadable is never treated as Birthdays), saved as not yet known.
    expect(paints.at(-1)).toEqual(['Personal:cal-1', 'Mystery:cal-x'])
    const next = JSON.parse(sessionStorage.getItem(LIST_KEY)!)
    expect(Object.fromEntries(next.state.calendars.map((c: { id: string; birthdayMarker: string }) => [c.id, c.birthdayMarker])))
      .toEqual({ 'cal-1': 'none', 'cal-x': 'unknown' })
  })

  it('in a loaded tab, a calendar discovered later waits for its own marker read (Sharing never lists a retired one)', async () => {
    const calendars = [collection('cal-1', 'Personal')]
    fakeAccount(calendars)
    await paintSavedListThenRestore({ version: 1, state: { defaultCalendarId: 'cal-1', calendars: [] } })

    // What the Sharing page lists (discovered calendars minus the hidden ids), after every
    // store change, so no intermediate state between discovery and marker read is missed.
    const sharing: string[][] = []
    let sawUnreadDiscovery = false
    const record = () => {
      const discovered = (useEtebaseStore.getState().collections.calendar as Array<{ uid: string }>).map((entry) => entry.uid)
      if (discovered.includes('bday-new') && !useBirthdayMarkerStore.getState().snapshot?.readIds?.includes('bday-new')) sawUnreadDiscovery = true
      const hidden = hiddenCalendarIds()
      sharing.push((useEtebaseStore.getState().collections.calendar as Array<{ uid: string }>)
        .filter((entry) => !hidden.includes(entry.uid)).map((entry) => entry.uid))
    }
    const unsubscribe = [useEtebaseStore.subscribe(record), useBirthdayMarkerStore.subscribe(record), useCalendarListStore.subscribe(record)]
    record()
    expect(sharing.at(-1)).toEqual(['cal-1'])

    // Another device adds a retired Birthdays calendar and an ordinary one; this tab re-lists.
    calendars.push(collection('bday-new', 'Birthdays', RETIRED), collection('cal-new', 'Work'))
    await act(async () => {
      await useEtebaseStore.getState().reconcileCollections()
    })

    unsubscribe.forEach((stop) => stop())
    // The window this guards: the new listing was published before its markers were read.
    expect(sawUnreadDiscovery).toBe(true)
    expect(sharing.flat()).not.toContain('bday-new')
    expect(sharing.at(-1)).toEqual(['cal-1', 'cal-new'])
    expect(paints.flat().filter((row) => row.includes('bday'))).toEqual([])
  })
})
