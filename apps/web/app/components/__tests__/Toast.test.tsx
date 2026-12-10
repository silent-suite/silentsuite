import { act, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, describe, expect, it } from 'vitest'
import { getMessagesForLocale } from '@/i18n/messages'
import { showErrorToast, useToastStore } from '@/app/stores/use-toast-store'
import { ToastContainer } from '../Toast'

function renderToasts(locale: 'en' | 'de' | 'it') {
  render(
    <NextIntlClientProvider locale={locale} messages={getMessagesForLocale(locale)}>
      <ToastContainer />
    </NextIntlClientProvider>,
  )
}

describe('ToastContainer', () => {
  afterEach(() => useToastStore.setState({ toasts: [] }))

  it('shows a known store message in the active language', () => {
    renderToasts('de')
    act(() => showErrorToast('Failed to delete task. Please try again.'))
    expect(screen.getByRole('alert')).toHaveTextContent('Die Aufgabe konnte nicht gelöscht werden. Bitte versuche es erneut.')
    expect(screen.getByRole('button', { name: 'Schließen' })).toBeInTheDocument()
  })

  it('keeps the English store message in English and passes other messages through', () => {
    renderToasts('en')
    act(() => showErrorToast('Sync failed. Check your connection.'))
    act(() => showErrorToast('Server said no.'))
    act(() => showErrorToast('constructor'))
    const alerts = screen.getAllByRole('alert')
    expect(alerts[0]).toHaveTextContent('Sync failed. Check your connection.')
    expect(alerts[1]).toHaveTextContent('Server said no.')
    expect(alerts[2]).toHaveTextContent(/^constructor$/)
  })

  it('translates collection create and delete failures, including counts', () => {
    renderToasts('de')
    act(() => showErrorToast('Failed to create task list. Please try again.'))
    act(() => showErrorToast('Failed to delete address book. Please try again.'))
    act(() => showErrorToast('Deleted 2 of 5 contacts. Please try again to delete the rest.'))
    act(() => showErrorToast('Only an admin of this shared calendar can delete it.'))
    act(() => showErrorToast("This data hasn't finished loading yet. Retry sync, then try again."))
    const alerts = screen.getAllByRole('alert')
    expect(alerts[0]).toHaveTextContent('Die Aufgabenliste konnte nicht erstellt werden. Bitte versuche es erneut.')
    expect(alerts[1]).toHaveTextContent('Das Adressbuch konnte nicht gelöscht werden. Bitte versuche es erneut.')
    expect(alerts[2]).toHaveTextContent('2 von 5 Kontakten gelöscht. Versuche es erneut, um den Rest zu löschen.')
    expect(alerts[3]).toHaveTextContent('Nur Admins dieses geteilten Kalenders können ihn löschen.')
    expect(alerts[4]).toHaveTextContent('Diese Daten sind noch nicht vollständig geladen.')
  })

  it('renders collection messages in Italian and reproduces the English text exactly', () => {
    renderToasts('it')
    act(() => showErrorToast('Deleted 1 of 3 notes. Please try again to delete the rest.'))
    act(() => showErrorToast('Create another notebook before deleting this one.'))
    act(() => showErrorToast('Deleted 2 of 5 contacts. Please try again to delete the rest.'))
    const itAlerts = screen.getAllByRole('alert')
    expect(itAlerts[0]).toHaveTextContent('Eliminata 1 nota su 3. Riprova per eliminare il resto.')
    expect(itAlerts[1]).toHaveTextContent('Prima di eliminarlo, crea un altro blocco appunti.')
    expect(itAlerts[2]).toHaveTextContent('Eliminati 2 contatti su 5. Riprova per eliminare il resto.')
  })

  it('keeps English collection messages identical to the store text', () => {
    renderToasts('en')
    const messages = [
      'Failed to create calendar. Please try again.',
      'Failed to delete notebook. Please try again.',
      'Create another address book before deleting this one.',
      'Only an admin of this shared task list can delete it.',
      'Deleted 4 of 9 events. Please try again to delete the rest.',
      'Failed to delete tasks. Please try again.',
      'The Birthdays calendar is managed in Settings and can\u2019t be cleared or deleted here.',
      // Near misses stay untranslated rather than being forced into a pattern.
      'Failed to create Work calendar. Please try again.',
    ]
    for (const message of messages) act(() => showErrorToast(message))
    screen.getAllByRole('alert').forEach((alert, i) => expect(alert.textContent).toBe(messages[i]))
  })
})
