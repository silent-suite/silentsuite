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
  type AndroidSettingsResult,
} from '@/app/lib/android-settings-channel'

const inputClass = 'min-h-11 rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-2 text-sm disabled:opacity-60'

function SettingsGroup({ title, children, id }: { title: string; children: ReactNode; id?: string }) {
  return (
    <fieldset id={id} className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      <legend className="px-1 text-sm font-medium text-[rgb(var(--foreground))]">{title}</legend>
      {children}
    </fieldset>
  )
}

function Toggle({ label, checked, disabled, describedBy, onChange }: { label: string; checked?: boolean; disabled?: boolean; describedBy?: string; onChange: (enabled: boolean) => void }) {
  return (
    <label className="flex min-h-11 items-center justify-between gap-4 text-sm">
      {label}
      <input type="checkbox" disabled={disabled} aria-describedby={describedBy} checked={checked ?? false} onChange={event => onChange(event.target.checked)} className="h-5 w-5 accent-emerald-500" />
    </label>
  )
}

function Choice<T extends string | number>({ label, value, options, labels, onChange }: {
  label: string; value?: T; options: readonly T[]; labels: Record<T, string>; onChange: (value: T) => void
}) {
  const t = useTranslations('AndroidSettings')
  return (
    <label className="flex flex-wrap items-center justify-between gap-2 text-sm">
      {label}
      <select className={inputClass} value={value ?? ''} onChange={event => {
        const selected = options.find(option => String(option) === event.target.value)
        if (selected !== undefined) onChange(selected)
      }}>
        <option value="" disabled>{t('unavailable')}</option>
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

export function AndroidSettingsHeading() {
  const t = useTranslations('AndroidSettings')
  return <h2 className="text-base font-semibold text-[rgb(var(--foreground))]">{t('title')}</h2>
}

export function AndroidSettingsControls({ experimental = false }: { experimental?: boolean }) {
  const t = useTranslations('AndroidSettings')
  const navigation = useTranslations('Navigation')
  const report = useTranslations('SettingsReport')
  const integrationLabels = { calendar: navigation('calendar'), contacts: navigation('contacts'), tasks: navigation('tasks') }
  const modeLabels = { both: t('both'), androidOnly: t('androidOnly'), webOnly: t('webOnly') }
  const networkLabels = { wifiOnly: t('wifiOnly'), any: t('anyNetwork') }
  const themeLabels = { system: t('followSystem'), light: t('light'), dark: t('dark') }
  const intervalLabels = {
    [-1]: t('manual'),
    900: t('minutes', { count: 15 }),
    1800: t('minutes', { count: 30 }),
    3600: t('hours', { count: 1 }),
    7200: t('hours', { count: 2 }),
    14400: t('hours', { count: 4 }),
    86400: t('hours', { count: 24 }),
  }
  const availabilityLabels = {
    ready: t('ready'), waiting: t('waiting'), permissionRequired: t('permissionRequired'), unavailable: t('unavailable'),
  }
  const tBirthdays = useTranslations('SettingsExperimental.BirthdaysContacts')
  const clientRef = useRef<AndroidSettingsClient | null>(null)
  const changing = useRef(false)
  const readSequence = useRef(0)
  const pendingRefresh = useRef<(() => Promise<void>) | null>(null)
  const [snapshot, setSnapshot] = useState<SettingsSnapshot | null>(null)
  const [birthdays, setBirthdays] = useState<AndroidSettingsResult<'readBirthdaysState'> | null>(null)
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
    const refresh = async (): Promise<void> => {
      if (changing.current) {
        if (experimental) pendingRefresh.current = refresh
        return
      }
      const request = ++readSequence.current
      const epoch = getAccountEpoch()
      const currentRead = () => clientRef.current === client && request === readSequence.current && isCurrentAccountEpoch(epoch)
      if (experimental) {
        void client.request({ operation: 'readBirthdaysState', args: {} }).then(state => {
          if (currentRead()) setBirthdays(state)
        }, () => {
          if (currentRead()) setBirthdays(null)
        })
      }
      try {
        const next = await readSettings(client)
        if (currentRead() && !changing.current) {
          publishAndroidIntegrations(next.account.integrations)
          setSnapshot(next)
        }
      } catch {
        if (currentRead() && !changing.current) setSnapshot(null)
      }
    }
    void refresh()
    window.addEventListener('focus', refresh)
    return () => {
      clientRef.current = null
      pendingRefresh.current = null
      window.removeEventListener('focus', refresh)
      client.close()
    }
  }, [experimental])

  const run = async (command: AndroidSettingsCommand) => {
    const client = clientRef.current
    if (!client || !snapshot || changing.current) return
    if (command.operation === 'setBirthdaysEnabled' && (birthdays?.enabled == null || birthdays.blockedBy !== null)) return
    changing.current = true
    if (command.operation === 'setBirthdaysEnabled') readSequence.current++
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
            if (stillCurrent()) setError(t('previousChangePending'))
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
        if (command.operation === 'setBirthdaysEnabled' && stillCurrent())
          setBirthdays({ enabled: command.args.enabled, blockedBy: null })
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
      if (command.operation === 'setBirthdaysEnabled' && (code === 'contactsSyncPaused' || code === 'contactsSyncEnabling')) {
        setBirthdays(previous => previous && { ...previous, blockedBy: code })
        return
      }
      if (code !== 'cancelled') setError(code === 'unavailable' ? t('controlUnavailable') : t('changeFailed'))
      if (command.operation === 'setBirthdaysEnabled' && code !== 'stale') {
        setBirthdays(null)
        const state = await client.request({ operation: 'readBirthdaysState', args: {} }).catch(() => null)
        if (stillCurrent()) setBirthdays(state)
      }
    } finally {
      changing.current = false
      if (clientRef.current === client) {
        setBusy(false)
        setCheckingNotes(false)
        const refresh = pendingRefresh.current
        pendingRefresh.current = null
        void refresh?.()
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
      {!snapshot && <p role="status" className="text-sm text-[rgb(var(--muted))]">{t('controlsUnavailable')}</p>}
      {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
      <fieldset disabled={!snapshot || busy} className="space-y-4" aria-label={experimental ? t('experimentalControls') : t('controls')}>
        {experimental ? (
          <>
            <SettingsGroup title={t('androidHome')}>
              <Toggle label={t('useWebHome')} checked={account?.useWebHome} onChange={enabled => void run({ operation: 'setUseWebHome', args: { enabled } })} />
              {action(t('reviewWebAppData'), { operation: 'reviewWebAppData', args: {} }, !!account && !account.activeConsent && !account.hasEarlierWebData)}
            </SettingsGroup>
            <SettingsGroup title={navigation('notes')} id="notes">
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
            <SettingsGroup title={t('calendarExtras')}>
              <Toggle label={t('birthdaysCalendar')} checked={birthdays?.enabled ?? undefined} disabled={birthdays?.enabled == null || birthdays.blockedBy !== null} describedBy={birthdays?.blockedBy ? 'birthdays-contacts-reason' : undefined} onChange={enabled => void run({ operation: 'setBirthdaysEnabled', args: { enabled } })} />
              {birthdays?.blockedBy && (
                <div className="text-sm">
                  <p id="birthdays-contacts-reason" role="status" className="text-[rgb(var(--muted))]">{tBirthdays(birthdays.blockedBy)}</p>
                  <Link href="/settings/android/#contacts-sync" className="text-[rgb(var(--primary-text))] underline">{tBirthdays('openContactsSync')}</Link>
                </div>
              )}
              {birthdays?.enabled == null && !birthdays?.blockedBy && <p role="status" className="text-sm text-[rgb(var(--muted))]">{t('birthdaysUnavailable')}</p>}
              <Toggle label={t('widgets')} checked={account?.widgetsEnabled} onChange={enabled => void run({ operation: 'setWidgetsEnabled', args: { enabled } })} />
              {account && !account.calendarWidgetsAvailable && <p className="text-sm text-[rgb(var(--muted))]">{t('widgetsUnavailable')}</p>}
            </SettingsGroup>
          </>
        ) : (
          <>
            <SettingsGroup title={t('account')} id="account">
              <div className="flex flex-wrap gap-2">
                {action(t('switchAccount'), { operation: 'openAccountPicker', args: {} })}
                {action(t('addAccount'), { operation: 'addAccount', args: {} })}
                {action(t('manageSubscription'), { operation: 'openSubscription', args: {} })}
                {action(t('removeAccount'), { operation: 'reviewRemoveAccount', args: {} }, account?.canRemoveAccount === false)}
              </div>
            </SettingsGroup>
            <SettingsGroup title={t('systemSync')}>
              {integrationTypes.map(type => {
                const current = account?.integrations[type]
                return (
                  <div key={type} id={type === 'contacts' ? 'contacts-sync' : undefined} className="space-y-1">
                    <Choice label={integrationLabels[type]} value={current?.mode} options={integrationModes} labels={modeLabels} onChange={mode => void run({ operation: 'setSystemSync', args: { type, mode } })} />
                    {current && <p className="text-xs text-[rgb(var(--muted))]">{availabilityLabels[current.availability]} · {current.automatic ? t('automaticSyncOn') : t('automaticSyncOff')}</p>}
                    {action(t(`permissions.${type}`), { operation: 'openIntegrationPermissions', args: { type } }, current?.mode === 'webOnly')}
                  </div>
                )
              })}
              <p className="text-sm text-[rgb(var(--muted))]">{t('integrationVisibility')}</p>
              <p className="text-sm text-[rgb(var(--muted))]">{t('integrationCopies')}</p>
              <Choice label={t('syncInterval')} value={account?.syncInterval} options={syncIntervals} labels={intervalLabels} onChange={seconds => void run({ operation: 'setSyncInterval', args: { seconds } })} />
              <Toggle label={t('syncWifiOnly')} checked={account?.syncWifiOnly} onChange={enabled => void run({ operation: 'setSyncWifiOnly', args: { enabled } })} />
              {account?.hasLegacyWifiNetwork && action(t('removeSavedWifi'), { operation: 'clearLegacyWifiNetwork', args: {} })}
              <Toggle label={t('preferTasksOrg')} checked={device?.preferTasksOrg} onChange={enabled => void run({ operation: 'setPreferTasksOrg', args: { enabled } })} />
              {action(t('openSyncOverview'), { operation: 'openSyncOverview', args: {} })}
            </SettingsGroup>
            <SettingsGroup title={t('nativeNotes')}>
              <Toggle label={t('enableNativeNotes')} checked={account?.notesEnabled} onChange={enabled => void run({ operation: 'setNotesEnabled', args: { enabled } })} />
              <Choice label={t('notesAutomaticNetwork')} value={account?.notesAutomaticNetwork} options={notesNetworkPolicies} labels={networkLabels} onChange={policy => void run({ operation: 'setNotesAutomaticNetwork', args: { policy } })} />
              <Choice label={t('notesSyncNowNetwork')} value={account?.notesSyncNowNetwork} options={notesNetworkPolicies} labels={networkLabels} onChange={policy => void run({ operation: 'setNotesSyncNowNetwork', args: { policy } })} />
            </SettingsGroup>
            <SettingsGroup title={t('notificationsAppearance')}>
              {device && !device.notificationsAllowed && <p className="text-sm text-[rgb(var(--muted))]">{t('notificationsOff')}</p>}
              {action(t('notificationSettings'), { operation: 'openNotificationSettings', args: {} })}
              <Toggle label={t('showChangeNotifications')} checked={device?.showChangeNotification} onChange={enabled => void run({ operation: 'setChangeNotifications', args: { enabled } })} />
              <Choice label={t('theme')} value={device?.theme} options={themeModes} labels={themeLabels} onChange={mode => void run({ operation: 'setTheme', args: { mode } })} />
              {action(t('resetHints'), { operation: 'resetHints', args: {} })}
            </SettingsGroup>
            <SettingsGroup title={t('privacyRecovery')}>
              <p className="text-sm text-[rgb(var(--muted))]">{t('recoveryDescription')}</p>
              <div className="flex flex-wrap gap-2">
                {action(t('recoverContacts'), { operation: 'recoverDeletedContacts', args: {} }, account?.canRecoverDeletedContacts === false)}
                {action(t('reviewUnsyncedNotes'), { operation: 'openUnsyncedNotes', args: {} }, account?.hasUnsyncedNotes === false)}
              </div>
            </SettingsGroup>
            <SettingsGroup title={t('helpAdvanced')}>
              <Toggle label={t('useProxy')} checked={device?.proxyEnabled} onChange={enabled => void run({ operation: 'setNativeProxy', args: { enabled } })} />
              {device?.proxyConfigured && <p className="text-sm text-[rgb(var(--muted))]">{t('proxySaved')}</p>}
              <label className="block text-sm">{t('proxyHost')}<Input value={proxyHost} maxLength={253} onChange={event => setProxyHost(event.target.value)} /></label>
              <label className="block text-sm">{t('proxyPort')}<Input value={proxyPort} inputMode="numeric" maxLength={5} onChange={event => setProxyPort(event.target.value)} /></label>
              {action(t('setProxy'), { operation: 'setNativeProxy', args: { enabled: true, endpoint: { host: proxyHost.trim(), port } } }, !validEndpoint)}
              <Toggle label={t('distrustSystemCertificates')} checked={device?.distrustSystemCertificates} onChange={enabled => void run({ operation: 'setDistrustSystemCertificates', args: { enabled } })} />
              {device?.canResetCertificates && action(t('resetCertificates'), { operation: 'resetCertificates', args: {} })}
              <Toggle label={t('logToFile')} checked={device?.logToFile} onChange={enabled => void run({ operation: 'setLogToFile', args: { enabled } })} />
              <Toggle label={t('verboseLogging')} checked={device?.verboseLogging} onChange={enabled => void run({ operation: 'setVerboseLogging', args: { enabled } })} />
              <div className="flex flex-wrap gap-2">
                {action(report('title'), { operation: 'reportProblem', args: {} })}
                {action(t('schedulingDiagnostics'), { operation: 'openSchedulingDiagnostics', args: {} })}
                {action(t('debugInfo'), { operation: 'openDebugInfo', args: {} })}
              </div>
            </SettingsGroup>
          </>
        )}
      </fieldset>
      {!experimental && <Link href="/settings/experimental/" className="text-sm text-[rgb(var(--primary-text))] underline">{t('experimentalFeatures')}</Link>}
    </div>
  )
}
