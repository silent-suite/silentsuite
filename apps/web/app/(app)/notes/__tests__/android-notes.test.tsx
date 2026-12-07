import 'fake-indexeddb/auto'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import NotesPage from '../page'
import { BrowserExperiments } from '../../settings/experimental/browser-experiments'
import { AndroidHomePolicy } from '@/app/components/android-home-policy'
import { bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { ANDROID_SETTINGS_BRIDGE, AndroidSettingsError, type AndroidSettingsClient } from '@/app/lib/android-settings-channel'
import { finishWebNotesHandoff } from '@/app/lib/android-notes-handoff'
import { androidDomainCanWrite, androidDomainVisible, runAndroidDomainWrite } from '@/app/lib/android-presentation'
import { clearAll, enqueue, getAll } from '@/app/lib/offline-queue'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { registerNoteEditor } from '@/app/stores/use-note-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'

const sdk = vi.hoisted(() => ({ createCollection: vi.fn(), deleteItem: vi.fn(), listCollections: vi.fn() }))
vi.hoisted(() => vi.stubEnv('NEXT_PUBLIC_ANDROID_BUNDLE', 'true'))
vi.mock('@silentsuite/core', async (original) => ({ ...await original<object>(), ...sdk }))
vi.mock('../../settings/experimental/browser-experiments', () => import('@/android-bundle/hidden-settings'))
vi.mock('next/navigation', () => ({ usePathname: () => '/notes/', useRouter: () => ({ replace: vi.fn() }) }))

const email = 'notes@example.test'
const notebook = { uid: 'notebook', accessLevel: 1, getMeta: () => ({ name: 'Personal Notes' }) }
const fetchCollection = vi.fn()
const account = { getCollectionManager: () => ({ fetch: fetchCollection }) }
const item = { uid: 'note', getContent: vi.fn(async () => 'example note'), getMeta: () => ({}) }
let presentationFailed: boolean
let owner: 'native' | 'web' | 'transition'
let fingerprint: string
let attempt = 0

function bundle() {
  renderWithIntl(<AndroidHomePolicy><BrowserExperiments /><NotesPage /></AndroidHomePolicy>)
}

async function changeOwner(next: typeof owner) {
  owner = next
  await act(async () => { window.dispatchEvent(new Event('focus')) })
}

function setNotebooks(notes: unknown[]) {
  useEtebaseStore.setState(state => ({ collections: { ...state.collections, notes } }))
}

beforeEach(async () => {
  bumpAccountEpoch()
  await clearAll()
  localStorage.clear()
  localStorage.setItem('silentsuite-android-account', email)
  fingerprint = `notes-account-${++attempt}`
  owner = 'web'
  presentationFailed = false
  const port = Object.assign(new EventTarget(), {
    postMessage(raw: string) {
      const { id, operation } = JSON.parse(raw)
      expect(operation).toBe('readPresentation')
      const result = { calendar: true, tasks: true, contacts: true, notesEditor: owner }
      queueMicrotask(() => port.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify(presentationFailed
          ? { version: 1, id, ok: false, error: 'failed' }
          : { version: 1, id, ok: true, result }),
      })))
    },
  })
  vi.stubGlobal(ANDROID_SETTINGS_BRIDGE, port)
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
  useExperimentalStore.setState({ hydrated: true, notesAccounts: [fingerprint] })
  useAuthStore.setState({ isAuthenticated: true, user: { id: 'notes-user', email }, canWrite: () => true })
  useSyncStore.setState({ isOnline: true, simulateSyncCycle: vi.fn() })
  useEtebaseStore.setState({
    ...useEtebaseStore.getInitialState(), account, accountFingerprint: fingerprint, isInitialized: true,
    collections: { ...useEtebaseStore.getInitialState().collections, notes: [notebook] },
    itemCache: new Map([[item.uid, item]]),
    itemTypeMap: new Map([[item.uid, 'notes']]),
    itemCollectionMap: new Map([[item.uid, notebook.uid]]),
    domainLoadState: { ...useEtebaseStore.getInitialState().domainLoadState, notes: 'loaded' },
  })
  fetchCollection.mockReset()
  item.getContent.mockClear()
  sdk.createCollection.mockReset().mockResolvedValue(notebook)
  sdk.deleteItem.mockReset().mockResolvedValue(undefined)
  sdk.listCollections.mockReset().mockResolvedValue([])
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Notes in the Android bundle', () => {
  it('uses the verified owner instead of the browser flag and gates item download, mutations and replay', async () => {
    owner = 'native'
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }
    await enqueue({ type: 'delete', collectionType: 'notes', collectionUid: notebook.uid, itemUid: item.uid }, guard)
    bundle()
    await screen.findByText('Notes opens in the Android editor on this device. To use Notes here, switch to the web editor.')
    expect(screen.queryByRole('button', { name: 'New note' })).toBeNull()
    await expect(useEtebaseStore.getState().fetchAllItems('notes')).resolves.toEqual([])
    await expect(useEtebaseStore.getState().refreshCollection('notes')).resolves.toEqual([])
    await expect(useEtebaseStore.getState().createCollection('notes', 'Forbidden')).resolves.toBeNull()
    await expect(useSyncStore.getState().replayOfflineQueue()).resolves.toBe(0)
    expect(await getAll(guard)).toHaveLength(1)
    expect(fetchCollection).not.toHaveBeenCalled()
    expect(item.getContent).not.toHaveBeenCalled()
    expect(sdk.createCollection).not.toHaveBeenCalled()
    expect(sdk.deleteItem).not.toHaveBeenCalled()

    useExperimentalStore.setState({ notesAccounts: [] })
    await changeOwner('web')
    expect(await screen.findByRole('button', { name: 'New note' })).toBeInTheDocument()
    await waitFor(async () => expect(await getAll(guard)).toHaveLength(0))
    expect(sdk.deleteItem).toHaveBeenCalledOnce()
    expect(await useEtebaseStore.getState().fetchAllItems('notes')).toHaveLength(1)
    await changeOwner('transition')
    expect(screen.queryByRole('button', { name: 'New note' })).toBeNull()
    expect(androidDomainVisible('notes')).toBe(false)
  })

  it('keeps unsaved editor text mounted during a failed presentation read', async () => {
    bundle()
    await screen.findByRole('button', { name: 'New note' })
    const flush = vi.fn(async () => {})
    const remove = registerNoteEditor('draft-not-yet-durable', {
      draft: () => ({ title: 'Local draft', content: 'Unconfirmed text' }),
      base: () => ({ title: 'Local draft', content: '', revision: 'r1' }),
      chainIdle: () => true,
      flushAndWait: flush,
      isClean: () => false,
      periodGen: () => 1,
    })
    try {
      presentationFailed = true
      await changeOwner('web')
      expect(flush).toHaveBeenCalledOnce()
      expect(screen.getByRole('button', { name: 'New note' })).toBeInTheDocument()
      expect(androidDomainCanWrite('notes')).toBe(false)

      presentationFailed = false
      await changeOwner('web')
      expect(androidDomainCanWrite('notes')).toBe(true)
      expect(screen.getByRole('button', { name: 'New note' })).toBeInTheDocument()
    } finally {
      remove()
    }
  })

  it('waits for admitted Notes writes, blocks on queued notes and revokes before clean settlement', async () => {
    bundle()
    await screen.findByRole('button', { name: 'New note' })
    const attemptId = '95d76315-34ad-41ff-b194-69ed314378b8'
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }
    await enqueue({ type: 'delete', collectionType: 'notes', collectionUid: notebook.uid, itemUid: item.uid }, guard)
    let release!: () => void
    const admitted = runAndroidDomainWrite('notes', false, () => new Promise<true>(resolve => {
      release = () => resolve(true)
    }))
    await waitFor(() => expect(release).toBeDefined())
    const request = vi.fn(async () => { throw new AndroidSettingsError('blocked') })
    const client = { request, close: vi.fn() } as AndroidSettingsClient
    const blocked = finishWebNotesHandoff(client, attemptId, () => true)
    expect(androidDomainCanWrite('notes')).toBe(false)
    expect(request).not.toHaveBeenCalled()
    release()
    await admitted
    await expect(blocked).rejects.toMatchObject({ code: 'blocked' })
    expect(request).toHaveBeenCalledWith({ operation: 'settleWebNotesHandoff', args: { attemptId, result: 'blocked' } })
    expect(androidDomainCanWrite('notes')).toBe(true)

    await clearAll()
    request.mockImplementationOnce(async () => {
      expect(androidDomainVisible('notes')).toBe(false)
      owner = 'native'
      return null as never
    })
    await act(async () => { await finishWebNotesHandoff(client, attemptId, () => true) })
    expect(request).toHaveBeenLastCalledWith({ operation: 'settleWebNotesHandoff', args: { attemptId, result: 'clean' } })
    expect(androidDomainCanWrite('notes')).toBe(false)
  })

  it('requires the authenticated bound profile and its exact fingerprint', async () => {
    useAuthStore.setState({ isAuthenticated: false })
    bundle()
    await screen.findByRole('link', { name: 'Open Experimental settings' })
    expect(androidDomainVisible('notes')).toBe(false)
    cleanup()
    useAuthStore.setState({ isAuthenticated: true })
    localStorage.setItem('silentsuite-android-account', 'other@example.test')
    bundle()
    await screen.findByRole('link', { name: 'Open Experimental settings' })
    expect(androidDomainVisible('notes')).toBe(false)
    cleanup()

    localStorage.setItem('silentsuite-android-account', email)
    bundle()
    await screen.findByRole('button', { name: 'New note' })
    await act(async () => { useEtebaseStore.setState({ accountFingerprint: 'different-key' }) })
    expect(screen.queryByRole('button', { name: 'New note' })).toBeNull()
    await expect(useEtebaseStore.getState().createCollection('notes', 'Forbidden')).resolves.toBeNull()
    expect(sdk.createCollection).not.toHaveBeenCalled()
  })

  it('rechecks ownership after local encryption and before a notebook upload', async () => {
    bundle()
    await screen.findByRole('button', { name: 'New note' })
    let resume!: () => void
    const dispatched = vi.fn()
    sdk.createCollection.mockImplementation(async (_account, _type, _meta, beforeDispatch) => {
      await new Promise<void>(resolve => { resume = resolve })
      beforeDispatch()
      dispatched()
      return notebook
    })
    const create = useEtebaseStore.getState().createCollection('notes', 'Cancelled')
    await waitFor(() => expect(resume).toBeDefined())
    await changeOwner('native')
    resume()
    await expect(create).resolves.toBeNull()
    expect(dispatched).not.toHaveBeenCalled()
  })

  it.each(['existing', 'read-only', 'offline'])('skips first notebook creation when %s', async mode => {
    if (mode !== 'existing') setNotebooks([])
    if (mode === 'read-only') useAuthStore.setState({ canWrite: () => false })
    if (mode === 'offline') {
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
      useSyncStore.setState({ isOnline: false })
    }
    bundle()
    await screen.findByRole('button', { name: 'New note' })
    if (mode === 'offline') expect(screen.getByText('Connect to create your first notebook.')).toBeInTheDocument()
    expect(sdk.createCollection).not.toHaveBeenCalled()
  })

  it('creates one first notebook through the bundled route with browser experiments replaced', async () => {
    setNotebooks([])
    bundle()
    await waitFor(() => expect(useEtebaseStore.getState().collections.notes).toEqual([notebook]))
    expect(sdk.createCollection).toHaveBeenCalledExactlyOnceWith(
      account, 'etebase.md.note', expect.objectContaining({ name: 'Personal Notes' }), expect.any(Function),
    )
    expect(screen.queryByRole('switch', { name: 'Enable Notes' })).toBeNull()
  })

  it('refreshes before retry after a lost response and keeps the notebook found by refresh', async () => {
    setNotebooks([])
    sdk.createCollection.mockRejectedValueOnce(new TypeError('Response lost'))
    bundle()
    await screen.findByText('Couldn’t set up your first notebook. Try again.')
    sdk.listCollections.mockRejectedValueOnce(new TypeError('Listing unavailable'))
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByText('Couldn’t set up your first notebook. Try again.')
    expect(sdk.createCollection).toHaveBeenCalledOnce()
    sdk.listCollections.mockResolvedValueOnce([notebook])
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(useEtebaseStore.getState().collections.notes).toEqual([notebook]))
    expect(sdk.listCollections.mock.calls).toEqual([[account, 'etebase.md.note'], [account, 'etebase.md.note']])
    expect(sdk.createCollection).toHaveBeenCalledOnce()
  })
})
