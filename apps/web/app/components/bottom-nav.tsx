'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useNotesEnabled } from '@/app/hooks/use-notes-enabled'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { androidPageDomain, useAndroidPresentation } from '@/app/lib/android-presentation'
import { androidNavItems, browserDataNavItems, isAndroidNavItemActive, settingsNavItem } from './navigation-items'

const browserItems = [...browserDataNavItems, settingsNavItem]

export function BottomNav() {
  const notesEnabled = useNotesEnabled()
  const t = useTranslations('Navigation')
  const pathname = usePathname()
  const presentation = useAndroidPresentation()

  const visibleItems = isAndroidBundle ? androidNavItems(notesEnabled).filter(({ href }) => {
    const domain = androidPageDomain(href)
    return !domain || presentation[domain]
  }) : browserItems.filter(({ href }) => href !== '/notes' || notesEnabled)

  return (
    <nav
      aria-label={t('mobileNavigation')}
      className="fixed inset-x-0 bottom-0 z-50 flex border-t border-[rgb(var(--border))] bg-[rgb(var(--background))]/95 backdrop-blur-sm bottom-nav-safe md:hidden"
    >
      {visibleItems.map(({ href, labelKey, icon: Icon }) => {
        const isActive = isAndroidBundle ? isAndroidNavItemActive(pathname, href) : pathname.startsWith(href)
        const label = t(labelKey)
        return (
          <Link
            key={href}
            href={href}
            className={`flex flex-1 flex-col items-center gap-0.5 py-2 text-[10px] font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-emerald-500 ${
              isActive
                ? 'text-[rgb(var(--primary-text))]'
                : 'text-[rgb(var(--muted))] active:text-[rgb(var(--foreground))]'
            }`}
            aria-current={isActive ? 'page' : undefined}
          >
            <div
              className={`flex h-7 w-7 items-center justify-center rounded-lg transition-colors ${
                isActive ? 'bg-[rgb(var(--primary))]/10' : ''
              }`}
            >
              <Icon className="h-5 w-5" strokeWidth={isActive ? 2.5 : 2} />
            </div>
            <span>{label}</span>
          </Link>
        )
      })}
    </nav>
  )
}
