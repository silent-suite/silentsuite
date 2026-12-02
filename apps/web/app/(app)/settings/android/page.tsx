import { notFound } from 'next/navigation'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { AndroidSettingsControls } from './settings-controls'

export default function AndroidSettingsPage() {
  if (!isAndroidBundle) notFound()
  return (
    <section className="space-y-4">
      <h2 className="text-base font-semibold text-[rgb(var(--foreground))]">Android settings</h2>
      <AndroidSettingsControls />
    </section>
  )
}
