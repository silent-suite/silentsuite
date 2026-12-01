import { createHash } from 'node:crypto'

// This document runs before the app layout or any client instrumentation.
const captureInvite = `
const code = location.hash.slice(1);
history.replaceState(null, '', '/invite');
try {
  sessionStorage.removeItem('silentsuite-signup-invite');
  if (/^[A-Z2-7]{16}$/.test(code)) {
    sessionStorage.setItem('silentsuite-signup-invite', JSON.stringify({ code, expiresAt: Date.now() + 300000 }));
  }
} catch {}
location.replace('/signup');
`
const scriptHash = createHash('sha256').update(captureInvite).digest('base64')

export function GET() {
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><title>SilentSuite invitation</title><script>${captureInvite}</script><a href="/signup">Continue to signup</a></html>`, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': `default-src 'none'; script-src 'sha256-${scriptHash}'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
    },
  })
}
