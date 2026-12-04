'use client'

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { NextIntlClientProvider } from 'next-intl'
import { DesktopLocaleContext } from '@/i18n/desktop-locale-context'
import { DEFAULT_LOCALE, resolveLocale, type AppLocale } from '@/i18n/locale'
import { getMessagesForLocale } from '@/i18n/messages'

const storageKey = 'silentsuite-desktop-locale'

export function DesktopLocaleProvider({ children }: { children: ReactNode }) {
  const [locale, setLocale] = useState(DEFAULT_LOCALE)
  const messages = useMemo(() => getMessagesForLocale(locale), [locale])

  useEffect(() => {
    try { setLocale(resolveLocale(localStorage.getItem(storageKey))) }
    catch { /* The English default is already rendered. */ }
  }, [])

  useEffect(() => { document.documentElement.lang = locale }, [locale])

  function chooseLocale(next: AppLocale) {
    setLocale(next)
    try { localStorage.setItem(storageKey, next) }
    catch { /* Keep the choice for this window if storage is unavailable. */ }
  }

  return (
    <DesktopLocaleContext.Provider value={chooseLocale}>
      <NextIntlClientProvider locale={locale} messages={messages}>
        {children}
      </NextIntlClientProvider>
    </DesktopLocaleContext.Provider>
  )
}
