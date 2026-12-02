import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { ReferralSettings } from '../referral-settings'

const state = vi.hoisted(() => ({ user: { id: 'alice' }, epoch: 1 }))
vi.mock('@/app/stores/use-auth-store', () => ({ useAuthStore: { getState: () => state } }))
vi.mock('@/app/lib/account-epoch', () => ({ getAccountEpoch: () => state.epoch }))

const code = 'ABCDEFGHIJKLMNOP'
const summary = { eligible: true, code: null, pendingCount: 2, earnedCount: 1, cap: 6 }

beforeEach(() => {
  state.user = { id: 'alice' }
  state.epoch = 1
})

it('creates only on request, retries the request, and copies a fragment link or the code', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json(summary))
    .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(Response.json({ ...summary, code }))
  vi.stubGlobal('fetch', fetcher)
  const writeText = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  render(<ReferralSettings account="alice" epoch={1} />)
  expect(await screen.findByText('2 pending · 1 earned')).toBeVisible()
  expect(fetcher.mock.calls.map(([, options]) => options.method)).toEqual(['GET'])
  fireEvent.click(screen.getByRole('button', { name: 'Get invitation code' }))
  expect(await screen.findByRole('status')).toHaveTextContent('Try again')
  fireEvent.click(screen.getByRole('button', { name: 'Get invitation code' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Copy invitation link' }))
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/invite#${code}`))
  fireEvent.click(screen.getByRole('button', { name: 'Copy code' }))
  expect(writeText).toHaveBeenLastCalledWith(code)
  expect(JSON.stringify(fetcher.mock.calls)).not.toContain(code)
  expect(JSON.stringify([localStorage, sessionStorage])).not.toContain(code)
})

it('discards a late code after the account changes', async () => {
  let reply!: (response: Response) => void
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(summary))
    .mockImplementationOnce(() => new Promise(resolve => { reply = resolve })))
  render(<ReferralSettings account="alice" epoch={1} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Get invitation code' }))
  state.user = { id: 'bob' }
  state.epoch += 1
  await act(async () => reply(Response.json({ ...summary, code })))
  expect(screen.queryByText(code)).not.toBeInTheDocument()
})

it('keeps the previous settings experience on older Billing', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })))
  const page = render(<ReferralSettings account="alice" epoch={1} />)
  await act(async () => {})
  expect(page.container).toBeEmptyDOMElement()
})
