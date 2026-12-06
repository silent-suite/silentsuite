import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { getMessagesForLocale } from '@/i18n/messages'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AndroidSettingsControls } from '../settings-controls'
import {
  ANDROID_SETTINGS_BRIDGE,
  connectAndroidSettings,
  type AndroidAccountSettings,
  type AndroidDeviceSettings,
  type AndroidSettingsReply,
  type AndroidSettingsRequest,
  type AndroidSettingsResult,
} from '@/app/lib/android-settings-channel'
import { bumpAccountEpoch } from '@/app/lib/account-epoch'
import { androidDomainVisible, runAndroidDomainWrite } from '@/app/lib/android-presentation'

const build = vi.hoisted(() => ({ android: true }))
vi.mock('@/app/lib/android-bundle', () => ({ get isAndroidBundle() { return build.android } }))

const device: AndroidDeviceSettings = {
  preferTasksOrg: false, notificationsAllowed: true, showChangeNotification: false, theme: 'system',
  proxyEnabled: false, proxyConfigured: false, distrustSystemCertificates: false,
  canResetCertificates: false, logToFile: false, verboseLogging: false,
}
const integration = { mode: 'both', availability: 'ready', automatic: true } as const
const account: AndroidAccountSettings = {
  matchesBoundAccount: true, useWebHome: false, activeConsent: true, hasEarlierWebData: false,
  notesEditor: 'native', notesEnabled: false, notesAutomaticNetwork: 'wifiOnly', notesSyncNowNetwork: 'any',
  widgetsEnabled: false, calendarWidgetsAvailable: true,
  integrations: { calendar: integration, contacts: integration, tasks: integration },
  syncInterval: -1, syncWifiOnly: false, hasLegacyWifiNetwork: false,
  canRecoverDeletedContacts: false, hasUnsyncedNotes: false, canRemoveAccount: true,
}

class FakeBridge extends EventTarget {
  commands: AndroidSettingsRequest[] = []

  constructor(private readonly onCommand: (command: AndroidSettingsRequest) => void = () => {}) { super() }

  postMessage(message: string) {
    const request = JSON.parse(message) as AndroidSettingsRequest
    this.commands.push(request)
    this.onCommand(request)
  }

  reply(reply: AndroidSettingsReply) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(reply) }))
  }
}

function install(bridge: FakeBridge) {
  Object.defineProperty(window, ANDROID_SETTINGS_BRIDGE, { configurable: true, value: bridge })
}

function renderSettings(experimental = false) {
  return render(
    <NextIntlClientProvider locale="en" messages={getMessagesForLocale('en')}>
      <AndroidSettingsControls experimental={experimental} />
    </NextIntlClientProvider>,
  )
}

type BirthdaysState = AndroidSettingsResult<'readBirthdaysState'>
function installBirthdays(read: () => BirthdaysState) {
  const bridge = new FakeBridge(command => {
    if (command.operation === 'setBirthdaysEnabled') return
    const result = command.operation === 'readBirthdaysState' ? read()
      : command.operation === 'readDeviceSettings' ? device : account
    bridge.reply({ version: 1, id: command.id, ok: true, result })
  })
  install(bridge)
  return bridge
}

const birthdaysCases = [
  { code: 'contactsSyncPaused', enabled: true, message: 'To change Birthdays, sync Contacts to Android.' },
  { code: 'contactsSyncEnabling', enabled: false, message: 'Android is still turning on Contacts sync.' },
] as const

afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
  Reflect.deleteProperty(window, ANDROID_SETTINGS_BRIDGE)
  build.android = true
})

describe('Android Settings', () => {
  it('keeps native controls disabled without a negotiated channel', () => {
    renderSettings()
    expect(screen.getByText('Android controls are unavailable.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove Android account' })).toBeDisabled()
    expect(screen.getByRole('combobox', { name: 'Calendar' })).toBeDisabled()
  })

  it('opens the Notes settings row without enabling the editor', () => {
    renderSettings(true)
    expect(screen.getByRole('group', { name: 'Notes' })).toHaveAttribute('id', 'notes')
    expect(screen.getByRole('button', { name: 'Use web Notes editor' })).toBeDisabled()
  })

  it('keeps other controls available while Birthdays waits for its server state', async () => {
    const bridge = new FakeBridge(command => {
      if (command.operation === 'readBirthdaysState') return
      const result = command.operation === 'readDeviceSettings' ? device : account
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderSettings(true)

    const birthdays = screen.getByRole('checkbox', { name: 'Birthdays calendar' })
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Home screen widgets' })).toBeEnabled())
    expect(birthdays).toBeDisabled()
    const request = bridge.commands.find(command => command.operation === 'readBirthdaysState')!
    bridge.reply({ version: 1, id: request.id, ok: true, result: { enabled: true, blockedBy: null } })
    await waitFor(() => expect(birthdays).toBeChecked())
    expect(birthdays).toBeEnabled()
  })

  it.each(birthdaysCases)('disables Birthdays on entry for $code, and refreshes on return', async ({ code, enabled, message }) => {
    vi.stubEnv('__NEXT_TRAILING_SLASH', 'true')
    let state: BirthdaysState = { enabled, blockedBy: code }
    const bridge = installBirthdays(() => state)
    const view = renderSettings(true)
    const toggle = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Birthdays calendar' })
    await screen.findByText(message)
    expect(toggle).toHaveAccessibleDescription(message)
    expect(toggle).toBeDisabled()
    expect(toggle.checked).toBe(enabled)
    expect(screen.getByRole('link', { name: 'Open Contacts sync' })).toHaveAttribute('href', '/settings/android/#contacts-sync')
    fireEvent.click(toggle)
    expect(bridge.commands.some(command => command.operation === 'setBirthdaysEnabled')).toBe(false)

    view.unmount()
    const contacts = renderSettings()
    expect(screen.getByRole('combobox', { name: 'Contacts' }).closest('#contacts-sync')).not.toBeNull()
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Contacts' })).toBeEnabled())
    contacts.unmount()

    state = { enabled: !enabled, blockedBy: null }
    renderSettings(true)
    const returned = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Birthdays calendar' })
    await waitFor(() => expect(returned).toBeEnabled())
    expect(returned.checked).toBe(!enabled)
    expect(screen.queryByText(message)).not.toBeInTheDocument()
  })

  it.each(birthdaysCases)('keeps the checkmark when a write races with $code', async ({ code, enabled, message }) => {
    let state: BirthdaysState = { enabled, blockedBy: null }
    const bridge = installBirthdays(() => state)
    renderSettings(true)
    const toggle = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Birthdays calendar' })
    await waitFor(() => expect(toggle).toBeEnabled())
    fireEvent.click(toggle)
    const write = bridge.commands.at(-1)!
    expect(write).toMatchObject({ operation: 'setBirthdaysEnabled', args: { enabled: !enabled } })
    bridge.reply({ version: 1, id: write.id, ok: false, error: code })
    await screen.findByText(message)
    expect(toggle).toBeDisabled()
    expect(toggle.checked).toBe(enabled)
    expect(screen.getByRole('link', { name: 'Open Contacts sync' })).toBeInTheDocument()
    fireEvent.click(toggle)
    expect(bridge.commands.filter(command => command.operation === 'setBirthdaysEnabled')).toHaveLength(1)
    expect(bridge.commands.filter(command => command.operation === 'readBirthdaysState')).toHaveLength(1)

    state = { enabled, blockedBy: null }
    fireEvent(window, new Event('focus'))
    await waitFor(() => expect(toggle).toBeEnabled())
    fireEvent.click(toggle)
    expect(bridge.commands.filter(command => command.operation === 'setBirthdaysEnabled')).toHaveLength(2)
  })

  it('rereads the server after a generic Birthdays failure', async () => {
    let state: BirthdaysState = { enabled: true, blockedBy: null }
    const bridge = installBirthdays(() => state)
    renderSettings(true)
    const toggle = screen.getByRole('checkbox', { name: 'Birthdays calendar' })
    await waitFor(() => expect(toggle).toBeEnabled())
    fireEvent.click(toggle)
    const write = bridge.commands.at(-1)!
    state = { enabled: false, blockedBy: null }
    bridge.reply({ version: 1, id: write.id, ok: false, error: 'failed' })
    expect(await screen.findByRole('alert')).toHaveTextContent('Android could not complete that change.')
    await waitFor(() => expect(toggle).toBeEnabled())
    expect(toggle).not.toBeChecked()
    expect(bridge.commands.filter(command => command.operation === 'readBirthdaysState')).toHaveLength(2)
  })

  it('ignores a Birthdays refusal from the previous account', async () => {
    const bridge = installBirthdays(() => ({ enabled: true, blockedBy: null }))
    renderSettings(true)
    const toggle = screen.getByRole('checkbox', { name: 'Birthdays calendar' })
    await waitFor(() => expect(toggle).toBeEnabled())
    fireEvent.click(toggle)
    const write = bridge.commands.at(-1)!
    await act(async () => {
      bumpAccountEpoch()
      bridge.reply({ version: 1, id: write.id, ok: false, error: 'contactsSyncPaused' })
    })
    expect(toggle).toBeChecked()
    expect(screen.queryByRole('link', { name: 'Open Contacts sync' })).not.toBeInTheDocument()
    expect(bridge.commands.filter(command => command.operation === 'readBirthdaysState')).toHaveLength(1)
  })

  it('negotiates bound snapshots and rereads native state after a typed write', async () => {
    let showChangeNotification = false
    const bridge = new FakeBridge(command => {
      if (command.operation === 'setChangeNotifications') showChangeNotification = command.args.enabled
      const result = command.operation === 'readDeviceSettings' ? { ...device, showChangeNotification }
        : command.operation === 'readAccountSettings' ? account : null
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderSettings()

    const toggle = screen.getByRole('checkbox', { name: 'Show change notifications' })
    await waitFor(() => expect(toggle).toBeEnabled())
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeChecked())
    expect(bridge.commands.map(({ operation }) => operation)).toEqual([
      'readDeviceSettings', 'readAccountSettings', 'setChangeNotifications', 'readDeviceSettings', 'readAccountSettings',
    ])
    expect(bridge.commands[2]).toMatchObject({ version: 1, args: { enabled: true } })
  })

  it('settles an admitted write before hiding a domain and fences further writes until it returns', async () => {
    let currentAccount = account
    const bridge = new FakeBridge(command => {
      if (command.operation === 'setSystemSync') {
        currentAccount = { ...account, integrations: {
          ...account.integrations, [command.args.type]: { ...integration, mode: command.args.mode },
        } }
      }
      const result = command.operation === 'readDeviceSettings' ? device
        : command.operation === 'readAccountSettings' ? currentAccount : null
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderSettings()

    const calendar = screen.getByRole('combobox', { name: 'Calendar' })
    await waitFor(() => expect(calendar).toBeEnabled())
    await new Promise<void>(resolve => {
      void runAndroidDomainWrite('calendar', false, () => {
        fireEvent.change(calendar, { target: { value: 'androidOnly' } })
        expect(bridge.commands.some(command => command.operation === 'setSystemSync')).toBe(false)
        resolve()
        return Promise.resolve(true)
      })
    })
    await waitFor(() => expect(calendar).toHaveValue('androidOnly'))
    expect(androidDomainVisible('calendar')).toBe(false)
    expect(androidDomainVisible('tasks')).toBe(true)
    const write = vi.fn(async () => true)
    expect(await runAndroidDomainWrite('calendar', false, write)).toBe(false)
    expect(write).not.toHaveBeenCalled()

    fireEvent.change(calendar, { target: { value: 'both' } })
    await waitFor(() => expect(calendar).toHaveValue('both'))
    expect(await runAndroidDomainWrite('calendar', false, write)).toBe(true)
    expect(write).toHaveBeenCalledOnce()
  })

  it('leaves controls inactive if the snapshot belongs to a different account', async () => {
    const bridge = new FakeBridge(command => {
      bridge.reply({ version: 1, id: command.id, ok: true,
        result: command.operation === 'readDeviceSettings' ? device : { ...account, matchesBoundAccount: false },
      })
    })
    install(bridge)
    renderSettings()
    await waitFor(() => expect(bridge.commands).toHaveLength(2))
    expect(screen.getByRole('button', { name: 'Open Android sync overview' })).toBeDisabled()
  })

  it('ignores a mismatched reply and rejects replies after an account boundary change', async () => {
    const bridge = new FakeBridge()
    install(bridge)
    const client = connectAndroidSettings()!
    try {
      const pending = client.request({ operation: 'openSyncOverview', args: {} })
      const outcome = expect(pending).rejects.toMatchObject({ code: 'stale' })
      bridge.reply({ version: 1, id: crypto.randomUUID(), ok: true, result: null })
      bumpAccountEpoch()
      bridge.reply({ version: 1, id: bridge.commands[0].id, ok: true, result: null })
      await outcome
    } finally {
      client.close()
    }
  })

  it('never connects in the browser even if a port with the same name exists', () => {
    build.android = false
    install(new FakeBridge())
    expect(connectAndroidSettings()).toBeNull()
  })
})
