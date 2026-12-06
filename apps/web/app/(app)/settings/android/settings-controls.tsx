'use client'

import { useEffect, useRef, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Button, Input } from '@silentsuite/ui'
import { changeAndroidIntegration, publishAndroidIntegrations } from '@/app/lib/android-presentation'
import { finishWebNotesHandoff } from '@/app/lib/android-notes-handoff'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import {
  AndroidSettingsError,
  connectAndroidSettings,
  integrationModes,
  integrationTypes,
  notesNetworkPolicies,
  syncIntervals,
  themeModes,
  type AndroidAccountSettings,
  type AndroidDeviceSettings,
  type AndroidSettingsClient,
  type AndroidSettingsCommand,
} from '@/app/lib/android-settings-channel'

const inputClass = 'min-h-11 rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-2 text-sm disabled:opacity-60'
const integrationLabels = { calendar: 'Calendar', contacts: 'Contacts', tasks: 'Tasks' }
const modeLabels = { both: 'In this app and sync to Android', androidOnly: 'Only sync to Android', webOnly: 'Only in this app' }
const networkLabels = { wifiOnly: 'Wi-Fi only', any: 'Any network' }
const themeLabels = { system: 'Follow system', light: 'Light', dark: 'Dark' }
const intervalLabels = { [-1]: 'Manually', 900: '15 minutes', 1800: '30 minutes', 3600: '1 hour', 7200: '2 hours', 14400: '4 hours', 86400: '24 hours' }
const availabilityLabels = { ready: 'Available', waiting: 'Waiting for Android', permissionRequired: 'Permission required', unavailable: 'Unavailable' }

function SettingsGroup({ title, children, id }: { title: string; children: ReactNode; id?: string }) {
  return (
    <fieldset id={id} className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      <legend className="px-1 text-sm font-medium text-[rgb(var(--foreground))]">{title}</legend>
      {children}
    </fieldset>
  )
}

function Toggle({ label, checked, disabled, onChange }: { label: string; checked?: boolean; disabled?: boolean; onChange: (enabled: boolean) => void }) {
  return (
    <label className="flex min-h-11 items-center justify-between gap-4 text-sm">
      {label}
      <input type="checkbox" disabled={disabled} checked={checked ?? false} onChange={event => onChange(event.target.checked)} className="h-5 w-5 accent-emerald-500" />
    </label>
  )
}

function Choice<T extends string | number>({ label, value, options, labels, onChange }: {
  label: string; value?: T; options: readonly T[]; labels: Record<T, string>; onChange: (value: T) => void
}) {
  return (
    <label className="flex flex-wrap items-center justify-between gap-2 text-sm">
      {label}
      <select className={inputClass} value={value ?? ''} onChange={event => {
        const selected = options.find(option => String(option) === event.target.value)
        if (selected !== undefined) onChange(selected)
      }}>
        <option value="" disabled>Unavailable</option>
        {options.map(option => <option key={option} value={option}>{labels[option]}</option>)}
      </select>
    </label>
  )
}

interface SettingsSnapshot { device: AndroidDeviceSettings; account: AndroidAccountSettings }

async function readSettings(client: AndroidSettingsClient): Promise<SettingsSnapshot> {
  const [device, account] = await Promise.all([
    client.request({ operation: 'readDeviceSettings', args: {} }),
    client.request({ operation: 'readAccountSettings', args: {} }),
  ])
  if (!account.matchesBoundAccount) throw new AndroidSettingsError('stale')
  return { device, account }
}

export function AndroidSettingsControls({ experimental = false }: { experimental?: boolean }) {
  const clientRef = useRef<AndroidSettingsClient | null>(null)
  const changing = useRef(false)
  const [snapshot, setSnapshot] = useState<SettingsSnapshot | null>(null)
  const [birthdaysEnabled, setBirthdaysEnabled] = useState<boolean | null>(null)
  const notes = useTranslations('AndroidNotes')
  const [busy, setBusy] = useState(false)
  const [checkingNotes, setCheckingNotes] = useState(false)
  const [blockedNotes, setBlockedNotes] = useState<'native' | 'web' | null>(null)
  const [error, setError] = useState('')
  const [proxyHost, setProxyHost] = useState('')
  const [proxyPort, setProxyPort] = useState('')

  useEffect(() => {
    const client = connectAndroidSettings()
    if (!client) return
    clientRef.current = client
    let read = 0
    const refresh = async () => {
      if (changing.current) return
      const request = ++read
      const epoch = getAccountEpoch()
      const currentRead = () => clientRef.current === client && request === read && !changing.current && isCurrentAccountEpoch(epoch)
      if (experimental) {
        void client.request({ operation: 'readBirthdaysState', args: {} }).then(({ enabled }) => {
          if (currentRead()) setBirthdaysEnabled(enabled)
        }, () => {
          if (currentRead()) setBirthdaysEnabled(null)
        })
      }
      try {
        const next = await readSettings(client)
        if (clientRef.current === client && request === read && !changing.current && isCurrentAccountEpoch(epoch)) {
          publishAndroidIntegrations(next.account.integrations)
          setSnapshot(next)
        }
      } catch {
        if (clientRef.current === client && request === read && !changing.current) setSnapshot(null)
      }
    }
    void refresh()
    window.addEventListener('focus', refresh)
    return () => {
      clientRef.current = null
      window.removeEventListener('focus', refresh)
      client.close()
    }
  }, [experimental])

  const run = async (command: AndroidSettingsCommand) => {
    const client = clientRef.current
    if (!client || !snapshot || changing.current) return
    changing.current = true
    setBusy(true)
    setError('')
    if (command.operation === 'beginNotesHandoff') setBlockedNotes(null)
    const epoch = getAccountEpoch()
    const stillCurrent = () => clientRef.current === client && isCurrentAccountEpoch(epoch)
    const updateSnapshot = async () => {
      const next = await readSettings(client)
      if (stillCurrent()) {
        publishAndroidIntegrations(next.account.integrations)
        setSnapshot(next)
      }
      return next
    }
    try {
      if (command.operation === 'setSystemSync') {
        await changeAndroidIntegration(command.args.type, async () => {
          if (!stillCurrent()) return
          try {
            await client.request(command)
          } catch (failure) {
            if (!(failure instanceof AndroidSettingsError) || failure.code !== 'failed') throw failure
            // A previous pause may still be settling. Refresh the actual mode before reporting it.
            const next = await updateSnapshot()
            if (next.account.integrations[command.args.type].availability !== 'waiting') throw failure
            if (stillCurrent()) setError('Android is still finishing the previous change. Try again when it is ready.')
            return
          }
          await updateSnapshot()
        })
      } else if (command.operation === 'beginNotesHandoff') {
        setCheckingNotes(true)
        const attempt = await client.request(command)
        if (!stillCurrent()) return
        if (attempt) await finishWebNotesHandoff(client, attempt.attemptId, stillCurrent)
        await updateSnapshot()
        window.dispatchEvent(new Event('focus'))
      } else {
        await client.request(command)
        if (command.operation === 'setBirthdaysEnabled' && stillCurrent()) setBirthdaysEnabled(command.args.enabled)
        await updateSnapshot()
      }
    } catch (failure) {
      if (!stillCurrent()) return
      const code = failure instanceof AndroidSettingsError ? failure.code : 'failed'
      if (command.operation === 'beginNotesHandoff') {
        if (code === 'blocked') setBlockedNotes(command.args.owner === 'web' ? 'native' : 'web')
        else if (code !== 'cancelled') setError(notes('checkFailed'))
        return
      }
      if (code === 'webNotes') {
        setError(notes('nativeRefusal'))
        return
      }
      if (code === 'stale') setSnapshot(null)
      if (command.operation === 'setBirthdaysEnabled' && code !== 'stale') {
        setBirthdaysEnabled(null)
        void client.request({ operation: 'readBirthdaysState', args: {} }).then(({ enabled }) => {
          if (stillCurrent()) setBirthdaysEnabled(enabled)
        }, () => undefined)
      }
      if (code !== 'cancelled') setError(code === 'unavailable' ? 'This control is unavailable in this Android build.' : 'Android could not complete that change.')
    } finally {
      changing.current = false
      if (clientRef.current === client) {
        setBusy(false)
        setCheckingNotes(false)
      }
    }
  }

  const action = (label: string, command: AndroidSettingsCommand, disabled = false) => (
    <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => void run(command)}>{label}</Button>
  )
  const account = snapshot?.account
  const device = snapshot?.device
  const port = Number(proxyPort)
  const validEndpoint = !!proxyHost.trim() && /^[0-9]+$/.test(proxyPort) && port > 0 && port <= 65535

  return (
    <div className="space-y-3">
      {!snapshot && <p role="status" className="text-sm text-[rgb(var(--muted))]">Android controls are unavailable.</p>}
      {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
      <fieldset disabled={!snapshot || busy} className="space-y-4" aria-label={experimental ? 'Experimental Android controls' : 'Android controls'}>
        {experimental ? (
          <>
            <SettingsGroup title="Android home">
              <Toggle label="Use web app as Android home" checked={account?.useWebHome} onChange={enabled => void run({ operation: 'setUseWebHome', args: { enabled } })} />
              {action('Review web app data', { operation: 'reviewWebAppData', args: {} }, !!account && !account.activeConsent && !account.hasEarlierWebData)}
            </SettingsGroup>
            <SettingsGroup title="Notes" id="notes">
              {checkingNotes && <p role="status">{notes('checking')}</p>}
              {account?.notesEditor === 'web' ? (
                <>
                  <p className="text-sm text-[rgb(var(--muted))]">{notes('webOwns')}</p>
                  <div className="flex flex-wrap gap-2">
                    <Link className="touch-target underline" href="/notes/">{notes('openNotes')}</Link>
                    {action(notes('useAndroid'), { operation: 'beginNotesHandoff', args: { owner: 'native' } })}
                  </div>
                </>
              ) : (
                <>
                  {account?.notesEditor === 'native' && <p className="text-sm text-[rgb(var(--muted))]">{notes('nativeOwns')}</p>}
                  {account?.notesEditor === 'transition' && <p role="status">{notes('checkFailed')}</p>}
                  {action(notes('useWeb'), { operation: 'beginNotesHandoff', args: { owner: 'web' } }, account?.notesEditor !== 'native')}
                </>
              )}
              {blockedNotes === 'native' && (
                <>
                  <p role="alert">{notes('nativeBlocked')}</p>
                  <div className="flex flex-wrap gap-2">
                    {account?.notesEnabled && action(notes('syncNow'), { operation: 'syncNativeNotesForHandoff', args: {} })}
                    {account?.hasUnsyncedNotes && action(notes('unsyncedNotes'), { operation: 'openUnsyncedNotes', args: {} })}
                  </div>
                </>
              )}
              {blockedNotes === 'web' && <p role="alert">{notes('webBlocked')}</p>}
            </SettingsGroup>
            <SettingsGroup title="Calendar extras">
              <Toggle label="Birthdays calendar" checked={birthdaysEnabled ?? undefined} disabled={birthdaysEnabled == null} onChange={enabled => void run({ operation: 'setBirthdaysEnabled', args: { enabled } })} />
              {birthdaysEnabled === null && <p role="status" className="text-sm text-[rgb(var(--muted))]">Birthdays state is unavailable.</p>}
              <Toggle label="Home screen widgets" checked={account?.widgetsEnabled} onChange={enabled => void run({ operation: 'setWidgetsEnabled', args: { enabled } })} />
              {account && !account.calendarWidgetsAvailable && <p className="text-sm text-[rgb(var(--muted))]">Widgets require Calendar sync to Android and calendar permission.</p>}
            </SettingsGroup>
          </>
        ) : (
          <>
            <SettingsGroup title="Account" id="account">
              <div className="flex flex-wrap gap-2">
                {action('Switch Android account', { operation: 'openAccountPicker', args: {} })}
                {action('Add Android account', { operation: 'addAccount', args: {} })}
                {action('Manage subscription', { operation: 'openSubscription', args: {} })}
                {action('Remove Android account', { operation: 'reviewRemoveAccount', args: {} }, account?.canRemoveAccount === false)}
              </div>
            </SettingsGroup>
            <SettingsGroup title="System sync">
              {integrationTypes.map(type => {
                const current = account?.integrations[type]
                return (
                  <div key={type} className="space-y-1">
                    <Choice label={integrationLabels[type]} value={current?.mode} options={integrationModes} labels={modeLabels} onChange={mode => void run({ operation: 'setSystemSync', args: { type, mode } })} />
                    {current && <p className="text-xs text-[rgb(var(--muted))]">{availabilityLabels[current.availability]} · {current.automatic ? 'Automatic sync on' : 'Automatic sync off'}</p>}
                    {action(`Android permissions for ${integrationLabels[type]}`, { operation: 'openIntegrationPermissions', args: { type } }, current?.mode === 'webOnly')}
                  </div>
                )
              })}
              <p className="text-sm text-[rgb(var(--muted))]">Use both to keep the tab and sync to Android. When you choose only Android, the tab is hidden and pending web changes wait until you show it again.</p>
              <p className="text-sm text-[rgb(var(--muted))]">When you choose only this app, existing copies stay in Android and stop updating. For Calendar, Android stops scheduling new reminders and removes this account from widget data. Already scheduled reminders may still appear.</p>
              <Choice label="Sync interval" value={account?.syncInterval} options={syncIntervals} labels={intervalLabels} onChange={seconds => void run({ operation: 'setSyncInterval', args: { seconds } })} />
              <Toggle label="Sync over Wi-Fi only" checked={account?.syncWifiOnly} onChange={enabled => void run({ operation: 'setSyncWifiOnly', args: { enabled } })} />
              {account?.hasLegacyWifiNetwork && action('Remove saved Wi-Fi network', { operation: 'clearLegacyWifiNetwork', args: {} })}
              <Toggle label="Prefer Tasks.org" checked={device?.preferTasksOrg} onChange={enabled => void run({ operation: 'setPreferTasksOrg', args: { enabled } })} />
              {action('Open Android sync overview', { operation: 'openSyncOverview', args: {} })}
            </SettingsGroup>
            <SettingsGroup title="Native Notes">
              <Toggle label="Enable native Notes" checked={account?.notesEnabled} onChange={enabled => void run({ operation: 'setNotesEnabled', args: { enabled } })} />
              <Choice label="Automatic Notes sync network" value={account?.notesAutomaticNetwork} options={notesNetworkPolicies} labels={networkLabels} onChange={policy => void run({ operation: 'setNotesAutomaticNetwork', args: { policy } })} />
              <Choice label="Sync Notes now network" value={account?.notesSyncNowNetwork} options={notesNetworkPolicies} labels={networkLabels} onChange={policy => void run({ operation: 'setNotesSyncNowNetwork', args: { policy } })} />
            </SettingsGroup>
            <SettingsGroup title="Notifications and appearance">
              {device && !device.notificationsAllowed && <p className="text-sm text-[rgb(var(--muted))]">Android notifications are off.</p>}
              {action('Android notification settings', { operation: 'openNotificationSettings', args: {} })}
              <Toggle label="Show change notifications" checked={device?.showChangeNotification} onChange={enabled => void run({ operation: 'setChangeNotifications', args: { enabled } })} />
              <Choice label="Android theme" value={device?.theme} options={themeModes} labels={themeLabels} onChange={mode => void run({ operation: 'setTheme', args: { mode } })} />
              {action('Reset hints', { operation: 'resetHints', args: {} })}
            </SettingsGroup>
            <SettingsGroup title="Privacy and recovery">
              <p className="text-sm text-[rgb(var(--muted))]">System sync can leave local copies in Android apps. Review pending changes before removing data from this device.</p>
              <div className="flex flex-wrap gap-2">
                {action('Recover deleted contacts', { operation: 'recoverDeletedContacts', args: {} }, account?.canRecoverDeletedContacts === false)}
                {action('Review unsynced Notes', { operation: 'openUnsyncedNotes', args: {} }, account?.hasUnsyncedNotes === false)}
              </div>
            </SettingsGroup>
            <SettingsGroup title="Help and advanced">
              <Toggle label="Use a proxy for Android sync" checked={device?.proxyEnabled} onChange={enabled => void run({ operation: 'setNativeProxy', args: { enabled } })} />
              {device?.proxyConfigured && <p className="text-sm text-[rgb(var(--muted))]">A proxy endpoint is saved on this device.</p>}
              <label className="block text-sm">Proxy host<Input value={proxyHost} maxLength={253} onChange={event => setProxyHost(event.target.value)} /></label>
              <label className="block text-sm">Proxy port<Input value={proxyPort} inputMode="numeric" maxLength={5} onChange={event => setProxyPort(event.target.value)} /></label>
              {action('Set proxy endpoint', { operation: 'setNativeProxy', args: { enabled: true, endpoint: { host: proxyHost.trim(), port } } }, !validEndpoint)}
              <Toggle label="Distrust system certificates" checked={device?.distrustSystemCertificates} onChange={enabled => void run({ operation: 'setDistrustSystemCertificates', args: { enabled } })} />
              {device?.canResetCertificates && action('Reset trusted certificates', { operation: 'resetCertificates', args: {} })}
              <Toggle label="Log to file" checked={device?.logToFile} onChange={enabled => void run({ operation: 'setLogToFile', args: { enabled } })} />
              <Toggle label="Verbose logging" checked={device?.verboseLogging} onChange={enabled => void run({ operation: 'setVerboseLogging', args: { enabled } })} />
              <div className="flex flex-wrap gap-2">
                {action('Report a problem', { operation: 'reportProblem', args: {} })}
                {action('Scheduling diagnostics', { operation: 'openSchedulingDiagnostics', args: {} })}
                {action('Debug information', { operation: 'openDebugInfo', args: {} })}
              </div>
            </SettingsGroup>
          </>
        )}
      </fieldset>
      {!experimental && <Link href="/settings/experimental/" className="text-sm text-[rgb(var(--primary-text))] underline">Experimental features</Link>}
    </div>
  )
}
