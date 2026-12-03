'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  ACCENT_PRESETS,
  DEFAULT_APPEARANCE,
  applyAppearance,
  readAppearance,
  saveAppearance,
  type AccentPreset,
  type Appearance,
} from '@/app/lib/appearance'

/** Each preset's mid shade, fixed so every swatch shows its own colour whatever is active. */
const SWATCHES: Record<AccentPreset, string> = {
  emerald: '#059669',
  cyan: '#0391a8',
  blue: '#4d81e3',
  violet: '#9171dd',
  pink: '#d15a8f',
  graphite: '#7a8493',
}

export function AppearanceSetting() {
  const t = useTranslations('SettingsExperimental.Appearance')
  const [appearance, setAppearance] = useState<Appearance>(DEFAULT_APPEARANCE)
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    setAppearance(readAppearance())
    setLoaded(true)
  }, [])

  const choose = (change: Partial<Appearance>) => {
    setError('')
    try {
      saveAppearance(change)
    } catch {
      setError(t('saveError'))
      return
    }
    // Read back what is stored, so a choice made meanwhile in another tab is kept.
    const next = { ...readAppearance(), ...change }
    setAppearance(next)
    applyAppearance(next)
  }

  return (
    <div className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      <p id="appearance-title" className="font-medium text-[rgb(var(--foreground))]">{t('title')}</p>
      <p id="appearance-description" className="text-sm text-[rgb(var(--muted))]">{t('description')}</p>
      <div className="space-y-1 border-t border-[rgb(var(--border))] pt-3">
        <div className="flex items-center justify-between gap-4">
          <label htmlFor="increase-contrast" className="text-sm font-medium text-[rgb(var(--foreground))]">{t('contrastLabel')}</label>
          <input
            id="increase-contrast"
            type="checkbox"
            role="switch"
            checked={appearance.increaseContrast}
            disabled={!loaded}
            onChange={() => choose({ increaseContrast: !appearance.increaseContrast })}
            aria-describedby="increase-contrast-description"
            className="h-5 w-5 shrink-0 accent-emerald-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[rgb(var(--focus-ring))]"
          />
        </div>
        <p id="increase-contrast-description" className="text-sm text-[rgb(var(--muted))]">{t('contrastDescription')}</p>
      </div>
      <div className="space-y-2 border-t border-[rgb(var(--border))] pt-3">
        <p id="accent-colour-title" className="text-sm font-medium text-[rgb(var(--foreground))]">{t('accentLabel')}</p>
        <div role="radiogroup" aria-labelledby="accent-colour-title" aria-describedby="appearance-description" className="grid gap-1 sm:grid-cols-2">
          {ACCENT_PRESETS.map((accent) => (
            <label key={accent} className="flex min-h-11 items-center gap-3 text-sm text-[rgb(var(--foreground))]">
              <input
                type="radio"
                name="accent-colour"
                value={accent}
                checked={appearance.accent === accent}
                disabled={!loaded}
                onChange={() => choose({ accent })}
                className="h-4 w-4 shrink-0 accent-emerald-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[rgb(var(--focus-ring))]"
              />
              <span aria-hidden="true" className="h-5 w-5 shrink-0 rounded-full border border-[rgb(var(--border))]" style={{ backgroundColor: SWATCHES[accent] }} />
              <span>{t(`accents.${accent}`)}</span>
            </label>
          ))}
        </div>
      </div>
      {error && <p role="alert" className="text-sm text-[rgb(var(--foreground))]">{error}</p>}
    </div>
  )
}
