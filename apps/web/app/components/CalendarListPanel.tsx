'use client'

import { useState, useCallback, useRef } from 'react'
import { Plus } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useCalendarListStore } from '@/app/stores/use-calendar-list-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useManagedBirthdayCalendarIds } from '@/app/lib/birthday-calendar/session'
import { useShownCalendars } from '@/app/lib/birthday-calendar/shown'
import { CollectionListItem } from '@/app/components/CollectionListItem'
import { canDeleteCollection } from '@/app/lib/collection-access'

export function CalendarListPanel() {
  const t = useTranslations('CalendarViewsCalendarList')
  const { defaultCalendarId, toggleVisibility, setDefaultCalendar, getNextColor } = useCalendarListStore()
  const calendars = useShownCalendars()
  const createCollection = useEtebaseStore((s) => s.createCollection)
  const deleteCollection = useEtebaseStore((s) => s.deleteCollection)
  const updateCollectionMeta = useEtebaseStore((s) => s.updateCollectionMeta)
  const managedIds = useManagedBirthdayCalendarIds()
  const [isAdding, setIsAdding] = useState(false)
  const [newName, setNewName] = useState('')
  const isCreatingRef = useRef(false)

  const handleAdd = useCallback(async () => {
    if (isCreatingRef.current) return
    const name = newName.trim()
    if (name) {
      isCreatingRef.current = true
      setNewName('')
      const uid = await createCollection('calendar', name, getNextColor())
      if (uid) setIsAdding(false)
      else setNewName(name)
      isCreatingRef.current = false
    }
  }, [createCollection, getNextColor, newName])

  const handleDelete = useCallback(async (id: string, name: string) => {
    if (calendars.length <= 1) return
    // A managed calendar is removed only through the safe turn-off, which keeps ordinary items.
    if (managedIds.includes(id)) return
    if (!window.confirm(t('deleteConfirm', { name }))) return
    await deleteCollection('calendar', id)
  }, [calendars.length, deleteCollection, managedIds, t])

  const handleColorChange = useCallback((id: string, color: string) => {
    void updateCollectionMeta('calendar', id, { color })
  }, [updateCollectionMeta])

  const handleRename = useCallback((id: string, name: string) => {
    void updateCollectionMeta('calendar', id, { name })
  }, [updateCollectionMeta])

  const handleSetDefault = useCallback((id: string) => {
    // New events never default into a managed (read-only) calendar.
    if (managedIds.includes(id)) return
    const calendar = calendars.find((cal) => cal.id === id)
    if (calendar && !calendar.visible) toggleVisibility(id)
    setDefaultCalendar(id)
  }, [calendars, managedIds, setDefaultCalendar, toggleVisibility])

  return (
    <div className="px-3 py-2">
      <div className="flex items-center justify-between mb-1">
        <span className="text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--muted))]">
          {t('title')}
        </span>
        <button
          onClick={() => setIsAdding(true)}
          className="rounded p-0.5 max-md:min-h-[44px] max-md:min-w-[44px] max-md:flex max-md:items-center max-md:justify-center text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] transition-colors"
          aria-label={t('add')}
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="space-y-0.5">
        {calendars.map((cal) => (
          <CollectionListItem
            kind="calendar"
            key={cal.id}
            name={cal.name}
            color={cal.color}
            visible={cal.visible}
            isDefault={cal.id === defaultCalendarId}
            canDelete={calendars.length > 1 && !managedIds.includes(cal.id)}
            isAdmin={canDeleteCollection(cal)}
            itemLabel="calendar"
            defaultLabel={t('defaultLabel')}
            deleteLabel={t('deleteLabel')}
            onToggleVisibility={() => toggleVisibility(cal.id)}
            onRename={(name) => handleRename(cal.id, name)}
            onSetDefault={() => handleSetDefault(cal.id)}
            onColorChange={(color) => handleColorChange(cal.id, color)}
            onDelete={() => handleDelete(cal.id, cal.name)}
          />
        ))}

        {isAdding && (
          <div className="flex items-center gap-1 px-1">
            <div
              className="h-3 w-3 shrink-0 rounded-sm"
              style={{ backgroundColor: getNextColor() }}
            />
            <input
              autoFocus
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleAdd()
                if (e.key === 'Escape') setIsAdding(false)
              }}
              onBlur={() => {
                if (newName.trim()) handleAdd()
                else setIsAdding(false)
              }}
              placeholder={t('namePlaceholder')}
              className="flex-1 min-w-0 bg-transparent text-xs text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] outline-none"
            />
          </div>
        )}
      </div>
    </div>
  )
}
