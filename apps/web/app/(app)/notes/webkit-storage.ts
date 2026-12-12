import { useSyncExternalStore } from 'react'

/** WebKit's seven-day storage cap applies here: a WebKit browser tab, not a Home Screen web app. */
export function webKitStorageCapApplies(win: Window | undefined): boolean {
  // GestureEvent is a WebKit-only interface, so this reads the engine, not the user agent
  // (iOS browsers other than Safari carry their own tokens there and still run WebKit).
  if (!win || !('GestureEvent' in win)) return false
  // Apple's property for a web app launched from the Home Screen, which has its own storage rules.
  return (win.navigator as Navigator & { standalone?: boolean }).standalone !== true
}

const subscribe = () => () => {}
const getClientSnapshot = () => webKitStorageCapApplies(typeof window === 'undefined' ? undefined : window)
const getServerSnapshot = () => false

/** True in a WebKit browser tab. False on the server render, so the first client render matches it. */
export function useWebKitStorageCap(): boolean {
  return useSyncExternalStore(subscribe, getClientSnapshot, getServerSnapshot)
}
