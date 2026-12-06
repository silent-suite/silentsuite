'use client'

import { useEffect, useRef, useState } from 'react'
import {
  Annotation,
  Compartment,
  EditorSelection,
  EditorState,
  type Extension,
  type Line,
  type SelectionRange,
  type StateCommand,
} from '@codemirror/state'
import { EditorView, drawSelection, keymap, placeholder as placeholderExtension, type KeyBinding } from '@codemirror/view'
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  isolateHistory,
  redo,
  selectParentSyntax,
} from '@codemirror/commands'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { markdown } from '@codemirror/lang-markdown'
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search'
import { tags } from '@lezer/highlight'

interface MarkdownEditorProps {
  value: string
  onChange: (value: string) => void
  ariaLabel: string
  readOnly?: boolean
  placeholder?: string
  className?: string
}

/** Marks document replacements that come from props, so they are not reported as edits. */
const externalChange = Annotation.define<boolean>()

// Colours come from the app's theme variables so light and dark mode both work.
const editorTheme = EditorView.theme({
  '&': {
    height: '100%',
    fontSize: '0.9375rem',
    color: 'rgb(var(--foreground))',
    backgroundColor: 'rgb(var(--surface))',
  },
  '.cm-scroller': {
    // Prose is set in the app's face; code spans switch back to monospace below.
    fontFamily: 'inherit',
    lineHeight: '1.6',
    overflow: 'auto',
  },
  '.cm-content': { padding: '0.75rem' },
  '.cm-line': { padding: '0' },
  '&.cm-focused': { outline: 'none' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'rgb(var(--foreground))' },
  // The focused selector mirrors CodeMirror's base theme rule; anything less
  // specific loses to its pale light-mode colour, even in dark mode.
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'rgba(16, 185, 129, 0.25)',
  },
  '.cm-selectionMatch': { backgroundColor: 'rgba(16, 185, 129, 0.15)' },
  '.cm-searchMatch': { backgroundColor: 'rgba(245, 158, 11, 0.35)' },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'rgba(245, 158, 11, 0.6)' },
  '.cm-placeholder': { color: 'rgb(var(--muted))' },
  '.cm-panels': {
    backgroundColor: 'rgb(var(--background))',
    color: 'rgb(var(--foreground))',
    borderColor: 'rgb(var(--border))',
  },
  '.cm-panel.cm-search': { padding: '0.5rem 0.75rem' },
  '.cm-panel.cm-search input, .cm-panel.cm-search button': {
    backgroundColor: 'rgb(var(--surface))',
    color: 'rgb(var(--foreground))',
    border: '1px solid rgb(var(--border))',
    borderRadius: '0.375rem',
    padding: '0.125rem 0.5rem',
    margin: '0.125rem',
  },
  '.cm-panel.cm-search label': { marginRight: '0.5rem' },
})

const markdownHighlight = HighlightStyle.define([
  { tag: tags.heading, fontWeight: '600' },
  { tag: tags.heading1, fontSize: '1.25em' },
  { tag: tags.heading2, fontSize: '1.15em' },
  { tag: tags.heading3, fontSize: '1.05em' },
  { tag: tags.strong, fontWeight: '600' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: [tags.link, tags.url], color: 'rgb(16, 185, 129)', textDecoration: 'underline' },
  {
    tag: tags.monospace,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
    fontSize: '0.9em',
    backgroundColor: 'rgb(var(--background))',
    borderRadius: '0.25rem',
  },
  { tag: tags.quote, color: 'rgb(var(--muted))', fontStyle: 'italic' },
  { tag: [tags.processingInstruction, tags.meta, tags.labelName, tags.contentSeparator], color: 'rgb(var(--muted))' },
])

function readOnlyExtension(readOnly: boolean): Extension {
  return [
    EditorState.readOnly.of(readOnly),
    EditorView.editable.of(!readOnly),
    EditorView.contentAttributes.of({ 'aria-readonly': readOnly ? 'true' : 'false' }),
  ]
}

function placeholderFor(text: string): Extension {
  return text ? placeholderExtension(text) : []
}

// Its own undo step: neither merged into the typing before it nor joined by
// the typing after it, so Ctrl+Z takes back the text typed into the markup first.
const formatEvent = {
  scrollIntoView: true,
  userEvent: 'input.format',
  annotations: isolateHistory.of('full'),
}

// Quote and list item markers (a list marker with an optional task box) in any
// order and indentation, then an optional heading marker. List and heading
// markers need a space after them, so "*word*" and "#tag" are text.
const blockMarker = /^(?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?:[ \t]+\[[ xX]\])?(?=[ \t])))*(?:[ \t]*#{1,6}(?=[ \t]))?[ \t]*/

function contentStart(line: Line): number {
  return line.from + (blockMarker.exec(line.text)?.[0].length ?? 0)
}

/**
 * The selected text that inline markup goes around: without whitespace at
 * either end and after the line's list, task, quote or heading marker, so a
 * whole selected line "- milk" becomes "- **milk**" and not "**- milk**", which
 * is no longer a list item, and "word " does not become "**word **", which is
 * not bold. With no text selected, an empty span at the cursor (moved past a
 * block marker). Null when the text, or a selection of only whitespace, runs
 * over more than one line: markup there would cut through list items,
 * paragraphs or code blocks.
 */
function inlineSpan(state: EditorState, range: SelectionRange): { from: number; to: number } | null {
  const text = state.sliceDoc(range.from, range.to)
  const trimmed = text.trim()
  if (!trimmed) {
    const line = state.doc.lineAt(range.from)
    if (range.to > line.to) return null
    const at = Math.max(range.from, contentStart(line))
    return { from: at, to: at }
  }
  const start = range.from + text.length - text.trimStart().length
  const end = start + trimmed.length
  const line = state.doc.lineAt(start)
  if (end > line.to) return null
  const from = Math.max(start, contentStart(line))
  // Only a block marker selected: the markup goes after it, as at a bare cursor.
  return from < end ? { from, to: end } : { from, to: from }
}

/**
 * Puts `marker` on both sides of the selected text and keeps that text
 * selected; at a bare cursor it inserts the pair and leaves the cursor
 * between them.
 */
function wrapSelection(marker: string): StateCommand {
  return ({ state, dispatch }) => {
    if (state.readOnly) return false
    const update = state.changeByRange((range) => {
      const span = inlineSpan(state, range)
      if (!span) return { range }
      const from = span.from + marker.length
      const to = span.to + marker.length
      return {
        changes: [
          { from: span.from, insert: marker },
          { from: span.to, insert: marker },
        ],
        range: range.anchor > range.head ? EditorSelection.range(to, from) : EditorSelection.range(from, to),
      }
    })
    if (update.changes.empty) return false
    dispatch(state.update(update, formatEvent))
    return true
  }
}

const linkUrlPlaceholder = 'url'

/**
 * Turns the selected text into [text](url) with "url" selected, so typing the
 * address replaces it. At a bare cursor it inserts [](url) with the cursor
 * between the brackets, ready for the link text.
 */
const insertLink: StateCommand = ({ state, dispatch }) => {
  if (state.readOnly) return false
  const update = state.changeByRange((range) => {
    const span = inlineSpan(state, range)
    if (!span) return { range }
    const text = state.sliceDoc(span.from, span.to)
    const urlStart = span.from + text.length + 3
    return {
      changes: { from: span.from, to: span.to, insert: `[${text}](${linkUrlPlaceholder})` },
      range: text
        ? EditorSelection.range(urlStart, urlStart + linkUrlPlaceholder.length)
        : EditorSelection.cursor(span.from + 1),
    }
  })
  if (update.changes.empty) return false
  dispatch(state.update(update, formatEvent))
  return true
}

/**
 * Runs ahead of CodeMirror's defaults. preventDefault also stops the
 * browser's own Ctrl+B, Ctrl+I and Ctrl+K when a command declines a
 * selection that runs over more than one line. CodeMirror binds Mod-Shift-z
 * to redo only on macOS and Linux.
 */
const notesKeymap: readonly KeyBinding[] = [
  { key: 'Mod-b', run: wrapSelection('**'), preventDefault: true },
  { key: 'Mod-i', run: wrapSelection('*'), preventDefault: true },
  { key: 'Mod-k', run: insertLink, preventDefault: true },
  { key: 'Mod-Shift-z', run: redo, preventDefault: true },
]

// CodeMirror binds Mod-i to selectParentSyntax: one press selected the whole
// paragraph, so the next key replaced it.
const baseKeymap = defaultKeymap.filter((binding) => binding.run !== selectParentSyntax)

/**
 * Plain-text Markdown editor built on CodeMirror 6: syntax highlighting, list
 * and quote continuation on Enter, Tab/Shift-Tab indentation, undo history
 * (redo on Mod-Shift-z everywhere and Ctrl-y outside macOS), find and replace
 * (Mod-f), and Mod-b, Mod-i and Mod-k for bold, italic and link markup.
 * Keyboard focus can still leave the editor through CodeMirror's tab-focus
 * mode: Escape then Tab, or Ctrl-m to toggle it.
 * Text is set in the app font and wraps to the editor width; code spans stay monospace.
 * The document is never transformed; what the user types is what gets encrypted.
 */
export function MarkdownEditor({
  value,
  onChange,
  ariaLabel,
  readOnly = false,
  placeholder = '',
  className,
}: MarkdownEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const onChangeRef = useRef(onChange)
  const initialRef = useRef({ value, ariaLabel, readOnly, placeholder })
  // Compartments let individual extensions be swapped later without rebuilding the editor.
  const [compartments] = useState(() => ({
    readOnly: new Compartment(),
    placeholder: new Compartment(),
    label: new Compartment(),
  }))

  useEffect(() => {
    onChangeRef.current = onChange
  }, [onChange])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const initial = initialRef.current
    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: initial.value,
        extensions: [
          markdown(),
          history(),
          // Draw the caret and selection here rather than with the browser's own
          // caret, which sits above the placeholder text on an empty note.
          drawSelection(),
          search({ top: true }),
          highlightSelectionMatches(),
          keymap.of([...notesKeymap, ...baseKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
          EditorView.lineWrapping,
          syntaxHighlighting(markdownHighlight),
          editorTheme,
          compartments.label.of(EditorView.contentAttributes.of({ 'aria-label': initial.ariaLabel })),
          compartments.placeholder.of(placeholderFor(initial.placeholder)),
          compartments.readOnly.of(readOnlyExtension(initial.readOnly)),
          EditorView.updateListener.of((update) => {
            if (!update.docChanged) return
            if (update.transactions.some((transaction) => transaction.annotation(externalChange))) return
            onChangeRef.current(update.state.doc.toString())
          }),
        ],
      }),
    })
    viewRef.current = view
    return () => {
      view.destroy()
      viewRef.current = null
    }
  }, [compartments])

  // A value that differs from the document came from outside (a sync refresh
  // the parent adopted); replace the document without reporting it as an edit.
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const current = view.state.doc.toString()
    if (current === value) return
    view.dispatch({
      changes: { from: 0, to: current.length, insert: value },
      annotations: externalChange.of(true),
    })
  }, [value])

  useEffect(() => {
    viewRef.current?.dispatch({ effects: compartments.readOnly.reconfigure(readOnlyExtension(readOnly)) })
  }, [readOnly, compartments])

  useEffect(() => {
    viewRef.current?.dispatch({ effects: compartments.placeholder.reconfigure(placeholderFor(placeholder)) })
  }, [placeholder, compartments])

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: compartments.label.reconfigure(EditorView.contentAttributes.of({ 'aria-label': ariaLabel })),
    })
  }, [ariaLabel, compartments])

  // translate="no": a browser's page translation would send the note text to its service.
  return <div ref={hostRef} className={className} translate="no" />
}
