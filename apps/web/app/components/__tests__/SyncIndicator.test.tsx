import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, fireEvent, screen } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { NextIntlClientProvider } from 'next-intl'
import { getMessagesForLocale } from '@/i18n/messages'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { getAccountEpoch, bumpAccountEpoch } from '@/app/lib/account-epoch'
import { recordSyncOutcome } from '@/app/lib/sync-activity'
import { SyncIndicator } from '../SyncIndicator'
import type { SyncStatus } from '@silentsuite/core'

// Mock the sync store
const mockSyncState = {
  syncStatus: 'synced' as SyncStatus,
  lastSyncedAt: null as Date | null,
  error: null as string | null,
  pendingQueueCount: 0,
  heldQueueCount: 0,
  partialLoad: false,
  isOnline: true,
  simulateSyncCycle: vi.fn(),
}
const mockPreferenceState = { integrity: 'valid' as 'valid' | 'failed' }

vi.mock('@/app/stores/use-sync-store', () => ({
  useSyncStore: (selector: (s: typeof mockSyncState) => unknown) => selector(mockSyncState),
}))
vi.mock('@/app/stores/use-preferences-sync-store', () => ({
  usePreferencesSyncStore: (selector: (s: typeof mockPreferenceState) => unknown) => selector(mockPreferenceState),
}))

vi.mock('@/app/lib/format-time-ago', () => ({
  formatTimeAgo: () => 'just now',
}))

describe('SyncIndicator', () => {
  beforeEach(() => {
    mockSyncState.syncStatus = 'synced'
    mockSyncState.lastSyncedAt = null
    mockSyncState.error = null
    mockSyncState.pendingQueueCount = 0
    mockSyncState.heldQueueCount = 0
    mockSyncState.partialLoad = false
    mockSyncState.simulateSyncCycle.mockClear()
    mockPreferenceState.integrity = 'valid'
    sessionStorage.clear()
  })

  it('renders synced status with emerald color', () => {
    mockSyncState.syncStatus = 'synced'
    renderWithIntl(<SyncIndicator />)
    const dot = screen.getByRole('status')
    expect(dot).toHaveAttribute('aria-label', 'Sync status: synced')
    expect(dot.className).toContain('bg-success-500')
  })

  it('offers a report after two failed attempts and hides the link offline, after recovery and for a new account', () => {
    const epoch = bumpAccountEpoch()
    useAuthStore.setState({ isAuthenticated: true })
    recordSyncOutcome(epoch, 'sync_init_failed')
    const { rerender } = renderWithIntl(<SyncIndicator />)
    expect(screen.queryByRole('link', { name: 'Report this problem' })).toBeNull()
    act(() => recordSyncOutcome(epoch, 'sync_failed'))
    expect(screen.getByRole('link', { name: 'Report this problem' })).toHaveAttribute('href', '/settings/report?reason=sync')
    mockSyncState.isOnline = false
    rerender(<SyncIndicator />)
    expect(screen.queryByRole('link', { name: 'Report this problem' })).toBeNull()
    mockSyncState.isOnline = true
    mockSyncState.syncStatus = 'offline'
    rerender(<SyncIndicator />)
    expect(screen.queryByRole('link', { name: 'Report this problem' })).toBeNull()
    mockSyncState.syncStatus = 'synced'
    act(() => recordSyncOutcome(epoch, 'success'))
    expect(screen.queryByRole('link', { name: 'Report this problem' })).toBeNull()
    bumpAccountEpoch()
    act(() => recordSyncOutcome(epoch, 'sync_failed'))
    expect(screen.queryByRole('link', { name: 'Report this problem' })).toBeNull()
    useAuthStore.setState({ isAuthenticated: false })
  })

  it('renders syncing status with amber color', () => {
    mockSyncState.syncStatus = 'syncing'
    renderWithIntl(<SyncIndicator />)
    const dot = screen.getByRole('status')
    expect(dot).toHaveAttribute('aria-label', 'Sync status: syncing')
    expect(dot.className).toContain('bg-amber-400')
  })

  it('renders a synced warning affordance when partial load is active', () => {
    mockSyncState.syncStatus = 'synced'
    mockSyncState.partialLoad = true
    renderWithIntl(<SyncIndicator />)
    const dot = screen.getByRole('status')
    expect(dot).toHaveAttribute('aria-label', 'Sync status: synced with warning')
    expect(dot.className).toContain('bg-amber-400')
  })

  it('never shows synced green while kept changes wait for the user', () => {
    mockSyncState.syncStatus = 'synced'
    mockSyncState.heldQueueCount = 2
    renderWithIntl(<SyncIndicator />)
    const dot = screen.getByRole('status')
    expect(dot).toHaveAttribute('aria-label', 'Sync status: changes need your attention')
    expect(dot.className).not.toContain('bg-emerald-500')
    expect(dot.className).toContain('bg-amber-400')
    expect(screen.getByText('2 need attention')).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/not on the server/i)
  })

  it('keeps the error state ahead of kept changes', () => {
    mockSyncState.syncStatus = 'error'
    mockSyncState.heldQueueCount = 2
    renderWithIntl(<SyncIndicator />)
    expect(screen.getByRole('status')).toHaveAttribute('aria-label', 'Sync status: error')
    expect(screen.getByRole('status').className).toContain('bg-red-500')
  })

  it('renders offline status with gray color', () => {
    mockSyncState.syncStatus = 'offline'
    renderWithIntl(<SyncIndicator />)
    const dot = screen.getByRole('status')
    expect(dot).toHaveAttribute('aria-label', 'Sync status: offline')
    expect(dot.className).toContain('bg-gray-400')
  })

  it('renders error status with red color', () => {
    mockSyncState.syncStatus = 'error'
    renderWithIntl(<SyncIndicator />)
    const dot = screen.getByRole('status')
    expect(dot).toHaveAttribute('aria-label', 'Sync status: error')
    expect(dot.className).toContain('bg-red-500')
  })

  it('does not render diagnostics copy in the app chrome', () => {
    mockSyncState.syncStatus = 'error'
    sessionStorage.setItem('silentsuite.restore-diagnostics.v1', JSON.stringify({
      version: 1,
      source: 'restore',
      generatedAtMs: 1,
      etebaseHost: 'server.silentsuite.io',
      billingHost: 'api.silentsuite.io',
      failedPhase: 'restoreSession',
      entries: [{ phase: 'restoreSession', status: 'failed', errorName: 'Error' }],
    }))

    renderWithIntl(<SyncIndicator />)

    expect(screen.queryByRole('button', { name: 'Copy sync restore diagnostics' })).toBeNull()
    expect(screen.queryByText('Copy diagnostics')).toBeNull()
  })

  it('clicking sync button triggers simulateSyncCycle when available', () => {
    mockSyncState.syncStatus = 'synced'
    renderWithIntl(<SyncIndicator />)
    const button = screen.getByRole('button', { name: 'Sync now' })
    fireEvent.click(button)
    expect(mockSyncState.simulateSyncCycle).toHaveBeenCalledTimes(1)
  })

  it('shows a privacy-safe preference warning with the keyboard-accessible retry action', () => {
    mockPreferenceState.integrity = 'failed'
    renderWithIntl(<SyncIndicator />)

    const warning = screen.getByRole('status', { name: 'Account preferences could not be verified' })
    expect(warning).toBeInTheDocument()
    expect(warning).not.toHaveClass('hidden')
    expect(screen.getByText('!', { selector: '[aria-hidden="true"]' })).toBeInTheDocument()
    const retry = screen.getByRole('button', { name: 'Sync now' })
    retry.focus()
    expect(retry).toHaveFocus()
    expect(document.body.textContent).not.toMatch(/item|account-a|24h/i)
  })

  it('translates the sync store error codes in the tooltip and passes other text through', () => {
    mockSyncState.syncStatus = 'error'
    mockSyncState.error = 'Sync failed'
    const view = render(<SyncIndicator />, {
      wrapper: ({ children }) => (
        <NextIntlClientProvider locale="de" messages={getMessagesForLocale('de')}>{children}</NextIntlClientProvider>
      ),
    })
    fireEvent.mouseEnter(screen.getByRole('status').closest('div.relative.flex')!)
    expect(screen.getByText('Synchronisierung fehlgeschlagen')).toBeInTheDocument()
    view.unmount()

    mockSyncState.error = 'Unrecognised detail'
    const english = renderWithIntl(<SyncIndicator />)
    fireEvent.mouseEnter(screen.getByRole('status').closest('div.relative.flex')!)
    expect(screen.getByText('Unrecognised detail')).toBeInTheDocument()
    english.unmount()

    // An inherited object property name is ordinary text, not a translation key.
    mockSyncState.error = 'constructor'
    renderWithIntl(<SyncIndicator />)
    fireEvent.mouseEnter(screen.getByRole('status').closest('div.relative.flex')!)
    expect(screen.getByText('constructor')).toBeInTheDocument()
  })
})
