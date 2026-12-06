'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { NextIntlClientProvider } from 'next-intl'
import { DEFAULT_LOCALE, resolveLocale } from '@/i18n/locale'
import { getMessagesForLocale } from '@/i18n/messages'

const languageMarker = 'android-web-language:'

export function AndroidLocaleProvider({ children }: { children: ReactNode }) {
  const [locale, setLocale] = useState(DEFAULT_LOCALE)

  useEffect(() => {
    // WebAppActivity prepends this comment to local HTML, including restored pages.
    const marker = Array.from(document.childNodes).find(
      node => node.nodeType === Node.COMMENT_NODE && node.nodeValue?.startsWith(languageMarker),
    )
    const next = resolveLocale(marker?.nodeValue?.slice(languageMarker.length))
    document.documentElement.lang = next
    setLocale(next)
  }, [])

  return (
    <NextIntlClientProvider locale={locale} messages={getMessagesForLocale(locale)}>
      {children}
    </NextIntlClientProvider>
  )
}
