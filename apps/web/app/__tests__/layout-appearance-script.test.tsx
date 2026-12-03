import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { APPEARANCE_INIT_SCRIPT } from '@/app/lib/appearance'

vi.mock('@/app/fonts/inter-font', () => ({ interVariables: 'fonts' }))
vi.mock('next-intl/server', () => ({ getLocale: async () => 'en', getMessages: async () => ({}) }))
vi.mock('next-intl', () => ({ NextIntlClientProvider: ({ children }: { children: React.ReactNode }) => <div data-provider="intl">{children}</div> }))
vi.mock('next-themes', () => ({ ThemeProvider: ({ children }: { children: React.ReactNode }) => <div data-provider="theme">{children}</div> }))
vi.mock('@/app/providers/auth-provider', () => ({ AuthProvider: ({ children }: { children: React.ReactNode }) => <div data-provider="auth">{children}</div> }))

describe('root layout', () => {
  it('runs the stored appearance script inline, first in <body>, before any provider renders', async () => {
    const { default: RootLayout } = await import('../layout')
    const html = renderToStaticMarkup(await RootLayout({ children: <main>page</main> }))
    const body = html.slice(html.indexOf('<body'))
    const script = `<script>${APPEARANCE_INIT_SCRIPT}</script>`
    expect(body).toContain(script)
    expect(body.indexOf(script)).toBeLessThan(body.indexOf('data-provider'))
    expect(body.slice(body.indexOf('>') + 1).startsWith(script)).toBe(true)
  })
})
