'use client'

import { ReportFailureLink } from '@/app/components/report-failure-link'
import { useCallback, useEffect, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { parseVTodo } from '@silentsuite/core/utils/ical-parser'
import type { VTodo } from '@silentsuite/core/utils/ical-parser'
import FileDropZone from './FileDropZone'
import ImportPreview from './ImportPreview'
import ImportListSelector from './ImportListSelector'
import { isCompletedVTodo } from './import-mappers'
import { isKnownTimeZone, parseTodoistDate, taskICalDateFromProperty } from '@silentsuite/core'
import type { TaskICalDate } from '@silentsuite/core'
import { useTaskStore } from '@/app/stores/use-task-store'
import { useTaskListStore } from '@/app/stores/use-task-list-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import type { Priority } from '@silentsuite/core'
import { normalizeLabels } from '@/app/components/LabelEditor'
import type { ImportIncompleteError } from '@/app/lib/import-outcome'
import { importOutcome, startImportReport } from '@/app/lib/import-report'

function isImportIncomplete(err: unknown): err is ImportIncompleteError {
  return err instanceof Error && err.name === 'ImportIncompleteError'
}

/** Only acknowledged tasks count as imported; an unconfirmed one may still exist remotely. */
function incompleteImportMessage(saved: number, unsaved: number, uncertain: boolean): string {
  const total = saved + unsaved
  if (uncertain) {
    return `Imported ${saved} of ${total} tasks. The other ${unsaved} weren't confirmed as saved and are listed below. If the connection dropped, some may already be saved, so check your list before importing them again.`
  }
  if (saved === 0) return `None of the ${total} tasks were saved. They're listed below so you can import them again.`
  return `Imported ${saved} of ${total} tasks. The other ${unsaved} weren't saved and are listed below so you can import them again.`
}

interface TaskImportProps {
  onImportComplete: (count: number) => void
  heading?: string
}

const PLATFORM_INSTRUCTIONS = [
  {
    name: 'Apple Reminders',
    steps:
      'Export from macOS Calendar app (File → Export) — reminders are included as tasks',
  },
  {
    name: 'Todoist',
    steps: 'Go to todoist.com → Settings → Export → Download as CSV',
  },
  {
    name: 'Google Tasks',
    steps:
      "Importing a Google Tasks file isn't supported yet. Google Takeout exports tasks as JSON, which this importer can't read.",
  },
  {
    name: 'Other',
    steps: 'Export your tasks as .ics (VTODO format)',
  },
]

/** Extract VTODO blocks from a full VCALENDAR string */
function extractVTodos(ical: string): VTodo[] {
  const todos: VTodo[] = []
  // Unfold lines first
  const unfolded = ical.replace(/\r?\n[ \t]/g, '')
  const lines = unfolded.split(/\r?\n/)
  let inTodo = false
  let todoLines: string[] = []

  for (const line of lines) {
    const normalized = line.trim().toUpperCase()
    if (normalized === 'BEGIN:VTODO') {
      inTodo = true
      todoLines = ['BEGIN:VTODO']
    } else if (normalized === 'END:VTODO') {
      todoLines.push('END:VTODO')
      todos.push(parseVTodo(todoLines.join('\r\n')))
      inTodo = false
      todoLines = []
    } else if (inTodo) {
      todoLines.push(line)
    }
  }

  return todos
}

/** Simple Todoist CSV parser (fallback — the core csv-parser is being built separately) */
function parseTodoistCsv(csv: string): VTodo[] {
  const lines = splitCSVRecords(csv)
  if (lines.length < 2) return []

  // Parse header
  const header = parseCSVLine(lines[0]!)
  const contentIdx = header.findIndex((h) => h.toUpperCase() === 'CONTENT')
  const descIdx = header.findIndex((h) => h.toUpperCase() === 'DESCRIPTION')
  const priorityIdx = header.findIndex((h) => h.toUpperCase() === 'PRIORITY')
  const dateIdx = header.findIndex((h) => h.toUpperCase() === 'DATE')
  const timezoneIdx = header.findIndex((h) => h.toUpperCase() === 'TIMEZONE')
  const typeIdx = header.findIndex((h) => h.toUpperCase() === 'TYPE')

  if (contentIdx === -1) return []

  const todos: VTodo[] = []
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!.trim()
    if (!line) continue

    const cols = parseCSVLine(line)
    const content = cols[contentIdx] ?? ''
    if (!content) continue

    // Skip section headers
    const type = typeIdx !== -1 ? cols[typeIdx]?.toLowerCase() : ''
    if (type === 'section') continue

    const todo: VTodo = {
      uid: `todoist-import-${Date.now()}-${i}`,
      summary: content,
      description: descIdx !== -1 ? (cols[descIdx] ?? '') : undefined,
      status: type === 'completed' ? 'COMPLETED' : 'NEEDS-ACTION',
    }

    if (priorityIdx !== -1 && cols[priorityIdx]) {
      const p = parseInt(cols[priorityIdx]!, 10)
      // Todoist: 1=urgent, 2=high, 3=medium, 4=none → iCal priority
      if (p === 1) todo.priority = 1
      else if (p === 2) todo.priority = 5
      else if (p === 3) todo.priority = 9
    }

    if (dateIdx !== -1 && cols[dateIdx]) {
      const d = cols[dateIdx]!.trim()
      // A date with a time of day keeps the time, anchored in the export's TIMEZONE when that
      // is a known zone and floating otherwise.
      const due = d ? parseTodoistDate(d) : undefined
      if (due) {
        todo.due = due
        const timezone = timezoneIdx !== -1 ? cols[timezoneIdx]?.trim() : undefined
        if (due.includes('T') && timezone && isKnownTimeZone(timezone)) todo.dueParams = { TZID: timezone }
      } else if (d) {
        // Convert to iCal date format YYYYMMDD
        const parsed = new Date(d)
        if (!isNaN(parsed.getTime())) {
          const y = parsed.getFullYear()
          const m = String(parsed.getMonth() + 1).padStart(2, '0')
          const day = String(parsed.getDate()).padStart(2, '0')
          todo.due = `${y}${m}${day}`
        }
      }
    }

    todos.push(todo)
  }

  return todos
}

/**
 * Split CSV text into logical records. Line breaks inside quoted fields stay
 * in the record verbatim; LF or CRLF outside quotes ends it. Quote state
 * follows the parity of '"' characters, matching parseCSVLine.
 */
function splitCSVRecords(text: string): string[] {
  const records: string[] = []
  let start = 0
  let inQuotes = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '"') {
      inQuotes = !inQuotes
    } else if (ch === '\n' && !inQuotes) {
      const end = i > start && text[i - 1] === '\r' ? i - 1 : i
      records.push(text.slice(start, end))
      start = i + 1
    }
  }
  records.push(text.slice(start))
  return records
}

/** Parse a single CSV line with basic quote handling */
function parseCSVLine(line: string): string[] {
  const fields: string[] = []
  let current = ''
  let inQuotes = false

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"'
        i++
      } else {
        inQuotes = !inQuotes
      }
    } else if (ch === ',' && !inQuotes) {
      fields.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  fields.push(current)
  return fields
}

/** A DTSTART/DUE value as the same date and source identity the sync path reads. */
function importedDate(value: string | undefined, params?: Record<string, string>): { date: Date | null; source?: TaskICalDate } {
  if (!value) return { date: null }
  const { date, source } = taskICalDateFromProperty(value, params)
  return isNaN(date.getTime()) ? { date: null } : { date, source }
}

function mapPriorityToStore(icalPriority?: number): Priority {
  if (icalPriority === undefined || icalPriority === 0) return 'medium'
  if (icalPriority <= 1) return 'urgent'
  if (icalPriority <= 4) return 'high'
  if (icalPriority <= 6) return 'medium'
  return 'low'
}

export default function TaskImport({ onImportComplete, heading }: TaskImportProps) {
  const [tasks, setTasks] = useState<VTodo[]>([])
  const [error, setError] = useState<string | null>(null)
  // The message of a save that failed: only that message, not a file or choice problem, offers a report.
  const [failedSave, setFailedSave] = useState<string | null>(null)
  const failSave = useCallback((message: string) => {
    setError(message)
    setFailedSave(message)
  }, [])
  const [isImporting, setIsImporting] = useState(false)
  const [importedCount, setImportedCount] = useState<number | null>(null)
  const [openAccordion, setOpenAccordion] = useState<string | null>(null)
  const importTasks = useTaskStore((s) => s.importTasks)
  const taskLists = useTaskListStore((s) => s.lists)
  const activeListId = useTaskListStore((s) => s.activeListId)
  const initialListId = activeListId !== 'all' ? activeListId : 'default'
  const [selectedListId, setSelectedListId] = useState(initialListId)
  const createCollection = useEtebaseStore((s) => s.createCollection)

  useEffect(() => {
    if (taskLists.length === 0) return
    const fallbackId = activeListId !== 'all' && taskLists.some((list) => list.id === activeListId)
      ? activeListId
      : taskLists[0]!.id
    if (!taskLists.some((list) => list.id === selectedListId)) {
      setSelectedListId(fallbackId)
    }
  }, [activeListId, selectedListId, taskLists])

  const handleFiles = useCallback(async (files: File[]) => {
    setError(null)
    setTasks([])
    setImportedCount(null)

    try {
      const allTasks: VTodo[] = []
      for (const file of files) {
        if (file.size > 10 * 1024 * 1024) {
          setError('File is too large. Maximum size is 10 MB.')
          return
        }
        const text = await file.text()
        if (file.name.endsWith('.csv')) {
          allTasks.push(...parseTodoistCsv(text))
        } else {
          allTasks.push(...extractVTodos(text))
        }
      }
      if (allTasks.length === 0) {
        setError('No tasks found in the selected file(s).')
        return
      }
      setTasks(allTasks)
    } catch {
      setError('Failed to parse the file. Please make sure it is a valid .ics or .csv file.')
    }
  }, [])

  const handleImport = useCallback(async () => {
    setIsImporting(true)
    setError(null)
    const report = startImportReport('tasks')
    try {
      const newTasks = tasks.map((task) => {
        const start = importedDate(task.dtstart, task.dtstartParams)
        const due = importedDate(task.due, task.dueParams)
        return {
          title: task.summary || 'Untitled Task',
          description: task.description ?? '',
          start_date: start.date,
          start_ical: start.source,
          due_date: due.date,
          due_ical: due.source,
          priority: mapPriorityToStore(task.priority),
          completed: isCompletedVTodo(task),
          categories: normalizeLabels(task.categories ?? []),
          listId: selectedListId,
        }
      })
      const count = await importTasks(newTasks, report.facts)
      report.finish('saved')
      setImportedCount(count)
      onImportComplete(count)
    } catch (err) {
      if (isImportIncomplete(err)) {
        // Keep only the original tasks that were not acknowledged, so a retry never resends saved ones.
        report.finish(importOutcome(err.saved, err.unsaved.length, err.uncertain))
        const unsaved = new Set(err.unsaved)
        setTasks(tasks.filter((_, position) => unsaved.has(position)))
        failSave(incompleteImportMessage(err.saved, err.unsaved.length, err.uncertain))
      } else {
        failSave('An error occurred while importing tasks. Please try again.')
      }
    } finally {
      setIsImporting(false)
    }
  }, [tasks, importTasks, onImportComplete, selectedListId, failSave])

  const handleCreateList = useCallback(async (name: string, color: string) => {
    const uid = await createCollection('tasks', name, color)
    if (uid) setSelectedListId(uid)
  }, [createCollection])

  const handleCancel = useCallback(() => {
    setTasks([])
    setError(null)
    setImportedCount(null)
  }, [])

  return (
    <div className="space-y-4">
      {heading && (
        <h2 className="text-lg font-semibold leading-tight text-[rgb(var(--foreground))]">
          {heading}
        </h2>
      )}
      <div className="space-y-1 rounded-lg bg-[rgb(var(--surface))]/50 p-1">
        {PLATFORM_INSTRUCTIONS.map((platform) => (
          <div key={platform.name}>
            <button
              type="button"
              onClick={() =>
                setOpenAccordion(openAccordion === platform.name ? null : platform.name)
              }
              className="flex w-full items-center justify-between rounded-md px-3 py-2 text-sm text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))]/50"
            >
              <span>{platform.name}</span>
              <ChevronDown
                className={`h-4 w-4 text-[rgb(var(--muted))] transition-transform ${
                  openAccordion === platform.name ? 'rotate-180' : ''
                }`}
              />
            </button>
            {openAccordion === platform.name && (
              <p className="px-3 pb-2 text-xs text-[rgb(var(--muted))]">{platform.steps}</p>
            )}
          </div>
        ))}
      </div>

      <ImportListSelector
        lists={taskLists}
        selectedId={selectedListId}
        onSelect={setSelectedListId}
        onCreateNew={handleCreateList}
        label="task list"
      />

      <FileDropZone accept=".ics,.csv" onFiles={handleFiles} disabled={isImporting} />

      {error && (
        <div>
          <p className="rounded-md bg-red-500/10 px-3 py-2 text-sm text-red-400">{error}</p>
          {error === failedSave && <ReportFailureLink code="import_failed" newTab />}
        </div>
      )}

      {tasks.length > 0 && (
        <ImportPreview
          items={tasks.map((t) => ({
            title: t.summary || 'Untitled Task',
            subtitle: t.due ? `Due: ${t.due}` : undefined,
          }))}
          type="tasks"
          onImport={handleImport}
          onCancel={handleCancel}
          isImporting={isImporting}
          importedCount={importedCount}
        />
      )}

      {tasks.length === 0 && importedCount !== null && (
        <ImportPreview
          items={[]}
          type="tasks"
          onImport={handleImport}
          onCancel={handleCancel}
          isImporting={false}
          importedCount={importedCount}
        />
      )}
    </div>
  )
}
