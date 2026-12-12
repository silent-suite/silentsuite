'use client'

import { useState, useCallback, useEffect, useRef } from 'react'
import { Plus } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useNotebookStore, type Notebook } from '@/app/stores/use-notebook-store'
import { useNoteStore } from '@/app/stores/use-note-store'
import { useEtebaseStore, type CollectionDeleteRefusal } from '@/app/stores/use-etebase-store'
import { CollectionListItem } from '@/app/components/CollectionListItem'
import { ConfirmDialog } from '@/app/components/confirm-dialog'
import { showErrorToast } from '@/app/stores/use-toast-store'
import { canDeleteCollection } from '@/app/lib/collection-access'

/** The message for each reason a notebook delete was refused. */
const DELETE_REFUSAL_KEY = {
  unsaved: 'deleteNotebookUnsaved',
  changed: 'deleteNotebookChanged',
  unreadable: 'deleteNotebookUnreadable',
} as const satisfies Record<CollectionDeleteRefusal, string>

// Creates can overlap across mounts (the mobile sheet remounts the panel while a request is
// still running), so which one stars its notebook has to be settled without blocking any of
// them: a stalled request must never stop later creates. The create that started last wins, and
// a star made by a create is never read as the user's own pick.
let createSeq = 0
let lastStarredSeq = 0
let starringByCreate = false

export function NotebookListPanel() {
  const t = useTranslations('Notes')
  const { lists, activeListId, toggleVisibility, setActiveList, getNextColor } = useNotebookStore()
  const createCollection = useEtebaseStore((s) => s.createCollection)
  const deleteCollection = useEtebaseStore((s) => s.deleteCollection)
  const updateCollectionMeta = useEtebaseStore((s) => s.updateCollectionMeta)
  const notes = useNoteStore((s) => s.notes)
  const [isAdding, setIsAdding] = useState(false)
  const [newName, setNewName] = useState('')
  const [pendingDelete, setPendingDelete] = useState<Notebook | null>(null)
  const isCreatingRef = useRef(false)
  const addButtonRef = useRef<HTMLButtonElement>(null)
  const nameInputRef = useRef<HTMLInputElement>(null)
  // Set when Enter or Escape closes the field, so focus returns to "+" instead of the page.
  const focusAddRef = useRef(false)

  useEffect(() => {
    if (isAdding || !focusAddRef.current) return
    focusAddRef.current = false
    addButtonRef.current?.focus()
  }, [isAdding])

  // fromKeyboard: Enter returns focus to "+" if the field still has it; a blur moves no focus.
  const handleAdd = useCallback(async (fromKeyboard = false) => {
    if (isCreatingRef.current) return
    const name = newName.trim()
    if (name) {
      isCreatingRef.current = true
      setNewName('')
      const seq = ++createSeq
      // Watch the store, not this component: the panel can unmount while the create runs (the
      // mobile sheet closes), and a pick made then, or a pick and its undo, must still count.
      let defaultChanged = false
      const stopWatching = useNotebookStore.subscribe((state, previous) => {
        if (!starringByCreate && state.activeListId !== previous.activeListId) defaultChanged = true
      })
      let uid: string | null | undefined
      try {
        uid = await createCollection('notes', name, getNextColor())
      } catch {
        // Like a refused create: nothing is starred, the name stays in the field and it says so.
        showErrorToast('Failed to create notebook. Please try again.')
        uid = null
      } finally {
        stopWatching()
        isCreatingRef.current = false
      }
      if (uid) {
        // The notebook the user just made is where they mean to write next: it becomes the
        // default, which is where New note goes. The create has already put it in the list.
        // A default changed while the create ran is the user's choice and stays, and so does the
        // star of a create that started after this one and has already returned.
        if (!defaultChanged && lastStarredSeq < seq) {
          starringByCreate = true
          try {
            setActiveList(uid)
          } finally {
            starringByCreate = false
          }
          lastStarredSeq = seq
        }
        if (fromKeyboard && document.activeElement === nameInputRef.current) focusAddRef.current = true
        setIsAdding(false)
      } else {
        setNewName(name)
      }
    }
  }, [createCollection, getNextColor, newName, setActiveList])

  const handleDelete = useCallback((id: string) => {
    if (lists.length <= 1) return
    setPendingDelete(lists.find((list) => list.id === id) ?? null)
  }, [lists])

  const confirmDelete = useCallback(async () => {
    const target = pendingDelete
    setPendingDelete(null)
    // A refused delete says why and that nothing was deleted (#1113 D1).
    if (target) {
      await deleteCollection('notes', target.id, {
        onRefused: (reason) => showErrorToast(t(DELETE_REFUSAL_KEY[reason])),
      })
    }
  }, [deleteCollection, pendingDelete, t])

  const handleColorChange = useCallback((id: string, color: string) => {
    void updateCollectionMeta('notes', id, { color })
  }, [updateCollectionMeta])

  const handleRename = useCallback((id: string, name: string) => {
    void updateCollectionMeta('notes', id, { name })
  }, [updateCollectionMeta])

  const handleSetDefault = useCallback((id: string) => {
    const list = lists.find((item) => item.id === id)
    if (list && !list.visible) toggleVisibility(id)
    setActiveList(id)
  }, [lists, setActiveList, toggleVisibility])

  return (
    <div className="px-3 py-2">
      <div className="flex items-center justify-between mb-1">
        <span className="text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--muted))]">
          {t('notebooks')}
        </span>
        <button
          ref={addButtonRef}
          onClick={() => setIsAdding(true)}
          className="rounded p-0.5 max-md:min-h-[44px] max-md:min-w-[44px] max-md:flex max-md:items-center max-md:justify-center text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] transition-colors"
          aria-label={t('addNotebook')}
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="space-y-0.5">
        {lists.map((list) => (
          <CollectionListItem
            kind="notes"
            key={list.id}
            name={list.name}
            color={list.color}
            visible={list.visible}
            isDefault={list.id === activeListId}
            canDelete={lists.length > 1}
            isAdmin={canDeleteCollection(list)}
            itemLabel={t('notebook')}
            defaultLabel={t('defaultNotebook')}
            deleteLabel={t('deleteNotebook')}
            // 16px below md and on touch screens: iOS Safari zooms in on a focused field under 16px.
            renameInputClassName="max-md:text-base [@media(pointer:coarse)]:text-base"
            onToggleVisibility={() => toggleVisibility(list.id)}
            onRename={(name) => handleRename(list.id, name)}
            onSetDefault={() => handleSetDefault(list.id)}
            onColorChange={(color) => handleColorChange(list.id, color)}
            onDelete={() => handleDelete(list.id)}
          />
        ))}

        {isAdding && (
          <div className="flex items-center gap-1 px-1">
            <div
              className="h-3 w-3 shrink-0 rounded-sm"
              style={{ backgroundColor: getNextColor() }}
            />
            <input
              ref={nameInputRef}
              autoFocus
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleAdd(true)
                if (e.key === 'Escape') {
                  focusAddRef.current = true
                  setIsAdding(false)
                }
              }}
              onBlur={() => {
                if (newName.trim()) handleAdd()
                else setIsAdding(false)
              }}
              placeholder={t('notebookName')}
              aria-label={t('notebookName')}
              // 16px below md and on touch screens: iOS Safari zooms in on a focused field under 16px.
              className="flex-1 min-w-0 bg-transparent text-xs max-md:text-base [@media(pointer:coarse)]:text-base text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] rounded focus:outline-none focus:ring-2 focus:ring-[rgb(var(--focus-ring))]"
            />
          </div>
        )}
      </div>

      {pendingDelete && (
        <ConfirmDialog
          title={t('deleteNotebookTitle')}
          message={t('deleteNotebookMessage', {
            name: pendingDelete.name,
            count: notes.filter((note) => note.notebookId === pendingDelete.id).length,
          })}
          confirmLabel={t('deleteNotebook')}
          cancelLabel={t('cancel')}
          onConfirm={() => void confirmDelete()}
          onCancel={() => setPendingDelete(null)}
        />
      )}
    </div>
  )
}
