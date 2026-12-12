'use client'

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react'
import { createPortal } from 'react-dom'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { useNotesEnabled } from '@/app/hooks/use-notes-enabled'
import { androidNotesSettingsHref, isAndroidBundle } from '@/app/lib/android-bundle'
import { FirstNotebookSetup } from './first-notebook-setup'
import { discardLinkedItem, useLinkedItemSelection } from '@/app/hooks/use-linked-item-selection'
import { NoteContactLinks } from './NoteContactLinks'
import { useDomainInitializing } from '@/app/hooks/use-domain-initializing'
import { useEtebaseStore, type SealedEditingBase } from '@/app/stores/use-etebase-store'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { ArrowLeft, Eye, Folder, Plus, Search, StickyNote, Trash2, WifiOff } from 'lucide-react'
import { useLocale, useTranslations } from 'next-intl'
import type { DateFormat, Note, TimeFormat } from '@silentsuite/core'
import {
  beginClosingNoteSave,
  endClosingNoteSave,
  getHeldNoteDraft,
  getNoteCopyInFlight,
  getNoteCopyNotebook,
  getNoteObligation,
  holdNoteDraft,
  isNoteRefusal,
  observeNoteCustody,
  proveNoteBase,
  readNewerNoteVersion,
  registerNoteEditor,
  noteEditorStateChanged,
  reopenHeldNoteText,
  releaseHeldNoteDraft,
  releaseNoteObligation,
  useNoteStore,
  type NoteCopyFailure,
  type NoteCopyResult,
  type NoteRefusal,
  type StoredNote,
} from '@/app/stores/use-note-store'
import { canWriteNotebook, newNoteNotebook, useNotebookStore, type Notebook } from '@/app/stores/use-notebook-store'
import { NoteNotCreatedError, type NoteNotCreatedReason } from '@/app/lib/note-not-created'
import { foldForSearch, noteMatchesFoldedQuery } from '@/app/lib/note-search-fold'
import { showErrorToast, showWarningToast } from '@/app/stores/use-toast-store'
import { ReportFailureLink } from '@/app/components/report-failure-link'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { useSidebarStore } from '@/app/stores/use-sidebar-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { formatDate, formatLocaleTime } from '@/app/lib/date'
import { PullToRefresh } from '@/app/components/PullToRefresh'
import { MobileCollectionSheet } from '@/app/components/MobileCollectionSheet'
import { NotesEmptyState } from '@/app/components/empty-state'
import { ConfirmDialog } from '@/app/components/confirm-dialog'
import type { RefusedInput } from './MarkdownEditor'
import { useWebKitStorageCap } from './webkit-storage'

// The editor runs in the browser only. CodeMirror reads document.documentElement at load,
// and on the server Etebase's React Native shim sets global.document = {}, so loading it
// there throws and can stop the server at start.
const MarkdownEditor = dynamic(
  () => import('./MarkdownEditor').then((mod) => mod.MarkdownEditor),
  { ssr: false },
)

// The Markdown renderer is only needed once someone opens a preview.
const NoteMarkdownPreview = dynamic(
  () => import('./NoteMarkdownPreview').then((mod) => mod.NoteMarkdownPreview),
)

// Each save is a new encrypted revision on the server, so wait for a real pause.
const SAVE_DEBOUNCE_MS = 1500

// iOS Safari zooms the page in when a focused field's text is under 16px. Below
// md and on touch screens the fields, and the preview and closing view body
// beside them, use 16px; a desktop with a mouse keeps the compact sizes. The
// editor's own rule is in MarkdownEditor.tsx. Tailwind reads classes only from
// literal strings, so the body pair is spelled out where it is used.
const TOUCH_FIELD_TEXT = 'max-md:text-base [@media(pointer:coarse)]:text-base'

const PREVIEW_CLASS = [
  'h-full overflow-y-auto rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-3 text-[0.9375rem] max-md:text-[1rem] [@media(pointer:coarse)]:text-[1rem] text-[rgb(var(--foreground))]',
  '[&_h1]:mb-2 [&_h1]:text-xl [&_h1]:font-semibold',
  '[&_h2]:mb-2 [&_h2]:mt-4 [&_h2]:text-lg [&_h2]:font-semibold',
  '[&_h3]:mb-1.5 [&_h3]:mt-3 [&_h3]:text-base [&_h3]:font-semibold',
  '[&_p]:mb-2 [&_p]:leading-relaxed',
  '[&_ul]:mb-2 [&_ul]:list-disc [&_ul]:pl-5',
  '[&_ol]:mb-2 [&_ol]:list-decimal [&_ol]:pl-5',
  '[&_li]:mb-0.5',
  '[&_a]:text-emerald-600 [&_a]:underline dark:[&_a]:text-emerald-400',
  '[&_blockquote]:border-l-2 [&_blockquote]:border-[rgb(var(--border))] [&_blockquote]:pl-3 [&_blockquote]:text-[rgb(var(--muted))]',
  '[&_code]:rounded [&_code]:bg-[rgb(var(--background))] [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.85em]',
  '[&_pre]:mb-2 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-[rgb(var(--background))] [&_pre]:p-3',
  '[&_pre_code]:bg-transparent [&_pre_code]:p-0',
  '[&_hr]:my-3 [&_hr]:border-[rgb(var(--border))]',
].join(' ')

type Draft = { title: string; content: string }

/** Autosave progress shown next to the editor. 'clean' renders nothing. */
type SaveState = 'clean' | 'pending' | 'saving' | 'saved' | 'failed' | 'copied'

/** The message for each reason a new note was not added to the list. */
const NOT_CREATED_KEY = {
  'queue-refused': 'createQueueRefused',
  failed: 'createFailed',
  'notebook-deleted': 'createNotebookDeleted',
  queued: 'createQueued',
  'no-session': 'createNoSession',
  unavailable: 'createUnavailable',
} as const satisfies Record<NoteNotCreatedReason, string>

const SAVE_STATE_KEY = {
  pending: 'saveStatePending',
  saving: 'saveStateSaving',
  saved: 'saveStateSaved',
  failed: 'saveStateFailed',
  copied: 'saveStateCopied',
} as const

const REFUSAL_KEY = {
  changed: 'conflictChanged',
  unproved: 'conflictUnproved',
  'notebook-deleted': 'notebookUnavailable',
} as const satisfies Record<NoteRefusal, string>

const COPY_FAILURE_KEY = {
  offline: 'copyFailedOffline',
  unconfirmed: 'copyFailedUnconfirmed',
  deleted: 'copyFailedDeleted',
  changed: 'copyFailedChanged',
  'read-only': 'copyFailedReadOnly',
  'no-notebook': 'copyFailedNoNotebook',
  'notebook-deleted': 'copyFailedNotebookDeleted',
  elsewhere: 'copyFailedElsewhere',
} as const satisfies Record<NoteCopyFailure, string>

/** The read-only look at the server's newer version, bound to the revision it read (#1113 D1). */
type NewerView =
  | { kind: 'closed' }
  | { kind: 'loading' }
  | { kind: 'shown'; title: string; content: string; revision: string | null }
  | { kind: 'message'; reason: 'same' | 'deleted' | 'offline' | 'unreadable' | 'unknown' }

const NEWER_MESSAGE_KEY = {
  same: 'newerVersionSame',
  deleted: 'newerVersionDeleted',
  offline: 'newerVersionOffline',
  unreadable: 'newerVersionUnreadable',
  unknown: 'newerVersionUnknown',
} as const

const NOTICE_BUTTON_CLASS = 'touch-target rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 text-sm text-[rgb(var(--foreground))] transition-colors hover:bg-[rgb(var(--background))] focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))] disabled:cursor-not-allowed disabled:opacity-60'

/**
 * Breakpoint at which the list and the editor sit side by side. A 320 px list
 * next to the open 240 px sidebar leaves a tablet no room for the editor, so
 * while the sidebar is open the split waits for lg and md keeps one pane.
 * Class names are spelled out so Tailwind can see them.
 */
const LAYOUT = {
  md: {
    list: 'md:w-80 md:border-r md:border-[rgb(var(--border))] md:pr-4',
    listWhileOpen: 'hidden md:flex',
    detailWhileClosed: 'hidden md:flex',
    backButton: 'md:hidden',
    placeholder: 'md:flex',
  },
  lg: {
    list: 'lg:w-80 lg:border-r lg:border-[rgb(var(--border))] lg:pr-4',
    listWhileOpen: 'hidden lg:flex',
    detailWhileClosed: 'hidden lg:flex',
    backButton: 'lg:hidden',
    placeholder: 'lg:flex',
  },
} as const

/**
 * Where focus goes after the page renders: the row a note was opened from (Back), the title
 * when the list that held the row is hidden (keyboard open on a narrow layout), or a
 * neighboring row once a deleted note has left the list.
 */
type FocusRequest =
  | { kind: 'row'; id: string }
  | { kind: 'title-if-hidden'; rowId: string }
  // settled: the delete has finished; a note still shown after that was kept.
  | { kind: 'after-delete'; deletedId: string; candidates: string[]; settled?: boolean }

/** A note from a misbehaving client must not take the whole list down with it. */
function isValidDate(date: Date): boolean {
  return !Number.isNaN(date.getTime())
}

/**
 * Last-edit label for the list: the time for notes edited today, otherwise the
 * date in the user's preferred format (short month and day when following the
 * system format, with the year once it differs).
 */
function formatNoteDate(date: Date, dateFormat: DateFormat, timeFormat: TimeFormat, locale: string, now = new Date()): string {
  if (!isValidDate(date)) return ''
  if (date.toDateString() === now.toDateString()) {
    return formatLocaleTime(date, locale, { hour: 'numeric', minute: '2-digit', hour12: timeFormat !== '24h' })
  }
  const sameYear = date.getFullYear() === now.getFullYear()
  return formatDate(date, dateFormat, sameYear ? { month: 'short', day: 'numeric' } : { year: 'numeric', month: 'short', day: 'numeric' }, locale)
}

function NotebookChip({ label, color, selected, onClick }: {
  label: string
  /** Absent for the "All" chip. */
  color?: string
  selected: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      className={`inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))] ${
        selected
          ? 'border-transparent bg-[rgb(var(--primary-strong))] text-white'
          : 'border-[rgb(var(--border))] bg-[rgb(var(--surface))] text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))]'
      }`}
    >
      {color && (
        <span
          className="h-2 w-2 shrink-0 rounded-full"
          style={{ backgroundColor: selected ? 'rgba(255, 255, 255, 0.85)' : color }}
          aria-hidden="true"
        />
      )}
      {label}
    </button>
  )
}

function NoteRow({ note, notebook, selected, dateLabel, tabStop, onSelect, onFocus }: {
  note: Note
  /** Named on the row while the list spans several notebooks. */
  notebook?: Notebook
  selected: boolean
  dateLabel: string
  /** The list's one Tab stop; the arrow keys move between the other rows. */
  tabStop: boolean
  /** Receives the click, whose `detail` is 0 when the keyboard opened the note. */
  onSelect: (event: ReactMouseEvent<HTMLButtonElement>) => void
  onFocus: () => void
}) {
  const t = useTranslations('Notes')
  return (
    <button
      type="button"
      onClick={onSelect}
      onFocus={onFocus}
      tabIndex={tabStop ? 0 : -1}
      data-note-id={note.id}
      aria-current={selected ? 'true' : undefined}
      // translate="no": a browser's page translation would send the note text to its service.
      translate="no"
      className={`w-full rounded-lg border px-3 py-2.5 text-left transition-colors focus-visible:-outline-offset-2 ${
        selected
          ? 'border-emerald-500/40 bg-emerald-500/10'
          : 'border-[rgb(var(--border))] bg-[rgb(var(--surface))] hover:border-[rgb(var(--muted))]/30'
      }`}
    >
      <div className="flex items-start gap-2">
        <StickyNote className="mt-0.5 h-4 w-4 shrink-0 text-[rgb(var(--muted))]" />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline justify-between gap-2">
            <span className="min-w-0 truncate text-sm font-medium text-[rgb(var(--foreground))]">
              {note.title.trim() || t('untitled')}
            </span>
            <time dateTime={isValidDate(note.updated_at) ? note.updated_at.toISOString() : undefined} className="shrink-0 text-[11px] text-[rgb(var(--muted))]">
              {dateLabel}
            </time>
          </div>
          <span className="mt-0.5 flex items-center gap-1.5 text-xs text-[rgb(var(--muted))]">
            {notebook && (
              <>
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: notebook.color }} aria-hidden="true" />
                <span className="max-w-[45%] shrink-0 truncate">{notebook.name}</span>
                <span aria-hidden="true">·</span>
              </>
            )}
            <span className="min-w-0 truncate">{note.content.trim() || t('emptyNote')}</span>
          </span>
        </div>
      </div>
    </button>
  )
}

/**
 * A note whose closed editor is still saving, shown read-only as plain text
 * until that save ends, so a new editor starts from its result (#1113 D1).
 */
function ClosingNoteView({ note, status = 'closingSave' }: { note: Note; status?: 'closingSave' | 'reopeningHeldText' }) {
  const t = useTranslations('Notes')
  return (
    // translate="no": a browser's page translation would send the note text to its service.
    <div className="flex min-h-0 flex-1 flex-col gap-2" aria-busy="true" translate="no">
      <p className="w-full truncate border-b border-[rgb(var(--border))] pb-2 text-lg font-semibold text-[rgb(var(--foreground))]">
        {note.title.trim() || t('untitled')}
      </p>
      <span role="status" aria-live="polite" className="text-xs text-[rgb(var(--muted))]">{t(status)}</span>
      <div className="min-h-[16rem] flex-1 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-3 text-[0.9375rem] max-md:text-[1rem] [@media(pointer:coarse)]:text-[1rem] text-[rgb(var(--foreground))] opacity-60">
        {note.content}
      </div>
    </div>
  )
}

/**
 * Title input, a toolbar (notebook picker, save state, Preview toggle,
 * Delete) and a CodeMirror Markdown editor. Edits autosave after a short pause, on tab hide, and when
 * the editor unmounts (note switch or navigation). Mount with `key={note.id}`
 * so each note gets its own draft. Text whose save failed is held in the note
 * store, and the next editor of the note starts from it (#1113 D1).
 */
function NoteEditor({ note, canWrite, canCopy, notebookGone, copyTargets, moveRunning, notebooks, offlineNoticeId, autoFocusTitle = false, autoFocusPicker = false, copied = false, onDelete, onMove, onCopied }: {
  /** With the revision its text was read at; edits save only through that base (#744). */
  note: StoredNote
  canWrite: boolean
  /** Save as a copy can run: the note's own notebook takes it, or it is gone and another one can. */
  canCopy: boolean
  /** The note's notebook is no longer listed in this account (deleted elsewhere, or no longer shared). */
  notebookGone: boolean
  /** Shown, writable notebooks other than the note's own: the choices for a copy once its own is gone. */
  copyTargets: Notebook[]
  /** A move of this note is running, perhaps started from an earlier editor of it (#849). */
  moveRunning: boolean
  /** Choices for the notebook picker: the note's own plus every shown, writable notebook. */
  notebooks: Notebook[]
  /** The offline banner the picker's reason is read from while offline. */
  offlineNoticeId: string
  /** Focus the title on mount, for a note the user has just created. */
  autoFocusTitle?: boolean
  /** Focus the notebook picker on mount, for a note just moved here. */
  autoFocusPicker?: boolean
  /** The note was just made by Save as a copy here. */
  copied?: boolean
  /** Shows the Delete action when provided; the caller owns the confirmation. */
  onDelete?: () => void
  /** Moves the note to another notebook; resolves false when nothing moved. */
  onMove: (notebookId: string) => Promise<boolean>
  /** This note's text was saved as a copy with this id. */
  onCopied: (copyId: string) => void
}) {
  const t = useTranslations('Notes')
  const updateNote = useNoteStore((s) => s.updateNote)
  const saveNoteCopy = useNoteStore((s) => s.saveNoteCopy)
  const accountEpoch = useRef(getAccountEpoch()).current
  const titleRef = useRef<HTMLInputElement>(null)
  // Text an earlier editor of this note could not save, on the base it was typed on (#1113 D1).
  const [held] = useState(() => getHeldNoteDraft(note.id))
  const [title, setTitle] = useState(held?.draft.title ?? note.title)
  const [content, setContent] = useState(held?.draft.content ?? note.content)
  const [preview, setPreview] = useState(false)
  // A paste or drop the editor refused because it brought no text; the count makes a repeat read out again.
  const [refusedInput, setRefusedInput] = useState<{ kind: RefusedInput; count: number } | null>(null)
  const [saveState, setSaveState] = useState<SaveState>(
    held ? (held.failed || held.copy ? 'failed' : 'pending') : copied ? 'copied' : 'clean',
  )
  const [moving, setMoving] = useState(false)
  const [moveFailed, setMoveFailed] = useState(false)
  // The notebook chosen in the picker; nothing moves until Move is pressed, because the arrow
  // keys change a closed select at once in some browsers.
  const [moveTarget, setMoveTarget] = useState<string | null>(null)
  const pickerRef = useRef<HTMLSelectElement>(null)
  const editorHintId = useId()
  // A move pressed from Move that did not happen returns focus to the picker once it is enabled again.
  const [refocusPicker, setRefocusPicker] = useState(false)
  // Whether "Saved" is worth announcing: only for a save that ends a failed state.
  const failedBeforeRef = useRef(false)
  const [announceSaved, setAnnounceSaved] = useState(false)
  // Announcements start empty, so text the editor opens with is read out once it fills in.
  const [announcing, setAnnouncing] = useState(false)
  // Why the server refused this text, while it is unsaved (#1113 D1).
  const [refusal, setRefusal] = useState<NoteRefusal | null>(
    held && isNoteRefusal(held.failed) ? held.failed : null,
  )
  const [copy, setCopy] = useState<'idle' | 'running' | NoteCopyFailure>(held?.copy ?? 'idle')
  // A copy started from the failed-save notice, which never offers Show newer version: no one else changed the note.
  const [copyFromFailedSave, setCopyFromFailedSave] = useState(false)
  const [newer, setNewer] = useState<NewerView>({ kind: 'closed' })
  // The copy cannot go into the note's own notebook, which is gone or was found deleted: the
  // user chooses another one, which may be shared with other people. Nothing is preselected.
  const needsCopyTarget = notebookGone || refusal === 'notebook-deleted' || copy === 'notebook-deleted'
  // An earlier copy of this text may be in another notebook, one the user picked before a
  // reload: the user picks again, that notebook or none.
  const picksCopyTarget = needsCopyTarget || copy === 'elsewhere'
  const [copyTarget, setCopyTarget] = useState('')
  const chosenCopyTarget = copyTargets.some((notebook) => notebook.id === copyTarget) ? copyTarget : ''
  // With no notebook that can take the copy, the notice says how to get one rather than
  // pointing at an empty menu.
  const unavailableKey = copyTargets.length === 0 ? 'notebookUnavailableNoTarget' : 'notebookUnavailable'
  // Where an earlier copy of this text may already be, when the copy was refused for that.
  const notebookLists = useNotebookStore((s) => s.lists)
  const earlierCopyNotebook = copy === 'elsewhere' ? notebookLists.find((notebook) => notebook.id === getNoteCopyNotebook(note.id)) : undefined
  // Moves on when the draft is typed back to the saved text with no save running, or when a
  // save that was not accepted ends with it there, so a refreshed note is adopted then.
  const [cleanGen, setCleanGen] = useState(0)
  // A move recreates the note in the other notebook, which needs a connection. The reason is
  // offered only where the picker would otherwise work; read-only, one-notebook and moving pickers keep their own state.
  const isOnline = useSyncStore((s) => s.isOnline)
  const moveNeedsConnection = !isOnline && canWrite && notebooks.length >= 2 && !moving && !moveRunning && copy !== 'running'
  // Latest typed values, and the last values the store accepted. While they
  // differ the draft is unsaved and a refresh of this note must not clobber it.
  const draftRef = useRef<Draft>(held?.draft ?? { title: note.title, content: note.content })
  const savedRef = useRef<Draft>(held ? { title: held.base.title, content: held.base.content } : { title: note.title, content: note.content })
  // The editing lineage (#744): the text drafts are typed on, with the revision it
  // was read at. Only this lineage's own accepted saves advance it; adopting a
  // refreshed note starts a new lineage.
  const lineageRef = useRef<{ base: SealedEditingBase }>({
    base: held?.base ?? { title: note.title, content: note.content, revision: note.revision },
  })
  const unmountedRef = useRef(false)
  // This editor closed with a save still running; the note opens read-only until it ends.
  const closingRef = useRef(false)
  // A copy of this text is running; the store holds the text meanwhile, and nothing saves.
  const copyingRef = useRef(held?.copy === 'running')
  // The text now lives in its copy: this editor saves and holds nothing more.
  const handedOffRef = useRef(false)
  const newerRequestRef = useRef<object | null>(null)
  // Moves on whenever the editor enters or leaves a clean period, and on adoption.
  const periodGenRef = useRef(0)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const saveChainRef = useRef<Promise<void>>(Promise.resolve())
  const inFlightRef = useRef(0)
  // The last draft handed to the save chain while saves run; null when it is idle.
  const queuedRef = useRef<Draft | null>(null)

  // Text reopened from its held record has only its base's digest: it never counts as typed back.
  const isDirty = () => (
    lineageRef.current.base.digestOnly !== undefined
    || draftRef.current.title !== savedRef.current.title || draftRef.current.content !== savedRef.current.content
  )

  const flush = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    if (!isCurrentAccountEpoch(accountEpoch)) return
    if (copyingRef.current || handedOffRef.current) return
    const draft = draftRef.current
    const matches = (other: Draft) => draft.title === other.title && draft.content === other.content
    // Text typed back to the saved version while other text is queued still needs its own save.
    // Reopened text with a digest-only base is never clean (isDirty).
    if (!isDirty() && (!queuedRef.current || matches(queuedRef.current))) return
    // Captured now, before the chain: the text, the lineage it was typed on and any obligation.
    const lineage = lineageRef.current
    const obligation = getNoteObligation(note.id)
    let refusedWith: NoteRefusal | undefined
    queuedRef.current = draft
    inFlightRef.current += 1
    setSaveState('saving')
    const settle = (saved: boolean) => {
      inFlightRef.current -= 1
      if (inFlightRef.current > 0) return
      queuedRef.current = null
      // While a copy runs, or once it has the text, the store's record is the copy's.
      if (isCurrentAccountEpoch(accountEpoch) && !copyingRef.current && !handedOffRef.current) {
        // The text of a failed save outlives this editor; an accepted one needs no holding.
        if (saved) {
          releaseHeldNoteDraft(note.id)
        } else if (isDirty()) {
          // A failed copy's reason stays with the text: its unconfirmed attempt is still kept.
          const earlierCopy = getHeldNoteDraft(note.id)?.copy
          holdNoteDraft(note.id, {
            draft: draftRef.current,
            base: lineageRef.current.base,
            failed: refusedWith ?? 'error',
            copy: earlierCopy === 'running' ? undefined : earlierCopy,
          })
        }
      }
      if (closingRef.current) {
        closingRef.current = false
        endClosingNoteSave(note.id)
      }
      noteEditorStateChanged()
      if (unmountedRef.current) return
      // A draft typed back to the saved text while this save ran leaves nothing unsaved or refused.
      const clean = !isDirty()
      setSaveState(saved ? (clean ? 'saved' : 'pending') : clean ? 'clean' : 'failed')
      if (saved) {
        setRefusal(null)
        setCopy((state) => (state === 'running' ? state : 'idle'))
        newerRequestRef.current = null
        setNewer({ kind: 'closed' })
      } else if (refusedWith && !clean) {
        setRefusal(refusedWith)
      }
      // After a save that was not accepted (refused or failed) the row may be newer than the
      // base; the adoption effect checks it again. Not after an accepted one: a row a sync read
      // before that save landed may be older.
      if (clean && !saved) setCleanGen((gen) => gen + 1)
    }
    // Serialize saves so two flushes never race on the same Etebase item.
    saveChainRef.current = saveChainRef.current
      .then(async () => {
        if (!isCurrentAccountEpoch(accountEpoch)) return false
        let savedRevision: string | null = null
        const saved = await updateNote(note.id, draft, {
          base: lineage.base,
          obligation,
          onSaved: (etag) => { savedRevision = etag },
          onRefused: (reason) => { refusedWith = reason ?? 'unproved' },
        })
        if (saved && isCurrentAccountEpoch(accountEpoch)) {
          // An accepted save advances only its own lineage; a queued one has no known revision.
          lineage.base = { ...draft, revision: savedRevision }
          if (lineageRef.current === lineage) savedRef.current = draft
        }
        return saved
      })
      .then(settle)
      .catch(() => settle(false))
  }, [accountEpoch, note.id, updateNote])

  const schedule = useCallback((patch: Partial<Draft>) => {
    const wasDirty = isDirty()
    draftRef.current = { ...draftRef.current, ...patch }
    if (wasDirty !== isDirty()) {
      periodGenRef.current += 1
      // T2: a note leaving its clean period reads its custody afresh.
      if (!wasDirty) void observeNoteCustody(note.id)
    }
    // Typing back to the saved text leaves nothing to hold or refuse; a newer
    // version the row already shows is adopted as any refresh would be.
    if (!isDirty()) {
      releaseHeldNoteDraft(note.id)
      setRefusal(null)
      setCopy((state) => (state === 'running' ? state : 'idle'))
      if (wasDirty) {
        newerRequestRef.current = null
        setNewer({ kind: 'closed' })
        // While a save runs the record may be that save's own text. An end that was not
        // accepted checks the row again; after an accepted one this draft is unsaved and saves.
        if (inFlightRef.current === 0) setCleanGen((gen) => gen + 1)
      }
    }
    setMoveFailed(false)
    if (inFlightRef.current === 0) setSaveState('pending')
    noteEditorStateChanged()
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(flush, SAVE_DEBOUNCE_MS)
  }, [flush, note.id])

  // Releases the note's obligation only with the chain idle, a fresh live proof of
  // this lineage's base, and the same clean period and obligation throughout.
  const releaseIfProved = useCallback(async () => {
    const obligation = getNoteObligation(note.id)
    if (!obligation) return
    await saveChainRef.current
    const periodGen = periodGenRef.current
    const lineage = lineageRef.current
    if (inFlightRef.current > 0 || isDirty()) return
    if (!await proveNoteBase(note.id, lineage.base) || !isCurrentAccountEpoch(accountEpoch)) return
    if (periodGenRef.current !== periodGen || lineageRef.current !== lineage || inFlightRef.current > 0 || isDirty()) return
    releaseNoteObligation(note.id, obligation)
  }, [accountEpoch, note.id])

  // Adopt refreshed store values (sync from another device) unless a draft is unsaved or a
  // save is running. Until the save ends the store can hold that save's own record, and text
  // typed back to the saved version would look clean and take it; the end of a save that
  // was not accepted checks the row again (cleanGen).
  // A different revision is a different base even when the text is the same.
  // A layout effect: its updates render synchronously, and React runs the editor's effects at
  // the end of that commit, so the new base, the page's text and the editor's document change in
  // one browser task and no key lands on the older text in between. As a passive effect the text
  // followed a task later; a deferred copy of the note between the store and here would do the same.
  useLayoutEffect(() => {
    if (isDirty() || inFlightRef.current > 0) return
    const base = lineageRef.current.base
    if (base.title === note.title && base.content === note.content && base.revision === note.revision) return
    lineageRef.current = { base: { title: note.title, content: note.content, revision: note.revision } }
    periodGenRef.current += 1
    setTitle(note.title)
    setContent(note.content)
    draftRef.current = { title: note.title, content: note.content }
    savedRef.current = draftRef.current
    setRefusal(null)
    void releaseIfProved()
  }, [note.title, note.content, note.revision, releaseIfProved, cleanGen])

  // The newer-version view shows one revision: once the note moves past both it and
  // this editor's base, the view closes rather than show an outdated version.
  useEffect(() => {
    const revision = note.revision
    if (!revision || revision === lineageRef.current.base.revision) return
    setNewer((view) => (view.kind === 'shown' && view.revision !== revision ? { kind: 'closed' } : view))
  }, [note.revision])

  // Text carried to a new copy, or held after an error that was not a refusal, saves
  // again once it opens; refused text waits for an edit or Save as a copy.
  useEffect(() => {
    if (held && !held.copy && !isNoteRefusal(held.failed)) schedule({})
  }, [held, schedule])

  // The latest callback, so following a copy does not restart on every render.
  const onCopiedRef = useRef(onCopied)
  useEffect(() => {
    onCopiedRef.current = onCopied
  }, [onCopied])

  const followCopy = useCallback(async (running: Promise<NoteCopyResult>) => {
    const result = await running
    if (result.kind === 'stale' || !isCurrentAccountEpoch(accountEpoch)) return
    copyingRef.current = false
    if (result.kind === 'copied') {
      // The text now lives in the copy; closing this editor saves nothing more.
      handedOffRef.current = true
      draftRef.current = savedRef.current
      noteEditorStateChanged()
      if (!unmountedRef.current) onCopiedRef.current(result.id)
      return
    }
    if (!unmountedRef.current) setCopy(result.reason)
  }, [accountEpoch])

  // An editor opened while its note's copy runs follows that copy.
  useEffect(() => {
    if (held?.copy !== 'running') return
    const running = getNoteCopyInFlight(note.id)
    if (running) {
      void followCopy(running)
    } else {
      copyingRef.current = false
      setCopy('unconfirmed')
    }
  }, [held, followCopy, note.id])

  // One copy per click at most: the flag, and the store's own in-flight copy.
  const handleSaveCopy = () => {
    if (copyingRef.current || handedOffRef.current || !isCurrentAccountEpoch(accountEpoch)) return
    if (picksCopyTarget && !chosenCopyTarget) return
    // A save still running may be accepted; its result decides whether a copy is needed.
    if (inFlightRef.current > 0) return
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    copyingRef.current = true
    if (refusal === null && copy === 'idle' && !needsCopyTarget) setCopyFromFailedSave(true)
    setCopy('running')
    void followCopy(saveNoteCopy(note.id, {
      draft: draftRef.current,
      base: lineageRef.current.base,
      failed: refusal ?? 'error',
    }, picksCopyTarget ? chosenCopyTarget : undefined))
  }

  const toggleNewer = async () => {
    if (newer.kind !== 'closed') {
      newerRequestRef.current = null
      setNewer({ kind: 'closed' })
      return
    }
    const request = {}
    newerRequestRef.current = request
    setNewer({ kind: 'loading' })
    const read = await readNewerNoteVersion(note.id)
    if (newerRequestRef.current !== request || unmountedRef.current || !isCurrentAccountEpoch(accountEpoch)) return
    if (read.kind !== 'note') {
      setNewer({ kind: 'message', reason: read.kind })
    } else if (read.revision && read.revision === lineageRef.current.base.revision) {
      // A refusal that proved nothing: the server has exactly the text this one started from.
      setNewer({ kind: 'message', reason: 'same' })
    } else {
      setNewer({ kind: 'shown', title: read.title, content: read.content, revision: read.revision })
    }
  }

  // T2: a note opened while custody is outstanding is obliged.
  useEffect(() => {
    void observeNoteCustody(note.id)
  }, [note.id])

  useEffect(() => {
    unmountedRef.current = false
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flush()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      unmountedRef.current = true
      flush()
      // Until this last save ends, the note opens read-only, so no new editor starts on
      // text the save may still roll back (#1113 D1). Decided a microtask later: a Strict
      // Mode replay remounts this same editor synchronously, and must not count as closing.
      queueMicrotask(() => {
        if (!unmountedRef.current || inFlightRef.current === 0 || closingRef.current) return
        // An account reset in between leaves nothing of this account to wait for.
        if (!isCurrentAccountEpoch(accountEpoch)) return
        closingRef.current = true
        beginClosingNoteSave(note.id)
      })
    }
  }, [accountEpoch, flush, note.id])

  // Declared after the flush effect, so an unmount captures and flushes its draft
  // before this registration goes; it removes only its own registration.
  useEffect(() => registerNoteEditor(note.id, {
    periodGen: () => periodGenRef.current,
    isClean: () => !isDirty(),
    chainIdle: () => inFlightRef.current === 0,
    base: () => lineageRef.current.base,
    draft: () => draftRef.current,
    flushAndWait: async () => {
      flush()
      await saveChainRef.current
    },
  }), [flush, note.id])

  // A new note arrives with a default title; select it so typing replaces it.
  useEffect(() => {
    if (!autoFocusTitle) return
    titleRef.current?.focus()
    titleRef.current?.select()
  }, [autoFocusTitle])

  // After a move the note opens under its new id with focus where the move was made, unless
  // the user has put focus somewhere else while the move ran.
  useEffect(() => {
    if (!autoFocusPicker) return
    const active = document.activeElement
    if (active !== null && active !== document.body) return
    pickerRef.current?.focus()
  }, [autoFocusPicker])

  const pickerDisabled = !canWrite || moving || moveRunning || copy === 'running' || notebooks.length < 2 || !isOnline
  const editorReadOnly = !canWrite || moving || moveRunning || copy === 'running'
  // A move that did not happen keeps this editor, so focus goes back to the picker once the
  // move has ended, unless the user has put it somewhere else meanwhile. A picker that cannot
  // take focus (offline) hands it to the title.
  useEffect(() => {
    if (!refocusPicker || moving || moveRunning) return
    setRefocusPicker(false)
    const active = document.activeElement
    if (active !== null && active !== document.body && active !== pickerRef.current) return
    if (pickerDisabled) titleRef.current?.focus()
    else pickerRef.current?.focus()
  }, [refocusPicker, moving, moveRunning, pickerDisabled])

  // Only failure, a copy and the save that ends a failure are announced; typing, saving and
  // an ordinary save are shown but not read out (WCAG 4.1.3 without the noise).
  useEffect(() => {
    if (saveState === 'failed') {
      failedBeforeRef.current = true
      setAnnounceSaved(false)
    } else if (saveState === 'saved') {
      if (failedBeforeRef.current) setAnnounceSaved(true)
      failedBeforeRef.current = false
    } else {
      if (saveState === 'clean') failedBeforeRef.current = false
      setAnnounceSaved(false)
    }
  }, [saveState])

  useEffect(() => {
    setAnnouncing(true)
  }, [])

  // A move recreates the note as a new item in the target notebook, so any
  // pending draft is saved under the current item first.
  const handleMove = async (notebookId: string) => {
    if (notebookId === note.notebookId) return
    setMoving(true)
    setMoveFailed(false)
    try {
      flush()
      await saveChainRef.current
      if (!(await onMove(notebookId)) && !unmountedRef.current) {
        setMoveFailed(true)
        setRefocusPicker(true)
      }
    } finally {
      setMoving(false)
    }
  }

  // A choice that is the note's own notebook, or no longer offered, is no choice.
  const pendingTarget = moveTarget !== null && moveTarget !== note.notebookId && notebooks.some((notebook) => notebook.id === moveTarget)
    ? moveTarget
    : null

  const confirmMove = () => {
    if (pendingTarget === null || pickerDisabled) return
    setMoveTarget(null)
    // Move is about to go away; focus waits on the picker for the result.
    pickerRef.current?.focus()
    void handleMove(pendingTarget)
  }

  const saveAnnouncement = !announcing
    ? ''
    : moveFailed
      ? t('moveFailed')
      : saveState === 'failed'
        ? t('saveStateFailed')
        : saveState === 'copied'
          ? t('saveStateCopied')
          : saveState === 'saved' && announceSaved
            ? t('saveStateSaved')
            : ''

  const currentNotebook = notebooks.find((notebook) => notebook.id === note.notebookId)
  // Text that could not be saved because the note's notebook left this account's list: the
  // editor is read-only, and Save as a copy puts the text in another notebook.
  const unsavedInGoneNotebook = notebookGone && saveState === 'failed'
  // A WebKit tab can delete the browser storage that holds this text after seven days of Safari use.
  const storageWarning = useWebKitStorageCap() && saveState === 'failed'

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <input
        ref={titleRef}
        type="text"
        value={title}
        onChange={(e) => {
          setTitle(e.target.value)
          schedule({ title: e.target.value })
        }}
        placeholder={t('titlePlaceholder')}
        aria-label={t('titleLabel')}
        readOnly={!canWrite || moving || moveRunning || copy === 'running'}
        // Browser spellcheck and writing suggestions can send text to third-party
        // services; the body editor disables them too.
        spellCheck={false}
        autoComplete="off"
        data-gramm="false"
        data-note-title
        className={`w-full border-b border-[rgb(var(--border))] bg-transparent pb-2 text-lg font-semibold text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] ${!canWrite ? 'opacity-60' : ''}`}
      />
      {/* Wraps when the column is narrow, so the buttons drop below the picker instead of overlapping it. */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <div
          className="flex min-w-0 flex-1 basis-56 items-center gap-2"
          // Focus leaving the picker and Move drops the choice. A blur with no new focus
          // (a click on a button that takes no focus, as in Safari) keeps it, so Move still works.
          onBlur={(event) => {
            const next = event.relatedTarget
            if (next instanceof Node && !event.currentTarget.contains(next)) setMoveTarget(null)
          }}
        >
          {/* The picker doubles as the indicator of where the note lives. */}
          <label className="flex min-w-0 items-center gap-1.5">
            <span className="sr-only">{t('notebookLabel')}</span>
            <span
              className="h-2.5 w-2.5 shrink-0 rounded-full"
              style={{ backgroundColor: currentNotebook?.color ?? 'rgb(var(--muted))' }}
              aria-hidden="true"
            />
            <select
              ref={pickerRef}
              value={pendingTarget ?? note.notebookId ?? ''}
              onChange={(e) => setMoveTarget(e.target.value === note.notebookId ? null : e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && pendingTarget !== null) {
                  e.preventDefault()
                  setMoveTarget(null)
                }
              }}
              disabled={pickerDisabled}
              aria-describedby={moveNeedsConnection ? offlineNoticeId : undefined}
              title={moveNeedsConnection ? t('moveOffline') : undefined}
              className={`min-w-0 max-w-[11rem] rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] py-1 pl-2 pr-6 text-xs ${TOUCH_FIELD_TEXT} text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-[rgb(var(--focus-ring))] disabled:opacity-60`}
            >
              {notebooks.map((notebook) => (
                <option key={notebook.id} value={notebook.id}>{notebook.name}</option>
              ))}
            </select>
          </label>
          {pendingTarget !== null && (
            <button
              type="button"
              onClick={confirmMove}
              disabled={pickerDisabled}
              className={NOTICE_BUTTON_CLASS}
            >
              {t('moveNote')}
            </button>
          )}
          {/* Shown, not announced: the announcer below reads out only what needs attention. */}
          <span
            data-testid="note-save-state"
            className={`min-w-0 break-words text-xs ${moveFailed || saveState === 'failed' ? 'text-[rgb(var(--danger-text))]' : 'text-[rgb(var(--muted))]'}`}
          >
            {moveFailed ? t('moveFailed') : saveState === 'clean' ? '' : t(SAVE_STATE_KEY[saveState])}
          </span>
          {/* A refused save (changed elsewhere, or its notebook is gone) has its own notice. */}
          {saveState === 'failed' && !moveFailed && refusal === null && !notebookGone && (
            <ReportFailureLink code="note_save_failed" newTab />
          )}
          <span className="sr-only" aria-live="polite" aria-atomic="true" data-testid="note-save-announcement">
            {saveAnnouncement}
          </span>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {/* A toggle keeps its label; aria-pressed and the pressed style carry the state. */}
          <button
            type="button"
            onClick={() => setPreview((value) => !value)}
            aria-pressed={preview}
            aria-label={t('preview')}
            className={`touch-target gap-1.5 rounded-lg border px-3 text-sm text-[rgb(var(--foreground))] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))] ${
              preview
                ? 'border-emerald-500/40 bg-emerald-500/10'
                : 'border-[rgb(var(--border))] hover:bg-[rgb(var(--surface))]'
            }`}
          >
            <Eye className="h-4 w-4" />
            <span className="hidden sm:inline">{t('preview')}</span>
          </button>
          {onDelete && (
            <button
              type="button"
              onClick={onDelete}
              aria-label={t('deleteNote')}
              className="touch-target gap-1.5 rounded-lg px-3 text-sm text-[rgb(var(--muted))] transition-colors hover:bg-[rgb(var(--surface))] hover:text-red-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))]"
            >
              <Trash2 className="h-4 w-4" />
              <span className="hidden sm:inline">{t('delete')}</span>
            </button>
          )}
        </div>
      </div>
      <NoteContactLinks noteId={note.id} disabled={moving || moveRunning || copy === 'running'} />
      {/* Always rendered, so screen readers announce the notice when it appears. */}
      <div aria-live="polite" data-testid="note-notice">
      {(refusal || copy !== 'idle' || unsavedInGoneNotebook || storageWarning) && (
        <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-[rgb(var(--foreground))]">
          <div className="space-y-1">
            {refusal && <p>{t(refusal === 'notebook-deleted' ? unavailableKey : REFUSAL_KEY[refusal])}</p>}
            {unsavedInGoneNotebook && refusal !== 'notebook-deleted' && <p>{t(unavailableKey)}</p>}
            {copy !== 'idle' && copy !== 'running' && (
              copy === 'elsewhere' && earlierCopyNotebook
                ? <p>{t.rich(COPY_FAILURE_KEY[copy], { notebook: () => <span className="font-medium" translate="no">{earlierCopyNotebook.name}</span> })}</p>
                : <p>{t(COPY_FAILURE_KEY[copy === 'elsewhere' ? 'unconfirmed' : copy])}</p>
            )}
            {storageWarning && <p>{t('storageWarningNotSaved')}</p>}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {picksCopyTarget && (
              <label className="flex min-w-0 items-center gap-1.5">
                <span aria-hidden="true">{t('copyTargetLabel')}</span>
                <select
                  aria-label={t('copyTargetLabel')}
                  value={chosenCopyTarget}
                  onChange={(e) => setCopyTarget(e.target.value)}
                  disabled={copy === 'running' || copyTargets.length === 0}
                  className={`min-w-0 max-w-[11rem] rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] py-1 pl-2 pr-6 text-xs ${TOUCH_FIELD_TEXT} text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-[rgb(var(--focus-ring))] disabled:opacity-60`}
                >
                  <option value="">{t('copyTargetPlaceholder')}</option>
                  {/* translate="no": a browser's page translation would send the notebook names to its service. */}
                  {copyTargets.map((notebook) => (
                    <option key={notebook.id} value={notebook.id} translate="no">{notebook.name}</option>
                  ))}
                </select>
              </label>
            )}
            <button
              type="button"
              onClick={handleSaveCopy}
              disabled={!canCopy || (picksCopyTarget && !chosenCopyTarget) || copy === 'running' || saveState === 'saving' || moving || moveRunning}
              className={NOTICE_BUTTON_CLASS}
            >
              {copy === 'running' ? t('savingCopy') : t('saveAsCopy')}
            </button>
            {/* A notebook that is gone holds no newer version this account can use. */}
            {!needsCopyTarget && (refusal !== null || (copy !== 'idle' && !copyFromFailedSave)) && (
              <button
                type="button"
                onClick={() => void toggleNewer()}
                aria-expanded={newer.kind !== 'closed'}
                className={NOTICE_BUTTON_CLASS}
              >
                {newer.kind === 'closed' ? t('showNewerVersion') : t('hideNewerVersion')}
              </button>
            )}
          </div>
        </div>
      )}
      </div>
      {newer.kind !== 'closed' && (
        <section
          aria-label={t('newerVersionTitle')}
          translate="no"
          className="max-h-64 shrink-0 overflow-y-auto rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--background))] px-3 py-2 text-sm text-[rgb(var(--foreground))]"
        >
          <p className="text-xs font-medium text-[rgb(var(--muted))]">{t('newerVersionTitle')}</p>
          {newer.kind === 'loading' && <p className="mt-1 text-xs text-[rgb(var(--muted))]">{t('newerVersionLoading')}</p>}
          {newer.kind === 'message' && <p className="mt-1 text-xs">{t(NEWER_MESSAGE_KEY[newer.reason])}</p>}
          {newer.kind === 'shown' && (
            <>
              <p className="mt-1 font-semibold">{newer.title.trim() || t('untitled')}</p>
              {/* Plain text, exactly as stored, so it compares line by line with the draft. */}
              <div className="mt-1 whitespace-pre-wrap break-words">{newer.content}</div>
            </>
          )}
        </section>
      )}
      {preview && (
        // translate="no": a browser's page translation would send the note text to its service.
        <div className={PREVIEW_CLASS} data-testid="note-preview" translate="no" role="region" aria-label={t('preview')}>
          <NoteMarkdownPreview content={content} />
        </div>
      )}
      {/* Hidden rather than unmounted while previewing, so undo history and cursor survive the toggle.
          While the editor has focus, the hint says how to leave it, since Tab indents there. */}
      <div className={preview ? 'hidden' : 'group flex min-h-[16rem] flex-1 flex-col gap-1'}>
        <MarkdownEditor
          value={content}
          onChange={(next) => {
            setRefusedInput(null)
            setContent(next)
            schedule({ content: next })
          }}
          onRefusedInput={(kind) => setRefusedInput((last) => ({ kind, count: (last?.count ?? 0) + 1 }))}
          placeholder={t('bodyPlaceholder')}
          ariaLabel={t('bodyLabel')}
          readOnly={editorReadOnly}
          className={preview
            ? 'hidden'
            : `min-h-0 flex-1 overflow-hidden rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] focus-within:ring-2 focus-within:ring-[rgb(var(--focus-ring))] ${!canWrite ? 'opacity-60' : ''}`}
          ariaDescribedBy={editorReadOnly ? undefined : editorHintId}
        />
        {/* Always rendered, so screen readers announce the notice when it appears; empty, it takes back the gap. */}
        <div aria-live="polite" data-testid="note-input-notice" className="empty:-mt-1">
          {refusedInput && (
            <p key={refusedInput.count} className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-[rgb(var(--foreground))]">
              {t(refusedInput.kind === 'file' ? 'inputRefusedFile' : 'inputRefusedNoText')}
            </p>
          )}
        </div>
        {!editorReadOnly && (
          <p id={editorHintId} className="hidden text-xs text-[rgb(var(--muted))] group-focus-within:block">
            {t('editorKeyboardHint')}{' '}
            {/* Only screen reader users need the NVDA advice; the description still reads both. */}
            <span className="sr-only">{t('editorKeyboardHintNvda')}</span>
          </p>
        )}
      </div>
    </div>
  )
}

export default function NotesPage() {
  const t = useTranslations('Notes')
  const androidNotes = useTranslations('AndroidNotes')
  const enabled = useNotesEnabled()
  const fingerprint = useEtebaseStore((state) => state.accountFingerprint)
  useEffect(() => {
    if (!enabled) discardLinkedItem('notes')
  }, [enabled])
  if (!enabled) {
    return (
      <section className="mx-auto max-w-lg space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-6">
        <h2 className="text-lg font-semibold text-[rgb(var(--foreground))]">{t('disabledTitle')}</h2>
        <p className="text-sm text-[rgb(var(--muted))]">{isAndroidBundle ? androidNotes('nativeOwns') : t('disabledDescription')}</p>
        <Link href={isAndroidBundle ? androidNotesSettingsHref : '/settings/experimental'} className="inline-block text-sm text-[rgb(var(--primary-text))] underline">{t('openExperimentalSettings')}</Link>
      </section>
    )
  }
  return <NotesPageBody key={fingerprint} fingerprint={fingerprint} />
}

function NotesPageBody({ fingerprint }: { fingerprint: string | null }) {
  const t = useTranslations('Notes')
  const linksT = useTranslations('NoteContactLinks')
  const collectionsT = useTranslations('Collections')
  const canWrite = useAuthStore((s) => s.canWrite())
  const notes = useNoteStore((s) => s.notes)
  // Cached notes paint while the domain is still unknown; they replace the skeleton.
  const initializing = useDomainInitializing('notes')
  const isLoading = initializing && notes.length === 0
  const createNote = useNoteStore((s) => s.createNote)
  const deleteNote = useNoteStore((s) => s.deleteNote)
  const canWriteNote = useNoteStore((s) => s.canWriteNote)
  const isOnline = useSyncStore((s) => s.isOnline)
  const webKitStorageCap = useWebKitStorageCap()
  const notebooks = useNotebookStore((s) => s.lists)
  const activeListId = useNotebookStore((s) => s.activeListId)
  const moveNote = useNoteStore((s) => s.moveNote)
  const closingNoteIds = useNoteStore((s) => s.closingNoteIds)
  const heldTextReopen = useNoteStore((s) => s.heldTextReopen)
  const heldTextReopenGen = useNoteStore((s) => s.heldTextReopenGen)
  // A session end keeps this account's changes (#1267): no typing after it read the text it keeps.
  const editingPaused = useNoteStore((s) => s.editingPaused)
  const hasAccount = useEtebaseStore((s) => s.account !== null)
  const isSidebarExpanded = useSidebarStore((s) => s.isExpanded)
  const setSidebarExpanded = useSidebarStore((s) => s.setExpanded)
  const layout = LAYOUT[isSidebarExpanded ? 'lg' : 'md']
  const dateFormat = usePreferencesStore((s) => s.dateFormat)
  const timeFormat = usePreferencesStore((s) => s.timeFormat)
  const locale = useLocale()
  // Notes whose move is running. A move deletes the note it started from, so an
  // editor opened on such a note stays read-only until the move ends (#849).
  const [movingNoteIds, setMovingNoteIds] = useState<ReadonlySet<string>>(new Set())
  // The note just created here; its title gets focus so typing can start at once.
  const [newNoteId, setNewNoteId] = useState<string | null>(null)
  // The copy just made here by Save as a copy; its editor says so.
  const [copiedNoteId, setCopiedNoteId] = useState<string | null>(null)
  // The note just moved here; its editor focuses the notebook picker.
  const [focusPickerNoteId, setFocusPickerNoteId] = useState<string | null>(null)
  // Where focus goes once the page has rendered the result of Back, a keyboard open or a delete.
  const [focusRequest, setFocusRequest] = useState<FocusRequest | null>(null)
  // The row that holds the list's one Tab stop, once the user has moved within the list.
  const [activeRowId, setActiveRowId] = useState<string | null>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const newNoteRef = useRef<HTMLButtonElement>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const [collectionSheetOpen, setCollectionSheetOpen] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [query, setQuery] = useState('')
  // 'all', or the id of the one notebook the list is narrowed to.
  const [notebookFilter, setNotebookFilter] = useState('all')

  // Hidden notebooks filter the list, newest edits first.
  const visibleNotes = useMemo(() => {
    const hidden = new Set(notebooks.filter((notebook) => !notebook.visible).map((notebook) => notebook.id))
    return notes
      .filter((note) => !note.notebookId || !hidden.has(note.notebookId))
      .sort((a, b) => (b.updated_at.getTime() || 0) - (a.updated_at.getTime() || 0))
  }, [notes, notebooks])

  const visibleNotebooks = useMemo(() => notebooks.filter((notebook) => notebook.visible), [notebooks])
  const notebookById = useMemo(() => new Map(notebooks.map((notebook) => [notebook.id, notebook])), [notebooks])
  const filteredNotebook = notebookFilter === 'all' ? null : notebookById.get(notebookFilter) ?? null
  // Rows name their notebook only while the list mixes several.
  const showNotebookOnRows = filteredNotebook === null && visibleNotebooks.length > 1

  // The notebook filter narrows first; search then runs over already-decrypted
  // notes, so nothing about the query leaves the browser.
  const listedNotes = useMemo(() => {
    const inNotebook = filteredNotebook
      ? visibleNotes.filter((note) => note.notebookId === filteredNotebook.id)
      : visibleNotes
    // Accents, case and Unicode form are folded the same way on both sides.
    const needle = foldForSearch(query.trim())
    if (!needle) return inNotebook
    return inNotebook.filter((note) => noteMatchesFoldedQuery(note, needle))
  }, [visibleNotes, filteredNotebook, query])

  const navigableNotes = useMemo(() => visibleNotes.filter((note) => (
    note.notebookId && notebookById.get(note.notebookId)?.visible
  )), [visibleNotes, notebookById])
  const showUnavailableNote = useCallback(() => showErrorToast(linksT('openNoteFailed')), [linksT])
  const [selectedId, setSelectedId] = useLinkedItemSelection('notes', fingerprint, navigableNotes, initializing, showUnavailableNote)
  const selectedNote = visibleNotes.find((note) => note.id === selectedId) ?? null
  const canEditSelected = selectedNote !== null && canWriteNote(selectedNote) && !editingPaused
  // A note listed while its notebook is not: deleted elsewhere or no longer shared, kept
  // because it holds text that was not saved (#744).
  const notesLoaded = useEtebaseStore((s) => s.domainLoadState.notes === 'loaded')
  const selectedNotebookGone = notesLoaded && selectedNote?.notebookId !== undefined && !notebookById.has(selectedNote.notebookId)
  // Save as a copy goes to the note's own notebook while it is writable. Once that is gone or
  // found deleted, it goes to a shown, writable notebook the user chooses.
  const copyTargets = useMemo(
    () => notebooks.filter((notebook) => notebook.id !== selectedNote?.notebookId && notebook.visible && canWriteNotebook(notebook)),
    [notebooks, selectedNote?.notebookId],
  )
  const canCopySelected = canEditSelected || (selectedNotebookGone && canWrite && copyTargets.length > 0)
  // Where New note puts a note: the filtered notebook, the starred default,
  // the open note's notebook, or the first shown writable notebook by name.
  const newNoteTarget = useMemo(
    () => newNoteNotebook(notebooks, activeListId, { filterId: filteredNotebook?.id, openNotebookId: selectedNote?.notebookId }),
    [notebooks, activeListId, filteredNotebook?.id, selectedNote?.notebookId],
  )
  // One create at a time: a second click, or the empty-state action, while one runs would add a second note.
  // The ref closes the gap before the state has rendered; the state turns the buttons off meanwhile.
  const createInFlight = useRef(false)
  const [creating, setCreating] = useState(false)
  // The offline queue refuses a new note, so New note is off until there is a connection.
  const canCreateNote = canWrite && isOnline && !isLoading && newNoteTarget !== undefined && !creating
  const offlineNoticeId = useId()
  // Visible words for where New note puts a note, read out as the button's description.
  // A note cannot be created without a subscription, so no target is promised then.
  const newNoteTargetId = useId()
  const newNoteTargetText = canWrite && newNoteTarget ? t('newNoteTarget', { name: newNoteTarget.name }) : null
  const newNoteDescribedBy = [newNoteTargetText ? newNoteTargetId : null, canWrite && !isOnline ? offlineNoticeId : null].filter(Boolean).join(' ') || undefined
  // Offline is all that keeps New note off: the empty states then say so instead of inviting a note.
  const createNeedsConnection = !isOnline && canWrite && newNoteTarget !== undefined
  // The picker offers every shown writable notebook, plus the note's own so it always shows.
  const pickerNotebooks = useMemo(() => {
    const targets = notebooks.filter((notebook) => notebook.visible && canWriteNotebook(notebook))
    const own = selectedNote?.notebookId ? notebookById.get(selectedNote.notebookId) : undefined
    return own && !targets.includes(own) ? [own, ...targets] : targets
  }, [notebooks, notebookById, selectedNote?.notebookId])

  // A note whose move is running keeps its selection when the store swaps in the
  // copy, so handleMove can still follow it to the copy's id.
  useEffect(() => {
    if (selectedId && !movingNoteIds.has(selectedId) && !visibleNotes.some((note) => note.id === selectedId)) setSelectedId(null)
  }, [selectedId, setSelectedId, movingNoteIds, visibleNotes])

  // Text whose save was refused before a reload comes back from its sealed record (#1113 D1).
  useEffect(() => {
    if (hasAccount) void reopenHeldNoteText()
  }, [hasAccount])

  // A filter on a notebook that was hidden or deleted falls back to all notebooks.
  useEffect(() => {
    if (notebookFilter !== 'all' && !visibleNotebooks.some((notebook) => notebook.id === notebookFilter)) setNotebookFilter('all')
  }, [notebookFilter, visibleNotebooks])

  const handleCreate = useCallback(async () => {
    if (!newNoteTarget || !canCreateNote || createInFlight.current) return
    createInFlight.current = true
    setCreating(true)
    try {
      const created = await createNote({ notebookId: newNoteTarget.id })
      setQuery('')
      setCopiedNoteId(null)
      setNewNoteId(created.id)
      setSelectedId(created.id)
    } catch (err) {
      // Nothing was added locally. A reason the store can name is worded here; any other
      // rejection (subscription, notebook access, account change) is reported nowhere else either, as before.
      if (err instanceof NoteNotCreatedError) {
        // A queued create is not a failure, so it is a warning, not an error.
        const message = t(NOT_CREATED_KEY[err.reason])
        if (err.reason === 'queued') showWarningToast(message)
        else showErrorToast(message)
      }
    } finally {
      createInFlight.current = false
      setCreating(false)
    }
  }, [canCreateNote, createNote, newNoteTarget, setSelectedId, t])

  // The moved note is a new Etebase item, so the selection follows its new id,
  // unless another note, or none, was opened while the move ran.
  const handleMove = useCallback(async (noteId: string, notebookId: string) => {
    setMovingNoteIds((ids) => new Set(ids).add(noteId))
    try {
      const movedId = await moveNote(noteId, notebookId)
      if (movedId) {
        setFocusPickerNoteId(movedId)
        setSelectedId((current) => (current === noteId ? movedId : current))
      }
      return movedId !== null
    } finally {
      setMovingNoteIds((ids) => new Set([...ids].filter((id) => id !== noteId)))
    }
  }, [moveNote, setSelectedId])

  // The picker request is used once, when the moved note is selected and loaded, or dropped
  // when another note is open, so a later reopen of the moved note never takes focus.
  useEffect(() => {
    if (focusPickerNoteId === null) return
    if (selectedId !== focusPickerNoteId || selectedNote?.id === focusPickerNoteId) setFocusPickerNoteId(null)
  }, [focusPickerNoteId, selectedId, selectedNote])

  // The copy opens in place of its source, unless another note, or none, was opened meanwhile.
  const handleCopied = useCallback((sourceId: string, copyId: string) => {
    setNewNoteId(null)
    setCopiedNoteId(copyId)
    setSelectedId((current) => (current === sourceId ? copyId : current))
  }, [setSelectedId])

  // The list is one Tab stop: the row last moved to, else the open note, else the first row.
  const tabStopRowId = listedNotes.some((note) => note.id === activeRowId)
    ? activeRowId
    : listedNotes.some((note) => note.id === selectedId)
      ? selectedId
      : listedNotes[0]?.id ?? null

  const listedRows = () => Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('[data-note-id]') ?? [])
  const rowFor = (id: string) => listedRows().find((row) => row.dataset.noteId === id)

  // Up and Down move one row, Home and End to the ends; nothing opens until Enter or Space.
  const handleListKeyDown = (event: ReactKeyboardEvent<HTMLUListElement>) => {
    // Modified keys (Alt+Home, Ctrl+End) keep their browser meaning.
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const rows = listedRows()
    const index = rows.findIndex((row) => row === document.activeElement)
    if (index === -1) return
    const target = event.key === 'ArrowDown' ? rows[Math.min(index + 1, rows.length - 1)]
      : event.key === 'ArrowUp' ? rows[Math.max(index - 1, 0)]
        : event.key === 'Home' ? rows[0]
          : event.key === 'End' ? rows[rows.length - 1]
            : undefined
    if (!target) return
    event.preventDefault()
    target.focus()
  }

  // Resolved after the render that carries the change, so the element to focus exists and is shown.
  useEffect(() => {
    if (!focusRequest) return
    const fallback = () => {
      if (canCreateNote && newNoteRef.current) newNoteRef.current.focus()
      else headingRef.current?.focus()
    }
    if (focusRequest.kind === 'row') {
      const row = rowFor(focusRequest.id) ?? listedRows().find((candidate) => candidate.tabIndex === 0)
      if (row) row.focus()
      else fallback()
    } else if (focusRequest.kind === 'title-if-hidden') {
      const row = rowFor(focusRequest.rowId)
      // The open note hides the list on a narrow layout, which would leave focus on nothing.
      if (!row || row.getClientRects().length === 0) {
        const title = document.querySelector<HTMLInputElement>('input[data-note-title]')
        if (title) title.focus()
        else headingRef.current?.focus()
      }
    } else {
      // Until the store drops the deleted note, its editor is still here, even when a search
      // or a filter has taken its row out of the list. A finished delete that left it there
      // kept it (typed in meanwhile), and the request ends with focus untouched.
      if (visibleNotes.some((note) => note.id === focusRequest.deletedId)) {
        if (focusRequest.settled) setFocusRequest(null)
        return
      }
      // Only focus the delete left on nothing moves; focus the user has put somewhere stays.
      const active = document.activeElement
      if (active === null || active === document.body) {
        const next = focusRequest.candidates.map(rowFor).find((row) => row !== undefined)
        if (next) next.focus()
        else fallback()
      }
    }
    setFocusRequest(null)
    // rowFor and listedRows read the DOM this render produced; they need no dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRequest, listedNotes, visibleNotes, canCreateNote])

  const handleDelete = (note: Note) => {
    setConfirmDelete(false)
    const index = listedNotes.findIndex((listed) => listed.id === note.id)
    // The next row, else the previous; a note a search or filter has hidden has neither, so the
    // first row the list shows.
    const neighbors = index === -1 ? [listedNotes[0]?.id] : [listedNotes[index + 1]?.id, listedNotes[index - 1]?.id]
    const candidates = neighbors.filter((id): id is string => id !== undefined)
    const request: FocusRequest = { kind: 'after-delete', deletedId: note.id, candidates }
    setFocusRequest(request)
    // A delete that fails leaves the note, and the dialog has already returned focus to Delete.
    // One that succeeds has dropped the note from the store before it resolves; if the note
    // is still shown at the next render, the delete kept it.
    void deleteNote(note.id).then(
      (deleted) => setFocusRequest((current) => (
        current !== request ? current : deleted ? { ...request, settled: true } : null
      )),
      (error: unknown) => {
        setFocusRequest((current) => (current === request ? null : current))
        throw error
      },
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      {isAndroidBundle && fingerprint && <FirstNotebookSetup fingerprint={fingerprint} />}
      {/* Always rendered, so screen readers announce the banner when it appears. While empty it
          takes back the gap it would add above the header. */}
      <div aria-live="polite" data-testid="offline-live-region" className="empty:-mb-3">
        {!isOnline && (
          <div
            id={offlineNoticeId}
            className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-400"
          >
            <WifiOff className="h-3.5 w-3.5 shrink-0" />
            {t('offlineMessage')}
            {webKitStorageCap && ` ${t('storageWarningOffline')}`}
          </div>
        )}
      </div>

      {/* Wraps when a long notebook name under New note leaves no room beside the title. */}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="flex items-center gap-3">
          {selectedNote && (
            <button
              type="button"
              onClick={() => {
                // Back returns focus to the note's row, which this hides on a narrow layout.
                setFocusRequest({ kind: 'row', id: selectedNote.id })
                setSelectedId(null)
              }}
              aria-label={t('backToNotes')}
              className={`touch-target rounded-md text-[rgb(var(--muted))] transition-colors hover:bg-[rgb(var(--surface))] hover:text-[rgb(var(--foreground))] focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))] focus-visible:ring-offset-2 ${layout.backButton}`}
            >
              <ArrowLeft className="h-5 w-5" />
            </button>
          )}
          {/* The explicit space keeps the accessible name "Notes Experimental";
              inline text lets the label wrap under the title on narrow phones. It takes focus
              only from code, as the last place left when a row or button is gone. */}
          <h2 ref={headingRef} tabIndex={-1} className="text-lg font-semibold text-[rgb(var(--foreground))]">
            {t('title')}
            {' '}
            <span
              data-testid="notes-experimental-label"
              className="text-xs font-medium text-[rgb(var(--muted))]"
            >
              {t('experimentalWebOnly')}
            </span>
          </h2>
        </div>
        <div className="ml-auto flex max-w-full items-center gap-2">
          <button
            type="button"
            onClick={() => setCollectionSheetOpen(true)}
            aria-label={collectionsT('manageNotebooks')}
            className="touch-target rounded-md text-[rgb(var(--muted))] transition-colors hover:bg-[rgb(var(--surface))] hover:text-[rgb(var(--foreground))] focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))] focus-visible:ring-offset-2 md:hidden"
          >
            <Folder className="h-5 w-5" />
          </button>
          {/* Notebooks are managed in the sidebar; while it is collapsed this reveals it.
              Hidden below md with a variant, because touch-target also sets display
              and would override a plain `hidden`. */}
          {!isSidebarExpanded && (
            <button
              type="button"
              onClick={() => setSidebarExpanded(true)}
              aria-label={collectionsT('manageNotebooks')}
              title={collectionsT('manageNotebooks')}
              className="touch-target max-md:hidden rounded-md text-[rgb(var(--muted))] transition-colors hover:bg-[rgb(var(--surface))] hover:text-[rgb(var(--foreground))] focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))] focus-visible:ring-offset-2"
            >
              <Folder className="h-5 w-5" />
            </button>
          )}
          {/* The target sits under the button, not in its name: the name stays "New note", and the
              button's description reads the notebook (and the offline notice) out. The long name is cut
              visually; the title and the description keep all of it. */}
          <div className="flex min-w-0 flex-col items-end gap-0.5">
            <button
              type="button"
              ref={newNoteRef}
              onClick={() => void handleCreate()}
              disabled={!canCreateNote}
              aria-describedby={newNoteDescribedBy}
              title={!canWrite ? t('subscriptionRequired') : !isOnline ? t('newNoteOffline') : !newNoteTarget && !isLoading ? t('noWritableNotebook') : undefined}
              className={`flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3 py-1.5 text-sm font-medium text-white transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))] focus-visible:ring-offset-2 ${!canCreateNote ? 'cursor-not-allowed opacity-50' : 'hover:bg-emerald-800'}`}
            >
              <Plus className="h-4 w-4" />
              {t('newNote')}
            </button>
            {newNoteTargetText && (
              <span
                id={newNoteTargetId}
                data-testid="new-note-target"
                title={newNoteTargetText}
                className="max-w-[min(14rem,60vw)] truncate text-xs text-[rgb(var(--muted))]"
              >
                {newNoteTargetText}
              </span>
            )}
          </div>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 gap-4">
        <div className={`w-full shrink-0 ${layout.list} ${selectedNote ? layout.listWhileOpen : 'flex'} min-h-0 flex-col`}>
          {isLoading ? (
            <div className="space-y-2">
              {[1, 2, 3, 4].map((i) => (
                <div key={i} className="h-12 rounded-lg skeleton-shimmer" />
              ))}
            </div>
          ) : visibleNotes.length === 0 ? (
            <NotesEmptyState
              title={notes.length > 0 ? t('noVisibleNotes') : t('noNotesYet')}
              description={notes.length > 0 ? t('noVisibleNotesDescription') : createNeedsConnection ? t('emptyOfflineDescription') : t('emptyDescription')}
              actionLabel={t('newNote')}
              onAddNote={canCreateNote ? () => void handleCreate() : undefined}
            />
          ) : (
            <>
              {visibleNotebooks.length > 1 && (
                <div role="group" aria-label={t('notebookFilterLabel')} className="mb-2 flex gap-1.5 overflow-x-auto p-0.5">
                  <NotebookChip label={t('allNotebooks')} selected={notebookFilter === 'all'} onClick={() => setNotebookFilter('all')} />
                  {visibleNotebooks.map((notebook) => (
                    <NotebookChip
                      key={notebook.id}
                      label={notebook.name}
                      color={notebook.color}
                      selected={notebookFilter === notebook.id}
                      onClick={() => setNotebookFilter(notebook.id)}
                    />
                  ))}
                </div>
              )}
              <div className="relative mb-2">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[rgb(var(--muted))]" />
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t('searchPlaceholder')}
                  aria-label={t('searchLabel')}
                  spellCheck={false}
                  autoComplete="off"
                  className={`w-full rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] py-2 pl-9 pr-3 text-sm ${TOUCH_FIELD_TEXT} text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] focus:border-transparent focus:outline-none focus:ring-2 focus:ring-[rgb(var(--focus-ring))]`}
                />
              </div>
              {listedNotes.length === 0 ? (
                query.trim() ? (
                  <NotesEmptyState
                    title={t('noSearchResults')}
                    description={t('noSearchResultsDescription')}
                    actionLabel={t('newNote')}
                  />
                ) : (
                  <NotesEmptyState
                    title={t('noNotesInNotebook', { name: filteredNotebook?.name ?? '' })}
                    description={createNeedsConnection ? t('emptyOfflineDescription') : t('noNotesInNotebookDescription')}
                    actionLabel={t('newNote')}
                    onAddNote={canCreateNote ? () => void handleCreate() : undefined}
                  />
                )
              ) : (
                <div className="min-h-0 flex-1">
                  <PullToRefresh>
                    {/* role="list" keeps the list semantics that list-style: none drops in Safari. */}
                    <ul ref={listRef} role="list" className="space-y-1.5" onKeyDown={handleListKeyDown}>
                      {listedNotes.map((note) => (
                        <li key={note.id}>
                          <NoteRow
                            note={note}
                            notebook={showNotebookOnRows && note.notebookId ? notebookById.get(note.notebookId) : undefined}
                            selected={note.id === selectedId}
                            dateLabel={formatNoteDate(note.updated_at, dateFormat, timeFormat, locale)}
                            tabStop={note.id === tabStopRowId}
                            onFocus={() => setActiveRowId(note.id)}
                            onSelect={(event) => {
                              setNewNoteId(null)
                              setCopiedNoteId(null)
                              setFocusPickerNoteId(null)
                              // A keyboard open (detail 0) moves focus to the title when the list
                              // hides; a pointer open leaves focus alone, so a tap raises no keyboard.
                              if (event.detail === 0) setFocusRequest({ kind: 'title-if-hidden', rowId: note.id })
                              setSelectedId(note.id)
                            }}
                          />
                        </li>
                      ))}
                    </ul>
                  </PullToRefresh>
                </div>
              )}
            </>
          )}
        </div>

        <div className={`min-w-0 flex-1 ${selectedNote ? 'flex' : layout.detailWhileClosed} min-h-0 flex-col`}>
          {selectedNote && closingNoteIds?.includes(selectedNote.id) ? (
            <ClosingNoteView note={selectedNote} />
          ) : selectedNote && heldTextReopen === 'running' ? (
            <ClosingNoteView note={selectedNote} status="reopeningHeldText" />
          ) : selectedNote ? (
            <NoteEditor
              key={`${selectedNote.id}:${heldTextReopenGen}`}
              note={selectedNote}
              canWrite={canEditSelected}
              canCopy={canCopySelected}
              notebookGone={selectedNotebookGone}
              copyTargets={canWrite ? copyTargets : []}
              moveRunning={movingNoteIds.has(selectedNote.id)}
              notebooks={pickerNotebooks}
              offlineNoticeId={offlineNoticeId}
              autoFocusTitle={selectedNote.id === newNoteId}
              autoFocusPicker={selectedNote.id === focusPickerNoteId}
              copied={selectedNote.id === copiedNoteId}
              onDelete={canEditSelected ? () => setConfirmDelete(true) : undefined}
              onMove={(notebookId) => handleMove(selectedNote.id, notebookId)}
              onCopied={(copyId) => handleCopied(selectedNote.id, copyId)}
            />
          ) : (
            <div className={`hidden flex-1 items-center justify-center rounded-lg border border-dashed border-[rgb(var(--border))] text-sm text-[rgb(var(--muted))] ${layout.placeholder}`}>
              {t('selectNote')}
            </div>
          )}
        </div>
      </div>

      {/* In the body so it paints above the bottom nav. */}
      {confirmDelete && selectedNote && typeof document !== 'undefined' && createPortal(
        <ConfirmDialog
          title={t('deleteConfirmTitle')}
          message={t('deleteConfirmMessage', { title: selectedNote.title.trim() || t('untitled') })}
          confirmLabel={t('deleteNote')}
          cancelLabel={t('cancel')}
          // The message names the note: keep it out of a browser's page translation.
          messageTranslate="no"
          onConfirm={() => handleDelete(selectedNote)}
          onCancel={() => setConfirmDelete(false)}
        />,
        document.body,
      )}

      <MobileCollectionSheet
        type="notes"
        open={collectionSheetOpen}
        onClose={() => setCollectionSheetOpen(false)}
      />
    </div>
  )
}
