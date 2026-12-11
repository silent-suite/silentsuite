import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import messages from '../../../messages/en.json'

// The notice reads counts and times only; the store's reads and deletes are stubbed.
const kept = vi.hoisted(() => ({
  deleteKeptChangesNow: vi.fn(async () => 1),
  refreshKeptChanges: vi.fn(async () => {}),
}))
vi.mock('@/app/lib/kept-changes', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/app/lib/kept-changes')>()
  return { ...real, deleteKeptChangesNow: kept.deleteKeptChangesNow, refreshKeptChanges: kept.refreshKeptChanges }
})

import { useKeptChangesStore } from '@/app/lib/kept-changes'
import { KeptChangesNotice } from '../KeptChangesNotice'

function renderNotice() {
  return render(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      <KeptChangesNotice />
    </NextIntlClientProvider>,
  )
}

// The provider above stands for the server's zone; the notice uses this browser's zone, which the tests set.
// Removing TZ does not bring the host zone back, so it is set back by name.
const hostZone = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone

describe('sign-in page notice for kept changes (#1267)', () => {
  beforeEach(() => {
    process.env.TZ = 'UTC'
    kept.deleteKeptChangesNow.mockReset().mockResolvedValue(1)
    kept.refreshKeptChanges.mockReset().mockResolvedValue(undefined)
    useKeptChangesStore.setState({ summary: null, unreadable: null, notKept: null })
  })
  afterEach(() => {
    cleanup()
    process.env.TZ = hostZone
  })

  it('shows nothing when no change is kept', () => {
    const { container } = renderNotice()
    expect(container).toBeEmptyDOMElement()
    expect(kept.refreshKeptChanges).toHaveBeenCalledTimes(1)
  })

  it('says when the session end could not keep note text, even with no change kept', () => {
    useKeptChangesStore.setState({ notKept: 'note-text' })
    renderNotice()
    expect(screen.getByRole('alert')).toHaveTextContent(messages.KeptChanges.noteTextNotKept)
    expect(screen.queryByTestId('kept-changes-notice')).toBeNull()
  })

  it('says when the session end deleted changes it could not keep', () => {
    useKeptChangesStore.setState({ notKept: 'changes', summary: { count: 1, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1'] } })
    renderNotice()
    expect(screen.getByRole('alert')).toHaveTextContent(messages.KeptChanges.changesNotKept)
    expect(screen.getByTestId('kept-changes-notice')).toBeInTheDocument()
  })

  it('says how many changes are kept, until when they can be sent, when they are deleted, and how to send them', () => {
    useKeptChangesStore.setState({ summary: { count: 2, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1', 'kept-2'] } })
    renderNotice()

    expect(screen.getByText('Changes kept on this device')).toBeInTheDocument()
    // The date and time are when sending stops for the earliest kept, not a deletion date: each is deleted
    // 30 days after it was kept, at the next start, and changes kept later stay longer.
    expect(screen.getByText('Your session ended before 2 changes reached the server. They are kept on this device, encrypted with your account key, and can be sent until January 6, 2027 at 12:00 PM. 30 days after it was kept, each is deleted the next time SilentSuite opens here.')).toBeInTheDocument()
    expect(screen.getByText('Sign in to the same account to send them. Signing in to another account, or signing up, deletes them.')).toBeInTheDocument()
  })

  it("shows until when they can be sent in this browser's time zone, not the server's", () => {
    process.env.TZ = 'Europe/Berlin'
    useKeptChangesStore.setState({ summary: { count: 2, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1', 'kept-2'] } })
    renderNotice()

    expect(screen.getByText(/can be sent until January 6, 2027 at 1:00 PM\./)).toBeInTheDocument()
  })

  it('Delete now asks once, then deletes the kept changes it counted', async () => {
    useKeptChangesStore.setState({ summary: { count: 1, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1'] } })
    renderNotice()

    fireEvent.click(screen.getByRole('button', { name: 'Delete now' }))
    expect(kept.deleteKeptChangesNow).not.toHaveBeenCalled()
    expect(screen.getByText("Delete 1 kept change? It hasn't reached the server and can't be recovered.")).toBeInTheDocument()

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete' })) })
    expect(kept.deleteKeptChangesNow).toHaveBeenCalledTimes(1)
    expect(kept.deleteKeptChangesNow).toHaveBeenCalledWith(['kept-1'])
  })

  it('Cancel deletes nothing', () => {
    useKeptChangesStore.setState({ summary: { count: 1, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1'] } })
    renderNotice()

    fireEvent.click(screen.getByRole('button', { name: 'Delete now' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(kept.deleteKeptChangesNow).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Delete now' })).toBeInTheDocument()
  })

  it('Delete now hands the focus to Cancel, and Cancel hands it back', () => {
    useKeptChangesStore.setState({ summary: { count: 1, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1'] } })
    renderNotice()
    screen.getByRole('button', { name: 'Delete now' }).focus()

    fireEvent.click(screen.getByRole('button', { name: 'Delete now' }))
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('button', { name: 'Delete now' })).toHaveFocus()
  })

  it('after Delete, the focus goes to the message that they were deleted', async () => {
    useKeptChangesStore.setState({ summary: { count: 1, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1'] } })
    kept.deleteKeptChangesNow.mockImplementation(async () => { useKeptChangesStore.setState({ summary: null }); return 1 })
    renderNotice()
    fireEvent.click(screen.getByRole('button', { name: 'Delete now' }))

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete' })) })

    expect(screen.queryByTestId('kept-changes-notice')).toBeNull()
    expect(screen.getByTestId('kept-changes-deleted')).toHaveTextContent(messages.KeptChanges.deleted)
    expect(screen.getByTestId('kept-changes-deleted')).toHaveFocus()
  })

  it('says nothing was deleted when a sign-in in another tab returned the kept changes first', async () => {
    useKeptChangesStore.setState({ summary: { count: 1, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1'] } })
    // That return took them to be sent: none was left to delete.
    kept.deleteKeptChangesNow.mockImplementation(async () => { useKeptChangesStore.setState({ summary: null }); return 0 })
    renderNotice()
    fireEvent.click(screen.getByRole('button', { name: 'Delete now' }))

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete' })) })

    // It says so, and takes the focus Delete had.
    expect(screen.queryByTestId('kept-changes-notice')).toBeNull()
    expect(screen.getByTestId('kept-changes-deleted')).toHaveTextContent(messages.KeptChanges.nothingDeleted)
    expect(screen.getByTestId('kept-changes-deleted')).toHaveFocus()
  })

  it('after Delete, a change kept meanwhile stays in the notice', async () => {
    useKeptChangesStore.setState({ summary: { count: 1, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1'] } })
    // A session end in another tab kept one more while this one asked: only the counted one goes.
    kept.refreshKeptChanges.mockResolvedValueOnce(undefined).mockImplementation(async () => {
      useKeptChangesStore.setState({ summary: { count: 1, keptUntil: Date.UTC(2027, 0, 7, 12), ids: ['kept-2'] } })
    })
    renderNotice()
    fireEvent.click(screen.getByRole('button', { name: 'Delete now' }))

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete' })) })

    expect(kept.deleteKeptChangesNow).toHaveBeenCalledWith(['kept-1'])
    expect(screen.getByTestId('kept-changes-deleted')).toHaveTextContent(messages.KeptChanges.deleted)
    expect(screen.getByTestId('kept-changes-notice')).toHaveTextContent('can be sent until January 7, 2027')
  })

  it('when Delete fails, the focus goes back to Delete', async () => {
    useKeptChangesStore.setState({ summary: { count: 1, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1'] } })
    kept.deleteKeptChangesNow.mockRejectedValue(new Error('synthetic storage failure'))
    renderNotice()
    fireEvent.click(screen.getByRole('button', { name: 'Delete now' }))

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete' })) })

    expect(screen.getByText(messages.KeptChanges.deleteFailed)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete' })).toHaveFocus()
  })
})
