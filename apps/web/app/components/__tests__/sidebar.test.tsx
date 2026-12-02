import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Sidebar } from '../sidebar'
import { publishAndroidPresentation } from '@/app/lib/android-presentation'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'

vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: (selector: (state: { accountFingerprint: string }) => unknown) => selector({ accountFingerprint: 'sidebar-account' }),
}))

const state = vi.hoisted(() => ({ preferenceStatus: 'loading', miniCalendar: vi.fn(), android: false }))

vi.mock('@/app/lib/android-bundle', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/android-bundle')>(),
  get isAndroidBundle() { return state.android },
}))

vi.mock('next/navigation', () => ({ usePathname: () => '/calendar' }))
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
vi.mock('@/app/stores/use-sidebar-store', () => ({
  useSidebarStore: () => ({ isExpanded: true, toggle: vi.fn() }),
  initializeSidebar: vi.fn(),
}))
vi.mock('@/app/stores/use-auth-store', () => ({ useAuthStore: () => false }))
vi.mock('@/app/lib/self-hosted', () => ({ isSelfHosted: false }))
vi.mock('@/app/stores/use-preferences-sync-store', () => ({
  usePreferencesSyncStore: (selector: (value: { status: string }) => unknown) => selector({ status: state.preferenceStatus }),
}))
vi.mock('@/app/(app)/calendar/components/MiniCalendar', () => ({
  MiniCalendar: () => { state.miniCalendar(); return <div>mini calendar</div> },
}))
vi.mock('@/app/components/CalendarListPanel', () => ({ CalendarListPanel: () => <div>calendar lists</div> }))
vi.mock('@/app/components/TaskListPanel', () => ({ TaskListPanel: () => null }))
vi.mock('@/app/components/ContactListPanel', () => ({ ContactListPanel: () => null }))
vi.mock('@/app/components/NotebookListPanel', () => ({ NotebookListPanel: () => null }))
vi.mock('@/app/components/OnboardingChecklist', () => ({
  OnboardingChecklist: () => null,
  OnboardingChecklistAt: ({ width }: { width: string }) => <div>checklist {width}</div>,
}))

describe('Sidebar preference readiness', () => {
  beforeEach(() => {
    state.preferenceStatus = 'loading'
    state.miniCalendar.mockClear()
    state.android = false
    useExperimentalStore.setState({ hydrated: true, notesAccounts: [] })
  })

  it('keeps its onboarding checklist to md and up, leaving phones to the settings copy', () => {
    render(<Sidebar />)
    expect(screen.getByText('checklist md-up')).toBeInTheDocument()
  })

  it('only exposes Notes after opting in', () => {
    const view = render(<Sidebar />)
    expect(screen.queryByRole('link', { name: 'notes' })).not.toBeInTheDocument()
    view.unmount()
    useExperimentalStore.setState({ notesAccounts: ['sidebar-account'] })
    render(<Sidebar />)
    expect(screen.getByRole('link', { name: 'notes' })).toHaveAttribute('href', '/notes')
  })

  it('keeps wide Android navigation and collection panels with only the bundled routes', () => {
    state.android = true
    vi.stubEnv('__NEXT_TRAILING_SLASH', 'true')
    onTestFinished(() => { vi.unstubAllEnvs() })
    useExperimentalStore.setState({ notesAccounts: ['sidebar-account'] })
    render(<Sidebar />)
    expect(screen.getByRole('navigation')).toHaveClass('hidden', 'md:flex')
    expect(screen.getAllByRole('link').map((link) => link.getAttribute('href')))
      .toEqual(['/calendar/', '/tasks/', '/contacts/', '/settings/experimental/#notes', '/settings/'])
    expect(screen.getByText('calendar lists')).toBeInTheDocument()
  })

  it('keeps navigation and calendar lists visible without mounting MiniCalendar while pending', () => {
    render(<Sidebar />)

    expect(state.miniCalendar).not.toHaveBeenCalled()
    expect(screen.getByText('calendar lists')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /calendar/i })).toBeInTheDocument()
  })

  it.each(['ready', 'unavailable', 'failed'])('mounts MiniCalendar at terminal status %s', (status) => {
    state.preferenceStatus = status
    render(<Sidebar />)
    expect(screen.getByText('mini calendar')).toBeInTheDocument()
  })

  it('omits the Calendar tab and panels in wide Android mode when Calendar is hidden', () => {
    state.android = true
    state.preferenceStatus = 'ready'
    publishAndroidPresentation({ calendar: false, tasks: true, contacts: true })
    render(<Sidebar />)
    expect(screen.queryByRole('link', { name: /calendar/i })).toBeNull()
    expect(screen.queryByText('calendar lists')).toBeNull()
    expect(state.miniCalendar).not.toHaveBeenCalled()
  })
})
