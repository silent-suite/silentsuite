import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import LoginPage from '../page'

const replace = vi.fn()
const build = vi.hoisted(() => ({ android: false }))
let searchParams = new URLSearchParams()

const authState = {
  login: vi.fn(async () => {}),
  unlockEtebaseSession: vi.fn(async () => {}),
  isLoading: false,
  error: null as string | null,
  clearError: vi.fn(),
  isAuthenticated: false,
}

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace }),
  useSearchParams: () => searchParams,
}))

vi.mock('@/app/lib/android-bundle', async importOriginal => ({
  ...await importOriginal<typeof import('@/app/lib/android-bundle')>(),
  get isAndroidBundle() { return build.android },
  androidBoundAccount: () => build.android ? 'user@example.com' : null,
}))

vi.mock('@/app/stores/use-auth-store', () => ({
  AUTH_REFRESH_RETRY_MESSAGE: 'restore-retry',
  useAuthStore: Object.assign((selector?: (s: typeof authState) => unknown) =>
    selector ? selector(authState) : authState, { getState: () => authState }),
}))

// Avoid pulling the full etebase store (WASM / IndexedDB) into the test.
vi.mock('@/app/stores/use-etebase-store', () => ({
  normalizeServerUrl: (url: string) => url,
}))

beforeEach(() => {
  build.android = false
  replace.mockClear()
  authState.login.mockClear().mockResolvedValue(undefined)
  authState.unlockEtebaseSession.mockClear().mockResolvedValue(undefined)
  authState.clearError.mockClear()
  authState.isAuthenticated = false
  authState.error = null
  searchParams = new URLSearchParams()
  localStorage.clear()
})

describe('remembered sign-in', () => {
  it('defaults off in the browser', () => {
    render(<LoginPage />)
    expect(screen.getByLabelText(/keep me signed in/i)).not.toBeChecked()
  })

  it('defaults on in the account-bound Android view and can be turned off', async () => {
    build.android = true
    render(<LoginPage />)
    const remember = screen.getByLabelText(/keep me signed in/i)
    expect(remember).toBeChecked()
    fireEvent.click(remember)
    fireEvent.change(screen.getByLabelText(/^Password$/i), { target: { value: 'test-password' } })
    fireEvent.submit(screen.getByRole('button', { name: /log in/i }))
    await waitFor(() => expect(authState.login).toHaveBeenCalledWith(
      'user@example.com', 'test-password', undefined, false,
    ))
  })
})

describe('LoginPage unlock route', () => {
  it('does NOT bounce an already-authenticated user on the unlock route, and shows unlock copy', () => {
    authState.isAuthenticated = true
    searchParams = new URLSearchParams('reason=unlock&returnTo=/calendar')

    render(<LoginPage />)

    expect(replace).not.toHaveBeenCalled()
    expect(screen.getByText(/Sign in again to unlock it on this browser/i)).toBeInTheDocument()
  })

  it('redirects to returnTo after a fresh successful unlock submit', async () => {
    authState.isAuthenticated = true
    searchParams = new URLSearchParams('reason=unlock&returnTo=/calendar')

    render(<LoginPage />)

    fireEvent.change(screen.getByLabelText(/Email address/i), {
      target: { value: 'user@example.com' },
    })
    fireEvent.change(screen.getByLabelText(/^Password$/i), {
      target: { value: 'correct-horse' },
    })
    fireEvent.submit(screen.getByRole('button', { name: /log in/i }))

    await waitFor(() => expect(authState.unlockEtebaseSession).toHaveBeenCalledTimes(1))
    expect(authState.login).not.toHaveBeenCalled()
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/calendar'))
    expect(replace).toHaveBeenCalledTimes(1)
  })

  it('does not redirect after a failed unlock submit', async () => {
    authState.isAuthenticated = true
    authState.unlockEtebaseSession.mockImplementationOnce(async () => {
      authState.error = 'Invalid email or password. Please try again.'
    })
    searchParams = new URLSearchParams('reason=unlock&returnTo=/calendar')

    render(<LoginPage />)

    fireEvent.change(screen.getByLabelText(/Email address/i), {
      target: { value: 'user@example.com' },
    })
    fireEvent.change(screen.getByLabelText(/^Password$/i), {
      target: { value: 'wrong-password' },
    })
    fireEvent.submit(screen.getByRole('button', { name: /log in/i }))

    await waitFor(() => expect(authState.unlockEtebaseSession).toHaveBeenCalledTimes(1))
    expect(replace).not.toHaveBeenCalled()
  })

  it('falls back to calendar for malicious or self-looping returnTo values', async () => {
    authState.isAuthenticated = true

    for (const rawReturnTo of ['//evil.example', 'https://evil.example', '/login?reason=unlock&returnTo=/calendar']) {
      replace.mockClear()
      searchParams = new URLSearchParams()
      searchParams.set('reason', 'unlock')
      searchParams.set('returnTo', rawReturnTo)

      const { unmount } = render(<LoginPage />)
      fireEvent.change(screen.getByLabelText(/Email address/i), {
        target: { value: 'user@example.com' },
      })
      fireEvent.change(screen.getByLabelText(/^Password$/i), {
        target: { value: 'correct-horse' },
      })
      fireEvent.submit(screen.getByRole('button', { name: /log in/i }))

      await waitFor(() => expect(replace).toHaveBeenCalledWith('/calendar'))
      unmount()
    }
  })

  it('uses full login when unlock route is visited without an authenticated hosted session', async () => {
    authState.isAuthenticated = false
    searchParams = new URLSearchParams('reason=unlock&returnTo=/calendar')

    render(<LoginPage />)

    fireEvent.change(screen.getByLabelText(/Email address/i), {
      target: { value: 'user@example.com' },
    })
    fireEvent.change(screen.getByLabelText(/^Password$/i), {
      target: { value: 'correct-horse' },
    })
    fireEvent.submit(screen.getByRole('button', { name: /log in/i }))

    await waitFor(() => expect(authState.login).toHaveBeenCalledTimes(1))
    expect(authState.unlockEtebaseSession).not.toHaveBeenCalled()
  })

  it('preserves the normal authenticated bounce when reason is absent', () => {
    authState.isAuthenticated = true
    searchParams = new URLSearchParams('returnTo=/tasks')

    render(<LoginPage />)

    expect(replace).toHaveBeenCalledWith('/tasks')
  })

  it.each([
    '%2F%5Cattacker.invalid',
    '%2F%09%2Fattacker.invalid',
  ])('keeps an authenticated returnTo=%s inside the app', (encodedReturnTo) => {
    authState.isAuthenticated = true
    searchParams = new URLSearchParams(`returnTo=${encodedReturnTo}`)

    render(<LoginPage />)

    expect(replace).toHaveBeenCalledWith('/calendar')
    expect(replace.mock.calls.every(([destination]) => destination === '/calendar')).toBe(true)
  })
})

describe('LoginPage server selection', () => {
  async function submit(serverUrl: string) {
    render(<LoginPage />)
    fireEvent.change(screen.getByLabelText(/Email address/i), { target: { value: 'user@example.com' } })
    fireEvent.change(screen.getByLabelText(/^Password$/i), { target: { value: 'wrong-password' } })
    if (serverUrl) {
      const field = screen.getByPlaceholderText(/https:\/\//i)
      fireEvent.change(field, { target: { value: serverUrl } })
    }
    fireEvent.submit(screen.getByRole('button', { name: /log in/i }))
    await waitFor(() => expect(authState.login).toHaveBeenCalledTimes(1))
  }

  it('keeps the saved custom server when a login with a blank server field fails', async () => {
    localStorage.setItem('silentsuite-server-url', 'https://dav.example.test')
    authState.login.mockImplementationOnce(async () => { authState.error = 'Invalid email or password. Please try again.' })

    await submit('')

    expect(authState.login).toHaveBeenCalledWith('user@example.com', 'wrong-password', undefined, false)
    expect(localStorage.getItem('silentsuite-server-url')).toBe('https://dav.example.test')
  })

  it('does not save a newly typed server before the login is verified', async () => {
    authState.login.mockImplementationOnce(async () => { authState.error = 'Invalid email or password. Please try again.' })

    await submit('https://other.example.test')

    expect(authState.login).toHaveBeenCalledWith('user@example.com', 'wrong-password', 'https://other.example.test', false)
    expect(localStorage.getItem('silentsuite-server-url')).toBeNull()
  })
})

describe('LoginPage server error', () => {
  it('announces the server error to screen readers', () => {
    authState.error = 'Invalid email or password. Please try again.'

    render(<LoginPage />)

    expect(screen.getByRole('alert')).toHaveTextContent('Invalid email or password. Please try again.')
  })
})
