import type { Metadata, Viewport } from 'next'
import { interVariables } from '@/app/fonts/inter-font'
import { ThemeProvider } from 'next-themes'
import { NextIntlClientProvider } from 'next-intl'
import { getLocale, getMessages } from 'next-intl/server'
import { AuthProvider } from '@/app/providers/auth-provider'
import { DesktopLocaleProvider } from '@/app/providers/desktop-locale-provider'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import './globals.css'

export const metadata: Metadata = {
  title: 'SilentSuite',
  description: 'End-to-end encrypted productivity suite',
  manifest: '/manifest.json',
  icons: {
    icon: [
      { url: '/favicon.ico' },
      { url: '/favicon-16.png', sizes: '16x16', type: 'image/png' },
      { url: '/favicon-32.png', sizes: '32x32', type: 'image/png' },
      { url: '/favicon-48.png', sizes: '48x48', type: 'image/png' },
    ],
    apple: [
      { url: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' },
    ],
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: 'black-translucent',
    title: 'SilentSuite',
  },
}

export const viewport: Viewport = {
  themeColor: '#0f172a',
  width: 'device-width',
  initialScale: 1,
}

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  const [locale, messages] = await Promise.all([getLocale(), isDesktopBundle ? undefined : getMessages()])
  const content = (
    <ThemeProvider attribute="class" defaultTheme="system" enableSystem>
      <AuthProvider>{children}</AuthProvider>
    </ThemeProvider>
  )

  return (
    <html lang={locale} className={interVariables} suppressHydrationWarning>
      <body className="font-sans">
        {isDesktopBundle ? (
          <DesktopLocaleProvider>{content}</DesktopLocaleProvider>
        ) : (
          <NextIntlClientProvider messages={messages}>{content}</NextIntlClientProvider>
        )}
      </body>
    </html>
  )
}
