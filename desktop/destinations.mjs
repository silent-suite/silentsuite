export const APP_SCHEME = 'silentsuite-desktop'
export const APP_ORIGIN = `${APP_SCHEME}://app`

export function isAppUrl(url) {
  return url.protocol === `${APP_SCHEME}:` && url.host === 'app' && !url.username && !url.password
}

export function browserDestination(target, { origin, docsOrigin, paths, bridgeReleaseUrl }) {
  const url = URL.parse(target)
  if (!url || url.protocol !== 'https:' || url.username || url.password) return null
  if (target === bridgeReleaseUrl) return bridgeReleaseUrl

  if (url.origin === origin) {
    const signupPath = url.pathname.startsWith('/signup/') && !/%(?:2f|5c|25)/i.test(url.pathname)
    if (!paths.includes(url.pathname) && !signupPath) return null
  } else if (url.origin !== docsOrigin) {
    return null
  }

  return url.origin + url.pathname
}
