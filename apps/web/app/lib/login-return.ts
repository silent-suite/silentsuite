import { desktopBrowserDestination, isDesktopBundle } from '@/app/lib/desktop-bundle'
import browserPaths from './desktop-browser-paths.json'
import { isAndroidAppPage, isAndroidBundle } from '@/app/lib/android-bundle'

export function safeReturnTo(raw: string | null): string {
  const fallback = isAndroidBundle ? '/calendar/' : '/calendar'
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(raw)) return fallback

  try {
    // Use an HTTPS base to validate local paths even when the shell origin is opaque to URL.
    const origin = isDesktopBundle ? browserPaths.origin : window.location.origin
    const url = new URL(raw, origin)
    if (url.origin !== origin) return fallback

    // A normalized path starting with // would become a host on the next navigation.
    if (url.pathname.startsWith('//')) return fallback

    // Never bounce back into login after a successful unlock.
    if (url.pathname === '/login' || url.pathname.startsWith('/login/')) return fallback

    if (isAndroidBundle) {
      if (!isAndroidAppPage(url.pathname)) return fallback
      // The app supplies its account binding in the native start URL fragment.
      // A login return destination only needs the page path.
      return url.pathname.replace(/\/?$/, '/')
    }

    if (isDesktopBundle && desktopBrowserDestination(url.pathname)) return '/calendar'
    return url.pathname + url.search + url.hash
  } catch {
    return fallback
  }
}
