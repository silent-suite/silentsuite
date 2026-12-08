'use client'

import { useTranslations } from 'next-intl'
import { DesktopBrowserLink } from '@/app/components/desktop-browser-link'
import { ChevronRight } from 'lucide-react'
import { isSelfHosted } from '@/app/lib/self-hosted'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { formatDaysLeft, useAccountTrialCountdown } from '@/app/hooks/use-trial-countdown'
import { appPageHref, isAndroidAppPage, isAndroidBundle } from '@/app/lib/android-bundle'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'

type SettingsLink = { label: string; href: string; hint: string; hostedOnly?: boolean; desktopOnly?: boolean }
type SettingsGroup = { id: string; label: string; links: SettingsLink[] }

// The desktop sidebar links Admin; the sidebar is hidden on phones, so the overview
// (shown only below lg) lists it too. The rail sits beside the sidebar and leaves it out.
const adminGroup: SettingsGroup = {
  id: 'admin',
  label: 'Administration',
  links: [{ label: 'Admin', href: '/admin', hint: 'Server administration' }],
}

function useVisibleGroups(withAdmin: boolean): SettingsGroup[] {
  const t = useTranslations('SettingsNavigation')
  const language = useTranslations('SettingsAccount.Preferences.Language')
  const android = useTranslations('AndroidSettings')
  const settingsGroups: SettingsGroup[] = [
    {
      id: 'account',
      label: android('account'),
      links: [
        { label: android('account'), href: '/settings/account', hint: isAndroidBundle || isDesktopBundle ? t('accountHint') : t('accountHintWithLanguage') },
        { label: language('title'), href: '/settings/language', hint: t('languageHint'), desktopOnly: true },
        { label: t('security'), href: '/settings/security', hint: t('securityHint') },
        { label: 'Subscription', href: '/settings/subscription', hint: 'Plan & billing', hostedOnly: true },
      ],
    },
    {
      id: 'data',
      label: t('data'),
      links: [
        { label: t('sharing'), href: '/settings/sharing', hint: t('sharingHint') },
        { label: 'Import', href: '/settings/import', hint: 'Calendars, tasks & contacts' },
        { label: 'Export', href: '/settings/export', hint: 'Download your data' },
      ],
    },
    {
      id: 'apps',
      label: 'Get the apps',
      links: [
        { label: 'Mobile app', href: '/settings/mobile', hint: 'Android install options' },
        { label: 'Desktop bridge', href: '/settings/desktop', hint: 'Use desktop calendar clients' },
      ],
    },
    {
      id: 'advanced',
      label: t('advanced'),
      links: [
        { label: t('experimental'), href: '/settings/experimental', hint: t('experimentalHint') },
      ],
    },
    {
      id: 'help',
      label: 'Help',
      links: [
        { label: 'Report a problem', href: '/settings/report', hint: 'Problems & feature requests' },
      ],
    },
  ]


  if (isAndroidBundle) {
    return [...settingsGroups, { id: 'android', label: android('thisDevice'), links: [
      { label: android('title'), href: '/settings/android', hint: android('description') },
    ] }].map(group => ({
      ...group,
      links: group.links.filter(link => isAndroidAppPage(link.href)),
    })).filter(group => group.links.length > 0)
  }
  const groups = withAdmin ? [...settingsGroups, adminGroup] : settingsGroups
  return groups.map((group) => ({
    ...group,
    links: group.links.filter((link) => (!link.hostedOnly || !isSelfHosted) && (!link.desktopOnly || isDesktopBundle)),
  }))
}

export function isSettingsLinkActive(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`)
}

const focusRing =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700 dark:focus-visible:ring-emerald-300'

export function SettingsNav({ variant, pathname }: { variant: 'overview' | 'rail'; pathname: string }) {
  const isOverview = variant === 'overview'
  const countdown = useAccountTrialCountdown()
  const trialDays = countdown ? formatDaysLeft(countdown.daysLeft) : null
  // Same rule as the sidebar: every self-hosted user administers their own server.
  const isAdmin = useAuthStore((s) => s.user?.isAdmin) || isSelfHosted

  const t = useTranslations('Navigation')
  const groups = useVisibleGroups(isOverview && isAdmin)

  return (
    <nav aria-label={t('settings')} className={isOverview ? 'space-y-6' : 'space-y-4'}>
      {groups.map((group) => {
        const headingId = `settings-${variant}-${group.id}`
        return (
          <section key={group.id} aria-labelledby={headingId} className="space-y-2">
            <h2
              id={headingId}
              className="px-3 text-xs font-semibold uppercase tracking-wide text-[rgb(var(--muted))]"
            >
              {group.label}
            </h2>
            <ul
              className={
                isOverview
                  ? 'divide-y divide-[rgb(var(--border))] overflow-hidden rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))]'
                  : 'space-y-1'
              }
            >
              {group.links.map((link) => {
                const isActive = !isOverview && isSettingsLinkActive(pathname, link.href)
                const linkTrialDays = link.href === '/settings/subscription' ? trialDays : null
                return (
                  <li key={link.href}>
                    {isOverview ? (
                      <DesktopBrowserLink
                        href={appPageHref(link.href)}
                        className={`flex min-h-11 items-center gap-3 px-4 py-3 transition-colors hover:bg-[rgb(var(--primary))]/5 ${focusRing} focus-visible:ring-inset`}
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block text-sm font-medium text-[rgb(var(--foreground))]">{link.label}</span>
                          <span className={`mt-0.5 block text-xs ${linkTrialDays ? 'text-amber-700 dark:text-amber-400' : 'text-[rgb(var(--muted))]'}`}>
                            {linkTrialDays ? `Free trial · ${linkTrialDays}` : link.hint}
                          </span>
                        </span>
                        <ChevronRight className="h-4 w-4 shrink-0 text-[rgb(var(--muted))]" aria-hidden="true" />
                      </DesktopBrowserLink>
                    ) : (
                      <DesktopBrowserLink
                        href={appPageHref(link.href)}
                        aria-current={isActive ? 'page' : undefined}
                        className={`flex min-h-11 items-center rounded-md border-l-2 px-3 text-sm transition-colors ${focusRing} ${
                          isActive
                            ? 'border-[rgb(var(--primary))] bg-[rgb(var(--primary))]/10 font-medium text-[rgb(var(--foreground))]'
                            : 'border-transparent text-[rgb(var(--muted))] hover:bg-[rgb(var(--surface))] hover:text-[rgb(var(--foreground))]'
                        }`}
                      >
                        {link.label}
                        {linkTrialDays && <>{' '}<span className="ml-1 text-xs text-amber-700 dark:text-amber-400">· {linkTrialDays}</span></>}
                      </DesktopBrowserLink>
                    )}
                  </li>
                )
              })}
            </ul>
          </section>
        )
      })}
    </nav>
  )
}
