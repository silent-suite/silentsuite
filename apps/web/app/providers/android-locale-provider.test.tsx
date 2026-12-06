import { render, screen } from '@testing-library/react'
import { useLocale, useTranslations } from 'next-intl'
import { afterEach, describe, expect, it } from 'vitest'
import { AndroidLocaleProvider } from './android-locale-provider'

function SettingsTitle() {
  const locale = useLocale()
  const t = useTranslations('AndroidSettings')
  return <h1 lang={locale}>{t('title')}</h1>
}

describe('Android bundle language', () => {
  let marker: Comment | undefined
  const originalLang = document.documentElement.lang

  afterEach(() => {
    marker?.remove()
    marker = undefined
    document.documentElement.lang = originalLang
  })

  it.each([
    ['de', 'de', 'Android-Einstellungen'],
    ['it', 'it', 'Impostazioni Android'],
    ['en', 'en', 'Android settings'],
    ['fr', 'en', 'Android settings'],
    ['de-DE', 'en', 'Android settings'],
    [undefined, 'en', 'Android settings'],
  ])('uses the supported language from the local document (%s)', (language, locale, title) => {
    if (language !== undefined) {
      marker = document.createComment(`android-web-language:${language}`)
      document.prepend(marker)
    }

    render(<AndroidLocaleProvider><SettingsTitle /></AndroidLocaleProvider>)

    expect(screen.getByRole('heading', { name: title })).toHaveAttribute('lang', locale)
    expect(document.documentElement).toHaveAttribute('lang', locale)
  })
})
