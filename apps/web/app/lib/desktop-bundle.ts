import browserPaths from './desktop-browser-paths.json'

export const isDesktopBundle = process.env.NEXT_PUBLIC_DESKTOP_BUNDLE === 'true'
export const DESKTOP_ORIGIN = 'silentsuite-desktop://app'

export function desktopBrowserDestination(href: string): string | null {
  try {
    const url = new URL(href, browserPaths.origin)
    if (url.protocol !== 'https:' || url.username || url.password) return null
    if (url.origin === browserPaths.docsOrigin) return url.origin + url.pathname
    if (url.origin !== browserPaths.origin) return null
    const path = url.pathname.endsWith('/') ? url.pathname : url.pathname + '/'
    return browserPaths.paths.includes(path) || path.startsWith('/signup/')
      ? browserPaths.origin + path
      : null
  } catch {
    return null
  }
}

/** Open only canonical public destinations, without a query string or fragment. */
export function openDesktopBrowser(href: string): boolean {
  const destination = isDesktopBundle && desktopBrowserDestination(href)
  if (!destination) return false
  window.open(destination, '_blank', 'noopener')
  return true
}
