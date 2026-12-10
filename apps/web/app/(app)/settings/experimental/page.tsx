'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { useContactsMapMode } from '@/app/hooks/use-contacts-map-mode'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { BrowserExperiments } from '@/app/(app)/settings/experimental/browser-experiments'
import { AndroidSettingsControls } from '../android/settings-controls'
import { usePlanningDisposition, usePlanningDuration, usePlanningEnabled } from '@/app/hooks/use-planning-enabled'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { isValidPlanningDuration, PLANNING_DURATION_MAX, PLANNING_DURATION_MIN, useExperimentalStore, type ContactsMapMode, type PlanningDisposition } from '@/app/stores/use-experimental-store'
import { AppearanceSetting } from './appearance-setting'
import { ExternalSharingSetting } from '@/app/lib/outbound-caldav/settings-entry'

export default function ExperimentalSettingsPage() {
  const fingerprint = useEtebaseStore((state) => state.accountFingerprint)
  return <ExperimentalSettings key={fingerprint ?? 'no-account'} />
}

function ExperimentalSettings() {
  const t = useTranslations('SettingsNavigation')
  return (
    <section className="space-y-4">
      <div>
        <h2 className="text-base font-semibold text-[rgb(var(--foreground))]">{t('experimental')}</h2>
        <p className="mt-1 text-sm text-[rgb(var(--muted))]">{t('experimentalDescription')}</p>
      </div>
      {isAndroidBundle ? <AndroidSettingsControls experimental /> : <BrowserExperiments />}
      <PlanningSetting />
      <ContactsMapSetting />
      {!isAndroidBundle && (
        <>
          <AppearanceSetting />
          <ExternalSharingSetting />
        </>
      )}
    </section>
  )
}

function ContactsMapSetting() {
  const mode = useContactsMapMode()
  const fingerprint = useEtebaseStore((state) => state.accountFingerprint)
  const hydrated = useExperimentalStore((state) => state.hydrated)
  const [error, setError] = useState('')
  const disabled = !fingerprint || !hydrated

  const save = (next: ContactsMapMode) => {
    if (disabled) return
    setError('')
    try {
      useExperimentalStore.getState().setContactsMapMode(fingerprint!, next)
    } catch {
      setError('Could not save this setting. Check that browser storage is available and try again.')
    }
  }

  return (
    <div className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      <div className="flex items-center justify-between gap-4">
        <label htmlFor="enable-contacts-map" className="font-medium text-[rgb(var(--foreground))]">Contacts map</label>
        <input
          id="enable-contacts-map"
          type="checkbox"
          role="switch"
          checked={mode !== 'off'}
          disabled={disabled}
          onChange={() => save(mode === 'off' ? 'countries' : 'off')}
          aria-describedby="contacts-map-experiment-description"
          className="h-5 w-5 shrink-0 accent-emerald-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-500"
        />
      </div>
      <p id="contacts-map-experiment-description" className="text-sm text-[rgb(var(--muted))]">
        Adds a map to Contacts that shows your contacts, with their photo or initials, in the country of their address.
        Only the country and city of an address are used, and they are matched in your browser against map data that
        comes with the app, so nothing is sent anywhere. This choice is saved for this account in this browser, not
        synced to other devices.
      </p>
      {mode !== 'off' && (
        <div className="space-y-1 border-t border-[rgb(var(--border))] pt-3">
          <div className="flex items-center justify-between gap-4">
            <label htmlFor="enable-contacts-map-cities" className="text-sm font-medium text-[rgb(var(--foreground))]">Show cities</label>
            <input
              id="enable-contacts-map-cities"
              type="checkbox"
              role="switch"
              checked={mode === 'cities'}
              disabled={disabled}
              onChange={() => save(mode === 'cities' ? 'countries' : 'cities')}
              aria-describedby="contacts-map-cities-description"
              className="h-5 w-5 shrink-0 accent-emerald-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-500"
            />
          </div>
          <p id="contacts-map-cities-description" className="text-sm text-[rgb(var(--muted))]">
            Shows contacts at their city instead, when it matches a place in the map data exactly. Turning the map off
            turns this off too.
          </p>
        </div>
      )}
      {error && <p role="alert" className="text-sm text-[rgb(var(--foreground))]">{error}</p>}
    </div>
  )
}

const PLANNING_CHOICES: Array<{ value: PlanningDisposition; label: string }> = [
  { value: 'label', label: 'Keep it open and add the label \u201cScheduled\u201d' },
  { value: 'complete', label: 'Mark it completed' },
  { value: 'delete', label: 'Delete the task' },
]

function PlanningSetting() {
  const enabled = usePlanningEnabled()
  const disposition = usePlanningDisposition()
  const fingerprint = useEtebaseStore((state) => state.accountFingerprint)
  const hydrated = useExperimentalStore((state) => state.hydrated)
  const [error, setError] = useState('')
  const disabled = !fingerprint || !hydrated

  const save = (change: () => void) => {
    if (disabled) return
    setError('')
    try {
      change()
    } catch {
      setError('Could not save this setting. Check that browser storage is available and try again.')
    }
  }

  return (
    <div className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      <div className="flex items-center justify-between gap-4">
        <label htmlFor="enable-planning" className="font-medium text-[rgb(var(--foreground))]">Planning view</label>
        <input
          id="enable-planning"
          type="checkbox"
          role="switch"
          checked={enabled}
          disabled={disabled}
          onChange={() => save(() => useExperimentalStore.getState().setPlanningEnabled(fingerprint!, !enabled))}
          aria-describedby="planning-experiment-description"
          className="h-5 w-5 shrink-0 accent-emerald-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-500"
        />
      </div>
      <p id="planning-experiment-description" className="text-sm text-[rgb(var(--muted))]">
        Adds a tasks sidebar to the calendar on larger screens. Open it next to the calendar and drag a task into a time
        slot in the week view to add it as an event. These choices are saved for this account in this browser, not
        synced to other devices.
      </p>
      {enabled && <PlanningDurationSetting disabled={disabled} save={save} fingerprint={fingerprint} />}
      {enabled && (
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium text-[rgb(var(--foreground))]">When a task is added to the calendar</legend>
          {PLANNING_CHOICES.map(({ value, label }) => (
            <label key={value} className="flex items-center gap-2 text-sm text-[rgb(var(--foreground))]">
              <input
                type="radio"
                name="planning-disposition"
                value={value}
                checked={disposition === value}
                disabled={disabled}
                onChange={() => save(() => useExperimentalStore.getState().setPlanningDisposition(fingerprint!, value))}
                className="accent-emerald-600"
              />
              {label}
            </label>
          ))}
          <p className="text-sm text-[rgb(var(--muted))]">
            The task is only changed after the event is saved to the server. If you are offline, the event is saved for
            later and the task is left as it is. Changes to the task sync to your other devices.
          </p>
          {disposition === 'delete' && (
            <p role="note" className="text-sm text-[rgb(var(--foreground))]">
              Deleting cannot be undone. The event keeps the task&rsquo;s title, notes, link, location and labels, but not
              its list, priority, due date, progress or reminders.
            </p>
          )}
        </fieldset>
      )}
      {error && <p role="alert" className="text-sm text-[rgb(var(--foreground))]">{error}</p>}
    </div>
  )
}

const DURATION_PRESETS = [10, 30, 60] as const

function PlanningDurationSetting({ disabled, save, fingerprint }: {
  disabled: boolean
  save: (change: () => void) => void
  fingerprint: string | null | undefined
}) {
  const duration = usePlanningDuration()
  const isPreset = (DURATION_PRESETS as readonly number[]).includes(duration)
  // A saved length that is not a preset shows as Custom, also when settings load after the first render.
  const [customChosen, setCustomChosen] = useState(false)
  const custom = customChosen || !isPreset
  const [customText, setCustomText] = useState<string | null>(null)
  const [invalid, setInvalid] = useState(false)

  const choosePreset = (minutes: number) => {
    setCustomChosen(false)
    setCustomText(null)
    setInvalid(false)
    save(() => useExperimentalStore.getState().setPlanningDuration(fingerprint!, minutes))
  }
  const saveCustom = (text: string) => {
    setCustomText(text)
    const minutes = Number(text)
    const valid = text.trim() !== '' && isValidPlanningDuration(minutes)
    setInvalid(!valid)
    if (valid) save(() => useExperimentalStore.getState().setPlanningDuration(fingerprint!, minutes))
  }

  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium text-[rgb(var(--foreground))]">Event length</legend>
      {DURATION_PRESETS.map((minutes) => (
        <label key={minutes} className="flex items-center gap-2 text-sm text-[rgb(var(--foreground))]">
          <input
            type="radio"
            name="planning-duration"
            checked={!custom && duration === minutes}
            disabled={disabled}
            onChange={() => choosePreset(minutes)}
            className="accent-emerald-600"
          />
          {minutes} minutes
        </label>
      ))}
      <div className="flex flex-wrap items-center gap-2 text-sm text-[rgb(var(--foreground))]">
        <label className="flex items-center gap-2">
          <input
            type="radio"
            name="planning-duration"
            checked={custom}
            disabled={disabled}
            onChange={() => {
              setCustomChosen(true)
              setInvalid(false)
            }}
            className="accent-emerald-600"
          />
          Custom
        </label>
        {custom && (
          <>
            <input
              id="planning-duration-custom"
              type="number"
              inputMode="numeric"
              min={PLANNING_DURATION_MIN}
              max={PLANNING_DURATION_MAX}
              step={1}
              value={customText ?? String(duration)}
              disabled={disabled}
              onChange={(e) => saveCustom(e.target.value)}
              aria-label="Custom event length in minutes"
              aria-invalid={invalid}
              aria-describedby={invalid ? 'planning-duration-error' : undefined}
              className="w-24 rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--background))] px-2 py-1 text-sm"
            />
            <span className="text-[rgb(var(--muted))]">minutes</span>
          </>
        )}
      </div>
      {custom && invalid && (
        <p id="planning-duration-error" role="alert" className="text-sm text-[rgb(var(--foreground))]">
          Enter a whole number of minutes from {PLANNING_DURATION_MIN} to {PLANNING_DURATION_MAX}. The last valid length is kept until then.
        </p>
      )}
    </fieldset>
  )
}
