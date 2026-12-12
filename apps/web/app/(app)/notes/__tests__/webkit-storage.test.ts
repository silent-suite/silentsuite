import { describe, expect, it } from 'vitest'
import { webKitStorageCapApplies } from '../webkit-storage'

/** A stand-in for a window: only what the detector reads. */
function fakeWindow(options: { gestureEvent: boolean; standalone?: boolean }): Window {
  const win: Record<string, unknown> = { navigator: {} }
  if (options.gestureEvent) win.GestureEvent = class {}
  if (options.standalone !== undefined) (win.navigator as Record<string, unknown>).standalone = options.standalone
  return win as unknown as Window
}

describe('webKitStorageCapApplies', () => {
  it('is false with no window, as on the server render', () => {
    expect(webKitStorageCapApplies(undefined)).toBe(false)
  })

  it('is false without GestureEvent, as in Chromium, Firefox and jsdom', () => {
    expect(webKitStorageCapApplies(fakeWindow({ gestureEvent: false }))).toBe(false)
    // A property named standalone does not make a window WebKit.
    expect(webKitStorageCapApplies(fakeWindow({ gestureEvent: false, standalone: false }))).toBe(false)
  })

  it('is true in a WebKit window that has no standalone property', () => {
    expect(webKitStorageCapApplies(fakeWindow({ gestureEvent: true }))).toBe(true)
  })

  it('is true in a WebKit browser tab, where standalone is false', () => {
    expect(webKitStorageCapApplies(fakeWindow({ gestureEvent: true, standalone: false }))).toBe(true)
  })

  it('is false in a web app launched from the Home Screen', () => {
    expect(webKitStorageCapApplies(fakeWindow({ gestureEvent: true, standalone: true }))).toBe(false)
  })

  it('reads the jsdom window as not WebKit', () => {
    expect(webKitStorageCapApplies(window)).toBe(false)
  })
})
