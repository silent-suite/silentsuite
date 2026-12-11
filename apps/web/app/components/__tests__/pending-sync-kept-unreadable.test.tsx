import { act, fireEvent, screen } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Nothing pending or failed: only changes kept at a session end that did not open (#1267).
const syncState = { pendingQueueCount: 0, failedQueueCount: 0, isOnline: true, replayOfflineQueue: vi.fn(), simulateSyncCycle: vi.fn() }
const etebaseState = { account: {}, accountFingerprint: 'account-1267', collections: { notes: [] }, domainLoadState: { notes: 'loaded' } }

vi.mock('@/app/stores/use-sync-store', () => ({
  useSyncStore: (selector: (state: typeof syncState) => unknown) => selector(syncState),
}))
vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: (selector: (state: typeof etebaseState) => unknown) => selector(etebaseState),
}))
vi.mock('@/app/lib/offline-queue', () => ({
  MAX_QUEUE_SIZE: 100,
  clearFailed: vi.fn(),
  retryFailed: vi.fn(),
  getStaleEntries: vi.fn().mockResolvedValue([]),
  getAll: vi.fn().mockResolvedValue([]),
  onCountChange: vi.fn(() => () => {}),
  isLegacyEntry: () => false,
  casStub: vi.fn(),
  dismissLegacy: vi.fn(),
}))
const kept = vi.hoisted(() => ({
  discardUnreadableKeptChanges: vi.fn(async () => {}),
  discardChangedKeptChanges: vi.fn(async () => {}),
}))
vi.mock('@/app/lib/kept-changes', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/app/lib/kept-changes')>()
  return { ...real, discardUnreadableKeptChanges: kept.discardUnreadableKeptChanges, discardChangedKeptChanges: kept.discardChangedKeptChanges }
})

import { useKeptChangesStore } from '@/app/lib/kept-changes'
import { PendingSyncBanner } from '../PendingSyncBanner'

const TEXT = "2 changes kept when a session ended can't be read on this device and won't be sent."
const CHANGED = "1 change kept when a session ended won't be sent: its item changed or was deleted on the server since."

describe('PendingSyncBanner, kept changes that did not open (#1267)', () => {
  beforeEach(() => {
    kept.discardUnreadableKeptChanges.mockClear()
    kept.discardChangedKeptChanges.mockClear()
    useKeptChangesStore.setState({ unreadable: null, changed: null })
  })

  it('lists them for this account, and Discard deletes only those listed', async () => {
    useKeptChangesStore.setState({ unreadable: { accountFingerprint: 'account-1267', ids: ['kept-1', 'kept-2'], summary: { count: 2, keptUntil: 1 } } })
    renderWithIntl(<PendingSyncBanner />)

    expect(screen.getByText(TEXT)).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /discard/i })) })

    expect(kept.discardUnreadableKeptChanges).toHaveBeenCalledWith('account-1267')
  })

  it('shows nothing for another account\'s', () => {
    useKeptChangesStore.setState({ unreadable: { accountFingerprint: 'another account', ids: ['kept-1', 'kept-2'], summary: { count: 2, keptUntil: 1 } } })
    const { container } = renderWithIntl(<PendingSyncBanner />)

    expect(container).toBeEmptyDOMElement()
  })

  it('lists those whose item changed on the server since apart, and their Discard deletes only them', async () => {
    useKeptChangesStore.setState({
      unreadable: { accountFingerprint: 'account-1267', ids: ['kept-1', 'kept-2'], summary: { count: 2, keptUntil: 1 } },
      changed: { accountFingerprint: 'account-1267', ids: ['kept-3'], summary: { count: 1, keptUntil: 1 } },
    })
    renderWithIntl(<PendingSyncBanner />)

    expect(screen.getByText(TEXT)).toBeInTheDocument()
    expect(screen.getByText(CHANGED)).toBeInTheDocument()
    const [, discardChanged] = screen.getAllByRole('button', { name: /discard/i })
    await act(async () => { fireEvent.click(discardChanged!) })

    expect(kept.discardChangedKeptChanges).toHaveBeenCalledWith('account-1267')
    expect(kept.discardUnreadableKeptChanges).not.toHaveBeenCalled()
  })

  it('shows those whose item changed on the server since when nothing else is listed', () => {
    useKeptChangesStore.setState({ changed: { accountFingerprint: 'account-1267', ids: ['kept-3'], summary: { count: 1, keptUntil: 1 } } })
    renderWithIntl(<PendingSyncBanner />)

    expect(screen.getByText(CHANGED)).toBeInTheDocument()
  })

  it('shows those of another account nowhere', () => {
    useKeptChangesStore.setState({ changed: { accountFingerprint: 'another account', ids: ['kept-3'], summary: { count: 1, keptUntil: 1 } } })
    const { container } = renderWithIntl(<PendingSyncBanner />)

    expect(container).toBeEmptyDOMElement()
  })
})
