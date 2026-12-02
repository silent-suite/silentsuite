import { fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import en from '@/messages/en.json'
import it_ from '@/messages/it.json'
import { Header } from '../header'

const nav = vi.hoisted(() => ({ pathname: '/tasks', android: false }))

vi.mock('next/navigation', () => ({ usePathname: () => nav.pathname }))
vi.mock('@/app/lib/android-bundle', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/android-bundle')>(),
  get isAndroidBundle() { return nav.android },
}))
vi.mock('@/app/components/theme-toggle', () => ({ ThemeToggle: () => null }))
vi.mock('@/app/components/SyncIndicator', () => ({ SyncIndicator: () => null }))
vi.mock('@/app/components/SignOutDialog', () => ({ SignOutDialog: () => null }))
vi.mock('@/app/stores/use-auth-store', () => ({ useAuthStore: () => ({ user: null, logout: vi.fn() }) }))
vi.mock('@/app/lib/local-only-changes', () => ({
  captureSignOutAccount: vi.fn(),
  isSignOutAccountCurrent: vi.fn(),
  readLocalOnlyChanges: vi.fn(),
}))

function renderHeader(locale: 'en' | 'it') {
  return render(
    <NextIntlClientProvider locale={locale} messages={locale === 'it' ? it_ : en}>
      <Header />
    </NextIntlClientProvider>,
  )
}

describe('Header route title', () => {
  beforeEach(() => {
    document.title = ''
    nav.android = false
  })

  it.each([
    ['/calendar', 'Calendario'],
    ['/tasks', 'Attività'],
    ['/notes', 'Note'],
    ['/contacts', 'Contatti'],
    ['/settings/account', 'Impostazioni'],
  ])('uses the sidebar navigation name for %s in Italian', (pathname, name) => {
    nav.pathname = pathname
    renderHeader('it')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(name)
    expect(document.title).toBe(`${name} | SilentSuite`)
  })

  it('keeps the English names and the plain fallback', () => {
    nav.pathname = '/tasks'
    const view = renderHeader('en')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Tasks')
    expect(document.title).toBe('Tasks | SilentSuite')
    view.unmount()

    nav.pathname = '/admin'
    renderHeader('en')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('SilentSuite')
    expect(document.title).toBe('SilentSuite')
  })

  it.each([['/tasks/', 'Tasks'], ['/contacts/', 'Contacts']])('shows %s with the bundled header actions', (path, title) => {
    nav.android = true
    nav.pathname = path
    renderHeader('en')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(title)
    fireEvent.click(screen.getByRole('button', { name: 'User menu' }))
    expect(screen.getByRole('menuitem', { name: 'Sign out of web app' })).toBeVisible()
    expect(screen.queryByRole('link', { name: 'Account settings' })).toBeNull()
  })
})
