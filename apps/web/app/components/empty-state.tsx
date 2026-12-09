'use client'

import { useTranslations } from 'next-intl'
import { CalendarDays, CheckSquare, StickyNote, Users, Search, type LucideIcon } from 'lucide-react'

interface EmptyStateProps {
  icon: LucideIcon
  title: string
  description: string
  /** Optional action button */
  action?: {
    label: string
    onClick: () => void
  }
}

export function EmptyState({ icon: Icon, title, description, action }: EmptyStateProps) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center px-6 py-16">
      <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-[rgb(var(--primary))]/10">
        <Icon className="h-8 w-8 text-[rgb(var(--primary-text))]/60" />
      </div>
      <h3 className="mt-4 text-base font-medium text-[rgb(var(--foreground))]">{title}</h3>
      <p className="mt-1.5 max-w-[280px] text-center text-sm leading-relaxed text-[rgb(var(--muted))]">
        {description}
      </p>
      {action && (
        <button
          onClick={action.onClick}
          className="mt-5 rounded-lg bg-emerald-700 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-800 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))] focus-visible:ring-offset-2"
        >
          {action.label}
        </button>
      )}
    </div>
  )
}

// Pre-configured empty states for each section

export function CalendarEmptyState({ canWrite = true }: { canWrite?: boolean }) {
  const t = useTranslations('CalendarWorkspace')
  return (
    <EmptyState
      icon={CalendarDays}
      title={t('emptyTitle')}
      description={t(canWrite ? 'emptyWritableDescription' : 'emptyDescription')}
    />
  )
}

export function TasksEmptyState() {
  const t = useTranslations('TasksWorkspace')
  return (
    <EmptyState
      icon={CheckSquare}
      title={t('emptyTitle')}
      description={t('emptyDescription')}
    />
  )
}

export function NotesEmptyState({
  onAddNote,
  title,
  description,
  actionLabel,
}: {
  onAddNote?: () => void
  title: string
  description: string
  actionLabel: string
}) {
  return (
    <EmptyState
      icon={StickyNote}
      title={title}
      description={description}
      action={onAddNote ? { label: actionLabel, onClick: onAddNote } : undefined}
    />
  )
}

export function ContactsEmptyState({ onAddContact }: { onAddContact?: () => void }) {
  const t = useTranslations('ContactsWorkspace')
  return (
    <EmptyState
      icon={Users}
      title={t('emptyTitle')}
      description={t('emptyDescription')}
      action={onAddContact ? { label: t('addContact'), onClick: onAddContact } : undefined}
    />
  )
}

export function SearchEmptyState({ query }: { query: string }) {
  const t = useTranslations('ContactsWorkspace')
  return (
    <EmptyState
      icon={Search}
      title={t('noResults')}
      description={t('noResultsDescription', { query })}
    />
  )
}

export function ContactDetailEmptyState() {
  const t = useTranslations('ContactsWorkspace')
  return (
    <EmptyState
      icon={Users}
      title={t('selectContact')}
      description={t('selectContactDescription')}
    />
  )
}
