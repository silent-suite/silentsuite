import { desktopBrowserDestination, isDesktopBundle } from '@/app/lib/desktop-bundle'
import browserPaths from './desktop-browser-paths.json'

export function safeReturnTo(raw: string | null): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(raw)) return '/calendar'

  try {
    // Use an HTTPS base to validate local paths even when the shell origin is opaque to URL.
    const origin = isDesktopBundle ? browserPaths.origin : window.location.origin
    const url = new URL(raw, origin)
    if (url.origin !== origin) return '/calendar'

    // A normalized path starting with // would become a host on the next navigation.
    if (url.pathname.startsWith('//')) return '/calendar'

    // Never bounce back into login after a successful unlock.
    if (url.pathname === '/login' || url.pathname.startsWith('/login/')) return '/calendar'

    if (isDesktopBundle && desktopBrowserDestination(url.pathname)) return '/calendar'
    return url.pathname + url.search + url.hash
  } catch {
    return '/calendar'
  }
}
