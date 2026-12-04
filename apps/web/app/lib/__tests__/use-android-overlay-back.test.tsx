import { act, renderHook, waitFor } from '@testing-library/react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { useAndroidOverlayBack } from '../use-android-overlay-back'

vi.mock('@/app/lib/android-bundle', () => ({ isAndroidBundle: true }))

it('waits for the forward popstate before removing an overlay that closed during restoration', async () => {
  const base = { page: 'tasks' }
  window.history.replaceState(base, '')
  const close = vi.fn()
  const { rerender } = renderHook(
    (open) => useAndroidOverlayBack(open, close, false),
    { initialProps: true },
  )
  await waitFor(() => expect(window.history.state.silentsuiteAndroidOverlays).toHaveLength(1))

  const traverse = window.history.go.bind(window.history)
  const go = vi.spyOn(window.history, 'go').mockImplementation((delta) => {
    if (delta !== 1) traverse(delta)
  })
  onTestFinished(() => go.mockRestore())

  window.history.back()
  await waitFor(() => expect(go).toHaveBeenCalledExactlyOnceWith(1))
  expect(window.history.state).toEqual(base)

  await act(async () => rerender(false))
  expect(go).toHaveBeenCalledExactlyOnceWith(1)

  traverse(1)
  await waitFor(() => {
    expect(go.mock.calls).toEqual([[1], [-1]])
    expect(window.history.state).toEqual(base)
  })
  expect(close).not.toHaveBeenCalled()
})
