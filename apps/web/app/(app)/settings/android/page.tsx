import { notFound } from 'next/navigation'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { AndroidSettingsControls, AndroidSettingsHeading } from './settings-controls'

export default function AndroidSettingsPage() {
  if (!isAndroidBundle) notFound()
  return (
    <section className="space-y-4">
      <AndroidSettingsHeading />
      <AndroidSettingsControls />
    </section>
  )
}
