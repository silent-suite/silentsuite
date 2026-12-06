import { act, render, screen } from '@testing-library/react'
import { EditorView } from '@codemirror/view'
import { insertNewlineContinueMarkup } from '@codemirror/lang-markdown'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { MarkdownEditor } from '../MarkdownEditor'

beforeAll(() => {
  // jsdom performs no layout; CodeMirror measures text through these ranges.
  const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) } as DOMRect
  const emptyRects = () => Object.assign([] as DOMRect[], { item: () => null }) as unknown as DOMRectList
  Range.prototype.getClientRects = emptyRects
  Range.prototype.getBoundingClientRect = () => rect
})

function viewOf(container: HTMLElement): EditorView {
  const view = EditorView.findFromDOM(container.querySelector('.cm-editor') as HTMLElement)
  if (!view) throw new Error('editor did not mount')
  return view
}

/**
 * Presses Ctrl with a letter the way a browser reports it: with Shift the key
 * is the uppercase letter. A lowercase key with Shift reads as the unshifted
 * shortcut, so "z" with Shift would undo instead of redo.
 */
function pressCtrl(view: EditorView, letter: string, { shift = false } = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: shift ? letter.toUpperCase() : letter,
    keyCode: letter.toUpperCase().charCodeAt(0),
    ctrlKey: true,
    shiftKey: shift,
    bubbles: true,
    cancelable: true,
  })
  act(() => {
    view.contentDOM.dispatchEvent(event)
  })
  return event
}

function select(view: EditorView, anchor: number, head = anchor) {
  act(() => {
    view.dispatch({ selection: { anchor, head } })
  })
}

function type(view: EditorView, text: string) {
  act(() => {
    view.dispatch(view.state.update(view.state.replaceSelection(text), { userEvent: 'input.type' }))
  })
}

function selectedText(view: EditorView): string {
  const { from, to } = view.state.selection.main
  return view.state.sliceDoc(from, to)
}

/** [ids, classes, types] for a single selector (no selector lists). */
function specificity(selector: string): number[] {
  const ids = selector.match(/#[\w-]+/g)?.length ?? 0
  const classes = selector.match(/\.[^\s.#>+~:[]+|\[[^\]]*\]|:(?!:)[\w-]+/g)?.length ?? 0
  const types = selector.match(/(?:^|[\s>+~])[a-zA-Z][\w-]*/g)?.length ?? 0
  return [ids, classes, types]
}

/**
 * Resolves the cascade for background colours by specificity and then source
 * order. jsdom's getComputedStyle ignores specificity, which is what this bug is about.
 */
function winningBackground(element: Element): string | undefined {
  const sheets = [...document.styleSheets, ...(document.adoptedStyleSheets ?? [])]
  let best: { rank: number[]; value: string } | undefined
  let order = 0
  for (const sheet of sheets) {
    for (const rule of [...sheet.cssRules]) {
      order += 1
      if (!('selectorText' in rule)) continue
      const style = (rule as CSSStyleRule).style
      const value = style.getPropertyValue('background-color') || style.getPropertyValue('background')
      if (!value) continue
      const important = (style.getPropertyPriority('background-color') || style.getPropertyPriority('background')) ? 1 : 0
      for (const selector of (rule as CSSStyleRule).selectorText.split(',').map((part) => part.trim())) {
        if (selector.includes('::') || !element.matches(selector)) continue
        const rank = [important, ...specificity(selector), order]
        const differing = best ? rank.findIndex((n, i) => n !== best!.rank[i]) : 0
        if (!best || rank[differing] > best.rank[differing]) best = { rank, value }
      }
    }
  }
  return best?.value
}

describe('MarkdownEditor', () => {
  it('renders the value as a labelled multiline textbox with Markdown highlighting', () => {
    const { container } = render(
      <MarkdownEditor value={'# Title\n\nSome **bold** text'} onChange={() => {}} ariaLabel="Note body" />,
    )
    const textbox = screen.getByRole('textbox', { name: 'Note body' })
    expect(textbox).toHaveAttribute('aria-multiline', 'true')
    expect(viewOf(container).state.doc.toString()).toBe('# Title\n\nSome **bold** text')
    // Highlighting wraps tokens in styled spans; plain text would render bare lines.
    expect(container.querySelector('.cm-line span')).not.toBeNull()
  })

  it('reports edits made in the document exactly, without transforming them', () => {
    const onChange = vi.fn()
    const { container } = render(<MarkdownEditor value="Hello" onChange={onChange} ariaLabel="Note body" />)

    act(() => {
      viewOf(container).dispatch({ changes: { from: 5, insert: ' <b>world</b>  ' } })
    })

    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith('Hello <b>world</b>  ')
  })

  it('adopts a new value from props without reporting it as an edit', () => {
    const onChange = vi.fn()
    const { container, rerender } = render(<MarkdownEditor value="first" onChange={onChange} ariaLabel="Note body" />)

    rerender(<MarkdownEditor value="edited elsewhere" onChange={onChange} ariaLabel="Note body" />)

    expect(viewOf(container).state.doc.toString()).toBe('edited elsewhere')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('blocks editing while read-only and re-enables it afterwards', () => {
    const { container, rerender } = render(<MarkdownEditor value="locked" onChange={() => {}} ariaLabel="Note body" readOnly />)
    const view = viewOf(container)
    expect(view.state.readOnly).toBe(true)
    expect(view.contentDOM.getAttribute('contenteditable')).toBe('false')
    expect(screen.getByRole('textbox', { name: 'Note body' })).toHaveAttribute('aria-readonly', 'true')

    rerender(<MarkdownEditor value="locked" onChange={() => {}} ariaLabel="Note body" readOnly={false} />)
    expect(view.state.readOnly).toBe(false)
    expect(view.contentDOM.getAttribute('contenteditable')).toBe('true')
    expect(screen.getByRole('textbox', { name: 'Note body' })).toHaveAttribute('aria-readonly', 'false')
  })

  it('continues a Markdown list when Enter is pressed at the end of an item', () => {
    const onChange = vi.fn()
    const { container } = render(<MarkdownEditor value="- item" onChange={onChange} ariaLabel="Note body" />)
    const view = viewOf(container)
    act(() => {
      view.dispatch({ selection: { anchor: 6 } })
      insertNewlineContinueMarkup(view)
    })
    expect(view.state.doc.toString()).toBe('- item\n- ')
    expect(onChange).toHaveBeenLastCalledWith('- item\n- ')
  })

  it('shows the placeholder for an empty document', () => {
    const { container } = render(<MarkdownEditor value="" onChange={() => {}} ariaLabel="Note body" placeholder="Write in Markdown" />)
    expect(container.querySelector('.cm-placeholder')).toHaveTextContent('Write in Markdown')
  })

  it('opens find and replace on Ctrl-f', () => {
    const { container } = render(<MarkdownEditor value="a" onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    act(() => {
      view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true }))
    })
    expect(container.querySelector('.cm-panel.cm-search')).not.toBeNull()
  })

  it('indents with Tab, but Escape then Tab leaves the document alone so focus can move on', () => {
    const { container } = render(<MarkdownEditor value="- item" onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    const press = (key: string, keyCode: number) => {
      view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key, keyCode, bubbles: true, cancelable: true }))
    }
    act(() => {
      view.dispatch({ selection: { anchor: 6 } })
      press('Tab', 9)
    })
    expect(view.state.doc.toString()).toBe('  - item')

    act(() => {
      press('Escape', 27)
      press('Tab', 9)
    })
    expect(view.state.doc.toString()).toBe('  - item')
  })

  it('sets prose in the app font, keeps code monospace, and draws its own caret', () => {
    const { container } = render(<MarkdownEditor value="`code`" onChange={() => {}} ariaLabel="Note body" />)
    const css = [...document.querySelectorAll('style')].map((style) => style.textContent ?? '').join('\n')
    expect(css).toMatch(/\.cm-scroller\s*\{[^}]*font-family:\s*inherit/)
    expect(css).toMatch(/font-family:\s*ui-monospace/)
    // drawSelection replaces the native caret, which sits above the placeholder on an empty note.
    expect(container.querySelector('.cm-cursorLayer')).not.toBeNull()
  })

  it('paints the drawn selection with the theme colour, focused or not, over the base theme', () => {
    const { container } = render(<MarkdownEditor value={'Plain **bold** `code`'} onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    // jsdom draws no selection pieces, so probe the layer CodeMirror paints them into.
    const layer = view.scrollDOM.querySelector('.cm-selectionLayer')
    if (!layer) throw new Error('selection layer missing')
    const piece = layer.appendChild(document.createElement('div'))
    piece.className = 'cm-selectionBackground'

    view.dom.classList.add('cm-focused')
    expect(winningBackground(piece)).toMatch(/16,\s*185,\s*129/)
    view.dom.classList.remove('cm-focused')
    expect(winningBackground(piece)).toMatch(/16,\s*185,\s*129/)
  })

  it('keeps the note text out of browser page translation', () => {
    const { container } = render(<MarkdownEditor value="Secret body" onChange={() => {}} ariaLabel="Note body" />)
    expect(container.firstElementChild).toHaveAttribute('translate', 'no')
    expect(container.firstElementChild).toContainElement(container.querySelector('.cm-content'))
  })

  it('keeps the same editor instance when only the class name changes', () => {
    const { container, rerender } = render(<MarkdownEditor value="kept" onChange={() => {}} ariaLabel="Note body" className="shown" />)
    const view = viewOf(container)
    act(() => {
      view.dispatch({ changes: { from: 4, insert: '!' } })
    })

    rerender(<MarkdownEditor value="kept!" onChange={() => {}} ariaLabel="Note body" className="hidden" />)

    expect(viewOf(container)).toBe(view)
    expect(container.firstElementChild).toHaveClass('hidden')
  })

  it('makes the selection italic on Ctrl-i and keeps it selected', () => {
    const onChange = vi.fn()
    const { container } = render(<MarkdownEditor value="eggs, rice and milk" onChange={onChange} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 6, 10)

    const event = pressCtrl(view, 'i')

    expect(event.defaultPrevented).toBe(true)
    expect(view.state.doc.toString()).toBe('eggs, *rice* and milk')
    expect(selectedText(view)).toBe('rice')
    expect(onChange).toHaveBeenLastCalledWith('eggs, *rice* and milk')
  })

  it('inserts an italic pair at a bare cursor on Ctrl-i instead of selecting the paragraph', () => {
    const { container } = render(<MarkdownEditor value="Groceries: eggs, rice and milk" onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 11)

    pressCtrl(view, 'i')

    expect(view.state.doc.toString()).toBe('Groceries: **eggs, rice and milk')
    expect(view.state.selection.main.empty).toBe(true)
    expect(view.state.selection.main.head).toBe(12)
    // Before, the paragraph was selected here and this keystroke replaced all of it.
    type(view, 'x')
    expect(view.state.doc.toString()).toBe('Groceries: *x*eggs, rice and milk')

    // The markup is its own undo step: the typing comes off first, then the pair.
    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('Groceries: **eggs, rice and milk')
    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('Groceries: eggs, rice and milk')
  })

  it('makes the selection bold on Ctrl-b, undone in one step, and inserts a pair at a bare cursor', () => {
    const onChange = vi.fn()
    const { container } = render(<MarkdownEditor value="Some bold text" onChange={onChange} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 5, 9)

    expect(pressCtrl(view, 'b').defaultPrevented).toBe(true)
    expect(view.state.doc.toString()).toBe('Some **bold** text')
    expect(selectedText(view)).toBe('bold')
    expect(onChange).toHaveBeenLastCalledWith('Some **bold** text')

    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('Some bold text')

    select(view, 14)
    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('Some bold text****')
    expect(view.state.selection.main.empty).toBe(true)
    expect(view.state.selection.main.head).toBe(16)
  })

  it('turns the selection into a link on Ctrl-k with "url" selected, and inserts an empty link at a bare cursor', () => {
    const onChange = vi.fn()
    const { container } = render(<MarkdownEditor value="See the docs. Link: " onChange={onChange} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 8, 12)

    expect(pressCtrl(view, 'k').defaultPrevented).toBe(true)
    expect(view.state.doc.toString()).toBe('See the [docs](url). Link: ')
    expect(selectedText(view)).toBe('url')
    type(view, 'https://example.com')
    expect(view.state.doc.toString()).toBe('See the [docs](https://example.com). Link: ')
    expect(onChange).toHaveBeenLastCalledWith('See the [docs](https://example.com). Link: ')

    select(view, view.state.doc.length)
    pressCtrl(view, 'k')
    expect(view.state.doc.toString()).toBe('See the [docs](https://example.com). Link: [](url)')
    type(view, 'text')
    expect(view.state.doc.toString()).toBe('See the [docs](https://example.com). Link: [text](url)')
  })

  it('keeps spaces and line breaks at the ends of the selection outside the markup', () => {
    const { container } = render(<MarkdownEditor value={'Some bold \ntext'} onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    // Selected from the end backwards, with the trailing space.
    select(view, 10, 5)

    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('Some **bold** \ntext')
    expect(selectedText(view)).toBe('bold')
    expect(view.state.selection.main.head).toBeLessThan(view.state.selection.main.anchor)

    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('Some bold \ntext')
    select(view, 4, 11)
    pressCtrl(view, 'k')
    expect(view.state.doc.toString()).toBe('Some [bold](url) \ntext')
    expect(selectedText(view)).toBe('url')

    // Only whitespace selected: the pair goes in front of it, as at a bare cursor.
    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('Some bold \ntext')
    select(view, 4, 5)
    pressCtrl(view, 'i')
    expect(view.state.doc.toString()).toBe('Some** bold \ntext')
    expect(view.state.selection.main.empty).toBe(true)
    expect(view.state.selection.main.head).toBe(5)
  })

  it.each([
    ['- milk', '- **milk**'],
    ['* milk', '* **milk**'],
    ['+ milk', '+ **milk**'],
    ['1. milk', '1. **milk**'],
    ['12) milk', '12) **milk**'],
    ['- [ ] milk', '- [ ] **milk**'],
    ['- [x] milk', '- [x] **milk**'],
    ['  - milk', '  - **milk**'],
    ['> milk', '> **milk**'],
    ['> > milk', '> > **milk**'],
    ['>   - milk', '>   - **milk**'],
    ['- > milk', '- > **milk**'],
    ['## milk', '## **milk**'],
    ['> ## milk', '> ## **milk**'],
    ['#milk', '**#milk**'],
    ['*milk* now', '***milk* now**'],
    ['[x] milk', '**[x] milk**'],
  ])('keeps the block marker of a whole selected line "%s" outside the bold markup', (line, expected) => {
    const { container } = render(<MarkdownEditor value={`${line}\nnext`} onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    // The whole line and its line break, as a triple click selects it.
    select(view, 0, line.length + 1)

    pressCtrl(view, 'b')

    expect(view.state.doc.toString()).toBe(`${expected}\nnext`)
  })

  it('links a whole selected heading line after its marker, and puts the pair after a selected bare marker', () => {
    const { container } = render(<MarkdownEditor value={'> ## Title\n- milk'} onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 0, 11)

    pressCtrl(view, 'k')
    expect(view.state.doc.toString()).toBe('> ## [Title](url)\n- milk')
    expect(selectedText(view)).toBe('url')

    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('> ## Title\n- milk')
    // Only "- " of the list item.
    select(view, 11, 13)
    pressCtrl(view, 'i')
    expect(view.state.doc.toString()).toBe('> ## Title\n- **milk')
    expect(view.state.selection.main.empty).toBe(true)
    expect(view.state.selection.main.head).toBe(14)
  })

  it('puts the pair after the list marker for a bare cursor or a selected space in front of it', () => {
    const { container } = render(<MarkdownEditor value="- milk" onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    // Cursor at the start of the line, before "- ".
    select(view, 0)

    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('- ****milk')
    expect(view.state.selection.main.empty).toBe(true)
    expect(view.state.selection.main.head).toBe(4)

    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('- milk')
    // Only the space after "-".
    select(view, 1, 2)
    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('- ****milk')
    expect(view.state.selection.main.empty).toBe(true)
    expect(view.state.selection.main.head).toBe(4)
  })

  it('leaves the note alone when the selected text spans more than one line', () => {
    const onChange = vi.fn()
    const value = '- milk\n- eggs\n\nAfter'
    const { container } = render(<MarkdownEditor value={value} onChange={onChange} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 2, value.length)

    for (const letter of ['b', 'i', 'k']) {
      expect(pressCtrl(view, letter).defaultPrevented).toBe(true)
    }

    expect(view.state.doc.toString()).toBe(value)
    expect(selectedText(view)).toBe('milk\n- eggs\n\nAfter')

    // Only the line breaks around the blank line.
    select(view, 13, 15)
    for (const letter of ['b', 'i', 'k']) {
      expect(pressCtrl(view, letter).defaultPrevented).toBe(true)
    }

    expect(view.state.doc.toString()).toBe(value)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('redoes on Ctrl-Shift-z as well as Ctrl-y', () => {
    const { container } = render(<MarkdownEditor value="a" onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 1)
    type(view, 'b')
    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('a')

    expect(pressCtrl(view, 'z', { shift: true }).defaultPrevented).toBe(true)
    expect(view.state.doc.toString()).toBe('ab')

    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('a')
    pressCtrl(view, 'y')
    expect(view.state.doc.toString()).toBe('ab')
  })

  it('changes nothing on Ctrl-b, Ctrl-i, Ctrl-k or Ctrl-Shift-z while read-only', () => {
    const onChange = vi.fn()
    const { container, rerender } = render(<MarkdownEditor value="abc" onChange={onChange} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 3)
    type(view, 'd')
    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('abc')
    const editsBefore = onChange.mock.calls.length

    rerender(<MarkdownEditor value="abc" onChange={onChange} ariaLabel="Note body" readOnly />)
    expect(view.state.readOnly).toBe(true)
    select(view, 0, 3)

    // A read-only editor takes no focus in a browser; here the keys reach it anyway.
    for (const letter of ['b', 'i', 'k']) {
      pressCtrl(view, letter)
    }
    pressCtrl(view, 'z', { shift: true })

    expect(view.state.doc.toString()).toBe('abc')
    expect(selectedText(view)).toBe('abc')
    expect(onChange).toHaveBeenCalledTimes(editsBefore)
  })
})
