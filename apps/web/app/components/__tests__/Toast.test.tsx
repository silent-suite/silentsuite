import { act, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, describe, expect, it } from 'vitest'
import { getMessagesForLocale } from '@/i18n/messages'
import { showErrorToast, useToastStore } from '@/app/stores/use-toast-store'
import { ToastContainer } from '../Toast'

function renderToasts(locale: 'en' | 'de') {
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
})
