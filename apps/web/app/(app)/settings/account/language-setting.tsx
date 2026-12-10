'use client'

import { useContext, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { buildLocaleCookie, resolveLocale, type AppLocale } from '@/i18n/locale'
import { DesktopLocaleContext } from '@/i18n/desktop-locale-context'

const flagProps = {
  'aria-hidden': true,
  focusable: false,
  width: 20,
  height: 14,
  preserveAspectRatio: 'xMidYMid slice',
  className: 'shrink-0 rounded-[2px] outline outline-1 -outline-offset-1 outline-[rgb(var(--border))]',
} as const

const languages = [
  {
    value: 'en', label: 'English',
    flag: (
      <svg {...flagProps} viewBox="0 0 60 30">
        <path fill="#012169" d="M0 0h60v30H0z" />
        <path stroke="white" strokeWidth="6" d="m0 0 60 30m0-30L0 30" />
        <path fill="#C8102E" d="M0 0 30 15h-4.47L0 2.24zM60 0 30 15v-2.24L55.53 0zM60 30 30 15h4.47L60 27.76zM0 30l30-15v2.24L4.47 30z" />
        <path stroke="white" strokeWidth="10" d="M30 0v30M0 15h60" />
        <path stroke="#C8102E" strokeWidth="6" d="M30 0v30M0 15h60" />
      </svg>
    ),
  },
  {
    value: 'de', label: 'Deutsch',
    flag: (
      <svg {...flagProps} viewBox="0 0 5 3">
        <path d="M0 0h5v1H0z" />
        <path fill="#D00" d="M0 1h5v1H0z" />
        <path fill="#FFCE00" d="M0 2h5v1H0z" />
      </svg>
    ),
  },
  {
    value: 'it', label: 'Italiano',
    flag: (
      <svg {...flagProps} viewBox="0 0 3 2">
        <path fill="#009246" d="M0 0h1v2H0z" />
        <path fill="white" d="M1 0h1v2H1z" />
        <path fill="#CE2B37" d="M2 0h1v2H2z" />
      </svg>
    ),
  },
] as const

export function LanguageSetting({ pageHeading = false }: { pageHeading?: boolean } = {}) {
  const t = useTranslations('SettingsAccount.Preferences.Language')
  const Title = pageHeading ? 'h2' : 'p'
  const current = resolveLocale(useLocale())
  const router = useRouter()
  const chooseDesktopLocale = useContext(DesktopLocaleContext)
  const [pending, startTransition] = useTransition()

  const choose = (next: AppLocale) => {
    if (next === current) return
    if (chooseDesktopLocale) {
      chooseDesktopLocale(next)
      return
    }
    document.cookie = buildLocaleCookie(next, window.location.protocol === 'https:')
    // The pages the service worker keeps for offline use are in the earlier language;
    // public/sw-cache-cleanup.js fetches them again.
    navigator.serviceWorker?.controller?.postMessage({ type: 'REFRESH_APP_SHELL' })
    // Re-render server components with the new messages; client stores, auth,
    // sync and drafts stay mounted.
    startTransition(() => router.refresh())
  }

  return (
    <div className="space-y-2">
      <Title id="web-language-title" className={pageHeading ? 'text-base font-semibold text-[rgb(var(--foreground))]' : 'text-xs text-[rgb(var(--muted))]'}>
        {t('title')}
      </Title>
      <div
        role="group"
        aria-labelledby="web-language-title"
        aria-describedby="web-language-description"
        aria-busy={pending || undefined}
        className="flex flex-wrap gap-2"
      >
        {languages.map(({ value, label, flag }) => (
          <button
            key={value}
            type="button"
            lang={value}
            aria-pressed={current === value}
            disabled={pending}
            onClick={() => choose(value)}
            className={`inline-flex min-h-11 flex-auto items-center justify-center gap-2 rounded-md border px-3 py-2 text-sm font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-500 disabled:opacity-60 ${
              current === value
                ? 'border-emerald-700 bg-emerald-700 text-white'
                : 'border-[rgb(var(--border))] bg-[rgb(var(--surface))] text-[rgb(var(--foreground))] hover:border-[rgb(var(--muted))]'
            }`}
          >
            {flag}{label}
          </button>
        ))}
      </div>
      <p id="web-language-description" className="text-xs text-[rgb(var(--muted))]">{chooseDesktopLocale ? t('desktopDescription') : t('description')}</p>
    </div>
  )
}
