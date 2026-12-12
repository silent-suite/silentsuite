import { fireEvent, render, screen } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'
import { getMessagesForLocale } from '@/i18n/messages'
import { CollectionListItem } from '../CollectionListItem'

// Class checks record the intended mobile hit area. They are not measured geometry.

function expectMobileSquare(element: HTMLElement) {
  expect(element.className).toContain('max-md:min-h-[44px]')
  expect(element.className).toContain('max-md:min-w-[44px]')
  expect(element.className).not.toMatch(/(^|\s)min-h-\[44px\](\s|$)/)
}

function renderItem(onDelete = vi.fn(), isAdmin?: boolean, onColorChange = vi.fn()) {
  renderWithIntl(
    <CollectionListItem
      name="Personal"
      color="#f59e0b"
      visible
      isDefault={false}
      canDelete
      isAdmin={isAdmin}
      itemLabel="notebook"
      defaultLabel="Default notebook"
      deleteLabel="Delete notebook"
      onToggleVisibility={vi.fn()}
      onRename={vi.fn()}
      onSetDefault={vi.fn()}
      onColorChange={onColorChange}
      onDelete={onDelete}
    />,
  )
  return onDelete
}

describe('CollectionListItem mobile targets', () => {
  it('uses mobile-only 44px classes on the toggle, actions button, and menu items', () => {
    renderItem()
    expectMobileSquare(screen.getByRole('button', { name: 'Hide Personal' }))
    const actions = screen.getByRole('button', { name: 'Open Personal actions' })
    expectMobileSquare(actions)
    expect(actions.parentElement?.className).toContain('w-10')
    expect(actions.parentElement?.className).toContain('max-md:w-auto')

    fireEvent.click(actions)
    for (const name of ['Rename', 'Set as default', 'Change color', 'Delete notebook']) {
      const item = screen.getByRole('menuitem', { name })
      expect(item.className).toContain('max-md:min-h-[44px]')
      expect(item.className).not.toMatch(/(^|\s)min-h-\[44px\](\s|$)/)
    }
  })

  it('focuses the actions button before calling onDelete', () => {
    const onDelete = renderItem()
    const actions = screen.getByRole('button', { name: 'Open Personal actions' })
    fireEvent.click(actions)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete notebook' }))
    expect(onDelete).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(actions)
  })

  it('disables Delete and says why when the user is not an admin of a shared collection', () => {
    const onDelete = renderItem(vi.fn(), false)
    fireEvent.click(screen.getByRole('button', { name: 'Open Personal actions' }))
    const del = screen.getByRole('menuitem', { name: 'Delete notebook' })
    expect(del).toBeDisabled()
    expect(screen.getByText('Only an admin of this shared notebook can delete it.')).toBeInTheDocument()
    fireEvent.click(del)
    expect(onDelete).not.toHaveBeenCalled()
  })

  it('uses the collection kind for the delete hints, so translations can follow its grammar', () => {
    render(
      <CollectionListItem
        name="Einkauf"
        color="#f59e0b"
        visible
        isDefault={false}
        canDelete={false}
        itemLabel="Aufgabenliste"
        kind="tasks"
        defaultLabel="Standard-Aufgabenliste"
        deleteLabel="Aufgabenliste löschen"
        onToggleVisibility={vi.fn()}
        onRename={vi.fn()}
        onSetDefault={vi.fn()}
        onColorChange={vi.fn()}
        onDelete={vi.fn()}
      />,
      {
        wrapper: ({ children }) => (
          <NextIntlClientProvider locale="de" messages={getMessagesForLocale('de')}>{children}</NextIntlClientProvider>
        ),
      },
    )
    fireEvent.click(screen.getByRole('button', { name: 'Aktionen für Einkauf öffnen' }))
    expect(screen.getByText('Erstelle vor dem Löschen eine weitere Aufgabenliste.')).toBeInTheDocument()
  })
})

describe('CollectionListItem keyboard focus', () => {
  const FOCUS_OUTLINE = 'focus-visible:outline-[rgb(var(--focus-ring))]'

  it('is one Tab stop per action: the swatch toggles, so the name button is out of the Tab order', () => {
    renderItem()
    expect(screen.getByRole('button', { name: 'Hide Personal' })).not.toHaveAttribute('tabindex')
    // The name button repeats the swatch's action; a pointer click on it still toggles.
    const name = screen.getByText('Personal').closest('button')!
    expect(name).toHaveAttribute('tabindex', '-1')

    fireEvent.click(screen.getByRole('button', { name: 'Open Personal actions' }))
    expect(screen.getByLabelText('Change Personal color')).toHaveAttribute('tabindex', '-1')
  })

  it('closes the menu when focus moves to an element outside the row', () => {
    renderWithIntl(
      <>
        <CollectionListItem
          name="Personal"
          color="#f59e0b"
          visible
          isDefault={false}
          canDelete
          itemLabel="notebook"
          defaultLabel="Default notebook"
          deleteLabel="Delete notebook"
          onToggleVisibility={vi.fn()}
          onRename={vi.fn()}
          onSetDefault={vi.fn()}
          onColorChange={vi.fn()}
          onDelete={vi.fn()}
        />
        <button type="button">Outside</button>
      </>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Open Personal actions' }))
    const rename = screen.getByRole('menuitem', { name: 'Rename' })
    // Moving within the row keeps the menu open.
    fireEvent.blur(rename, { relatedTarget: screen.getByRole('menuitem', { name: 'Set as default' }) })
    expect(screen.getByRole('menu')).toBeInTheDocument()

    fireEvent.blur(rename, { relatedTarget: screen.getByRole('button', { name: 'Outside' }) })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('keeps the menu open when the window loses focus, so a color choice still arrives', () => {
    const onColorChange = vi.fn()
    renderItem(vi.fn(), undefined, onColorChange)
    fireEvent.click(screen.getByRole('button', { name: 'Open Personal actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Change color' }))
    // The native color dialog takes focus away from the page: a blur with no new focus.
    fireEvent.blur(screen.getByRole('menuitem', { name: 'Change color' }), { relatedTarget: null })
    expect(screen.getByRole('menu')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Change Personal color'), { target: { value: '#ff0000' } })
    expect(onColorChange).toHaveBeenCalledWith('#ff0000')
  })

  it('adds no extra classes to the rename field unless the caller passes some', () => {
    renderItem()
    fireEvent.click(screen.getByRole('button', { name: 'Open Personal actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
    const input = screen.getByLabelText('Rename Personal')
    expect(input.className).toContain('text-xs')
    expect(input.className).not.toContain('text-base')
    expect(input.className).not.toContain('undefined')
    expect(input.className).not.toMatch(/\s$/)
  })

  it('draws focus in the focus-ring color on the row controls and every menu item', () => {
    renderItem()
    expect(screen.getByRole('button', { name: 'Hide Personal' }).className).toContain('focus:ring-[rgb(var(--focus-ring))]')
    const actions = screen.getByRole('button', { name: 'Open Personal actions' })
    expect(actions.className).toContain('focus:ring-[rgb(var(--focus-ring))]')

    fireEvent.click(actions)
    for (const name of ['Rename', 'Set as default', 'Change color', 'Delete notebook']) {
      const item = screen.getByRole('menuitem', { name })
      expect(item.className).toContain(FOCUS_OUTLINE)
      expect(item.className).toContain('focus-visible:-outline-offset-2')
      expect(item.className).not.toMatch(/(^|\s)focus:outline-none(\s|$)/)
    }

    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
    const input = screen.getByLabelText('Rename Personal')
    expect(input.className).toContain('focus:ring-[rgb(var(--focus-ring))]')
  })
})
