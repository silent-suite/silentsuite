'use client'

import { useEffect } from 'react'
import Link from 'next/link'
import { DesktopBrowserLink } from '@/app/components/desktop-browser-link'
import { usePathname } from 'next/navigation'
import { useTranslations } from 'next-intl'
import {
  Settings,
  Shield,
  ChevronLeft,
  ChevronRight,
} from 'lucide-react'
import { useSidebarStore, initializeSidebar } from '@/app/stores/use-sidebar-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { isSelfHosted } from '@/app/lib/self-hosted'
import { MiniCalendar } from '@/app/(app)/calendar/components/MiniCalendar'
import { CalendarListPanel } from '@/app/components/CalendarListPanel'
import { TaskListPanel } from '@/app/components/TaskListPanel'
import { ContactListPanel } from '@/app/components/ContactListPanel'
import { NotebookListPanel } from '@/app/components/NotebookListPanel'
import { OnboardingChecklistAt } from '@/app/components/OnboardingChecklist'
import { TrialStatusLink } from '@/app/components/trial-status-link'
import { usePreferencesSyncStore } from '@/app/stores/use-preferences-sync-store'
import { useNotesEnabled } from '@/app/hooks/use-notes-enabled'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { androidPageDomain, useAndroidPresentation } from '@/app/lib/android-presentation'
import { androidNavItems, browserDataNavItems, isAndroidNavItemActive } from './navigation-items'

export function Sidebar() {
  const notesEnabled = useNotesEnabled()
  const t = useTranslations('Navigation')
  const { isExpanded, toggle } = useSidebarStore()
  const pathname = usePathname()
  const isAdmin = useAuthStore((s) => s.user?.isAdmin) || isSelfHosted
  const preferenceStatus = usePreferencesSyncStore((state) => state.status)
  const preferencesTerminal = preferenceStatus === 'ready' || preferenceStatus === 'unavailable' || preferenceStatus === 'failed'
  const presentation = useAndroidPresentation()
  const navItems = isAndroidBundle ? androidNavItems(notesEnabled).filter(({ href }) => {
    const domain = androidPageDomain(href)
    return !domain || presentation[domain]
  }) : browserDataNavItems.filter(({ href }) => href !== '/notes' || notesEnabled)

  useEffect(() => {
    initializeSidebar()
  }, [])

  return (
    <nav
      aria-label={t('mainNavigation')}
      className="hidden md:flex flex-col border-r border-[rgb(var(--border))] bg-[rgb(var(--surface))] transition-[width] duration-200 ease-in-out z-40 overflow-visible"
      style={{ width: isExpanded ? 240 : 56 }}
    >
      {/* Logo */}
      <div className="flex h-12 items-center gap-2 overflow-hidden px-3">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg">
          <span className="h-8 w-8 bg-contain bg-center bg-no-repeat" style={{ backgroundImage: "url('/logo-shield.svg')" }} aria-hidden="true" />
        </div>
        {isExpanded && (
          <span className="truncate text-sm font-semibold tracking-[-0.04em]">
            <span className="text-[rgb(var(--primary-text))]">app.</span><span className="text-[rgb(var(--foreground))]">silentsuite</span><span className="text-[rgb(var(--primary-text))]">.io</span>
          </span>
        )}
      </div>

      {/* Mini calendar (always visible) + context-aware list panel */}
      {isExpanded && (
        <div className="border-t border-b border-[rgb(var(--border))]">
          {preferencesTerminal && presentation.calendar && <MiniCalendar />}
          {presentation.calendar && pathname.startsWith('/calendar') && <CalendarListPanel />}
          {presentation.tasks && pathname.startsWith('/tasks') && <TaskListPanel />}
          {notesEnabled && pathname.startsWith('/notes') && <NotebookListPanel />}
          {presentation.contacts && pathname.startsWith('/contacts') && <ContactListPanel />}
        </div>
      )}

      {/* Nav items */}
      <div className="mt-2 flex flex-1 flex-col gap-1 px-2">
        {navItems.map(({ href, labelKey, icon: Icon }) => {
          const isActive = isAndroidBundle ? isAndroidNavItemActive(pathname, href) : pathname.startsWith(href)
          const label = t(labelKey)
          return (
            <Link
              key={href}
              href={href}
              className={`group relative flex items-center gap-3 rounded-md px-2 py-2 text-sm transition-colors focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:ring-offset-2 ${
                isActive
                  ? 'bg-[rgb(var(--primary))]/10 text-[rgb(var(--primary-text))] font-medium'
                  : 'text-[rgb(var(--muted))] hover:bg-[rgb(var(--background))] hover:text-[rgb(var(--foreground))]'
              }`}
              aria-current={isActive ? 'page' : undefined}
              aria-label={!isExpanded ? label : undefined}
            >
              <Icon className="h-5 w-5 shrink-0" />
              {isExpanded ? (
                <span className="truncate">{label}</span>
              ) : (
                <span className="pointer-events-none absolute left-full ml-2 z-[100] hidden whitespace-nowrap rounded-md bg-[rgb(var(--foreground))] px-2 py-1 text-xs text-[rgb(var(--background))] shadow-lg group-hover:block group-focus-within:block">
                  {label}
                </span>
              )}
            </Link>
          )
        })}
      </div>

      {/* Onboarding checklist */}
      {isExpanded && !isAndroidBundle && <OnboardingChecklistAt width="md-up" />}

      {/* Bottom section */}
      <div className="flex flex-col gap-1 border-t border-[rgb(var(--border))] px-2 py-2">
        {isAdmin && !isAndroidBundle && (
          <DesktopBrowserLink
            href="/admin"
            className={`group relative flex items-center gap-3 rounded-md px-2 py-2 text-sm transition-colors focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:ring-offset-2 ${
              pathname.startsWith('/admin')
                ? 'bg-[rgb(var(--primary))]/10 text-[rgb(var(--primary-text))] font-medium'
                : 'text-[rgb(var(--muted))] hover:bg-[rgb(var(--background))] hover:text-[rgb(var(--foreground))]'
            }`}
            aria-current={pathname.startsWith('/admin') ? 'page' : undefined}
            aria-label={!isExpanded ? t('admin') : undefined}
          >
            <Shield className="h-5 w-5 shrink-0" />
            {isExpanded ? (
              <span className="truncate">{t('admin')}</span>
            ) : (
              <span className="pointer-events-none absolute left-full ml-2 z-[100] hidden whitespace-nowrap rounded-md bg-[rgb(var(--foreground))] px-2 py-1 text-xs text-[rgb(var(--background))] shadow-lg group-hover:block group-focus-within:block">
                {t('admin')}
              </span>
            )}
          </DesktopBrowserLink>
        )}
        {!isAndroidBundle && <TrialStatusLink expanded={isExpanded} />}
        {!isAndroidBundle && <Link
          href="/settings"
          className={`group relative flex items-center gap-3 rounded-md px-2 py-2 text-sm transition-colors focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:ring-offset-2 ${
            pathname.startsWith('/settings')
              ? 'bg-[rgb(var(--primary))]/10 text-[rgb(var(--primary-text))] font-medium'
              : 'text-[rgb(var(--muted))] hover:bg-[rgb(var(--background))] hover:text-[rgb(var(--foreground))]'
          }`}
          aria-current={pathname.startsWith('/settings') ? 'page' : undefined}
          aria-label={!isExpanded ? t('settings') : undefined}
        >
          <Settings className="h-5 w-5 shrink-0" />
          {isExpanded ? (
            <span className="truncate">{t('settings')}</span>
          ) : (
            <span className="pointer-events-none absolute left-full ml-2 z-[100] hidden whitespace-nowrap rounded-md bg-[rgb(var(--foreground))] px-2 py-1 text-xs text-[rgb(var(--background))] shadow-lg group-hover:block group-focus-within:block">
              {t('settings')}
            </span>
          )}
        </Link>}

        <button
          onClick={toggle}
          className="flex items-center gap-3 rounded-md px-2 py-2 text-sm text-[rgb(var(--muted))] hover:bg-[rgb(var(--background))] hover:text-[rgb(var(--foreground))] transition-colors focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:ring-offset-2"
          aria-label={isExpanded ? t('collapseSidebar') : t('expandSidebar')}
        >
          {isExpanded ? (
            <>
              <ChevronLeft className="h-5 w-5 shrink-0" />
              <span className="truncate">{t('collapse')}</span>
            </>
          ) : (
            <ChevronRight className="h-5 w-5 shrink-0" />
          )}
        </button>
      </div>
    </nav>
  )
}
