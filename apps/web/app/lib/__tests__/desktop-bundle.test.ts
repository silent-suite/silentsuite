import { afterEach, describe, expect, it, vi } from 'vitest'

describe('desktop browser destinations', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('uses the shell handoff for canonical paths and drops query and fragment', async () => {
    vi.resetModules()
    vi.stubEnv('NEXT_PUBLIC_DESKTOP_BUNDLE', 'true')
    const { openDesktopBrowser } = await import('../desktop-bundle')
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    expect(openDesktopBrowser('/signup?email=private@example.com#secret')).toBe(true)
    expect(openDesktopBrowser('/settings/security')).toBe(true)
    expect(openDesktopBrowser('https://docs.silentsuite.io/self-hosting/?secret=1#secret')).toBe(true)
    expect(open.mock.calls).toEqual([
      ['https://app.silentsuite.io/signup/', '_blank', 'noopener'],
      ['https://app.silentsuite.io/settings/security/', '_blank', 'noopener'],
      ['https://docs.silentsuite.io/self-hosting/', '_blank', 'noopener'],
    ])
  })

  it.each([
    '/settings/export/', '/settings/account/extra/', '/signup-lookalike/',
    'https://app.silentsuite.io.example.com/signup/', 'http://app.silentsuite.io/signup/',
    'https://docs.silentsuite.io.example.com/', 'https://docs.silentsuite.io:8080/',
    'https://name:password@app.silentsuite.io/signup/',
    'file:///signup/', 'silentsuite-desktop://app/signup/', 'blob:https://docs.silentsuite.io/example',
  ])('refuses %s', async href => {
    const { desktopBrowserDestination } = await import('../desktop-bundle')
    expect(desktopBrowserDestination(href)).toBeNull()
  })
})
