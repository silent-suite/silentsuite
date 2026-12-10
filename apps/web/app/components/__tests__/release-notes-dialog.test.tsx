import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createSyncedPreferences, listCollections, serializePreferences } from '@silentsuite/core'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { DISPLAY_VERSION } from '@/app/lib/constants'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { usePreferencesSyncStore } from '@/app/stores/use-preferences-sync-store'
import { useToastStore } from '@/app/stores/use-toast-store'
import { ReleaseNotesDialog } from '../release-notes-dialog'

// Keep interaction tests valid for releases with different features or no experiments.
vi.mock('@/release-notes/current.json', () => ({
  default: {
    en: {
      changes: ['A web change.'],
      experimental: [
        { text: 'Notes.', href: '/settings/experimental#enable-notes' },
        { text: 'Appearance.', href: '/settings/experimental#appearance-title' },
      ],
    },
  },
}))

vi.mock('@silentsuite/core', async (original) => {
  const actual = await original<typeof import('@silentsuite/core')>()
  return { ...actual, listCollections: vi.fn(actual.listCollections) }
})

const bundle = vi.hoisted(() => ({ android: false }))
vi.mock('@/app/lib/android-bundle', async (original) => ({
  ...await original<typeof import('@/app/lib/android-bundle')>(),
  get isAndroidBundle() { return bundle.android },
}))

const pushNow = vi.fn(async () => true)

async function load(seen?: string) {
  const items = seen ? [{
    uid: 'preferences',
    content: serializePreferences(createSyncedPreferences({ lastSeenReleaseNotes: seen })),
  }] : []
  await act(() => usePreferencesSyncStore.getState().loadFromRemote(items))
}

beforeEach(() => {
  bundle.android = false
  pushNow.mockClear()
  usePreferencesSyncStore.getState().destroy()
  usePreferencesStore.getState().resetSyncedPreferences()
  usePreferencesSyncStore.setState({ pushNow })
  useEtebaseStore.setState({ account: {} })
  useToastStore.setState({ toasts: [] })
})

describe('web release notes', () => {
  it('waits for the remote read and stays closed when another device dismissed the release', async () => {
    renderWithIntl(<ReleaseNotesDialog />)
    expect(screen.queryByRole('dialog')).toBeNull()
    await load(DISPLAY_VERSION)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(pushNow).not.toHaveBeenCalled()
  })

  it('saves a dismissal that a fresh browser can read from the same account', async () => {
    const remote: { uid: string; content: string; collectionUid: string; revision: null }[] = []
    const refreshCollection = vi.fn(async () => remote)
    const createItem = vi.fn(async (_domain: string, content: string) => {
      remote.push({ uid: 'preferences', content, collectionUid: 'collection', revision: null })
      return 'preferences'
    })
    useEtebaseStore.setState({
      collections: { ...useEtebaseStore.getState().collections, preferences: [{ uid: 'collection' }] },
      refreshCollection,
      createItem,
    })
    usePreferencesSyncStore.setState({ pushNow: usePreferencesSyncStore.getInitialState().pushNow })
    renderWithIntl(<ReleaseNotesDialog />)
    await act(() => usePreferencesSyncStore.getState().initialize())
    expect(createItem).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'OK' }))
    await waitFor(() => expect(createItem).toHaveBeenCalledTimes(1))
    act(() => {
      usePreferencesSyncStore.getState().destroy()
      usePreferencesStore.getState().resetSyncedPreferences()
    })
    expect(usePreferencesStore.getState().lastSeenReleaseNotes).toBe('')
    await act(() => usePreferencesSyncStore.getState().initialize())
    expect(usePreferencesStore.getState().lastSeenReleaseNotes).toBe(DISPLAY_VERSION)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('saves the dismissal when a periodic preferences read overlaps it', async () => {
    const remote: { uid: string; content: string; collectionUid: string; revision: null }[] = []
    let overlap = false
    const refreshCollection = vi.fn(async () => {
      // A sync-cycle read starts while the dismissal is reading.
      if (overlap) {
        overlap = false
        usePreferencesSyncStore.getState().beginRemoteRead()
      }
      return remote
    })
    const createItem = vi.fn(async (_domain: string, content: string) => {
      remote.push({ uid: 'preferences', content, collectionUid: 'collection', revision: null })
      return 'preferences'
    })
    useEtebaseStore.setState({
      collections: { ...useEtebaseStore.getState().collections, preferences: [{ uid: 'collection' }] },
      refreshCollection,
      createItem,
    })
    usePreferencesSyncStore.setState({ pushNow: usePreferencesSyncStore.getInitialState().pushNow })
    renderWithIntl(<ReleaseNotesDialog />)
    await act(() => usePreferencesSyncStore.getState().initialize())
    overlap = true
    fireEvent.click(screen.getByRole('button', { name: 'OK' }))
    await waitFor(() => expect(createItem).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(usePreferencesSyncStore.getState().remoteItemUid).toBe('preferences'))
    expect(useToastStore.getState().toasts).toEqual([])
  })

  it('shows one warning when the first dismissal cannot create the preferences collection', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    // The account has no Preferences collection yet; creating one fails.
    vi.mocked(listCollections).mockResolvedValueOnce([])
    useEtebaseStore.setState({
      collections: { ...useEtebaseStore.getState().collections, preferences: [] },
      createCollection: useEtebaseStore.getInitialState().createCollection,
    })
    usePreferencesSyncStore.setState({ pushNow: usePreferencesSyncStore.getInitialState().pushNow })
    renderWithIntl(<ReleaseNotesDialog />)
    await load()
    fireEvent.click(screen.getByRole('button', { name: 'OK' }))
    await waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ variant: 'warning', message: expect.stringContaining('Could not sync your dismissal') }),
    ])
    consoleError.mockRestore()
  })

  it('stays closed for a failed read, an earlier account, and a newer release', async () => {
    renderWithIntl(<ReleaseNotesDialog />)
    await act(() => usePreferencesSyncStore.getState().loadFromRemote([{ uid: 'broken', content: '{' }]))
    expect(usePreferencesSyncStore.getState().status).toBe('failed')
    expect(screen.queryByRole('dialog')).toBeNull()
    act(() => usePreferencesSyncStore.setState({ status: 'ready', operationEpoch: getAccountEpoch() - 1 }))
    expect(screen.queryByRole('dialog')).toBeNull()
    act(() => usePreferencesSyncStore.getState().destroy())
    await load('999.0.0')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('stays closed in the Android bundle after a successful read', async () => {
    bundle.android = true
    renderWithIntl(<ReleaseNotesDialog />)
    await load()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(pushNow).not.toHaveBeenCalled()
  })

  it.each(['OK', 'Close', 'Escape', 'Full release notes', 'Turn on'])('records the release when dismissed with %s', async (action) => {
    renderWithIntl(<ReleaseNotesDialog />)
    await load('0.1.0')
    expect(screen.getByRole('dialog', { name: `What's new in ${DISPLAY_VERSION}` })).toBeVisible()
    const fullNotes = screen.getByRole('link', { name: 'Full release notes' })
    expect(fullNotes).toHaveAttribute('href', `https://github.com/silentsuite-io/silentsuite/releases/tag/v${DISPLAY_VERSION}`)
    const [notes, appearance] = screen.getAllByRole('link', { name: /^Turn on/ })
    expect(notes).toHaveAccessibleName('Turn on Notes.')
    expect(notes).toHaveAttribute('href', '/settings/experimental#enable-notes')
    expect(appearance).toHaveAttribute('href', '/settings/experimental#appearance-title')

    if (action === 'Escape') fireEvent.keyDown(document, { key: 'Escape' })
    else if (action === 'Turn on') {
      notes!.addEventListener('click', (event) => event.preventDefault(), { once: true })
      fireEvent.click(notes!)
    }
    else if (action === 'Full release notes') fireEvent.click(fullNotes)
    else fireEvent.click(screen.getByRole('button', { name: action }))

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(usePreferencesStore.getState().toSyncedPreferences().fields.lastSeenReleaseNotes.value).toBe(DISPLAY_VERSION)
    expect(pushNow).toHaveBeenCalledTimes(1)
  })
})
