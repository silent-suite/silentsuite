import { isAndroidAppPage, isAndroidBundle } from '@/app/lib/android-bundle'

export function safeReturnTo(raw: string | null): string {
  const fallback = isAndroidBundle ? '/calendar/' : '/calendar'
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(raw)) return fallback

  try {
    const origin = window.location.origin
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

    return url.pathname + url.search + url.hash
  } catch {
    return fallback
  }
}
