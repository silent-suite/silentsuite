'use client'

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { OnboardingChecklistAt } from '@/app/components/OnboardingChecklist'
import { SettingsNav } from './settings-nav'

// Matches Tailwind's `lg`, where the layout shows the settings rail.
const RAIL_QUERY = '(min-width: 1024px)'

export default function SettingsPage() {
  const router = useRouter()

  // With the rail visible, the overview list adds nothing; open Account instead.
  useEffect(() => {
    if (isDesktopBundle) return
    const mq = window.matchMedia(RAIL_QUERY)
    const openDefault = () => {
      if (mq.matches) router.replace('/settings/account')
    }
    openDefault()
    mq.addEventListener('change', openDefault)
    return () => mq.removeEventListener('change', openDefault)
  }, [router])

  return (
    <div className={`max-w-2xl space-y-4${isDesktopBundle ? '' : ' lg:hidden'}`}>
      {/* The sidebar holds the checklist from md up; phones get it here. */}
      <OnboardingChecklistAt width="below-md" />
      <SettingsNav variant="overview" pathname="/settings" />
    </div>
  )
}
