import { ETEBASE_SERVER_URL } from '@/app/lib/config'
import { isSessionIdentity, type SessionIdentity } from '@/app/lib/session-scope'

export function serverBase(serverUrl: string | null | undefined): string {
  return (serverUrl || ETEBASE_SERVER_URL).replace(/\/+$/, '')
}

/** The server's current identity for `token`, or null (older server, dead token, network). */
export async function fetchWhoami(serverUrl: string, token: string, options?: RequestInit): Promise<SessionIdentity | null> {
  try {
    const res = await fetch(`${serverBase(serverUrl)}/api/v1/authentication/whoami/`, {
      ...options,
      headers: { Authorization: 'Token ' + token },
    })
    if (!res.ok) return null
    const body: unknown = await res.json()
    return isSessionIdentity(body) ? { id: body.id, loginVersion: body.loginVersion, username: body.username } : null
  } catch {
    return null
  }
}
