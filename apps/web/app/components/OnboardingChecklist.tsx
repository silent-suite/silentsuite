'use client'

import { useState, useEffect } from 'react'
import { DesktopBrowserLink } from '@/app/components/desktop-browser-link'
import {
  Calendar,
  Users,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  Check,
  X,
} from 'lucide-react'
import { useCalendarStore } from '@/app/stores/use-calendar-store'
import { useContactStore } from '@/app/stores/use-contact-store'
import { useTaskStore } from '@/app/stores/use-task-store'
import { useAuthStore } from '@/app/stores/use-auth-store'

interface ChecklistItem {
  id: string
  label: string
  description: string
  icon: React.ElementType
  href?: string
  completed: boolean
}

// Tailwind's `md`, where the desktop sidebar (and its checklist) appears.
const SIDEBAR_QUERY = '(min-width: 768px)'

/**
 * Mounts the checklist only at one side of `md`. The sidebar copy (md-up) and the phone
 * settings copy (below-md) share one saved state, so they must never be mounted together:
 * a copy that still thinks the list is open would write that back over a dismissal.
 */
export function OnboardingChecklistAt({ width }: { width: 'md-up' | 'below-md' }) {
  const [wide, setWide] = useState<boolean | null>(null)

  useEffect(() => {
    const mq = window.matchMedia(SIDEBAR_QUERY)
    const update = () => setWide(mq.matches)
    update()
    mq.addEventListener('change', update)
    return () => mq.removeEventListener('change', update)
  }, [])

  if (wide === null || wide !== (width === 'md-up')) return null
  return <OnboardingChecklist />
}

export function OnboardingChecklist() {
  const [isOpen, setIsOpen] = useState(true)
  const [dismissed, setDismissed] = useState(false)
  const [completedItems, setCompletedItems] = useState<Set<string>>(new Set())

  const hasEvents = useCalendarStore((s) => s.events.length > 0)
  const hasContacts = useContactStore((s) => s.contacts.length > 0)
  const hasTasks = useTaskStore((s) => s.tasks.length > 0)
  // Imports can't run while the account is read-only, so don't suggest them.
  // Hidden, not dismissed: the checklist comes back once writes work again.
  const readOnly = useAuthStore((s) => s.isReadOnly())

  // Auto-complete import steps once the corresponding store has data, so the
  // checklist doesn't linger after a user imports via the normal flow.
  useEffect(() => {
    const toAdd: string[] = []
    if (hasEvents) toAdd.push('import-calendar')
    if (hasContacts) toAdd.push('import-contacts')
    if (hasTasks) toAdd.push('import-tasks')
    if (toAdd.length === 0) return
    setCompletedItems((prev) => {
      let changed = false
      const next = new Set(prev)
      for (const id of toAdd) {
        if (!next.has(id)) {
          next.add(id)
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [hasEvents, hasContacts, hasTasks])

  // Load completed items from localStorage
  useEffect(() => {
    try {
      const stored = localStorage.getItem('silentsuite-onboarding-checklist')
      if (stored) {
        const parsed = JSON.parse(stored)
        if (parsed.dismissed) {
          setDismissed(true)
          return
        }
        if (Array.isArray(parsed.completed)) {
          setCompletedItems((prev) => new Set([...prev, ...parsed.completed]))
        }
      }
    } catch {}
  }, [])

  // Save to localStorage
  useEffect(() => {
    localStorage.setItem(
      'silentsuite-onboarding-checklist',
      JSON.stringify({
        dismissed,
        completed: Array.from(completedItems),
      }),
    )
  }, [completedItems, dismissed])

  if (dismissed || readOnly) return null

  const items: ChecklistItem[] = [
    {
      id: 'import-calendar',
      label: 'Import your calendar',
      description: 'Bring your events from Google, Apple, or Outlook',
      icon: Calendar,
      href: '/settings/import',
      completed: completedItems.has('import-calendar'),
    },
    {
      id: 'import-contacts',
      label: 'Import your contacts',
      description: 'Bring your contacts from other apps',
      icon: Users,
      href: '/settings/import',
      completed: completedItems.has('import-contacts'),
    },
    {
      id: 'import-tasks',
      label: 'Import your tasks',
      description: 'Bring your tasks from Todoist or other apps',
      icon: CheckSquare,
      href: '/settings/import',
      completed: completedItems.has('import-tasks'),
    },
  ]

  const completedCount = items.filter((i) => i.completed).length
  const allDone = completedCount === items.length

  if (allDone) return null

  return (
    <div className="mx-2 mb-2 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))]">
      {/* Header */}
      <div className="flex w-full items-center gap-1 px-3 py-2">
        <button
          type="button"
          onClick={() => setIsOpen(!isOpen)}
          className="flex min-w-0 flex-1 items-center justify-between text-left"
          aria-expanded={isOpen}
        >
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-[rgb(var(--foreground))]">
              Get started
            </span>
            <span className="flex h-5 min-w-[20px] items-center justify-center rounded-full bg-emerald-700 px-1.5 text-[10px] font-semibold text-white">
              {completedCount}/{items.length}
            </span>
          </div>
          {isOpen ? (
            <ChevronUp className="h-3.5 w-3.5 text-[rgb(var(--muted))]" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5 text-[rgb(var(--muted))]" />
          )}
        </button>
        <button
          type="button"
          onClick={() => setDismissed(true)}
          className="rounded p-0.5 text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] transition-colors"
          aria-label="Dismiss checklist"
        >
          <X className="h-3 w-3" />
        </button>
      </div>

      {/* Items */}
      {isOpen && (
        <div className="border-t border-[rgb(var(--border))] px-1 py-1">
          {items.map((item) => {
            const Icon = item.icon
            const content = (
              <div
                className={`flex items-center gap-2.5 rounded-md px-2 py-2 text-left transition-colors ${
                  item.completed
                    ? 'opacity-50'
                    : 'hover:bg-[rgb(var(--background))]'
                }`}
              >
                <div className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${
                  item.completed
                    ? 'bg-emerald-500/20'
                    : 'bg-[rgb(var(--background))]'
                }`}>
                  {item.completed ? (
                    <Check className="h-3 w-3 text-emerald-500" />
                  ) : (
                    <Icon className="h-3 w-3 text-[rgb(var(--muted))]" />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <p className={`text-xs font-medium truncate ${
                    item.completed
                      ? 'text-[rgb(var(--muted))] line-through'
                      : 'text-[rgb(var(--foreground))]'
                  }`}>
                    {item.label}
                  </p>
                </div>
              </div>
            )

            if (item.href && !item.completed) {
              return (
                <DesktopBrowserLink key={item.id} href={item.href} className="block">
                  {content}
                </DesktopBrowserLink>
              )
            }

            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  if (!item.completed) {
                    setCompletedItems((prev) => new Set([...prev, item.id]))
                  }
                }}
                className="w-full"
              >
                {content}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
