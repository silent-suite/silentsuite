'use client'

import { create } from 'zustand'
import type { Task, TaskICalDate, TaskStatus, Priority, SyncStatus } from '@silentsuite/core'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { enqueue, readOutstanding } from '@/app/lib/offline-queue'
import { assertOfflineQueueAccountGuard, captureOfflineQueueAccountGuard, isOfflineQueueBoundaryCancellation } from '@/app/lib/offline-queue-account'
import { getSafeErrorDetails } from '@/app/lib/privacy-safe-errors'
import { ImportIncompleteError } from '@/app/lib/import-outcome'
import { withImportReport } from '@/app/lib/import-report'
import { showErrorToast } from '@/app/stores/use-toast-store'
import { useTaskListStore } from '@/app/stores/use-task-list-store'
import { useLabelSuggestionsStore } from '@/app/stores/use-label-suggestions-store'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { isAndroidBundle } from '@/app/lib/android-bundle'

interface NewTask {
  title: string
  description?: string
  start_date?: Date | null
  due_date?: Date | null
  /** Source DTSTART/DUE identity, e.g. from an imported file; must describe the matching date. */
  start_ical?: TaskICalDate
  due_ical?: TaskICalDate
  priority?: Priority
  completed?: boolean
  status?: TaskStatus
  percent_complete?: number
  location?: string
  url?: string
  categories?: string[]
  listId?: string
}

export type TaskSyncOutcome = 'remote' | 'queued' | false

interface TaskState {
  tasks: Task[]
  syncStatus: SyncStatus
}

/**
 * A task create the server did not acknowledge. `unconfirmed` is false only when nothing was
 * sent; otherwise the task may still exist remotely (a lost response), so it is never called absent.
 */
export class TaskSaveError extends Error {
  constructor(readonly unconfirmed: boolean) {
    super(unconfirmed ? 'Task save not confirmed' : 'Task not saved')
    this.name = 'TaskSaveError'
  }
}

interface TaskActions {
  /**
   * Resolves once the server acknowledged the task, or once the create is held in the offline
   * queue; otherwise removes the temp task and rejects with TaskSaveError.
   */
  createTask: (task: NewTask) => Promise<Task>
  /**
   * Resolve with the sync outcome: 'remote' once the server accepted the change, 'queued' when it
   * is held in the offline queue, false when it was not saved (including a refusal). Existing
   * callers may ignore it. The Android bundle rolls back a refused optimistic change.
   */
  updateTask: (id: string, patch: Partial<Task>) => Promise<TaskSyncOutcome>
  deleteTask: (id: string) => Promise<TaskSyncOutcome>
  toggleComplete: (id: string) => Promise<void>
  /** Resolves the requested count only when every task was acknowledged; otherwise rejects with ImportIncompleteError. */
  importTasks: (newTasks: NewTask[]) => Promise<number>
  syncFromRemote: (tasks: Task[]) => void
}

/** Source identity for a new task's dates, kept only where the matching date is set. */
function temporalSources(task: NewTask): Pick<Task, 'start_ical' | 'due_ical'> {
  return {
    ...(task.start_date && task.start_ical ? { start_ical: task.start_ical } : {}),
    ...(task.due_date && task.due_ical ? { due_ical: task.due_ical } : {}),
  }
}

/** A date patched without its source no longer matches the old source, so that source is dropped. */
function applyTaskPatch(task: Task, patch: Partial<Task>): Task {
  const updated = { ...task, ...patch, updated_at: new Date() }
  if ('start_date' in patch && !('start_ical' in patch)) delete updated.start_ical
  if ('due_date' in patch && !('due_ical' in patch)) delete updated.due_ical
  return updated
}

function defaultTaskListId(): string | undefined {
  const { lists, activeListId } = useTaskListStore.getState()
  if (activeListId !== 'all' && lists.some((list) => list.id === activeListId)) return activeListId
  return lists[0]?.id
}

/**
 * Creates still waiting for the server, keyed by the temporary local id. Each
 * resolves to the acknowledged item UID, or null when the create was not
 * acknowledged (queued offline or failed).
 */
const savingCreates = new Map<string, Promise<string | null>>()
// A later optimistic edit can be based on an earlier edit that also failed.
const refusedTaskEdits = new WeakMap<Task, Task>()
export function isPendingTaskCreate(id: string): boolean {
  return savingCreates.has(id)
}


/**
 * The id to sync an edit or delete under. A task edited while its create is
 * still in flight has only a temporary id with no Etebase item behind it yet,
 * so wait for the create and use the item UID it was given (the temporary id
 * if the create was not acknowledged). Without a pending create this returns
 * the id synchronously: the caller must not yield before capturing its
 * account. After a wait, the caller must still check that its account epoch
 * is current before reading any account state.
 */
function syncTargetId(id: string): string | Promise<string> {
  const saving = savingCreates.get(id)
  if (!saving) return id
  return saving.then((itemUid) => itemUid ?? id)
}

async function syncTaskEdit(id: string, updated: Task, accountEpoch: number): Promise<TaskSyncOutcome> {
  // Yield only for a pending create, and drop the sync if another account
  // took over while waiting, before reading any account state below.
  const target = syncTargetId(id)
  const targetId = typeof target === 'string' ? target : await target
  if (!isCurrentAccountEpoch(accountEpoch)) return false
  // Sync to Etebase
  const etebase = useEtebaseStore.getState()
  if (etebase.account) {
    const itemInCache = etebase.itemCache.has(targetId)
    if (itemInCache) {
      try {
        const { serializeTask } = await import('@silentsuite/core')
        if (isAndroidBundle && !isCurrentAccountEpoch(accountEpoch)) return false
        const content = serializeTask(updated)
        const outcome = await etebase.updateItem('tasks', targetId, content)
        if (isAndroidBundle && !isCurrentAccountEpoch(accountEpoch)) return false
        void useLabelSuggestionsStore.getState().recordUsage('tasks', updated.categories ?? [])
        return outcome
      } catch (err) {
        console.error('[task-store] Failed to sync task update to Etebase', getSafeErrorDetails(err))
        showErrorToast('Failed to save task. Please try again.')
        return false
      }
    } else {
      const guard = captureOfflineQueueAccountGuard(etebase)
      if (!guard) return false
      // Item was created offline — enqueue update with tempId so compaction merges into create
      const { serializeTask } = await import('@silentsuite/core')
      assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
      const content = serializeTask(updated)
      assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
      try {
        await enqueue({ type: 'update', collectionType: 'tasks', collectionUid: updated.listId, content, tempId: id }, guard)
        assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
        return 'queued'
      } catch (error) {
        if (isOfflineQueueBoundaryCancellation(error)) return false
        throw error
      }
    }
  }
  return false
}

export const useTaskStore = create<TaskState & TaskActions>()(
    (set, get) => ({
      tasks: [],
      syncStatus: 'synced' as SyncStatus,

      createTask: async (newTask: NewTask) => {
        // Refused before anything is listed or sent: a known, definite non-save.
        if (!useAuthStore.getState().canWrite()) throw new TaskSaveError(false)
        const tempId = crypto.randomUUID()
        const now = new Date()
        const task: Task = {
          id: tempId,
          uid: tempId,
          title: newTask.title,
          description: newTask.description ?? '',
          start_date: newTask.start_date ?? null,
          due_date: newTask.due_date ?? null,
          ...temporalSources(newTask),
          priority: newTask.priority ?? 'medium',
          completed: newTask.completed ?? false,
          status: newTask.status ?? (newTask.completed ? 'completed' : 'needs-action'),
          percent_complete: newTask.percent_complete ?? (newTask.completed ? 100 : 0),
          location: newTask.location ?? '',
          url: newTask.url ?? '',
          categories: newTask.categories ?? [],
          listId: newTask.listId ?? defaultTaskListId(),
          created_at: now,
          updated_at: now,
        }

        // Optimistic local update
        set((state) => ({ tasks: [...state.tasks, task] }))
        // An unacknowledged temp task would vanish on the next refresh; the caller keeps the draft.
        const withdraw = (unconfirmed: boolean): never => {
          set((state) => {
            const remaining = state.tasks.filter((t) => t.id !== tempId)
            return remaining.length === state.tasks.length ? state : { tasks: remaining }
          })
          throw new TaskSaveError(unconfirmed)
        }

        let settleCreate!: (itemUid: string | null) => void
        savingCreates.set(tempId, new Promise((resolve) => { settleCreate = resolve }))
        let acknowledgedUid: string | null = null
        try {
          // Sync to Etebase
          const etebase = useEtebaseStore.getState()
          if (!etebase.account) return withdraw(false)
          let dispatched = false
          try {
            const { serializeTask } = await import('@silentsuite/core')
            const content = serializeTask(task)
            dispatched = true
            const itemUid = await etebase.createItem('tasks', content, tempId, task.listId)
            if (itemUid) {
              void useLabelSuggestionsStore.getState().recordUsage('tasks', task.categories ?? [])
              // Replace temp id with real Etebase item UID
              set((state) => ({
                tasks: state.tasks.map((t) =>
                  t.id === tempId ? { ...t, id: itemUid } : t,
                ),
              }))
              acknowledgedUid = itemUid
              return { ...task, id: itemUid }
            }
          } catch (err) {
            console.error('[task-store] Failed to sync new task to Etebase', getSafeErrorDetails(err))
            showErrorToast('Failed to save task. Please try again.')
          }

          // Not acknowledged. A create admitted to the offline queue is durable local custody
          // awaiting replay, so the temp task stays; anything else may or may not exist remotely.
          if (dispatched) {
            const guard = captureOfflineQueueAccountGuard(etebase)
            if (guard) {
              try {
                const outstanding = await readOutstanding({ collectionType: 'tasks', itemUid: tempId }, guard)
                if (outstanding.some((entry) => entry.type === 'create')) return task
              } catch {
                // An unreadable queue proves nothing: the create stays unconfirmed.
              }
            }
          }
          return withdraw(dispatched)
        } finally {
          savingCreates.delete(tempId)
          settleCreate(acknowledgedUid)
        }
      },

      updateTask: async (id: string, patch: Partial<Task>) => {
        if (!useAuthStore.getState().canWrite()) throw new Error('Your subscription has ended. Upgrade to make changes.')
        const accountEpoch = getAccountEpoch()
        const pendingCreate = isAndroidBundle ? savingCreates.get(id) : undefined
        if (pendingCreate) {
          // Edit the acknowledged task so an ID change cannot strand the rollback.
          const itemUid = await pendingCreate
          return itemUid && isCurrentAccountEpoch(accountEpoch) ? get().updateTask(itemUid, patch) : false
        }
        const { tasks } = get()
        const index = tasks.findIndex((t) => t.id === id)
        if (index === -1) return false

        const previous = tasks[index]!
        const updated = applyTaskPatch(previous, patch)
        const next = [...tasks]
        next[index] = updated
        set({ tasks: next })

        let outcome: TaskSyncOutcome = false
        try {
          outcome = await syncTaskEdit(id, updated, accountEpoch)
          return outcome
        } catch (error) {
          if (!isAndroidBundle) throw error
          if (isCurrentAccountEpoch(accountEpoch)) showErrorToast('Failed to save task. Please try again.')
          return false
        } finally {
          if (isAndroidBundle && !outcome && isCurrentAccountEpoch(accountEpoch)) {
            refusedTaskEdits.set(updated, previous)
            // A newer edit or refresh owns its own object and survives this refusal.
            set((state) => {
              if (!state.tasks.includes(updated)) return state
              let restored = previous
              for (let earlier = refusedTaskEdits.get(restored); earlier; earlier = refusedTaskEdits.get(restored)) {
                restored = earlier
              }
              return { tasks: state.tasks.map((entry) => entry === updated ? restored : entry) }
            })
          }
        }
      },

      deleteTask: async (id: string) => {
        if (!useAuthStore.getState().canWrite()) throw new Error('Your subscription has ended. Upgrade to make changes.')
        const taskToDelete = get().tasks.find((t) => t.id === id)
        set((state) => ({ tasks: state.tasks.filter((t) => t.id !== id) }))

        // Yield only for a pending create, and drop the sync if another account
        // took over while waiting, before reading any account state below.
        const accountEpoch = getAccountEpoch()
        const target = syncTargetId(id)
        const targetId = typeof target === 'string' ? target : await target
        if (!isCurrentAccountEpoch(accountEpoch)) return false
        // Sync to Etebase
        const etebase = useEtebaseStore.getState()
        if (etebase.account) {
          // Check if item exists in etebase cache — if not, it may be an offline-created item
          const itemInCache = etebase.itemCache.has(targetId)
          if (itemInCache) {
            try {
              return await etebase.deleteItem('tasks', targetId)
            } catch (err) {
              console.error('[task-store] Failed to sync task deletion to Etebase', getSafeErrorDetails(err))
              showErrorToast('Failed to delete task. Please try again.')
              return false
            }
          } else {
            const guard = captureOfflineQueueAccountGuard(etebase)
            if (!guard) return false
            // Item was created offline and not yet synced — enqueue delete with tempId for compaction
            try {
              assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
              await enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: taskToDelete?.listId, tempId: id }, guard)
              assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
              return 'queued'
            } catch (error) {
              if (isOfflineQueueBoundaryCancellation(error)) return false
              throw error
            }
          }
        }
        return false
      },

      toggleComplete: async (id: string) => {
        if (!useAuthStore.getState().canWrite()) throw new Error('Your subscription has ended. Upgrade to make changes.')
        const pendingCreate = isAndroidBundle ? savingCreates.get(id) : undefined
        if (pendingCreate) {
          const accountEpoch = getAccountEpoch()
          const itemUid = await pendingCreate
          if (itemUid && isCurrentAccountEpoch(accountEpoch)) await get().toggleComplete(itemUid)
          return
        }
        const { tasks } = get()
        const index = tasks.findIndex((t) => t.id === id)
        if (index === -1) return

        const task = tasks[index]!
        const nextCompleted = !task.completed
        const completion = {
          completed: nextCompleted,
          status: nextCompleted ? 'completed' as const : 'needs-action' as const,
          percent_complete: nextCompleted ? 100 : 0,
        }
        if (isAndroidBundle) {
          await get().updateTask(id, completion)
          return
        }
        const updated = { ...task, ...completion, updated_at: new Date() }
        const next = [...tasks]
        next[index] = updated
        set({ tasks: next })

        // Yield only for a pending create, and drop the sync if another account
        // took over while waiting, before reading any account state below.
        const accountEpoch = getAccountEpoch()
        const target = syncTargetId(id)
        const targetId = typeof target === 'string' ? target : await target
        if (!isCurrentAccountEpoch(accountEpoch)) return
        // Sync to Etebase
        const etebase = useEtebaseStore.getState()
        if (etebase.account) {
          const itemInCache = etebase.itemCache.has(targetId)
          if (itemInCache) {
            try {
              const { serializeTask } = await import('@silentsuite/core')
              const content = serializeTask(updated)
              await etebase.updateItem('tasks', targetId, content)
              void useLabelSuggestionsStore.getState().recordUsage('tasks', updated.categories ?? [])
            } catch (err) {
              console.error('[task-store] Failed to sync task toggle to Etebase', getSafeErrorDetails(err))
              showErrorToast('Failed to save task. Please try again.')
            }
          } else {
            const guard = captureOfflineQueueAccountGuard(etebase)
            if (!guard) return
            const { serializeTask } = await import('@silentsuite/core')
            assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
            const content = serializeTask(updated)
            assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
            try {
              await enqueue({ type: 'update', collectionType: 'tasks', collectionUid: updated.listId, content, tempId: id }, guard)
              assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
            } catch (error) {
              if (isOfflineQueueBoundaryCancellation(error)) return
              throw error
            }
          }
        }
      },

      importTasks: (newTasks: NewTask[]) => withImportReport('tasks', newTasks.length, async (facts) => {
          if (!useAuthStore.getState().canWrite()) throw new Error('Your subscription has ended. Upgrade to make changes.')
          if (newTasks.length === 0) return 0

          const now = new Date()
          const tasks: Task[] = newTasks.map((nt) => {
            const tempId = crypto.randomUUID()
            return {
              id: tempId,
              uid: tempId,
              title: nt.title,
              description: nt.description ?? '',
              start_date: nt.start_date ?? null,
              due_date: nt.due_date ?? null,
              ...temporalSources(nt),
              priority: nt.priority ?? 'medium',
              completed: nt.completed ?? false,
              status: nt.status ?? (nt.completed ? 'completed' : 'needs-action'),
              percent_complete: nt.percent_complete ?? (nt.completed ? 100 : 0),
              location: nt.location ?? '',
              url: nt.url ?? '',
              categories: nt.categories ?? [],
              listId: nt.listId ?? defaultTaskListId(),
              created_at: now,
              updated_at: now,
            }
          })

          // Optimistic local update — add all at once
          set((state) => ({ tasks: [...state.tasks, ...tasks] }))

          // Batch sync to Etebase. Input positions the server acknowledged; the rest are rolled back.
          const acknowledged = new Set<number>()
          let sent = false
          const etebase = useEtebaseStore.getState()
          if (etebase.account) {
            try {
              const { serializeTask } = await import('@silentsuite/core')
              const groups = new Map<string | undefined, number[]>()
              tasks.forEach((task, position) => {
                groups.set(task.listId, [...(groups.get(task.listId) ?? []), position])
              })

              for (const [targetCollectionUid, positions] of groups) {
                const contents = positions.map((position) => ({
                  content: serializeTask(tasks[position]!),
                  tempId: tasks[position]!.id,
                }))
                sent = true
                const uids = await etebase.createItemsBatch('tasks', contents, targetCollectionUid, undefined, { report: facts })
                // Each acknowledged task takes its item id and keeps its own VTODO UID.
                const itemIds = new Map<string, string>()
                positions.forEach((position, index) => {
                  const itemUid = uids[index]
                  if (!itemUid) return
                  itemIds.set(tasks[position]!.id, itemUid)
                  acknowledged.add(position)
                })
                if (itemIds.size === 0) continue
                set((state) => ({
                  tasks: state.tasks.map((t) => {
                    const itemUid = itemIds.get(t.id)
                    return itemUid ? { ...t, id: itemUid } : t
                  }),
                }))
              }
            } catch (err) {
              console.error('[task-store] Failed to batch import tasks', getSafeErrorDetails(err))
            }
          }

          if (acknowledged.size === tasks.length) return tasks.length
          const unsaved = tasks.map((_, position) => position).filter((position) => !acknowledged.has(position))
          // Unacknowledged temp tasks would vanish on the next refresh; the importer keeps their input.
          const tempIds = new Set(unsaved.map((position) => tasks[position]!.id))
          set((state) => {
            const remaining = state.tasks.filter((t) => !tempIds.has(t.id))
            return remaining.length === state.tasks.length ? state : { tasks: remaining }
          })
          throw new ImportIncompleteError(acknowledged.size, unsaved, sent)
      }),

      syncFromRemote: (remoteTasks: Task[]) => {
        set({ tasks: remoteTasks, syncStatus: 'synced' })
      },
    }),
)

export type { NewTask }
