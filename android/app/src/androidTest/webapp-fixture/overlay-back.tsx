import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { useAndroidOverlayBack } from '@/app/lib/use-android-overlay-back'

// Keep the editor mounted when the simulated save finishes so the test can
// verify that the next Back dismisses it through the same hook.
const fixture = {
  mount() {
    const root = document.createElement('div')
    document.body.prepend(root)
    createRoot(root).render(<Editor />)
  },
  finishSave: () => {},
}
Object.assign(window, { overlayBackFixture: fixture })

function Editor() {
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  useAndroidOverlayBack(open, () => setOpen(false), !saving)

  async function save() {
    setSaving(true)
    await new Promise<void>((resolve) => { fixture.finishSave = resolve })
    setSaving(false)
  }

  return open ? (
    <section id="fixture-editor" aria-busy={saving}>
      <input id="fixture-draft" aria-label="Task draft" defaultValue="Original title" readOnly={saving} />
      <button id="fixture-save" disabled={saving} onClick={save}>Save</button>
    </section>
  ) : (
    <button id="fixture-open" onClick={() => setOpen(true)}>Open editor</button>
  )
}
