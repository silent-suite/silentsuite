import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { ReportFailureLink } from '../report-failure-link'

const env = vi.hoisted(() => ({ android: false, establish: vi.fn() }))

vi.mock('@/app/lib/android-bundle', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/android-bundle')>(),
  get isAndroidBundle() { return env.android },
}))
vi.mock('@/app/lib/sync-activity', () => ({ establishReportSelection: env.establish }))

describe('ReportFailureLink', () => {
  beforeEach(() => {
    env.android = false
    env.establish.mockReset()
  })

  it('opens the report form with the code of an error screen or failed action', () => {
    renderWithIntl(<ReportFailureLink code="tasks_crashed" />)
    const link = screen.getByRole('link', { name: 'Report this problem' })
    expect(link).toHaveAttribute('href', '/settings/report?code=tasks_crashed')
    fireEvent.click(link)
    // A code link names no sync failure to attach.
    expect(env.establish).not.toHaveBeenCalled()
  })

  it('opens in a new tab beside unsaved input, with the same code in the URL', () => {
    renderWithIntl(<><ReportFailureLink code="event_save_failed" newTab /><ReportFailureLink code="app_crashed" /></>)
    const [dialog, crash] = screen.getAllByRole('link', { name: 'Report this problem' })
    expect(dialog).toHaveAttribute('href', '/settings/report?code=event_save_failed')
    expect(dialog).toHaveAttribute('target', '_blank')
    expect(dialog).toHaveAttribute('rel', 'noopener noreferrer')
    // Error screens and banners stay in the same tab.
    expect(crash).not.toHaveAttribute('target')
    expect(crash).not.toHaveAttribute('rel')
  })

  it('keeps the sync and failed-list links as they were', () => {
    renderWithIntl(<><ReportFailureLink reason="sync" /><ReportFailureLink reason="domain" domains={['calendar', 'tasks']} /></>)
    const [sync, domain] = screen.getAllByRole('link', { name: 'Report this problem' })
    expect(sync).toHaveAttribute('href', '/settings/report?reason=sync')
    expect(sync).not.toHaveAttribute('target')
    expect(domain).toHaveAttribute('href', '/settings/report?reason=domain&domains=calendar,tasks')
    fireEvent.click(domain!)
    expect(env.establish).toHaveBeenCalledWith('domain', ['calendar', 'tasks'])
  })

  it('is not shown in the Android app', () => {
    env.android = true
    renderWithIntl(<ReportFailureLink code="event_save_failed" />)
    expect(screen.queryByRole('link')).toBeNull()
  })
})
