'use client'

import dynamic from 'next/dynamic'
import { ProtectedRoute } from '@/app/components/protected-route'
import { AndroidDomainRoute, AndroidHomePolicy } from '@/app/components/android-home-policy'
import { isAndroidBundle } from '@/app/lib/android-bundle'

const AuthenticatedShell = dynamic(() => import('./authenticated-shell'), { ssr: false })

export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <ProtectedRoute>
      {isAndroidBundle
        ? (
          <AndroidHomePolicy>
            <AuthenticatedShell><AndroidDomainRoute>{children}</AndroidDomainRoute></AuthenticatedShell>
          </AndroidHomePolicy>
        )
        : <AuthenticatedShell>{children}</AuthenticatedShell>}
    </ProtectedRoute>
  )
}
