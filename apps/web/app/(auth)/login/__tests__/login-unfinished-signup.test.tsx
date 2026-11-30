import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import LoginPage from '../page'

const UNFINISHED = "Your signup isn't finished, so there's no active account for this email yet. Continue signup to choose how to pay."
const android = vi.hoisted(() => ({ bundle: false }))
const authState = {
  login: vi.fn(async () => {}),
  unlockEtebaseSession: vi.fn(async () => {}),
  restoreSession: vi.fn(async () => {}),
  fetchSubscription: vi.fn(async () => {}),
  isLoading: false,
  error: null as string | null,
  signupUnfinished: false,
  clearError: vi.fn(),
  isAuthenticated: false,
}

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }), useSearchParams: () => new URLSearchParams() }))
vi.mock('@/app/stores/use-auth-store', () => ({
  AUTH_REFRESH_RETRY_MESSAGE: 'restore-retry',
  useAuthStore: Object.assign((selector?: (s: typeof authState) => unknown) =>
    selector ? selector(authState) : authState, { getState: () => authState }),
}))
vi.mock('@/app/lib/android-bundle', () => ({
  get isAndroidBundle() { return android.bundle },
  androidBoundAccount: () => null,
  isLoginAllowedForAndroidAccount: () => true,
}))

beforeEach(() => {
  android.bundle = false
  authState.error = null
  authState.signupUnfinished = false
})

describe('login for an unfinished paid signup', () => {
  it('shows a plain /signup "Continue signup" link with no email in it', () => {
    authState.error = UNFINISHED
    authState.signupUnfinished = true
    render(<LoginPage />)
    expect(screen.getByRole('alert')).toHaveTextContent(UNFINISHED)
    expect(screen.getByRole('link', { name: 'Continue signup' })).toHaveAttribute('href', '/signup')
  })

  it('hides the link in the Android bundle, where signup links are hidden', () => {
    android.bundle = true
    authState.error = UNFINISHED
    authState.signupUnfinished = true
    render(<LoginPage />)
    expect(screen.getByRole('alert')).toHaveTextContent(UNFINISHED)
    expect(screen.queryByRole('link', { name: 'Continue signup' })).not.toBeInTheDocument()
  })

  it.each([
    'This account needs a manual check before it can open. Email support@silentsuite.io.',
    'Account not fully set up. Please complete signup first.',
  ])('shows no signup link for "%s"', (error) => {
    authState.error = error
    render(<LoginPage />)
    expect(screen.getByRole('alert')).toHaveTextContent(error)
    expect(screen.queryByRole('link', { name: 'Continue signup' })).not.toBeInTheDocument()
  })
})
