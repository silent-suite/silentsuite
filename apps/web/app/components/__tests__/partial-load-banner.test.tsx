import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { render } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { getMessagesForLocale } from '@/i18n/messages'
import { PartialLoadBanner } from '../partial-load-banner'

const authState = {
  isAuthenticated: false,
}

const etebaseState = {
  domainLoadState: { calendar: 'loaded' } as Record<string, string>,
  restoreBlocked: false,
}

const syncState = {
  partialLoad: false,
  syncStatus: 'synced' as const,
  simulateSyncCycle: vi.fn(),
}

vi.mock('@/app/stores/use-auth-store', () => ({
  useAuthStore: (selector: (s: typeof authState) => unknown) => selector(authState),
}))

vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: (selector: (s: typeof etebaseState) => unknown) => selector(etebaseState),
}))

vi.mock('@/app/stores/use-sync-store', () => ({
  useSyncStore: (selector: (s: typeof syncState) => unknown) => selector(syncState),
}))

describe('PartialLoadBanner', () => {
  beforeEach(() => {
    authState.isAuthenticated = false
    etebaseState.restoreBlocked = false
    etebaseState.domainLoadState = { calendar: 'loaded' }
    syncState.partialLoad = false
    syncState.syncStatus = 'synced'
    syncState.simulateSyncCycle.mockClear()
  })

  it('renders when authenticated with a partial load', () => {
    authState.isAuthenticated = true
    syncState.partialLoad = true

    renderWithIntl(<PartialLoadBanner />)

    expect(screen.getByText(/Some of your data couldn't be loaded just now/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /retry sync/i })).toBeEnabled()
  })

  it('names the failed lists and keeps the reassurance and retry hint', () => {
    authState.isAuthenticated = true
    syncState.partialLoad = true
    etebaseState.domainLoadState = { calendar: 'failed', contacts: 'loaded' }
    const { container, rerender } = renderWithIntl(<PartialLoadBanner />)
    expect(container).toHaveTextContent("Your calendar couldn't be loaded just now. Nothing was lost. SilentSuite will try again automatically, or press Retry.")

    etebaseState.domainLoadState = { calendar: 'failed', contacts: 'failed' }
    rerender(<PartialLoadBanner />)
    expect(container).toHaveTextContent("Your calendar and contacts couldn't be loaded just now.")

    etebaseState.domainLoadState = { calendar: 'failed', contacts: 'failed', tasks: 'failed', notes: 'failed' }
    rerender(<PartialLoadBanner />)
    expect(container).toHaveTextContent("Your calendar, contacts, tasks and notes couldn't be loaded just now.")
  })

  it('hides when restore-blocked is active, unauthenticated, or healthy', () => {
    authState.isAuthenticated = true
    syncState.partialLoad = true
    etebaseState.restoreBlocked = true
    const { container, rerender } = renderWithIntl(<PartialLoadBanner />)
    expect(container).toBeEmptyDOMElement()

    etebaseState.restoreBlocked = false
    authState.isAuthenticated = false
    rerender(<PartialLoadBanner />)
    expect(container).toBeEmptyDOMElement()

    authState.isAuthenticated = true
    syncState.partialLoad = false
    rerender(<PartialLoadBanner />)
    expect(container).toBeEmptyDOMElement()
  })

  it('offers a report immediately for an actual failed domain', () => {
    authState.isAuthenticated = true
    syncState.partialLoad = true
    etebaseState.domainLoadState.calendar = 'failed'
    renderWithIntl(<PartialLoadBanner />)
    expect(screen.getByRole('link', { name: 'Report this failure' })).toHaveAttribute('href', '/settings/report?reason=domain&domains=calendar')
  })

  it('uses static privacy-safe copy and retries sync', () => {
    authState.isAuthenticated = true
    syncState.partialLoad = true

    const { container } = renderWithIntl(<PartialLoadBanner />)
    const text = container.textContent ?? ''
    expect(text).not.toMatch(/restoreSession|sessionRead|listItems|syncEngine|item-|col-|uid|token/i)
    expect(text).not.toMatch(/error|failed/i)

    fireEvent.click(screen.getByRole('button', { name: /retry sync/i }))
    expect(syncState.simulateSyncCycle).toHaveBeenCalledTimes(1)
  })

  it('uses contrasting foregrounds in both light and dark modes', () => {
    authState.isAuthenticated = true
    syncState.partialLoad = true

    renderWithIntl(<PartialLoadBanner />)

    expect(screen.getByText(/Some of your data couldn't be loaded just now/i)).toHaveClass(
      'text-amber-800',
      'dark:text-amber-100',
    )
    expect(screen.getByRole('button', { name: /retry sync/i })).toHaveClass(
      'text-amber-800',
      'dark:text-amber-100',
    )
  })

  it('disables retry while syncing or offline', () => {
    authState.isAuthenticated = true
    syncState.partialLoad = true
    syncState.syncStatus = 'syncing'

    const { rerender } = renderWithIntl(<PartialLoadBanner />)
    expect(screen.getByRole('button', { name: /retry sync/i })).toBeDisabled()

    syncState.syncStatus = 'offline'
    rerender(<PartialLoadBanner />)
    expect(screen.getByRole('button', { name: /retry sync/i })).toBeDisabled()
  })

  it('names the failed lists in German', () => {
    authState.isAuthenticated = true
    syncState.partialLoad = true
    etebaseState.domainLoadState = { calendar: 'failed', contacts: 'failed', tasks: 'failed' }
    const { container } = render(
      <NextIntlClientProvider locale="de" messages={getMessagesForLocale('de')}><PartialLoadBanner /></NextIntlClientProvider>,
    )
    expect(container).toHaveTextContent('Gerade nicht geladen werden konnten: Kalender, Kontakte und Aufgaben. Es ist nichts verloren gegangen.')
  })
})
